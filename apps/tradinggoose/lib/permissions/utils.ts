import { cache } from 'react'
import { db } from '@tradinggoose/db'
import {
  member,
  permissions,
  type permissionTypeEnum,
  user,
  workspace,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, isNotNull, type SQLWrapper, sql } from 'drizzle-orm'

export type PermissionType = (typeof permissionTypeEnum.enumValues)[number]
export type WorkspacePermissionSource = 'organization' | 'workspace'
export type WorkspaceRecord = typeof workspace.$inferSelect
type PermissionStore = Pick<typeof db, 'select'>

export interface WorkspaceAccess {
  exists: boolean
  hasAccess: boolean
  canWrite: boolean
  workspace: WorkspaceRecord | null
}

const permissionOrder: Record<PermissionType, number> = { admin: 3, write: 2, read: 1 }

function resolveHighestPermission(rows: Array<{ permissionType: PermissionType }>) {
  return rows.reduce<PermissionType | null>(
    (highest, row) =>
      !highest || permissionOrder[row.permissionType] > permissionOrder[highest]
        ? row.permissionType
        : highest,
    null
  )
}

export async function getWorkspaceById(workspaceId: string, connection: PermissionStore = db) {
  const [row] = await connection
    .select()
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .limit(1)
  return row ?? null
}

export async function getWorkspacePermission(
  ws: Pick<WorkspaceRecord, 'id' | 'ownerId' | 'billingOwnerType' | 'billingOwnerOrganizationId'>,
  userId: string,
  connection: PermissionStore = db
): Promise<PermissionType | null> {
  if (ws.billingOwnerType === 'user' && ws.ownerId === userId) return 'admin'
  if (ws.billingOwnerType === 'organization') {
    const [membership] = await connection
      .select({ role: member.role })
      .from(member)
      .where(
        and(eq(member.organizationId, ws.billingOwnerOrganizationId!), eq(member.userId, userId))
      )
      .limit(1)
    if (!membership) return null
    if (membership.role === 'owner' || membership.role === 'admin') return 'admin'
  }
  return resolveHighestPermission(
    await connection
      .select({ permissionType: permissions.permissionType })
      .from(permissions)
      .where(
        and(
          eq(permissions.userId, userId),
          eq(permissions.entityType, 'workspace'),
          eq(permissions.entityId, ws.id)
        )
      )
  )
}

export async function checkWorkspaceAccess(
  workspaceId: string,
  userId: string,
  connection: PermissionStore = db
): Promise<WorkspaceAccess> {
  const ws = await getWorkspaceById(workspaceId, connection)
  const permission = ws ? await getWorkspacePermission(ws, userId, connection) : null
  return {
    exists: !!ws,
    hasAccess: !!permission,
    canWrite: permission === 'write' || permission === 'admin',
    workspace: ws,
  }
}

export const getCachedWorkspaceAccess = cache((workspaceId: string, userId: string) =>
  checkWorkspaceAccess(workspaceId, userId)
)

export function buildWorkspaceAccessScope(
  userId: string | SQLWrapper,
  workspaceIdColumn: SQLWrapper
) {
  const organizationRole = sql<
    string | null
  >`(select ${member.role} from ${member} where ${member.organizationId} = ${workspace.billingOwnerOrganizationId} and ${member.userId} = ${userId} limit 1)`
  const permissionType = sql<PermissionType | null>`case
    when ${workspace.billingOwnerType} = 'user' and ${workspace.ownerId} = ${userId} then 'admin'::permission_type
    when ${workspace.billingOwnerType} = 'organization' and ${organizationRole} in ('owner', 'admin') then 'admin'::permission_type
    when ${workspace.billingOwnerType} = 'user' or ${organizationRole} is not null then ${permissions.permissionType}
    else null end`
  return {
    workspaceJoin: eq(workspace.id, workspaceIdColumn),
    permissionJoin: and(
      eq(permissions.userId, userId),
      eq(permissions.entityType, 'workspace'),
      eq(permissions.entityId, workspaceIdColumn)
    ),
    accessFilter: isNotNull(permissionType),
    permissionType,
    organizationRole,
  }
}

export async function assertActiveWorkspaceAccess(
  workspaceId: string,
  userId: string
): Promise<WorkspaceAccess> {
  const access = await checkWorkspaceAccess(workspaceId, userId)
  if (!access.hasAccess) throw new Error(`Active workspace access denied: ${workspaceId}`)
  return access
}

export async function getUserEntityPermissions(
  userId: string,
  entityType: string,
  entityId: string,
  connection: PermissionStore = db
): Promise<PermissionType | null> {
  if (entityType === 'workspace') {
    const ws = await getWorkspaceById(entityId, connection)
    return ws ? getWorkspacePermission(ws, userId, connection) : null
  }
  return resolveHighestPermission(
    await connection
      .select({ permissionType: permissions.permissionType })
      .from(permissions)
      .where(
        and(
          eq(permissions.userId, userId),
          eq(permissions.entityType, entityType),
          eq(permissions.entityId, entityId)
        )
      )
  )
}

export async function getUsersWithPermissions(
  workspaceId: string,
  connection: PermissionStore = db
) {
  const scope = buildWorkspaceAccessScope(user.id, workspace.id)
  const candidates = connection
    .select({ userId: workspace.ownerId })
    .from(workspace)
    .where(and(eq(workspace.id, workspaceId), eq(workspace.billingOwnerType, 'user')))
    .union(
      connection
        .select({ userId: permissions.userId })
        .from(permissions)
        .where(and(eq(permissions.entityType, 'workspace'), eq(permissions.entityId, workspaceId)))
    )
    .union(
      connection
        .select({ userId: member.userId })
        .from(member)
        .innerJoin(workspace, eq(workspace.billingOwnerOrganizationId, member.organizationId))
        .where(
          and(
            eq(workspace.id, workspaceId),
            eq(workspace.billingOwnerType, 'organization'),
            inArray(member.role, ['owner', 'admin'])
          )
        )
    )
    .as('workspace_member_candidates')
  const rows = await connection
    .select({
      userId: user.id,
      email: user.email,
      name: user.name,
      permissionType: scope.permissionType,
      permissionSource: sql<WorkspacePermissionSource>`case when ${workspace.billingOwnerType} = 'organization' and ${scope.organizationRole} in ('owner', 'admin') then 'organization' else 'workspace' end`,
    })
    .from(candidates)
    .innerJoin(user, eq(user.id, candidates.userId))
    .innerJoin(workspace, eq(workspace.id, workspaceId))
    .leftJoin(permissions, scope.permissionJoin)
    .where(and(eq(workspace.id, workspaceId), scope.accessFilter))
    .orderBy(user.email)
  return rows.filter(
    (row): row is typeof row & { permissionType: PermissionType } => row.permissionType !== null
  )
}

export async function hasWorkspaceAdminAccess(
  userId: string,
  workspaceId: string,
  connection: PermissionStore = db
): Promise<boolean> {
  return (await getUserEntityPermissions(userId, 'workspace', workspaceId, connection)) === 'admin'
}

export async function getManageableWorkspaces(
  userId: string
): Promise<Array<{ id: string; name: string; ownerId: string; accessType: 'direct' | 'owner' }>> {
  const scope = buildWorkspaceAccessScope(userId, workspace.id)
  const rows = await db
    .select({
      id: workspace.id,
      name: workspace.name,
      ownerId: workspace.ownerId,
      billingOwnerType: workspace.billingOwnerType,
    })
    .from(workspace)
    .leftJoin(permissions, scope.permissionJoin)
    .where(eq(scope.permissionType, 'admin'))
  return rows.map(({ billingOwnerType, ...row }) => ({
    ...row,
    accessType: billingOwnerType === 'user' && row.ownerId === userId ? 'owner' : 'direct',
  }))
}
