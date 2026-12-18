import { db } from '@tradinggoose/db'
import {
  member,
  organization,
  organizationBillingLedger,
  subscription,
  user,
  userStats,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import {
  BILLING_ENTITLED_SUBSCRIPTION_STATUSES,
  requireBillingLedger,
} from '@/lib/billing/subscriptions/utils'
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

interface PersonalBillingSnapshot {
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

const defaultSubscriptionId = (userId: string) => `sub_default_${userId}`

// Checkout reuses the default row. Its grant stays live until activation closes the period.
async function openOnboardingPeriod(metadata: UsageMetadata | null) {
  const grant = metadata?.usageSubscription
  if (!grant?.periodStart || !isOnboardingSubscription(grant)) return null
  const { usagePeriodKey } = await import('@/lib/billing/usage-accrual')
  if (metadata?.usageSettlements?.[usagePeriodKey(grant)]) return null
  return { ...grant, periodStart: new Date(grant.periodStart) }
}

export async function getOrganizationBillingLedger(
  organizationId: string,
  store: Pick<typeof db, 'select' | 'insert'>,
  initializingId?: string
) {
  const read = () =>
    store
      .select()
      .from(organizationBillingLedger)
      .where(eq(organizationBillingLedger.organizationId, organizationId))
      .limit(1)
  const [ledger] = await read()
  if (ledger) return ledger

  // Cancellation clears the current owner. A retained period still proves prior billing.
  const [history] = await store
    .select({ id: subscription.id })
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, 'organization'),
        eq(subscription.referenceId, organizationId),
        or(
          sql`${subscription.metadata}->>'usageSubscription' is not null`,
          sql`${subscription.metadata}->>'usageSettlements' is not null`,
          sql`${subscription.metadata}->>'initializedStripeSubscriptionId' is not null`,
          and(
            inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES]),
            initializingId ? ne(subscription.id, initializingId) : undefined
          )
        )
      )
    )
    .limit(1)
  if (!history)
    await store.insert(organizationBillingLedger).values({ organizationId }).onConflictDoNothing()
  const [payer] = await read()
  return requireBillingLedger(payer, 'team billing')
}

// Native creation only knows the Customer. Established periods keep their original payer.
export async function lockBillingAccount(
  tx: Pick<typeof db, 'select'>,
  payer: BillingReference | string
) {
  const byCustomer = typeof payer === 'string'
  const tables = byCustomer
    ? [organization, user]
    : [payer.referenceType === 'user' ? user : organization]
  for (const table of tables) {
    const [account] = await tx
      .select({ id: table.id })
      .from(table)
      .where(byCustomer ? eq(table.stripeCustomerId, payer) : eq(table.id, payer.referenceId))
      .for('no key update')
    if (account) return account
  }
}

export function selectUsageOwner(record: BillingReference, store: Pick<typeof db, 'select'>) {
  return store
    .select({ status: subscription.status, metadata: subscription.metadata })
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, record.referenceType),
        eq(subscription.referenceId, record.referenceId),
        sql`${subscription.metadata}->>'usageSubscription' is not null`
      )
    )
    .limit(1)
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
  const reference = { referenceType: 'user', referenceId: userId } as const
  const id = defaultSubscriptionId(userId)
  // Cancellation already locked the account before its subscription.
  if (!reason) await lockBillingAccount(dbClient, reference)
  const [owner] = await selectUsageOwner(reference, dbClient).for('update')
  const [previous] = await dbClient
    .select()
    .from(subscription)
    .where(eq(subscription.id, id))
    .for('update')
  const existing = await readEffectiveSubscription(reference, dbClient)
  if (existing) {
    if (!reason || !isOnboardingSubscription(existing)) return existing
    // A separate paid row can leave the default active with its old period already captured.
    const receipts = (existing.metadata as UsageMetadata | null)?.usageSettlements
    const { usagePeriodKey } = await import('@/lib/billing/usage-accrual')
    if (!receipts?.[usagePeriodKey(existing)]) return existing
  }

  const metadata = previous?.metadata as UsageMetadata | null
  const grant = await openOnboardingPeriod(metadata)
  if (previous?.status === 'incomplete' && grant) return grant
  const outgoing = (owner?.metadata as UsageMetadata | null)?.usageSubscription
  if (outgoing?.stripeSubscriptionId) {
    const { closeUsagePeriod } = await import('@/lib/billing/usage-accrual')
    const closed = await closeUsagePeriod(outgoing, dbClient)
    closed.usageSubscription = undefined
    await dbClient
      .update(subscription)
      .set({ metadata: closed })
      .where(eq(subscription.id, outgoing.id))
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
    ...reference,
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

  const defaultSubscription = await readEffectiveSubscription(reference, dbClient)
  if (!defaultSubscription) {
    throw new Error(`Failed to provision default subscription for user ${userId}`)
  }

  return defaultSubscription
}

export async function getPersonalBillingSnapshot(userId: string): Promise<PersonalBillingSnapshot> {
  try {
    const [{ billingEnabled }, current] = await Promise.all([
      getResolvedBillingSettings(),
      getActiveSubscriptionForReference({ referenceType: 'user', referenceId: userId }),
    ])
    const subscription = billingEnabled ? current : null
    if (billingEnabled && !subscription)
      throw new Error(`No active personal subscription found for billed user ${userId}`)
    // Restoring the default can reset usage and the remaining grant.
    const [payer] = await db
      .select({
        currentPeriodCost: userStats.currentPeriodCost,
        customUsageLimit: userStats.customUsageLimit,
        grantedOnboardingAllowanceUsd: userStats.grantedOnboardingAllowanceUsd,
      })
      .from(userStats)
      .where(eq(userStats.userId, userId))
      .limit(1)
    const stats = requireBillingLedger(payer, 'personal billing snapshot')
    const currentPeriodCost = Number(stats.currentPeriodCost)

    const minimumLimit = getSubscribedPersonalUsageMinimumLimit({
      subscription,
      grantedOnboardingAllowanceUsd: stats.grantedOnboardingAllowanceUsd,
    })
    const limit = billingEnabled
      ? getConfiguredPersonalUsageLimit(stats.customUsageLimit, minimumLimit)
      : Number.MAX_SAFE_INTEGER

    return {
      subscription,
      tier: toBillingTierSummary(subscription?.tier),
      currentPeriodCost,
      limit,
      isExceeded: billingEnabled && currentPeriodCost >= limit,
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
