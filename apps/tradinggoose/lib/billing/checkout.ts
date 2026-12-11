import { db } from '@tradinggoose/db'
import { organization, subscription, user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import { authorizeSubscriptionReference } from '@/lib/billing/authorization'
import { getActiveSubscriptionForReference } from '@/lib/billing/core/subscription'
import { hasPrivateBillingTierAccess } from '@/lib/billing/private-tier-access'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getStoredStripeUserCustomerId } from '@/lib/billing/stripe-customers'
import { ensurePlanChangePortalConfiguration } from '@/lib/billing/stripe-portal'
import { BILLING_ACTIVE_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import { type BillingTierRecord, getBillingTierById } from '@/lib/billing/tiers'
import { getOccupiedSeatCount } from '@/lib/billing/validation/seat-management'

async function reconcileOpenCheckout(
  request: Request,
  tier: BillingTierRecord,
  body: Record<string, unknown>,
  referenceId: string,
  canReuse: boolean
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
  let reusable: Stripe.Checkout.Session | undefined
  for await (const session of stripe.checkout.sessions.list({
    customer: owner.stripeCustomerId,
    status: 'open',
    limit: 100,
    expand: ['data.line_items'],
  })) {
    if (
      session.mode !== 'subscription' ||
      session.metadata?.referenceId !== referenceId ||
      !nativeIds.has(session.metadata?.subscriptionId ?? '')
    )
      continue
    const items = session.line_items?.data
    const matches =
      canReuse &&
      !reusable &&
      session.url &&
      items?.length === 1 &&
      items[0].price?.id === price &&
      items[0].quantity === (body.seats ?? 1) &&
      session.success_url &&
      new URL(session.success_url).searchParams.get('callbackURL') === (body.successUrl ?? '/') &&
      session.cancel_url === new URL(String(body.cancelUrl ?? '/'), request.url).href
    if (matches) reusable = session
    else await stripe.checkout.sessions.expire(session.id)
  }
  if (reusable) return Response.json({ ...reusable, redirect: !body.disableRedirect })
}

export async function prepareSubscriptionUpgrade(
  request: Request,
  body: Record<string, unknown>,
  userId: string | undefined
): Promise<Record<string, unknown> | Response> {
  let preparedBody = { ...body }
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

  preparedBody.customerType = tier.ownerType === 'organization' ? 'organization' : 'user'

  if (!referenceId) {
    return Response.json({ error: 'Billing subject does not match the tier' }, { status: 403 })
  }

  const canManageReference = await authorizeSubscriptionReference(userId, {
    referenceType: tier.ownerType,
    referenceId,
  })
  if (!canManageReference) {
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

  const existingSubscription = await getActiveSubscriptionForReference({
    referenceType: tier.ownerType,
    referenceId,
  })
  if (
    requestedSubscriptionId &&
    requestedSubscriptionId !== existingSubscription?.stripeSubscriptionId
  ) {
    return Response.json(
      { error: 'Subscription does not match the billing subject' },
      { status: 403 }
    )
  }
  const activeStripeSubscriptionId =
    existingSubscription?.stripeSubscriptionId &&
    BILLING_ACTIVE_SUBSCRIPTION_STATUSES.includes(
      existingSubscription.status as (typeof BILLING_ACTIVE_SUBSCRIPTION_STATUSES)[number]
    )
      ? existingSubscription.stripeSubscriptionId
      : null
  if (existingSubscription?.stripeSubscriptionId && !activeStripeSubscriptionId) {
    return Response.json(
      { error: 'Resolve the current subscription before changing plans' },
      { status: 409 }
    )
  }
  if (activeStripeSubscriptionId) {
    if (
      tier.ownerType === 'user' &&
      existingSubscription?.stripeCustomerId !== (await getStoredStripeUserCustomerId(userId))
    ) {
      return Response.json(
        { error: 'Subscription billing customer does not match user' },
        { status: 403 }
      )
    }
    preparedBody = { ...preparedBody, subscriptionId: activeStripeSubscriptionId }
  }
  if (tier.ownerType === 'organization') {
    if (!Number.isSafeInteger(requestedSeats) || requestedSeats === null || requestedSeats < 1) {
      return Response.json({ error: 'Organization seat count is required' }, { status: 400 })
    }

    const occupiedSeats = await getOccupiedSeatCount(referenceId)
    const tierMinimumSeats = Math.max(tier.seatCount ?? 1, 1)
    const currentTierLicensedSeats =
      existingSubscription?.tier.id === tier.id
        ? Math.max(existingSubscription.seats ?? existingSubscription.tier.seatCount ?? 1, 1)
        : 0
    const authorizedSeats = Math.max(
      requestedSeats,
      tierMinimumSeats,
      occupiedSeats,
      currentTierLicensedSeats
    )

    const tierMaximumSeats = tier.seatMode === 'fixed' ? tierMinimumSeats : tier.seatMaximum
    if (tierMaximumSeats !== null && authorizedSeats > tierMaximumSeats) {
      return Response.json(
        { error: `Organization plan supports at most ${tierMaximumSeats} seats` },
        { status: 409 }
      )
    }

    if (authorizedSeats !== requestedSeats) {
      preparedBody = { ...preparedBody, seats: authorizedSeats }
    }
  }
  if (activeStripeSubscriptionId) {
    try {
      await ensurePlanChangePortalConfiguration(requireStripeClient())
    } catch {
      return Response.json({ error: 'Stripe Billing Portal is unavailable' }, { status: 503 })
    }
  }
  try {
    const checkout = await reconcileOpenCheckout(
      request,
      tier,
      preparedBody,
      referenceId,
      !activeStripeSubscriptionId
    )
    if (checkout) return checkout
  } catch {
    return Response.json({ error: 'Stripe Checkout is unavailable' }, { status: 503 })
  }

  return preparedBody
}
