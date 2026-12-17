import { getResolvableStripeBillingTiers, getTierUsageAllowanceUsd } from '@/lib/billing/tiers'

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
): BillingPlan[] | (() => Promise<BillingPlan[]>) {
  if (process.env.NEXT_PHASE === NEXT_BUILD_PHASE) return []
  // Native webhooks and in-flight Checkout sessions can still reference archived prices.
  return async () => {
    const tiers = await getResolvableStripeBillingTiers(store)

    return tiers.map((tier) => ({
      name: tier.id,
      priceId: tier.stripeMonthlyPriceId!,
      annualDiscountPriceId: tier.stripeYearlyPriceId ?? undefined,
      limits: {
        cost: getTierUsageAllowanceUsd(tier),
      },
    }))
  }
}
