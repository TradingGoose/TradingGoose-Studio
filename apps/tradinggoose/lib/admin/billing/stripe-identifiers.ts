import type { db } from '@tradinggoose/db'
import { systemBillingTier } from '@tradinggoose/db/schema'
import { and, eq, inArray, ne, or, sql } from 'drizzle-orm'
import type { AdminBillingTierMutationInput } from '@/lib/admin/billing/tier-mutations'

export class BillingTierStripeIdentifierError extends Error {}

export async function validateBillingTierStripeMutation(
  tx: Pick<typeof db, 'execute' | 'select'>,
  input: AdminBillingTierMutationInput & { id: string }
) {
  await tx.execute(sql`lock table ${systemBillingTier} in share row exclusive mode`)
  const [existingTier] = await tx
    .select()
    .from(systemBillingTier)
    .where(eq(systemBillingTier.id, input.id))
    .limit(1)

  const priceIds = [input.stripeMonthlyPriceId, input.stripeYearlyPriceId].filter(
    (priceId): priceId is string => Boolean(priceId)
  )
  const identifierConditions = [
    ...(priceIds.length > 0
      ? [
          inArray(systemBillingTier.stripeMonthlyPriceId, priceIds),
          inArray(systemBillingTier.stripeYearlyPriceId, priceIds),
        ]
      : []),
    ...(input.stripeProductId
      ? [eq(systemBillingTier.stripeProductId, input.stripeProductId)]
      : []),
  ]

  if (identifierConditions.length > 0) {
    const conflicts = await tx
      .select({ id: systemBillingTier.id })
      .from(systemBillingTier)
      .where(and(ne(systemBillingTier.id, input.id), or(...identifierConditions)))
      .limit(1)

    if (conflicts.length > 0) {
      throw new BillingTierStripeIdentifierError(
        'Stripe product and price IDs must be unique across all billing tiers'
      )
    }
  }

  return existingTier
}
