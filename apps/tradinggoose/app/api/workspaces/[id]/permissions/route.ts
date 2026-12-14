import { permissions, permissionTypeEnum, workspace } from '@tradinggoose/db'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import {
  assertActiveWorkspaceAccess,
  getUserEntityPermissions,
  getUsersWithPermissions,
  hasWorkspaceAdminAccess,
} from '@/lib/permissions/utils'
import { grantWorkspaceAccessInTx } from '@/lib/workspaces/service'
import { runYjsDrainFencedTransaction } from '@/lib/yjs/server/snapshot-bridge'
import { createSavedEntityErrorResponse } from '@/app/api/saved-entity-error-response'
import { assertWorkspaceBillingOwnerRetainsAdminAccess } from '../../../../../lib/workspaces/billing-owner'

const logger = createLogger('WorkspacesPermissionsAPI')

type PermissionType = (typeof permissionTypeEnum.enumValues)[number]
const permissionTypeValues = permissionTypeEnum.enumValues as [PermissionType, ...PermissionType[]]

const updatePermissionsSchema = z.object({
  updates: z
    .array(
      z.object({
        userId: z.string().min(1),
        permissions: z.enum(permissionTypeValues),
      })
    )
    .min(1)
    .refine((updates) => new Set(updates.map(({ userId }) => userId)).size === updates.length),
})

/**
 * GET /api/workspaces/[id]/permissions
 *
 * Retrieves all users who have permissions for the specified workspace.
 * Returns user details along with their specific permissions.
 *
 * @param workspaceId - The workspace ID from the URL parameters
 * @returns Array of users with their permissions for the workspace
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: workspaceId } = await params
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
    }

    try {
      await assertActiveWorkspaceAccess(workspaceId, session.user.id)
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Active workspace access denied:')) {
        return NextResponse.json({ error: 'Workspace not found or access denied' }, { status: 404 })
      }

      throw error
    }

    const result = await getUsersWithPermissions(workspaceId)
    const currentUserPermission = await getUserEntityPermissions(
      session.user.id,
      'workspace',
      workspaceId
    )

    if (!currentUserPermission) {
      return NextResponse.json({ error: 'Workspace permission state unavailable' }, { status: 403 })
    }

    return NextResponse.json({
      users: result,
      total: result.length,
      currentUserPermission,
    })
  } catch (error) {
    logger.error('Error fetching workspace permissions:', error)
    return NextResponse.json({ error: 'Failed to fetch workspace permissions' }, { status: 500 })
  }
}

/**
 * PATCH /api/workspaces/[id]/permissions
 *
 * Updates permissions for existing workspace members.
 * Only admin users can update permissions.
 *
 * @param workspaceId - The workspace ID from the URL parameters
 * @param updates - Array of permission updates for users
 * @returns Success message or error
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: workspaceId } = await params
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
    }

    const hasAdminAccess = await hasWorkspaceAdminAccess(session.user.id, workspaceId)

    if (!hasAdminAccess) {
      return NextResponse.json(
        { error: 'Admin access required to update permissions' },
        { status: 403 }
      )
    }

    const bodyParse = updatePermissionsSchema.safeParse(await request.json().catch(() => null))
    if (!bodyParse.success) {
      return NextResponse.json({ error: 'Invalid permissions update payload' }, { status: 400 })
    }

    const body = bodyParse.data

    const selfUpdate = body.updates.find((update) => update.userId === session.user.id)
    const fencedResponse = await runYjsDrainFencedTransaction(
      { workspaceIds: [workspaceId] },
      async (tx) => {
        const [workspaceRow] = await tx
          .select({
            ownerId: workspace.ownerId,
            billingOwnerType: workspace.billingOwnerType,
            billingOwnerUserId: workspace.billingOwnerUserId,
          })
          .from(workspace)
          .where(eq(workspace.id, workspaceId))
          .limit(1)

        if (!workspaceRow) {
          return NextResponse.json(
            { error: 'Workspace not found or access denied' },
            { status: 404 }
          )
        }

        const members = new Map(
          (await getUsersWithPermissions(workspaceId, tx)).map((row) => [row.userId, row])
        )
        const actor = members.get(session.user.id)
        if (actor?.permissionType !== 'admin') {
          return NextResponse.json(
            { error: 'Admin access required to update permissions' },
            { status: 403 }
          )
        }
        if (
          selfUpdate &&
          selfUpdate.permissions !== 'admin' &&
          actor.permissionSource !== 'organization'
        ) {
          return NextResponse.json(
            { error: 'Cannot remove your own admin permissions' },
            { status: 400 }
          )
        }

        if (
          workspaceRow.billingOwnerType === 'user' &&
          body.updates.some((update) => update.userId === workspaceRow.ownerId)
        ) {
          return NextResponse.json(
            { error: 'Workspace owner permissions are managed by workspace ownership' },
            { status: 400 }
          )
        }

        try {
          assertWorkspaceBillingOwnerRetainsAdminAccess({
            billingOwnerType: workspaceRow.billingOwnerType,
            billingOwnerUserId: workspaceRow.billingOwnerUserId,
            updates: body.updates,
          })
        } catch (error) {
          if (error instanceof Error) {
            return NextResponse.json({ error: error.message }, { status: 400 })
          }
          throw error
        }

        const missingMember = body.updates.find((update) => !members.has(update.userId))
        if (missingMember) {
          return NextResponse.json({ error: 'Workspace member not found' }, { status: 400 })
        }

        for (const update of body.updates) {
          if (members.get(update.userId)?.explicitPermissionType === null) {
            await grantWorkspaceAccessInTx(tx, {
              workspaceId,
              userId: update.userId,
              permissionType: update.permissions,
            })
            continue
          }
          await tx
            .update(permissions)
            .set({ permissionType: update.permissions, updatedAt: new Date() })
            .where(
              and(
                eq(permissions.userId, update.userId),
                eq(permissions.entityType, 'workspace'),
                eq(permissions.entityId, workspaceId)
              )
            )
        }
        return null
      }
    )
    if (fencedResponse) return fencedResponse

    const updatedUsers = await getUsersWithPermissions(workspaceId)
    const currentUserPermission = await getUserEntityPermissions(
      session.user.id,
      'workspace',
      workspaceId
    )

    if (!currentUserPermission) {
      return NextResponse.json({ error: 'Workspace permission state unavailable' }, { status: 403 })
    }

    return NextResponse.json({
      message: 'Permissions updated successfully',
      users: updatedUsers,
      total: updatedUsers.length,
      currentUserPermission,
    })
  } catch (error) {
    const realtimeResponse = createSavedEntityErrorResponse(error)
    if (realtimeResponse) return realtimeResponse
    logger.error('Error updating workspace permissions:', error)
    return NextResponse.json({ error: 'Failed to update workspace permissions' }, { status: 500 })
  }
}
