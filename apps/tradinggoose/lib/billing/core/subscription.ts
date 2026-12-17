import { db } from '@tradinggoose/db'
import { member, subscription, user, userStats } from '@tradinggoose/db/schema'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { BILLING_ENTITLED_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import type { BillingReference, SubscriptionWithTier } from '@/lib/billing/tiers'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierDisplayName,
  hydrateSubscriptionsWithTiers,
  isOnboardingSubscription,
  parseBillingAmount,
  requireDefaultBillingTier,
  selectEffectiveSubscription,
  toBillingTierSummary,
} from '@/lib/billing/tiers'
import type { BillingTierSummary } from '@/lib/billing/types'
import type { UsageMetadata } from '@/lib/billing/usage-accrual'
import { createLogger } from '@/lib/logs/console/logger'
import { getBaseUrl } from '@/lib/urls/utils'

const logger = createLogger('SubscriptionCore')

export class MissingBillingSubscriptionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MissingBillingSubscriptionError'
  }
}

export interface PersonalBillingSnapshot {
  subscription: SubscriptionWithTier | null
  tier: BillingTierSummary
  currentPeriodCost: number
  limit: number
  isExceeded: boolean
}

export function getSubscribedPersonalUsageMinimumLimit(params: {
  subscription: SubscriptionWithTier | null
  grantedOnboardingAllowanceUsd: string | number | null | undefined
}): number {
  const { subscription, grantedOnboardingAllowanceUsd } = params
  if (!subscription) return 0
  return isOnboardingSubscription(subscription) || subscription.tier.isDefault
    ? parseBillingAmount(grantedOnboardingAllowanceUsd)
    : getSubscriptionUsageAllowanceUsd(subscription)
}

export function getConfiguredPersonalUsageLimit(
  customUsageLimit: string | number | null | undefined,
  minimumLimit: number
): number {
  return Math.max(parseBillingAmount(customUsageLimit), minimumLimit)
}

export async function getActiveSubscriptionForReference(
  reference: BillingReference,
  dbClient: Pick<typeof db, 'insert' | 'select' | 'update'> = db
): Promise<SubscriptionWithTier | null> {
  const active = await readEffectiveSubscription(reference, dbClient)
  if (active || reference.referenceType !== 'user') return active
  const userId = reference.referenceId
  try {
    if (!(await getResolvedBillingSettings(dbClient)).billingEnabled) return null
    return await ensureDefaultUserSubscription(userId, dbClient)
  } catch (error) {
    logger.error('Failed to restore default personal subscription', { userId, error })
    return null
  }
}

export async function getSubscriptionByStripeSubscriptionId(
  stripeSubscriptionId: string
): Promise<SubscriptionWithTier | null> {
  const rows = await db
    .select()
    .from(subscription)
    .where(eq(subscription.stripeSubscriptionId, stripeSubscriptionId))
    .limit(1)

  const hydratedSubscriptions = await hydrateSubscriptionsWithTiers(rows)
  return hydratedSubscriptions[0] ?? null
}

export async function getEffectiveSubscription(
  userId: string
): Promise<SubscriptionWithTier | null> {
  return getActiveSubscriptionForReference({ referenceType: 'user', referenceId: userId })
}

// Read-only callers must never restore a default under their own ledger locks.
export function getPersonalEffectiveSubscription(
  userId: string,
  dbClient: Pick<typeof db, 'select'> = db
) {
  return readEffectiveSubscription({ referenceType: 'user', referenceId: userId }, dbClient)
}

const defaultSubscriptionId = (userId: string) => `sub_default_${userId}`

// Checkout reuses the default row. Its grant stays live until activation closes the period.
async function openOnboardingPeriod(metadata: UsageMetadata | null) {
  const grant = metadata?.usageSubscription
  if (!grant?.periodStart || !isOnboardingSubscription(grant)) return null
  const { usagePeriodKey } = await import('@/lib/billing/usage-accrual')
  if (metadata?.usageSettlements?.[usagePeriodKey(grant)]) return null
  return { ...grant, periodStart: new Date(grant.periodStart) }
}

export async function readEffectiveSubscription(
  reference: BillingReference,
  dbClient: Pick<typeof db, 'select'>,
  mode?: 'execution'
) {
  const entitled = inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES])
  const rows = await dbClient
    .select()
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, reference.referenceType),
        eq(subscription.referenceId, reference.referenceId),
        mode === 'execution' && reference.referenceType === 'user'
          ? or(
              entitled,
              and(
                eq(subscription.id, defaultSubscriptionId(reference.referenceId)),
                eq(subscription.status, 'incomplete')
              )
            )
          : entitled
      )
    )
    .orderBy(subscription.id)
  const active = rows.filter((row) => row.status !== 'incomplete')
  if (!active.length && rows.length) {
    const grant = await openOnboardingPeriod(rows[0].metadata as UsageMetadata | null)
    if (grant) active.push(grant)
  }
  return selectEffectiveSubscription(await hydrateSubscriptionsWithTiers(active, dbClient))
}

export async function ensureDefaultUserSubscription(
  userId: string,
  dbClient: Pick<typeof db, 'insert' | 'select' | 'update'> = db,
  reason?: 'cancellation'
): Promise<SubscriptionWithTier> {
  if (dbClient === db)
    return db.transaction((tx) => ensureDefaultUserSubscription(userId, tx, reason))
  const id = defaultSubscriptionId(userId)
  const [previous] = await dbClient
    .select()
    .from(subscription)
    .where(eq(subscription.id, id))
    .for('update')
  const existing = await getPersonalEffectiveSubscription(userId, dbClient)
  if (existing) {
    if (!reason || !isOnboardingSubscription(existing)) return existing
    // A separate paid row can leave the default active with its old period already captured.
    const receipts = (existing.metadata as UsageMetadata | null)?.usageSettlements
    const { usagePeriodKey } = await import('@/lib/billing/usage-accrual')
    if (!receipts?.[usagePeriodKey(existing)]) return existing
  }

  const metadata = previous?.metadata as UsageMetadata | null
  const outgoing = metadata?.usageSubscription
  const grant = await openOnboardingPeriod(metadata)
  if (previous?.status === 'incomplete' && grant) return grant
  if (outgoing?.stripeSubscriptionId) {
    const { snapshotSubscriptionUsage } = await import('@/lib/billing/usage-accrual')
    await snapshotSubscriptionUsage(outgoing, dbClient)
  }
  if (outgoing?.stripeSubscriptionId || (reason === 'cancellation' && !grant)) {
    const { resetUserDefaultUsageToOnboardingAllowanceBalance } = await import(
      '@/lib/billing/core/usage'
    )
    await resetUserDefaultUsageToOnboardingAllowanceBalance(userId, dbClient)
  }

  const defaultTier = await requireDefaultBillingTier(dbClient)
  const defaultValues = {
    plan: defaultTier.id,
    billingTierId: defaultTier.id,
    referenceType: 'user' as const,
    referenceId: userId,
    stripeSubscriptionId: null,
    status: 'active',
    periodStart: grant?.periodStart ?? new Date(),
    periodEnd: null,
    cancelAtPeriodEnd: false,
    seats: null,
    trialStart: null,
    trialEnd: null,
  }

  const usageSubscription = { ...defaultValues, id, metadata: null, tier: defaultTier }
  if (previous) {
    await dbClient
      .update(subscription)
      .set({
        ...defaultValues,
        metadata: sql`coalesce(${subscription.metadata}::jsonb, '{}'::jsonb) || ${JSON.stringify({ usageSubscription })}::jsonb`,
      })
      .where(eq(subscription.id, previous.id))
  } else {
    await dbClient
      .insert(subscription)
      .values({
        ...defaultValues,
        id,
        stripeCustomerId: null,
        metadata: { source: 'default-tier', usageSubscription },
      })
      .onConflictDoNothing({ target: subscription.id })
  }

  const defaultSubscription = await getPersonalEffectiveSubscription(userId, dbClient)
  if (!defaultSubscription) {
    throw new Error(`Failed to provision default subscription for user ${userId}`)
  }

  return defaultSubscription
}

export async function backfillDefaultUserSubscriptions(): Promise<number> {
  const [{ onboardingAllowanceUsd }, userRows, entitledSubscriptions] = await Promise.all([
    getResolvedBillingSettings(),
    db.select({ id: user.id }).from(user),
    db
      .select({ referenceId: subscription.referenceId })
      .from(subscription)
      .where(
        and(
          eq(subscription.referenceType, 'user'),
          inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES])
        )
      ),
  ])

  const subscribedUserIds = new Set(entitledSubscriptions.map((row) => row.referenceId))
  const usageLimit = onboardingAllowanceUsd.toString()
  let createdCount = 0
  for (const row of userRows) {
    if (subscribedUserIds.has(row.id)) continue
    await ensureDefaultUserSubscription(row.id)
    // Provision missing stats without replacing grants or custom limits with today's default.
    await db
      .insert(userStats)
      .values({
        id: crypto.randomUUID(),
        userId: row.id,
        grantedOnboardingAllowanceUsd: usageLimit,
        customUsageLimit: usageLimit,
      })
      .onConflictDoNothing({ target: userStats.userId })
    createdCount += 1
  }

  logger.info('Backfilled default user subscriptions', { createdCount })
  return createdCount
}

export async function getPersonalBillingSnapshot(userId: string): Promise<PersonalBillingSnapshot> {
  try {
    const [{ billingEnabled }, subscription] = await Promise.all([
      getResolvedBillingSettings(),
      getEffectiveSubscription(userId),
    ])
    // Restoring the default can reset usage and the remaining grant.
    const [stats] = await db
      .select({
        currentPeriodCost: userStats.currentPeriodCost,
        customUsageLimit: userStats.customUsageLimit,
        grantedOnboardingAllowanceUsd: userStats.grantedOnboardingAllowanceUsd,
      })
      .from(userStats)
      .where(eq(userStats.userId, userId))
      .limit(1)
    const currentPeriodCost = Number(stats?.currentPeriodCost ?? 0)

    if (!billingEnabled) {
      return {
        subscription: null,
        tier: toBillingTierSummary(null),
        currentPeriodCost,
        limit: Number.MAX_SAFE_INTEGER,
        isExceeded: false,
      }
    }

    if (!subscription) {
      throw new Error(`No active personal subscription found for billed user ${userId}`)
    }

    const minimumLimit = getSubscribedPersonalUsageMinimumLimit({
      subscription,
      grantedOnboardingAllowanceUsd: stats?.grantedOnboardingAllowanceUsd,
    })
    const limit = getConfiguredPersonalUsageLimit(stats?.customUsageLimit, minimumLimit)

    return {
      subscription,
      tier: toBillingTierSummary(subscription.tier),
      currentPeriodCost,
      limit,
      isExceeded: currentPeriodCost >= limit,
    }
  } catch (error) {
    logger.error('Error getting personal billing snapshot', { error, userId })
    throw error
  }
}

export async function sendBillingTierWelcomeEmail({
  tier,
  referenceId,
  referenceType,
}: SubscriptionWithTier) {
  const { getPlanWelcomeSubject, renderPlanWelcomeEmail } = await import(
    '@/components/emails/render-email'
  )
  const { sendEmail } = await import('@/lib/email/mailer')
  const { resolveEmailLocale } = await import('@/lib/email/locale')
  const baseUrl = getBaseUrl()
  const fields = { id: user.id, email: user.email, name: user.name }
  const recipients =
    referenceType === 'user'
      ? await db.select(fields).from(user).where(eq(user.id, referenceId)).limit(1)
      : await db
          .select(fields)
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(eq(member.organizationId, referenceId))
  for (const recipient of recipients) {
    if (!recipient.email) continue
    const locale = await resolveEmailLocale({ userId: recipient.id, email: recipient.email })
    const html = await renderPlanWelcomeEmail({
      planName: getTierDisplayName(tier),
      userName: recipient.name || undefined,
      loginLink: `${baseUrl}/login`,
      locale,
    })
    await sendEmail({
      to: recipient.email,
      subject: getPlanWelcomeSubject(getTierDisplayName(tier), locale),
      html,
      emailType: 'updates',
    })
  }
}
