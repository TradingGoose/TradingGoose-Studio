import { db, member, permissions, user, userStats, workspace } from '@tradinggoose/db'
import { and, eq, inArray, notExists } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { getOrganizationBillingData } from '@/lib/billing/core/organization'
import { getUserUsageData } from '@/lib/billing/core/usage'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import { buildWorkspaceAccessScope } from '@/lib/permissions/utils'
import { runYjsDrainFencedTransaction } from '@/lib/yjs/server/snapshot-bridge'
import { createSavedEntityErrorResponse } from '@/app/api/saved-entity-error-response'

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

type MemberParams = { params: Promise<{ id: string; memberId: string }> }

export function PUT(request: NextRequest, { params }: MemberParams) {
  return changeMember(request, params, false)
}

export function DELETE(request: NextRequest, { params }: MemberParams) {
  return changeMember(request, params, true)
}

async function changeMember(request: NextRequest, params: MemberParams['params'], remove: boolean) {
  try {
    const session = await getSession()
    if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const { id: organizationId, memberId } = await params
    const actorId = session.user.id
    const leaving = remove && actorId === memberId
    const role = remove ? null : (await request.json()).role
    if (!remove && role !== 'admin' && role !== 'member')
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 })

    const response = await withOrganizationAdmission({ organizationId }, async (tx) => {
      const authorize = async () => {
        const members = await tx
          .select({ id: member.id, userId: member.userId, role: member.role })
          .from(member)
          .where(
            and(
              eq(member.organizationId, organizationId),
              inArray(member.userId, [actorId, memberId])
            )
          )
        const actor = members.find((row) => row.userId === actorId)
        const target = members.find((row) => row.userId === memberId)
        if (!actor || (!leaving && !['owner', 'admin'].includes(actor.role)))
          return NextResponse.json(
            { error: 'Forbidden - Insufficient permissions' },
            { status: 403 }
          )
        if (!target) return NextResponse.json({ error: 'Member not found' }, { status: 404 })
        if (target.role === 'owner')
          return NextResponse.json(
            { error: remove ? 'Cannot remove organization owner' : 'Cannot change owner role' },
            { status: 400 }
          )
        if (!remove && actor.role !== 'owner' && (role === 'admin' || target.role === 'admin'))
          return NextResponse.json({ error: 'Only owners can change admin roles' }, { status: 403 })
        return target
      }
      const target = await authorize()
      if (target instanceof NextResponse) return target

      const mutate = async (workspaceIds: string[] = []) => {
        if (remove) {
          const [removed] = await tx
            .delete(member)
            .where(eq(member.id, target.id))
            .returning({ id: member.id })
          if (!removed) return NextResponse.json({ error: 'Member not found' }, { status: 404 })
          return NextResponse.json({
            success: true,
            message: leaving ? 'You have left the organization' : 'Member removed successfully',
            data: {
              removedMemberId: memberId,
              removedBy: actorId,
              removedAt: new Date().toISOString(),
              workspaceIds,
            },
          })
        }
        const [updated] = await tx
          .update(member)
          .set({ role })
          .where(eq(member.id, target.id))
          .returning({ id: member.id, userId: member.userId, role: member.role })
        if (!updated) return NextResponse.json({ error: 'Member not found' }, { status: 404 })
        return NextResponse.json({
          success: true,
          message: 'Member role updated successfully',
          data: { ...updated, updatedBy: actorId, workspaceIds },
        })
      }
      if (target.role !== 'admin' || role === 'admin') return mutate()

      // Keep sufficient grants stable until commit. Read-only grants must reopen in read mode.
      const retained = tx
        .select({ id: permissions.id })
        .from(permissions)
        .where(
          and(
            buildWorkspaceAccessScope(memberId, workspace.id).permissionJoin,
            inArray(permissions.permissionType, ['write', 'admin'])
          )
        )
        .for('share')
      const rows = await tx
        .select({ id: workspace.id, needsDrain: notExists(retained) })
        .from(workspace)
        .where(
          and(
            eq(workspace.billingOwnerType, 'organization'),
            eq(workspace.billingOwnerOrganizationId, organizationId)
          )
        )
      // A retained writer keeps the socket, but still loses team administration.
      const affected = rows.map((row) => row.id)
      const workspaceIds = rows.filter((row) => row.needsDrain).map((row) => row.id)
      if (!workspaceIds.length) return mutate(affected)
      return runYjsDrainFencedTransaction(
        { workspaceIds },
        async () => {
          const current = await authorize()
          if (current instanceof NextResponse) return current
          if (current.id !== target.id)
            return NextResponse.json({ error: 'Membership changed' }, { status: 409 })
          return mutate(affected)
        },
        tx
      )
    })
    if (response.ok)
      logger.info(remove ? 'Organization member removed' : 'Organization member role updated', {
        organizationId,
        memberId,
        actorId,
        role,
      })
    return response
  } catch (error) {
    const realtimeResponse = createSavedEntityErrorResponse(error)
    if (realtimeResponse) return realtimeResponse
    logger.error('Failed to change organization membership', { error })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
