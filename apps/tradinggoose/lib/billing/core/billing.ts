import { db } from '@tradinggoose/db'
import { organization } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { readEffectiveSubscription, readPersonalUsage } from '@/lib/billing/core/subscription'
import { parseBillingAmount } from '@/lib/billing/subscriptions/utils'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierBasePrice,
  isFreeBillingTier,
  toBillingTierSummary,
} from '@/lib/billing/tiers'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('Billing')

export async function getOrganizationSubscription(
  organizationId: string,
  store: Pick<typeof db, 'select'> = db
) {
  if (store !== db) {
    // Admission serializes writers. Share the webhook's team row until admission commits.
    const [team] = await store
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .for('share')
    if (!team) return null
  }
  return readEffectiveSubscription(
    { referenceType: 'organization', referenceId: organizationId },
    store
  )
}

export async function getSimplifiedBillingSummary(userId: string) {
  try {
    const { subscription, stats, currentUsage, limit, isExceeded, usageWarningThresholdPercent } =
      await readPersonalUsage(userId)
    const billingInterval = subscription?.billingInterval ?? null
    const basePrice = getTierBasePrice(subscription?.tier, billingInterval)
    const overageAmount = subscription
      ? Math.max(0, currentUsage - getSubscriptionUsageAllowanceUsd(subscription))
      : 0
    const percentUsed = limit > 0 ? (currentUsage / limit) * 100 : 0
    const isWarning = percentUsed >= usageWarningThresholdPercent && percentUsed < 100
    const end = subscription?.periodEnd

    // Calculate days remaining in billing period
    const daysRemaining = end
      ? Math.max(0, Math.ceil((end.getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
      : 0

    return {
      type: 'individual' as const,
      id: subscription?.id ?? null,
      billingBlocked: Boolean(subscription && stats.billingBlocked),
      billingInterval,
      basePrice,
      currentUsage,
      overageAmount,
      totalProjected: basePrice + overageAmount,
      usageLimit: limit,
      percentUsed,
      isWarning,
      isExceeded,
      daysRemaining,
      // Subscription details
      isPaid: Boolean(subscription && !isFreeBillingTier(subscription.tier)),
      status: subscription?.status || null,
      seats: subscription?.seats || null,
      stripeSubscriptionId: subscription?.stripeSubscriptionId || null,
      periodEnd: subscription?.periodEnd || null,
      cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd || undefined,
      tier: toBillingTierSummary(subscription?.tier),
      // Usage details
      usage: {
        current: currentUsage,
        limit,
        percentUsed,
        isWarning,
        isExceeded,
        billingPeriodStart: subscription?.periodStart ?? null,
        billingPeriodEnd: end ?? null,
        lastPeriodCost: parseBillingAmount(stats.lastPeriodCost),
        lastPeriodCopilotCost: Number(stats.lastPeriodCopilotCost),
        daysRemaining,
        copilotCost: Number(stats.currentPeriodCopilotCost),
      },
    }
  } catch (error) {
    logger.error('Failed to get simplified billing summary', { userId, error })
    throw error
  }
}
