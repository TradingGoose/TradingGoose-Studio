import { db } from '@tradinggoose/db'
import { subscription, systemBillingTier } from '@tradinggoose/db/schema'
import { and, eq, inArray, isNotNull, ne, or } from 'drizzle-orm'
import type Stripe from 'stripe'
import { calculateSubscriptionOverage } from '@/lib/billing/core/billing'
import {
  ensureDefaultUserSubscription,
  getSubscriptionByStripeSubscriptionId,
  prepareBillingTierWelcomeEmail,
} from '@/lib/billing/core/subscription'
import {
  decrementGrantedOnboardingAllowanceByCurrentPeriodUsage,
  resetUserDefaultUsageToOnboardingAllowanceBalance,
} from '@/lib/billing/core/usage'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { BILLING_ACTIVE_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import { type BillingTierRecord, isPaidBillingTier } from '@/lib/billing/tiers'
import { syncSubscriptionBillingTierFromStripeSubscription } from '@/lib/billing/tiers/persistence'
import { getSeatOccupancy } from '@/lib/billing/validation/seat-management'
import {
  getBilledOverageForSubscription,
  resetUsageForSubscription,
} from '@/lib/billing/webhooks/invoices'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeSubscriptionWebhooks')

type TieredSubscriptionLifecycleRecord = {
  id: string
  referenceType: 'user' | 'organization'
  referenceId: string
  status: string | null
  stripeSubscriptionId?: string | null
  seats?: number | null
  tier?: BillingTierRecord | null
}

function getStripeSubscriptionPeriod(stripeSubscription: Stripe.Subscription) {
  const item = stripeSubscription.items.data[0]
  if (!item) {
    return {}
  }

  return {
    periodStart: new Date(item.current_period_start * 1000),
    periodEnd: new Date(item.current_period_end * 1000),
  }
}

type InitializationContext = {
  transaction: Parameters<Parameters<typeof db.transaction>[0]>[0]
  afterCommit: (send: () => Promise<void>) => void
}

/** Initialize Studio billing effects for a subscription already persisted by Better Auth. */
export async function handleSubscriptionCreated(
  input: {
    subscription: { id: string }
    stripeSubscription: Stripe.Subscription
  },
  context?: InitializationContext
) {
  const initialize = async (tx: InitializationContext['transaction']) => {
    const [record] = await tx
      .select()
      .from(subscription)
      .where(eq(subscription.id, input.subscription.id))
      .limit(1)
      .for('update')
    if (!record) throw new Error(`Native subscription ${input.subscription.id} does not exist`)

    const metadata = (record.metadata ?? {}) as Record<string, unknown>
    const initializedId = metadata.initializedStripeSubscriptionId
    if (typeof initializedId === 'string' && initializedId !== input.stripeSubscription.id) {
      // Native events update this row before the callback. Preserve its live contract by
      // rejecting the scoped transaction before tier, allowance or notification effects.
      const established = await requireStripeClient().subscriptions.retrieve(initializedId)
      if (established.status !== 'canceled' && established.status !== 'incomplete_expired') {
        throw new Error('Native event conflicts with the initialized subscription')
      }
    }
    const tier = await syncSubscriptionBillingTierFromStripeSubscription(
      {
        subscriptionId: record.id,
        stripeSubscription: input.stripeSubscription,
      },
      tx
    )
    if (!BILLING_ACTIVE_SUBSCRIPTION_STATUSES.some((status) => status === record.status)) {
      return null
    }
    if (metadata.initializedStripeSubscriptionId === input.stripeSubscription.id) return null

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

    const otherActiveSubscriptions = await tx
      .select({ id: subscription.id })
      .from(subscription)
      .innerJoin(systemBillingTier, eq(subscription.billingTierId, systemBillingTier.id))
      .where(
        and(
          eq(subscription.referenceType, tier.ownerType),
          eq(subscription.referenceId, record.referenceId),
          inArray(subscription.status, [...BILLING_ACTIVE_SUBSCRIPTION_STATUSES]),
          or(eq(systemBillingTier.isDefault, false), isNotNull(subscription.stripeSubscriptionId)),
          ne(subscription.id, record.id)
        )
      )
    if (otherActiveSubscriptions.length === 0) {
      if (tier.ownerType === 'user') {
        await decrementGrantedOnboardingAllowanceByCurrentPeriodUsage(record.referenceId, tx)
      } else if (isPaidBillingTier(tier)) {
        await resetUsageForSubscription({ referenceId: record.referenceId, tier }, tx)
      }
    }
    const send = await prepareBillingTierWelcomeEmail(
      { ...record, referenceType: tier.ownerType, tier },
      tx
    )
    await tx
      .update(subscription)
      .set({
        metadata: {
          ...metadata,
          initializedStripeSubscriptionId: input.stripeSubscription.id,
        },
      })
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
    const send = await db.transaction(initialize)
    if (send) await send()
  }
}

/**
 * Handle subscription deletion/cancellation - bill for final period overages
 * This fires when a subscription reaches its cancel_at_period_end date or is cancelled immediately
 */
export async function handleSubscriptionDeleted(subscription: TieredSubscriptionLifecycleRecord) {
  try {
    const stripeSubscriptionId = subscription.stripeSubscriptionId || ''

    logger.info('Processing subscription deletion', {
      stripeSubscriptionId,
      subscriptionId: subscription.id,
    })

    // Calculate overage for the final billing period
    const totalOverage = await calculateSubscriptionOverage(subscription)
    const stripe = requireStripeClient()

    // Get already-billed overage from threshold billing
    const billedOverage = await getBilledOverageForSubscription(subscription)

    // Only bill the remaining unbilled overage
    const remainingOverage = Math.max(0, totalOverage - billedOverage)

    logger.info('Subscription deleted overage calculation', {
      subscriptionId: subscription.id,
      totalOverage,
      billedOverage,
      remainingOverage,
    })

    // Create final overage invoice if needed
    if (remainingOverage > 0 && stripeSubscriptionId) {
      const stripeSubscription = await stripe.subscriptions.retrieve(stripeSubscriptionId)
      const customerId = stripeSubscription.customer as string
      const paymentMethod = stripeSubscription.default_payment_method
      const defaultPaymentMethod =
        typeof paymentMethod === 'string' ? paymentMethod : paymentMethod?.id
      const cents = Math.round(remainingOverage * 100)

      // Use the subscription end date for the billing period
      const endedAt = stripeSubscription.ended_at || Math.floor(Date.now() / 1000)
      const billingPeriod = new Date(endedAt * 1000).toISOString().slice(0, 7)

      const itemIdemKey = `final-overage-item:${customerId}:${stripeSubscriptionId}:${billingPeriod}`
      const invoiceIdemKey = `final-overage-invoice:${customerId}:${stripeSubscriptionId}:${billingPeriod}`

      try {
        // Create a one-time invoice for the final overage
        const overageInvoice = await stripe.invoices.create(
          {
            customer: customerId,
            ...(defaultPaymentMethod ? { default_payment_method: defaultPaymentMethod } : {}),
            collection_method: 'charge_automatically',
            auto_advance: true, // Auto-finalize and attempt payment
            description: `Final overage charges for ${subscription.tier?.displayName || 'subscription'} (${billingPeriod})`,
            metadata: {
              type: 'final_overage_billing',
              billingPeriod,
              subscriptionId: stripeSubscriptionId,
              cancelledAt: stripeSubscription.canceled_at?.toString() || '',
            },
          },
          { idempotencyKey: invoiceIdemKey }
        )

        // Add the overage line item
        await stripe.invoiceItems.create(
          {
            customer: customerId,
            invoice: overageInvoice.id,
            amount: cents,
            currency: 'usd',
            description: `Usage overage for ${subscription.tier?.displayName || 'subscription'} (Final billing period)`,
            metadata: {
              type: 'final_usage_overage',
              usage: remainingOverage.toFixed(2),
              totalOverage: totalOverage.toFixed(2),
              billedOverage: billedOverage.toFixed(2),
              billingPeriod,
            },
          },
          { idempotencyKey: itemIdemKey }
        )

        // Finalize only draft invoices; duplicate webhook deliveries can return the prior invoice.
        if (overageInvoice.id && overageInvoice.status === 'draft') {
          await stripe.invoices.finalizeInvoice(overageInvoice.id)
        }

        logger.info('Created final overage invoice for cancelled subscription', {
          subscriptionId: subscription.id,
          stripeSubscriptionId,
          invoiceId: overageInvoice.id,
          totalOverage,
          billedOverage,
          remainingOverage,
          cents,
          billingPeriod,
        })
      } catch (invoiceError) {
        logger.error('Failed to create final overage invoice', {
          subscriptionId: subscription.id,
          stripeSubscriptionId,
          totalOverage,
          billedOverage,
          remainingOverage,
          error: invoiceError,
        })
        throw invoiceError
      }
    } else {
      logger.info('No overage to bill for cancelled subscription', {
        subscriptionId: subscription.id,
        billingTier: subscription.tier?.displayName,
      })
    }

    await resetUsageForSubscription(subscription)

    logger.info('Successfully processed subscription cancellation', {
      subscriptionId: subscription.id,
      stripeSubscriptionId,
      totalOverage,
    })
  } catch (error) {
    logger.error('Failed to handle subscription deletion', {
      subscriptionId: subscription.id,
      stripeSubscriptionId: subscription.stripeSubscriptionId || '',
      error,
    })
    throw error
  }
}

export async function handleStripeSubscriptionDeleted(event: Stripe.Event) {
  const stripeSubscription = event.data.object as Stripe.Subscription
  const stripeSubscriptionId = stripeSubscription.id

  const resolvedSubscription = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)

  if (!resolvedSubscription) {
    logger.info('Deleted Stripe subscription has no local subscription row; skipping settlement', {
      eventId: event.id,
      stripeSubscriptionId,
    })
    return
  }

  await db
    .update(subscription)
    .set({
      ...getStripeSubscriptionPeriod(stripeSubscription),
      stripeSubscriptionId,
      status: 'canceled',
      cancelAtPeriodEnd: stripeSubscription.cancel_at_period_end,
    })
    .where(eq(subscription.stripeSubscriptionId, stripeSubscriptionId))

  // Settlement talks to Stripe and can fail. Entitlement restore below must not depend on it:
  // personal Stripe subscriptions reuse the user's default subscription row, so bailing out
  // here is exactly what leaves a user with no entitled subscription at all and breaks every
  // billing read. Failures are rethrown once entitlement is safe. Settlement itself still
  // depends on this sync, because it prices the final invoice off the tier the sync writes.
  let settlementError: unknown = null

  try {
    await syncSubscriptionBillingTierFromStripeSubscription({
      subscriptionId: resolvedSubscription.id,
      stripeSubscription,
    })
  } catch (error) {
    settlementError = error
    logger.error('Failed to sync billing tier for a cancelled subscription', {
      subscriptionId: resolvedSubscription.id,
      stripeSubscriptionId,
      error,
    })
  }

  const hydratedSubscription = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)
  if (!hydratedSubscription) {
    throw new Error(
      `Local subscription disappeared while settling deleted Stripe subscription ${stripeSubscriptionId}`
    )
  }

  const subscriptionToSettle = {
    ...hydratedSubscription,
    stripeSubscriptionId,
    status: 'canceled',
  }

  if (settlementError) {
    // The re-read above exists to pick up the tier sync's write, so a failed sync means the tier
    // driving overage pricing is unverified. Final invoices are created under a fixed idempotency
    // key, so billing against a stale allowance here would be locked in - the retry this rethrow
    // triggers would return the prior invoice rather than a corrected one.
    logger.error('Skipping final settlement because the billing tier could not be verified', {
      subscriptionId: subscriptionToSettle.id,
      referenceType: subscriptionToSettle.referenceType,
      referenceId: subscriptionToSettle.referenceId,
    })
  } else {
    try {
      await handleSubscriptionDeleted(subscriptionToSettle)
    } catch (error) {
      settlementError = error
      logger.error('Failed to settle a cancelled subscription; restoring entitlement anyway', {
        subscriptionId: subscriptionToSettle.id,
        referenceType: subscriptionToSettle.referenceType,
        referenceId: subscriptionToSettle.referenceId,
        error,
      })
    }
  }

  // No billing-enabled gate here: a signature-verified Stripe webhook resolving to a local row
  // that carries a stripeSubscriptionId is only reachable while billing is configured and
  // running. Re-deriving that from settings only added a fallible read that could skip the
  // restore and leave the user unentitled.
  if (subscriptionToSettle.referenceType === 'user') {
    await db.transaction(async (tx) => {
      const nextSubscription = await ensureDefaultUserSubscription(
        subscriptionToSettle.referenceId,
        tx
      )

      if (nextSubscription.tier?.isDefault && !nextSubscription.stripeSubscriptionId) {
        await resetUserDefaultUsageToOnboardingAllowanceBalance(
          subscriptionToSettle.referenceId,
          tx
        )
      }

      if (settlementError) {
        // The restore just cleared stripe_subscription_id, the only key the retry resolves
        // rows by - and for a personal subscription the paid row IS this default row. Put it
        // back while settlement is still owed, or the retry finds nothing and the final
        // overage is lost even though the usage ledger was already reset.
        await tx
          .update(subscription)
          .set({ stripeSubscriptionId })
          .where(eq(subscription.id, nextSubscription.id))
      }
    })
  }

  logger.info('Settled deleted Stripe subscription', {
    eventId: event.id,
    subscriptionId: subscriptionToSettle.id,
    referenceType: subscriptionToSettle.referenceType,
    referenceId: subscriptionToSettle.referenceId,
    stripeSubscriptionId,
    settlementFailed: Boolean(settlementError),
  })

  if (settlementError) {
    throw settlementError
  }
}
