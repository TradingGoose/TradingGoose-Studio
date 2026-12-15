/** @vitest-environment node */
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { getOrganizationBillingData, getOrganizationMinimumUsageLimitUsd } from './organization'

const f = vi.hoisted(() => ({
  rows: [] as any[][],
  innerJoin: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  enabled: true,
  subscription: null as any,
  seats: vi.fn(),
  summary: vi.fn(),
  allowance: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => {
      const result = f.rows.shift() ?? []
      const query: any = {
        from: () => query,
        innerJoin: f.innerJoin,
        leftJoin: () => query,
        where: f.where,
        limit: async () => result,
        then: (resolve: any) => Promise.resolve(result).then(resolve),
      }
      return query
    },
  },
}))
vi.mock('@/lib/billing/core/billing', () => ({
  getBillingTierPricing: () => ({ basePrice: 99 }),
  getOrganizationSubscription: async () => f.subscription,
}))
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({
    billingEnabled: f.enabled,
    usageWarningThresholdPercent: 80,
  }),
}))
vi.mock('@/lib/billing/validation/seat-management', () => ({ getOccupiedSeatCount: f.seats }))
vi.mock('@/lib/billing/tiers', () => ({
  canTierEditUsageLimit: () => false,
  getSubscriptionUsageAllowanceUsd: f.allowance,
  getTierUsageAllowanceUsd: () => 80,
  toBillingTierSummary: f.summary,
}))
const identity = (userId: string) => ({
  userId,
  userName: userId,
  userEmail: `${userId}@example.com`,
})
const roster = (userId: string) => ({ ...identity(userId), role: 'member' })
const member = (userId: string, cost: number) => ({
  ...identity(userId),
  currentPeriodCost: cost,
  lastActive: new Date(0),
})
beforeEach(() => {
  vi.clearAllMocks()
  f.enabled = true
  f.subscription = {
    id: 'sub_123',
    status: 'active',
    seats: null,
    tier: {
      id: 'tier_org_individual',
      ownerType: 'organization',
      displayName: 'Team Individual',
      status: 'archived',
      usageScope: 'individual',
      seatMode: 'adjustable',
      seatCount: null,
      seatMaximum: null,
      stripeMonthlyPriceId: 'price_team',
    },
  }
  f.rows = [
    [{ id: 'org_123', name: 'Trading Goose', orgUsageLimit: '80' }],
    [{ id: 'org_123' }],
    [{ organizationId: 'org_123', currentPeriodCost: 999 }],
    [roster('user_1'), roster('user_2')],
    [member('user_1', 80), member('user_2', 40)],
  ]
  f.seats.mockResolvedValue(3)
  f.allowance.mockReturnValue(80)
  f.summary.mockImplementation((tier) => ({
    ...tier,
    hasStripeMonthlyPriceId: Boolean(tier.stripeMonthlyPriceId),
  }))
})
it.each([
  { actors: [], usage: 120, percent: 75 },
  { actors: [member('guest', 13), member('former', 5)], usage: 138, percent: 86.25 },
  {
    actors: Array.from({ length: 8 }, (_, i) => member(`former_${i}`, 0)),
    usage: 120,
    percent: 75,
  },
])(
  'reports $actors.length non-member ledgers without adding seats or team allowance',
  async ({ actors, usage, percent }) => {
    f.rows[4].push(...actors)
    const result = await getOrganizationBillingData('org_123')
    expect(result).toMatchObject({
      usedSeats: 3,
      totalSeats: 1,
      totalCurrentUsage: usage,
      averageUsagePerMember: usage / 2,
      totalUsageLimit: 160,
      warningThresholdPercent: 80,
      minimumUsageLimit: 80,
      subscriptionTier: { status: 'archived', hasStripeMonthlyPriceId: true },
    })
    expect(result?.members).toHaveLength(2 + actors.length)
    expect(result?.members.every((row) => row.usageLimit === 80)).toBe(true)
    expect(result?.members.slice(2)).toMatchObject(
      actors.map(({ currentPeriodCost, ...actor }) => ({
        ...actor,
        currentUsage: currentPeriodCost,
        role: null,
        joinedAt: null,
      }))
    )
    expect(f.summary).toHaveBeenCalledWith(expect.objectContaining({ id: 'tier_org_individual' }))
    expect((result!.totalCurrentUsage / result!.totalUsageLimit) * 100).toBe(percent)
  }
)
it('reports more historical actors than fit in one parameter list', async () => {
  const count = 65_535
  f.rows[4] = f.rows[4].concat(Array.from({ length: count }, (_, i) => member(`former_${i}`, 0)))
  const result = await getOrganizationBillingData('org_123')
  expect(result?.members.length).toBe(count + 2)
  expect(result?.averageUsagePerMember).toBe(60)
  const dialect = new PgDialect()
  expect(dialect.sqlToQuery(f.innerJoin.mock.lastCall![1]).sql).toBe(
    '"organization_member_billing_ledger"."user_id" = "user"."id"'
  )
  expect(dialect.sqlToQuery(f.where.mock.lastCall![0]).params).toEqual(['org_123'])
})

it('preserves retained usage without a current roster', async () => {
  f.rows[3] = []
  expect(await getOrganizationBillingData('org_123')).toMatchObject({
    totalCurrentUsage: 120,
    averageUsagePerMember: 0,
    totalUsageLimit: 0,
  })
})

it.each(['individual', 'pooled'])(
  'retains member usage when billing is disabled with a %s subscription',
  async (scope) => {
    f.enabled = false
    f.subscription.tier.usageScope = scope
    f.rows[4].push(member('former', 5))
    const result = await getOrganizationBillingData('org_123')
    expect(result).toMatchObject({
      subscriptionTier: null,
      subscriptionStatus: null,
      seatMode: null,
      totalCurrentUsage: 125,
      averageUsagePerMember: 62.5,
      totalUsageLimit: Number.MAX_SAFE_INTEGER,
      billingBlocked: false,
    })
    expect(result?.members).toHaveLength(scope === 'pooled' ? 2 : 3)
    expect(result?.members.slice(0, 2)).toMatchObject([
      { currentUsage: 80, usageLimit: Number.MAX_SAFE_INTEGER },
      { currentUsage: 40, usageLimit: Number.MAX_SAFE_INTEGER },
    ])
  }
)
it('uses only the organization ledger for active pooled billing', async () => {
  f.subscription.tier.usageScope = 'pooled'
  expect(await getOrganizationBillingData('org_123')).toMatchObject({
    totalCurrentUsage: 999,
    averageUsagePerMember: 499.5,
    members: [{ currentUsage: 0 }, { currentUsage: 0 }],
  })
})
it('reports occupied seats without a subscription', async () => {
  f.subscription = null
  f.rows[3] = [roster('user_1')]
  f.rows[4] = [member('user_1', 1)]
  const result = await getOrganizationBillingData('org_123')
  expect(result).toMatchObject({
    subscriptionTier: null,
    subscriptionStatus: null,
    usedSeats: 3,
    totalUsageLimit: 0,
  })
  expect(f.seats).toHaveBeenCalledWith('org_123')
  expect(result?.members).toEqual([expect.objectContaining({ usageLimit: 0, isOverLimit: true })])
})
it.each([87.456, 0])(
  'rounds the subscription allowance %s instead of recurring seat prices',
  (allowance) => {
    f.allowance.mockReturnValue(allowance)
    expect(getOrganizationMinimumUsageLimitUsd(null)).toBe(Math.round(allowance * 100) / 100)
  }
)
