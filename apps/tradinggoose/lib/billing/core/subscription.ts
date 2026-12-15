import { db } from '@tradinggoose/db'
import { member, subscription, user, userStats } from '@tradinggoose/db/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { BILLING_ENTITLED_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import type { BillingReference, SubscriptionWithTier } from '@/lib/billing/tiers'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierDisplayName,
  hydrateSubscriptionsWithTiers,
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

function parseOptionalNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null
  }

  const parsed = Number.parseFloat(value.toString())
  return Number.isFinite(parsed) ? parsed : null
}

function getGrantedOnboardingAllowance(value: string | number | null | undefined): number {
  const parsed = parseOptionalNumber(value)
  return parsed === null ? 0 : Math.max(parsed, 0)
}

export function getSubscribedPersonalUsageMinimumLimit(params: {
  subscription: SubscriptionWithTier | null
  grantedOnboardingAllowanceUsd: string | number | null | undefined
}): number {
  if (!params.subscription) {
    return 0
  }

  // Default users spend a one-time grant; the tier must not replenish its balance.
  return params.subscription.tier.isDefault
    ? getGrantedOnboardingAllowance(params.grantedOnboardingAllowanceUsd)
    : getSubscriptionUsageAllowanceUsd(params.subscription)
}

export function getConfiguredPersonalUsageLimit(
  customUsageLimit: string | number | null | undefined,
  minimumLimit: number
): number {
  const parsedCustomUsageLimit = parseOptionalNumber(customUsageLimit)
  if (parsedCustomUsageLimit === null) {
    return minimumLimit
  }

  return Math.max(parsedCustomUsageLimit, minimumLimit)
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

export async function readEffectiveSubscription(
  reference: BillingReference,
  dbClient: Pick<typeof db, 'select'>
) {
  const rows = await dbClient
    .select()
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, reference.referenceType),
        eq(subscription.referenceId, reference.referenceId),
        inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES])
      )
    )
  return selectEffectiveSubscription(await hydrateSubscriptionsWithTiers(rows, dbClient))
}

export async function ensureDefaultUserSubscription(
  userId: string,
  dbClient: Pick<typeof db, 'insert' | 'select' | 'update'> = db,
  reason?: 'cancellation'
): Promise<SubscriptionWithTier> {
  if (dbClient === db)
    return db.transaction((tx) => ensureDefaultUserSubscription(userId, tx, reason))
  const [previous] = await dbClient
    .select()
    .from(subscription)
    .where(eq(subscription.id, `sub_default_${userId}`))
    .for('update')
  const existing = await getPersonalEffectiveSubscription(userId, dbClient)
  if (existing) {
    if (!reason || existing.stripeSubscriptionId || !existing.tier.isDefault) return existing
    // A separate paid row can leave the default active with its old period already captured.
    const receipts = (existing.metadata as UsageMetadata | null)?.usageSettlements
    const { usagePeriodKey } = await import('@/lib/billing/usage-accrual')
    if (!receipts?.[usagePeriodKey(existing)]) return existing
  }

  const metadata = previous?.metadata as UsageMetadata | null
  const outgoing = metadata?.usageSubscription
  // Checkout reuses the default row. Its grant stays live until activation closes the period.
  let continuedStart: Date | undefined
  if (outgoing?.tier.isDefault && !outgoing.stripeSubscriptionId && outgoing.periodStart) {
    const { usagePeriodKey } = await import('@/lib/billing/usage-accrual')
    if (!metadata?.usageSettlements?.[usagePeriodKey(outgoing)]) {
      continuedStart = new Date(outgoing.periodStart)
      if (previous.status === 'incomplete') return { ...outgoing, periodStart: continuedStart }
    }
  }
  if (outgoing?.stripeSubscriptionId) {
    const { snapshotSubscriptionUsage } = await import('@/lib/billing/usage-accrual')
    await snapshotSubscriptionUsage(outgoing, dbClient)
  }
  if (outgoing?.stripeSubscriptionId || (reason === 'cancellation' && !continuedStart)) {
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
    periodStart: continuedStart ?? new Date(),
    periodEnd: null,
    cancelAtPeriodEnd: false,
    seats: null,
    trialStart: null,
    trialEnd: null,
  }

  const usageSubscription = {
    ...defaultValues,
    id: `sub_default_${userId}`,
    metadata: null,
    tier: defaultTier,
  }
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
        id: `sub_default_${userId}`,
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
  const usageLimitSeed = {
    grantedOnboardingAllowanceUsd: usageLimit,
    customUsageLimit: usageLimit,
  }
  let createdCount = 0

  for (const row of userRows) {
    if (subscribedUserIds.has(row.id)) {
      continue
    }

    await ensureDefaultUserSubscription(row.id)
    // Provision missing stats without replacing grants or custom limits with today's default.
    await db
      .insert(userStats)
      .values({
        id: crypto.randomUUID(),
        userId: row.id,
        ...usageLimitSeed,
      })
      .onConflictDoNothing({
        target: userStats.userId,
      })
    createdCount += 1
  }

  logger.info('Backfilled default user subscriptions', { createdCount })
  return createdCount
}

export async function getPersonalBillingSnapshot(userId: string): Promise<PersonalBillingSnapshot> {
  try {
    const [{ billingEnabled }, subscription, statsRecords] = await Promise.all([
      getResolvedBillingSettings(),
      // Not the raw personal read: this one repairs a user left without an entitled row.
      getEffectiveSubscription(userId),
      db
        .select({
          currentPeriodCost: userStats.currentPeriodCost,
          customUsageLimit: userStats.customUsageLimit,
          grantedOnboardingAllowanceUsd: userStats.grantedOnboardingAllowanceUsd,
        })
        .from(userStats)
        .where(eq(userStats.userId, userId))
        .limit(1),
    ])

    const stats = statsRecords[0]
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

/** Prepare every welcome message before committing subscription initialization. */
export async function prepareBillingTierWelcomeEmail(
  subscriptionRecord: {
    id: string
    referenceType: 'user' | 'organization'
    referenceId: string
    tier: SubscriptionWithTier['tier']
  },
  store: Pick<typeof db, 'select'>
): Promise<() => Promise<void>> {
  const { tier } = subscriptionRecord
  const { getPlanWelcomeSubject, renderPlanWelcomeEmail } = await import(
    '@/components/emails/render-email'
  )
  const { sendEmail } = await import('@/lib/email/mailer')
  const { resolveEmailLocale } = await import('@/lib/email/locale')
  const baseUrl = getBaseUrl()
  const fields = { id: user.id, email: user.email, name: user.name }
  const recipients =
    subscriptionRecord.referenceType === 'user'
      ? await store
          .select(fields)
          .from(user)
          .where(eq(user.id, subscriptionRecord.referenceId))
          .limit(1)
      : await store
          .select(fields)
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(eq(member.organizationId, subscriptionRecord.referenceId))
  const messages: Parameters<typeof sendEmail>[0][] = []
  for (const recipient of recipients) {
    if (!recipient.email) continue
    const locale = await resolveEmailLocale({ userId: recipient.id, email: recipient.email }, store)
    const html = await renderPlanWelcomeEmail({
      planName: getTierDisplayName(tier),
      userName: recipient.name || undefined,
      loginLink: `${baseUrl}/login`,
      locale,
    })
    messages.push({
      to: recipient.email,
      subject: getPlanWelcomeSubject(getTierDisplayName(tier), locale),
      html,
      emailType: 'updates',
    })
  }
  return async () => {
    for (const message of messages) await sendEmail(message)
  }
}
