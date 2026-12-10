import { randomUUID } from 'crypto'
import { db } from '@tradinggoose/db'
import {
  invitation,
  member,
  organization,
  organizationMemberBillingLedger,
  user,
  type WorkspaceInvitationStatus,
  workspace,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { validateSeatAvailability } from '@/lib/billing/validation/seat-management'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import {
  manageOrganizationInvitation,
  OrganizationInvitationError,
} from '@/lib/organization/invitations'
import { grantWorkspaceAccessInTx } from '@/lib/workspaces/service'

const logger = createLogger('OrganizationInvitation')

// Get invitation details
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; invitationId: string }> }
) {
  const { id: organizationId, invitationId } = await params
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const orgInvitation = await db
      .select()
      .from(invitation)
      .where(and(eq(invitation.id, invitationId), eq(invitation.organizationId, organizationId)))
      .then((rows) => rows[0])

    if (!orgInvitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
    }

    const org = await db
      .select()
      .from(organization)
      .where(eq(organization.id, organizationId))
      .then((rows) => rows[0])

    if (!org) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 })
    }

    return NextResponse.json({
      invitation: orgInvitation,
      organization: org,
    })
  } catch (error) {
    logger.error('Error fetching organization invitation:', error)
    return NextResponse.json({ error: 'Failed to fetch invitation' }, { status: 500 })
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; invitationId: string }> }
) {
  const { id: organizationId, invitationId } = await params

  logger.info(
    '[PUT /api/organizations/[id]/invitations/[invitationId]] Invitation acceptance request',
    {
      organizationId,
      invitationId,
      path: req.url,
    }
  )

  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const { status } = await req.json()

    if (!status || !['accepted', 'rejected', 'cancelled'].includes(status)) {
      return NextResponse.json(
        { error: 'Invalid status. Must be "accepted", "rejected", or "cancelled"' },
        { status: 400 }
      )
    }

    if (status === 'cancelled') {
      const cancelled = await manageOrganizationInvitation({
        invitationId,
        organizationId,
        userId: session.user.id,
        action: 'cancel',
      })
      return NextResponse.json({
        success: true,
        message: 'Invitation cancelled successfully',
        invitation: cancelled,
      })
    }

    const result = await withOrganizationAdmission(
      { organizationId, userId: status === 'accepted' ? session.user.id : undefined },
      async (tx) => {
        const orgInvitation = await tx
          .select()
          .from(invitation)
          .where(
            and(eq(invitation.id, invitationId), eq(invitation.organizationId, organizationId))
          )
          .for('update')
          .then((rows) => rows[0])

        if (!orgInvitation) {
          return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
        }

        if (
          orgInvitation.status !== 'pending' ||
          (status === 'accepted' && orgInvitation.expiresAt <= new Date())
        ) {
          return NextResponse.json({ error: 'Invitation already processed' }, { status: 400 })
        }

        if (status === 'accepted' || status === 'rejected') {
          const userData = await tx
            .select()
            .from(user)
            .where(eq(user.id, session.user.id))
            .then((rows) => rows[0])

          if (!userData || userData.email.toLowerCase() !== orgInvitation.email.toLowerCase()) {
            return NextResponse.json(
              {
                error:
                  'Email mismatch. You can only accept invitations sent to your email address.',
              },
              { status: 403 }
            )
          }
        }

        // Membership in other teams does not affect this invitation.
        if (status === 'accepted') {
          // Check for membership in this organization.
          const existingOrgMemberships = await tx
            .select({ organizationId: member.organizationId })
            .from(member)
            .where(
              and(eq(member.userId, session.user.id), eq(member.organizationId, organizationId))
            )

          if (existingOrgMemberships.length > 0)
            return NextResponse.json(
              { error: 'You are already a member of this organization' },
              { status: 400 }
            )
        }

        if (status === 'accepted' && (await isBillingEnabledForRuntime())) {
          // The pending invitation already reserves this seat.
          const seats = await validateSeatAvailability(organizationId, 0, tx)
          if (!seats.canInvite || seats.currentSeats > seats.maxSeats)
            return NextResponse.json(
              { error: seats.reason || 'No available seats' },
              { status: 400 }
            )
        }

        const linkedWorkspaceInvitations = await tx
          .select()
          .from(workspaceInvitation)
          .where(
            and(
              eq(workspaceInvitation.orgInvitationId, invitationId),
              eq(workspaceInvitation.status, 'pending' as WorkspaceInvitationStatus)
            )
          )

        if (status === 'accepted') {
          for (const linked of [...linkedWorkspaceInvitations].sort((a, b) =>
            a.workspaceId.localeCompare(b.workspaceId)
          )) {
            const [targetWorkspace] = await tx
              .select()
              .from(workspace)
              .where(eq(workspace.id, linked.workspaceId))
              .for('update')
            if (
              !targetWorkspace ||
              targetWorkspace.billingOwnerType !== 'organization' ||
              targetWorkspace.billingOwnerOrganizationId !== organizationId
            )
              return NextResponse.json(
                { error: 'Workspace does not belong to this team' },
                { status: 409 }
              )
          }
        }

        await tx.update(invitation).set({ status }).where(eq(invitation.id, invitationId))

        if (status === 'accepted') {
          await tx.insert(member).values({
            id: randomUUID(),
            userId: session.user.id,
            organizationId,
            role: orgInvitation.role,
            createdAt: new Date(),
          })

          await tx
            .insert(organizationMemberBillingLedger)
            .values({
              organizationId,
              userId: session.user.id,
            })
            .onConflictDoNothing()

          for (const wsInvitation of linkedWorkspaceInvitations) {
            await tx
              .update(workspaceInvitation)
              .set({
                status: 'accepted' as WorkspaceInvitationStatus,
                updatedAt: new Date(),
              })
              .where(eq(workspaceInvitation.id, wsInvitation.id))

            await grantWorkspaceAccessInTx(tx, {
              workspaceId: wsInvitation.workspaceId,
              userId: session.user.id,
              permissionType: wsInvitation.permissions || 'read',
            })
          }
        }
        return orgInvitation
      }
    )
    if (result instanceof Response) return result
    const orgInvitation = result
    logger.info(`Organization invitation ${status}`, {
      organizationId,
      invitationId,
      userId: session.user.id,
      email: orgInvitation.email,
    })

    return NextResponse.json({
      success: true,
      message: `Invitation ${status} successfully`,
      invitation: { ...orgInvitation, status },
    })
  } catch (error) {
    if (error instanceof OrganizationInvitationError)
      return NextResponse.json({ error: error.message }, { status: error.status })
    logger.error(`Error updating organization invitation:`, error)
    return NextResponse.json({ error: 'Failed to update invitation' }, { status: 500 })
  }
}
