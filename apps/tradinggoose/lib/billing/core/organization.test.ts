/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pg-proxy'
import { beforeEach, expect, it, vi } from 'vitest'
import { getOrganizationBillingData } from './organization'

const f = vi.hoisted(() => ({
  rows: [] as any[][],
  innerJoin: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  enabled: true,
  subscription: null as any,
  summary: vi.fn(),
  allowance: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
      const {
        sql,
        params: [total, count],
      } = new PgDialect().sqlToQuery(query)
      expect(sql).toBe('select round($1::numeric / nullif($2::numeric,0), 2)::text as amount')
      const average = count === 1 ? total : Number(total) / Number(count)
      const round = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 2 })
      return [{ amount: count ? round.format(average as number) : null }]
    },
    select: (fields?: { total?: Parameters<PgDialect['sqlToQuery']>[0] }) => {
      const result = f.rows.shift() ?? []
      if (fields?.total && result.length) {
        expect(new PgDialect().sqlToQuery(fields.total).sql).toContain(
          'sum("organization_member_billing_ledger"."current_period_cost") over ()'
        )
        result[0].total =
          result.length === 1
            ? result[0].currentPeriodCost
            : result.reduce((sum, row) => sum + Number(row.currentPeriodCost), 0)
      }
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
  getOrganizationSubscription: async () => f.subscription,
}))
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({
    billingEnabled: f.enabled,
    usageWarningThresholdPercent: 80,
  }),
}))
vi.mock('@/lib/billing/tiers', () => ({
  getTierBasePrice: () => 99,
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
const member = (userId: string, cost: number | string) => ({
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
    billingInterval: 'year',
    seats: 2,
    tier: {
      id: 'tier_org_individual',
      ownerType: 'organization',
      displayName: 'Team Individual',
      status: 'archived',
      usageScope: 'individual',
      stripeMonthlyPriceId: 'price_team',
    },
  }
  f.rows = [
    [{ id: 'org_123', name: 'Trading Goose', orgUsageLimit: '80' }],
    [{ organizationId: 'org_123', currentPeriodCost: 999, billingBlocked: true }],
    [roster('user_1'), roster('user_2')],
    [member('user_1', 80), member('user_2', 40)],
  ]
  f.allowance.mockReturnValue(80)
  f.summary.mockImplementation((tier) => ({
    ...tier,
    hasStripeMonthlyPriceId: Boolean(tier.stripeMonthlyPriceId),
  }))
})
it('reports only selected-team dates for current and historical actors', async ({
  onTestFinished,
}) => {
  let personal = new Date(1)
  const selected = new Date(2)
  const other = { org: 'other', date: new Date(0) }
  const activity = [other, { org: 'org_123', date: selected }]
  const queries: string[] = []
  const store = drizzle(async (sql, params) => {
    queries.push(sql)
    if (sql.includes('from "member"')) {
      const date = sql.includes('user_stats') ? personal : null
      return {
        rows: ['a', 'b'].map((id) => [id, id, `${id}@example.com`, 'member', new Date(0), date]),
      }
    }
    expect(sql).toContain('where "organization_member_billing_ledger"."organization_id" =')
    expect(params).toEqual(['org_123'])
    const date = activity.find((row) => row.org === params[0])?.date
    return {
      rows: [
        ['a', 'a', 'a@example.com', '0', date, '5'],
        ['former', 'former', 'f@example.com', '5', new Date(0), '5'],
      ],
    }
  })
  const select = db.select
  const mock = vi
    .spyOn(db, 'select')
    .mockImplementation((fields) => (fields ? store.select(fields) : select(fields)))
  onTestFinished(() => mock.mockRestore())
  const rows = f.rows.slice(0, 2)
  const read = () => {
    f.rows = [...rows]
    return getOrganizationBillingData('org_123')
  }
  const report = await read()
  expect(report?.members).toMatchObject([
    { userId: 'former', lastActive: new Date(0), role: null, joinedAt: null },
    { userId: 'a', lastActive: selected, currentUsage: 0, role: 'member', joinedAt: new Date(0) },
    { userId: 'b', lastActive: null },
  ])
  personal = new Date(3)
  expect(await read()).toEqual(report)
  other.date = new Date(4)
  expect(await read()).toEqual(report)
  expect(queries.join(' ')).not.toContain('user_stats')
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
    f.rows[3].push(...actors)
    const result = await getOrganizationBillingData('org_123')
    expect(result).toMatchObject({
      billingBlocked: true,
      billingInterval: 'year',
      totalSeats: 2,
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
  f.rows[3] = f.rows[3].concat(Array.from({ length: count }, (_, i) => member(`former_${i}`, 0)))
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
  f.rows[2] = []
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
    f.rows[3].push(member('former', 5))
    const result = await getOrganizationBillingData('org_123')
    expect(result).toMatchObject({
      subscriptionTier: null,
      subscriptionStatus: null,
      billingBlocked: false,
      totalCurrentUsage: 125,
      averageUsagePerMember: 62.5,
      totalUsageLimit: Number.MAX_SAFE_INTEGER,
    })
    expect(result?.members).toHaveLength(scope === 'pooled' ? 2 : 3)
    expect(result?.members.slice(0, 2)).toMatchObject([
      { currentUsage: 80, usageLimit: Number.MAX_SAFE_INTEGER, lastActive: new Date(0) },
      { currentUsage: 40, usageLimit: Number.MAX_SAFE_INTEGER, lastActive: new Date(0) },
    ])
  }
)
it('uses only the organization ledger for active pooled billing', async () => {
  f.subscription.tier.usageScope = 'pooled'
  expect(await getOrganizationBillingData('org_123')).toMatchObject({
    billingBlocked: true,
    totalCurrentUsage: 999,
    averageUsagePerMember: 499.5,
    members: [
      { currentUsage: 0, lastActive: null },
      { currentUsage: 0, lastActive: null },
    ],
  })
  expect(f.rows).toHaveLength(1)
})
it('reports occupied seats without a subscription', async () => {
  f.subscription = null
  f.rows[2] = [roster('user_1')]
  f.rows[3] = [member('user_1', 1)]
  const result = await getOrganizationBillingData('org_123')
  expect(result).toMatchObject({
    subscriptionTier: null,
    subscriptionStatus: null,
    totalSeats: 1,
    totalUsageLimit: 0,
  })
  expect(result?.members).toMatchObject([
    { usageLimit: 0, isOverLimit: true, lastActive: new Date(0) },
  ])
})
it('rounds cumulative usage to cents only after summing exact decimals', async () => {
  const rows = structuredClone(f.rows)
  Object.assign(f.rows[1][0], {
    currentPeriodCost: '1.005',
    lastPeriodCost: '1.004999999999999999',
  })
  f.rows[3] = [member('user_1', 0.0025), member('user_2', 1.0025)]
  const report = await getOrganizationBillingData('org_123')
  expect(report!.totalCurrentUsage * 100).toBe(101)
  expect(report!.currentPeriodCost * 100).toBe(101)
  expect(report!.lastPeriodCost * 100).toBe(100)
  f.rows = [rows[0], rows[1], [roster('a')], [member('a', '1.004999999999999999')]]
  expect(await getOrganizationBillingData('org_123')).toMatchObject({
    totalCurrentUsage: 1,
    averageUsagePerMember: 1,
  })
})
it.each([
  [87.456, 87.46],
  [1.005, 1.01],
  [0, 0],
])(
  'rounds the subscription allowance %s instead of recurring seat prices',
  async (allowance, expected) => {
    f.allowance.mockReturnValue(allowance)
    expect(await getOrganizationBillingData('org_123')).toMatchObject({
      minimumUsageLimit: expected,
      seatPriceUsd: 99,
    })
  }
)
