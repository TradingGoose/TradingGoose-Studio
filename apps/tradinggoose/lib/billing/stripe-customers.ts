import { db } from '@tradinggoose/db'
import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import type Stripe from 'stripe'

export async function getStoredStripeUserCustomerId(
  userId: string,
  dbClient: Pick<typeof db, 'select'> = db
) {
  const [record] = await dbClient
    .select({ stripeCustomerId: user.stripeCustomerId })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1)

  return record?.stripeCustomerId ?? null
}

export function getStripeCustomerDefaultPaymentMethodId(
  customer:
    | {
        invoice_settings?: {
          default_payment_method?:
            | string
            | {
                id?: string | null
              }
            | null
        } | null
      }
    | null
    | undefined
): string | null {
  const defaultPaymentMethod = customer?.invoice_settings?.default_payment_method

  if (typeof defaultPaymentMethod === 'string') {
    return defaultPaymentMethod
  }

  return defaultPaymentMethod?.id ?? null
}

export function isDeletedStripeCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer | null | undefined
): customer is Stripe.DeletedCustomer {
  return Boolean(customer && 'deleted' in customer && customer.deleted)
}
