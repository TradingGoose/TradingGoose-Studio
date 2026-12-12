import { randomUUID } from 'crypto'
import { db } from '@tradinggoose/db'
import {
  user,
  type WorkspaceInvitationStatus,
  workspace,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getEmailSubject, renderWorkspaceInvitationEmail } from '@/components/emails/render-email'
import { getSession } from '@/lib/auth'
import { resolveEmailLocale } from '@/lib/email/locale'
import {
  manageOrganizationInvitation,
  OrganizationInvitationError,
} from '@/lib/organization/invitations'
import { hasWorkspaceAdminAccess } from '@/lib/permissions/utils'
import { getBaseUrl } from '@/lib/urls/utils'
import { grantWorkspaceAccessInTx } from '@/lib/workspaces/service'
import { defaultLocale, localizeUrl, stripLocaleFromPathname } from '@/i18n/utils'

function getRedirectLocale(req: NextRequest) {
  const referer = req.headers.get('referer')
  if (!referer) {
    return defaultLocale
  }

  try {
    return stripLocaleFromPathname(new URL(referer).pathname).locale
  } catch {
    return defaultLocale
  }
}

// GET /api/workspaces/invitations/[invitationId] - Get invitation details OR accept via token
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ invitationId: string }> }
) {
  const { invitationId } = await params
  const session = await getSession()
  const token = req.nextUrl.searchParams.get('token')
  const isAcceptFlow = !!token // If token is provided, this is an acceptance flow
  const redirectUrl = (href: string) =>
    new URL(localizeUrl(getBaseUrl(), getRedirectLocale(req), href))

  if (!session?.user?.id) {
    // For token-based acceptance flows, redirect to login
    if (isAcceptFlow) {
      return NextResponse.redirect(redirectUrl(`/invite/${invitationId}?token=${token}`))
    }
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const whereClause = token
      ? eq(workspaceInvitation.token, token)
      : eq(workspaceInvitation.id, invitationId)

    const invitation = await db
      .select()
      .from(workspaceInvitation)
      .where(whereClause)
      .then((rows) => rows[0])

    if (!invitation) {
      if (isAcceptFlow) {
        return NextResponse.redirect(redirectUrl(`/invite/${invitationId}?error=invalid-token`))
      }
      return NextResponse.json({ error: 'Invitation not found or has expired' }, { status: 404 })
    }

    if (new Date() > new Date(invitation.expiresAt)) {
      if (isAcceptFlow) {
        return NextResponse.redirect(redirectUrl(`/invite/${invitation.id}?error=expired`))
      }
      return NextResponse.json({ error: 'Invitation has expired' }, { status: 400 })
    }

    const workspaceDetails = await db
      .select()
      .from(workspace)
      .where(eq(workspace.id, invitation.workspaceId))
      .then((rows) => rows[0])

    if (!workspaceDetails) {
      if (isAcceptFlow) {
        return NextResponse.redirect(
          redirectUrl(`/invite/${invitation.id}?error=workspace-not-found`)
        )
      }
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    }

    if (isAcceptFlow) {
      if (invitation.orgInvitationId) {
        return NextResponse.redirect(redirectUrl(`/invite/${invitation.orgInvitationId}`))
      }
      if (workspaceDetails.billingOwnerType === 'organization') {
        return NextResponse.json(
          { error: 'This workspace requires a team invitation' },
          { status: 409 }
        )
      }
      if (invitation.status !== ('pending' as WorkspaceInvitationStatus)) {
        return NextResponse.redirect(
          redirectUrl(`/invite/${invitation.id}?error=already-processed`)
        )
      }

      const userEmail = session.user.email.toLowerCase()
      const invitationEmail = invitation.email.toLowerCase()

      const userData = await db
        .select()
        .from(user)
        .where(eq(user.id, session.user.id))
        .then((rows) => rows[0])

      if (!userData) {
        return NextResponse.redirect(redirectUrl(`/invite/${invitation.id}?error=user-not-found`))
      }

      const isValidMatch = userEmail === invitationEmail

      if (!isValidMatch) {
        return NextResponse.redirect(redirectUrl(`/invite/${invitation.id}?error=email-mismatch`))
      }

      const result = await db.transaction(async (tx) => {
        const [currentWorkspace] = await tx
          .select()
          .from(workspace)
          .where(eq(workspace.id, invitation.workspaceId))
          .for('update')
        if (!currentWorkspace || currentWorkspace.billingOwnerType === 'organization')
          return NextResponse.json(
            { error: 'This workspace requires a team invitation' },
            { status: 409 }
          )
        await grantWorkspaceAccessInTx(tx, {
          workspaceId: invitation.workspaceId,
          userId: session.user.id,
          permissionType: invitation.permissions || 'read',
        })

        await tx
          .update(workspaceInvitation)
          .set({
            status: 'accepted' as WorkspaceInvitationStatus,
            updatedAt: new Date(),
          })
          .where(eq(workspaceInvitation.id, invitation.id))
      })

      if (result instanceof Response) return result
      return NextResponse.redirect(redirectUrl(`/workspace/${invitation.workspaceId}/dashboard`))
    }

    return NextResponse.json({
      ...invitation,
      workspaceName: workspaceDetails.name,
    })
  } catch (error) {
    console.error('Error fetching workspace invitation:', error)
    return NextResponse.json({ error: 'Failed to fetch invitation details' }, { status: 500 })
  }
}

// DELETE /api/workspaces/invitations/[invitationId] - Delete a workspace invitation
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ invitationId: string }> }
) {
  const { invitationId } = await params
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const invitation = await db
      .select({
        id: workspaceInvitation.id,
        workspaceId: workspaceInvitation.workspaceId,
        email: workspaceInvitation.email,
        inviterId: workspaceInvitation.inviterId,
        status: workspaceInvitation.status,
        orgInvitationId: workspaceInvitation.orgInvitationId,
      })
      .from(workspaceInvitation)
      .where(eq(workspaceInvitation.id, invitationId))
      .then((rows) => rows[0])

    if (!invitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
    }

    const hasAdminAccess = await hasWorkspaceAdminAccess(session.user.id, invitation.workspaceId)

    if (!hasAdminAccess) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    if (invitation.status !== ('pending' as WorkspaceInvitationStatus)) {
      return NextResponse.json({ error: 'Can only delete pending invitations' }, { status: 400 })
    }

    if (invitation.orgInvitationId) {
      await manageOrganizationInvitation({
        invitationId: invitation.orgInvitationId,
        userId: session.user.id,
        action: 'cancel',
      })
    } else {
      await db.delete(workspaceInvitation).where(eq(workspaceInvitation.id, invitationId))
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error deleting workspace invitation:', error)
    if (error instanceof OrganizationInvitationError)
      return NextResponse.json({ error: error.message }, { status: error.status })
    return NextResponse.json({ error: 'Failed to delete invitation' }, { status: 500 })
  }
}

// POST /api/workspaces/invitations/[invitationId] - Resend a workspace invitation
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ invitationId: string }> }
) {
  const { invitationId } = await params
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const invitation = await db
      .select()
      .from(workspaceInvitation)
      .where(eq(workspaceInvitation.id, invitationId))
      .then((rows) => rows[0])

    if (!invitation) {
      return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
    }

    const hasAdminAccess = await hasWorkspaceAdminAccess(session.user.id, invitation.workspaceId)
    if (!hasAdminAccess) {
      return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
    }

    if (invitation.status !== ('pending' as WorkspaceInvitationStatus)) {
      return NextResponse.json({ error: 'Can only resend pending invitations' }, { status: 400 })
    }

    const ws = await db
      .select()
      .from(workspace)
      .where(eq(workspace.id, invitation.workspaceId))
      .then((rows) => rows[0])

    if (!ws) {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    }

    const newToken = randomUUID()
    const newExpiresAt = new Date()
    newExpiresAt.setDate(newExpiresAt.getDate() + 7)

    if (invitation.orgInvitationId) {
      await manageOrganizationInvitation({
        invitationId: invitation.orgInvitationId,
        userId: session.user.id,
        action: 'resend',
      })
    } else
      await db
        .update(workspaceInvitation)
        .set({ token: newToken, expiresAt: newExpiresAt, updatedAt: new Date() })
        .where(eq(workspaceInvitation.id, invitationId))

    const [{ sendEmail }] = await Promise.all([import('@/lib/email/mailer')])
    const locale = await resolveEmailLocale({ email: invitation.email })
    const baseUrl = getBaseUrl()
    const invitationLink = invitation.orgInvitationId
      ? localizeUrl(baseUrl, locale, `/invite/${invitation.orgInvitationId}`)
      : `${localizeUrl(baseUrl, locale, `/invite/${invitationId}`)}?token=${newToken}`

    const emailHtml = await renderWorkspaceInvitationEmail({
      workspaceName: ws.name,
      inviterName: session.user.name || session.user.email || 'A user',
      invitationLink,
      locale,
    })

    const result = await sendEmail({
      to: invitation.email,
      subject: getEmailSubject('workspace-invitation', locale, { workspaceName: ws.name }),
      html: emailHtml,
      emailType: 'transactional',
    })

    if (!result.success) {
      return NextResponse.json(
        { error: 'Failed to send invitation email. Please try again.' },
        { status: 500 }
      )
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error('Error resending workspace invitation:', error)
    if (error instanceof OrganizationInvitationError)
      return NextResponse.json({ error: error.message }, { status: error.status })
    return NextResponse.json({ error: 'Failed to resend invitation' }, { status: 500 })
  }
}
