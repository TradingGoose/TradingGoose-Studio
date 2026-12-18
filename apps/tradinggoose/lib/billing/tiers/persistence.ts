import type { db } from '@tradinggoose/db'
import { organization, subscription, systemBillingTier, user } from '@tradinggoose/db/schema'
import { and, eq, inArray, or } from 'drizzle-orm'
import type Stripe from 'stripe'
import type { SubscriptionRecord } from '@/lib/billing/tiers'

const timestamp = (seconds: number | null) => (seconds == null ? null : new Date(seconds * 1000))

export async function syncSubscriptionBillingTierFromStripeSubscription(
  record: Pick<
    SubscriptionRecord,
    'id' | 'referenceId' | 'referenceType' | 'stripeCustomerId' | 'stripeSubscriptionId'
  >,
  remote: Stripe.Subscription,
  store: Pick<typeof db, 'select' | 'update'>,
  source: 'creation' | 'renewal' | 'deletion' | 'update'
) {
  const recurring = remote.items.data.filter((item) => item.price.recurring)
  const prices = recurring.map((item) => item.price.id)
  if (!prices.length) throw new Error(`Stripe subscription ${remote.id} has no recurring price`)

  const tiers = await store
    .select()
    .from(systemBillingTier)
    .where(
      and(
        inArray(systemBillingTier.status, ['active', 'archived']),
        or(
          inArray(systemBillingTier.stripeMonthlyPriceId, prices),
          inArray(systemBillingTier.stripeYearlyPriceId, prices)
        )
      )
    )
    .limit(2)
  if (tiers.length !== 1)
    throw new Error(`Stripe subscription ${remote.id} matched ${tiers.length} billing tiers`)
  const [tier] = tiers
  const items = recurring.filter(
    ({ price }) => price.id === tier.stripeMonthlyPriceId || price.id === tier.stripeYearlyPriceId
  )
  if (items.length !== 1)
    throw new Error(`Stripe subscription ${remote.id} must have one tier price item`)

  // Cancellation can be redelivered after Customer replacement or organization deletion.
  let expectedCustomer = record.stripeCustomerId
  if (source === 'deletion') {
    if (record.referenceType !== tier.ownerType || record.stripeSubscriptionId !== remote.id)
      throw new Error('Cancellation does not match the original subscription')
  } else {
    const team = tier.ownerType === 'organization'
    const owner = team ? organization : user
    const [reference] = await store
      .select({ stripeCustomerId: owner.stripeCustomerId })
      .from(owner)
      .where(eq(owner.id, record.referenceId))
      .limit(1)
    if (!reference)
      throw new Error(
        `Subscription ${record.id} does not reference ${team ? 'an organization' : 'a user'}`
      )
    expectedCustomer = reference.stripeCustomerId
  }
  const stripeCustomerId =
    typeof remote.customer === 'string' ? remote.customer : remote.customer.id
  if (!stripeCustomerId || stripeCustomerId !== expectedCustomer)
    throw new Error('Subscription Customer does not match native canonical Customer')

  const [item] = items
  const changes = {
    billingTierId: tier.id,
    referenceType: tier.ownerType,
    stripeCustomerId,
    ...((source === 'creation' || source === 'renewal') && {
      plan: tier.id,
      status: remote.status,
      seats: item.quantity ?? 1,
      periodStart: timestamp(item.current_period_start),
      periodEnd: timestamp(item.current_period_end),
      billingInterval: item.price.recurring!.interval,
      trialStart: timestamp(remote.trial_start),
      trialEnd: timestamp(remote.trial_end),
      cancelAtPeriodEnd: remote.cancel_at_period_end,
      cancelAt: timestamp(remote.cancel_at),
      canceledAt: timestamp(remote.canceled_at),
      endedAt: timestamp(remote.ended_at),
      stripeScheduleId:
        typeof remote.schedule === 'string' ? remote.schedule : (remote.schedule?.id ?? null),
    }),
  }
  await store.update(subscription).set(changes).where(eq(subscription.id, record.id))
  return { ...changes, tier }
}
