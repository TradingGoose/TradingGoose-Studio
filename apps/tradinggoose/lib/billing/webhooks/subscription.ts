import { db } from '@tradinggoose/db'
import { organization, subscription, systemBillingTier } from '@tradinggoose/db/schema'
import { and, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import {
  ensureDefaultUserSubscription,
  getSubscriptionByStripeSubscriptionId,
  prepareBillingTierWelcomeEmail,
} from '@/lib/billing/core/subscription'
import { decrementGrantedOnboardingAllowanceByCurrentPeriodUsage } from '@/lib/billing/core/usage'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import {
  BILLING_ACTIVE_SUBSCRIPTION_STATUSES,
  BILLING_ENTITLED_SUBSCRIPTION_STATUSES,
} from '@/lib/billing/subscriptions/utils'
import { createAndFinalizeOverageInvoice } from '@/lib/billing/threshold-billing'
import type { SubscriptionWithTier } from '@/lib/billing/tiers'
import { syncSubscriptionBillingTierFromStripeSubscription } from '@/lib/billing/tiers/persistence'
import {
  assertSubscriptionWorkSettled,
  getSubscriptionUsagePeriods,
  settlementOverage,
  snapshotSubscriptionUsage,
  switchSubscriptionUsage,
  type UsageMetadata,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { getSeatOccupancy } from '@/lib/billing/validation/seat-management'
import {
  resetUsageForSubscription,
  updateSubscriptionInvoiceBlocking,
} from '@/lib/billing/webhooks/invoices'
import { stableStringifyJsonValue } from '@/lib/json/stable'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeSubscriptionWebhooks')

function isTerminal({ status }: Stripe.Subscription) {
  return status === 'canceled' || status === 'incomplete_expired'
}

function billingContract(value: Stripe.Subscription) {
  return {
    customer: typeof value.customer === 'string' ? value.customer : value.customer.id,
    subscriptionId: value.metadata.subscriptionId,
    referenceId: value.metadata.referenceId,
    status: value.status,
    cancelAtPeriodEnd: value.cancel_at_period_end,
    trialStart: value.trial_start,
    trialEnd: value.trial_end,
    collectionMethod: value.collection_method,
    daysUntilDue: value.days_until_due,
    items: value.items.data
      .map((item) => ({
        id: item.id,
        price: item.price.id,
        quantity: item.quantity,
        periodStart: item.current_period_start,
        periodEnd: item.current_period_end,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  }
}

type InitializationContext = {
  transaction: UsageTransaction
  afterCommit: (send: () => Promise<void>) => void
}

// LOCK precedes the first snapshot, even when a serializable webhook waits behind a tier edit.
export function lockSubscriptionCatalog(tx: UsageTransaction) {
  return tx.execute(sql`lock table ${systemBillingTier} in share mode`)
}

export async function lockOrganizationBillingAccount(
  customer: Stripe.Subscription['customer'],
  tx: Pick<UsageTransaction, 'select'>
) {
  const customerId = typeof customer === 'string' ? customer : customer.id
  await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.stripeCustomerId, customerId))
    .for('no key update')
}

async function lockSubscription(tx: UsageTransaction, id: string) {
  const [row] = await tx.select().from(subscription).where(eq(subscription.id, id)).for('update')
  return row
}

/** Initialize Studio billing effects for a subscription already persisted by Better Auth. */
export async function handleSubscriptionCreated(
  input: {
    event: Stripe.Event
    subscription: { id: string }
    stripeSubscription: Stripe.Subscription
  },
  context?: InitializationContext
) {
  const initialize = async (tx: UsageTransaction) => {
    const native = await lockSubscription(tx, input.subscription.id)
    if (!native) throw new Error(`Native subscription ${input.subscription.id} does not exist`)

    let metadata = (native.metadata ?? {}) as UsageMetadata
    const initializedId = metadata.initializedStripeSubscriptionId
    const { stripeSubscription: incoming, event } = input
    const initialized = initializedId === incoming.id
    const accountingStatuses = initialized
      ? BILLING_ENTITLED_SUBSCRIPTION_STATUSES
      : BILLING_ACTIVE_SUBSCRIPTION_STATUSES
    const current =
      event.type === 'checkout.session.completed'
        ? incoming
        : isTerminal(incoming)
          ? null
          : await requireStripeClient().subscriptions.retrieve(incoming.id)
    if (current && isTerminal(current)) throw Response.json({ success: true })
    // Updates cannot insert a missing row. Reconcile a delayed first creation before commit.
    const changed =
      current !== null &&
      stableStringifyJsonValue(billingContract(current)) !==
        stableStringifyJsonValue(billingContract(incoming))
    if (changed && (event.type !== 'customer.subscription.created' || initializedId))
      throw Response.json({ success: true })
    if (typeof initializedId === 'string' && !initialized) {
      // Native events update this row before the callback. Preserve its live contract by
      // rejecting the scoped transaction before tier, allowance or notification effects.
      const established = await requireStripeClient().subscriptions.retrieve(initializedId)
      if (!isTerminal(established)) {
        throw new Error('Native event conflicts with the initialized subscription')
      }
    }
    const synced = await syncSubscriptionBillingTierFromStripeSubscription(
      native,
      current ?? incoming,
      tx,
      changed
    )
    const { tier } = synced
    const record = { ...native, ...synced }
    if (!accountingStatuses.some((status) => status === record.status)) return null
    const seats = record.seats ?? 1
    const minimum = tier.ownerType === 'user' ? 1 : Math.max(tier.seatCount ?? 1, 1)
    const maximum =
      tier.ownerType === 'user' || tier.seatMode === 'fixed' ? minimum : tier.seatMaximum
    if (!Number.isSafeInteger(seats) || seats < minimum || (maximum !== null && seats > maximum)) {
      throw new Error('Native subscription quantity does not satisfy configured tier seats')
    }
    if (tier.ownerType === 'organization') {
      const { occupied } = await getSeatOccupancy(record.referenceId, tx)
      if (seats < occupied) throw new Error('Native subscription has fewer seats than occupied')
    }

    const others = and(
      eq(subscription.referenceType, tier.ownerType),
      eq(subscription.referenceId, record.referenceId),
      ne(subscription.id, record.id)
    )
    const lockOutgoing = () =>
      tx
        .select({ metadata: subscription.metadata })
        .from(subscription)
        .where(others)
        .orderBy(subscription.id)
        .for('update')
    const otherActiveSubscriptions = initialized
      ? []
      : await tx
          .select({ id: subscription.id })
          .from(subscription)
          .innerJoin(systemBillingTier, eq(subscription.billingTierId, systemBillingTier.id))
          .where(
            and(
              others,
              inArray(subscription.status, [...BILLING_ACTIVE_SUBSCRIPTION_STATUSES]),
              or(
                eq(systemBillingTier.isDefault, false),
                isNotNull(subscription.stripeSubscriptionId)
              )
            )
          )
    const nextSubscription = { ...record, metadata: null }
    const previous = metadata.usageSubscription
    let personalOutgoing: SubscriptionWithTier | undefined
    if (!initialized && tier.ownerType === 'user' && !otherActiveSubscriptions.length) {
      const outgoing = await lockOutgoing()
      const uncaptured = [{ metadata: record.metadata }, ...outgoing].flatMap((row) => {
        const usage = (row.metadata ?? {}) as UsageMetadata
        const prior = usage.usageSubscription
        return prior && !usage.usageSettlements?.[usagePeriodKey(prior)] ? [prior] : []
      })
      personalOutgoing =
        uncaptured.find((sub) => sub.stripeSubscriptionId) ??
        uncaptured.find((sub) => sub.tier.isDefault)
      if (personalOutgoing && personalOutgoing.id !== record.id)
        await snapshotSubscriptionUsage(personalOutgoing, tx)
    }
    if (
      previous &&
      usagePeriodKey(previous) !== usagePeriodKey(nextSubscription) &&
      (previous.stripeSubscriptionId || otherActiveSubscriptions.length === 0) &&
      (tier.ownerType !== 'user' ||
        initialized ||
        previous.stripeSubscriptionId ||
        personalOutgoing?.id === record.id)
    ) {
      metadata = await switchSubscriptionUsage(previous, nextSubscription, tx)
    }
    metadata = { ...metadata, usageSubscription: nextSubscription }
    if (initialized) {
      await tx.update(subscription).set({ metadata }).where(eq(subscription.id, record.id))
      return () => settleChangedPeriods({ ...record, metadata })
    }

    if (otherActiveSubscriptions.length === 0) {
      if (tier.ownerType === 'user') {
        if (personalOutgoing?.tier.isDefault && !personalOutgoing.stripeSubscriptionId)
          await decrementGrantedOnboardingAllowanceByCurrentPeriodUsage(record.referenceId, tx)
        else if (!previous?.stripeSubscriptionId) await resetUsageForSubscription(record, tx)
      } else {
        const outgoing = await lockOutgoing()
        for (const row of outgoing) {
          const prior = (row.metadata as UsageMetadata | null)?.usageSubscription
          if (prior?.stripeSubscriptionId) await snapshotSubscriptionUsage(prior, tx)
        }
        await resetUsageForSubscription(record, tx)
      }
      await updateSubscriptionInvoiceBlocking(nextSubscription, false, tx)
    }
    const send = await prepareBillingTierWelcomeEmail(record, tx)
    await tx
      .update(subscription)
      .set({ metadata: { ...metadata, initializedStripeSubscriptionId: incoming.id } })
      .where(eq(subscription.id, record.id))
    return async () => {
      logger.info('Initialized native subscription billing', { subscriptionId: record.id })
      await send()
    }
  }
  if (context) {
    const send = await initialize(context.transaction)
    if (send) context.afterCommit(send)
  } else {
    const send = await db.transaction(async (tx) => {
      await lockSubscriptionCatalog(tx)
      await lockOrganizationBillingAccount(input.stripeSubscription.customer, tx)
      return initialize(tx)
    })
    if (send) await send()
  }
}

// A changed billing anchor can close usage before its scheduled renewal invoice.
export async function settleChangedPeriods(current: SubscriptionWithTier) {
  if (!current.periodStart || !current.stripeSubscriptionId) return
  const start = new Date(current.periodStart).getTime()
  const metadata = current.metadata as UsageMetadata | null
  for (const { subscription: sub, settled } of Object.values(metadata?.usageSettlements ?? {})) {
    if (
      !settled &&
      sub.stripeSubscriptionId === current.stripeSubscriptionId &&
      sub.periodStart &&
      new Date(sub.periodStart).getTime() < start &&
      (!sub.periodEnd || new Date(sub.periodEnd).getTime() !== start)
    )
      await handleSubscriptionDeleted(sub, 'overage_billing')
  }
}

export async function handleSubscriptionDeleted(
  sub: SubscriptionWithTier,
  type: 'final_overage_billing' | 'overage_billing' = 'final_overage_billing',
  transaction?: UsageTransaction
) {
  const settle = async (tx: UsageTransaction) => {
    const metadata = await snapshotSubscriptionUsage(sub, tx)
    const receipt = metadata.usageSettlements![usagePeriodKey(sub)]
    if (receipt.settled) return
    receipt.subscription.tier = sub.tier
    await assertSubscriptionWorkSettled(sub, tx)
    const totalOverage = settlementOverage(receipt)
    const amount = Math.max(0, totalOverage - receipt.billedOverage)
    if (amount > 0) {
      const stripe = requireStripeClient()
      const customerId = sub.stripeCustomerId
      if (!customerId) throw new Error('Original subscription Customer is missing')
      const period = usagePeriodKey(sub)
      receipt.invoiceId = await createAndFinalizeOverageInvoice(stripe, {
        customerId,
        stripeSubscriptionId: sub.stripeSubscriptionId!,
        totalCents: Math.round(totalOverage * 100),
        billedCents: Math.round(receipt.billedOverage * 100),
        invoiceId: receipt.invoiceId,
        description: `Final overage charges for ${sub.tier.displayName}`,
        itemDescription: 'Final usage overage',
        metadata: { type, subscriptionId: sub.stripeSubscriptionId!, billingPeriod: period },
      })
      receipt.billedOverage = totalOverage
    }
    receipt.settled = true
    await tx.update(subscription).set({ metadata }).where(eq(subscription.id, sub.id))
    const captured = metadata.usageSubscription
    if (captured && usagePeriodKey(captured) === usagePeriodKey(sub)) {
      const others = await tx
        .select({ id: subscription.id })
        .from(subscription)
        .where(
          and(
            eq(subscription.referenceType, sub.referenceType),
            eq(subscription.referenceId, sub.referenceId),
            ne(subscription.id, sub.id),
            inArray(subscription.status, [...BILLING_ENTITLED_SUBSCRIPTION_STATUSES])
          )
        )
      if (!others.length) await resetUsageForSubscription(sub, tx)
    }
  }
  if (transaction) await settle(transaction)
  else await db.transaction(settle)
}

export async function handleStripeSubscriptionDeleted(event: Stripe.Event) {
  const stripeSubscription = event.data.object as Stripe.Subscription
  const stripeSubscriptionId = stripeSubscription.id

  const resolvedSubscription = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)

  if (resolvedSubscription) {
    await db.transaction(async (tx) => {
      if (resolvedSubscription.referenceType === 'organization')
        await lockOrganizationBillingAccount(stripeSubscription.customer, tx)
      const current = await lockSubscription(tx, resolvedSubscription.id)
      if (current?.stripeSubscriptionId !== stripeSubscriptionId) return
      const captured = (current.metadata as UsageMetadata | null)?.usageSubscription
      if (captured?.stripeSubscriptionId === stripeSubscriptionId)
        await snapshotSubscriptionUsage(captured, tx)
      await tx
        .update(subscription)
        .set({ status: 'canceled', cancelAtPeriodEnd: stripeSubscription.cancel_at_period_end })
        .where(eq(subscription.id, current.id))
    })
  }

  // Final settlement may fail; entitlement restoration must still proceed.
  let settlementError: unknown = null

  try {
    if (resolvedSubscription) {
      await db.transaction(async (tx) => {
        const current = await lockSubscription(tx, resolvedSubscription.id)
        if (current?.stripeSubscriptionId === stripeSubscriptionId)
          await syncSubscriptionBillingTierFromStripeSubscription(current, stripeSubscription, tx)
      })
    }
    for (const sub of await getSubscriptionUsagePeriods(stripeSubscriptionId))
      await handleSubscriptionDeleted(sub)
  } catch (error) {
    settlementError = error
    logger.error('Failed to settle a cancelled subscription', { stripeSubscriptionId, error })
  }

  if (resolvedSubscription?.referenceType === 'user') {
    await db.transaction(async (tx) => {
      const beforeRestore = await lockSubscription(tx, resolvedSubscription.id)
      if (beforeRestore?.stripeSubscriptionId !== stripeSubscriptionId) return
      await ensureDefaultUserSubscription(resolvedSubscription.referenceId, tx, 'cancellation')
    })
  }

  logger.info('Settled deleted Stripe subscription', {
    eventId: event.id,
    subscriptionId: resolvedSubscription?.id,
    referenceType: resolvedSubscription?.referenceType,
    referenceId: resolvedSubscription?.referenceId,
    stripeSubscriptionId,
    settlementFailed: Boolean(settlementError),
  })

  if (settlementError) {
    throw settlementError
  }
}
