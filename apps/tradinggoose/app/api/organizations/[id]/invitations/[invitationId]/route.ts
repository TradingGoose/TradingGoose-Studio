import { randomUUID } from 'crypto'
import { db } from '@tradinggoose/db'
import {
  invitation,
  member,
  organization,
  organizationMemberBillingLedger,
  user,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { validateSeatAvailability } from '@/lib/billing/validation/seat-management'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'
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

    const result = await withOrganizationAdmission(
      { organizationId, userId: status === 'accepted' ? session.user.id : undefined },
      async (tx) => {
        const [orgInvitation] = await tx
          .select()
          .from(invitation)
          .where(
            and(eq(invitation.id, invitationId), eq(invitation.organizationId, organizationId))
          )
          .for('update')

        if (!orgInvitation) {
          return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
        }

        if (orgInvitation.status !== 'pending') {
          return NextResponse.json({ error: 'Invitation already processed' }, { status: 400 })
        }

        if (status === 'accepted') {
          const [userData] = await tx
            .select({ email: user.email })
            .from(user)
            .where(eq(user.id, session.user.id))

          if (!userData || userData.email.toLowerCase() !== orgInvitation.email.toLowerCase()) {
            return NextResponse.json(
              {
                error:
                  'Email mismatch. You can only accept invitations sent to your email address.',
              },
              { status: 403 }
            )
          }

          const memberships = await tx
            .select({ organizationId: member.organizationId })
            .from(member)
            .where(eq(member.userId, session.user.id))

          if (memberships.some((m) => m.organizationId === organizationId)) {
            return NextResponse.json(
              { error: 'You are already a member of this organization' },
              { status: 400 }
            )
          }

          const seats = await validateSeatAvailability(organizationId, 'accept', tx)
          // Seat validation may have waited for the team lock.
          if (orgInvitation.expiresAt <= new Date())
            return NextResponse.json({ error: 'expired' }, { status: 400 })
          if (!seats.canInvite) return NextResponse.json({ error: seats.reason }, { status: 409 })

          if (memberships.length > 0) {
            await tx
              .update(invitation)
              .set({ status: 'rejected' })
              .where(eq(invitation.id, invitationId))

            return NextResponse.json(
              {
                error:
                  'You are already a member of an organization. Leave your current organization before accepting a new invitation.',
              },
              { status: 409 }
            )
          }
        } else if (status === 'cancelled') {
          const [admin] = await tx
            .select({ id: member.id })
            .from(member)
            .where(
              and(
                eq(member.organizationId, organizationId),
                eq(member.userId, session.user.id),
                eq(member.role, 'admin')
              )
            )

          if (!admin) {
            return NextResponse.json(
              { error: 'Only organization admins can cancel invitations' },
              { status: 403 }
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

          const linkedWorkspaceInvitations = await tx
            .select()
            .from(workspaceInvitation)
            .where(
              and(
                eq(workspaceInvitation.orgInvitationId, invitationId),
                eq(workspaceInvitation.status, 'pending')
              )
            )

          for (const wsInvitation of linkedWorkspaceInvitations) {
            await tx
              .update(workspaceInvitation)
              .set({
                status: 'accepted',
                updatedAt: new Date(),
              })
              .where(eq(workspaceInvitation.id, wsInvitation.id))

            await grantWorkspaceAccessInTx(tx, {
              workspaceId: wsInvitation.workspaceId,
              userId: session.user.id,
              permissionType: wsInvitation.permissions || 'read',
            })
          }
        } else if (status === 'cancelled') {
          await tx
            .update(workspaceInvitation)
            .set({ status: 'cancelled' })
            .where(eq(workspaceInvitation.orgInvitationId, invitationId))
        }
        return orgInvitation
      }
    )
    if (result instanceof Response) return result
    logger.info(`Organization invitation ${status}`, {
      organizationId,
      invitationId,
      userId: session.user.id,
      email: result.email,
    })

    return NextResponse.json({
      success: true,
      message: `Invitation ${status} successfully`,
      invitation: { ...result, status },
    })
  } catch (error) {
    logger.error(`Error updating organization invitation:`, error)
    return NextResponse.json({ error: 'Failed to update invitation' }, { status: 500 })
  }
}
