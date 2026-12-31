import { db } from '@tradinggoose/db'
import {
  member,
  organization,
  organizationMemberBillingLedger,
  user,
} from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getEmailSubject, renderInvitationEmail } from '@/components/emails/render-email'
import { getSession } from '@/lib/auth'
import { getOrganizationBillingData } from '@/lib/billing/core/organization'
import { reserveOrganizationInvitations } from '@/lib/billing/validation/seat-management'
import { resolveEmailLocale } from '@/lib/email/locale'
import { sendEmail } from '@/lib/email/mailer'
import { quickValidateEmail } from '@/lib/email/validation'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import { getBaseUrl } from '@/lib/urls/utils'
import { localizeUrl } from '@/i18n/utils'

const logger = createLogger('OrganizationMembersAPI')

/**
 * GET /api/organizations/[id]/members
 * Get organization members with optional usage data
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params
    const url = new URL(request.url)
    const includeUsage = url.searchParams.get('include') === 'usage'

    const [membership] = await db
      .select({ role: member.role })
      .from(member)
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
      .limit(1)

    if (!membership) {
      return NextResponse.json(
        { error: 'Forbidden - Not a member of this organization' },
        { status: 403 }
      )
    }

    const userRole = membership.role
    const hasAdminAccess = ['owner', 'admin'].includes(userRole)
    const billing =
      includeUsage && hasAdminAccess ? await getOrganizationBillingData(organizationId) : null
    const usageScope = billing?.subscriptionTier?.usageScope
    const individual = usageScope === 'individual'
    const ledger = organizationMemberBillingLedger
    const roster = db
      .select({
        id: member.id,
        userId: member.userId,
        organizationId: member.organizationId,
        role: member.role,
        createdAt: member.createdAt,
        userName: user.name,
        userEmail: user.email,
        ...(individual && { currentPeriodCost: ledger.currentPeriodCost }),
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(eq(member.organizationId, organizationId))

    const rows = await (individual
      ? roster.leftJoin(
          ledger,
          and(eq(ledger.organizationId, member.organizationId), eq(ledger.userId, member.userId))
        )
      : roster)
    const data = usageScope
      ? rows.map(({ currentPeriodCost, ...profile }) => ({
          ...profile,
          currentPeriodCost: currentPeriodCost == null ? undefined : Number(currentPeriodCost),
          billingPeriodStart: billing?.billingPeriodStart ?? undefined,
          billingPeriodEnd: billing?.billingPeriodEnd ?? undefined,
        }))
      : rows

    return NextResponse.json({
      success: true,
      data,
      total: data.length,
      userRole,
      hasAdminAccess,
      usageScope,
      sharedCurrentPeriodCost: usageScope === 'pooled' ? billing?.totalCurrentUsage : undefined,
    })
  } catch (error) {
    logger.error('Failed to get organization members', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * POST /api/organizations/[id]/members
 * Invite new member to organization
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params
    const { email, role = 'member', locale: requestLocale } = await request.json()

    if (!email) {
      return NextResponse.json({ error: 'Email is required' }, { status: 400 })
    }

    if (!['admin', 'member'].includes(role)) {
      return NextResponse.json({ error: 'Invalid role' }, { status: 400 })
    }

    const normalizedEmail = email.trim().toLowerCase()
    const validity = quickValidateEmail(normalizedEmail)
    if (!validity.isValid) {
      return NextResponse.json(
        { error: validity.reason || 'Invalid email format' },
        { status: 400 }
      )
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

    const { validation, invitations } = await withOrganizationAdmission({ organizationId }, (tx) =>
      reserveOrganizationInvitations(tx, {
        organizationId,
        inviterId: session.user.id,
        emails: [normalizedEmail],
        role,
      })
    )
    if (validation.existingMembers.length) {
      return NextResponse.json(
        { error: 'User is already a member of this organization' },
        { status: 400 }
      )
    }
    if (validation.pendingInvitations.length) {
      return NextResponse.json(
        { error: 'Pending invitation already exists for this email' },
        { status: 400 }
      )
    }
    if (validation.reason) return NextResponse.json({ error: validation.reason }, { status: 400 })
    const [{ id: invitationId, expiresAt }] = invitations

    const organizationEntry = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1)

    const inviter = await db
      .select({ name: user.name })
      .from(user)
      .where(eq(user.id, session.user.id))
      .limit(1)
    const locale = await resolveEmailLocale({
      email: normalizedEmail,
      fallbackLocale: requestLocale,
    })
    const invitationLink = localizeUrl(getBaseUrl(), locale, `/invite/${invitationId}`)

    const emailHtml = await renderInvitationEmail(
      inviter[0]?.name || 'Someone',
      organizationEntry[0]?.name || 'organization',
      invitationLink,
      normalizedEmail,
      locale
    )

    const emailResult = await sendEmail({
      to: normalizedEmail,
      subject: getEmailSubject('invitation', locale, {
        organizationName: organizationEntry[0]?.name || 'organization',
      }),
      html: emailHtml,
      emailType: 'transactional',
    })

    if (emailResult.success) {
      logger.info('Member invitation sent', {
        email: normalizedEmail,
        organizationId,
        invitationId,
        role,
      })
    } else {
      logger.error('Failed to send invitation email', {
        email: normalizedEmail,
        error: emailResult.message,
      })
    }

    return NextResponse.json({
      success: true,
      message: `Invitation sent to ${normalizedEmail}`,
      data: {
        invitationId,
        email: normalizedEmail,
        role,
        expiresAt,
      },
    })
  } catch (error) {
    logger.error('Failed to invite organization member', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
