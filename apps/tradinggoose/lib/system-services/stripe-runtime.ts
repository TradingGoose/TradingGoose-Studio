import Stripe from 'stripe'
import { env } from '@/lib/env'

const key = env.STRIPE_SECRET_KEY?.trim()
export const stripeClient = key ? new Stripe(key) : null

export function hasStripeSecretKey() {
  return Boolean(stripeClient)
}

export function getStripeWebhookSecret() {
  return env.STRIPE_WEBHOOK_SECRET?.trim()
}
