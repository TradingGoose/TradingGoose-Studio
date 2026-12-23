/** @vitest-environment node */
import { subscription, userRateLimits } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { checkApiEndpointRateLimit } from '@/lib/api/rate-limit'
import { type BillingTierRecord, toBillingTierSummary } from '../tiers'
import {
  getActiveSubscriptionForReference,
  getPersonalBillingSnapshot,
  getSubscribedPersonalUsageMinimumLimit,
  personalCap,
} from './subscription'

const f = vi.hoisted(() => ({
  rows: [] as any[][],
  writes: [] as { values: any; target: unknown }[],
  settings: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => {
  const db = {
    select: () => {
      const q: any = Promise.resolve(f.rows.shift() ?? [])
      q.from = q.for = q.limit = q.orderBy = () => q
      q.where = () => q
      return q
    },
    insert: () => ({
      values: (values: any) => ({
        onConflictDoUpdate: ({ target }: any) => ({
          returning() {
            f.writes.push({ values, target })
            return [values]
          },
        }),
        onConflictDoNothing: ({ target }: any) => f.writes.push({ values, target }),
      }),
    }),
  }
  return { db: { ...db, transaction: (write: any) => write(db) } }
})
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: f.settings,
  isBillingEnabledForRuntime: async () => (await f.settings()).billingEnabled,
}))
const tier = {
  id: 'tier_default',
  apiEndpointRateLimitPerMinute: 10,
  isDefault: true,
  ownerType: 'user',
  includedUsageLimitUsd: '40',
}
const restored = {
  id: 'sub_default_user_123',
  referenceType: 'user',
  referenceId: 'user_123',
  status: 'active',
  stripeSubscriptionId: null,
  billingTierId: tier.id,
}
beforeEach(() => {
  vi.clearAllMocks()
  f.rows = []
  f.writes = []
  f.settings.mockResolvedValue({ billingEnabled: true })
})
it.each([25, 18, 0])('keeps the default tier from replenishing a $%s grant', (grant) => {
  const minimum = getSubscribedPersonalUsageMinimumLimit({
    subscription: { ...restored, tier } as any,
    grantedOnboardingAllowanceUsd: String(grant),
  })
  expect(minimum).toBe(grant)
  const cap = personalCap({ ...restored, tier } as any, {
    grantedOnboardingAllowanceUsd: String(grant),
    customUsageLimit: '100',
  })
  expect(new PgDialect().sqlToQuery(cap)).toMatchObject({
    sql: 'greatest($1::numeric, $2::numeric)',
    params: [String(minimum), '100'],
  })
})
it('keeps optional prices nullable and zero multipliers explicit, and rejects invalid amounts', () => {
  const configured = {
    ...tier,
    monthlyPriceUsd: null,
    copilotCostMultiplier: '0',
  } as BillingTierRecord
  expect(toBillingTierSummary(configured)).toMatchObject({
    monthlyPriceUsd: null,
    copilotCostMultiplier: 0,
  })
  for (const invalid of ['-1', '2usd', ' ', 'NaN'])
    expect(() => toBillingTierSummary({ ...configured, copilotCostMultiplier: invalid })).toThrow(
      'Invalid billing amount'
    )
})
it('uses the paid subscription allowance for personal limits', () => {
  const subscription = { stripeSubscriptionId: 'paid', tier: { ...tier, isDefault: false } }
  const minimum = getSubscribedPersonalUsageMinimumLimit({
    subscription: subscription as any,
    grantedOnboardingAllowanceUsd: '18',
  })
  expect(minimum).toBe(40)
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
const missingSubscription = () => [[], [{ id: 'user_123' }], [], [], [], [tier], [restored], [tier]]

it('applies the default tier on the first API request after enabling billing', async () => {
  const request = () => checkApiEndpointRateLimit('user_123', 'logs')
  f.settings.mockResolvedValueOnce({ billingEnabled: false })
  f.rows = missingSubscription()
  expect(await request()).toMatchObject({ allowed: true, limit: Number.MAX_SAFE_INTEGER })
  expect(f.writes).toEqual([])
  expect(await request()).toMatchObject({ allowed: true, limit: 10, remaining: 9 })
  expect(f.writes).toMatchObject([
    { target: subscription.id, values: restored },
    {
      target: userRateLimits.referenceId,
      values: { referenceId: 'user_123:logs', apiEndpointRequests: 1 },
    },
  ])
})

it('preserves the API limiter default when no personal tier exists', async () => {
  f.rows = [[], [{ id: 'user_123' }], [], [], [], []]
  expect(await checkApiEndpointRateLimit('user_123', 'logs')).toMatchObject({
    allowed: true,
    limit: Number.MAX_SAFE_INTEGER,
    remaining: Number.MAX_SAFE_INTEGER,
  })
  expect(f.writes).toEqual([])
})

it.each([false, true])(
  'restores missing personal entitlement only when billing is enabled: %s',
  async (enabled) => {
    f.settings.mockResolvedValue({ billingEnabled: enabled })
    f.rows = enabled ? missingSubscription() : [[]]
    expect(
      await getActiveSubscriptionForReference({ referenceType: 'user', referenceId: 'user_123' })
    ).toEqual(enabled ? { ...restored, tier } : null)
    expect(f.writes).toHaveLength(enabled ? 1 : 0)
    if (enabled)
      expect(f.writes[0]).toMatchObject({
        target: subscription.id,
        values: {
          ...restored,
          stripeCustomerId: null,
          plan: tier.id,
          metadata: { source: 'default-tier', usageSubscription: { ...restored, tier } },
        },
      })
  }
)
it('surfaces the original billing error if entitlement restoration fails', async () => {
  f.rows = [[], [{ currentPeriodCost: '12.5', grantedOnboardingAllowanceUsd: '5' }]]
  await expect(getPersonalBillingSnapshot('user_123')).rejects.toThrow(
    'No active personal subscription found for billed user user_123'
  )
})
