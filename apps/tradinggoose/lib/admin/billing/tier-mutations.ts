import { z } from 'zod'
import { isBillingFeatureIcon } from '@/lib/billing/feature-icons'

const nullableNumberSchema = z.number().finite().nonnegative().nullable()
const nullableIntegerSchema = z.number().int().nonnegative().nullable()
const nullableExecutionTimeLimitSchema = z.number().int().min(5).max(2_147_483).nullable()
const nullableTrimmedStringSchema = z
  .string()
  .trim()
  .transform((value) => (value.length > 0 ? value : null))
  .nullable()

function hasPositiveNumber(value: number | null): value is number {
  return value !== null && value > 0
}

export const adminBillingTierMutationSchema = z.object({
  displayName: z.string().trim().min(1),
  description: z.string().trim().min(1),
  accessCode: nullableTrimmedStringSchema,
  status: z.enum(['draft', 'active', 'archived']),
  ownerType: z.enum(['user', 'organization']),
  usageScope: z.enum(['individual', 'pooled']),
  monthlyPriceUsd: nullableNumberSchema,
  yearlyPriceUsd: nullableNumberSchema,
  includedUsageLimitUsd: nullableNumberSchema,
  storageLimitGb: nullableIntegerSchema,
  concurrencyLimit: nullableIntegerSchema,
  workflowExecutionTimeLimitSeconds: nullableExecutionTimeLimitSchema,
  stripeMonthlyPriceId: nullableTrimmedStringSchema,
  stripeYearlyPriceId: nullableTrimmedStringSchema,
  stripeProductId: nullableTrimmedStringSchema,
  syncRateLimitPerMinute: nullableIntegerSchema,
  asyncRateLimitPerMinute: nullableIntegerSchema,
  apiEndpointRateLimitPerMinute: nullableIntegerSchema,
  maxPendingAgeSeconds: nullableIntegerSchema.optional().default(null),
  maxPendingCount: nullableIntegerSchema.optional().default(null),
  canEditUsageLimit: z.boolean(),
  canConfigureSso: z.boolean(),
  logRetentionDays: nullableIntegerSchema,
  workflowExecutionMultiplier: nullableNumberSchema,
  workflowModelCostMultiplier: nullableNumberSchema,
  functionExecutionMultiplier: nullableNumberSchema,
  copilotCostMultiplier: nullableNumberSchema,
  pricingFeatures: z.array(
    z.object({
      icon: z.string().refine(isBillingFeatureIcon, 'Choose a valid Lucide icon for each feature'),
      text: z.string().trim().min(1, 'Enter text for each pricing feature'),
    })
  ),
  isPublic: z.boolean(),
  isDefault: z.boolean(),
  displayOrder: z.number().int(),
})

export type AdminBillingTierMutationInput = z.infer<typeof adminBillingTierMutationSchema>

export function toBillingTierMutationValues(
  input: AdminBillingTierMutationInput,
  updatedByUserId: string
) {
  const toDecimalString = (value: number | null) => (value === null ? null : value.toString())

  const organization = input.ownerType === 'organization'
  return {
    ...input,
    seatMode: organization ? ('adjustable' as const) : ('fixed' as const),
    seatCount: organization ? 1 : null,
    seatMaximum: null,
    monthlyPriceUsd: toDecimalString(input.monthlyPriceUsd),
    yearlyPriceUsd: toDecimalString(input.yearlyPriceUsd),
    includedUsageLimitUsd: toDecimalString(input.includedUsageLimitUsd),
    workflowExecutionMultiplier: String(input.workflowExecutionMultiplier ?? 1),
    workflowModelCostMultiplier: String(input.workflowModelCostMultiplier ?? 1),
    functionExecutionMultiplier: String(input.functionExecutionMultiplier ?? 1),
    copilotCostMultiplier: String(input.copilotCostMultiplier ?? 1),
    updatedByUserId,
    updatedAt: new Date(),
  }
}

type AdminBillingTierValidationOptions = {
  requireStripeMonthlyPriceId?: boolean
}

export function validateAdminBillingTierInput(
  input: AdminBillingTierMutationInput,
  options: AdminBillingTierValidationOptions = {}
): string | null {
  if (input.isPublic && input.accessCode) {
    return 'Public tiers cannot configure a private access code'
  }

  if (input.accessCode && !input.stripeMonthlyPriceId) {
    return 'Private tiers with an access code must configure a Stripe monthly price ID'
  }

  if (input.stripeYearlyPriceId && !input.stripeMonthlyPriceId) {
    return 'Stripe yearly prices require a Stripe monthly price ID'
  }

  if (input.stripeMonthlyPriceId && input.stripeMonthlyPriceId === input.stripeYearlyPriceId) {
    return 'Stripe monthly and yearly price IDs must be different'
  }

  if (input.isDefault) {
    if (!input.isPublic) {
      return 'The default tier must be visible in the public catalog'
    }

    if (input.ownerType !== 'user' || input.usageScope !== 'individual') {
      return 'The default tier must be a public user tier with individual usage'
    }

    if (hasPositiveNumber(input.monthlyPriceUsd) || hasPositiveNumber(input.yearlyPriceUsd)) {
      return 'The default tier cannot configure a recurring price'
    }
  }

  if (input.ownerType === 'user') {
    if (input.usageScope !== 'individual') {
      return 'User tiers must use individual usage'
    }

    if (input.canConfigureSso) {
      return 'User tiers cannot configure SSO'
    }
  }

  if (input.includedUsageLimitUsd === null) {
    return 'Billing tiers must configure an included usage limit'
  }

  if (input.status === 'active') {
    if (
      input.syncRateLimitPerMinute === null ||
      input.asyncRateLimitPerMinute === null ||
      input.apiEndpointRateLimitPerMinute === null
    ) {
      return 'Active tiers must configure explicit per-minute rate limits'
    }

    if (input.storageLimitGb === null) {
      return 'Active tiers must configure a storage limit'
    }

    if (input.concurrencyLimit === null) {
      return 'Active tiers must configure a concurrency limit'
    }
  }

  if (options.requireStripeMonthlyPriceId && !input.stripeMonthlyPriceId) {
    return 'New tiers must configure a Stripe monthly price ID'
  }

  if (input.isPublic && hasPositiveNumber(input.monthlyPriceUsd) && !input.stripeMonthlyPriceId) {
    return 'Public tiers with a recurring monthly price must configure a Stripe monthly price ID'
  }

  if (input.isPublic && hasPositiveNumber(input.yearlyPriceUsd) && !input.stripeYearlyPriceId) {
    return 'Public tiers with a recurring yearly price must configure a Stripe yearly price ID'
  }

  return null
}
