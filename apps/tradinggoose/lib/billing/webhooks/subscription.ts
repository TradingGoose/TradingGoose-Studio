import { subscription } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import {
  ensureDefaultUserSubscription,
  getOrganizationBillingLedger,
  lockBillingAccount,
  readEffectiveSubscription,
  selectUsageOwner,
  sendBillingTierWelcomeEmail,
} from '@/lib/billing/core/subscription'
import { isActiveOrTrialing, isEntitled, stripeId } from '@/lib/billing/subscriptions/utils'
import type { SubscriptionWithTier } from '@/lib/billing/tiers'
import { syncSubscriptionBillingTierFromStripeSubscription } from '@/lib/billing/tiers/persistence'
import {
  billOverage,
  closeUsagePeriod,
  lockUsageSubscription,
  resetUsageForSubscription,
  type UsageMetadata,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeSubscriptionWebhooks')

function periodsOverlap(previous: SubscriptionWithTier, next: SubscriptionWithTier) {
  if (!previous.periodStart || !previous.periodEnd || !next.periodStart || !next.periodEnd)
    return false
  // The previous period comes from JSON, the next from timestamp columns.
  return (
    new Date(previous.periodStart) < next.periodEnd &&
    new Date(previous.periodEnd) > next.periodStart
  )
}

async function reconcileUsage(
  record: SubscriptionWithTier,
  tx: UsageTransaction,
  event: Stripe.Event
) {
  const next = await readEffectiveSubscription(record, tx)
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
        await ensureDefaultUserSubscription(record.referenceId, tx, 'cancellation')
    } else if (previous) await closeUsagePeriod(previous, tx)
    return previous
  }

  let ended: SubscriptionWithTier | undefined
  let metadata = (next.metadata ?? {}) as UsageMetadata
  const key = usagePeriodKey(next)
  const resumed = metadata.usageSettlements?.[key]
  if (previous && usagePeriodKey(previous) !== key) {
    // Ranking can change the effective contract without ending the payer's usage period.
    const carry =
      previous.id !== next.id &&
      previous.stripeSubscriptionId &&
      previous.stripeCustomerId === next.stripeCustomerId &&
      previous.tier.usageScope === next.tier.usageScope &&
      (resumed
        ? resumed.sharedPeriod && resumed.sharedPeriod === prior?.sharedPeriod
        : isEntitled(owner.status) && periodsOverlap(previous, next))
    const sharedPeriod = carry ? (prior?.sharedPeriod ?? usagePeriodKey(previous)) : undefined
    if (!carry) ended = previous
    const closed = await closeUsagePeriod(previous, tx, resumed, sharedPeriod)
    if (previous.id === next.id) {
      metadata = closed
      if (previous.stripeSubscriptionId)
        closed.usageSettlements![usagePeriodKey(previous)].closedBy = event.id
    }
    // Closing a shared balance can also finalize an older receipt on the incoming row.
    else if (!sharedPeriod && prior?.sharedPeriod)
      metadata = (await lockUsageSubscription(tx, next.id)).metadata
    metadata.sharedPeriod = sharedPeriod ?? resumed?.sharedPeriod
  } else if (!previous) {
    await resetUsageForSubscription(next, tx, resumed)
  }
  if (resumed) delete metadata.usageSettlements![key]
  metadata.usageSubscription = { ...next, metadata: null }
  await tx.update(subscription).set({ metadata }).where(eq(subscription.id, next.id))
  return ended
}

export function retryPeriodCollection(metadata: UsageMetadata, eventId: string) {
  const closed = Object.values(metadata.usageSettlements ?? {}).find((r) => r.closedBy === eventId)
  if (closed) return () => billOverage(closed.subscription, 'webhook')
}

export type SubscriptionDelivery = {
  tx: UsageTransaction
  syncSeats: (organization: { id: string; stripeCustomerId: string }) => Promise<void>
  pending?: Promise<void>
  send?: () => Promise<void>
  nativeError?: Error
  stale?: boolean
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

  if (event.type === 'customer.subscription.updated') {
    // Discard the plugin's duplicate or older write. A committed closeout may still need invoicing.
    const retry = retryPeriodCollection(metadata, event.id)
    const newer = (period?: SubscriptionWithTier) =>
      period?.stripeSubscriptionId === incoming.id &&
      period.periodStart &&
      native.periodStart &&
      new Date(period.periodStart) > native.periodStart
    if (
      retry ||
      metadata.seatSyncEventId === event.id ||
      newer(metadata.usageSubscription) ||
      Object.values(metadata.usageSettlements ?? {}).some((receipt) => newer(receipt.subscription))
    ) {
      if (retry) delivery.send = retry
      delivery.stale = true
      return
    }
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
  const active = isActiveOrTrialing(record.status)
  const welcome = active && metadata.initializedStripeSubscriptionId !== incoming.id
  const recoverSeats = active && record.referenceType === 'organization' && metadata.pendingSeatSync
  if (recoverSeats) {
    await delivery.syncSeats({ id: record.referenceId, stripeCustomerId: synced.stripeCustomerId })
    metadata.pendingSeatSync = undefined
    metadata.seatSyncEventId = event.id
  }
  if (welcome) metadata.initializedStripeSubscriptionId = incoming.id
  if (welcome || recoverSeats)
    await tx.update(subscription).set({ metadata }).where(eq(subscription.id, record.id))
  const ended = await reconcileUsage(record, tx, event)
  if (!welcome && !ended?.stripeSubscriptionId) return
  delivery.send = async () => {
    if (welcome)
      await sendBillingTierWelcomeEmail(record).catch((error) =>
        logger.warn('Subscription welcome email failed', { subscriptionId: record.id, error })
      )
    if (ended) await billOverage(ended, 'webhook')
  }
}
