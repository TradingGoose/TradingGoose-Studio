/** @vitest-environment node */
import { afterEach, expect, it, vi } from 'vitest'
import { getBetterAuthPlansConfig } from './plans'

const tiers = vi.hoisted(() => vi.fn())
vi.mock('@/lib/billing/tiers', async (original) => ({
  ...(await original<object>()),
  getResolvableStripeBillingTiers: tiers,
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

it('does not load billing plans during a Next.js production build', () => {
  vi.stubEnv('NEXT_PHASE', 'phase-production-build')
  expect(getBetterAuthPlansConfig()).toEqual([])
  expect(tiers).not.toHaveBeenCalled()
})

it.each([0, 25])(
  'resolves archived Stripe prices lazily with the configured $%i allowance',
  async (cost) => {
    vi.stubEnv('NEXT_PHASE', undefined)
    tiers.mockResolvedValue([
      {
        id: 'team',
        status: 'archived',
        stripeMonthlyPriceId: 'price_monthly',
        stripeYearlyPriceId: 'price_yearly',
        includedUsageLimitUsd: String(cost),
      },
    ])
    const store = { select: vi.fn() }
    const plans = getBetterAuthPlansConfig(store)
    expect(tiers).not.toHaveBeenCalled()
    if (typeof plans !== 'function') throw new Error('Expected runtime plans')
    expect(await plans()).toEqual([
      {
        name: 'team',
        priceId: 'price_monthly',
        annualDiscountPriceId: 'price_yearly',
        limits: { cost },
      },
    ])
    expect(tiers).toHaveBeenCalledExactlyOnceWith(store)
  }
)
