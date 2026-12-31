import type { db } from '@tradinggoose/db'
import { systemBillingTier } from '@tradinggoose/db/schema'
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm'
import { isPrivateTierAccessCodeConflict } from '@/lib/admin/billing/access-code'
import {
  type AdminBillingTierMutationInput,
  adminBillingTierMutationSchema,
  validateAdminBillingTierInput,
} from '@/lib/admin/billing/tier-mutations'
import { getSubscriptionPrice } from '@/lib/billing/stripe-portal'
import { stripeId } from '@/lib/billing/subscriptions/utils'
import { getBillingTierById } from '@/lib/billing/tiers'
import { stripeClient } from '@/lib/system-services/stripe-runtime'

class BillingTierStripeIdentifierError extends Error {}

export function tierIdentifierConflict(error: unknown) {
  if (error instanceof BillingTierStripeIdentifierError) return error.message
  if (isPrivateTierAccessCodeConflict(error)) return 'Private tier access code is already in use'
}

function priceIds(input: AdminBillingTierMutationInput) {
  return [input.stripeMonthlyPriceId, input.stripeYearlyPriceId].filter((id) => id !== null)
}

export async function parseBillingTierMutation(request: Request, id?: string) {
  const parsed = adminBillingTierMutationSchema.safeParse(await request.json())
  if (!parsed.success) return parsed.error.issues[0].message
  const { data } = parsed
  const error = validateAdminBillingTierInput(data, { requireStripeMonthlyPriceId: !id })
  if (error) return error

  // Locked tier fields are compared to the submitted values before applying Stripe amounts.
  const values = { ...data }
  if (data.status === 'active' && data.stripeMonthlyPriceId) {
    if (id) {
      const current = await getBillingTierById(id)
      // Promoting an undisplayed price to default makes a zero recurring amount mandatory.
      if (!current || (current.status === 'active' && (!data.isDefault || current.isDefault)))
        return { data, values, requireActive: true }
    }
    for (const priceId of priceIds(data)) {
      const interval: 'month' | 'year' = priceId === data.stripeMonthlyPriceId ? 'month' : 'year'
      const price = await getSubscriptionPrice(stripeClient!, priceId)
      if (price?.recurring?.interval !== interval || price.recurring.interval_count !== 1)
        return `Stripe price ${priceId} must be active, licensed and recur every ${interval}`
      if (price.transform_quantity || price.billing_scheme !== 'per_unit')
        return `Stripe price ${priceId} must charge per unit without a quantity transformation`
      const field = interval === 'month' ? 'monthlyPriceUsd' : 'yearlyPriceUsd'
      const expected = data.isDefault ? 0 : data[field]
      const cents = price.unit_amount ?? price.unit_amount_decimal
      const usd = cents == null ? null : Number(cents) / 100
      if (price.currency !== 'usd' || (expected !== null && usd !== expected))
        return `Stripe price ${priceId} must match the tier's USD price`
      if (data.stripeProductId && stripeId(price.product) !== data.stripeProductId)
        return `Stripe price ${priceId} does not belong to ${data.stripeProductId}`
      if (usd !== null && usd > 0) values[field] ??= usd
    }
  }
  return { data, values }
}

export async function validateBillingTierStripeMutation(
  tx: Pick<typeof db, 'execute' | 'select'>,
  input: AdminBillingTierMutationInput & { id: string }
) {
  await tx.execute(sql`lock table ${systemBillingTier} in share row exclusive mode`)
  const { id, stripeProductId } = input
  const existingTier = await getBillingTierById(id, tx)
  const prices = priceIds(input)
  if (!prices.length && !stripeProductId) return existingTier
  const identifiers = or(
    inArray(systemBillingTier.stripeMonthlyPriceId, prices),
    inArray(systemBillingTier.stripeYearlyPriceId, prices),
    stripeProductId ? eq(systemBillingTier.stripeProductId, stripeProductId) : undefined
  )
  const [conflict] = await tx
    .select({ id: systemBillingTier.id })
    .from(systemBillingTier)
    .where(and(ne(systemBillingTier.id, id), identifiers))
    .limit(1)
  if (conflict) {
    throw new BillingTierStripeIdentifierError(
      'Stripe product and price IDs must be unique across all billing tiers'
    )
  }
  return existingTier
}
