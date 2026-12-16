import { randomUUID } from 'node:crypto'
import { db } from '@tradinggoose/db'
import { invitation, member, organization, user, userStats } from '@tradinggoose/db/schema'
import { and, count, eq } from 'drizzle-orm'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getBillingGateState } from '@/lib/billing/settings'
import { quickValidateEmail } from '@/lib/email/validation'
import { createLogger } from '@/lib/logs/console/logger'
import type { OrganizationTransaction } from '@/lib/organization/admission'

const logger = createLogger('SeatManagement')

interface SeatValidationResult {
  canInvite: boolean
  reason?: string
  currentSeats: number
  maxSeats: number
  availableSeats: number
}

type SeatReader = Pick<typeof db, 'select'>

export async function getSeatOccupancy(organizationId: string, store: SeatReader = db) {
  const [memberCount, pendingInvitationCount] = await Promise.all([
    store.select({ count: count() }).from(member).where(eq(member.organizationId, organizationId)),
    store
      .select({ count: count() })
      .from(invitation)
      .where(and(eq(invitation.organizationId, organizationId), eq(invitation.status, 'pending'))),
  ])

  const members = memberCount[0]?.count || 0
  const pending = pendingInvitationCount[0]?.count || 0

  return { members, pending, occupied: members + pending }
}

export async function getOccupiedSeatCount(organizationId: string): Promise<number> {
  const { occupied } = await getSeatOccupancy(organizationId)
  return occupied
}

export async function validateSeatAvailability(
  organizationId: string,
  request: number | 'accept' = 1,
  store: SeatReader = db
): Promise<SeatValidationResult> {
  const deny = (reason: string, currentSeats = 0) => ({
    canInvite: false,
    reason,
    currentSeats,
    maxSeats: 0,
    availableSeats: 0,
  })
  try {
    const { billingEnabled } = await getBillingGateState(store)
    const subscription = billingEnabled
      ? await getOrganizationSubscription(
          organizationId,
          store,
          store === db ? undefined : 'admission'
        )
      : null
    if (billingEnabled && !subscription && request !== 'accept')
      return deny('No active subscription found')

    const { members, occupied } = await getSeatOccupancy(organizationId, store)
    if (subscription && subscription.tier.ownerType !== 'organization')
      return deny('Seat limits are only available for organization subscriptions', occupied)

    // Acceptance trades an existing reservation for membership.
    const currentSeats = request === 'accept' ? members : occupied
    const additionalSeats = request === 'accept' ? 1 : request
    const maxSeats = subscription
      ? Math.max(subscription.seats || subscription.tier.seatCount || 1, 1)
      : Number.MAX_SAFE_INTEGER
    const availableSeats = Math.max(0, maxSeats - currentSeats)
    const canInvite = availableSeats >= additionalSeats
    const result: SeatValidationResult = { canInvite, currentSeats, maxSeats, availableSeats }
    if (!canInvite) {
      result.reason =
        additionalSeats === 1
          ? `No available seats. Currently using ${currentSeats} of ${maxSeats} seats.`
          : `Not enough available seats. Need ${additionalSeats} seats, but only ${availableSeats} available.`
    }
    return result
  } catch (error) {
    logger.error('Failed to validate seat availability', { organizationId, request, error })
    return deny('Failed to check seat availability')
  }
}

export async function getOrganizationSeatInfo(organizationId: string) {
  try {
    const [team] = await db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1)
    if (!team) return null
    const subscription = await getOrganizationSubscription(organizationId)
    if (!subscription) return null

    const seatOccupancy = await getSeatOccupancy(organizationId)
    const currentSeats = seatOccupancy.occupied

    const maxSeats = Math.max(subscription.seats || subscription.tier.seatCount || 1, 1)

    const canAddSeats =
      subscription.tier.ownerType === 'organization' && subscription.tier.seatMode === 'adjustable'

    const availableSeats = Math.max(0, maxSeats - currentSeats)

    return {
      organizationId,
      organizationName: team.name,
      currentSeats,
      memberSeats: seatOccupancy.members,
      pendingInvitations: seatOccupancy.pending,
      maxSeats,
      availableSeats,
      subscriptionTierName: subscription.tier.displayName,
      canAddSeats,
    }
  } catch (error) {
    logger.error('Failed to get organization seat info', { organizationId, error })
    return null
  }
}

export async function validateBulkInvitations(
  organizationId: string,
  emailList: string[],
  store: SeatReader = db
) {
  try {
    const normalized = emailList.map((email) => email.trim().toLowerCase())
    const uniqueEmails = [...new Set(normalized)]
    const validEmails = uniqueEmails.filter((email) => quickValidateEmail(email).isValid)
    const duplicateEmails = normalized.filter((email, index) => normalized.indexOf(email) !== index)

    const existingMembers = await store
      .select({ userEmail: user.email })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .where(eq(member.organizationId, organizationId))

    const existingEmails = existingMembers.map((m) => m.userEmail)
    const newEmails = validEmails.filter((email) => !existingEmails.includes(email))

    const pendingInvitations = await store
      .select({ email: invitation.email })
      .from(invitation)
      .where(and(eq(invitation.organizationId, organizationId), eq(invitation.status, 'pending')))

    const pendingEmails = pendingInvitations.map((i) => i.email)
    const finalEmailsToInvite = newEmails.filter((email) => !pendingEmails.includes(email))

    const seatsNeeded = finalEmailsToInvite.length
    const validationResult = await validateSeatAvailability(organizationId, seatsNeeded, store)

    return {
      canInviteAll: validationResult.canInvite && finalEmailsToInvite.length > 0,
      validEmails: finalEmailsToInvite,
      duplicateEmails,
      existingMembers: validEmails.filter((email) => existingEmails.includes(email)),
      pendingInvitations: validEmails.filter((email) => pendingEmails.includes(email)),
      seatsNeeded,
      seatsAvailable: validationResult.availableSeats,
      validationResult,
    }
  } catch (error) {
    logger.error('Failed to validate bulk invitations', {
      organizationId,
      emailCount: emailList.length,
      error,
    })

    const validationResult: SeatValidationResult = {
      canInvite: false,
      reason: 'Validation failed',
      currentSeats: 0,
      maxSeats: 0,
      availableSeats: 0,
    }

    return {
      canInviteAll: false,
      validEmails: [],
      duplicateEmails: [],
      existingMembers: [],
      pendingInvitations: [],
      seatsNeeded: 0,
      seatsAvailable: 0,
      validationResult,
    }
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
    const seatInfo = await getOrganizationSeatInfo(organizationId)

    if (!seatInfo) {
      return null
    }

    const memberActivity = await db
      .select({
        userId: member.userId,
        userName: user.name,
        userEmail: user.email,
        role: member.role,
        joinedAt: member.createdAt,
        lastActive: userStats.lastActive,
      })
      .from(member)
      .innerJoin(user, eq(member.userId, user.id))
      .leftJoin(userStats, eq(member.userId, userStats.userId))
      .where(eq(member.organizationId, organizationId))

    const utilizationRate =
      seatInfo.maxSeats > 0 ? (seatInfo.currentSeats / seatInfo.maxSeats) * 100 : 0

    const recentlyActive = memberActivity.filter((memberData) => {
      if (!memberData.lastActive) return false
      const daysSinceActive = (Date.now() - memberData.lastActive.getTime()) / (1000 * 60 * 60 * 24)
      return daysSinceActive <= 30 // Active in last 30 days
    }).length

    return {
      ...seatInfo,
      utilizationRate: Math.round(utilizationRate * 100) / 100,
      activeMembers: recentlyActive,
      inactiveMembers: Math.max(0, seatInfo.memberSeats - recentlyActive),
      memberActivity,
    }
  } catch (error) {
    logger.error('Failed to get organization seat analytics', { organizationId, error })
    return null
  }
}
