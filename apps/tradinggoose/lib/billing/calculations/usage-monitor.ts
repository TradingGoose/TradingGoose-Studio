import { db } from '@tradinggoose/db'
import { organizationBillingLedger, organizationMemberBillingLedger } from '@tradinggoose/db/schema'
import { eq, sql } from 'drizzle-orm'
import {
  compareUsage,
  lockBillingAccount,
  personalCap,
  readUserStats,
} from '@/lib/billing/core/subscription'
import { getUserUsageData } from '@/lib/billing/core/usage'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { requireBillingLedger } from '@/lib/billing/subscriptions/utils'
import { isOnboardingSubscription } from '@/lib/billing/tiers'
import {
  isUsagePeriodLive,
  lockUsageSubscription,
  memberWhere,
  readPooledUsageLimit,
  readUsageTier,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import {
  resolveWorkflowBillingContext,
  resolveWorkspaceBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('UsageMonitor')

function unlimitedUsage(currentUsage: number) {
  return { isExceeded: false, currentUsage, limit: Number.MAX_SAFE_INTEGER }
}

function usageStatus(
  { currentUsage, limit, isExceeded }: Awaited<ReturnType<typeof compareUsage>>,
  billingBlocked = false
) {
  if (billingBlocked) {
    return {
      isExceeded: true,
      currentUsage,
      limit: 0,
      message: 'Billing issue detected. Please update your payment method to continue.',
    }
  }
  return {
    isExceeded,
    currentUsage,
    limit,
    message: isExceeded
      ? `Usage limit exceeded: ${currentUsage.toFixed(2)}$ used of ${limit.toFixed(2)}$ limit. Please upgrade your billing tier to continue.`
      : undefined,
  }
}

// Rotation locks the subscription before resetting the live balances.
export async function readUsagePeriod(tx: UsageTransaction, context: WorkspaceBillingContext) {
  const sub = context.subscription
  const record = sub && (await lockUsageSubscription(tx, sub.id))
  const retained = sub && record?.metadata.usageSettlements?.[usagePeriodKey(sub)]
  const closed = (await isUsagePeriodLive(tx, retained)) ? undefined : retained
  const live = record?.metadata.usageSubscription
  const tier = retained?.subscription.tier ?? (live ? await readUsageTier(live, tx) : context.tier)
  if (context.billingOwner.type === 'user') {
    const stats = await readUserStats(context.billingUserId, tx)
    const cap =
      closed?.onboardingAllowanceUsd === undefined
        ? personalCap(
            sub && { ...sub, tier },
            retained ? { ...stats, customUsageLimit: retained.customUsageLimit! } : stats
          )
        : sql`least(${closed.onboardingAllowanceUsd}::numeric, ${closed.currentPeriodCost}::numeric +
        greatest(0, ${stats.grantedOnboardingAllowanceUsd}::numeric - ${isOnboardingSubscription(live ?? null) ? stats.currentPeriodCost : 0}::numeric))`
    const usage = await compareUsage(tx, closed?.currentPeriodCost ?? stats.currentPeriodCost, cap)
    // A restored grant restricts admission, but warnings still use the original period's limit.
    const allowance =
      closed?.onboardingAllowanceUsd === undefined
        ? usage.limit
        : Math.max(Number(closed.onboardingAllowanceUsd), Number(closed.customUsageLimit))
    return { tier, allowance, stats, usage }
  }
  const { organizationId } = context.billingOwner
  if (context.scopeType === 'organization_member')
    return { closed, tier, organizationId, allowance: tier.includedUsageLimitUsd ?? '0' }

  const allowance = closed
    ? closed.pooledUsageLimit
    : await readPooledUsageLimit(tx, organizationId, {
        tier,
        seats: retained ? retained.subscription.seats : (record?.seats ?? null),
      })
  if (allowance === undefined) throw new Error('Missing closed pooled usage limit')
  return { closed, tier, organizationId, allowance }
}

export async function checkServerSideUsageLimits(params: {
  billingContext?: WorkspaceBillingContext | null
  userId: string
  workspaceId?: string | null
  workflowId?: string | null
}): Promise<{
  isExceeded: boolean
  currentUsage: number
  limit: number
  message?: string
}> {
  const { userId, workspaceId = null, workflowId = null } = params

  try {
    const { billingEnabled } = await getResolvedBillingSettings()

    if (params.billingContext === null || (!params.billingContext && !billingEnabled))
      return unlimitedUsage(0)

    const billingContext =
      params.billingContext ??
      (workflowId
        ? await resolveWorkflowBillingContext({ workflowId, actorUserId: userId })
        : workspaceId
          ? await resolveWorkspaceBillingContext({ workspaceId, actorUserId: userId })
          : null)

    const payer = billingContext?.billingUserId ?? userId
    const sub = billingContext?.subscription
    const owner = billingContext?.billingOwner
    if (!billingContext || (!sub && owner?.type !== 'organization')) {
      const usage = await getUserUsageData(payer)
      return usageStatus(usage, usage.billingBlocked)
    }

    return await db.transaction(async (tx) => {
      // The shared ledger can rotate under a different subscription on the same account.
      if (sub) await lockBillingAccount(tx, sub)
      if (!billingEnabled && owner?.type === 'user')
        return unlimitedUsage(Number((await readUserStats(payer, tx)).totalCost))
      const period = await readUsagePeriod(tx, billingContext)
      if (period.stats) return usageStatus(period.usage, period.stats.billingBlocked)
      const { closed, allowance, organizationId: id } = period

      const needsLedger = billingEnabled || !closed
      const [ledger] = needsLedger
        ? await tx
            .select()
            .from(organizationBillingLedger)
            .where(eq(organizationBillingLedger.organizationId, id))
        : []
      if (needsLedger) requireBillingLedger(ledger, 'team usage')
      let currentUsage = closed?.currentPeriodCost ?? ledger.currentPeriodCost
      if (billingContext.scopeType === 'organization_member') {
        const [member] = closed
          ? []
          : await tx.select().from(organizationMemberBillingLedger).where(memberWhere(id, payer))
        const balance = closed ? closed.memberCosts[payer] : member
        currentUsage = balance?.currentPeriodCost ?? '0'
      }
      if (!billingEnabled) return unlimitedUsage(Number(currentUsage))
      return usageStatus(await compareUsage(tx, currentUsage, allowance), ledger.billingBlocked)
    })
  } catch (error) {
    logger.error('Cannot determine usage limits - blocking execution', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    })

    return {
      isExceeded: true, // Block execution when we can't determine limits
      currentUsage: 0,
      limit: 0, // Zero limit forces blocking
      message:
        error instanceof Error &&
        error.message.includes('billing ledger is missing for personal usage')
          ? 'User account not properly initialized. Please contact support.'
          : 'Unable to determine usage limits. Execution blocked for security. Please contact support.',
    }
  }
}
