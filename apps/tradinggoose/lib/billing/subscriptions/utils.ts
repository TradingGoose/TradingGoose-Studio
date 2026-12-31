import type Stripe from 'stripe'
import { canTierEditUsageLimit } from '@/lib/billing/tier-summary'

export function parseBillingAmount(value: string | number | null | undefined): number {
  if (value == null) return 0
  const amount = Number(value)
  if (!Number.isFinite(amount) || amount < 0 || (typeof value === 'string' && !value.trim()))
    throw new Error('Invalid billing amount')
  return amount
}

export function requireBillingLedger<T>(row: T | undefined, reason: string) {
  if (!row) throw new Error(`Usage billing ledger is missing for ${reason}`)
  return row
}

/**
 * Subscription statuses that count as active for billing purposes
 */
export const BILLING_ACTIVE_SUBSCRIPTION_STATUSES = ['active', 'trialing'] as const
export const BILLING_ENTITLED_SUBSCRIPTION_STATUSES = [
  ...BILLING_ACTIVE_SUBSCRIPTION_STATUSES,
  'past_due',
] as const

export const stripeId = (value: string | { id?: string } | null | undefined) =>
  typeof value === 'string' ? value : value?.id

export async function retrieveSubscription(client: Stripe, id: string, customer: string | null) {
  const remote = await client.subscriptions.retrieve(id)
  if (remote.id !== id || stripeId(remote.customer) !== customer)
    throw new Error('Subscription does not match billing Customer')
  return remote
}

export const isActiveOrTrialing = (status: string | null) =>
  BILLING_ACTIVE_SUBSCRIPTION_STATUSES.some((value) => value === status)

export const isEntitled = (status: string | null) =>
  BILLING_ENTITLED_SUBSCRIPTION_STATUSES.some((value) => value === status)

export const isTerminalSubscription = (status: Stripe.Subscription.Status) =>
  status === 'canceled' || status === 'incomplete_expired'

type ActiveSubscriptionLike =
  | {
      status: string | null
      referenceType?: string | null
      stripeSubscriptionId?: string | null
      tier?: {
        canEditUsageLimit?: boolean | null
        ownerType?: string | null
      } | null
    }
  | null
  | undefined

/**
 * Check if a user can edit their usage limits based on their subscription
 * @param subscription The subscription object
 * @returns Whether the user can edit their usage limits
 */
export function canEditUsageLimit(subscription: ActiveSubscriptionLike): boolean {
  if (!subscription || subscription.status !== 'active') {
    return false
  }

  if (!canTierEditUsageLimit(subscription.tier)) {
    return false
  }

  const isPersonalSubscription =
    subscription.referenceType === 'user' || subscription.tier?.ownerType === 'user'

  if (isPersonalSubscription && !subscription.stripeSubscriptionId) {
    return false
  }

  return true
}
