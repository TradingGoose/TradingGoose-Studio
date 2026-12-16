import { db } from '@tradinggoose/db'
import { organization, user } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import type { BillingReference } from '@/lib/billing/tiers'

export async function getBillingCustomerId(
  stripe: Stripe,
  reference: BillingReference
): Promise<string | null | undefined> {
  const { referenceId, referenceType } = reference
  const owner = referenceType === 'organization' ? organization : user
  const [record] = await db
    .select({ stripeCustomerId: owner.stripeCustomerId })
    .from(owner)
    .where(eq(owner.id, referenceId))
    .limit(1)
  const id = record?.stripeCustomerId
  if (!id) return id
  try {
    if (!isDeletedStripeCustomer(await stripe.customers.retrieve(id))) return id
  } catch (error) {
    if ((error as Stripe.errors.StripeError)?.code !== 'resource_missing') throw error
  }
  // If native Checkout replaced the mapping during retrieval, validate its Customer.
  const [cleared] = await db
    .update(owner)
    .set({ stripeCustomerId: null, updatedAt: new Date() })
    .where(and(eq(owner.id, referenceId), eq(owner.stripeCustomerId, id)))
    .returning({ id: owner.id })
  return cleared ? null : getBillingCustomerId(stripe, reference)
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
