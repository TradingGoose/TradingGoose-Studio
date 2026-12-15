import { db } from '@tradinggoose/db'
import { subscription, userStats } from '@tradinggoose/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { getEffectiveSubscription } from '@/lib/billing/core/subscription'
import { getUserUsageData } from '@/lib/billing/core/usage'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { BILLING_ENTITLED_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import {
  type BillingTierRecord,
  getSubscriptionUsageAllowanceUsd,
  getTierBasePrice,
  hydrateSubscriptionsWithTiers,
  isFreeBillingTier,
  toBillingTierSummary,
} from '@/lib/billing/tiers'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('Billing')

export async function getOrganizationSubscription(
  organizationId: string,
  store: Pick<typeof db, 'select'> = db
) {
  const orgSubs = await store
    .select()
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, 'organization'),
        eq(subscription.referenceId, organizationId),
        inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES])
      )
    )
    .limit(1)

  const hydrated = await hydrateSubscriptionsWithTiers(orgSubs, store)
  return hydrated[0] ?? null
}

export function getBillingTierPricing(
  source: BillingTierRecord | { tier?: BillingTierRecord | null } | null | undefined
): {
  basePrice: number // What they pay upfront via Stripe subscription
  usageAllowance: number // What amount of usage is included before overage begins
} {
  const tier: BillingTierRecord | null | undefined =
    source && 'tier' in source ? source.tier : (source as BillingTierRecord | null | undefined)
  return {
    basePrice: getTierBasePrice(tier),
    usageAllowance: getSubscriptionUsageAllowanceUsd(source),
  }
}

export async function getSimplifiedBillingSummary(userId: string) {
  try {
    const [{ billingEnabled, usageWarningThresholdPercent }, subscription] = await Promise.all([
      getResolvedBillingSettings(),
      getEffectiveSubscription(userId),
    ])
    const exposedSubscription = billingEnabled ? subscription : null
    const isPaid = Boolean(exposedSubscription && !isFreeBillingTier(exposedSubscription.tier))
    const tier = toBillingTierSummary(exposedSubscription?.tier)
    if (billingEnabled && !subscription) {
      throw new Error(`No active personal subscription found for billed user ${userId}`)
    }

    const usageData = await getUserUsageData(userId, subscription ? { subscription } : undefined)
    const { basePrice, usageAllowance } = getBillingTierPricing(subscription)

    // Fetch user stats for copilot cost breakdown
    const userStatsRows = await db
      .select({
        currentPeriodCopilotCost: userStats.currentPeriodCopilotCost,
        lastPeriodCopilotCost: userStats.lastPeriodCopilotCost,
      })
      .from(userStats)
      .where(eq(userStats.userId, userId))
      .limit(1)

    const { currentUsage } = usageData
    const overageAmount =
      billingEnabled && subscription ? Math.max(0, currentUsage - usageAllowance) : 0
    const percentUsed = usageData.limit > 0 ? (currentUsage / usageData.limit) * 100 : 0
    const isWarning = percentUsed >= usageWarningThresholdPercent && percentUsed < 100
    const isExceeded = currentUsage >= usageData.limit
    const effectiveBasePrice = billingEnabled ? basePrice : 0

    // Calculate days remaining in billing period
    const daysRemaining = usageData.billingPeriodEnd
      ? Math.max(
          0,
          Math.ceil((usageData.billingPeriodEnd.getTime() - Date.now()) / (1000 * 60 * 60 * 24))
        )
      : 0

    return {
      type: 'individual' as const,
      id: exposedSubscription?.id ?? null,
      basePrice: effectiveBasePrice,
      currentUsage,
      overageAmount,
      totalProjected: effectiveBasePrice + overageAmount,
      usageLimit: usageData.limit,
      percentUsed,
      isWarning,
      isExceeded,
      daysRemaining,
      // Subscription details
      isPaid,
      status: exposedSubscription?.status || null,
      seats: exposedSubscription?.seats || null,
      stripeSubscriptionId: exposedSubscription?.stripeSubscriptionId || null,
      periodEnd: exposedSubscription?.periodEnd || null,
      cancelAtPeriodEnd: exposedSubscription?.cancelAtPeriodEnd || undefined,
      tier,
      // Usage details
      usage: {
        current: currentUsage,
        limit: usageData.limit,
        percentUsed,
        isWarning,
        isExceeded,
        billingPeriodStart: usageData.billingPeriodStart,
        billingPeriodEnd: usageData.billingPeriodEnd,
        lastPeriodCost: usageData.lastPeriodCost,
        lastPeriodCopilotCost: Number(userStatsRows[0]?.lastPeriodCopilotCost ?? 0),
        daysRemaining,
        copilotCost: Number(userStatsRows[0]?.currentPeriodCopilotCost ?? 0),
      },
    }
  } catch (error) {
    logger.error('Failed to get simplified billing summary', { userId, error })
    throw error
  }
}
