import type Stripe from 'stripe'
import { getCurrentStripeClient } from '@/lib/system-services/stripe-runtime'

export function requireStripeClient(): Stripe {
  const client = getCurrentStripeClient()

  if (!client) {
    throw new Error(
      'Stripe client is not available. Configure STRIPE_SECRET_KEY in apps/tradinggoose/.env.'
    )
  }

  return client
}
