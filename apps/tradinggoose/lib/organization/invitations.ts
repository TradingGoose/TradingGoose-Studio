import { db } from '@tradinggoose/db'
import { invitation, member, workspaceInvitation } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { validateSeatAvailability } from '@/lib/billing/validation/seat-management'
import { withOrganizationAdmission } from './admission'

export class OrganizationInvitationError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message)
  }
}

export async function manageOrganizationInvitation(input: {
  invitationId: string
  organizationId?: string
  userId: string
  action: 'cancel' | 'resend'
}) {
  const [initial] = await db
    .select({ organizationId: invitation.organizationId })
    .from(invitation)
    .where(
      and(
        eq(invitation.id, input.invitationId),
        input.organizationId ? eq(invitation.organizationId, input.organizationId) : undefined
      )
    )
    .limit(1)
  if (!initial) throw new OrganizationInvitationError('Invitation not found', 404)
  return withOrganizationAdmission({ organizationId: initial.organizationId }, async (tx) => {
    const [parent] = await tx
      .select()
      .from(invitation)
      .where(
        and(
          eq(invitation.id, input.invitationId),
          eq(invitation.organizationId, initial.organizationId)
        )
      )
      .for('update')
    if (!parent) throw new OrganizationInvitationError('Invitation not found', 404)
    const [actor] = await tx
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.organizationId, parent.organizationId), eq(member.userId, input.userId)))
      .limit(1)
    if (!actor || !['owner', 'admin'].includes(actor.role))
      throw new OrganizationInvitationError('Organization owner or admin access required', 403)
    if (parent.status !== 'pending' && !(input.action === 'cancel' && parent.status === 'rejected'))
      throw new OrganizationInvitationError('Invitation already processed', 400)

    if (input.action === 'cancel') {
      await tx.update(invitation).set({ status: 'cancelled' }).where(eq(invitation.id, parent.id))
      await tx
        .update(workspaceInvitation)
        .set({ status: 'cancelled', updatedAt: new Date() })
        .where(eq(workspaceInvitation.orgInvitationId, parent.id))
      return { ...parent, status: 'cancelled' }
    }

    if (parent.role === 'owner' && actor.role !== 'owner')
      throw new OrganizationInvitationError('Only owners can resend owner invitations', 403)
    if (await isBillingEnabledForRuntime()) {
      const seats = await validateSeatAvailability(parent.organizationId, 0, tx)
      if (!seats.canInvite || seats.currentSeats > seats.maxSeats)
        throw new OrganizationInvitationError(seats.reason || 'No available seats', 400)
    }
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    await tx.update(invitation).set({ expiresAt }).where(eq(invitation.id, parent.id))
    await tx
      .update(workspaceInvitation)
      .set({ expiresAt, updatedAt: new Date() })
      .where(
        and(
          eq(workspaceInvitation.orgInvitationId, parent.id),
          eq(workspaceInvitation.status, 'pending')
        )
      )
    return { ...parent, expiresAt }
  })
}
