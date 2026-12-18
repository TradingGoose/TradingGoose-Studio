import { db } from '@tradinggoose/db'
import {
  organization,
  organizationBillingLedger,
  organizationMemberBillingLedger,
  userStats,
} from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { getUserUsageData, personalLimits } from '@/lib/billing/core/usage'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { requireBillingLedger } from '@/lib/billing/subscriptions/utils'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierUsageAllowanceUsd,
  isOnboardingSubscription,
} from '@/lib/billing/tiers'
import {
  lockUsageSubscription,
  memberWhere,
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

function usageStatus(currentUsage: number, limit: number, billingBlocked?: boolean) {
  if (billingBlocked) {
    return {
      isExceeded: true,
      currentUsage,
      limit: 0,
      message: 'Billing issue detected. Please update your payment method to continue.',
    }
  }

  const isExceeded = currentUsage >= limit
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
  const live = record?.metadata.usageSubscription
  const tier = retained?.subscription.tier ?? (live ? await readUsageTier(live, tx) : context.tier)
  if (context.billingOwner.type === 'user') {
    const [row] = await tx
      .select()
      .from(userStats)
      .where(eq(userStats.userId, context.billingUserId))
    const stats = requireBillingLedger(row, 'personal usage')
    const allowance =
      retained?.personalUsageLimit ?? personalLimits(sub && { ...sub, tier }, stats).currentLimit
    return { retained, live, tier, allowance, stats }
  }
  const { organizationId } = context.billingOwner
  if (context.scopeType === 'organization_member')
    return { retained, tier, organizationId, allowance: getTierUsageAllowanceUsd(tier) }

  const [team] = await tx
    .select({ orgUsageLimit: organization.orgUsageLimit })
    .from(organization)
    .where(eq(organization.id, organizationId))
  const minimum = getSubscriptionUsageAllowanceUsd({
    tier,
    seats: retained ? retained.subscription.seats : record?.seats,
  })
  return {
    retained,
    tier,
    organizationId,
    allowance: Math.max(Number(team?.orgUsageLimit ?? 0), minimum),
  }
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
      return { isExceeded: false, currentUsage: 0, limit: Number.MAX_SAFE_INTEGER }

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
      const [stats] = await db
        .select({ billingBlocked: userStats.billingBlocked })
        .from(userStats)
        .where(eq(userStats.userId, payer))
        .limit(1)
      return usageStatus(
        usage.currentUsage,
        usage.limit,
        requireBillingLedger(stats, 'personal usage').billingBlocked
      )
    }

    return await db.transaction(async (tx) => {
      const {
        retained,
        live,
        allowance,
        stats,
        organizationId: id,
      } = await readUsagePeriod(tx, billingContext)
      if (!stats) {
        const [ledger] = await tx
          .select()
          .from(organizationBillingLedger)
          .where(eq(organizationBillingLedger.organizationId, id))
        const currentUsage =
          retained?.currentPeriodCost ??
          Number(requireBillingLedger(ledger, 'team usage').currentPeriodCost)
        if (billingContext.scopeType === 'organization_member') {
          const [member] = retained
            ? []
            : await tx.select().from(organizationMemberBillingLedger).where(memberWhere(id, payer))
          const balance = retained ? retained.memberCosts[payer] : member
          return usageStatus(
            Number(balance?.currentPeriodCost ?? 0),
            allowance,
            ledger?.billingBlocked
          )
        }
        return usageStatus(currentUsage, allowance, ledger?.billingBlocked)
      }
      if (!billingEnabled)
        return usageStatus(Number(stats.totalCost), Number.MAX_SAFE_INTEGER, stats.billingBlocked)
      if (retained?.onboardingAllowanceUsd !== undefined) {
        // Closed periods have already debited the grant. Only a live onboarding period spends it too.
        const liveUsage = isOnboardingSubscription(live ?? null)
          ? Number(stats.currentPeriodCost)
          : 0
        const remaining = Math.max(0, Number(stats.grantedOnboardingAllowanceUsd) - liveUsage)
        return usageStatus(
          retained.currentPeriodCost,
          Math.min(retained.onboardingAllowanceUsd, retained.currentPeriodCost + remaining),
          stats.billingBlocked
        )
      }
      return usageStatus(
        retained?.currentPeriodCost ?? Number(stats.currentPeriodCost),
        allowance,
        stats.billingBlocked
      )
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
