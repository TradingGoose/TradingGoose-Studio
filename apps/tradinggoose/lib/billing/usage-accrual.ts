import { db } from '@tradinggoose/db'
import {
  idempotencyKey,
  organization,
  organizationBillingLedger,
  organizationMemberBillingLedger,
  pendingExecution,
  subscription,
  userStats,
  workflowExecutionLogs,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, or, type SQL, sql } from 'drizzle-orm'
import { getPersonalEffectiveSubscription } from '@/lib/billing/core/subscription'
import { decrementGrantedOnboardingAllowanceByCurrentPeriodUsage } from '@/lib/billing/core/usage'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierUsageAllowanceUsd,
  isOnboardingSubscription,
  type SubscriptionWithTier,
  usesIndividualBillingLedger,
} from '@/lib/billing/tiers'
import {
  resolveWorkflowBillingContext,
  resolveWorkspaceBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'
import { hasUnsettledWorkflowUsage } from '@/lib/logs/execution/logging-factory'

const logger = createLogger('BillingUsageAccrual')
export type UsageTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export type UsageAccrual = { currentUsageBefore: number; currentUsageAfter: number }

function periodBalance(
  row?: Pick<typeof userStats.$inferSelect, 'currentPeriodCost' | 'currentPeriodCopilotCost'>
) {
  return {
    currentPeriodCost: Number(row?.currentPeriodCost ?? 0),
    currentPeriodCopilotCost: Number(row?.currentPeriodCopilotCost ?? 0),
  }
}
type PeriodBalance = ReturnType<typeof periodBalance>
const ledgerValues = (balance: PeriodBalance) => ({
  currentPeriodCost: String(balance.currentPeriodCost),
  currentPeriodCopilotCost: String(balance.currentPeriodCopilotCost),
})

export const payerLedger = (id: string, team: boolean) =>
  team
    ? { table: organizationBillingLedger, where: eq(organizationBillingLedger.organizationId, id) }
    : { table: userStats, where: eq(userStats.userId, id) }
export const memberWhere = (organizationId: string, userId: string) =>
  and(
    eq(organizationMemberBillingLedger.organizationId, organizationId),
    eq(organizationMemberBillingLedger.userId, userId)
  )

export async function lockUsageSubscription(tx: Pick<UsageTransaction, 'select'>, id: string) {
  const [row] = await tx.select().from(subscription).where(eq(subscription.id, id)).for('update')
  if (!row) throw new Error('Billing subscription disappeared')
  return { ...row, metadata: (row.metadata ?? {}) as UsageMetadata }
}

export async function accrueUserUsageCost(
  params: {
    userId: string
    workspaceId?: string | null
    workflowId?: string | null
    cost: number
    isCopilotCharge?: boolean
    extraUpdates?: Partial<Record<`total${string}`, SQL>>
    skipThresholdBilling?: boolean
    billingContext?: WorkspaceBillingContext
    reason: string
  },
  transaction?: UsageTransaction
): Promise<UsageAccrual | null> {
  const { userId, workspaceId, workflowId, cost, extraUpdates = {}, reason } = params
  const source = { userId, workspaceId, workflowId }
  if (
    (!params.billingContext && !(await isBillingEnabledForRuntime())) ||
    (cost <= 0 && Object.keys(extraUpdates).length === 0)
  )
    return null

  const context =
    params.billingContext ??
    (workflowId
      ? await resolveWorkflowBillingContext({ workflowId, actorUserId: userId })
      : workspaceId
        ? await resolveWorkspaceBillingContext({ workspaceId, actorUserId: userId })
        : null)
  const billingUserId = context?.billingUserId ?? userId
  const organizationId =
    context?.billingOwner.type === 'organization' ? context.billingOwner.organizationId : null
  const individual = organizationId !== null && context?.scopeType === 'organization_member'
  const payer = payerLedger(organizationId ?? billingUserId, organizationId !== null)
  const member = individual && {
    table: organizationMemberBillingLedger,
    where: memberWhere(organizationId, billingUserId),
  }
  const sub = context?.subscription

  const accrue = async (tx: UsageTransaction) => {
    const metadata = sub && (await lockUsageSubscription(tx, sub.id)).metadata
    const retained = sub && metadata?.usageSettlements?.[usagePeriodKey(sub)]
    const captured = retained ? retained.subscription : metadata?.usageSubscription
    if (
      sub &&
      (!captured ||
        usagePeriodKey(captured) !== usagePeriodKey(sub) ||
        (organizationId &&
          (captured.id !== sub.id ||
            captured.referenceType !== 'organization' ||
            captured.referenceId !== organizationId ||
            sub.referenceId !== organizationId ||
            captured.stripeCustomerId !== sub.stripeCustomerId)))
    )
      throw new Error('Admitted billing period has no settlement receipt')
    const targets = []
    const usage: UsageAccrual = { currentUsageBefore: 0, currentUsageAfter: 0 }
    // Lock the payer before creating an individual ledger, then use the last scope's balance.
    for (const target of member ? [payer, member] : [payer]) {
      if (target === member && organizationId)
        await tx
          .insert(organizationMemberBillingLedger)
          .values({ organizationId, userId: billingUserId })
          .onConflictDoNothing()
      const [row] = await tx
        .select({ currentPeriodCost: target.table.currentPeriodCost })
        .from(target.table)
        .where(target.where)
        .for('update')
      if (!row) {
        // Deletion locks this subscription before cascading both live ledgers.
        if (target === payer && retained && organizationId) {
          const match = eq(organization.id, organizationId)
          const [team] = await tx.select({ id: organization.id }).from(organization).where(match)
          if (!team) break
        }
        logger.warn('Missing billing ledger for usage accrual', { ...source, reason })
        return null
      }
      targets.push(target)
      usage.currentUsageBefore = Number(row.currentPeriodCost)
    }
    const onboardingDebit =
      retained?.onboardingAllowanceUsd === undefined
        ? 0
        : Math.min(cost, Math.max(0, retained.onboardingAllowanceUsd - retained.currentPeriodCost))
    const updateDefaultLimit =
      onboardingDebit > 0 &&
      isOnboardingSubscription(await getPersonalEffectiveSubscription(billingUserId, tx))
    const remaining = sql`greatest(0, ${userStats.grantedOnboardingAllowanceUsd} - ${onboardingDebit})`
    for (const target of targets) {
      const [updated] = await tx
        .update(target.table)
        .set({
          totalCost: sql`total_cost + ${cost}`,
          ...(onboardingDebit > 0 && { grantedOnboardingAllowanceUsd: remaining }),
          ...(updateDefaultLimit && {
            customUsageLimit: remaining,
            customUsageLimitUpdatedAt: new Date(),
          }),
          ...(!retained && { currentPeriodCost: sql`current_period_cost + ${cost}` }),
          ...(params.isCopilotCharge && { totalCopilotCost: sql`total_copilot_cost + ${cost}` }),
          ...(params.isCopilotCharge &&
            !retained && { currentPeriodCopilotCost: sql`current_period_copilot_cost + ${cost}` }),
          lastActive: new Date(),
          ...(organizationId && { updatedAt: new Date() }),
          ...extraUpdates,
        })
        .where(target.where)
        .returning({ currentPeriodCost: target.table.currentPeriodCost })
      usage.currentUsageAfter = Number(updated.currentPeriodCost)
    }
    if (retained && sub && metadata) {
      usage.currentUsageBefore = individual
        ? (retained.memberCosts[billingUserId]?.currentPeriodCost ?? 0)
        : retained.currentPeriodCost
      usage.currentUsageAfter = usage.currentUsageBefore + cost
      if (cost === 0) return usage
      const balances: PeriodBalance[] = [retained]
      if (individual) balances.push((retained.memberCosts[billingUserId] ??= periodBalance()))
      for (const balance of balances) {
        balance.currentPeriodCost += cost
        if (params.isCopilotCharge) balance.currentPeriodCopilotCost += cost
      }
      retained.settled = retained.onboardingAllowanceUsd !== undefined
      await tx.update(subscription).set({ metadata }).where(eq(subscription.id, sub.id))
    }
    return usage
  }
  const accrued = transaction ? await accrue(transaction) : await db.transaction(accrue)
  if (accrued && !params.skipThresholdBilling) {
    await checkAndBillOverageThreshold({ ...source, billingContext: context ?? undefined })
  }
  return accrued
}

export type UsageSettlement = PeriodBalance & {
  subscription: SubscriptionWithTier
  memberCosts: Record<string, PeriodBalance>
  billedOverage: number
  settled: boolean
  ledgerReset?: boolean
  invoiceId?: string
  onboardingAllowanceUsd?: number
}
export type UsageMetadata = Record<string, unknown> & {
  usageSubscription?: SubscriptionWithTier
  usageSettlements?: Record<string, UsageSettlement>
}
export const usagePeriodKey = (
  sub: Pick<SubscriptionWithTier, 'stripeSubscriptionId' | 'periodStart' | 'tier'>
) => {
  // A pool belongs to the configured tier. Changing its quantity resizes the same balance.
  const { tier } = sub
  const scope =
    tier.ownerType === 'organization' && tier.usageScope === 'pooled'
      ? `pooled:${tier.id}`
      : tier.usageScope
  const allowance = isOnboardingSubscription(sub) ? 'onboarding' : getTierUsageAllowanceUsd(tier)
  return `${sub.stripeSubscriptionId}:${sub.periodStart ? new Date(sub.periodStart).toISOString() : ''}:${tier.ownerType}:${scope}:${allowance}`
}

/** Switch the governing ledger while retaining the terms of already admitted work. */
export async function switchSubscriptionUsage(
  previous: SubscriptionWithTier,
  next: SubscriptionWithTier,
  tx: UsageTransaction
) {
  const { resetUsageForSubscription } = await import('@/lib/billing/webhooks/invoices')
  let metadata = await snapshotSubscriptionUsage(previous, tx)
  if (previous.stripeSubscriptionId)
    await resetUsageForSubscription(
      previous,
      tx,
      metadata.usageSettlements![usagePeriodKey(previous)]
    )
  else if (isOnboardingSubscription(previous))
    await decrementGrantedOnboardingAllowanceByCurrentPeriodUsage(previous.referenceId, tx)
  // Each native row retains only its own periods. The incoming row may be resuming one.
  if (previous.id !== next.id) {
    metadata.usageSubscription = undefined
    await tx.update(subscription).set({ metadata }).where(eq(subscription.id, previous.id))
    metadata = (next.metadata ?? {}) as UsageMetadata
  }
  const key = usagePeriodKey(next)
  const resumed = metadata.usageSettlements?.[key]
  if (resumed) {
    const { table, where } = payerLedger(next.referenceId, next.tier.ownerType === 'organization')
    await tx
      .update(table)
      .set({ ...ledgerValues(resumed), billedOverageThisPeriod: String(resumed.billedOverage) })
      .where(where)
    for (const [userId, balance] of Object.entries(resumed.memberCosts))
      await tx
        .update(organizationMemberBillingLedger)
        .set(ledgerValues(balance))
        .where(memberWhere(next.referenceId, userId))
    delete metadata.usageSettlements![key]
  }
  return metadata
}

/** Retain measured closing-period balances before the existing ledger is reset/reused. */
export async function snapshotSubscriptionUsage(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select' | 'update'>
) {
  const row = await lockUsageSubscription(tx, sub.id)
  const { metadata } = row
  const key = usagePeriodKey(sub)
  if (metadata.usageSettlements?.[key]) return metadata
  const organization = sub.referenceType === 'organization'
  const { table, where } = payerLedger(sub.referenceId, organization)
  const [ledger] = await tx.select().from(table).where(where).for('update')
  const members =
    organization && usesIndividualBillingLedger(sub.tier)
      ? await tx
          .select()
          .from(organizationMemberBillingLedger)
          .where(eq(organizationMemberBillingLedger.organizationId, sub.referenceId))
          .orderBy(organizationMemberBillingLedger.userId)
          .for('update')
      : []
  const defaultPeriod = isOnboardingSubscription(sub)
  // A seat edit can commit before its webhook. Never borrow seats from a later period or plan.
  const captured = { ...sub, metadata: null }
  if (
    organization &&
    sub.tier.usageScope === 'pooled' &&
    row.billingTierId === sub.billingTierId &&
    usagePeriodKey({ ...row, tier: sub.tier }) === key
  )
    captured.seats = row.seats
  const receipt: UsageSettlement = {
    subscription: captured,
    ...periodBalance(ledger),
    memberCosts: Object.fromEntries(
      members.map((member) => [member.userId, periodBalance(member)])
    ),
    billedOverage: Number(ledger?.billedOverageThisPeriod ?? 0),
    settled: defaultPeriod,
  }
  if (defaultPeriod)
    receipt.onboardingAllowanceUsd = Number(
      ledger && 'grantedOnboardingAllowanceUsd' in ledger ? ledger.grantedOnboardingAllowanceUsd : 0
    )
  const updated = {
    ...metadata,
    usageSettlements: { ...metadata.usageSettlements, [key]: receipt },
  }
  await tx.update(subscription).set({ metadata: updated }).where(eq(subscription.id, row.id))
  return updated
}

export function settlementOverage(receipt: UsageSettlement) {
  const { subscription: sub, memberCosts, currentPeriodCost } = receipt
  if (sub.referenceType !== 'organization' || !usesIndividualBillingLedger(sub.tier))
    return Math.max(0, currentPeriodCost - getSubscriptionUsageAllowanceUsd(sub))
  const allowance = getTierUsageAllowanceUsd(sub.tier)
  return Object.values(memberCosts).reduce(
    (sum, balance) => sum + Math.max(0, balance.currentPeriodCost - allowance),
    0
  )
}

export class UnsettledSubscriptionWorkError extends Error {
  constructor() {
    super('Subscription has unfinished work or measured charges')
  }
}

export function unaccountedUsage() {
  return and(
    inArray(idempotencyKey.namespace, ['function-execution', 'copilot-usage']),
    sql`${idempotencyKey.result}->>'accounted' = 'false'`
  )
}

export async function assertSubscriptionWorkSettled(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select'>
) {
  const pending = await tx
    .select({
      captured: sql<SubscriptionWithTier>`${pendingExecution.payload}->'billingContext'->'subscription'`,
    })
    .from(pendingExecution)
    .where(
      sql`${pendingExecution.payload}->'billingContext'->'subscription'->>'stripeSubscriptionId' = ${sub.stripeSubscriptionId} and ${pendingExecution.payload}->'billingContext'->'subscription'->>'periodStart' is not distinct from ${sub.periodStart ? new Date(sub.periodStart).toISOString() : null}`
    )
  const logs = await tx
    .select({
      captured: sql<SubscriptionWithTier>`${workflowExecutionLogs.executionData}->'billing'->'context'->'subscription'`,
      endedAt: workflowExecutionLogs.endedAt,
      executionData: workflowExecutionLogs.executionData,
    })
    .from(workflowExecutionLogs)
    .where(
      sql`${workflowExecutionLogs.executionData}->'billing'->'context'->'subscription'->>'stripeSubscriptionId' = ${sub.stripeSubscriptionId} and ${workflowExecutionLogs.executionData}->'billing'->'context'->'subscription'->>'periodStart' is not distinct from ${sub.periodStart ? new Date(sub.periodStart).toISOString() : null}`
    )
  const measurements = await tx
    .select({
      captured: sql<SubscriptionWithTier>`${idempotencyKey.result}->'billingContext'->'subscription'`,
    })
    .from(idempotencyKey)
    .where(
      and(
        unaccountedUsage(),
        sql`${idempotencyKey.result}->'billingContext'->'subscription'->>'stripeSubscriptionId' = ${sub.stripeSubscriptionId} and ${idempotencyKey.result}->'billingContext'->'subscription'->>'periodStart' is not distinct from ${sub.periodStart ? new Date(sub.periodStart).toISOString() : null}`
      )
    )
  const sameContract = ({ captured }: { captured: SubscriptionWithTier }) =>
    usagePeriodKey(captured) === usagePeriodKey(sub)
  if (
    pending.some(sameContract) ||
    measurements.some(sameContract) ||
    logs.filter(sameContract).some(hasUnsettledWorkflowUsage)
  )
    throw new UnsettledSubscriptionWorkError()
}

/** Find retained periods after native personal-row reuse without changing its current contract. */
export async function getSubscriptionUsagePeriods(stripeSubscriptionId: string) {
  const records = await db
    .select({ metadata: subscription.metadata })
    .from(subscription)
    .where(
      or(
        eq(subscription.stripeSubscriptionId, stripeSubscriptionId),
        sql`(${subscription.metadata}->'usageSettlements')::jsonb @? ${`$.* ? (@.subscription.stripeSubscriptionId == ${JSON.stringify(stripeSubscriptionId)})`}::jsonpath`
      )
    )
  return records.flatMap(({ metadata }) => {
    const usage = (metadata ?? {}) as UsageMetadata
    const periods = new Map(
      Object.entries(usage.usageSettlements ?? {}).map(([key, receipt]) => [
        key,
        receipt.subscription,
      ])
    )
    if (usage.usageSubscription && !periods.has(usagePeriodKey(usage.usageSubscription)))
      periods.set(usagePeriodKey(usage.usageSubscription), usage.usageSubscription)
    return [...periods.values()].filter((sub) => sub.stripeSubscriptionId === stripeSubscriptionId)
  })
}
