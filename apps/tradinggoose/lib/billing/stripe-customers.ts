import { db } from '@tradinggoose/db'
import { organization, subscription, user } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import {
  isActiveOrTrialing,
  isTerminalSubscription,
  stripeId,
} from '@/lib/billing/subscriptions/utils'
import type { BillingReference, SubscriptionWithTier } from '@/lib/billing/tiers'
import type { UsageMetadata } from '@/lib/billing/usage-accrual'

export async function resolveBillingCustomer(
  stripe: Stripe,
  reference: BillingReference,
  contractCustomerId?: string | null
): Promise<{ customerId: string | null; deletedCustomerId?: string }> {
  const { referenceId, referenceType } = reference
  const owner = referenceType === 'organization' ? organization : user
  const [record] = await db
    .select({ stripeCustomerId: owner.stripeCustomerId })
    .from(owner)
    .where(eq(owner.id, referenceId))
    .limit(1)
  // After portal cleanup, only use the old team contract to verify deletion.
  const id =
    record?.stripeCustomerId ?? (referenceType === 'organization' ? contractCustomerId : null)
  if (!record || !id) return { customerId: null }
  try {
    if (!isDeletedStripeCustomer(await stripe.customers.retrieve(id)))
      return { customerId: record.stripeCustomerId }
  } catch (error) {
    if ((error as Stripe.errors.StripeError)?.code !== 'resource_missing') throw error
  }
  if (!record.stripeCustomerId) return { customerId: null, deletedCustomerId: id }
  // If native Checkout replaced the mapping during retrieval, validate its Customer.
  const [cleared] = await db
    .update(owner)
    .set({ stripeCustomerId: null, updatedAt: new Date() })
    .where(and(eq(owner.id, referenceId), eq(owner.stripeCustomerId, id)))
    .returning({ id: owner.id })
  return cleared
    ? { customerId: null, deletedCustomerId: id }
    : resolveBillingCustomer(stripe, reference, contractCustomerId)
}

export function getStripeCustomerDefaultPaymentMethodId(customer: Stripe.Customer) {
  const method = customer.invoice_settings?.default_payment_method
  return typeof method === 'string' ? method : method?.id
}

export function isDeletedStripeCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer | null | undefined
): customer is Stripe.DeletedCustomer {
  return customer?.deleted === true
}

export async function reconcileNativeCheckout(
  customer: string,
  referenceId: string,
  action:
    | { type: 'upgrade'; priceId: string; stripe: Stripe; current: SubscriptionWithTier | null }
    | { type: 'delete'; tx: Pick<typeof db, 'select'> }
) {
  // Better Auth prepares or reuses the row before Studio normalizes its owner and Stripe IDs.
  const store = action.type === 'delete' ? action.tx : db
  const { id, stripeSubscriptionId, status } = subscription
  const records = await store
    .select({ id, stripeSubscriptionId, status })
    .from(subscription)
    .where(eq(subscription.referenceId, referenceId))
  if (!records.length) return
  const stripe = action.type === 'delete' ? requireStripeClient() : action.stripe
  const byId = new Map(records.map((row) => [row.id, row]))
  const nativeRow = (metadata: Stripe.Metadata | null) =>
    metadata?.referenceId === referenceId && byId.get(metadata.subscriptionId)
  const { sessions } = stripe.checkout
  const page = { customer, limit: 100 }
  for await (const session of sessions.list({ ...page, status: 'open' })) {
    if (
      session.mode !== 'subscription' ||
      stripeId(session.customer) !== customer ||
      !nativeRow(session.metadata)
    )
      continue
    if (action.type === 'delete') return 'Cannot delete an organization while Checkout is open'
    const price = await stripe.prices.retrieve(action.priceId)
    if (!price.active || !price.recurring) return 'The selected subscription price is unavailable'
    const expired = await sessions.expire(session.id)
    if (
      expired.id !== session.id ||
      expired.status !== 'expired' ||
      expired.subscription ||
      expired.payment_status === 'paid'
    )
      return 'Checkout expiry could not be confirmed'
  }
  // A replacement can complete against the same native row before either webhook arrives.
  for await (const sub of stripe.subscriptions.list(page)) {
    if (isTerminalSubscription(sub)) continue
    const row = nativeRow(sub.metadata)
    if (action.type === 'delete') {
      if (row || records.some((record) => record.stripeSubscriptionId === sub.id))
        return 'Cannot delete an organization while it still has a billing subscription'
      continue
    }
    if (!row) continue
    const { current } = action
    if (row.stripeSubscriptionId === sub.id) {
      if (isActiveOrTrialing(row.status) && isActiveOrTrialing(sub.status)) continue
      if (row.status === 'unpaid' && sub.status === 'unpaid') continue
    } else if (sub.status === 'unpaid' && current?.referenceType === 'user') {
      const retained = (current.metadata as UsageMetadata | null)?.usageSettlements
      if (Object.values(retained ?? {}).some((r) => r.subscription.stripeSubscriptionId === sub.id))
        continue
    }
    return 'A subscription for this account is awaiting confirmation'
  }
}
