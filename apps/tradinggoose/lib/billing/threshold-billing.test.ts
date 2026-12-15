/** @vitest-environment node */
import { subscription } from '@tradinggoose/db/schema'
import { beforeEach, expect, it, vi } from 'vitest'
import { checkAndBillOverageThreshold } from './threshold-billing'

const f = vi.hoisted(() => ({
  context: {} as any,
  threshold: 3,
  writes: [] as any[],
  transaction: vi.fn(),
  create: vi.fn(),
  item: vi.fn(),
  log: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}))
vi.mock('@tradinggoose/db', () => ({ db: { transaction: f.transaction } }))
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({ overageThresholdDollars: f.threshold }),
}))
vi.mock('@/lib/billing/workspace-billing', () => ({
  resolveWorkspaceBillingContext: async () => f.context,
}))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => f.log }))
vi.mock('@/lib/billing/stripe-client', () => ({
  requireStripeClient: () => ({
    subscriptions: {
      retrieve: async () => ({
        customer: 'cus_123',
        default_payment_method: 'pm_123',
        collection_method: 'charge_automatically',
      }),
    },
    invoices: {
      list: async function* () {},
      listLineItems: async function* () {},
      create: f.create,
      finalizeInvoice: async () => ({ id: 'in_123', status: 'open' }),
      pay: async () => ({ id: 'in_123', status: 'paid' }),
    },
    invoiceItems: { create: f.item },
  }),
}))
const tier = {
  id: 'tier_payg',
  displayName: 'Pay As You Go',
  ownerType: 'user',
  usageScope: 'individual',
  seatMode: 'fixed',
  monthlyPriceUsd: 0,
  yearlyPriceUsd: 0,
  includedUsageLimitUsd: 5,
}
beforeEach(() => {
  vi.clearAllMocks()
  f.threshold = 3
  f.writes = []
  const configuredTier = { ...tier }
  f.context = {
    subscription: {
      id: 'sub_local',
      status: 'active',
      stripeSubscriptionId: 'sub_stripe_123',
      stripeCustomerId: 'cus_123',
      periodEnd: new Date('2026-05-01'),
      tier: configuredTier,
    },
    tier: configuredTier,
    scopeType: 'user',
    scopeId: 'user-1',
    billingOwner: { type: 'user' },
    billingUserId: 'user-1',
  }
  const tx = {
    select: () => {
      let table: unknown
      const query: any = {
        from: (value: unknown) => {
          table = value
          return query
        },
        where: () => query,
        limit: () => query,
        for: () => query,
        then: (resolve: any) =>
          Promise.resolve(
            table === subscription
              ? [
                  {
                    ...f.context.subscription,
                    metadata: { usageSubscription: f.context.subscription },
                  },
                ]
              : [{ currentPeriodCost: '9', billedOverageThisPeriod: '0' }]
          ).then(resolve),
      }
      return query
    },
    update: () => ({
      set: (values: unknown) => ({
        where: async () => {
          f.writes.push(values)
        },
      }),
    }),
  }
  f.transaction.mockImplementation((write) => write(tx))
  f.create.mockImplementation(async (params) => ({ id: 'in_123', status: 'draft', ...params }))
})
const charge = () => checkAndBillOverageThreshold({ userId: 'user-1', workspaceId: 'workspace-1' })
it.each([3, 5])('threshold %s charges only eligible overage', async (threshold) => {
  f.threshold = threshold
  await charge()
  if (threshold === 3) {
    expect(f.item).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 400,
        customer: 'cus_123',
        description: 'Usage overage ($4.00)',
      }),
      expect.any(Object)
    )
    expect(f.writes).toEqual([
      expect.objectContaining({ billedOverageThisPeriod: expect.any(Object) }),
    ])
  } else {
    expect(f.create).not.toHaveBeenCalled()
    expect(f.item).not.toHaveBeenCalled()
    expect(f.writes).toEqual([])
  }
})
it.each([0, 20])('an unactivated $%s tier never starts threshold invoicing', async (price) => {
  Object.assign(f.context.tier, {
    displayName: price ? 'Pro' : 'Pay As You Go',
    monthlyPriceUsd: price,
  })
  f.context.subscription.stripeSubscriptionId = null
  await charge()
  expect(f.transaction).not.toHaveBeenCalled()
  expect(f.create).not.toHaveBeenCalled()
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
