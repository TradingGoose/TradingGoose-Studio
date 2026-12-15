import { db } from '@tradinggoose/db'
import {
  idempotencyKey,
  organizationBillingLedger,
  organizationMemberBillingLedger,
  pendingExecution,
  subscription,
  userStats,
  workflowExecutionLogs,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { getPersonalEffectiveSubscription } from '@/lib/billing/core/subscription'
import { decrementGrantedOnboardingAllowanceByCurrentPeriodUsage } from '@/lib/billing/core/usage'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierUsageAllowanceUsd,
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

export async function accrueUserUsageCost(
  params: {
    userId: string
    workspaceId?: string | null
    workflowId?: string | null
    cost: number
    extraUpdates?: Record<string, any>
    skipThresholdBilling?: boolean
    billingContext?: WorkspaceBillingContext
    reason: string
  },
  transaction?: UsageTransaction
): Promise<UsageAccrual | null> {
  const { userId, workspaceId, workflowId, cost, extraUpdates = {}, reason } = params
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
  const targets = organizationId
    ? [
        {
          table: organizationBillingLedger,
          where: eq(organizationBillingLedger.organizationId, organizationId),
        },
        ...(context?.scopeType === 'organization_member'
          ? [
              {
                table: organizationMemberBillingLedger,
                where: and(
                  eq(organizationMemberBillingLedger.organizationId, organizationId),
                  eq(organizationMemberBillingLedger.userId, billingUserId)
                ),
              },
            ]
          : []),
      ]
    : [{ table: userStats, where: eq(userStats.userId, billingUserId) }]

  const accrue = async (tx: UsageTransaction) => {
    let retained: UsageSettlement | undefined
    let metadata: UsageMetadata | undefined
    if (context?.subscription) {
      const [record] = await tx
        .select()
        .from(subscription)
        .where(eq(subscription.id, context.subscription.id))
        .for('update')
      if (!record) throw new Error('Billing subscription disappeared')
      metadata = (record.metadata ?? {}) as UsageMetadata
      retained = metadata.usageSettlements?.[usagePeriodKey(context.subscription)]
      if (
        !retained &&
        (!metadata.usageSubscription ||
          usagePeriodKey(metadata.usageSubscription) !== usagePeriodKey(context.subscription))
      )
        throw new Error('Admitted billing period has no settlement receipt')
    }
    if (organizationId && context?.scopeType === 'organization_member') {
      await tx
        .insert(organizationMemberBillingLedger)
        .values({ organizationId, userId: billingUserId })
        .onConflictDoNothing()
    }
    const usage: UsageAccrual = { currentUsageBefore: 0, currentUsageAfter: 0 }
    // Lock every required ledger before changing either organization/member total.
    // The last target is the effective scope: the member ledger for individual organization usage.
    for (const target of targets) {
      const [row] = await tx
        .select({ currentPeriodCost: target.table.currentPeriodCost })
        .from(target.table)
        .where(target.where)
        .for('update')
      if (!row) {
        logger.warn('Usage cost accrual skipped - billing ledger record not found', {
          userId,
          workspaceId,
          workflowId,
          reason,
        })
        return null
      }
      usage.currentUsageBefore = retained
        ? context?.scopeType === 'organization_member'
          ? (retained.memberCosts[billingUserId] ?? 0)
          : retained.currentPeriodCost
        : Number(row.currentPeriodCost)
    }
    const onboardingDebit =
      retained?.onboardingAllowanceUsd === undefined
        ? 0
        : Math.min(cost, Math.max(0, retained.onboardingAllowanceUsd - retained.currentPeriodCost))
    const currentPersonalSubscription =
      onboardingDebit > 0 ? await getPersonalEffectiveSubscription(billingUserId, tx) : null
    const updateDefaultLimit =
      currentPersonalSubscription?.tier.isDefault &&
      !currentPersonalSubscription.stripeSubscriptionId
    for (const target of targets) {
      const [updated] = await tx
        .update(target.table)
        .set({
          totalCost: sql`total_cost + ${cost}`,
          ...(onboardingDebit > 0
            ? {
                grantedOnboardingAllowanceUsd: sql`greatest(0, ${userStats.grantedOnboardingAllowanceUsd} - ${onboardingDebit})`,
                ...(updateDefaultLimit
                  ? {
                      customUsageLimit: sql`greatest(0, ${userStats.grantedOnboardingAllowanceUsd} - ${onboardingDebit})`,
                      customUsageLimitUpdatedAt: new Date(),
                    }
                  : {}),
              }
            : {}),
          ...(!retained ? { currentPeriodCost: sql`current_period_cost + ${cost}` } : {}),
          lastActive: new Date(),
          ...(organizationId ? { updatedAt: new Date() } : {}),
          ...Object.fromEntries(
            Object.entries(extraUpdates).filter(
              ([key]) => !retained || !key.startsWith('currentPeriod')
            )
          ),
        })
        .where(target.where)
        .returning({ currentPeriodCost: target.table.currentPeriodCost })
      usage.currentUsageAfter = Number(updated.currentPeriodCost)
    }
    if (retained && context?.subscription && metadata) {
      usage.currentUsageAfter = usage.currentUsageBefore + cost
      if (cost === 0) return usage
      retained.currentPeriodCost += cost
      if (context.scopeType === 'organization_member')
        retained.memberCosts[billingUserId] = (retained.memberCosts[billingUserId] ?? 0) + cost
      retained.settled = retained.onboardingAllowanceUsd !== undefined
      await tx
        .update(subscription)
        .set({ metadata })
        .where(eq(subscription.id, context.subscription.id))
    }
    return usage
  }
  const accrued = transaction ? await accrue(transaction) : await db.transaction(accrue)
  if (accrued && !params.skipThresholdBilling) {
    await checkAndBillOverageThreshold({
      userId,
      workspaceId,
      workflowId,
      billingContext: context ?? undefined,
    })
  }
  return accrued
}

export type UsageSettlement = {
  subscription: SubscriptionWithTier
  currentPeriodCost: number
  memberCosts: Record<string, number>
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
  const allowance =
    !sub.stripeSubscriptionId && tier.isDefault ? 'onboarding' : getTierUsageAllowanceUsd(tier)
  return `${sub.stripeSubscriptionId}:${sub.periodStart ? new Date(sub.periodStart).toISOString() : ''}:${tier.ownerType}:${scope}:${allowance}`
}

/** Switch the governing ledger while retaining the terms of already admitted work. */
export async function switchSubscriptionUsage(
  previous: SubscriptionWithTier,
  next: SubscriptionWithTier,
  tx: UsageTransaction
) {
  const { resetUsageForSubscription } = await import('@/lib/billing/webhooks/invoices')
  const metadata = await snapshotSubscriptionUsage(previous, tx)
  if (previous.stripeSubscriptionId)
    await resetUsageForSubscription(
      previous,
      tx,
      metadata.usageSettlements![usagePeriodKey(previous)]
    )
  else if (previous.tier.isDefault && previous.referenceType === 'user')
    await decrementGrantedOnboardingAllowanceByCurrentPeriodUsage(previous.referenceId, tx)
  // Close the outgoing period before resuming an earlier balance on the same ledger.
  const resumed = metadata.usageSettlements?.[usagePeriodKey(next)]
  if (resumed) {
    const team = next.tier.ownerType === 'organization'
    const table = team ? organizationBillingLedger : userStats
    await tx
      .update(table)
      .set({
        currentPeriodCost: String(resumed.currentPeriodCost),
        billedOverageThisPeriod: String(resumed.billedOverage),
      })
      .where(
        team
          ? eq(organizationBillingLedger.organizationId, next.referenceId)
          : eq(userStats.userId, next.referenceId)
      )
    for (const [userId, cost] of Object.entries(resumed.memberCosts))
      await tx
        .update(organizationMemberBillingLedger)
        .set({ currentPeriodCost: String(cost) })
        .where(
          and(
            eq(organizationMemberBillingLedger.organizationId, next.referenceId),
            eq(organizationMemberBillingLedger.userId, userId)
          )
        )
    delete metadata.usageSettlements![usagePeriodKey(next)]
  }
  return metadata
}

/** Retain measured closing-period balances before the existing ledger is reset/reused. */
export async function snapshotSubscriptionUsage(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select' | 'update'>
) {
  const [row] = await tx
    .select()
    .from(subscription)
    .where(eq(subscription.id, sub.id))
    .for('update')
  if (!row) throw new Error('Billing subscription disappeared')
  const metadata = (row.metadata ?? {}) as UsageMetadata
  const key = usagePeriodKey(sub)
  if (metadata.usageSettlements?.[key]) return metadata
  const organization = sub.referenceType === 'organization'
  const table = organization ? organizationBillingLedger : userStats
  const where = organization
    ? eq(organizationBillingLedger.organizationId, sub.referenceId)
    : eq(userStats.userId, sub.referenceId)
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
  const defaultPeriod =
    !sub.stripeSubscriptionId && sub.referenceType === 'user' && sub.tier.isDefault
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
    currentPeriodCost: Number(ledger?.currentPeriodCost ?? 0),
    memberCosts: Object.fromEntries(
      members.map((member) => [member.userId, Number(member.currentPeriodCost)])
    ),
    billedOverage: Number(ledger?.billedOverageThisPeriod ?? 0),
    settled: defaultPeriod,
    ...(defaultPeriod
      ? {
          onboardingAllowanceUsd: Number(
            (ledger as typeof userStats.$inferSelect | undefined)?.grantedOnboardingAllowanceUsd ??
              0
          ),
        }
      : {}),
  }
  const updated = {
    ...metadata,
    usageSettlements: { ...metadata.usageSettlements, [key]: receipt },
  }
  await tx.update(subscription).set({ metadata: updated }).where(eq(subscription.id, row.id))
  return updated
}

export function settlementOverage(receipt: UsageSettlement) {
  return receipt.subscription.referenceType === 'organization' &&
    usesIndividualBillingLedger(receipt.subscription.tier)
    ? Object.values(receipt.memberCosts).reduce(
        (sum, cost) =>
          sum + Math.max(0, cost - getTierUsageAllowanceUsd(receipt.subscription.tier)),
        0
      )
    : Math.max(
        0,
        receipt.currentPeriodCost - getSubscriptionUsageAllowanceUsd(receipt.subscription)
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
