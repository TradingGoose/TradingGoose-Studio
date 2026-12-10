import { getResolvableStripeBillingTiers, getTierIncludedUsageLimit } from '@/lib/billing/tiers'

interface BillingPlan {
  name: string
  priceId: string
  annualDiscountPriceId?: string
  limits: {
    cost: number
  }
}

const NEXT_BUILD_PHASE = 'phase-production-build'

export function getBetterAuthPlansConfig(
  store?: Parameters<typeof getResolvableStripeBillingTiers>[0]
): BillingPlan[] | typeof getPlans {
  return process.env.NEXT_PHASE === NEXT_BUILD_PHASE ? [] : store ? () => getPlans(store) : getPlans
}

/**
 * Keep archived Stripe-backed tiers resolvable for in-flight Checkout sessions and webhooks.
 * New checkout starts are rejected by the auth route before Better Auth handles them.
 */
export async function getPlans(
  store?: Parameters<typeof getResolvableStripeBillingTiers>[0]
): Promise<BillingPlan[]> {
  const tiers = await getResolvableStripeBillingTiers(store)

  return tiers.map((tier) => ({
    name: tier.id,
    priceId: tier.stripeMonthlyPriceId || '',
    annualDiscountPriceId: tier.stripeYearlyPriceId || undefined,
    limits: {
      cost: getTierIncludedUsageLimit(tier),
    },
  }))
}
