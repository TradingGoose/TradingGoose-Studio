import { permissions } from '@tradinggoose/db'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import {
  getIndependentWorkspacePermission,
  getWorkspaceById,
  getWorkspacePermission,
} from '@/lib/permissions/utils'
import { assertWorkspaceBillingOwnerCanBeRemoved } from '@/lib/workspaces/billing-owner'
import { createSavedEntityErrorResponse } from '@/app/api/saved-entity-error-response'
import { withWorkspaceAccessMutation } from '../../access-mutation'

const logger = createLogger('WorkspaceMemberAPI')

const deleteMemberSchema = z.object({
  workspaceId: z.string().trim().min(1, 'Workspace ID is required'),
})

// DELETE /api/workspaces/members/[id] - Remove a member from a workspace
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id: userId } = await params
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const bodyParse = deleteMemberSchema.safeParse(await req.json().catch(() => null))
    if (!bodyParse.success) {
      return NextResponse.json({ error: 'Workspace ID is required' }, { status: 400 })
    }
    const workspaceId = bodyParse.data.workspaceId

    const initial = await getWorkspaceById(workspaceId)
    if (!initial) {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    }

    const isSelf = userId === session.user.id
    if (!isSelf && (await getWorkspacePermission(initial, session.user.id)) !== 'admin') {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    if (initial.billingOwnerType === 'user' && initial.ownerId === userId) {
      return NextResponse.json({ error: 'Cannot remove the workspace owner' }, { status: 400 })
    }

    try {
      assertWorkspaceBillingOwnerCanBeRemoved({
        billingOwnerType: initial.billingOwnerType,
        billingOwnerUserId: initial.billingOwnerUserId,
        userId,
      })
    } catch (error) {
      if (error instanceof Error) {
        return NextResponse.json({ error: error.message }, { status: 400 })
      }
      throw error
    }

    const missingGrant = () =>
      NextResponse.json({ error: 'User not found in workspace' }, { status: 404 })
    if (!(await getIndependentWorkspacePermission(initial, userId))) return missingGrant()

    return await withWorkspaceAccessMutation(initial, 'drain', async (tx, current) => {
      if (!isSelf && (await getWorkspacePermission(current, session.user.id, tx)) !== 'admin')
        return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
      const [removed] = await tx
        .delete(permissions)
        .where(
          and(
            eq(permissions.userId, userId),
            eq(permissions.entityType, 'workspace'),
            eq(permissions.entityId, workspaceId)
          )
        )
        .returning({ id: permissions.id })
      return removed ? NextResponse.json({ success: true }) : missingGrant()
    })
  } catch (error) {
    const realtimeResponse = createSavedEntityErrorResponse(error)
    if (realtimeResponse) return realtimeResponse
    logger.error('Error removing workspace member:', error)
    return NextResponse.json({ error: 'Failed to remove workspace member' }, { status: 500 })
  }
}
