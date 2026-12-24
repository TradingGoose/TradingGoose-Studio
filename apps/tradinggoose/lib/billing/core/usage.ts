import { db } from '@tradinggoose/db'
import { member, settings, user, userStats } from '@tradinggoose/db/schema'
import { eq, type SQL, sql } from 'drizzle-orm'
import {
  getPersonalEffectiveSubscription,
  getSubscribedPersonalUsageMinimumLimit,
  readPersonalUsage,
  readUserStats,
} from '@/lib/billing/core/subscription'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { canEditUsageLimit, parseBillingAmount } from '@/lib/billing/subscriptions/utils'
import {
  getPrimaryPublicUserUpgradeTier,
  getTierBasePrice,
  getTierUsageAllowanceUsd,
  toBillingTierSummary,
} from '@/lib/billing/tiers'
import type { UsageData, UsageLimitInfo } from '@/lib/billing/types'
import { createLogger } from '@/lib/logs/console/logger'
import { getBaseUrl } from '@/lib/urls/utils'

const logger = createLogger('UsageManagement')

export async function handleNewUser(userId: string, tx: Pick<typeof db, 'select' | 'insert'>) {
  const { onboardingAllowanceUsd } = await getResolvedBillingSettings(tx)
  await tx
    .insert(userStats)
    .values({
      id: crypto.randomUUID(),
      userId,
      grantedOnboardingAllowanceUsd: onboardingAllowanceUsd.toString(),
      customUsageLimit: onboardingAllowanceUsd.toString(),
    })
    .onConflictDoNothing({ target: userStats.userId })
}

export async function decrementGrantedOnboardingAllowanceByCurrentPeriodUsage(
  userId: string,
  dbClient: Pick<typeof db, 'select' | 'update'> = db,
  resumed?: {
    currentPeriodCost: string
    currentPeriodCopilotCost: string
    billedOverageThisPeriod: string | SQL
    customUsageLimit?: string
  }
): Promise<void> {
  const stats = await readUserStats(userId, dbClient)

  const spent =
    parseBillingAmount(stats.currentPeriodCost) ||
    parseBillingAmount(stats.currentPeriodCopilotCost)
  if (!spent && !resumed) return
  parseBillingAmount(stats.grantedOnboardingAllowanceUsd)
  const remaining = sql`greatest(0, ${userStats.grantedOnboardingAllowanceUsd} - ${userStats.currentPeriodCost})`
  await dbClient
    .update(userStats)
    .set({
      grantedOnboardingAllowanceUsd: remaining,
      ...(spent && {
        lastPeriodCopilotCost: stats.currentPeriodCopilotCost,
        lastPeriodCost: stats.currentPeriodCost,
      }),
      ...(resumed ?? {
        billedOverageThisPeriod: '0',
        currentPeriodCopilotCost: '0',
        currentPeriodCost: '0',
      }),
    })
    .where(eq(userStats.userId, userId))
}

export async function resetUserDefaultUsageToOnboardingAllowanceBalance(
  userId: string,
  dbClient: Pick<typeof db, 'select' | 'update'> = db
): Promise<void> {
  const stats = await readUserStats(userId, dbClient)
  parseBillingAmount(stats.grantedOnboardingAllowanceUsd)

  await dbClient
    .update(userStats)
    .set({
      customUsageLimit: stats.grantedOnboardingAllowanceUsd,
      customUsageLimitUpdatedAt: new Date(),
      // Spent credit is already deducted from the stored grant.
      currentPeriodCost: '0',
      currentPeriodCopilotCost: '0',
      billedOverageThisPeriod: '0',
    })
    .where(eq(userStats.userId, userId))
}

export async function getUserUsageData(
  userId: string,
  admitted?: Parameters<typeof readPersonalUsage>[1]
): Promise<UsageData> {
  const { subscription, stats, currentUsage, limit, isExceeded, usageWarningThresholdPercent } =
    await readPersonalUsage(userId, admitted)
  const percentUsed = subscription && limit > 0 ? Math.min((currentUsage / limit) * 100, 100) : 0
  return {
    billingBlocked: Boolean(subscription && stats.billingBlocked),
    currentUsage,
    limit,
    percentUsed,
    isExceeded,
    isWarning: Boolean(subscription && percentUsed >= usageWarningThresholdPercent),
    billingPeriodStart: subscription?.periodStart ?? null,
    billingPeriodEnd: subscription?.periodEnd ?? null,
    lastPeriodCost: parseBillingAmount(stats.lastPeriodCost),
  }
}

export async function getUserUsageLimitInfo(userId: string): Promise<UsageLimitInfo> {
  const { subscription, stats, limit } = await readPersonalUsage(userId)
  return {
    currentLimit: limit,
    minimumLimit: getSubscribedPersonalUsageMinimumLimit({
      subscription,
      grantedOnboardingAllowanceUsd: stats.grantedOnboardingAllowanceUsd,
    }),
    canEdit: canEditUsageLimit(subscription),
    tier: toBillingTierSummary(subscription?.tier ?? null),
    updatedAt: stats.customUsageLimitUpdatedAt,
  }
}

export async function updateUserUsageLimit(
  userId: string,
  newLimit: number,
  setBy?: string // For team admin tracking
): Promise<{ success: boolean; error?: string }> {
  try {
    const subscription = await getPersonalEffectiveSubscription(userId)

    if (!canEditUsageLimit(subscription))
      return { success: false, error: 'This billing tier cannot edit usage limits' }

    const stats = await readUserStats(userId)
    const minimumLimit = getSubscribedPersonalUsageMinimumLimit({
      subscription,
      grantedOnboardingAllowanceUsd: stats.grantedOnboardingAllowanceUsd,
    })

    if (newLimit < minimumLimit) {
      return {
        success: false,
        error: `Usage limit cannot be below the billing tier minimum of $${minimumLimit}`,
      }
    }

    const currentUsage = Number(stats.currentPeriodCost)
    if (newLimit < currentUsage) {
      return {
        success: false,
        error: `Usage limit cannot be below current usage of $${currentUsage.toFixed(2)}`,
      }
    }

    await db
      .update(userStats)
      .set({
        customUsageLimit: parseBillingAmount(newLimit).toString(),
        customUsageLimitUpdatedAt: new Date(),
      })
      .where(eq(userStats.userId, userId))

    logger.info('Updated user usage limit', {
      userId,
      newLimit,
      setBy: setBy || userId,
      tierMinimum: minimumLimit,
      billingTier: subscription?.tier?.displayName,
    })

    return { success: true }
  } catch (error) {
    logger.error('Failed to update usage limit', { userId, newLimit, error })
    return { success: false, error: 'Failed to update usage limit' }
  }
}

/**
 * Send usage threshold notification when crossing the configured warning thresholds.
 * - Skips when billing is disabled.
 * - Respects user-level notifications toggle and unsubscribe preferences.
 * - For organization plans, emails owners/admins who have notifications enabled.
 */
export async function maybeSendUsageThresholdEmail(params: {
  scope: 'user' | 'organization'
  planName: string
  isFreeTier: boolean
  percentBefore: number
  percentAfter: number
  userId?: string
  userEmail?: string
  userName?: string
  organizationId?: string
  currentUsageAfter: number
  limit: number
}): Promise<void> {
  try {
    const { billingEnabled, usageWarningThresholdPercent, freeTierUpgradeThresholdPercent } =
      await getResolvedBillingSettings()
    if (!billingEnabled || params.limit <= 0 || params.currentUsageAfter <= 0) return
    const baseUrl = getBaseUrl()

    const crossesWarningThreshold =
      params.percentBefore < usageWarningThresholdPercent &&
      params.percentAfter >= usageWarningThresholdPercent
    const crossesFreeTierUpgradeThreshold =
      params.isFreeTier &&
      params.percentBefore < freeTierUpgradeThresholdPercent &&
      params.percentAfter >= freeTierUpgradeThresholdPercent

    // Skip if no thresholds crossed
    if (!crossesWarningThreshold && !crossesFreeTierUpgradeThreshold) return

    const { getEmailSubject, renderFreeTierUpgradeEmail, renderUsageThresholdEmail } = await import(
      '@/components/emails/render-email'
    )
    const { resolveEmailLocale } = await import('@/lib/email/locale')
    const { sendEmail } = await import('@/lib/email/mailer')
    const { getEmailPreferences } = await import('@/lib/email/unsubscribe')

    if (crossesWarningThreshold) {
      const ctaLink = `${baseUrl}/workspace?billing=usage`
      const sendTo = async (email: string, name?: string, userId?: string) => {
        const prefs = await getEmailPreferences(email)
        if (prefs?.unsubscribeAll || prefs?.unsubscribeNotifications) return
        const locale = await resolveEmailLocale({ userId, email })

        const html = await renderUsageThresholdEmail({
          userName: name,
          planName: params.planName,
          percentUsed: Math.min(100, Math.round(params.percentAfter)),
          currentUsage: params.currentUsageAfter,
          limit: params.limit,
          ctaLink,
          locale,
        })

        await sendEmail({
          to: email,
          subject: getEmailSubject('usage-threshold', locale),
          html,
          emailType: 'notifications',
        })
      }

      if (params.scope === 'user' && params.userId && params.userEmail) {
        const rows = await db
          .select({ enabled: settings.billingUsageNotificationsEnabled })
          .from(settings)
          .where(eq(settings.userId, params.userId))
          .limit(1)
        if (rows.length > 0 && rows[0].enabled === false) return
        await sendTo(params.userEmail, params.userName, params.userId)
      } else if (params.scope === 'organization' && params.organizationId) {
        const admins = await db
          .select({
            id: user.id,
            email: user.email,
            name: user.name,
            enabled: settings.billingUsageNotificationsEnabled,
            role: member.role,
          })
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .leftJoin(settings, eq(settings.userId, member.userId))
          .where(eq(member.organizationId, params.organizationId))

        for (const a of admins) {
          const isAdmin = a.role === 'owner' || a.role === 'admin'
          if (!isAdmin) continue
          if (a.enabled === false) continue
          if (!a.email) continue
          await sendTo(a.email, a.name || undefined, a.id)
        }
      }
    }

    if (crossesFreeTierUpgradeThreshold && params.isFreeTier) {
      const upgradeLink = `${baseUrl}/workspace?billing=upgrade`
      const recommendedTier = await getPrimaryPublicUserUpgradeTier()
      const sendFreeTierEmail = async (email: string, name?: string, userId?: string) => {
        const prefs = await getEmailPreferences(email)
        if (prefs?.unsubscribeAll || prefs?.unsubscribeNotifications) return
        const locale = await resolveEmailLocale({ userId, email })

        const html = await renderFreeTierUpgradeEmail({
          userName: name,
          currentTierName: params.planName,
          percentUsed: Math.min(100, Math.round(params.percentAfter)),
          currentUsage: params.currentUsageAfter,
          limit: params.limit,
          upgradeLink,
          recommendedTierName: recommendedTier?.displayName ?? null,
          recommendedTierPriceUsd: recommendedTier ? getTierBasePrice(recommendedTier) : null,
          recommendedTierIncludedUsageLimitUsd: recommendedTier
            ? getTierUsageAllowanceUsd(recommendedTier)
            : null,
          recommendedTierFeatures: recommendedTier?.pricingFeatures.map(({ text }) => text) ?? [],
          locale,
        })

        await sendEmail({
          to: email,
          subject: getEmailSubject('free-tier-upgrade', locale),
          html,
          emailType: 'notifications',
        })

        logger.info('Free tier upgrade email sent', {
          email,
          percentUsed: Math.round(params.percentAfter),
          currentUsage: params.currentUsageAfter,
          limit: params.limit,
        })
      }

      // Free users are always individual scope (not organization)
      if (params.scope === 'user' && params.userId && params.userEmail) {
        const rows = await db
          .select({ enabled: settings.billingUsageNotificationsEnabled })
          .from(settings)
          .where(eq(settings.userId, params.userId))
          .limit(1)
        if (rows.length > 0 && rows[0].enabled === false) return
        await sendFreeTierEmail(params.userEmail, params.userName, params.userId)
      }
    }
  } catch (error) {
    logger.error('Failed to send usage threshold email', {
      scope: params.scope,
      userId: params.userId,
      organizationId: params.organizationId,
      error,
    })
  }
}
