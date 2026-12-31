/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { beforeEach, expect, it, vi } from 'vitest'
import { syncSubscriptionBillingTierFromStripeSubscription } from './persistence'

const f = vi.hoisted(() => ({ rows: [] as any[][], select: vi.fn(), set: vi.fn() }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: f.select,
    update: () => ({ set: f.set }),
  },
}))
const tier = {
  id: 'tier_team',
  displayName: 'Team',
  ownerType: 'organization',
  stripeMonthlyPriceId: 'price_monthly',
  stripeYearlyPriceId: 'price_yearly',
}
const item = (id: string, recurring = true) => ({ price: { id, recurring: recurring ? {} : null } })
const value = (items = [item('price_yearly')]) => ({
  id: 'sub_stripe',
  customer: 'customer_signed',
  items: { data: items },
})
beforeEach(() => {
  vi.clearAllMocks()
  f.rows = [[tier], [{ stripeCustomerId: 'customer_signed' }]]
  f.select.mockImplementation(() => ({
    from: () => ({ where: () => ({ limit: async () => f.rows.shift() ?? [] }) }),
  }))
  f.set.mockReturnValue({ where: async () => {} })
})
const record = {
  id: 'sub_local',
  periodEnd: null,
  referenceId: 'org_team',
  referenceType: 'organization',
  stripeSubscriptionId: 'sub_stripe',
  stripeCustomerId: 'cus_previous',
} as const
const sync = (remote = value(), source: 'creation' | 'update' | 'deletion' = 'update') =>
  syncSubscriptionBillingTierFromStripeSubscription(record, remote as never, db, source)
it.each([
  ['creation', record.stripeCustomerId],
  ['update', record.stripeCustomerId],
  ['deletion', 'customer_signed'],
] as const)('rejects the wrong team Customer for %s', async (source, customer) => {
  await expect(sync({ ...value(), customer }, source)).rejects.toThrow('Customer')
  expect(f.set).not.toHaveBeenCalled()
})
it('uses the signed recurring price and canonical Customer', async () => {
  await expect(sync()).resolves.toMatchObject({ tier })
  expect(f.set).toHaveBeenCalledWith({
    billingTierId: 'tier_team',
    referenceType: 'organization',
    stripeCustomerId: 'customer_signed',
  })
})
it.each(['creation', 'update'] as const)('requires a live organization for %s', async (source) => {
  f.rows[1] = []
  await expect(sync(value(), source)).rejects.toThrow('does not reference an organization')
  expect(f.set).not.toHaveBeenCalled()
})
it.each(['subscription', 'owner type'])('rejects a different %s on cancellation', async (field) => {
  const remote = value()
  if (field === 'subscription') remote.id = 'sub_other'
  else {
    remote.customer = record.stripeCustomerId
    f.rows[0] = [{ ...tier, ownerType: 'user' }]
  }
  await expect(sync(remote, 'deletion')).rejects.toThrow('original subscription')
  expect(f.set).not.toHaveBeenCalled()
})
it.each([
  ['unmapped', 'matched 0 billing tiers'],
  ['ambiguous', 'matched 2 billing tiers'],
  ['one-time', 'has no recurring price'],
  ['multi-item', 'one tier price item'],
])('rejects %s subscription shape without persistence', async (kind, error) => {
  if (kind === 'unmapped') f.rows[0] = []
  if (kind === 'ambiguous') f.rows[0].push({ ...tier, id: 'tier_other' })
  const input =
    kind === 'one-time'
      ? value([item('price_monthly', false)])
      : kind === 'multi-item'
        ? value([item('price_monthly'), item('price_yearly')])
        : value()
  await expect(sync(input)).rejects.toThrow(error)
  expect(f.set).not.toHaveBeenCalled()
})
