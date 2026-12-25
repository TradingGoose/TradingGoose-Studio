import { db } from '@tradinggoose/db'
import {
  member,
  organization,
  organizationMemberBillingLedger,
  user,
} from '@tradinggoose/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getOrganizationBillingLedger } from '@/lib/billing/core/subscription'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { parseBillingAmount } from '@/lib/billing/subscriptions/utils'
import { canTierEditUsageLimit } from '@/lib/billing/tier-summary'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierBasePrice,
  getTierUsageAllowanceUsd,
  type SubscriptionWithTier,
  toBillingTierSummary,
} from '@/lib/billing/tiers'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('OrganizationBilling')

// ES2023 Intl accepts decimal strings directly. Keep the precision through half-cent rounding.
const formatCurrency = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
}).format as (value: number | string) => string

function roundCurrency(value: number | string): number {
  return Number(formatCurrency(value))
}

function getOrganizationMemberBillingLedgers(organizationId: string) {
  return db
    .select({
      userId: organizationMemberBillingLedger.userId,
      userName: user.name,
      userEmail: user.email,
      currentPeriodCost: organizationMemberBillingLedger.currentPeriodCost,
      lastActive: organizationMemberBillingLedger.lastActive,
      total: sql<string>`sum(${organizationMemberBillingLedger.currentPeriodCost}) over ()::text`,
    })
    .from(organizationMemberBillingLedger)
    .innerJoin(user, eq(organizationMemberBillingLedger.userId, user.id))
    .where(eq(organizationMemberBillingLedger.organizationId, organizationId))
}

export interface MemberUsageData {
  userId: string
  userName: string
  userEmail: string
  currentUsage: number
  usageLimit: number
  percentUsed: number
  isOverLimit: boolean
  role: string | null
  joinedAt: Date | null
  lastActive: Date | null
}

function getOrganizationMinimumUsageLimitUsd(subscription: SubscriptionWithTier): number {
  return roundCurrency(getSubscriptionUsageAllowanceUsd(subscription))
}

async function readOrganization(id: string) {
  const [team] = await db.select().from(organization).where(eq(organization.id, id)).limit(1)
  return team
}

export async function getOrganizationBillingData(organizationId: string) {
  try {
    const organizationData = await readOrganization(organizationId)
    if (!organizationData) {
      logger.warn('Organization not found', { organizationId })
      return null
    }

    const [{ billingEnabled, usageWarningThresholdPercent }, subscription] = await Promise.all([
      getResolvedBillingSettings(),
      getOrganizationSubscription(organizationId),
    ])
    const billingLedger = await getOrganizationBillingLedger(organizationId, db)

    const memberRows: Pick<
      MemberUsageData,
      'userId' | 'userName' | 'userEmail' | 'role' | 'joinedAt'
    >[] = await db
      .select({
        userId: member.userId,
        userName: user.name,
        userEmail: user.email,
        role: member.role,
        joinedAt: member.createdAt,
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(eq(member.organizationId, organizationId))

    const memberIds = new Set(memberRows.map((row) => row.userId))
    const active = billingEnabled ? subscription : null
    const individual = active?.tier.usageScope === 'individual'
    const memberLedgers =
      !active || individual ? await getOrganizationMemberBillingLedgers(organizationId) : []
    const usageByUserId = new Map<string, Pick<MemberUsageData, 'currentUsage' | 'lastActive'>>()
    for (const { currentPeriodCost, lastActive, total: _, ...actor } of memberLedgers) {
      const currentUsage = Number(currentPeriodCost)
      usageByUserId.set(actor.userId, { currentUsage, lastActive })
      if (!memberIds.has(actor.userId) && subscription?.tier.usageScope !== 'pooled') {
        memberRows.push({ ...actor, role: null, joinedAt: null })
      }
    }

    const usageLimit = !billingEnabled
      ? Number.MAX_SAFE_INTEGER
      : individual
        ? getTierUsageAllowanceUsd(active.tier)
        : 0
    const members: MemberUsageData[] = memberRows.map((row) => {
      const { currentUsage = 0, lastActive = null } = usageByUserId.get(row.userId) ?? {}
      return {
        ...row,
        currentUsage,
        lastActive,
        usageLimit,
        percentUsed:
          individual && usageLimit > 0 ? roundCurrency((currentUsage / usageLimit) * 100) : 0,
        isOverLimit: currentUsage > usageLimit,
      }
    })
    const totalCurrentUsage =
      memberLedgers[0]?.total ?? (individual ? '0' : billingLedger.currentPeriodCost)
    const [average] = await db.execute<{ amount: string }>(
      sql`select round(${totalCurrentUsage}::numeric / nullif(${memberIds.size}::numeric,0), 2)::text as amount`
    )
    const minimumUsageLimit = active ? getOrganizationMinimumUsageLimitUsd(active) : 0
    const totalUsageLimit = !active
      ? usageLimit
      : individual
        ? roundCurrency(memberIds.size * usageLimit)
        : roundCurrency(Math.max(Number(organizationData.orgUsageLimit ?? 0), minimumUsageLimit))
    return {
      organizationId,
      organizationName: organizationData.name,
      billingBlocked: billingEnabled && billingLedger.billingBlocked,
      subscriptionTier: active ? toBillingTierSummary(active.tier) : null,
      subscriptionStatus: active?.status ?? null,
      billingInterval: active?.billingInterval ?? null,
      cancelAtPeriodEnd: active?.cancelAtPeriodEnd ?? false,
      seatPriceUsd: active
        ? roundCurrency(getTierBasePrice(active.tier, active.billingInterval))
        : 0,
      totalSeats: active?.seats ?? memberIds.size,
      totalCurrentUsage: roundCurrency(totalCurrentUsage),
      totalUsageLimit,
      warningThresholdPercent: active ? usageWarningThresholdPercent : 0,
      minimumUsageLimit,
      averageUsagePerMember: Number(average.amount),
      billingPeriodStart: active?.periodStart ?? null,
      billingPeriodEnd: active?.periodEnd ?? null,
      members: members.sort((a, b) => b.currentUsage - a.currentUsage),
      currentPeriodCost: roundCurrency(billingLedger.currentPeriodCost),
      lastPeriodCost: roundCurrency(billingLedger.lastPeriodCost),
      billedOverageThisPeriod: active ? roundCurrency(billingLedger.billedOverageThisPeriod) : 0,
      currentPeriodCopilotCost: roundCurrency(billingLedger.currentPeriodCopilotCost),
      lastPeriodCopilotCost: roundCurrency(billingLedger.lastPeriodCopilotCost),
      totalCost: roundCurrency(billingLedger.totalCost),
      totalCopilotCost: roundCurrency(billingLedger.totalCopilotCost),
    }
  } catch (error) {
    logger.error('Failed to get organization billing data', { organizationId, error })
    throw error
  }
}

export async function updateOrganizationUsageLimit(
  organizationId: string,
  newLimit: number
): Promise<{ success: boolean; error?: string }> {
  try {
    if (!(await readOrganization(organizationId))) {
      return { success: false, error: 'Organization not found' }
    }

    const subscription = await getOrganizationSubscription(organizationId)
    if (!subscription) {
      return { success: false, error: 'No active subscription found' }
    }

    if (!canTierEditUsageLimit(subscription.tier)) {
      return {
        success: false,
        error: 'This tier does not allow usage limit changes',
      }
    }

    if (subscription.tier.usageScope === 'individual') {
      return {
        success: false,
        error: 'Organization-level usage caps are only available for pooled billing tiers',
      }
    }

    const minimumUsageLimit = getOrganizationMinimumUsageLimitUsd(subscription)

    if (newLimit < minimumUsageLimit) {
      return {
        success: false,
        error: `Usage limit cannot be less than the minimum included allowance of $${minimumUsageLimit.toFixed(2)}`,
      }
    }

    parseBillingAmount(newLimit * 100)
    await db
      .update(organization)
      .set({
        orgUsageLimit: formatCurrency(newLimit),
        updatedAt: new Date(),
      })
      .where(eq(organization.id, organizationId))

    logger.info('Organization usage limit updated', {
      organizationId,
      newLimit,
      minimumUsageLimit,
    })

    return { success: true }
  } catch (error) {
    logger.error('Failed to update organization usage limit', {
      organizationId,
      newLimit,
      error,
    })
    return {
      success: false,
      error: 'Failed to update usage limit',
    }
  }
}

export async function hasOrganizationMembership(
  userId: string,
  store: Pick<typeof db, 'select'> = db
) {
  const memberships = await store
    .select({ id: member.id })
    .from(member)
    .where(eq(member.userId, userId))
    .limit(1)
  return memberships.length > 0
}

export async function isOrganizationOwnerOrAdmin(
  userId: string,
  organizationId: string
): Promise<boolean> {
  try {
    const [membership] = await db
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)))
      .limit(1)

    return membership?.role === 'owner' || membership?.role === 'admin'
  } catch (error) {
    logger.error('Error checking organization ownership/admin status:', error)
    return false
  }
}
