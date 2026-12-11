import { db } from '@tradinggoose/db'
import { member, type permissionTypeEnum, user, workspace } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { validateSeatAvailability } from '@/lib/billing/validation/seat-management'
import {
  type OrganizationTransaction,
  withOrganizationAdmission,
} from '@/lib/organization/admission'
import {
  checkWorkspaceAccess,
  getWorkspaceById,
  hasWorkspaceAdminAccess,
} from '@/lib/permissions/utils'
import { grantWorkspaceAccessInTx } from '@/lib/workspaces/service'

type PermissionType = (typeof permissionTypeEnum.enumValues)[number]

// Add a member to a workspace
export async function POST(req: Request) {
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const { workspaceId, userEmail, permission = 'read', organizationId } = await req.json()

    if (!workspaceId || !userEmail) {
      return NextResponse.json(
        { error: 'Workspace ID and user email are required' },
        { status: 400 }
      )
    }

    // Validate permission type
    const validPermissions: PermissionType[] = ['admin', 'write', 'read']
    if (!validPermissions.includes(permission)) {
      return NextResponse.json(
        { error: `Invalid permission: must be one of ${validPermissions.join(', ')}` },
        { status: 400 }
      )
    }

    const initial = await getWorkspaceById(workspaceId)
    if (!initial) return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    const teamId =
      initial.billingOwnerType === 'organization' ? initial.billingOwnerOrganizationId : null

    const grant = async (tx: OrganizationTransaction) => {
      const [current] = await tx
        .select()
        .from(workspace)
        .where(eq(workspace.id, workspaceId))
        .for('update')
      if (!current) return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
      if (
        current.billingOwnerType !== initial.billingOwnerType ||
        current.billingOwnerOrganizationId !== initial.billingOwnerOrganizationId ||
        current.ownerId !== initial.ownerId ||
        (organizationId && organizationId !== teamId)
      ) {
        return NextResponse.json({ error: 'Workspace ownership changed' }, { status: 409 })
      }
      if (!(await hasWorkspaceAdminAccess(session.user.id, workspaceId, tx))) {
        return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
      }

      const [targetUser] = await tx
        .select()
        .from(user)
        .where(eq(user.email, userEmail.trim().toLowerCase()))
        .limit(1)
      if (teamId) {
        const [membership] = targetUser
          ? await tx
              .select({ id: member.id })
              .from(member)
              .where(and(eq(member.organizationId, teamId), eq(member.userId, targetUser.id)))
              .limit(1)
          : []
        if (!membership) {
          return NextResponse.json(
            { error: 'Team invitation required', code: 'TEAM_INVITATION_REQUIRED' },
            { status: 409 }
          )
        }
        const seats = await validateSeatAvailability(teamId, 0, tx)
        if (!seats.canInvite) {
          return NextResponse.json({ error: seats.reason }, { status: 400 })
        }
      }
      if (!targetUser) return NextResponse.json({ error: 'User not found' }, { status: 404 })
      if ((await checkWorkspaceAccess(workspaceId, targetUser.id, tx)).hasAccess) {
        return NextResponse.json(
          { error: 'User already has access to this workspace' },
          { status: 400 }
        )
      }

      await grantWorkspaceAccessInTx(tx, {
        workspaceId,
        userId: targetUser.id,
        permissionType: permission,
      })
      return NextResponse.json({
        success: true,
        message: `User added to workspace with ${permission} permission`,
      })
    }
    return teamId
      ? await withOrganizationAdmission({ organizationId: teamId }, grant)
      : await db.transaction(grant)
  } catch (error) {
    console.error('Error adding workspace member:', error)
    return NextResponse.json({ error: 'Failed to add workspace member' }, { status: 500 })
  }
}
