import { db } from '@tradinggoose/db'
import {
  member,
  organization,
  organizationBillingLedger,
  organizationMemberBillingLedger,
  user,
  userStats,
} from '@tradinggoose/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { getBillingTierPricing, getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import {
  canTierEditUsageLimit,
  getSubscriptionUsageAllowanceUsd,
  getTierUsageAllowanceUsd,
  toBillingTierSummary,
} from '@/lib/billing/tiers'
import { getOccupiedSeatCount } from '@/lib/billing/validation/seat-management'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('OrganizationBilling')

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100
}

export async function getOrganizationBillingLedger(organizationId: string) {
  const [team] = await db
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1)
  if (!team) return null

  const read = () =>
    db
      .select()
      .from(organizationBillingLedger)
      .where(eq(organizationBillingLedger.organizationId, organizationId))
      .limit(1)
  let [row] = await read()
  if (!row) {
    await db
      .insert(organizationBillingLedger)
      .values({ organizationId })
      .onConflictDoNothing({ target: [organizationBillingLedger.organizationId] })
    ;[row] = await read()
  }
  if (!row) return null
  return {
    currentPeriodCost: Number(row.currentPeriodCost),
    lastPeriodCost: Number(row.lastPeriodCost),
    billedOverageThisPeriod: Number(row.billedOverageThisPeriod),
    currentPeriodCopilotCost: Number(row.currentPeriodCopilotCost),
    lastPeriodCopilotCost: Number(row.lastPeriodCopilotCost),
    totalCost: Number(row.totalCost),
    totalCopilotCost: Number(row.totalCopilotCost),
    billingBlocked: row.billingBlocked,
  }
}

export async function getOrganizationMemberBillingLedger(organizationId: string, userId: string) {
  const read = () =>
    db
      .select({ currentPeriodCost: organizationMemberBillingLedger.currentPeriodCost })
      .from(organizationMemberBillingLedger)
      .where(
        and(
          eq(organizationMemberBillingLedger.organizationId, organizationId),
          eq(organizationMemberBillingLedger.userId, userId)
        )
      )
      .limit(1)
  let [row] = await read()
  if (!row) {
    await db
      .insert(organizationMemberBillingLedger)
      .values({ organizationId, userId })
      .onConflictDoNothing({
        target: [
          organizationMemberBillingLedger.organizationId,
          organizationMemberBillingLedger.userId,
        ],
      })
    ;[row] = await read()
  }
  return row ? { currentPeriodCost: Number(row.currentPeriodCost) } : null
}

async function getOrganizationMemberBillingLedgers(organizationId: string) {
  const rows = await db
    .select({
      userId: organizationMemberBillingLedger.userId,
      currentPeriodCost: organizationMemberBillingLedger.currentPeriodCost,
      lastActive: organizationMemberBillingLedger.lastActive,
    })
    .from(organizationMemberBillingLedger)
    .where(eq(organizationMemberBillingLedger.organizationId, organizationId))
  return rows.map((row) => ({ ...row, currentPeriodCost: Number(row.currentPeriodCost) }))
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

export function getOrganizationMinimumUsageLimitUsd(
  subscription: Awaited<ReturnType<typeof getOrganizationSubscription>> | null
): number {
  return roundCurrency(getSubscriptionUsageAllowanceUsd(subscription))
}

/**
 * Get comprehensive organization billing and usage data
 */
export async function getOrganizationBillingData(organizationId: string) {
  try {
    // Get organization info
    const orgRecord = await db
      .select()
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1)

    if (orgRecord.length === 0) {
      logger.warn('Organization not found', { organizationId })
      return null
    }

    const organizationData = orgRecord[0]

    // Get organization subscription directly (referenceId = organizationId)
    const [
      { billingEnabled, usageWarningThresholdPercent },
      subscription,
      billingLedger,
      usedSeats,
    ] = await Promise.all([
      getResolvedBillingSettings(),
      getOrganizationSubscription(organizationId),
      getOrganizationBillingLedger(organizationId),
      getOccupiedSeatCount(organizationId),
    ])

    if (!billingLedger) {
      logger.warn('Organization billing ledger not found', { organizationId })
      return null
    }

    const memberRows: Pick<
      MemberUsageData,
      'userId' | 'userName' | 'userEmail' | 'role' | 'joinedAt' | 'lastActive'
    >[] = await db
      .select({
        userId: member.userId,
        userName: user.name,
        userEmail: user.email,
        role: member.role,
        joinedAt: member.createdAt,
        lastActive: userStats.lastActive,
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .leftJoin(userStats, eq(member.userId, userStats.userId))
      .where(eq(member.organizationId, organizationId))

    const memberIds = new Set(memberRows.map((row) => row.userId))
    const memberLedgers =
      !subscription || subscription.tier.usageScope === 'individual'
        ? await getOrganizationMemberBillingLedgers(organizationId)
        : []
    const memberLedgerByUserId = new Map(memberLedgers.map((ledger) => [ledger.userId, ledger]))
    const otherActorIds = memberLedgers
      .filter((ledger) => !memberIds.has(ledger.userId))
      .map((ledger) => ledger.userId)
    if (otherActorIds.length) {
      const actors = await db
        .select({ userId: user.id, userName: user.name, userEmail: user.email })
        .from(user)
        .where(inArray(user.id, otherActorIds))
      memberRows.push(
        ...actors.map((actor) => ({
          ...actor,
          role: null,
          joinedAt: null,
          lastActive: memberLedgerByUserId.get(actor.userId)!.lastActive,
        }))
      )
    }

    const active = billingEnabled ? subscription : null
    const individual = active?.tier.usageScope === 'individual'
    const usageLimit = !billingEnabled
      ? Number.MAX_SAFE_INTEGER
      : individual
        ? getTierUsageAllowanceUsd(active.tier)
        : 0
    const members: MemberUsageData[] = memberRows.map((row) => {
      const currentUsage = memberLedgerByUserId.get(row.userId)?.currentPeriodCost ?? 0
      return {
        ...row,
        currentUsage,
        usageLimit,
        percentUsed:
          individual && usageLimit > 0 ? roundCurrency((currentUsage / usageLimit) * 100) : 0,
        isOverLimit: currentUsage > usageLimit,
      }
    })
    const totalCurrentUsage =
      individual || (!active && memberLedgers.length)
        ? memberLedgers.reduce((sum, ledger) => sum + ledger.currentPeriodCost, 0)
        : billingLedger.currentPeriodCost
    const minimumUsageLimit = active ? getOrganizationMinimumUsageLimitUsd(active) : 0
    const totalUsageLimit = !active
      ? usageLimit
      : individual
        ? roundCurrency(memberIds.size * usageLimit)
        : roundCurrency(Math.max(Number(organizationData.orgUsageLimit ?? 0), minimumUsageLimit))
    return {
      organizationId,
      organizationName: organizationData.name,
      subscriptionTier: active ? toBillingTierSummary(active.tier) : null,
      subscriptionStatus: active?.status ?? null,
      seatPriceUsd: active ? roundCurrency(getBillingTierPricing(active.tier).basePrice) : 0,
      seatCount: active?.tier.seatCount ?? null,
      seatMaximum: active?.tier.seatMaximum ?? null,
      seatMode: active?.tier.seatMode ?? null,
      totalSeats: active ? Math.max(active.seats ?? active.tier.seatCount ?? 1, 1) : memberIds.size,
      usedSeats,
      totalCurrentUsage: roundCurrency(totalCurrentUsage),
      totalUsageLimit,
      warningThresholdPercent: active ? usageWarningThresholdPercent : 0,
      minimumUsageLimit,
      averageUsagePerMember: members.length ? roundCurrency(totalCurrentUsage / members.length) : 0,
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
      billingBlocked: active ? billingLedger.billingBlocked : false,
    }
  } catch (error) {
    logger.error('Failed to get organization billing data', { organizationId, error })
    throw error
  }
}

/**
 * Update organization usage limit (cap)
 */
export async function updateOrganizationUsageLimit(
  organizationId: string,
  newLimit: number
): Promise<{ success: boolean; error?: string }> {
  try {
    // Validate the organization exists
    const orgRecord = await db
      .select()
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1)

    if (orgRecord.length === 0) {
      return { success: false, error: 'Organization not found' }
    }

    // Get subscription to validate minimum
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

    // Validate new limit is not below minimum
    if (newLimit < minimumUsageLimit) {
      return {
        success: false,
        error: `Usage limit cannot be less than the minimum included allowance of $${minimumUsageLimit.toFixed(2)}`,
      }
    }

    // Update the organization usage limit
    // Convert number to string for decimal column
    await db
      .update(organization)
      .set({
        orgUsageLimit: roundCurrency(newLimit).toFixed(2),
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

/**
 * Check if a user is an owner or admin of a specific organization
 *
 * @param userId - The ID of the user to check
 * @param organizationId - The ID of the organization
 * @returns Promise<boolean> - True if the user is an owner or admin of the organization
 */
export async function isOrganizationOwnerOrAdmin(
  userId: string,
  organizationId: string
): Promise<boolean> {
  try {
    const memberRecord = await db
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, organizationId)))
      .limit(1)

    if (memberRecord.length === 0) {
      return false
    }

    const userRole = memberRecord[0].role
    return ['owner', 'admin'].includes(userRole)
  } catch (error) {
    logger.error('Error checking organization ownership/admin status:', error)
    return false
  }
}
