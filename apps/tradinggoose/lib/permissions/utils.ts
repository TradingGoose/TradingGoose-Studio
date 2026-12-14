import { cache } from 'react'
import { db } from '@tradinggoose/db'
import { permissions, type permissionTypeEnum, user, workspace } from '@tradinggoose/db/schema'
import { and, eq, isNotNull, type SQLWrapper, sql } from 'drizzle-orm'

export type PermissionType = (typeof permissionTypeEnum.enumValues)[number]

export type WorkspaceRecord = typeof workspace.$inferSelect

export interface WorkspaceAccess {
  exists: boolean
  hasAccess: boolean
  canWrite: boolean
  workspace: WorkspaceRecord | null
}

const permissionOrder: Record<PermissionType, number> = { admin: 3, write: 2, read: 1 }

function resolveHighestPermission(
  rows: Array<{ permissionType: PermissionType }>
): PermissionType | null {
  if (rows.length === 0) return null

  return rows.reduce((highest, current) =>
    permissionOrder[current.permissionType] > permissionOrder[highest.permissionType]
      ? current
      : highest
  ).permissionType
}

export async function getWorkspaceById(
  workspaceId: string,
  connection: Pick<typeof db, 'select'> = db
): Promise<WorkspaceRecord | null> {
  const [row] = await connection
    .select()
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .limit(1)
  return row ?? null
}

export async function checkWorkspaceAccess(
  workspaceId: string,
  userId: string,
  connection: Pick<typeof db, 'select'> = db
): Promise<WorkspaceAccess> {
  const ws = await getWorkspaceById(workspaceId, connection)

  if (!ws) {
    return { exists: false, hasAccess: false, canWrite: false, workspace: null }
  }

  if (ws.ownerId === userId) {
    return { exists: true, hasAccess: true, canWrite: true, workspace: ws }
  }

  const permissionRows = await connection
    .select({ permissionType: permissions.permissionType })
    .from(permissions)
    .where(
      and(
        eq(permissions.userId, userId),
        eq(permissions.entityType, 'workspace'),
        eq(permissions.entityId, workspaceId)
      )
    )

  const permission = resolveHighestPermission(permissionRows)

  if (!permission) {
    return { exists: true, hasAccess: false, canWrite: false, workspace: ws }
  }

  const canWrite = permission === 'write' || permission === 'admin'

  return { exists: true, hasAccess: true, canWrite, workspace: ws }
}

export const getCachedWorkspaceAccess = cache(
  async (workspaceId: string, userId: string): Promise<WorkspaceAccess> =>
    checkWorkspaceAccess(workspaceId, userId)
)

export function buildWorkspaceAccessScope(userId: string, workspaceIdColumn: SQLWrapper) {
  const permissionType = sql<PermissionType | null>`case
    when ${workspace.ownerId} = ${userId} then 'admin'::permission_type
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
  }
}

export async function assertActiveWorkspaceAccess(
  workspaceId: string,
  userId: string
): Promise<WorkspaceAccess> {
  const access = await checkWorkspaceAccess(workspaceId, userId)
  if (!access.exists || !access.hasAccess) {
    throw new Error(`Active workspace access denied: ${workspaceId}`)
  }
  return access
}

/**
 * Get the highest permission level a user has for a specific entity
 *
 * @param userId - The ID of the user to check permissions for
 * @param entityType - The type of entity (e.g., 'workspace', 'workflow', etc.)
 * @param entityId - The ID of the specific entity
 * @returns Promise<PermissionType | null> - The highest permission the user has for the entity, or null if none
 */
export async function getUserEntityPermissions(
  userId: string,
  entityType: string,
  entityId: string,
  connection: Pick<typeof db, 'select'> = db
): Promise<PermissionType | null> {
  if (entityType === 'workspace') {
    const activeWorkspace = await getWorkspaceById(entityId, connection)
    if (!activeWorkspace) {
      return null
    }

    if (activeWorkspace.ownerId === userId) {
      return 'admin'
    }
  }

  const result = await connection
    .select({ permissionType: permissions.permissionType })
    .from(permissions)
    .where(
      and(
        eq(permissions.userId, userId),
        eq(permissions.entityType, entityType),
        eq(permissions.entityId, entityId)
      )
    )

  return resolveHighestPermission(result)
}

/**
 * Retrieves a list of users with their associated permissions for a given workspace.
 *
 * @param workspaceId - The ID of the workspace to retrieve user permissions for.
 * @returns A promise that resolves to an array of user objects, each containing user details and their permission type.
 */
export async function getUsersWithPermissions(workspaceId: string): Promise<
  Array<{
    userId: string
    email: string
    name: string
    permissionType: PermissionType
  }>
> {
  const [owner] = await db
    .select({
      userId: user.id,
      email: user.email,
      name: user.name,
    })
    .from(workspace)
    .innerJoin(user, eq(workspace.ownerId, user.id))
    .where(eq(workspace.id, workspaceId))
    .limit(1)

  const usersWithPermissions = await db
    .select({
      userId: user.id,
      email: user.email,
      name: user.name,
      permissionType: permissions.permissionType,
    })
    .from(permissions)
    .innerJoin(user, eq(permissions.userId, user.id))
    .innerJoin(workspace, eq(permissions.entityId, workspace.id))
    .where(and(eq(permissions.entityType, 'workspace'), eq(permissions.entityId, workspaceId)))
    .orderBy(user.email)

  const usersById = new Map<
    string,
    {
      userId: string
      email: string
      name: string
      permissionType: PermissionType
    }
  >()

  if (owner) {
    usersById.set(owner.userId, {
      ...owner,
      permissionType: 'admin',
    })
  }

  for (const row of usersWithPermissions) {
    if (!usersById.has(row.userId)) {
      usersById.set(row.userId, {
        userId: row.userId,
        email: row.email,
        name: row.name,
        permissionType: row.permissionType,
      })
    }
  }

  return [...usersById.values()].sort((a, b) => a.email.localeCompare(b.email))
}

/**
 * Check if a user has admin access to a specific workspace
 *
 * @param userId - The ID of the user to check
 * @param workspaceId - The ID of the workspace to check
 * @returns Promise<boolean> - True if the user has admin access to the workspace, false otherwise
 */
export async function hasWorkspaceAdminAccess(
  userId: string,
  workspaceId: string,
  connection: Pick<typeof db, 'select'> = db
): Promise<boolean> {
  return (await getUserEntityPermissions(userId, 'workspace', workspaceId, connection)) === 'admin'
}

/**
 * Get a list of workspaces that the user has access to
 *
 * @param userId - The ID of the user to check
 * @returns Promise<Array<{
 *   id: string
 *   name: string
 *   ownerId: string
 *   accessType: 'direct' | 'owner'
 * }>> - A list of workspaces that the user has access to
 */
export async function getManageableWorkspaces(userId: string): Promise<
  Array<{
    id: string
    name: string
    ownerId: string
    accessType: 'direct' | 'owner'
  }>
> {
  const ownedWorkspaces = await db
    .select({
      id: workspace.id,
      name: workspace.name,
      ownerId: workspace.ownerId,
    })
    .from(workspace)
    .where(eq(workspace.ownerId, userId))

  const adminWorkspaces = await db
    .select({
      id: workspace.id,
      name: workspace.name,
      ownerId: workspace.ownerId,
    })
    .from(workspace)
    .innerJoin(permissions, eq(permissions.entityId, workspace.id))
    .where(
      and(
        eq(permissions.userId, userId),
        eq(permissions.entityType, 'workspace'),
        eq(permissions.permissionType, 'admin')
      )
    )

  const ownedSet = new Set(ownedWorkspaces.map((w) => w.id))
  const combined = [
    ...ownedWorkspaces.map((ws) => ({ ...ws, accessType: 'owner' as const })),
    ...adminWorkspaces
      .filter((ws) => !ownedSet.has(ws.id))
      .map((ws) => ({ ...ws, accessType: 'direct' as const })),
  ]

  return combined
}
