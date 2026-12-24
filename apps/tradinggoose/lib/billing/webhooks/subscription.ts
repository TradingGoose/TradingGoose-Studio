import { member, subscription } from '@tradinggoose/db/schema'
import { count, eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import {
  ensureDefaultUserSubscription,
  getOrganizationBillingLedger,
  lockBillingAccount,
  readEntitledSubscriptions,
  selectUsageOwner,
  sendBillingTierWelcomeEmail,
} from '@/lib/billing/core/subscription'
import {
  isActiveOrTrialing,
  isEntitled,
  isTerminalSubscription,
  retrieveSubscription,
  stripeId,
} from '@/lib/billing/subscriptions/utils'
import {
  type BillingReference,
  type SubscriptionWithTier,
  selectEffectiveSubscription,
} from '@/lib/billing/tiers'
import {
  subscriptionTierItem,
  syncSubscriptionBillingTierFromStripeSubscription,
} from '@/lib/billing/tiers/persistence'
import {
  billOverage,
  closeUsagePeriod,
  lockUsageSubscription,
  resetUsageForSubscription,
  retryPeriodCollection,
  type UsageMetadata,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeSubscriptionWebhooks')

// The signed update identifies a roster write even if its local transaction rolled back.
const seatKey = (id: string) => `members:${id}:`

export function isRosterUpdate(event: Stripe.Event) {
  return (
    event.type === 'customer.subscription.updated' &&
    event.request?.idempotency_key?.startsWith(seatKey(event.data.object.id))
  )
}

export async function syncOrganizationSeats(
  { tx, client }: Pick<SubscriptionDelivery, 'tx' | 'client'>,
  sub: SubscriptionWithTier,
  metadata: UsageMetadata,
  eventId?: string,
  verified?: Stripe.Subscription
) {
  metadata.pendingSeatSync = true
  if (!sub.stripeSubscriptionId || !isActiveOrTrialing(sub.status)) return { metadata }
  const remote =
    verified?.id === sub.stripeSubscriptionId
      ? verified
      : await retrieveSubscription(client, sub.stripeSubscriptionId, sub.stripeCustomerId)
  if (!isActiveOrTrialing(remote.status)) return { metadata }
  const item = subscriptionTierItem(remote, sub.tier)
  const [{ count: quantity }] = await tx
    .select({ count: count() })
    .from(member)
    .where(eq(member.organizationId, sub.referenceId))
  if (item.quantity !== quantity) {
    const items = [{ id: item.id, quantity }]
    const idempotencyKey = seatKey(remote.id) + crypto.randomUUID()
    await client.subscriptions.update(
      remote.id,
      { items, proration_behavior: 'create_prorations' },
      { idempotencyKey }
    )
  }
  metadata.pendingSeatSync = undefined
  if (eventId) metadata.seatSyncEventId = eventId
  if (metadata.usageSubscription) metadata.usageSubscription.seats = quantity
  return { metadata, seats: quantity }
}

function sharesUsagePeriod(
  previous: SubscriptionWithTier,
  next: SubscriptionWithTier,
  entitled: SubscriptionWithTier[],
  before: SubscriptionDelivery['updateTarget']
) {
  const { periodStart, periodEnd } = next
  if (!previous.periodStart || !previous.periodEnd || !periodStart || !periodEnd) return false
  const activeStart = new Date(previous.periodStart)
  if (activeStart >= periodEnd || new Date(previous.periodEnd) <= periodStart) return false
  if (
    periodStart <= activeStart ||
    before?.id !== next.id ||
    !before.periodStart ||
    before.periodStart >= periodStart
  )
    return true

  // The first renewal closes the old balance. Later siblings join the fresh one even
  // if they never owned usage. Check the preceding native windows, not all history.
  return entitled.some((sub) => {
    if (
      sub.stripeCustomerId !== next.stripeCustomerId ||
      sub.tier.usageScope !== next.tier.usageScope
    )
      return false
    const key = usagePeriodKey(
      sub.id === next.id ? { ...sub, periodStart: before.periodStart } : sub
    )
    const receipt = (sub.metadata as UsageMetadata | null)?.usageSettlements?.[key]
    return (
      receipt?.closedBy &&
      receipt.subscription.periodEnd &&
      new Date(receipt.subscription.periodEnd) >= periodStart
    )
  })
}

async function reconcileUsage(
  record: SubscriptionWithTier,
  delivery: SubscriptionDelivery,
  event: Stripe.Event,
  verified?: Stripe.Subscription
) {
  const { tx } = delivery
  const entitled = await readEntitledSubscriptions(record, tx)
  const next = selectEffectiveSubscription(entitled)
  const [owner] = await selectUsageOwner(record, tx).for('update', { noWait: true })
  const prior = owner?.metadata as UsageMetadata | undefined
  const previous = prior?.usageSubscription
  if (next?.id !== record.id && previous?.id !== record.id) {
    // A billing read can restore the default and close this period before cancellation arrives.
    if (record.status === 'canceled') {
      const receipts = (record.metadata as UsageMetadata | null)?.usageSettlements
      return receipts?.[usagePeriodKey(record)]?.subscription
    }
    return
  }

  if (!next?.stripeSubscriptionId) {
    if (record.referenceType === 'user') {
      if (!next || previous?.stripeSubscriptionId)
        await ensureDefaultUserSubscription(record.referenceId, tx, event.id)
    } else if (previous) await closeUsagePeriod(previous, tx, event.id)
    return previous
  }

  let ended: SubscriptionWithTier | undefined
  let metadata = (next.metadata ?? {}) as UsageMetadata
  const key = usagePeriodKey(next)
  const resumed = metadata.usageSettlements?.[key]
  if (previous && usagePeriodKey(previous) !== key) {
    const carry =
      previous.id !== next.id &&
      previous.stripeSubscriptionId &&
      previous.stripeCustomerId === next.stripeCustomerId &&
      previous.tier.usageScope === next.tier.usageScope &&
      (resumed
        ? resumed.sharedPeriod && resumed.sharedPeriod === prior?.sharedPeriod
        : isEntitled(owner.status) &&
          sharesUsagePeriod(previous, next, entitled, delivery.updateTarget))
    const sharedPeriod = carry ? (prior?.sharedPeriod ?? usagePeriodKey(previous)) : undefined
    if (!carry) ended = previous
    const closed = await closeUsagePeriod(previous, tx, event.id, resumed, sharedPeriod)
    if (previous.id === next.id) metadata = closed
    // Closing a shared balance can also finalize an older receipt on the incoming row.
    else if (!sharedPeriod && prior?.sharedPeriod)
      metadata = (await lockUsageSubscription(tx, next.id)).metadata
    metadata.sharedPeriod = sharedPeriod ?? resumed?.sharedPeriod
  } else if (!previous) {
    await resetUsageForSubscription(next, tx, resumed)
    metadata.sharedPeriod = resumed?.sharedPeriod
  }
  if (resumed) delete metadata.usageSettlements![key]
  // A returning contract or scheduled price change may carry a pre-membership quantity.
  const planChanged =
    previous?.id === next.id &&
    (previous.billingTierId !== next.billingTierId ||
      previous.billingInterval !== next.billingInterval)
  metadata.usageSubscription = { ...next, metadata: null }
  const changes =
    next.referenceType === 'organization' &&
    (metadata.pendingSeatSync ||
      resumed ||
      (!previous && metadata.usageSettlements) ||
      next.id !== record.id ||
      planChanged ||
      isRosterUpdate(event))
      ? await syncOrganizationSeats(delivery, next, metadata, event.id, verified)
      : { metadata }
  await tx.update(subscription).set(changes).where(eq(subscription.id, next.id))
  return ended
}

export type SubscriptionDelivery = {
  tx: UsageTransaction
  client: Stripe
  updateTarget?: Pick<SubscriptionWithTier, 'id' | 'periodStart'>
  pending?: Promise<void>
  send?: () => Promise<void>
  nativeError?: Error
  stale?: BillingReference
}

/** Add Studio's local facts to the row written by the verified native event. */
export async function handleSubscriptionChange(
  input: {
    event: Stripe.Event
    subscription: { id: string }
    stripeSubscription: Stripe.Subscription
  },
  delivery: SubscriptionDelivery
) {
  const { tx } = delivery
  const { stripeSubscription: incoming, event } = input
  const customer = stripeId(incoming.customer)
  if (!customer) throw new Error('Missing native subscription Customer')
  await lockBillingAccount(tx, customer)
  const native = await lockUsageSubscription(tx, input.subscription.id)
  const metadata = native.metadata
  if (native.stripeSubscriptionId !== incoming.id)
    throw new Error('Native event does not match the subscription')
  const session = event.type === 'checkout.session.completed' ? event.data.object : null
  if (
    session &&
    (stripeId(session.subscription) !== incoming.id ||
      stripeId(session.customer) !== customer ||
      session.metadata?.subscriptionId !== native.id ||
      (session.client_reference_id || session.metadata.referenceId) !== native.referenceId)
  )
    throw new Error('Checkout does not match the native subscription')
  if (
    event.type === 'customer.subscription.updated' &&
    (!native.billingTierId ||
      (metadata.usageSubscription && !metadata.usageSubscription.stripeSubscriptionId)) &&
    (incoming.metadata.subscriptionId !== native.id ||
      incoming.metadata.referenceId !== native.referenceId)
  )
    throw new Error('Update does not match the native subscription')

  if (session || event.type === 'customer.subscription.updated') {
    // Discard the plugin's duplicate or older write. A committed closeout may still need invoicing.
    const retry = await retryPeriodCollection(tx, native, event.id)
    const currentId = metadata.usageSubscription?.stripeSubscriptionId
    const newer = (period?: SubscriptionWithTier) =>
      period?.stripeSubscriptionId === incoming.id &&
      period.periodStart &&
      native.periodStart &&
      new Date(period.periodStart) > native.periodStart
    if (
      retry ||
      (event.type === 'customer.subscription.updated' && delivery.updateTarget?.id !== native.id) ||
      (currentId && currentId !== incoming.id) ||
      (session && isTerminalSubscription(incoming.status)) ||
      metadata.seatSyncEventId === event.id ||
      newer(metadata.usageSubscription) ||
      Object.values(metadata.usageSettlements ?? {}).some((receipt) => newer(receipt.subscription))
    ) {
      if (retry) delivery.send = retry
      delivery.stale = native
      return
    }
  }

  if (event.type === 'customer.subscription.created') {
    // Dashboard creation may be the first binding even after a newer event has arrived.
    const live = await retrieveSubscription(delivery.client, incoming.id, customer)
    if (isTerminalSubscription(live.status)) {
      delivery.stale = native
      return
    }
    return applySubscriptionSnapshot(native, live, event, delivery)
  }
  await applySubscriptionSnapshot(native, incoming, event, delivery)
}

// Both signed delivery paths have already verified and locked the payer and subscription.
export async function applySubscriptionSnapshot(
  native: Awaited<ReturnType<typeof lockUsageSubscription>>,
  incoming: Stripe.Subscription,
  event: Stripe.Event,
  delivery: SubscriptionDelivery
) {
  const { tx } = delivery
  const { metadata } = native
  const source =
    event.type === 'customer.subscription.deleted'
      ? 'deletion'
      : event.type === 'customer.subscription.created'
        ? 'creation'
        : event.type === 'invoice.paid' || event.type === 'invoice.payment_succeeded'
          ? 'renewal'
          : 'update'
  const synced = await syncSubscriptionBillingTierFromStripeSubscription(
    native,
    incoming,
    tx,
    source
  )
  if (!synced) return
  const record = { ...native, ...synced }
  // Checkout already retrieved the live subscription. Update snapshots can arrive out of order,
  // including changes to price and quantity within the same period and scope.
  let verified = event.type === 'checkout.session.completed' ? incoming : undefined
  if (event.type === 'customer.subscription.updated' && !isTerminalSubscription(incoming.status)) {
    const live = await retrieveSubscription(delivery.client, incoming.id, record.stripeCustomerId)
    const item = subscriptionTierItem(incoming, record.tier)
    const current = live.items.data.find(({ id }) => id === item.id)
    if (
      live.status !== incoming.status ||
      live.cancel_at_period_end !== incoming.cancel_at_period_end ||
      live.cancel_at !== incoming.cancel_at ||
      stripeId(live.schedule) !== stripeId(incoming.schedule) ||
      current?.price.id !== item.price.id ||
      current.quantity !== item.quantity ||
      current.current_period_start !== item.current_period_start ||
      current.current_period_end !== item.current_period_end
    ) {
      delivery.stale = native
      return
    }
    verified = live
  }
  if (isEntitled(record.status)) {
    const seats = record.seats ?? 1
    if (
      !Number.isSafeInteger(seats) ||
      seats < 1 ||
      (record.referenceType === 'user' && seats !== 1)
    )
      throw new Error('Invalid native subscription quantity')
    if (record.referenceType === 'organization' && !metadata.usageSubscription)
      await getOrganizationBillingLedger(record.referenceId, tx, record.id)
  }
  const welcome =
    isActiveOrTrialing(record.status) && metadata.initializedStripeSubscriptionId !== incoming.id
  if (welcome) {
    metadata.initializedStripeSubscriptionId = incoming.id
    // Checkout snapshots seats before payment. A linked update can activate it first.
    if (
      record.referenceType === 'organization' &&
      (event.type === 'checkout.session.completed' ||
        (event.type === 'customer.subscription.updated' &&
          incoming.metadata.subscriptionId === record.id))
    )
      metadata.pendingSeatSync = true
    await tx.update(subscription).set({ metadata }).where(eq(subscription.id, record.id))
  }
  const ended = await reconcileUsage(record, delivery, event, verified)
  if (!welcome && !ended?.stripeSubscriptionId) return
  delivery.send = async () => {
    if (welcome)
      await sendBillingTierWelcomeEmail(record).catch((error) =>
        logger.warn('Subscription welcome email failed', { subscriptionId: record.id, error })
      )
    if (ended) await billOverage(ended, 'webhook')
  }
}
