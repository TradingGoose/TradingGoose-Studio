import { db } from '@tradinggoose/db'
import { type subscription, systemBillingTier } from '@tradinggoose/db/schema'
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { BillingTierSummary } from '@/lib/billing/types'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('BillingTiers')

export type BillingTierRecord = typeof systemBillingTier.$inferSelect
export type SubscriptionRecord = typeof subscription.$inferSelect
type BillingReferenceType = SubscriptionRecord['referenceType']
export type SubscriptionWithTier = SubscriptionRecord & {
  tier: BillingTierRecord
}
export type BillingScopeType = BillingReferenceType | 'organization_member'
export interface BillingReference {
  referenceType: BillingReferenceType
  referenceId: string
}
export interface BillingScope {
  scopeType: BillingScopeType
  scopeId: string
  organizationId: string | null
  userId: string | null
}
type OrganizationSubscriptionWithTier = SubscriptionWithTier & {
  tier: BillingTierRecord & { ownerType: 'organization' }
}

type SubscriptionScopeRecord = BillingReference & {
  tier?: BillingTierRecord | null
}

export function parseBillingAmount(value: string | number | null | undefined): number {
  if (value == null) return 0
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount < 0 || (typeof value === 'string' && !value.trim()))
    throw new Error('Invalid billing amount')
  return amount
}

function parseOptionalBillingAmount(value: string | number | null | undefined): number | null {
  return value === null || value === undefined ? null : parseBillingAmount(value)
}

export function isFreeBillingTier(tier: BillingTierRecord | null | undefined): boolean {
  return Boolean(
    tier &&
      parseBillingAmount(tier.monthlyPriceUsd) <= 0 &&
      parseBillingAmount(tier.yearlyPriceUsd) <= 0
  )
}

export function usesIndividualBillingLedger(tier: BillingTierRecord | null | undefined): boolean {
  return Boolean(tier && tier.usageScope === 'individual')
}

export function getTierBasePrice(tier: BillingTierRecord | null | undefined): number {
  return parseBillingAmount(tier?.monthlyPriceUsd)
}

export function getTierUsageAllowanceUsd(tier: BillingTierRecord | null | undefined): number {
  return parseBillingAmount(tier?.includedUsageLimitUsd)
}

export function getSubscriptionUsageAllowanceUsd(
  subscription: { tier: BillingTierRecord; seats?: number | null } | null
): number {
  const tier = subscription?.tier
  const allowance = getTierUsageAllowanceUsd(tier)
  return tier?.ownerType === 'organization'
    ? Math.max(subscription?.seats ?? 1, 1) * allowance
    : allowance
}

export function getTierDisplayName(tier: BillingTierRecord | null | undefined): string {
  return tier?.displayName || 'Billing tier'
}

export function toBillingTierSummary(
  tier: BillingTierRecord | null | undefined
): BillingTierSummary {
  if (!tier) {
    return EMPTY_BILLING_TIER_SUMMARY
  }

  return {
    id: tier.id,
    displayName: tier.displayName,
    status: tier.status,
    ownerType: tier.ownerType,
    usageScope: tier.usageScope,
    seatMode: tier.seatMode,
    displayOrder: tier.displayOrder,
    monthlyPriceUsd: parseOptionalBillingAmount(tier.monthlyPriceUsd),
    yearlyPriceUsd: parseOptionalBillingAmount(tier.yearlyPriceUsd),
    includedUsageLimitUsd: parseOptionalBillingAmount(tier.includedUsageLimitUsd),
    storageLimitGb: tier.storageLimitGb ?? null,
    concurrencyLimit: tier.concurrencyLimit ?? null,
    seatCount: tier.seatCount ?? null,
    seatMaximum: tier.seatMaximum ?? null,
    syncRateLimitPerMinute: tier.syncRateLimitPerMinute ?? null,
    asyncRateLimitPerMinute: tier.asyncRateLimitPerMinute ?? null,
    apiEndpointRateLimitPerMinute: tier.apiEndpointRateLimitPerMinute ?? null,
    maxPendingAgeSeconds: tier.maxPendingAgeSeconds ?? null,
    maxPendingCount: tier.maxPendingCount ?? null,
    canEditUsageLimit: tier.canEditUsageLimit,
    canConfigureSso: tier.canConfigureSso,
    logRetentionDays: tier.logRetentionDays ?? null,
    workflowExecutionMultiplier: getTierWorkflowExecutionMultiplier(tier),
    workflowModelCostMultiplier: getTierWorkflowModelCostMultiplier(tier),
    functionExecutionMultiplier: getTierFunctionExecutionMultiplier(tier),
    copilotCostMultiplier: getTierCopilotCostMultiplier(tier),
    pricingFeatures: tier.pricingFeatures,
    isPublic: tier.isPublic,
    hasStripeMonthlyPriceId: Boolean(tier.stripeMonthlyPriceId),
  }
}

export function getTierRateLimits(tier: BillingTierRecord | null | undefined) {
  return {
    syncPerMinute: Math.max(tier?.syncRateLimitPerMinute ?? 0, 0),
    asyncPerMinute: Math.max(tier?.asyncRateLimitPerMinute ?? 0, 0),
    apiEndpointPerMinute: Math.max(tier?.apiEndpointRateLimitPerMinute ?? 0, 0),
  }
}

export function getTierWorkflowModelCostMultiplier(
  tier: BillingTierRecord | null | undefined
): number {
  return parseBillingAmount(tier?.workflowModelCostMultiplier ?? 1)
}

export function getTierWorkflowExecutionMultiplier(
  tier: BillingTierRecord | null | undefined
): number {
  return parseBillingAmount(tier?.workflowExecutionMultiplier ?? 1)
}

export function getTierFunctionExecutionMultiplier(
  tier: BillingTierRecord | null | undefined
): number {
  return parseBillingAmount(tier?.functionExecutionMultiplier ?? 1)
}

export function getTierCopilotCostMultiplier(tier: BillingTierRecord | null | undefined): number {
  return parseBillingAmount(tier?.copilotCostMultiplier ?? 1)
}

function getSubscriptionDateValue(value: Date | null | undefined): number {
  return value instanceof Date ? value.getTime() : 0
}

function compareEffectiveSubscriptions(
  left: Pick<SubscriptionWithTier, 'tier' | 'periodStart' | 'periodEnd'>,
  right: Pick<SubscriptionWithTier, 'tier' | 'periodStart' | 'periodEnd'>
): number {
  const leftOwnerRank = left.tier.usageScope === 'pooled' ? 1 : 0
  const rightOwnerRank = right.tier.usageScope === 'pooled' ? 1 : 0

  if (leftOwnerRank !== rightOwnerRank) {
    return leftOwnerRank - rightOwnerRank
  }

  const periodEndDiff =
    getSubscriptionDateValue(left.periodEnd) - getSubscriptionDateValue(right.periodEnd)
  if (periodEndDiff !== 0) {
    return periodEndDiff
  }

  return getSubscriptionDateValue(left.periodStart) - getSubscriptionDateValue(right.periodStart)
}

export function selectEffectiveSubscription<T extends SubscriptionWithTier>(
  subscriptions: T[]
): T | null {
  return subscriptions.reduce<T | null>((effectiveSubscription, candidate) => {
    if (!effectiveSubscription) {
      return candidate
    }

    return compareEffectiveSubscriptions(candidate, effectiveSubscription) > 0
      ? candidate
      : effectiveSubscription
  }, null)
}

// The catalog default can move while an existing personal grant is still in use.
export function isOnboardingSubscription(
  sub: Pick<SubscriptionWithTier, 'tier' | 'stripeSubscriptionId'> | null
) {
  return sub?.tier.ownerType === 'user' && !sub.stripeSubscriptionId
}

export function isOrganizationSubscription(
  subscriptionRecord: { tier?: BillingTierRecord | null } | null | undefined
): subscriptionRecord is OrganizationSubscriptionWithTier {
  return subscriptionRecord?.tier?.ownerType === 'organization'
}

export function getSubscriptionBillingScope(
  individualUserId: string,
  subscriptionRecord: SubscriptionScopeRecord | null | undefined
): BillingScope {
  if (subscriptionRecord?.tier?.usageScope === 'pooled' && subscriptionRecord.referenceId) {
    return {
      scopeId: subscriptionRecord.referenceId,
      scopeType: subscriptionRecord.referenceType,
      organizationId:
        subscriptionRecord.referenceType === 'organization' ? subscriptionRecord.referenceId : null,
      userId: null,
    }
  }

  if (subscriptionRecord?.referenceType === 'organization' && subscriptionRecord.referenceId) {
    return {
      scopeId: `${subscriptionRecord.referenceId}:${individualUserId}`,
      scopeType: 'organization_member',
      organizationId: subscriptionRecord.referenceId,
      userId: individualUserId,
    }
  }

  return {
    scopeId: individualUserId,
    scopeType: 'user',
    organizationId: null,
    userId: individualUserId,
  }
}

export async function getBillingTierById(
  id: string,
  store: Pick<typeof db, 'select'> = db
): Promise<BillingTierRecord | null> {
  const rows = await store
    .select()
    .from(systemBillingTier)
    .where(eq(systemBillingTier.id, id))
    .limit(1)

  return rows[0] ?? null
}

export async function getDefaultBillingTier(
  store: Pick<typeof db, 'select'> = db
): Promise<BillingTierRecord | null> {
  const rows = await store
    .select()
    .from(systemBillingTier)
    .where(
      and(
        eq(systemBillingTier.status, 'active'),
        eq(systemBillingTier.isDefault, true),
        eq(systemBillingTier.isPublic, true),
        eq(systemBillingTier.ownerType, 'user'),
        eq(systemBillingTier.usageScope, 'individual'),
        eq(systemBillingTier.seatMode, 'fixed'),
        sql`coalesce(${systemBillingTier.monthlyPriceUsd}, '0')::numeric = 0`,
        sql`coalesce(${systemBillingTier.yearlyPriceUsd}, '0')::numeric = 0`
      )
    )
    .orderBy(asc(systemBillingTier.displayOrder))
    .limit(1)

  return rows[0] ?? null
}

export async function requireDefaultBillingTier(
  store: Pick<typeof db, 'select'> = db
): Promise<BillingTierRecord> {
  const tier = await getDefaultBillingTier(store)
  if (!tier) {
    throw new Error('No active default billing tier configured')
  }

  return tier
}

export async function getPublicBillingTiers(): Promise<BillingTierRecord[]> {
  return db
    .select()
    .from(systemBillingTier)
    .where(and(eq(systemBillingTier.status, 'active'), eq(systemBillingTier.isPublic, true)))
    .orderBy(asc(systemBillingTier.displayOrder))
}

export async function getActiveStripeBillingTiers(
  store: Pick<typeof db, 'select'> = db
): Promise<BillingTierRecord[]> {
  return store
    .select()
    .from(systemBillingTier)
    .where(
      and(eq(systemBillingTier.status, 'active'), isNotNull(systemBillingTier.stripeMonthlyPriceId))
    )
    .orderBy(asc(systemBillingTier.displayOrder))
}

export async function getResolvableStripeBillingTiers(
  store: Pick<typeof db, 'select'> = db
): Promise<BillingTierRecord[]> {
  return store
    .select()
    .from(systemBillingTier)
    .where(
      and(
        inArray(systemBillingTier.status, ['active', 'archived']),
        isNotNull(systemBillingTier.stripeMonthlyPriceId)
      )
    )
    .orderBy(asc(systemBillingTier.displayOrder))
}

export async function getPrimaryPublicUserUpgradeTier(): Promise<BillingTierRecord | null> {
  const tiers = await getPublicBillingTiers()
  const tier = tiers.find(
    (candidate) =>
      candidate.ownerType === 'user' &&
      candidate.usageScope === 'individual' &&
      !isFreeBillingTier(candidate)
  )
  return tier ?? null
}

export async function getAllBillingTiers(): Promise<BillingTierRecord[]> {
  return db.select().from(systemBillingTier).orderBy(asc(systemBillingTier.displayOrder))
}

export async function getHiddenEnterprisePlaceholderTier(): Promise<BillingTierRecord | null> {
  const rows = await db
    .select()
    .from(systemBillingTier)
    .where(
      and(
        eq(systemBillingTier.status, 'active'),
        eq(systemBillingTier.isPublic, false),
        eq(systemBillingTier.ownerType, 'organization'),
        isNull(systemBillingTier.stripeMonthlyPriceId)
      )
    )
    .orderBy(asc(systemBillingTier.displayOrder))
    .limit(1)

  return rows[0] ?? null
}

export async function hydrateSubscriptionsWithTiers(
  subscriptions: SubscriptionRecord[],
  store: Pick<typeof db, 'select'> = db
): Promise<SubscriptionWithTier[]> {
  const tierIds = [
    ...new Set(
      subscriptions
        .map((row) => row.billingTierId)
        .filter((tierId): tierId is string => Boolean(tierId))
    ),
  ]

  if (tierIds.length === 0) {
    return []
  }

  const tiers = await store
    .select()
    .from(systemBillingTier)
    .where(inArray(systemBillingTier.id, tierIds))

  const tiersById = new Map(tiers.map((tier) => [tier.id, tier]))

  return subscriptions.flatMap((subscriptionRecord) => {
    if (!subscriptionRecord.billingTierId) {
      logger.error('Active subscription missing billingTierId', {
        subscriptionId: subscriptionRecord.id,
        referenceType: subscriptionRecord.referenceType,
        referenceId: subscriptionRecord.referenceId,
      })
      return []
    }

    const tier = tiersById.get(subscriptionRecord.billingTierId)
    if (!tier) {
      logger.error('Active subscription billing tier not found', {
        subscriptionId: subscriptionRecord.id,
        billingTierId: subscriptionRecord.billingTierId,
      })
      return []
    }

    if (subscriptionRecord.referenceType !== tier.ownerType) {
      logger.error('Subscription ownership does not match billing tier owner type', {
        subscriptionId: subscriptionRecord.id,
        billingTierId: subscriptionRecord.billingTierId,
        referenceType: subscriptionRecord.referenceType,
        tierOwnerType: tier.ownerType,
      })
      return []
    }

    return [{ ...subscriptionRecord, tier }]
  })
}
