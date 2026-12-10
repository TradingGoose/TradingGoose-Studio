import { db, member, permissions, workspace } from '@tradinggoose/db'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { buildWorkspaceAccessScope, getWorkspaceById } from '@/lib/permissions/utils'
import { toWorkspaceApiRecord, updateWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'

const workspaceInput = z.object({ workspaceId: z.string().trim().min(1, 'Workspace is required') })
async function membership(userId: string, organizationId: string) {
  const [row] = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)))
    .limit(1)
  return row
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const { id: organizationId } = await params
  const current = await membership(session.user.id, organizationId)
  if (!current) return NextResponse.json({ error: 'Not a team member' }, { status: 403 })
  const hasAdminAccess = ['owner', 'admin'].includes(current.role)
  const query = new URL(request.url).searchParams
  const available = query.get('available') === 'true'
  const memberId = query.get('member')
  if (available && !hasAdminAccess)
    return NextResponse.json({ error: 'Team admin access required' }, { status: 403 })
  const targetUser = hasAdminAccess && memberId ? memberId : session.user.id
  const scope = buildWorkspaceAccessScope(targetUser, workspace.id)
  const rows = await db
    .select({ workspace, permission: scope.permissionType })
    .from(workspace)
    .leftJoin(permissions, scope.permissionJoin)
    .where(
      available
        ? and(eq(workspace.ownerId, session.user.id), eq(workspace.billingOwnerType, 'user'))
        : and(
            eq(workspace.billingOwnerType, 'organization'),
            eq(workspace.billingOwnerOrganizationId, organizationId),
            scope.accessFilter
          )
    )
  const workspaces = rows.map(({ workspace: row, permission }) => ({
    ...toWorkspaceApiRecord(row),
    isOwner: available,
    canInvite: permission === 'admin',
    permission,
    joinedAt: row.createdAt,
  }))
  return NextResponse.json({
    success: true,
    organizationId,
    data: {
      organizationId,
      workspaces,
      totalCount: workspaces.length,
      filter: available ? 'available' : memberId ? 'member' : 'all',
      memberId,
    },
    userRole: current.role,
    hasAdminAccess,
  })
}

async function mutate(request: NextRequest, organizationId: string, release: boolean) {
  const session = await getSession()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const current = await membership(session.user.id, organizationId)
  if (!current || !['owner', 'admin'].includes(current.role))
    return NextResponse.json({ error: 'Team owner or admin access required' }, { status: 403 })
  try {
    const { workspaceId } = workspaceInput.parse(
      release
        ? { workspaceId: new URL(request.url).searchParams.get('workspaceId') }
        : await request.json()
    )
    const row = await getWorkspaceById(workspaceId)
    if (!row) return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    const updated = await updateWorkspaceBillingOwner({
      actingUserId: session.user.id,
      workspaceId,
      sourceOrganizationId: release ? organizationId : undefined,
      billingOwner: release
        ? { type: 'user', userId: row.ownerId }
        : { type: 'organization', organizationId },
    })
    return NextResponse.json({ success: true, workspace: toWorkspaceApiRecord(updated) })
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Workspace transfer failed' },
      { status: 400 }
    )
  }
}
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return mutate(request, (await params).id, false)
}
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  return mutate(request, (await params).id, true)
}
