import type { BillingTierFeature } from '@tradinggoose/db/schema'
import type { AdminBillingTierMutationInput } from './tier-mutations'

export interface AdminBillingTierSnapshot
  extends Omit<AdminBillingTierMutationInput, 'pricingFeatures'> {
  id: string
  pricingFeatures: BillingTierFeature[]
  subscriptionCount: number
}

export interface AdminBillingSnapshot {
  billingEnabled: boolean
  onboardingAllowanceUsd: string
  overageThresholdDollars: string
  workflowExecutionChargeUsd: string
  functionExecutionChargeUsd: string
  usageWarningThresholdPercent: number
  freeTierUpgradeThresholdPercent: number
  enterpriseContactUrl: string | null
  currentTiers: AdminBillingTierSnapshot[]
}
