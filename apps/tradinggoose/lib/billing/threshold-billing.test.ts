/** @vitest-environment node */
import { expect, it, vi } from 'vitest'
import { checkAndBillOverageThreshold } from './threshold-billing'

const f = vi.hoisted(() => ({
  resolve: vi.fn(),
  transaction: vi.fn(),
  stripe: vi.fn(),
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))
vi.mock('@tradinggoose/db', () => ({ db: { transaction: f.transaction } }))
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({ overageThresholdDollars: 3 }),
}))
vi.mock('@/lib/billing/workspace-billing', () => ({
  resolveWorkspaceBillingContext: f.resolve,
}))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => f.log }))
vi.mock('@/lib/billing/stripe-client', () => ({ requireStripeClient: f.stripe }))

it.each([0, 20])('an unactivated $%s tier never starts threshold invoicing', async (price) => {
  vi.clearAllMocks()
  const tier = { displayName: price ? 'Pro' : 'Pay As You Go', monthlyPriceUsd: price }
  f.resolve.mockResolvedValue({
    tier,
    billingUserId: 'user-1',
    subscription: { tier, stripeSubscriptionId: null },
  })
  await checkAndBillOverageThreshold({ userId: 'user-1', workspaceId: 'workspace-1' })
  expect(f.transaction).not.toHaveBeenCalled()
  expect(f.stripe).not.toHaveBeenCalled()
  expect(price ? f.log.error : f.log.debug).toHaveBeenCalledWith(
    price
      ? 'No Stripe subscription ID found'
      : 'Threshold billing skipped for inactive free/PAYG subscription',
    expect.objectContaining({
      billingTier: price ? 'Pro' : 'Pay As You Go',
      billingUserId: 'user-1',
    })
  )
})
