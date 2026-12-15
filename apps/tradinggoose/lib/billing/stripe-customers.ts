import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import type Stripe from 'stripe'

export async function getStoredStripeUserCustomerId(userId: string) {
  const [record] = await db
    .select({ stripeCustomerId: user.stripeCustomerId })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1)

  return record?.stripeCustomerId ?? null
}

export function getStripeCustomerDefaultPaymentMethodId(customer: Stripe.Customer) {
  const method = customer.invoice_settings?.default_payment_method
  return typeof method === 'string' ? method : method?.id
}

export function isDeletedStripeCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer | null | undefined
): customer is Stripe.DeletedCustomer {
  return Boolean(customer && 'deleted' in customer && customer.deleted)
}
