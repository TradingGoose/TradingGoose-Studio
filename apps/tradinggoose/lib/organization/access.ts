import { canTierConfigureSso } from '@/lib/billing/tier-summary'

type OrganizationAccessTier = {
  ownerType?: 'user' | 'organization' | null
  canConfigureSso?: boolean | null
}

export function isOrganizationSsoEnabled(
  billingEnabled: boolean,
  tier: OrganizationAccessTier | null | undefined
) {
  return !billingEnabled || (tier?.ownerType === 'organization' && canTierConfigureSso(tier))
}
