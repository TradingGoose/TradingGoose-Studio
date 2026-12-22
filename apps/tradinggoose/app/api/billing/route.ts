import { db } from '@tradinggoose/db'
import { member, organization, subscription, systemBillingTier } from '@tradinggoose/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { groupBy } from 'lodash'
import { type NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { getSimplifiedBillingSummary } from '@/lib/billing/core/billing'
import { getOrganizationBillingData } from '@/lib/billing/core/organization'
import { getBillingGateState } from '@/lib/billing/settings'
import { BILLING_ENTITLED_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import { selectEffectiveSubscription } from '@/lib/billing/tiers'
import { createLogger } from '@/lib/logs/console/logger'
import { isOrganizationAdminRole, isOrganizationSsoEnabled } from '@/lib/organization/access'

const logger = createLogger('UnifiedBillingAPI')

type OrganizationBillingPayload = NonNullable<
  Awaited<ReturnType<typeof getOrganizationBillingData>>
>

async function getOrganizationMemberRole(organizationId: string, userId: string) {
  const memberRecord = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)))
    .limit(1)

  return memberRecord[0]?.role ?? null
}

function toOrganizationBillingPayload(
  rawBillingData: OrganizationBillingPayload,
  billingEnabled: boolean,
  userRole: string
) {
  const members = isOrganizationAdminRole(userRole)
    ? rawBillingData.members
    : rawBillingData.members.filter((row) => row.role !== null)
  return {
    organizationId: rawBillingData.organizationId,
    organizationName: rawBillingData.organizationName,
    billingEnabled,
    billingBlocked: rawBillingData.billingBlocked,
    subscriptionTier: rawBillingData.subscriptionTier,
    subscriptionStatus: rawBillingData.subscriptionStatus,
    billingInterval: rawBillingData.billingInterval,
    cancelAtPeriodEnd: rawBillingData.cancelAtPeriodEnd,
    seatPriceUsd: rawBillingData.seatPriceUsd,
    totalSeats: rawBillingData.totalSeats,
    totalCurrentUsage: rawBillingData.totalCurrentUsage,
    totalUsageLimit: rawBillingData.totalUsageLimit,
    warningThresholdPercent: rawBillingData.warningThresholdPercent,
    minimumUsageLimit: rawBillingData.minimumUsageLimit,
    averageUsagePerMember: rawBillingData.averageUsagePerMember,
    billingPeriodStart: rawBillingData.billingPeriodStart?.toISOString() || null,
    billingPeriodEnd: rawBillingData.billingPeriodEnd?.toISOString() || null,
    members: members.map((member) => ({
      ...member,
      joinedAt: member.joinedAt?.toISOString() ?? null,
      lastActive: member.lastActive?.toISOString() || null,
    })),
  }
}

async function navigation(userId: string, billingEnabled: boolean) {
  const rows = await db
    .select({
      id: organization.id,
      name: organization.name,
      role: member.role,
      periodStart: subscription.periodStart,
      periodEnd: subscription.periodEnd,
      tier: {
        ownerType: systemBillingTier.ownerType,
        usageScope: systemBillingTier.usageScope,
        canConfigureSso: systemBillingTier.canConfigureSso,
      },
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .leftJoin(
      subscription,
      and(
        eq(subscription.referenceId, organization.id),
        eq(subscription.referenceType, 'organization'),
        inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES])
      )
    )
    .leftJoin(
      systemBillingTier,
      and(
        eq(systemBillingTier.id, subscription.billingTierId),
        eq(systemBillingTier.ownerType, subscription.referenceType)
      )
    )
    .where(eq(member.userId, userId))
    .orderBy(member.createdAt, member.id, subscription.id)

  const organizations = Object.values(groupBy(rows, 'id')).map((team) => {
    const { id, name, role } = team[0]
    const current = selectEffectiveSubscription(
      team.flatMap(({ tier, ...row }) => (tier ? [{ ...row, tier }] : []))
    )
    const canConfigureSso =
      isOrganizationAdminRole(role) && isOrganizationSsoEnabled(billingEnabled, current?.tier)
    return { id, name, role, canConfigureSso }
  })
  return NextResponse.json({ billingEnabled, organizations })
}

export async function GET(request: NextRequest) {
  const session = await getSession()

  try {
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const context = searchParams.get('context') || 'user'
    const contextId = searchParams.get('id')

    if (!['user', 'organization', 'navigation'].includes(context)) {
      return NextResponse.json({ error: 'Invalid billing context' }, { status: 400 })
    }
    if (context === 'organization' && !contextId) {
      return NextResponse.json(
        { error: 'Organization ID is required when context=organization' },
        { status: 400 }
      )
    }

    const { billingEnabled } = await getBillingGateState()
    if (context === 'navigation') return await navigation(session.user.id, billingEnabled)
    if (context === 'user') {
      const summary = await getSimplifiedBillingSummary(session.user.id)
      return NextResponse.json({
        success: true,
        context,
        billingEnabled,
        data: { ...summary, billingEnabled },
      })
    }

    const userRole = await getOrganizationMemberRole(contextId!, session.user.id)
    if (!userRole) {
      return NextResponse.json(
        { error: 'Access denied - not a member of this organization' },
        { status: 403 }
      )
    }

    const billing = await getOrganizationBillingData(contextId!)
    if (!billing) {
      return NextResponse.json(
        { error: 'Organization not found or access denied' },
        { status: 404 }
      )
    }

    return NextResponse.json({
      success: true,
      context,
      billingEnabled,
      data: toOrganizationBillingPayload(billing, billingEnabled, userRole),
      userRole,
    })
  } catch (error) {
    logger.error('Failed to get billing data', {
      userId: session?.user?.id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
