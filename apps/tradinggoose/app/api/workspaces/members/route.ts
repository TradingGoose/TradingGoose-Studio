import { type permissionTypeEnum, user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import {
  getIndependentWorkspacePermission,
  getWorkspaceById,
  getWorkspacePermission,
} from '@/lib/permissions/utils'
import { grantWorkspaceAccessInTx } from '@/lib/workspaces/service'
import { withWorkspaceAccessMutation } from '../access-mutation'

type PermissionType = (typeof permissionTypeEnum.enumValues)[number]

// Add a member to a workspace
export async function POST(req: Request) {
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const { workspaceId, userEmail, permission = 'read' } = await req.json()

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
    if (!initial) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }
    return await withWorkspaceAccessMutation(initial, 'grant', async (tx, current) => {
      if ((await getWorkspacePermission(current, session.user.id, tx)) !== 'admin')
        return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
      const [targetUser] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, userEmail))
        .limit(1)
      if (!targetUser) return NextResponse.json({ error: 'User not found' }, { status: 404 })
      if (await getIndependentWorkspacePermission(current, targetUser.id, tx))
        return NextResponse.json(
          { error: 'User already has access to this workspace' },
          { status: 400 }
        )
      await grantWorkspaceAccessInTx(tx, {
        workspaceId,
        userId: targetUser.id,
        permissionType: permission,
      })
      return NextResponse.json({
        success: true,
        message: `User added to workspace with ${permission} permission`,
      })
    })
  } catch (error) {
    console.error('Error adding workspace member:', error)
    return NextResponse.json({ error: 'Failed to add workspace member' }, { status: 500 })
  }
}
