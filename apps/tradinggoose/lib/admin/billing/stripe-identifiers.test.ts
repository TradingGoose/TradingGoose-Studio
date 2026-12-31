import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { expect, it, vi } from 'vitest'
import { validateBillingTierStripeMutation } from './stripe-identifiers'

it('locks local tier identifiers and checks prices across both billing intervals', async () => {
  const limit = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: 'other' }])
  const where = vi.fn((_: SQL) => ({ limit }))
  const tx = { execute: vi.fn(), select: () => ({ from: () => ({ where }) }) }
  const input = {
    id: 'new',
    stripeMonthlyPriceId: 'price_m',
    stripeYearlyPriceId: 'price_y',
    stripeProductId: 'prod_a',
  }
  await expect(validateBillingTierStripeMutation(tx as any, input as any)).rejects.toThrow(
    'Stripe product and price IDs must be unique'
  )
  expect(tx.execute).toHaveBeenCalledBefore(where)
  const { params } = new PgDialect().sqlToQuery(where.mock.lastCall![0])
  expect(params).toEqual(['new', 'price_m', 'price_y', 'price_m', 'price_y', 'prod_a'])
})
