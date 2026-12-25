import type { BillingTierFeature } from '@tradinggoose/db/schema'

/**
 * Billing System Types
 * Centralized type definitions for the billing system
 */

export interface UsageData {
  billingBlocked: boolean
  currentUsage: number
  limit: number
  percentUsed: number
  isWarning: boolean
  isExceeded: boolean
  billingPeriodStart: Date | null
  billingPeriodEnd: Date | null
  lastPeriodCost: number
}

export interface UsageLimitInfo {
  currentLimit: number
  canEdit: boolean
  minimumLimit: number
  tier: BillingTierSummary
  updatedAt: Date | null
}

export interface BillingTierSummary {
  id: string | null
  displayName: string
  status: 'active' | 'draft' | 'archived' | null
  ownerType: 'user' | 'organization'
  usageScope: 'individual' | 'pooled'
  seatMode: 'fixed' | 'adjustable'
  displayOrder: number
  monthlyPriceUsd: number | null
  yearlyPriceUsd: number | null
  includedUsageLimitUsd: number | null
  storageLimitGb: number | null
  concurrencyLimit: number | null
  seatCount: number | null
  seatMaximum: number | null
  syncRateLimitPerMinute: number | null
  asyncRateLimitPerMinute: number | null
  apiEndpointRateLimitPerMinute: number | null
  maxPendingAgeSeconds: number | null
  maxPendingCount: number | null
  canEditUsageLimit: boolean
  canConfigureSso: boolean
  logRetentionDays: number | null
  workflowExecutionMultiplier: number
  workflowModelCostMultiplier: number
  functionExecutionMultiplier: number
  copilotCostMultiplier: number
  pricingFeatures: BillingTierFeature[]
  isPublic: boolean
  hasStripeMonthlyPriceId: boolean
}
