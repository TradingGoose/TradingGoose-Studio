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

type PermissionWorkspace = Pick<
  WorkspaceRecord,
  'id' | 'ownerId' | 'billingOwnerType' | 'billingOwnerOrganizationId'
>

export async function getWorkspacePermission(
  ws: PermissionWorkspace,
  userId: string,
  connection: PermissionStore = db
): Promise<PermissionType | null> {
  return (await getWorkspacePermissionWithSource(ws, userId, connection)).permissionType
}

export async function getWorkspacePermissionWithSource(
  ws: PermissionWorkspace,
  userId: string,
  connection: PermissionStore = db
) {
  if (ws.billingOwnerType === 'organization') {
    const [membership] = await connection
      .select({ role: member.role })
      .from(member)
      .where(
        and(eq(member.organizationId, ws.billingOwnerOrganizationId!), eq(member.userId, userId))
      )
      .limit(1)
    if (membership?.role === 'owner' || membership?.role === 'admin')
      return { permissionType: 'admin', permissionSource: 'organization' } as const
  }
  return {
    permissionType: await getIndependentWorkspacePermission(ws, userId, connection),
    permissionSource: 'workspace',
  } as const
}

export async function getIndependentWorkspacePermission(
  ws: Pick<WorkspaceRecord, 'id' | 'ownerId' | 'billingOwnerType'>,
  userId: string,
  connection: PermissionStore = db
): Promise<PermissionType | null> {
  if (ws.billingOwnerType === 'user' && ws.ownerId === userId) return 'admin'
  return getExplicitPermission(userId, 'workspace', ws.id, connection)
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
    else ${permissions.permissionType} end`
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
  return getExplicitPermission(userId, entityType, entityId, connection)
}

async function getExplicitPermission(
  userId: string,
  entityType: string,
  entityId: string,
  connection: PermissionStore
) {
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
      explicitPermissionType: permissions.permissionType,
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
