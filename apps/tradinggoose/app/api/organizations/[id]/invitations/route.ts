import { randomUUID } from 'crypto'
import { db } from '@tradinggoose/db'
import {
  invitation,
  member,
  organization,
  user,
  workspace,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import {
  getEmailSubject,
  renderBatchInvitationEmail,
  renderInvitationEmail,
} from '@/components/emails/render-email'
import { getSession } from '@/lib/auth'
import {
  reserveOrganizationInvitations,
  validateBulkInvitations,
} from '@/lib/billing/validation/seat-management'
import { resolveEmailLocale } from '@/lib/email/locale'
import { sendEmail } from '@/lib/email/mailer'
import { quickValidateEmail } from '@/lib/email/validation'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import {
  manageOrganizationInvitation,
  OrganizationInvitationError,
} from '@/lib/organization/invitations'
import { hasWorkspaceAdminAccess } from '@/lib/permissions/utils'
import { getBaseUrl } from '@/lib/urls/utils'
import { grantWorkspaceAccessInTx } from '@/lib/workspaces/service'
import { localizeUrl } from '@/i18n/utils'

const logger = createLogger('OrganizationInvitations')

interface WorkspaceInvitation {
  workspaceId: string
  permission: 'admin' | 'write' | 'read'
}

/**
 * GET /api/organizations/[id]/invitations
 * Get all pending invitations for an organization
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params

    const memberEntry = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
      .limit(1)

    if (memberEntry.length === 0) {
      return NextResponse.json(
        { error: 'Forbidden - Not a member of this organization' },
        { status: 403 }
      )
    }

    const userRole = memberEntry[0].role
    const hasAdminAccess = ['owner', 'admin'].includes(userRole)

    if (!hasAdminAccess) {
      return NextResponse.json({ error: 'Forbidden - Admin access required' }, { status: 403 })
    }

    const invitations = await db
      .select({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
        inviterName: user.name,
        inviterEmail: user.email,
      })
      .from(invitation)
      .leftJoin(user, eq(invitation.inviterId, user.id))
      .where(eq(invitation.organizationId, organizationId))
      .orderBy(invitation.createdAt)

    return NextResponse.json({
      success: true,
      data: {
        invitations,
        userRole,
      },
    })
  } catch (error) {
    logger.error('Failed to get organization invitations', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * POST /api/organizations/[id]/invitations
 * Create organization invitations with optional validation and batch workspace invitations
 * Query parameters:
 * - ?validate=true - Only validate, don't send invitations
 * - ?batch=true - Include workspace invitations
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params
    const url = new URL(request.url)
    const validateOnly = url.searchParams.get('validate') === 'true'
    const isBatch = url.searchParams.get('batch') === 'true'

    const body = await request.json()
    const { email, emails, role = 'member', workspaceInvitations, locale: requestLocale } = body

    const invitationEmails = email ? [email] : emails

    if (!invitationEmails || !Array.isArray(invitationEmails) || invitationEmails.length === 0) {
      return NextResponse.json({ error: 'Email or emails array is required' }, { status: 400 })
    }

    if (!['member', 'admin'].includes(role)) {
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 })
    }

    const memberEntry = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
      .limit(1)

    if (memberEntry.length === 0) {
      return NextResponse.json(
        { error: 'Forbidden - Not a member of this organization' },
        { status: 403 }
      )
    }

    if (!['owner', 'admin'].includes(memberEntry[0].role)) {
      return NextResponse.json({ error: 'Forbidden - Admin access required' }, { status: 403 })
    }

    if (validateOnly) {
      const validationResult = await validateBulkInvitations(organizationId, invitationEmails)

      logger.info('Invitation validation completed', {
        organizationId,
        userId: session.user.id,
        emailCount: invitationEmails.length,
        result: validationResult,
      })

      return NextResponse.json({
        success: true,
        data: validationResult,
        validatedBy: session.user.id,
        validatedAt: new Date().toISOString(),
      })
    }

    const organizationEntry = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1)

    if (organizationEntry.length === 0) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 })
    }

    const processedEmails = invitationEmails
      .map((email: string) => {
        const normalized = email.trim().toLowerCase()
        const validation = quickValidateEmail(normalized)
        return validation.isValid ? normalized : null
      })
      .filter(Boolean) as string[]

    if (processedEmails.length === 0) {
      return NextResponse.json({ error: 'No valid emails provided' }, { status: 400 })
    }

    const validWorkspaceInvitations: WorkspaceInvitation[] = []
    const reservation = await withOrganizationAdmission({ organizationId }, async (tx) => {
      const [currentMember] = await tx
        .select()
        .from(member)
        .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
        .limit(1)
      if (!currentMember || !['owner', 'admin'].includes(currentMember.role))
        return NextResponse.json({ error: 'Forbidden - Admin access required' }, { status: 403 })
      if (isBatch && workspaceInvitations && workspaceInvitations.length > 0) {
        for (const wsInvitation of [...workspaceInvitations].sort((a, b) =>
          a.workspaceId.localeCompare(b.workspaceId)
        )) {
          if (!['read', 'write', 'admin'].includes(wsInvitation.permission)) {
            return NextResponse.json({ error: 'Invalid workspace permission' }, { status: 400 })
          }
          const [targetWorkspace] = await tx
            .select()
            .from(workspace)
            .where(eq(workspace.id, wsInvitation.workspaceId))
            .limit(1)
            .for('update')
          if (
            !targetWorkspace ||
            targetWorkspace.billingOwnerType !== 'organization' ||
            targetWorkspace.billingOwnerOrganizationId !== organizationId
          ) {
            return NextResponse.json(
              { error: 'Workspace does not belong to this team' },
              { status: 400 }
            )
          }
          const canInvite = await hasWorkspaceAdminAccess(session.user.id, wsInvitation.workspaceId)

          if (!canInvite) {
            return NextResponse.json(
              {
                error: `You don't have permission to invite users to workspace ${wsInvitation.workspaceId}`,
              },
              { status: 403 }
            )
          }

          validWorkspaceInvitations.push(wsInvitation)
        }
      }

      const result = await reserveOrganizationInvitations(tx, {
        organizationId,
        inviterId: session.user.id,
        emails: processedEmails,
        role,
      })
      const workspaceGrants: string[] = []
      if (result.validation.validationResult.canInvite && validWorkspaceInvitations.length) {
        const recipients = await tx
          .select({ userId: member.userId, email: user.email })
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(
            and(
              eq(member.organizationId, organizationId),
              inArray(user.email, result.validation.existingMembers)
            )
          )
        for (const recipient of recipients) {
          for (const wsInvitation of validWorkspaceInvitations) {
            await grantWorkspaceAccessInTx(tx, {
              workspaceId: wsInvitation.workspaceId,
              userId: recipient.userId,
              permissionType: wsInvitation.permission,
            })
          }
          workspaceGrants.push(recipient.email)
        }
      }
      for (const orgInvite of result.invitations) {
        for (const wsInvitation of validWorkspaceInvitations) {
          await tx.insert(workspaceInvitation).values({
            id: randomUUID(),
            workspaceId: wsInvitation.workspaceId,
            email: orgInvite.email,
            inviterId: session.user.id,
            role: 'member',
            status: 'pending',
            token: randomUUID(),
            permissions: wsInvitation.permission,
            orgInvitationId: orgInvite.id,
            expiresAt: orgInvite.expiresAt,
            createdAt: orgInvite.createdAt,
            updatedAt: orgInvite.createdAt,
          })
        }
      }
      return { ...result, workspaceGrants }
    })
    if (reservation instanceof Response) return reservation
    const { validation, invitations: invitationsToCreate, workspaceGrants } = reservation
    const {
      validEmails: emailsToInvite,
      existingMembers,
      pendingInvitations,
      validationResult: seatValidation,
    } = validation
    if (!emailsToInvite.length && !workspaceGrants.length && seatValidation.canInvite) {
      return NextResponse.json(
        {
          error: 'All emails are already members or have pending invitations',
          details: { existingMembers, pendingInvitations },
        },
        { status: 400 }
      )
    }
    if (!seatValidation.canInvite) {
      return NextResponse.json(
        {
          error: seatValidation.reason,
          seatInfo: {
            currentSeats: seatValidation.currentSeats,
            maxSeats: seatValidation.maxSeats,
            availableSeats: seatValidation.availableSeats,
            seatsRequested: emailsToInvite.length,
          },
        },
        { status: 400 }
      )
    }

    const inviter = await db
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, session.user.id))
      .limit(1)

    for (const email of emailsToInvite) {
      const orgInvitation = invitationsToCreate.find((inv) => inv.email === email)
      if (!orgInvitation) continue

      let emailResult
      const emailLocale = await resolveEmailLocale({
        email,
        fallbackLocale: requestLocale,
      })

      if (isBatch && validWorkspaceInvitations.length > 0) {
        const workspaceDetails = await db
          .select({
            id: workspace.id,
            name: workspace.name,
          })
          .from(workspace)
          .where(
            inArray(
              workspace.id,
              validWorkspaceInvitations.map((w) => w.workspaceId)
            )
          )

        const workspaceInvitationsWithNames = validWorkspaceInvitations.map((wsInv) => ({
          workspaceId: wsInv.workspaceId,
          workspaceName:
            workspaceDetails.find((w) => w.id === wsInv.workspaceId)?.name || 'Unknown Workspace',
          permission: wsInv.permission,
        }))

        const emailHtml = await renderBatchInvitationEmail(
          inviter[0]?.name || 'Someone',
          organizationEntry[0]?.name || 'organization',
          role,
          workspaceInvitationsWithNames,
          localizeUrl(getBaseUrl(), emailLocale, `/invite/${orgInvitation.id}`),
          emailLocale
        )

        emailResult = await sendEmail({
          to: email,
          subject: getEmailSubject('batch-invitation', emailLocale, {
            organizationName: organizationEntry[0]?.name || 'organization',
          }),
          html: emailHtml,
          emailType: 'transactional',
        })
      } else {
        const emailHtml = await renderInvitationEmail(
          inviter[0]?.name || 'Someone',
          organizationEntry[0]?.name || 'organization',
          localizeUrl(getBaseUrl(), emailLocale, `/invite/${orgInvitation.id}`),
          email,
          emailLocale
        )

        emailResult = await sendEmail({
          to: email,
          subject: getEmailSubject('invitation', emailLocale, {
            organizationName: organizationEntry[0]?.name || 'organization',
          }),
          html: emailHtml,
          emailType: 'transactional',
        })
      }

      if (!emailResult.success) {
        logger.error('Failed to send invitation email', {
          email,
          error: emailResult.message,
        })
      }
    }

    logger.info('Organization invitations created', {
      organizationId,
      invitedBy: session.user.id,
      invitationCount: invitationsToCreate.length,
      emails: emailsToInvite,
      role,
      isBatch,
      workspaceInvitationCount: invitationsToCreate.length * validWorkspaceInvitations.length,
    })

    return NextResponse.json({
      success: true,
      message: invitationsToCreate.length
        ? `${invitationsToCreate.length} invitation(s) sent successfully`
        : 'Workspace access granted successfully',
      data: {
        invitationsSent: invitationsToCreate.length,
        workspaceGrantedEmails: workspaceGrants,
        invitedEmails: emailsToInvite,
        existingMembers,
        pendingInvitations,
        invalidEmails: invitationEmails.filter(
          (email: string) => !quickValidateEmail(email.trim().toLowerCase()).isValid
        ),
        workspaceInvitations: isBatch ? validWorkspaceInvitations.length : 0,
        seatInfo: {
          seatsUsed: seatValidation.currentSeats + invitationsToCreate.length,
          maxSeats: seatValidation.maxSeats,
          availableSeats: seatValidation.availableSeats - invitationsToCreate.length,
        },
      },
    })
  } catch (error) {
    logger.error('Failed to create organization invitations', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * DELETE /api/organizations/[id]/invitations?invitationId=...
 * Cancel a pending invitation
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params
    const url = new URL(request.url)
    const invitationId = url.searchParams.get('invitationId')

    if (!invitationId) {
      return NextResponse.json(
        { error: 'Invitation ID is required as query parameter' },
        { status: 400 }
      )
    }

    const result = await manageOrganizationInvitation({
      invitationId,
      organizationId,
      userId: session.user.id,
      action: 'cancel',
    })

    logger.info('Organization invitation cancelled', {
      organizationId,
      invitationId,
      cancelledBy: session.user.id,
      email: result.email,
    })

    return NextResponse.json({
      success: true,
      message: 'Invitation cancelled successfully',
    })
  } catch (error) {
    if (error instanceof OrganizationInvitationError)
      return NextResponse.json({ error: error.message }, { status: error.status })
    logger.error('Failed to cancel organization invitation', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
