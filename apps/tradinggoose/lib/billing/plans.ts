import type { StripePlan } from '@better-auth/stripe'
import {
  type BillingTierRecord,
  getResolvableStripeBillingTiers,
  getTierUsageAllowanceUsd,
} from '@/lib/billing/tiers'

// Better Auth uses the same seatPriceId for Checkout and subsequent membership changes.
export function teamPlan(tier: BillingTierRecord, annual = false) {
  const priceId = (annual ? tier.stripeYearlyPriceId : tier.stripeMonthlyPriceId)!
  return {
    name: annual ? `${tier.id}:year` : tier.id,
    priceId,
    seatPriceId: priceId,
    limits: { cost: getTierUsageAllowanceUsd(tier) },
  }
}

const NEXT_BUILD_PHASE = 'phase-production-build'

export function getBetterAuthPlansConfig(
  store?: Parameters<typeof getResolvableStripeBillingTiers>[0]
) {
  return process.env.NEXT_PHASE === NEXT_BUILD_PHASE ? [] : store ? () => getPlans(store) : getPlans
}

// Native webhooks and in-flight Checkout sessions can still reference archived prices.
export async function getPlans(store?: Parameters<typeof getResolvableStripeBillingTiers>[0]) {
  const tiers = await getResolvableStripeBillingTiers(store)
  const plans = []
  for (const tier of tiers) {
    if (tier.ownerType === 'organization') {
      plans.push(teamPlan(tier))
      if (tier.stripeYearlyPriceId) plans.push(teamPlan(tier, true))
      continue
    }
    plans.push({
      name: tier.id,
      priceId: tier.stripeMonthlyPriceId!,
      annualDiscountPriceId: tier.stripeYearlyPriceId ?? undefined,
      limits: { cost: getTierUsageAllowanceUsd(tier) },
    })
  }
  return plans satisfies StripePlan[]
}
