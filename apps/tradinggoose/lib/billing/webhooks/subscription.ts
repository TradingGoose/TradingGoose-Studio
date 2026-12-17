import { db } from '@tradinggoose/db'
import { organization, subscription, systemBillingTier } from '@tradinggoose/db/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import {
  ensureDefaultUserSubscription,
  readEffectiveSubscription,
  sendBillingTierWelcomeEmail,
} from '@/lib/billing/core/subscription'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import {
  BILLING_ACTIVE_SUBSCRIPTION_STATUSES,
  BILLING_ENTITLED_SUBSCRIPTION_STATUSES,
  isTerminalSubscription,
  stripeId,
} from '@/lib/billing/subscriptions/utils'
import { createAndFinalizeOverageInvoice } from '@/lib/billing/threshold-billing'
import {
  getSubscriptionUsageAllowanceUsd,
  isOnboardingSubscription,
  type SubscriptionRecord,
  type SubscriptionWithTier,
} from '@/lib/billing/tiers'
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

export class StaleEntitledSubscriptionError extends Error {}

const isEntitled = (status: string | null) =>
  BILLING_ENTITLED_SUBSCRIPTION_STATUSES.some((value) => value === status)

type InitializationContext = {
  establishedId?: string
  effectiveBefore: SubscriptionWithTier | null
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

export async function lockSubscription(tx: UsageTransaction, id: string) {
  const [row] = await tx.select().from(subscription).where(eq(subscription.id, id)).for('update')
  return row
}

async function restorePersonalUsage(record: SubscriptionRecord, tx: UsageTransaction) {
  const restored = await ensureDefaultUserSubscription(record.referenceId, tx, 'cancellation')
  const metadata = record.metadata as UsageMetadata | null
  if (
    restored.id !== record.id &&
    metadata?.usageSubscription?.stripeSubscriptionId === record.stripeSubscriptionId
  ) {
    metadata.usageSubscription = undefined
    await tx.update(subscription).set({ metadata }).where(eq(subscription.id, record.id))
  }
}

// Native activation and the live payer are independent when eligible contracts overlap.
async function reconcileUsage(
  record: SubscriptionRecord,
  tx: UsageTransaction,
  effectiveBefore?: SubscriptionWithTier | null
) {
  const rows = await tx
    .select({ metadata: subscription.metadata })
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, record.referenceType),
        eq(subscription.referenceId, record.referenceId)
      )
    )
    .orderBy(subscription.id)
    .for('update')
  const previous = rows
    .map((row) => (row.metadata as UsageMetadata | null)?.usageSubscription)
    .find(Boolean)
  const next = await readEffectiveSubscription(record, tx)
  if (!next || (record.id !== next.id && previous?.id !== record.id)) return record.metadata
  // A separate onboarding row resumes the remaining grant, never its spent period.
  if (!next.stripeSubscriptionId) {
    if (previous?.stripeSubscriptionId && previous.id === record.id) {
      const metadata = await snapshotSubscriptionUsage(previous, tx)
      await restorePersonalUsage({ ...record, metadata }, tx)
      return metadata
    }
    return record.metadata
  }

  const switched = previous?.stripeSubscriptionId !== next.stripeSubscriptionId
  const active = BILLING_ACTIVE_SUBSCRIPTION_STATUSES.some((status) => status === next.status)
  let metadata = (next.metadata ?? {}) as UsageMetadata
  if (previous && (previous.id !== next.id || usagePeriodKey(previous) !== usagePeriodKey(next)))
    metadata = await switchSubscriptionUsage(previous, next, tx)
  else if (!previous && active) {
    // A missing owner marker alone does not start a new billing period.
    const continuing =
      effectiveBefore?.periodStart &&
      effectiveBefore.id === next.id &&
      effectiveBefore.referenceId === next.referenceId &&
      effectiveBefore.referenceType === next.referenceType &&
      effectiveBefore.stripeCustomerId === next.stripeCustomerId &&
      usagePeriodKey(effectiveBefore) === usagePeriodKey(next)
    if (!continuing) await resetUsageForSubscription(next, tx)
  }

  metadata.usageSubscription = { ...next, metadata: null }
  await tx.update(subscription).set({ metadata }).where(eq(subscription.id, next.id))
  if (switched || active)
    await updateSubscriptionInvoiceBlocking(next, switched ? 'reconcile' : 'recover', tx)
  return next.id === record.id ? metadata : (await lockSubscription(tx, record.id)).metadata
}

function matchesPreparedSubscription(
  row: Pick<SubscriptionRecord, 'id' | 'referenceId'>,
  metadata: Stripe.Metadata | null,
  clientReference?: string | null
) {
  return (
    metadata?.subscriptionId === row.id &&
    (clientReference || metadata.referenceId) === row.referenceId
  )
}

// Better Auth skips the creation callback when a redelivery finds the committed row.
export async function wakeSubscriptionTeam(
  event:
    | Stripe.CustomerSubscriptionCreatedEvent
    | Stripe.CustomerSubscriptionUpdatedEvent
    | Stripe.CheckoutSessionCompletedEvent
) {
  const session = event.type === 'checkout.session.completed' ? event.data.object : null
  const id = session ? session.subscription : event.data.object.id
  const customer = stripeId(event.data.object.customer)
  if (typeof id !== 'string' || !customer || (session && session.mode !== 'subscription')) return
  const [team] = await db
    .select({
      id: subscription.id,
      referenceId: subscription.referenceId,
      customer: organization.stripeCustomerId,
    })
    .from(subscription)
    .innerJoin(organization, eq(organization.id, subscription.referenceId))
    .where(
      and(
        eq(subscription.referenceType, 'organization'),
        eq(subscription.stripeSubscriptionId, id),
        eq(subscription.stripeCustomerId, customer),
        inArray(subscription.status, BILLING_ENTITLED_SUBSCRIPTION_STATUSES)
      )
    )
    .limit(1)
  if (team?.customer !== customer) return
  if (session && !matchesPreparedSubscription(team, session.metadata, session.client_reference_id))
    return
  const { wakePendingOrganizationExecutions } = await import('@/lib/execution/pending-execution')
  await wakePendingOrganizationExecutions(team.referenceId)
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

    const metadata = (native.metadata ?? {}) as UsageMetadata
    const previous = metadata.usageSubscription
    // Welcome history survives a fallback to the default tier. Only the current period owns usage.
    const initializedId = previous?.stripeSubscriptionId ?? metadata.initializedStripeSubscriptionId
    const { stripeSubscription: incoming, event } = input
    const session = event.type === 'checkout.session.completed' ? event.data.object : null
    const current = session
      ? incoming
      : isTerminalSubscription(incoming)
        ? null
        : await requireStripeClient().subscriptions.retrieve(incoming.id)
    if (current && isTerminalSubscription(current)) throw Response.json({ success: true })
    // Native creation omits cancellation fields even when the event matches Stripe.
    const firstCreation = event.type === 'customer.subscription.created' && !initializedId
    if (
      current &&
      !firstCreation &&
      stableStringifyJsonValue(billingContract(current)) !==
        stableStringifyJsonValue(billingContract(incoming))
    ) {
      if (isEntitled(current.status) && stripeId(current.customer) === stripeId(incoming.customer))
        throw new StaleEntitledSubscriptionError('Ignoring stale subscription update')
      throw Response.json({ success: true })
    }
    if (session || (event.type === 'customer.subscription.updated' && !context?.establishedId)) {
      const ids = session ? session.metadata : incoming.metadata
      if (
        (session && session.subscription !== incoming.id) ||
        !matchesPreparedSubscription(native, ids, session?.client_reference_id)
      )
        throw new Error('Native Checkout does not match the prepared subscription')
    } else if (context?.establishedId && context.establishedId !== native.id) {
      throw new Error('Native update does not match the established subscription')
    }
    if (typeof initializedId === 'string' && initializedId !== incoming.id) {
      // Native Checkout reuses the restored row. Its unpaid predecessor owns only retained debt.
      const established = await requireStripeClient().subscriptions.retrieve(initializedId)
      const restored = established.status === 'unpaid' && isOnboardingSubscription(previous ?? null)
      if (!isTerminalSubscription(established) && !restored)
        throw new Error('Native event conflicts with the initialized subscription')
    }
    const synced = await syncSubscriptionBillingTierFromStripeSubscription(
      native,
      current ?? incoming,
      tx,
      firstCreation ? 'creation' : 'update'
    )
    const { tier } = synced
    const record = { ...native, ...synced }
    const activate =
      BILLING_ACTIVE_SUBSCRIPTION_STATUSES.some((status) => status === record.status) &&
      metadata.initializedStripeSubscriptionId !== incoming.id
    if (isEntitled(record.status)) {
      const seats = record.seats ?? 1
      const minimum = tier.ownerType === 'user' ? 1 : Math.max(tier.seatCount ?? 1, 1)
      const maximum =
        tier.ownerType === 'user' || tier.seatMode === 'fixed' ? minimum : tier.seatMaximum
      if (!Number.isSafeInteger(seats) || seats < minimum || (maximum !== null && seats > maximum))
        throw new Error('Native subscription quantity does not satisfy configured tier seats')
      if (
        tier.ownerType === 'organization' &&
        event.type !== 'customer.subscription.updated' &&
        !initializedId
      ) {
        const { occupied } = await getSeatOccupancy(record.referenceId, tx)
        if (seats < occupied) throw new Error('Native subscription has fewer seats than occupied')
      }
    }
    if (activate) {
      metadata.initializedStripeSubscriptionId = incoming.id
      await tx.update(subscription).set({ metadata }).where(eq(subscription.id, record.id))
    }
    const reconciledMetadata = await reconcileUsage(record, tx, context?.effectiveBefore)
    return async () => {
      if (activate)
        await sendBillingTierWelcomeEmail(record).catch((error) =>
          logger.warn('Subscription welcome email failed', { subscriptionId: record.id, error })
        )
      if (initializedId === incoming.id)
        await settleChangedPeriods({ ...record, metadata: reconciledMetadata })
    }
  }
  if (context) {
    context.afterCommit(await initialize(context.transaction))
  } else {
    const send = await db.transaction(async (tx) => {
      await lockSubscriptionCatalog(tx)
      await lockOrganizationBillingAccount(input.stripeSubscription.customer, tx)
      return initialize(tx)
    })
    await send()
  }
}

// A changed billing anchor can close usage before its scheduled renewal invoice.
export async function settleChangedPeriods(current: SubscriptionWithTier) {
  if (!current.periodStart || !current.stripeSubscriptionId) return
  const start = new Date(current.periodStart).getTime()
  const metadata = current.metadata as UsageMetadata | null
  const periods = Object.values(metadata?.usageSettlements ?? {}).filter(
    ({ subscription: sub, settled }) =>
      !settled &&
      sub.stripeSubscriptionId === current.stripeSubscriptionId &&
      sub.periodStart &&
      new Date(sub.periodStart).getTime() < start &&
      (!sub.periodEnd || new Date(sub.periodEnd).getTime() !== start)
  )
  await settleUsagePeriods(
    periods.map((period) => period.subscription),
    'overage_billing'
  )
}

export async function settleUsagePeriods(
  periods: SubscriptionWithTier[],
  type?: 'overage_billing'
) {
  // Each period commits independently. Keep the first failure retryable after trying the rest.
  let failure: unknown
  for (const sub of periods)
    try {
      await handleSubscriptionDeleted(sub, type)
    } catch (error) {
      failure ??= error
    }
  if (failure) throw failure
}

export async function retryRetainedUsage(metadata: unknown) {
  for (const [key, period] of Object.entries((metadata as UsageMetadata).usageSettlements ?? {})) {
    if (period.settled) continue
    try {
      await db.transaction(async (tx) => {
        // A scope edit can restore this balance to the live ledger before cleanup gets the lock.
        const row = await lockSubscription(tx, period.subscription.id)
        const retained = (row?.metadata as UsageMetadata | null)?.usageSettlements?.[key]
        if (retained && !retained.settled)
          await handleSubscriptionDeleted(retained.subscription, 'final_overage_billing', tx)
      })
    } catch (error) {
      logger.error('Retained usage settlement pending', { key, error })
    }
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
    const unbilled = totalOverage > receipt.billedOverage
    // A smaller pool may already have crossed the threshold in this same period.
    const { tier } = sub
    const minimumAllowance = getSubscriptionUsageAllowanceUsd({ tier, seats: tier.seatCount })
    const possibleInvoice =
      !receipt.invoiceId &&
      tier.usageScope === 'pooled' &&
      receipt.currentPeriodCost - minimumAllowance > receipt.billedOverage
    if (unbilled || possibleInvoice) {
      const stripe = requireStripeClient()
      const customerId = sub.stripeCustomerId
      if (!customerId) throw new Error('Original subscription Customer is missing')
      const period = usagePeriodKey(sub)
      const totalCents = Math.round(totalOverage * 100)
      const previousCents = Math.round(receipt.billedOverage * 100)
      const { invoiceId, billedCents } = await createAndFinalizeOverageInvoice(stripe, {
        customerId,
        stripeSubscriptionId: sub.stripeSubscriptionId!,
        totalCents,
        billedCents: previousCents,
        invoiceId: receipt.invoiceId,
        description: `Final overage charges for ${sub.tier.displayName}`,
        itemDescription: 'Final usage overage',
        metadata: { type, subscriptionId: sub.stripeSubscriptionId!, billingPeriod: period },
      })
      if (invoiceId) receipt.invoiceId = invoiceId
      if (unbilled || billedCents > previousCents)
        receipt.billedOverage = billedCents === totalCents ? totalOverage : billedCents / 100
    }
    receipt.settled = true
    const captured = metadata.usageSubscription
    if (captured && usagePeriodKey(captured) === usagePeriodKey(sub)) {
      const owner = await readEffectiveSubscription(sub, tx)
      if (
        !owner ||
        (type === 'overage_billing' && owner.stripeSubscriptionId === sub.stripeSubscriptionId)
      )
        await resetUsageForSubscription(sub, tx, receipt)
      // Personal restoration needs the outgoing identity even if a read beats the callback.
      if (!owner && sub.referenceType === 'organization') metadata.usageSubscription = undefined
    }
    await tx.update(subscription).set({ metadata }).where(eq(subscription.id, sub.id))
  }
  if (transaction) await settle(transaction)
  else await db.transaction(settle)
}

export async function handleStripeSubscriptionDeleted(
  remote: Stripe.Subscription,
  tx: UsageTransaction
) {
  const [current] = await tx
    .select()
    .from(subscription)
    .where(eq(subscription.stripeSubscriptionId, remote.id))
    .for('update')
  const captured = (current?.metadata as UsageMetadata | null)?.usageSubscription
  if (captured?.stripeSubscriptionId === remote.id) {
    await snapshotSubscriptionUsage(captured, tx)
    await reconcileUsage(current, tx)
  }

  // Final charges must remain retryable without rolling back native cancellation or handover.
  return async () => {
    try {
      if (current)
        await db.transaction(async (tx) => {
          const row = await lockSubscription(tx, current.id)
          if (row?.stripeSubscriptionId === remote.id)
            await syncSubscriptionBillingTierFromStripeSubscription(row, remote, tx, 'deletion')
        })
      await settleUsagePeriods(await getSubscriptionUsagePeriods(remote.id))
    } finally {
      if (current?.referenceType === 'user')
        await db.transaction(async (tx) => {
          const row = await lockSubscription(tx, current.id)
          if (row?.stripeSubscriptionId === remote.id) await restorePersonalUsage(row, tx)
        })
    }
  }
}
