import { member, permissions, workspace } from '@tradinggoose/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import {
  drainRevokedExecutions,
  revokeWorkspaceExecutions,
} from '@/lib/workspaces/access-revocation'
import { runYjsDrainFencedTransaction } from '@/lib/yjs/server/snapshot-bridge'

export class MembershipError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message)
  }
}

export async function changeOrganizationMember(input: {
  organizationId: string
  actorUserId: string
  userId: string
  role: 'owner' | 'admin' | 'member' | null
}) {
  const { organizationId, actorUserId, userId, role } = input
  const result = await withOrganizationAdmission({ organizationId }, async (tx) => {
    const members = await tx.select().from(member).where(eq(member.organizationId, organizationId))
    const actor = members.find((row) => row.userId === actorUserId)
    const target = members.find((row) => row.userId === userId)
    if (!actor) throw new MembershipError('Not a team member', 403)
    if (!target) throw new MembershipError('Member not found', 404)
    const selfLeave = actorUserId === userId && role === null
    if (!selfLeave && !['owner', 'admin'].includes(actor.role))
      throw new MembershipError('Team admin access required', 403)
    if ((target.role === 'owner' || role === 'owner') && actor.role !== 'owner')
      throw new MembershipError('Only owners can manage owners', 403)
    if (
      target.role === 'owner' &&
      role !== 'owner' &&
      members.filter((row) => row.role === 'owner').length === 1
    )
      throw new MembershipError('Team must retain an owner', 409)
    const workspaces = await tx
      .select({ id: workspace.id })
      .from(workspace)
      .where(
        and(
          eq(workspace.billingOwnerType, 'organization'),
          eq(workspace.billingOwnerOrganizationId, organizationId)
        )
      )
    const ids = workspaces.map((row) => row.id).sort()
    const mutate = async () => {
      if (ids.length)
        await tx
          .select({ id: workspace.id })
          .from(workspace)
          .where(inArray(workspace.id, ids))
          .orderBy(workspace.id)
          .for('update')
      if (role === null) {
        await tx.delete(member).where(eq(member.id, target.id))
        if (ids.length)
          await tx
            .delete(permissions)
            .where(
              and(
                eq(permissions.userId, userId),
                eq(permissions.entityType, 'workspace'),
                inArray(permissions.entityId, ids)
              )
            )
      } else {
        await tx.update(member).set({ role }).where(eq(member.id, target.id))
      }
      return {
        member: { ...target, role },
        revoked: await revokeWorkspaceExecutions(tx, ids, [userId]),
      }
    }
    return ids.length ? runYjsDrainFencedTransaction({ workspaceIds: ids }, mutate, tx) : mutate()
  })
  await drainRevokedExecutions(result.revoked)
  return result.member
}
