import {
  GENERIC_ENTERPRISE_PLACEHOLDER_DESCRIPTION,
  GENERIC_ENTERPRISE_PLACEHOLDER_FEATURES,
  type PublicBillingCatalog,
  type PublicBillingTierDisplay,
} from '@/lib/billing/public-catalog'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import type { BillingTierRecord } from '@/lib/billing/tiers'
import { getHiddenEnterprisePlaceholderTier, getPublicBillingTiers } from '@/lib/billing/tiers'

export function toBillingTierDisplay(
  tier: Pick<
    BillingTierRecord,
    | (keyof PublicBillingTierDisplay & keyof BillingTierRecord)
    | 'stripeMonthlyPriceId'
    | 'stripeYearlyPriceId'
  >
): PublicBillingTierDisplay {
  return {
    id: tier.id,
    displayName: tier.displayName,
    description: tier.description,
    ownerType: tier.ownerType,
    seatMode: tier.seatMode,
    usageScope: tier.usageScope,
    displayOrder: tier.displayOrder,
    monthlyPriceUsd: tier.monthlyPriceUsd === null ? null : Number(tier.monthlyPriceUsd),
    hasStripeMonthlyPriceId: Boolean(tier.stripeMonthlyPriceId),
    yearlyPriceUsd:
      tier.stripeYearlyPriceId && tier.yearlyPriceUsd !== null ? Number(tier.yearlyPriceUsd) : null,
    seatCount: tier.seatCount ?? null,
    seatMaximum: tier.seatMaximum ?? null,
    canEditUsageLimit: tier.canEditUsageLimit,
    pricingFeatures: tier.pricingFeatures,
    isDefault: tier.isDefault,
  }
}

export async function getPublicBillingCatalog(): Promise<PublicBillingCatalog> {
  const [settings, publicTiers, hiddenEnterpriseTier] = await Promise.all([
    getResolvedBillingSettings().catch(() => ({
      billingEnabled: false,
      enterpriseContactUrl: null,
    })),
    getPublicBillingTiers(),
    getHiddenEnterprisePlaceholderTier(),
  ])

  return {
    billingEnabled: settings.billingEnabled,
    publicTiers: publicTiers.map(toBillingTierDisplay),
    enterpriseContactUrl: settings.enterpriseContactUrl,
    enterprisePlaceholder: hiddenEnterpriseTier
      ? {
          displayName: 'Enterprise',
          description: GENERIC_ENTERPRISE_PLACEHOLDER_DESCRIPTION,
          pricingFeatures: GENERIC_ENTERPRISE_PLACEHOLDER_FEATURES,
          contactUrl: settings.enterpriseContactUrl,
        }
      : null,
  }
}
