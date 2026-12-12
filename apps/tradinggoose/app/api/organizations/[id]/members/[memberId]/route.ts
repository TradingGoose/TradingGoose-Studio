import { db, member, user, userStats } from '@tradinggoose/db'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { getOrganizationBillingData } from '@/lib/billing/core/organization'
import { getUserUsageData } from '@/lib/billing/core/usage'
import { createLogger } from '@/lib/logs/console/logger'
import { changeOrganizationMember, MembershipError } from '@/lib/organization/membership'

const logger = createLogger('OrganizationMemberAPI')

type MemberUsagePayload = {
  currentPeriodCost: number | string | null
  customUsageLimit: string | null
  customUsageLimitUpdatedAt: Date | null
  lastPeriodCost: string | null
  billingPeriodStart: Date | null
  billingPeriodEnd: Date | null
  usageScope?: 'individual' | 'pooled'
  sharedCurrentPeriodCost?: number | null
}

/**
 * GET /api/organizations/[id]/members/[memberId]
 * Get individual organization member details
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; memberId: string }> }
) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId, memberId } = await params
    const url = new URL(request.url)
    const includeUsage = url.searchParams.get('include') === 'usage'

    // Verify user has access to this organization
    const userMember = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
      .limit(1)

    if (userMember.length === 0) {
      return NextResponse.json(
        { error: 'Forbidden - Not a member of this organization' },
        { status: 403 }
      )
    }

    const userRole = userMember[0].role
    const hasAdminAccess = ['owner', 'admin'].includes(userRole)

    // Get target member details
    const memberQuery = db
      .select({
        id: member.id,
        userId: member.userId,
        organizationId: member.organizationId,
        role: member.role,
        createdAt: member.createdAt,
        userName: user.name,
        userEmail: user.email,
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, memberId)))
      .limit(1)

    const memberEntry = await memberQuery

    if (memberEntry.length === 0) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 })
    }

    // Check if user can view this member's details
    const canViewDetails = hasAdminAccess || session.user.id === memberId

    if (!canViewDetails) {
      return NextResponse.json({ error: 'Forbidden - Insufficient permissions' }, { status: 403 })
    }

    let memberData: (typeof memberEntry)[number] & { usage?: MemberUsagePayload } = memberEntry[0]

    // Include usage data if requested and user has permission
    if (includeUsage && hasAdminAccess) {
      const usageData = await db
        .select({
          currentPeriodCost: userStats.currentPeriodCost,
          customUsageLimit: userStats.customUsageLimit,
          customUsageLimitUpdatedAt: userStats.customUsageLimitUpdatedAt,
          lastPeriodCost: userStats.lastPeriodCost,
        })
        .from(userStats)
        .where(eq(userStats.userId, memberId))
        .limit(1)

      const organizationBillingData = await getOrganizationBillingData(organizationId)

      if (organizationBillingData?.subscriptionTier) {
        const usageScope = organizationBillingData.subscriptionTier.usageScope
        const memberUsage = organizationBillingData.members.find(
          (organizationMember) => organizationMember.userId === memberId
        )
        const defaultUsage = usageData[0] ?? {
          currentPeriodCost: null,
          customUsageLimit: null,
          customUsageLimitUpdatedAt: null,
          lastPeriodCost: null,
        }

        memberData = {
          ...memberData,
          usage: {
            ...defaultUsage,
            currentPeriodCost:
              usageScope === 'individual' ? (memberUsage?.currentUsage ?? 0) : null,
            billingPeriodStart: organizationBillingData.billingPeriodStart,
            billingPeriodEnd: organizationBillingData.billingPeriodEnd,
            usageScope,
            sharedCurrentPeriodCost:
              usageScope === 'pooled' ? organizationBillingData.totalCurrentUsage : null,
          },
        }
      } else if (usageData.length > 0) {
        const computed = await getUserUsageData(memberId)

        memberData = {
          ...memberData,
          usage: {
            ...usageData[0],
            billingPeriodStart: computed.billingPeriodStart,
            billingPeriodEnd: computed.billingPeriodEnd,
          },
        }
      }
    }

    return NextResponse.json({
      success: true,
      data: memberData,
      userRole,
      hasAdminAccess,
    })
  } catch (error) {
    logger.error('Failed to get organization member', {
      organizationId: (await params).id,
      memberId: (await params).memberId,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

async function changeMember(
  request: NextRequest,
  params: Promise<{ id: string; memberId: string }>,
  remove: boolean
) {
  const session = await getSession()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  try {
    const { id: organizationId, memberId: userId } = await params
    const role = remove ? null : (await request.json()).role
    if (!remove && !['owner', 'admin', 'member'].includes(role))
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 })
    const data = await changeOrganizationMember({
      organizationId,
      actorUserId: session.user.id,
      userId,
      role,
    })
    return NextResponse.json({ success: true, data })
  } catch (error) {
    if (error instanceof MembershipError)
      return NextResponse.json({ error: error.message }, { status: error.status })
    logger.error('Failed to change team membership', { error })
    return NextResponse.json({ error: 'Failed to change team membership' }, { status: 500 })
  }
}
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; memberId: string }> }
) {
  return changeMember(request, params, false)
}
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; memberId: string }> }
) {
  return changeMember(request, params, true)
}
