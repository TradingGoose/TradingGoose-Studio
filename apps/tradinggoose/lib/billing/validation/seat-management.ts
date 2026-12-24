import { randomUUID } from 'node:crypto'
import { db } from '@tradinggoose/db'
import {
  invitation,
  member,
  organization,
  organizationMemberBillingLedger,
  user,
} from '@tradinggoose/db/schema'
import { and, count, eq, gt, or, sql } from 'drizzle-orm'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getBillingGateState } from '@/lib/billing/settings'
import { usesIndividualBillingLedger } from '@/lib/billing/tiers'
import { quickValidateEmail } from '@/lib/email/validation'
import { createLogger } from '@/lib/logs/console/logger'
import {
  ORGANIZATION_MEMBERSHIP_LIMIT,
  type OrganizationTransaction,
} from '@/lib/organization/admission'

const logger = createLogger('SeatManagement')

const pendingFor = (organizationId: string) =>
  and(
    eq(invitation.organizationId, organizationId),
    eq(invitation.status, 'pending'),
    gt(invitation.expiresAt, new Date())
  )

async function readOrganizationSeats(organizationId: string) {
  try {
    const [team] = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1)
    if (!team) return null
    const subscription = await getOrganizationSubscription(organizationId)
    if (!subscription) return null

    const [[{ memberSeats }], [{ pendingInvitations }]] = await Promise.all([
      db
        .select({ memberSeats: count() })
        .from(member)
        .where(eq(member.organizationId, organizationId)),
      db.select({ pendingInvitations: count() }).from(invitation).where(pendingFor(organizationId)),
    ])
    const seatInfo = {
      organizationId,
      organizationName: team.name,
      memberSeats,
      pendingInvitations,
      subscriptionTierName: subscription.tier.displayName,
    }
    return { seatInfo, tier: subscription.tier }
  } catch (error) {
    logger.error('Failed to get organization seat info', { organizationId, error })
    return null
  }
}

export async function getOrganizationSeatInfo(organizationId: string) {
  return (await readOrganizationSeats(organizationId))?.seatInfo ?? null
}

export async function readMembershipReservations(
  organizationId: string,
  store: Pick<typeof db, 'select'>
) {
  const existingMembers = await store
    .select({ userEmail: user.email })
    .from(member)
    .innerJoin(user, eq(member.userId, user.id))
    .where(eq(member.organizationId, organizationId))

  const existingEmails = new Set(existingMembers.map((m) => m.userEmail.toLowerCase()))

  const pendingInvitations = await store
    .select({ email: invitation.email })
    .from(invitation)
    .where(pendingFor(organizationId))

  const pendingEmails = new Set(
    pendingInvitations
      .map((i) => i.email.toLowerCase())
      .filter((email) => !existingEmails.has(email))
  )
  const remaining = ORGANIZATION_MEMBERSHIP_LIMIT - existingMembers.length - pendingEmails.size
  return { existingEmails, pendingEmails, remaining }
}

export async function validateBulkInvitations(
  organizationId: string,
  emailList: string[],
  store: Pick<typeof db, 'select'> = db
) {
  const normalized = emailList.map((email) => email.trim().toLowerCase())
  const uniqueEmails = [...new Set(normalized)]
  const validEmails = uniqueEmails.filter((email) => quickValidateEmail(email).isValid)
  const duplicateEmails = normalized.filter((email, index) => normalized.indexOf(email) !== index)
  const { existingEmails, pendingEmails, remaining } = await readMembershipReservations(
    organizationId,
    store
  )
  const finalEmailsToInvite = validEmails.filter(
    (email) => !existingEmails.has(email) && !pendingEmails.has(email)
  )

  const { billingEnabled } = await getBillingGateState(store)
  const reason =
    billingEnabled && !(await getOrganizationSubscription(organizationId, store))
      ? 'No active subscription found'
      : finalEmailsToInvite.length > remaining
        ? `Team membership is limited to ${ORGANIZATION_MEMBERSHIP_LIMIT} members`
        : undefined

  return {
    reason,
    canInviteAll: !reason && finalEmailsToInvite.length > 0,
    validEmails: finalEmailsToInvite,
    duplicateEmails,
    existingMembers: validEmails.filter((email) => existingEmails.has(email)),
    pendingInvitations: validEmails.filter((email) => pendingEmails.has(email)),
  }
}

export async function reserveOrganizationInvitations(
  tx: OrganizationTransaction,
  input: { organizationId: string; inviterId: string; emails: string[]; role: string }
) {
  const { organizationId, inviterId, emails, role } = input
  const validation = await validateBulkInvitations(organizationId, emails, tx)
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  const invitations = validation.canInviteAll
    ? validation.validEmails.map((email) => ({
        id: randomUUID(),
        email,
        organizationId,
        inviterId,
        role,
        status: 'pending',
        expiresAt,
        createdAt: new Date(),
      }))
    : []
  if (invitations.length) await tx.insert(invitation).values(invitations)
  return { validation, invitations }
}

export async function getOrganizationSeatAnalytics(organizationId: string) {
  try {
    const seats = await readOrganizationSeats(organizationId)
    if (!seats) return null

    const { seatInfo, tier } = seats
    const individual =
      usesIndividualBillingLedger(tier) && (await getBillingGateState()).billingEnabled
    const ledger = organizationMemberBillingLedger
    // Invitation acceptance initializes lastActive even before the member does any work.
    const activity = individual
      ? and(
          eq(ledger.organizationId, member.organizationId),
          eq(ledger.userId, member.userId),
          or(
            gt(ledger.totalManualExecutions, 0),
            gt(ledger.totalApiCalls, 0),
            gt(ledger.totalWebhookTriggers, 0),
            gt(ledger.totalScheduledExecutions, 0),
            gt(ledger.totalChatExecutions, 0),
            gt(ledger.totalTokensUsed, 0),
            gt(ledger.totalCopilotTokens, 0),
            gt(ledger.totalCopilotCalls, 0),
            gt(ledger.totalCost, '0'),
            gt(ledger.totalCopilotCost, '0')
          )
        )
      : sql`false`
    const rows = await db
      .select({
        userId: member.userId,
        userName: user.name,
        userEmail: user.email,
        role: member.role,
        joinedAt: member.createdAt,
        lastActive: ledger.lastActive,
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .leftJoin(ledger, activity)
      .where(eq(member.organizationId, organizationId))

    const cutoff = Date.now() - 30 * 86_400_000
    const complete =
      individual && rows.length === seatInfo.memberSeats && rows.every((row) => row.lastActive)
    const activeMembers = rows.filter(
      (row) => row.lastActive && row.lastActive.getTime() >= cutoff
    ).length

    return {
      ...seatInfo,
      ...(complete && { activeMembers, inactiveMembers: rows.length - activeMembers }),
      memberActivity: rows.map(({ lastActive, ...profile }) =>
        lastActive ? { ...profile, lastActive } : profile
      ),
    }
  } catch (error) {
    logger.error('Failed to get organization seat analytics', { organizationId, error })
    return null
  }
}
