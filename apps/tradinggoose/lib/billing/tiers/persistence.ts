import type { db } from '@tradinggoose/db'
import { organization, subscription, systemBillingTier, user } from '@tradinggoose/db/schema'
import { and, eq, inArray, or } from 'drizzle-orm'
import type Stripe from 'stripe'
import { teamPlan } from '@/lib/billing/plans'
import { stripeId } from '@/lib/billing/subscriptions/utils'
import type { BillingTierRecord, SubscriptionRecord } from '@/lib/billing/tiers'

const timestamp = (seconds: number | null) => (seconds == null ? null : new Date(seconds * 1000))

export function subscriptionTierItem(remote: Stripe.Subscription, tier: BillingTierRecord) {
  const items = remote.items.data.filter(
    ({ price }) =>
      price.recurring &&
      (price.id === tier.stripeMonthlyPriceId || price.id === tier.stripeYearlyPriceId)
  )
  if (items.length !== 1)
    throw new Error(`Stripe subscription ${remote.id} must have one tier price item`)
  return items[0]
}

export async function findSubscriptionTiers(
  remote: Stripe.Subscription,
  store: Pick<typeof db, 'select'>
) {
  const prices = remote.items.data.flatMap(({ price }) => (price.recurring ? [price.id] : []))
  if (!prices.length) throw new Error(`Stripe subscription ${remote.id} has no recurring price`)

  return store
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
}

export async function syncSubscriptionBillingTierFromStripeSubscription(
  record: Pick<
    SubscriptionRecord,
    | 'id'
    | 'referenceId'
    | 'referenceType'
    | 'stripeCustomerId'
    | 'stripeSubscriptionId'
    | 'periodEnd'
  >,
  remote: Stripe.Subscription,
  store: Pick<typeof db, 'select' | 'update'>,
  source: 'creation' | 'deletion' | 'update' | 'renewal'
) {
  const tiers = await findSubscriptionTiers(remote, store)
  if (tiers.length !== 1)
    throw new Error(`Stripe subscription ${remote.id} matched ${tiers.length} billing tiers`)
  const [tier] = tiers
  const item = subscriptionTierItem(remote, tier)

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
  const stripeCustomerId = stripeId(remote.customer)
  if (!stripeCustomerId || stripeCustomerId !== expectedCustomer)
    throw new Error('Subscription Customer does not match native canonical Customer')

  const renewal = source === 'renewal'
  if (renewal) {
    if (!record.periodEnd || item.current_period_start * 1000 < record.periodEnd.getTime()) return
    if (!(item.current_period_end > item.current_period_start))
      throw new Error('Invalid renewal period')
  }
  const changes = {
    billingTierId: tier.id,
    referenceType: tier.ownerType,
    stripeCustomerId,
    // First binding and invoice-first renewal use the retrieved subscription's current terms.
    ...((renewal || source === 'creation') && {
      periodStart: timestamp(item.current_period_start),
      periodEnd: timestamp(item.current_period_end),
      seats: item.quantity ?? 1,
      status: remote.status,
      billingInterval: item.price.recurring!.interval,
      plan:
        tier.ownerType === 'organization'
          ? teamPlan(tier, item.price.id === tier.stripeYearlyPriceId).name
          : tier.id,
    }),
    ...(source === 'creation' && {
      trialStart: timestamp(remote.trial_start),
      trialEnd: timestamp(remote.trial_end),
      cancelAtPeriodEnd: remote.cancel_at_period_end,
      cancelAt: timestamp(remote.cancel_at),
      canceledAt: timestamp(remote.canceled_at),
      endedAt: timestamp(remote.ended_at),
      stripeScheduleId: stripeId(remote.schedule) ?? null,
    }),
  }
  await store.update(subscription).set(changes).where(eq(subscription.id, record.id))
  return { ...changes, tier }
}
