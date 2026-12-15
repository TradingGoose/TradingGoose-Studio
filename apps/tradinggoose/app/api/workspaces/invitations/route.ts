import { randomUUID } from 'crypto'
import { db } from '@tradinggoose/db'
import {
  permissions,
  type permissionTypeEnum,
  user,
  type WorkspaceInvitationStatus,
  workspace,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { and, eq, inArray } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getEmailSubject, renderWorkspaceInvitationEmail } from '@/components/emails/render-email'
import { getSession } from '@/lib/auth'
import { resolveEmailLocale } from '@/lib/email/locale'
import { sendEmail } from '@/lib/email/mailer'
import { createLogger } from '@/lib/logs/console/logger'
import {
  buildWorkspaceAccessScope,
  getIndependentWorkspacePermission,
  getWorkspaceById,
  getWorkspacePermission,
} from '@/lib/permissions/utils'
import { getBaseUrl } from '@/lib/urls/utils'
import { localizeUrl } from '@/i18n/utils'
import { withWorkspaceAccessMutation } from '../access-mutation'

export const dynamic = 'force-dynamic'

const logger = createLogger('WorkspaceInvitationsAPI')

type PermissionType = (typeof permissionTypeEnum.enumValues)[number]

// Get all invitations for the user's workspaces
export async function GET(req: NextRequest) {
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const workspaceAccess = buildWorkspaceAccessScope(session.user.id, workspace.id)
    const userWorkspaces = await db
      .select({ id: workspace.id })
      .from(workspace)
      .leftJoin(permissions, workspaceAccess.permissionJoin)
      .where(workspaceAccess.accessFilter)

    if (userWorkspaces.length === 0) {
      return NextResponse.json({ invitations: [] })
    }

    // Get all workspaceIds where the user is a member
    const workspaceIds = userWorkspaces.map((w) => w.id)

    // Find all invitations for those workspaces
    const invitations = await db
      .select()
      .from(workspaceInvitation)
      .where(inArray(workspaceInvitation.workspaceId, workspaceIds))

    return NextResponse.json({ invitations })
  } catch (error) {
    logger.error('Error fetching workspace invitations:', error)
    return NextResponse.json({ error: 'Failed to fetch invitations' }, { status: 500 })
  }
}

// Create a new invitation
export async function POST(req: NextRequest) {
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const { workspaceId, email, role = 'member', permission = 'read', locale } = await req.json()

    if (!workspaceId || !email) {
      return NextResponse.json({ error: 'Workspace ID and email are required' }, { status: 400 })
    }

    // Validate permission type
    const validPermissions: PermissionType[] = ['admin', 'write', 'read']
    if (!validPermissions.includes(permission)) {
      return NextResponse.json(
        { error: `Invalid permission: must be one of ${validPermissions.join(', ')}` },
        { status: 400 }
      )
    }

    const initial = await getWorkspaceById(workspaceId)
    if (!initial) return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })

    const result = await withWorkspaceAccessMutation(initial, 'grant', async (tx, current) => {
      if ((await getWorkspacePermission(current, session.user.id, tx)) !== 'admin')
        return NextResponse.json(
          { error: 'You need admin permissions to invite users' },
          { status: 403 }
        )
      const [existingUser] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, email))
        .limit(1)
      if (existingUser && (await getIndependentWorkspacePermission(current, existingUser.id, tx))) {
        return NextResponse.json(
          {
            error: `${email} already has access to this workspace`,
            email,
          },
          { status: 400 }
        )
      }

      const [existingInvitation] = await tx
        .select({ id: workspaceInvitation.id })
        .from(workspaceInvitation)
        .where(
          and(
            eq(workspaceInvitation.workspaceId, workspaceId),
            eq(workspaceInvitation.email, email),
            eq(workspaceInvitation.status, 'pending' as WorkspaceInvitationStatus)
          )
        )
        .limit(1)

      if (existingInvitation) {
        return NextResponse.json(
          {
            error: `${email} has already been invited to this workspace`,
            email,
          },
          { status: 400 }
        )
      }

      // Generate a unique token and set expiry date (1 week from now)
      const token = randomUUID()
      const expiresAt = new Date()
      expiresAt.setDate(expiresAt.getDate() + 7) // 7 days expiry

      const invitationData = {
        id: randomUUID(),
        workspaceId,
        email,
        inviterId: session.user.id,
        role,
        status: 'pending' as WorkspaceInvitationStatus,
        token,
        permissions: permission,
        expiresAt,
        createdAt: new Date(),
        updatedAt: new Date(),
      }

      await tx.insert(workspaceInvitation).values(invitationData)
      return { invitationData, workspaceName: current.name }
    })
    if (result instanceof NextResponse) return result
    const { invitationData, workspaceName } = result
    await sendInvitationEmail({
      to: email,
      inviterName: session.user.name || session.user.email || 'A user',
      workspaceName,
      invitationId: invitationData.id,
      token: invitationData.token,
      fallbackLocale: locale,
    })

    return NextResponse.json({ success: true, invitation: invitationData })
  } catch (error) {
    logger.error('Error creating workspace invitation:', error)
    return NextResponse.json({ error: 'Failed to create invitation' }, { status: 500 })
  }
}

// Helper function to send invitation email using the Resend API
async function sendInvitationEmail({
  to,
  inviterName,
  workspaceName,
  invitationId,
  token,
  fallbackLocale,
}: {
  to: string
  inviterName: string
  workspaceName: string
  invitationId: string
  token: string
  fallbackLocale?: string | null
}) {
  try {
    const locale = await resolveEmailLocale({ email: to, fallbackLocale })
    const baseUrl = getBaseUrl()
    // Use invitation ID in path, token in query parameter for security
    const invitationLink = `${localizeUrl(baseUrl, locale, `/invite/${invitationId}`)}?token=${token}`

    const emailHtml = await renderWorkspaceInvitationEmail({
      workspaceName,
      inviterName,
      invitationLink,
      locale,
    })

    logger.info(`Attempting to send invitation email to ${to}`)

    const result = await sendEmail({
      to,
      subject: getEmailSubject('workspace-invitation', locale, { workspaceName }),
      html: emailHtml,
      emailType: 'transactional',
    })

    if (result.success) {
      logger.info(`Invitation email sent successfully to ${to}`, { result })
    } else {
      logger.error(`Failed to send invitation email to ${to}`, { error: result.message })
    }
  } catch (error) {
    logger.error('Error sending invitation email:', error)
    // Continue even if email fails - the invitation is still created
  }
}
