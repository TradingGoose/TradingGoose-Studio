import { db } from '@tradinggoose/db'
import { organization, subscription, userStats } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import {
  ensureDefaultUserSubscription,
  getOrganizationBillingLedger,
  readEffectiveSubscription,
  selectUsageOwner,
  sendBillingTierWelcomeEmail,
} from '@/lib/billing/core/subscription'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import {
  BILLING_ACTIVE_SUBSCRIPTION_STATUSES,
  BILLING_ENTITLED_SUBSCRIPTION_STATUSES,
  isTerminalSubscription,
  stripeId,
} from '@/lib/billing/subscriptions/utils'
import { getSettlementAmounts } from '@/lib/billing/threshold-billing'
import {
  isOnboardingSubscription,
  type SubscriptionRecord,
  type SubscriptionWithTier,
} from '@/lib/billing/tiers'
import { syncSubscriptionBillingTierFromStripeSubscription } from '@/lib/billing/tiers/persistence'
import {
  closeUsagePeriod,
  getSubscriptionUsagePeriods,
  ledgerBilledOverage,
  resetUsageForSubscription,
  settleUsagePeriods,
  snapshotSubscriptionUsage,
  type UsageMetadata,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { getSeatOccupancy } from '@/lib/billing/validation/seat-management'
import { updateSubscriptionInvoiceBlocking } from '@/lib/billing/webhooks/invoices'
import { stableStringifyJsonValue } from '@/lib/json/stable'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeSubscriptionWebhooks')

function billingContract(value: Stripe.Subscription) {
  return {
    customer: typeof value.customer === 'string' ? value.customer : value.customer.id,
    subscriptionId: value.metadata.subscriptionId,
    referenceId: value.metadata.referenceId,
    status: value.status,
    schedule: stripeId(value.schedule),
    cancelAtPeriodEnd: value.cancel_at_period_end,
    cancelAt: value.cancel_at,
    canceledAt: value.canceled_at,
    endedAt: value.ended_at,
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

const isEntitled = (status: string | null) =>
  BILLING_ENTITLED_SUBSCRIPTION_STATUSES.some((value) => value === status)

type InitializationContext = {
  established?: Pick<SubscriptionRecord, 'id' | 'seats'>
  transaction: UsageTransaction
  afterCommit: (send: () => Promise<void>) => void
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

async function reconcileUsage(record: SubscriptionRecord, tx: UsageTransaction) {
  const next = await readEffectiveSubscription(record, tx)
  if (!next) return record.metadata
  const [owner] = await selectUsageOwner(record, tx).for('update')
  const prior = owner?.metadata as UsageMetadata | undefined
  const previous = prior?.usageSubscription
  if (record.id !== next.id && previous?.id !== record.id) return record.metadata
  // A separate onboarding row resumes the remaining grant, never its spent period.
  if (!next.stripeSubscriptionId) {
    if (previous?.stripeSubscriptionId && previous.id === record.id) {
      const metadata = await snapshotSubscriptionUsage(previous, tx)
      await ensureDefaultUserSubscription(record.referenceId, tx, 'cancellation')
      return metadata
    }
    return record.metadata
  }

  const switched = previous?.stripeSubscriptionId !== next.stripeSubscriptionId
  const active = BILLING_ACTIVE_SUBSCRIPTION_STATUSES.some((status) => status === next.status)
  let metadata = (next.metadata ?? {}) as UsageMetadata
  const key = usagePeriodKey(next)
  if (previous && usagePeriodKey(previous) !== key) {
    const returning = metadata.usageSettlements?.[key]
    // A Price change can revisit the other scope without moving the billing anchor.
    const resumed =
      previous.id === next.id && usagePeriodKey({ ...previous, tier: next.tier }) === key
        ? returning
        : undefined
    // A returning period still shares the account ledger when the higher-ranked contract ends.
    const carry =
      previous.id !== next.id &&
      previous.stripeSubscriptionId &&
      previous.stripeCustomerId === next.stripeCustomerId &&
      previous.tier.usageScope === next.tier.usageScope &&
      (isEntitled(owner.status) || !!returning)
    const closed = carry
      ? await snapshotSubscriptionUsage(previous, tx)
      : await closeUsagePeriod(previous, tx, resumed)
    if (previous.id === next.id) metadata = closed
    else {
      closed.usageSubscription = undefined
      await tx
        .update(subscription)
        .set({ metadata: closed })
        .where(eq(subscription.id, previous.id))
    }
    // Payment recovery can return a personal grant to the same interrupted paid period.
    if (returning && isOnboardingSubscription(previous)) {
      await tx
        .update(userStats)
        .set({
          currentPeriodCost: String(returning.currentPeriodCost),
          currentPeriodCopilotCost: String(returning.currentPeriodCopilotCost),
          billedOverageThisPeriod: String(returning.billedOverage),
        })
        .where(eq(userStats.userId, next.referenceId))
    } else if (resumed) {
      metadata.usageOpening = resumed.opening
    } else if (carry || returning) {
      const shared = carry ? closed.usageSettlements![usagePeriodKey(previous)] : undefined
      metadata.usageOpening = {
        cost: shared?.currentPeriodCost ?? 0,
        members: Object.fromEntries(
          Object.entries(shared?.memberCosts ?? {}).map(([id, cost]) => [
            id,
            cost.currentPeriodCost,
          ])
        ),
        overage: returning ? getSettlementAmounts(returning).currentOverage : 0,
        billedOffset: (returning?.billedOverage ?? 0) - ledgerBilledOverage(shared),
      }
    }
    if (returning) delete metadata.usageSettlements![key]
  } else if (!previous && active) {
    await resetUsageForSubscription(next, tx)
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

function validateSeatQuantity(record: SubscriptionWithTier, purchased: boolean) {
  const { tier } = record
  const seats = record.seats ?? 1
  const minimum = Math.max(tier.seatCount ?? 1, 1)
  const maximum = tier.seatMode === 'fixed' ? minimum : tier.seatMaximum
  if (
    !Number.isSafeInteger(seats) ||
    seats < 1 ||
    (tier.ownerType === 'user'
      ? seats !== 1
      : !purchased && (seats < minimum || (maximum !== null && seats > maximum)))
  )
    throw new Error('Native subscription quantity does not satisfy configured tier seats')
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
      throw Response.json({ success: true })
    }
    const prepared = matchesPreparedSubscription(
      native,
      session ? session.metadata : incoming.metadata,
      session?.client_reference_id
    )
    if (session || (event.type === 'customer.subscription.updated' && !context?.established)) {
      if ((session && session.subscription !== incoming.id) || !prepared)
        throw new Error('Native Checkout does not match the prepared subscription')
    } else if (context?.established && context.established.id !== native.id) {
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
      // Checkout, portal changes and committed seat purchases predate the current catalog.
      const purchased =
        !!session ||
        (previous?.stripeSubscriptionId === incoming.id
          ? previous.billingTierId !== tier.id || context?.established?.seats === seats
          : prepared)
      validateSeatQuantity(record, purchased)
      if (
        tier.ownerType === 'organization' &&
        event.type !== 'customer.subscription.updated' &&
        !initializedId
      ) {
        const { occupied } = await getSeatOccupancy(record.referenceId, tx)
        if (seats < occupied) throw new Error('Native subscription has fewer seats than occupied')
      }
      if (tier.ownerType === 'organization' && !previous)
        await getOrganizationBillingLedger(record.referenceId, tx, record.id)
    }
    if (activate) {
      metadata.initializedStripeSubscriptionId = incoming.id
      await tx.update(subscription).set({ metadata }).where(eq(subscription.id, record.id))
    }
    const reconciledMetadata = await reconcileUsage(record, tx)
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
      await lockOrganizationBillingAccount(input.stripeSubscription.customer, tx)
      return initialize(tx)
    })
    await send()
  }
}

export async function settleRenewal(period: SubscriptionWithTier) {
  const { stripeSubscriptionId: stripeId, stripeCustomerId: customerId, periodEnd } = period
  if (!stripeId || !customerId || !periodEnd) return
  const boundary = new Date(periodEnd).getTime()
  const endsHere = (sub: SubscriptionWithTier) =>
    sub.stripeSubscriptionId === stripeId &&
    sub.stripeCustomerId === customerId &&
    sub.periodEnd &&
    new Date(sub.periodEnd).getTime() === boundary
  const closed = (metadata: UsageMetadata | null) =>
    Object.values(metadata?.usageSettlements ?? {})
      .map(({ subscription }) => subscription)
      .filter(endsHere)

  // An invoice can arrive before Better Auth advances the native subscription.
  const closing = await db.transaction(async (tx) => {
    if (period.referenceType === 'organization')
      await lockOrganizationBillingAccount(customerId, tx)
    const row = await lockSubscription(tx, period.id)
    const metadata = row?.metadata as UsageMetadata | null
    const live = metadata?.usageSubscription
    if (
      !live ||
      !endsHere(live) ||
      !isEntitled(row.status) ||
      row.stripeSubscriptionId !== stripeId ||
      row.stripeCustomerId !== customerId ||
      row.periodEnd?.getTime() !== boundary
    )
      return closed(metadata)

    const remote = await requireStripeClient().subscriptions.retrieve(stripeId)
    const synced = await syncSubscriptionBillingTierFromStripeSubscription(
      row,
      remote,
      tx,
      'renewal'
    )
    if (
      remote.id !== stripeId ||
      synced.stripeCustomerId !== customerId ||
      synced.referenceType !== row.referenceType ||
      !isEntitled(remote.status) ||
      !synced.periodStart ||
      synced.periodStart.getTime() < boundary ||
      !synced.periodEnd ||
      synced.periodEnd <= synced.periodStart
    )
      throw new Error('Stripe subscription does not confirm the renewal')
    const next = { ...row, ...synced }
    validateSeatQuantity(
      next,
      live.billingTierId !== next.billingTierId || row.seats === next.seats
    )
    return closed((await reconcileUsage(next, tx)) as UsageMetadata)
  })
  await settleUsagePeriods(closing, 'overage_billing')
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
          if (row?.stripeSubscriptionId === remote.id)
            await ensureDefaultUserSubscription(row.referenceId, tx, 'cancellation')
        })
    }
  }
}
