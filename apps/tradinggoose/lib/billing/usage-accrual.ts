import { db } from '@tradinggoose/db'
import {
  organizationBillingLedger,
  organizationMemberBillingLedger,
  subscription,
  userStats,
  workflowExecutionLogs,
} from '@tradinggoose/db/schema'
import { and, eq, or, type SQL, sql } from 'drizzle-orm'
import { lockBillingAccount, readEffectiveSubscription } from '@/lib/billing/core/subscription'
import {
  decrementGrantedOnboardingAllowanceByCurrentPeriodUsage,
  personalLimits,
} from '@/lib/billing/core/usage'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { requireBillingLedger } from '@/lib/billing/subscriptions/utils'
import { getSettlementAmounts, settleOverage } from '@/lib/billing/threshold-billing'
import {
  getBillingTierById,
  isOnboardingSubscription,
  type SubscriptionWithTier,
  usesIndividualBillingLedger,
} from '@/lib/billing/tiers'
import type { WorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'
import {
  type ExecutionBilling,
  hasUnsettledWorkflowUsage,
} from '@/lib/logs/execution/logging-factory'

const logger = createLogger('BillingUsageAccrual')
export type UsageTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export type UsageAccrual = {
  currentUsageBefore: number
  currentUsageAfter: number
  retained: boolean
}

function periodBalance(
  row: Pick<typeof userStats.$inferSelect, 'currentPeriodCost' | 'currentPeriodCopilotCost'>
) {
  return {
    currentPeriodCost: Number(row.currentPeriodCost),
    currentPeriodCopilotCost: Number(row.currentPeriodCopilotCost),
  }
}
type PeriodBalance = ReturnType<typeof periodBalance>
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

// Rates belong to the admitted work. Allowances follow the catalog until the period closes.
export async function readUsageTier(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select'>
) {
  if (isOnboardingSubscription(sub)) return sub.tier
  const tier = await getBillingTierById(sub.tier.id, tx)
  if (!tier) throw new Error('Missing billing tier for usage')
  return tier
}

// Accrual and settlement must agree about which locked period owns this admission.
async function lockAdmittedPeriod(
  tx: UsageTransaction,
  sub: SubscriptionWithTier,
  owner: WorkspaceBillingContext['billingOwner']
) {
  const row = await lockUsageSubscription(tx, sub.id)
  const key = usagePeriodKey(sub)
  const retained = row.metadata.usageSettlements?.[key]
  const captured = retained ? retained.subscription : row.metadata.usageSubscription
  if (
    !captured ||
    usagePeriodKey(captured) !== key ||
    captured.id !== sub.id ||
    captured.referenceType !== owner.type ||
    sub.referenceType !== owner.type ||
    captured.referenceId !== sub.referenceId ||
    captured.referenceId !==
      (owner.type === 'organization' ? owner.organizationId : owner.userId) ||
    (sub.stripeSubscriptionId && captured.stripeCustomerId !== sub.stripeCustomerId)
  )
    throw new Error('Admitted billing period has no settlement receipt')
  return { row, key, retained, captured }
}

type UsageSource = {
  userId: string
  workspaceId?: string | null
  workflowId?: string | null
  billingContext: WorkspaceBillingContext
}

export async function accrueUserUsageCost(
  params: UsageSource & {
    cost: number
    isCopilotCharge?: boolean
    extraUpdates?: Partial<Record<`total${string}`, SQL>>
    reason: string
  },
  transaction?: UsageTransaction
) {
  const { billingContext: context, cost, extraUpdates = {} } = params
  if (!Number.isFinite(cost) || cost < 0) throw new Error('Invalid usage cost')
  if (cost === 0 && Object.keys(extraUpdates).length === 0) return
  const { billingUserId, billingOwner } = context
  const organizationId = billingOwner.type === 'organization' ? billingOwner.organizationId : null
  if (
    !billingUserId ||
    (billingOwner.type === 'user' ? billingOwner.userId !== billingUserId : !organizationId)
  )
    throw new Error('Invalid admitted billing owner')
  const individual = organizationId !== null && context.scopeType === 'organization_member'
  const payerId = organizationId ?? billingUserId
  const chargeId = individual ? billingUserId : payerId
  const payer = payerLedger(payerId, organizationId !== null)
  const member = individual && {
    table: organizationMemberBillingLedger,
    where: memberWhere(organizationId, billingUserId),
  }
  const sub = context.subscription

  const accrue = async (tx: UsageTransaction) => {
    const account = sub && (await lockBillingAccount(tx, sub))
    const period = sub && (await lockAdmittedPeriod(tx, sub, billingOwner))
    const retained = period?.retained
    const changes = new Map<string, UsageMetadata>()
    const snapshots = retained ? [retained] : []
    let live = !retained
    const shared = retained?.billedAtHandover !== undefined && cost > 0 && sharedPeriod(retained)
    if (shared && retained) {
      const { referenceType, referenceId } = retained.subscription
      const rank = retained.opening?.rank ?? 0
      const later = `$.*.opening ? (@.sharedPeriod == ${JSON.stringify(shared)} && @.rank > ${rank})`
      const rows = await tx
        .select({ id: subscription.id, metadata: subscription.metadata })
        .from(subscription)
        .where(
          and(
            eq(subscription.referenceType, referenceType),
            eq(subscription.referenceId, referenceId),
            or(
              sql`(${subscription.metadata}->'usageSettlements')::jsonb @? ${later}::jsonpath`,
              sql`${subscription.metadata}->'usageOpening'->>'sharedPeriod' = ${shared}`
            )
          )
        )
        .orderBy(subscription.id)
        .for('update')
      for (const { id, metadata } of rows) {
        const data = id === period.row.id ? period.row.metadata : (metadata as UsageMetadata)
        const advance = (opening?: UsageOpening) => {
          if (opening?.sharedPeriod !== shared || opening.rank <= rank) return false
          for (const range of opening.prior) {
            if (range.rank <= rank || range.id !== chargeId) continue
            range.end += cost
            changes.set(id, data)
          }
          return true
        }
        if (data.usageSubscription && advance(data.usageOpening)) live = true
        for (const saved of Object.values(data.usageSettlements ?? {})) {
          if (!advance(saved.opening)) continue
          snapshots.push(saved)
          changes.set(id, data)
        }
      }
    }
    const targets = []
    const usage: UsageAccrual = {
      currentUsageBefore: 0,
      currentUsageAfter: 0,
      retained: Boolean(retained),
    }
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
      // Team deletion cascades both ledgers but leaves the subscription's retained periods.
      if (!row && target === payer && retained && organizationId && !account) break
      usage.currentUsageBefore = Number(requireBillingLedger(row, params.reason).currentPeriodCost)
      targets.push(target)
    }
    const onboardingDebit =
      retained?.onboardingAllowanceUsd === undefined
        ? 0
        : Math.min(cost, Math.max(0, retained.onboardingAllowanceUsd - retained.currentPeriodCost))
    const updateDefaultLimit =
      onboardingDebit > 0 &&
      isOnboardingSubscription(
        await readEffectiveSubscription({ referenceType: 'user', referenceId: billingUserId }, tx)
      )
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
          ...(live && { currentPeriodCost: sql`current_period_cost + ${cost}` }),
          ...(params.isCopilotCharge && { totalCopilotCost: sql`total_copilot_cost + ${cost}` }),
          ...(params.isCopilotCharge &&
            live && { currentPeriodCopilotCost: sql`current_period_copilot_cost + ${cost}` }),
          lastActive: new Date(),
          ...(organizationId && { updatedAt: new Date() }),
          ...extraUpdates,
        })
        .where(target.where)
        .returning({ currentPeriodCost: target.table.currentPeriodCost })
      usage.currentUsageAfter = Number(updated.currentPeriodCost)
    }
    if (retained) {
      usage.currentUsageBefore = individual
        ? (retained.memberCosts[billingUserId]?.currentPeriodCost ?? 0)
        : retained.currentPeriodCost
      usage.currentUsageAfter = usage.currentUsageBefore + cost
    }
    if (!period || cost === 0) return usage
    const opening = retained ? retained.opening : period.row.metadata.usageOpening
    if (opening) opening.charges[chargeId] = (opening.charges[chargeId] ?? 0) + cost
    // Later snapshots inherit consumption, never the earlier contract's invoice.
    const addCost = (balance: PeriodBalance) => {
      balance.currentPeriodCost += cost
      if (params.isCopilotCharge) balance.currentPeriodCopilotCost += cost
    }
    for (const snapshot of snapshots) {
      addCost(snapshot)
      if (individual) {
        snapshot.memberCosts[billingUserId] ??= {
          currentPeriodCost: 0,
          currentPeriodCopilotCost: 0,
        }
        addCost(snapshot.memberCosts[billingUserId])
      }
      if (snapshot === retained) snapshot.settled = snapshot.onboardingAllowanceUsd !== undefined
      else if (
        snapshot.settled &&
        getSettlementAmounts(snapshot).currentOverage > snapshot.billedOverage
      )
        snapshot.settled = false
    }
    if (retained || opening) changes.set(period.row.id, period.row.metadata)
    for (const [id, metadata] of changes)
      await tx.update(subscription).set({ metadata }).where(eq(subscription.id, id))
    return usage
  }
  if (transaction) return accrue(transaction)
  const accrued = await db.transaction(accrue)
  await checkAndBillOverageThreshold({ ...params, retained: accrued.retained })
  return accrued
}

// Share allowance across ranked periods, but invoice only each contract's own charges.
type UsageOpening = {
  sharedPeriod: string
  rank: number
  charges: Record<string, number>
  // Only measured intervals owned by this contract, independent of the allowance.
  prior: { id: string; rank: number; end: number; cost: number }[]
  billedOffset: number
}
export type UsageSettlement = PeriodBalance & {
  opening?: UsageOpening
  billedAtHandover?: number
  subscription: SubscriptionWithTier
  memberCosts: Record<string, PeriodBalance>
  billedOverage: number
  settled: boolean
  ledgerReset?: boolean
  invoiceId?: string
  onboardingAllowanceUsd?: number
  personalUsageLimit?: number
}
const ledgerBilledOverage = (receipt?: UsageSettlement) =>
  (receipt?.billedOverage ?? 0) - (receipt?.opening?.billedOffset ?? 0)

export type UsageMetadata = Record<string, unknown> & {
  usageOpening?: UsageOpening
  paymentFailureNotices?: string[]
  usageSubscription?: SubscriptionWithTier
  usageSettlements?: Record<string, UsageSettlement>
}
export const usagePeriodKey = (
  sub: Pick<SubscriptionWithTier, 'stripeSubscriptionId' | 'periodStart' | 'tier'>
) =>
  `${sub.stripeSubscriptionId}:${sub.tier.usageScope}:${sub.periodStart ? new Date(sub.periodStart).toISOString() : ''}`

export async function resetUsageForSubscription(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'update'>,
  receipt?: UsageSettlement,
  resumed?: UsageSettlement
) {
  // Late charges can reopen settlement, but the closing ledger only rotates once.
  if (receipt?.ledgerReset) return
  if (receipt) receipt.ledgerReset = true
  const rotate = receipt || !resumed
  const members = organizationMemberBillingLedger
  const reset = (table: typeof userStats | typeof organizationBillingLedger | typeof members) => {
    // Rotate all actors in one update, including members with no usage in the returning scope.
    const costs = resumed && table === members ? JSON.stringify(resumed.memberCosts) : null
    const amount = (field: 'currentPeriodCost' | 'currentPeriodCopilotCost') =>
      costs
        ? sql`coalesce((${costs}::jsonb -> ${members.userId} ->> ${field}::text)::numeric, 0)`
        : String(resumed?.[field] ?? 0)
    return {
      ...(rotate && {
        lastPeriodCost: sql`${table.currentPeriodCost}`,
        lastPeriodCopilotCost: sql`${table.currentPeriodCopilotCost}`,
      }),
      currentPeriodCost: amount('currentPeriodCost'),
      currentPeriodCopilotCost: amount('currentPeriodCopilotCost'),
    }
  }
  if (sub.referenceType !== 'organization') {
    await tx
      .update(userStats)
      .set({ ...reset(userStats), billedOverageThisPeriod: String(ledgerBilledOverage(resumed)) })
      .where(eq(userStats.userId, sub.referenceId))
    return
  }
  const [ledger] = await tx
    .update(organizationBillingLedger)
    .set({
      ...reset(organizationBillingLedger),
      billedOverageThisPeriod: String(ledgerBilledOverage(resumed)),
      updatedAt: new Date(),
    })
    .where(eq(organizationBillingLedger.organizationId, sub.referenceId))
    .returning({ id: organizationBillingLedger.organizationId })
  if (ledger)
    await tx
      .update(members)
      .set({ ...reset(members), updatedAt: new Date() })
      .where(eq(members.organizationId, sub.referenceId))
}

const sharedPeriod = (receipt: UsageSettlement) =>
  receipt.opening?.sharedPeriod ?? usagePeriodKey(receipt.subscription)

export async function carryUsageBalance(
  outgoing: UsageSettlement,
  returning: UsageSettlement | undefined,
  tx: Pick<UsageTransaction, 'update'>,
  closing?: UsageSettlement
): Promise<UsageOpening> {
  outgoing.billedAtHandover = outgoing.billedOverage
  const billed = returning ? returning.billedOverage - returning.billedAtHandover! : 0
  const shared = { ...outgoing, billedOverage: outgoing.billedOverage + billed }
  if (closing || billed) await resetUsageForSubscription(shared.subscription, tx, closing, shared)
  return {
    sharedPeriod: sharedPeriod(outgoing),
    rank: (outgoing.opening?.rank ?? 0) + 1,
    charges: {},
    prior: returning ? getSettlementAmounts(returning).ranges : [],
    billedOffset: (returning?.billedOverage ?? 0) - ledgerBilledOverage(shared),
  }
}

export async function closeUsagePeriod(
  previous: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select' | 'update'>,
  resumed?: UsageSettlement
) {
  const metadata = await snapshotSubscriptionUsage(previous, tx)
  if (previous.stripeSubscriptionId)
    await resetUsageForSubscription(
      previous,
      tx,
      metadata.usageSettlements![usagePeriodKey(previous)],
      resumed
    )
  else if (isOnboardingSubscription(previous)) {
    await decrementGrantedOnboardingAllowanceByCurrentPeriodUsage(previous.referenceId, tx)
    if (resumed) await resetUsageForSubscription(resumed.subscription, tx, undefined, resumed)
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
  const receipt = await readPeriodBalance(sub, row, tx)
  const updated = {
    ...metadata,
    usageOpening: undefined,
    usageSettlements: { ...metadata.usageSettlements, [key]: receipt },
  }
  await tx.update(subscription).set({ metadata: updated }).where(eq(subscription.id, row.id))
  return updated
}

async function readPeriodBalance(
  sub: SubscriptionWithTier,
  row: Awaited<ReturnType<typeof lockUsageSubscription>>,
  tx: Pick<UsageTransaction, 'select'>
) {
  const { metadata } = row
  const organization = sub.referenceType === 'organization'
  const { table, where } = payerLedger(sub.referenceId, organization)
  const [payer] = await tx.select().from(table).where(where).for('update')
  const ledger = requireBillingLedger(payer, 'period settlement')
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
  const captured = { ...sub, tier: await readUsageTier(sub, tx), metadata: null }
  // A seat edit can commit before its webhook. Never borrow seats from a later period or plan.
  if (
    organization &&
    sub.tier.usageScope === 'pooled' &&
    row.billingTierId === sub.billingTierId &&
    usagePeriodKey({ ...row, tier: sub.tier }) === usagePeriodKey(sub)
  )
    captured.seats = row.seats
  const receipt: UsageSettlement = {
    subscription: captured,
    ...periodBalance(ledger),
    memberCosts: Object.fromEntries(
      members.map((member) => [member.userId, periodBalance(member)])
    ),
    opening: metadata.usageOpening,
    billedOverage:
      Number(ledger.billedOverageThisPeriod) + (metadata.usageOpening?.billedOffset ?? 0),
    settled: defaultPeriod,
  }
  if ('grantedOnboardingAllowanceUsd' in ledger) {
    receipt.personalUsageLimit = personalLimits(captured, ledger).currentLimit
    if (defaultPeriod) receipt.onboardingAllowanceUsd = Number(ledger.grantedOnboardingAllowanceUsd)
  }
  return receipt
}

class UnsettledSubscriptionWorkError extends Error {
  constructor(readonly completed: string[]) {
    super('Subscription has unaccounted usage')
  }
}

export async function assertSubscriptionWorkSettled(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select'>
) {
  const start = sub.periodStart ? new Date(sub.periodStart).toISOString() : null
  const captured = sql`${workflowExecutionLogs.executionData}->'billing'->'context'->'subscription'`
  const logs = await tx
    .select({
      executionId: workflowExecutionLogs.executionId,
      endedAt: workflowExecutionLogs.endedAt,
      billing: sql<ExecutionBilling>`${workflowExecutionLogs.executionData}->'billing'`,
    })
    .from(workflowExecutionLogs)
    .where(
      sql`${captured}->>'stripeSubscriptionId' = ${sub.stripeSubscriptionId} and ${captured}->>'periodStart' is not distinct from ${start} and ${captured}->'tier'->>'usageScope' = ${sub.tier.usageScope}`
    )
  const pending = logs.filter(({ billing }) => hasUnsettledWorkflowUsage(billing))
  if (pending.length)
    throw new UnsettledSubscriptionWorkError(
      pending.filter((log) => log.endedAt).map((log) => log.executionId)
    )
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
    const { usageSettlements, usageSubscription } = (metadata ?? {}) as UsageMetadata
    const periods = Object.values(usageSettlements ?? {}).map((receipt) => receipt.subscription)
    if (usageSubscription && !usageSettlements?.[usagePeriodKey(usageSubscription)])
      periods.push(usageSubscription)
    return periods.filter((sub) => sub.stripeSubscriptionId === stripeSubscriptionId)
  })
}

export async function checkAndBillOverageThreshold(source: UsageSource & { retained?: boolean }) {
  const { billingContext: context, userId, workspaceId, workflowId } = source
  const sub = context.subscription
  if (!sub?.stripeSubscriptionId) return
  // Preserve the committed period if collection fails before it can lock the subscription again.
  let closing = source.retained
  try {
    await db.transaction(async (tx) => {
      const { row, key, retained, captured } = await lockAdmittedPeriod(
        tx,
        sub,
        context.billingOwner
      )
      closing = Boolean(retained)
      if (retained) return settleClosedPeriod(row.metadata, retained, tx)
      const { overageThresholdDollars: threshold } = await getResolvedBillingSettings(tx)
      const receipt = await readPeriodBalance(captured, row, tx)
      const before = receipt.billedOverage
      await settleOverage(receipt, key, {
        threshold,
        scope: {
          actorUserId: context.actorUserId ?? userId,
          billingUserId: context.billingUserId,
          billingScopeType: context.scopeType,
          billingScopeId: context.scopeId,
          workspaceId: workspaceId ?? '',
          workflowId: workflowId ?? '',
        },
      })
      const amount = receipt.billedOverage - before
      if (!amount) return
      const team = captured.referenceType === 'organization'
      const { table, where } = payerLedger(captured.referenceId, team)
      await tx
        .update(table)
        .set({
          billedOverageThisPeriod: sql`${table.billedOverageThisPeriod} + ${amount}`,
          ...(team && { updatedAt: new Date() }),
        })
        .where(where)
    })
  } catch (error) {
    // Retries have no accrual hint. Only confirmed live periods can skip failed collection.
    if (closing !== false && !(error instanceof UnsettledSubscriptionWorkError)) throw error
    logger.error('Error in threshold billing check', { userId, workspaceId, workflowId, error })
  }
}

export async function settleClosedPeriod(
  metadata: UsageMetadata,
  receipt: UsageSettlement,
  tx: UsageTransaction,
  type: 'final_overage_billing' | 'overage_billing' = 'final_overage_billing'
) {
  if (receipt.settled) return
  const sub = receipt.subscription
  await assertSubscriptionWorkSettled(sub, tx)
  const key = usagePeriodKey(sub)
  await settleOverage(receipt, key, type)
  receipt.settled = true
  const captured = metadata.usageSubscription
  if (captured && usagePeriodKey(captured) === key) {
    const owner = await readEffectiveSubscription(sub, tx)
    if (!owner) await resetUsageForSubscription(sub, tx, receipt)
    // Personal restoration needs the outgoing identity even if a read beats the callback.
    if (!owner && sub.referenceType === 'organization') metadata.usageSubscription = undefined
  }
  await tx.update(subscription).set({ metadata }).where(eq(subscription.id, sub.id))
}

export async function settleUsagePeriods(
  periods: SubscriptionWithTier[],
  type?: 'overage_billing'
) {
  // Each period commits independently. Keep the first failure retryable after trying the rest.
  let failure: unknown
  for (const sub of periods) {
    const settle = async (tx: UsageTransaction) => {
      const { metadata } = await lockUsageSubscription(tx, sub.id)
      const receipt = metadata.usageSettlements?.[usagePeriodKey(sub)]
      if (receipt) await settleClosedPeriod(metadata, receipt, tx, type)
    }
    try {
      await db.transaction(settle).catch(async (error) => {
        if (!(error instanceof UnsettledSubscriptionWorkError) || !error.completed.length)
          throw error
        // Release the subscription lock before taking log → subscription locks.
        const { executionLogger } = await import('@/lib/logs/execution/logger')
        for (const id of error.completed) await executionLogger.settleWorkflowExecutionUsage(id)
        await db.transaction(settle)
      })
    } catch (error) {
      failure ??= error
    }
  }
  if (failure) throw failure
}
