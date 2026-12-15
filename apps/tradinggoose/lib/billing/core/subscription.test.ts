/** @vitest-environment node */
import { userStats } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  backfillDefaultUserSubscriptions,
  getConfiguredPersonalUsageLimit,
  getEffectiveSubscription,
  getPersonalBillingSnapshot,
  getSubscribedPersonalUsageMinimumLimit,
  getSubscriptionByStripeSubscriptionId,
} from './subscription'

const f = vi.hoisted(() => ({
  rows: [] as any[][],
  writes: [] as { values: any; target: unknown }[],
  settings: vi.fn(),
  allowance: vi.fn(),
  hydrate: vi.fn(),
  where: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => {
  const db = {
    select: () => {
      const result = f.rows.shift() ?? []
      const q: any = {
        from: () => q,
        where: (condition: unknown) => {
          f.where(condition)
          return q
        },
        for: () => q,
        limit: () => q,
        then: (resolve: any) => Promise.resolve(result).then(resolve),
      }
      return q
    },
    insert: () => ({
      values: (values: any) => ({
        onConflictDoNothing: async ({ target }: any) => {
          f.writes.push({ values, target })
        },
      }),
    }),
  }
  return { db: { ...db, transaction: (write: any) => write(db) } }
})
vi.mock('@/lib/billing/settings', () => ({ getResolvedBillingSettings: f.settings }))
vi.mock('@/lib/billing/tiers', () => ({
  getSubscriptionUsageAllowanceUsd: f.allowance,
  getTierDisplayName: vi.fn(),
  hydrateSubscriptionsWithTiers: f.hydrate,
  requireDefaultBillingTier: async () => ({ id: 'tier_default', isDefault: true }),
  selectEffectiveSubscription: (rows: unknown[]) => rows[0] ?? null,
  toBillingTierSummary: (tier: unknown) => tier ?? { id: null, displayName: 'No plan' },
}))
const restored = {
  id: 'sub_default_user_123',
  referenceType: 'user',
  referenceId: 'user_123',
  status: 'active',
  tier: { id: 'tier_default', isDefault: true },
}
beforeEach(() => {
  vi.clearAllMocks()
  f.rows = []
  f.writes = []
  f.settings.mockResolvedValue({ billingEnabled: true })
  f.allowance.mockReturnValue(10)
  f.hydrate.mockImplementation(async (rows) => rows)
})
it.each([25, 18, 0])('keeps the default tier from replenishing a $%s grant', (grant) => {
  f.allowance.mockReturnValue(40)
  const minimum = getSubscribedPersonalUsageMinimumLimit({
    subscription: { tier: { isDefault: true } } as any,
    grantedOnboardingAllowanceUsd: String(grant),
  })
  expect(getConfiguredPersonalUsageLimit(String(grant), minimum)).toBe(grant)
  expect(getConfiguredPersonalUsageLimit('100', minimum)).toBe(100)
})
it('uses the paid subscription allowance for personal limits', () => {
  f.allowance.mockReturnValue(40)
  expect(
    getSubscribedPersonalUsageMinimumLimit({
      subscription: { tier: { isDefault: false } } as any,
      grantedOnboardingAllowanceUsd: '18',
    })
  ).toBe(40)
})
it('returns unlimited disabled-billing snapshots', async () => {
  f.settings.mockResolvedValue({ billingEnabled: false })
  f.rows = [
    [],
    [{ currentPeriodCost: '12.50', totalCost: '20', grantedOnboardingAllowanceUsd: '5' }],
  ]
  await expect(getPersonalBillingSnapshot('user_123')).resolves.toMatchObject({
    subscription: null,
    limit: Number.MAX_SAFE_INTEGER,
    isExceeded: false,
    currentPeriodCost: 12.5,
  })
})
it.each([false, true])(
  'restores missing personal entitlement only when billing is enabled: %s',
  async (enabled) => {
    f.settings.mockResolvedValue({ billingEnabled: enabled })
    f.rows = enabled ? [[], [], [], [restored]] : [[]]
    await expect(getEffectiveSubscription('user_123')).resolves.toEqual(enabled ? restored : null)
    expect(f.writes).toHaveLength(enabled ? 1 : 0)
  }
)
it('surfaces the original billing error if entitlement restoration fails', async () => {
  f.rows = [[], [{ currentPeriodCost: '12.5', grantedOnboardingAllowanceUsd: '5' }]]
  await expect(getPersonalBillingSnapshot('user_123')).rejects.toThrow(
    'No active personal subscription found for billed user user_123'
  )
})
it.each([false, true])('looks up the exact Stripe subscription, mapped=%s', async (mapped) => {
  const row = {
    id: 'sub_123',
    stripeSubscriptionId: 'stripe_sub_123',
    tier: { id: 'tier_default' },
  }
  f.rows = [mapped ? [row] : []]
  await expect(getSubscriptionByStripeSubscriptionId('stripe_sub_123')).resolves.toEqual(
    mapped ? row : null
  )
  expect(new PgDialect().sqlToQuery(f.where.mock.calls[0][0])).toMatchObject({
    sql: '"subscription"."stripe_subscription_id" = $1',
    params: [row.stripeSubscriptionId],
  })
  expect(f.hydrate).toHaveBeenCalledWith(mapped ? [row] : [])
})
it.each([0, 10, 40])(
  'seeds configured $%s default balances through insert-only conflicts',
  async (allowance) => {
    f.settings.mockResolvedValue({ onboardingAllowanceUsd: allowance })
    f.rows = [[{ id: 'user_123' }], [], [], [], [restored]]
    expect(await backfillDefaultUserSubscriptions()).toBe(1)
    expect(f.writes).toEqual([
      expect.objectContaining({
        values: expect.objectContaining({
          id: restored.id,
          stripeCustomerId: null,
          plan: 'tier_default',
          billingTierId: 'tier_default',
          referenceType: 'user',
          referenceId: 'user_123',
          status: 'active',
          metadata: expect.objectContaining({
            source: 'default-tier',
            usageSubscription: expect.objectContaining({
              stripeSubscriptionId: null,
              tier: expect.objectContaining({ isDefault: true }),
            }),
          }),
        }),
      }),
      {
        target: userStats.userId,
        values: {
          id: expect.any(String),
          userId: 'user_123',
          grantedOnboardingAllowanceUsd: String(allowance),
          customUsageLimit: String(allowance),
        },
      },
    ])
  }
)
