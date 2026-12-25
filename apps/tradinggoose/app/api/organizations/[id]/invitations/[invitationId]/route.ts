import { db } from '@tradinggoose/db'
import {
  invitation,
  member,
  organization,
  organizationMemberBillingLedger,
  user,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { APIError, isAPIError } from 'better-auth/api'
import { and, eq, getTableColumns } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { createProfileAuth, getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission, withSubscriptionAdmission } from '@/lib/organization/admission'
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
    const [orgInvitation] = await db
      .select()
      .from(invitation)
      .where(and(eq(invitation.id, invitationId), eq(invitation.organizationId, organizationId)))

    if (!orgInvitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
    }

    const { stripeCustomerId: _, ...details } = getTableColumns(organization)
    const [org] = await db
      .select(details)
      .from(organization)
      .where(eq(organization.id, organizationId))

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

    const admit = status === 'accepted' ? withSubscriptionAdmission : withOrganizationAdmission
    const result = await admit(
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

        if (status !== 'cancelled') {
          const [userData] = await tx
            .select({ email: user.email })
            .from(user)
            .where(eq(user.id, session.user.id))

          if (userData?.email.toLowerCase() !== orgInvitation.email.toLowerCase())
            return NextResponse.json({ error: 'Invitation recipient mismatch' }, { status: 403 })
        }

        if (status === 'accepted') {
          if (orgInvitation.expiresAt <= new Date())
            return NextResponse.json({ error: 'expired' }, { status: 400 })
          const [existing] = await tx
            .select({ organizationId: member.organizationId })
            .from(member)
            .where(eq(member.userId, session.user.id))
          if (existing?.organizationId === organizationId)
            return NextResponse.json(
              { error: 'You are already a member of this organization' },
              { status: 400 }
            )
          if (existing) {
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
          if (orgInvitation.role !== 'admin' && orgInvitation.role !== 'member')
            throw new APIError('BAD_REQUEST', { message: 'Invalid role' })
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
          // Run the native member hook inside the same admission transaction.
          await createProfileAuth(tx).api.addMember({
            body: { organizationId, userId: session.user.id, role: orgInvitation.role },
          })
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
    if (isAPIError(error))
      return NextResponse.json(
        { error: error.message, code: error.body?.code },
        { status: error.statusCode }
      )
    logger.error(`Error updating organization invitation:`, error)
    return NextResponse.json({ error: 'Failed to update invitation' }, { status: 500 })
  }
}
