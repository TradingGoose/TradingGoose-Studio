import { db } from '@tradinggoose/db'
import { permissions, workspace } from '@tradinggoose/db/schema'
import { and, desc, eq, sql } from 'drizzle-orm'
import { provisionDashboardLayoutForWorkspaceUserInTx } from '@/lib/dashboard-layouts/operations'
import { buildWorkspaceAccessScope, type PermissionType } from '@/lib/permissions/utils'
import { toWorkspaceApiRecord } from '@/lib/workspaces/billing-owner'

type WorkspaceRecord = typeof workspace.$inferSelect
const DEFAULT_WORKSPACE_BOOTSTRAP_LOCK_NAMESPACE = 1_904_202_615

export async function getUserWorkspaces({ userId }: { userId: string }) {
  const workspaceAccess = buildWorkspaceAccessScope(userId, workspace.id)
  const userWorkspaces = await db
    .select({
      workspace: workspace,
      permissionType: workspaceAccess.permissionType,
    })
    .from(workspace)
    .leftJoin(permissions, workspaceAccess.permissionJoin)
    .where(workspaceAccess.accessFilter)
    .orderBy(desc(workspace.createdAt))

  return userWorkspaces.map(({ workspace: workspaceDetails, permissionType }) => {
    if (!permissionType) {
      throw new Error(`Expected workspace permission for ${workspaceDetails.id}`)
    }

    return {
      ...toWorkspaceApiRecord(workspaceDetails),
      role: permissionType === 'admin' ? 'owner' : 'member',
      permissions: permissionType,
    }
  })
}

export async function createDefaultWorkspaceForUser(userId: string, userName?: string | null) {
  const firstName = userName?.split(' ')[0] || null
  const name = firstName ? `${firstName}'s Workspace` : 'My Workspace'

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${DEFAULT_WORKSPACE_BOOTSTRAP_LOCK_NAMESPACE}, hashtext(${userId}))`
    )

    const [existingWorkspace] = await tx
      .select()
      .from(workspace)
      .where(and(eq(workspace.ownerId, userId), eq(workspace.billingOwnerType, 'user')))
      .orderBy(desc(workspace.createdAt))
      .limit(1)

    if (existingWorkspace) {
      return toOwnedWorkspaceApiRecord(existingWorkspace)
    }

    const workspaceDetails = buildWorkspaceRecord(userId, name)
    await tx.insert(workspace).values(workspaceDetails)
    await provisionDashboardLayoutForWorkspaceUserInTx(tx, {
      workspaceId: workspaceDetails.id,
      ownerUserId: userId,
    })
    return toOwnedWorkspaceApiRecord(workspaceDetails)
  })
}

function buildWorkspaceRecord(userId: string, name: string): WorkspaceRecord {
  const workspaceId = crypto.randomUUID()
  const now = new Date()
  return {
    id: workspaceId,
    name,
    ownerId: userId,
    billingOwnerType: 'user',
    billingOwnerUserId: userId,
    billingOwnerOrganizationId: null,
    allowPersonalApiKeys: true,
    createdAt: now,
    updatedAt: now,
  } satisfies WorkspaceRecord
}

function toOwnedWorkspaceApiRecord(workspaceDetails: WorkspaceRecord) {
  return {
    ...toWorkspaceApiRecord(workspaceDetails),
    role: 'owner',
    permissions: 'admin',
  }
}

export async function createWorkspace(userId: string, name: string) {
  const workspaceDetails = buildWorkspaceRecord(userId, name)
  await db.transaction(async (tx) => {
    await tx.insert(workspace).values(workspaceDetails)
    await provisionDashboardLayoutForWorkspaceUserInTx(tx, {
      workspaceId: workspaceDetails.id,
      ownerUserId: userId,
    })
  })
  return toOwnedWorkspaceApiRecord(workspaceDetails)
}

export async function grantWorkspaceAccessInTx(
  tx: Pick<typeof db, 'delete' | 'execute' | 'insert' | 'select' | 'update'>,
  input: { workspaceId: string; userId: string; permissionType: PermissionType },
  onConflict: 'merge' | 'replace' = 'merge'
) {
  const now = new Date()
  await tx
    .insert(permissions)
    .values({
      id: crypto.randomUUID(),
      userId: input.userId,
      entityType: 'workspace' as const,
      entityId: input.workspaceId,
      permissionType: input.permissionType,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [permissions.userId, permissions.entityType, permissions.entityId],
      set: {
        permissionType:
          onConflict === 'replace'
            ? sql`excluded.permission_type`
            : sql<PermissionType>`case
          when ${permissions.permissionType} = 'admin' or excluded.permission_type = 'admin'
            then 'admin'::permission_type
          when ${permissions.permissionType} = 'write' or excluded.permission_type = 'write'
            then 'write'::permission_type
          else 'read'::permission_type
        end`,
        updatedAt: now,
      },
    })

  await provisionDashboardLayoutForWorkspaceUserInTx(tx, {
    workspaceId: input.workspaceId,
    ownerUserId: input.userId,
  })
}
