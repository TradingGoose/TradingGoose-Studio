import type { db } from '@tradinggoose/db'
import { organization, subscription, systemBillingTier, user } from '@tradinggoose/db/schema'
import { and, eq, inArray, or } from 'drizzle-orm'
import type Stripe from 'stripe'
import { stripeId } from '@/lib/billing/subscriptions/utils'
import type { SubscriptionRecord } from '@/lib/billing/tiers'

const timestamp = (seconds: number | null) => (seconds == null ? null : new Date(seconds * 1000))

export async function syncSubscriptionBillingTierFromStripeSubscription(
  record: Pick<
    SubscriptionRecord,
    'id' | 'referenceId' | 'referenceType' | 'stripeCustomerId' | 'stripeSubscriptionId'
  >,
  remote: Stripe.Subscription,
  store: Pick<typeof db, 'select' | 'update'>,
  source: 'creation' | 'deletion' | 'update'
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

  const changes = {
    billingTierId: tier.id,
    referenceType: tier.ownerType,
    stripeCustomerId,
    // Better Auth persists the plan, seats and period on creation, but omits cancellation fields.
    ...(source === 'creation' && {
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
