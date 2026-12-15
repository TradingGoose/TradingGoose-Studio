import { db } from '@tradinggoose/db'
import { organization, subscription, user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { authorizeSubscriptionReference } from '@/lib/billing/authorization'
import { getActiveSubscriptionForReference } from '@/lib/billing/core/subscription'
import { hasPrivateBillingTierAccess } from '@/lib/billing/private-tier-access'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getStoredStripeUserCustomerId } from '@/lib/billing/stripe-customers'
import { ensurePlanChangePortalConfiguration } from '@/lib/billing/stripe-portal'
import { BILLING_ACTIVE_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import { type BillingTierRecord, getBillingTierById } from '@/lib/billing/tiers'
import { getOccupiedSeatCount } from '@/lib/billing/validation/seat-management'

async function expireOpenCheckouts(
  tier: BillingTierRecord,
  body: Record<string, unknown>,
  referenceId: string
) {
  const price = body.annual ? tier.stripeYearlyPriceId : tier.stripeMonthlyPriceId
  if (!price) return
  const table = tier.ownerType === 'organization' ? organization : user
  const [owner] = await db
    .select({ stripeCustomerId: table.stripeCustomerId })
    .from(table)
    .where(eq(table.id, referenceId))
    .limit(1)
  if (!owner?.stripeCustomerId) return
  const records = await db
    .select({ id: subscription.id })
    .from(subscription)
    .where(eq(subscription.referenceId, referenceId))
  const nativeIds = new Set(records.map((row) => row.id))
  const stripe = requireStripeClient()
  for await (const session of stripe.checkout.sessions.list({
    customer: owner.stripeCustomerId,
    status: 'open',
    limit: 100,
  })) {
    if (
      session.mode !== 'subscription' ||
      session.metadata?.referenceId !== referenceId ||
      !nativeIds.has(session.metadata?.subscriptionId ?? '')
    )
      continue
    try {
      await stripe.checkout.sessions.expire(session.id)
    } catch (error) {
      if ((await stripe.checkout.sessions.retrieve(session.id)).status !== 'expired') throw error
    }
  }
}

export async function prepareSubscriptionUpgrade(
  body: Record<string, unknown>,
  userId: string | undefined
): Promise<Record<string, unknown> | Response> {
  const billingTierId = typeof body.plan === 'string' ? body.plan.trim() : ''
  const referenceId = typeof body.referenceId === 'string' ? body.referenceId.trim() : ''
  const requestedSubscriptionId =
    typeof body.subscriptionId === 'string' ? body.subscriptionId.trim() : ''
  const requestedSeats = typeof body.seats === 'number' ? body.seats : null

  if (!billingTierId) {
    return Response.json({ error: 'Billing tier is required' }, { status: 400 })
  }

  if (!userId) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const tier = await getBillingTierById(billingTierId)
  if (!tier || tier.status !== 'active') {
    return Response.json({ error: 'Billing tier is unavailable' }, { status: 403 })
  }

  const reference = { referenceType: tier.ownerType, referenceId }
  if (!referenceId || !(await authorizeSubscriptionReference(userId, reference))) {
    return Response.json({ error: 'Billing subject does not match the tier' }, { status: 403 })
  }

  if (!tier.isPublic && !(await hasPrivateBillingTierAccess(userId, tier.id))) {
    return Response.json({ error: 'Billing tier is unavailable' }, { status: 403 })
  }

  if (tier.ownerType === 'user' && body.seats !== undefined && body.seats !== 1) {
    return Response.json(
      { error: 'Personal subscriptions require exactly one seat' },
      { status: 400 }
    )
  }

  const preparedBody: Record<string, unknown> = {
    ...body,
    plan: tier.id,
    referenceId,
    customerType: tier.ownerType,
  }
  const existingSubscription = await getActiveSubscriptionForReference(reference)
  if (
    requestedSubscriptionId &&
    requestedSubscriptionId !== existingSubscription?.stripeSubscriptionId
  ) {
    return Response.json(
      { error: 'Subscription does not match the billing subject' },
      { status: 403 }
    )
  }
  if (existingSubscription?.stripeSubscriptionId) {
    if (
      !BILLING_ACTIVE_SUBSCRIPTION_STATUSES.some((status) => status === existingSubscription.status)
    ) {
      return Response.json(
        { error: 'Resolve the current subscription before changing plans' },
        { status: 409 }
      )
    }
    if (
      tier.ownerType === 'user' &&
      existingSubscription.stripeCustomerId !== (await getStoredStripeUserCustomerId(userId))
    ) {
      return Response.json(
        { error: 'Subscription billing customer does not match user' },
        { status: 403 }
      )
    }
    preparedBody.subscriptionId = existingSubscription.stripeSubscriptionId
  }
  if (tier.ownerType === 'organization') {
    if (!Number.isSafeInteger(requestedSeats) || requestedSeats === null || requestedSeats < 1) {
      return Response.json({ error: 'Organization seat count is required' }, { status: 400 })
    }

    const occupiedSeats = await getOccupiedSeatCount(referenceId)
    const tierMinimumSeats = Math.max(tier.seatCount ?? 1, 1)
    // Only the seat-management endpoint may reduce capacity while confirmation is open.
    const authorizedSeats = Math.max(
      requestedSeats,
      tierMinimumSeats,
      occupiedSeats,
      existingSubscription?.seats ?? existingSubscription?.tier.seatCount ?? 1
    )

    const tierMaximumSeats = tier.seatMode === 'fixed' ? tierMinimumSeats : tier.seatMaximum
    if (tierMaximumSeats !== null && authorizedSeats > tierMaximumSeats) {
      return Response.json(
        { error: `Organization plan supports at most ${tierMaximumSeats} seats` },
        { status: 409 }
      )
    }

    preparedBody.seats = authorizedSeats
  }
  if (existingSubscription?.stripeSubscriptionId) {
    try {
      await ensurePlanChangePortalConfiguration(requireStripeClient())
    } catch {
      return Response.json({ error: 'Stripe Billing Portal is unavailable' }, { status: 503 })
    }
  }
  try {
    await expireOpenCheckouts(tier, preparedBody, referenceId)
  } catch {
    return Response.json({ error: 'Stripe Checkout is unavailable' }, { status: 503 })
  }

  return preparedBody
}
