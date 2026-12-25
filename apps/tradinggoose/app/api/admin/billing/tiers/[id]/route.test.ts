/** @vitest-environment node */
import { subscription, systemBillingTier, userStats } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toBillingTierDisplay } from '@/lib/billing/catalog'
import {
  ensureDefaultUserSubscription,
  getSubscribedPersonalUsageMinimumLimit,
} from '@/lib/billing/core/subscription'
import { getPlans } from '@/lib/billing/plans'
import { formatBillingPriceLabel } from '@/lib/billing/public-catalog'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import { getTierBasePrice, isFreeBillingTier } from '@/lib/billing/tiers'
import {
  accrueUserUsageCost,
  closeUsagePeriod,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { resolveWorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { POST } from '../route'
import * as route from './route'

const f = vi.hoisted(() => ({
  enabled: vi.fn(async () => true),
  count: vi.fn(async () => [{ count: 3 }]),
  transaction: vi.fn(),
  lock: vi.fn(),
  price: vi.fn(),
  update: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
}))
const data = new Map<unknown, unknown>()
const tx = {
  execute: f.lock,
  select: (fields?: { count?: unknown; id?: unknown }) => ({
    from: (table: unknown) => {
      const rows = !fields?.id && data.has(table) ? [data.get(table)] : []
      const read = () =>
        Object.assign(rows, { for: () => rows, limit: () => rows, orderBy: () => rows })
      return { where: fields?.count ? f.count : read }
    },
  }),
  update: f.update,
  insert: () => ({ values: f.set }),
} as unknown as UsageTransaction

vi.mock('@tradinggoose/db', () => ({
  db: { transaction: f.transaction, select: () => tx.select() },
}))
vi.mock('@/lib/admin/billing/authorization', () => ({
  requireAdminBillingUserId: async () => 'admin',
}))
vi.mock('@/lib/system-services/stripe-runtime', () => ({
  stripeClient: { prices: { retrieve: f.price } },
}))
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({}),
  getBillingGateState: async () => ({ stripeConfigured: true, billingEnabled: true }),
  isBillingEnabledForRuntime: f.enabled,
}))

const monthly = { interval: 'month', interval_count: 1, usage_type: 'licensed' }
const yearly = { ...monthly, interval: 'year' }
const price = {
  active: true,
  billing_scheme: 'per_unit',
  recurring: monthly,
  product: 'prod_tier',
  currency: 'usd',
  unit_amount: 4900,
}
const personal = {
  ...EMPTY_BILLING_TIER_SUMMARY,
  description: 'Personal',
  accessCode: null,
  status: 'active',
  monthlyPriceUsd: 0,
  includedUsageLimitUsd: 100,
  storageLimitGb: 100,
  concurrencyLimit: 10,
  workflowExecutionTimeLimitSeconds: null,
  stripeMonthlyPriceId: 'price_monthly',
  stripeYearlyPriceId: null,
  stripeProductId: null,
  syncRateLimitPerMinute: 120,
  asyncRateLimitPerMinute: 60,
  apiEndpointRateLimitPerMinute: 300,
  isPublic: true,
  isDefault: true,
}
const tier = {
  ...personal,
  ownerType: 'organization',
  usageScope: 'pooled',
  monthlyPriceUsd: 49,
  yearlyPriceUsd: 499,
  stripeYearlyPriceId: 'price_yearly',
  canConfigureSso: true,
  pricingFeatures: [{ icon: 'headphones', text: 'Priority support' }],
  isDefault: false,
}

function saveTier(changes: Record<string, unknown>, id = 'tier-pro', method = 'PATCH') {
  const body = JSON.stringify({ ...tier, ...changes })
  const url = 'http://localhost/api/admin/billing/tiers'
  if (method === 'POST') return POST(new Request(url, { method, body }))
  return route.PATCH(new Request(`${url}/${id}`, { method, body }), {
    params: Promise.resolve({ id }),
  })
}

async function rejected(changes: Record<string, unknown>, id?: string) {
  const response = await saveTier(changes, id)
  expect(response.status).toBe(409)
  expect(f.transaction).toHaveBeenCalledOnce()
  expect(f.update).not.toHaveBeenCalled()
  return (await response.json()).error
}

describe('Admin billing tiers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    data.clear()
    f.where.mockReset()
    data.set(systemBillingTier, { ...tier, monthlyPriceUsd: '49', yearlyPriceUsd: '499' })
    f.price.mockImplementation(async (id) => ({
      ...price,
      unit_amount: id === 'price_yearly' ? 49900 : 4900,
      recurring: id === 'price_yearly' ? yearly : monthly,
    }))
    f.set.mockReturnValue({ where: f.where })
    f.update.mockReturnValue({ set: f.set })
    f.transaction.mockImplementation(async (callback) => callback(tx))
  })

  it.each([
    ['stripeMonthlyPriceId', 'Stripe yearly prices require a Stripe monthly price ID'],
    ['includedUsageLimitUsd', 'Billing tiers must configure an included usage limit'],
  ])('rejects a missing %s before starting a transaction', async (field, error) => {
    const response = await saveTier({ [field]: null })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error })
    expect(f.price).not.toHaveBeenCalled()
    expect(f.transaction).not.toHaveBeenCalled()
  })

  it.each([
    ['POST', 'price_monthly', personal, { recurring: null }],
    ['POST', 'price_monthly', personal, { unit_amount: 4900 }],
    ...(['POST', 'PATCH'] as const).map(
      (method) =>
        [
          method,
          'price_monthly',
          { ...personal, isDefault: false, monthlyPriceUsd: 49 },
          { transform_quantity: { divide_by: 5, round: 'down' } },
        ] as const
    ),
    ['POST', 'price_monthly', tier, { currency: 'eur' }],
    ['POST', 'price_monthly', tier, { transform_quantity: { divide_by: 5, round: 'up' } }],
    ['PATCH', 'price_yearly', tier, { billing_scheme: 'tiered' }],
    ['PATCH', 'price_yearly', tier, { unit_amount: 499 }],
    ['POST', 'price_monthly', tier, { recurring: { ...monthly, usage_type: 'metered' } }],
    ['POST', 'price_monthly', tier, { recurring: yearly }],
    ['PATCH', 'price_yearly', tier, { recurring: monthly }],
    ['PATCH', 'price_monthly', personal, { recurring: { ...monthly, interval_count: 12 } }],
    ['POST', 'price_yearly', tier, { active: false }],
    ['PATCH', 'price_monthly', tier, null],
    ['PATCH', 'price_yearly', { ...tier, stripeProductId: price.product }, { product: 'prod_b' }],
  ] as const)('%s rejects invalid %s before activation', async (method, id, input, invalid) => {
    data.set(systemBillingTier, { ...input, status: 'draft' })
    if (id === 'price_yearly') f.price.mockResolvedValueOnce(price)
    if (invalid)
      f.price.mockResolvedValueOnce({
        ...price,
        recurring: id === 'price_yearly' ? yearly : monthly,
        unit_amount: id === 'price_yearly' ? 49900 : input.monthlyPriceUsd * 100,
        ...invalid,
      })
    else f.price.mockRejectedValueOnce({ code: 'resource_missing' })
    const response = await saveTier(input, undefined, method)
    expect(response.status).toBe(400)
    expect((await response.json()).error).toContain(id)
    expect(f.transaction).not.toHaveBeenCalled()
  })

  it('skips Stripe for missing tiers and drafts', async () => {
    data.delete(systemBillingTier)
    expect((await saveTier({})).status).toBe(404)
    expect((await saveTier({ status: 'draft' }, undefined, 'POST')).status).toBe(201)
    expect(f.price).not.toHaveBeenCalled()
  })

  it.each([
    ['POST', 'draft', tier],
    ['PATCH', 'draft', { ...personal, isDefault: false, isPublic: false, accessCode: 'invite' }],
    ['PATCH', 'archived', tier],
  ] as const)(
    '%s activates %s tiers with blank amounts at the native Prices',
    async (method, status, input) => {
      const request = {
        ...input,
        monthlyPriceUsd: null,
        yearlyPriceUsd: null,
        stripeYearlyPriceId: 'price_yearly',
      }
      data.set(systemBillingTier, { ...request, status })
      f.price.mockResolvedValueOnce({ ...price, unit_amount: 25 })
      expect((await saveTier(request, 'tier-pro', method)).status).toBe(
        method === 'POST' ? 201 : 200
      )
      const saved = { id: 'tier-pro', ...f.set.mock.calls[0][0] }
      data.set(systemBillingTier, saved)
      const display = toBillingTierDisplay(saved)
      expect(display).toMatchObject({ monthlyPriceUsd: 0.25, yearlyPriceUsd: 499 })
      expect(formatBillingPriceLabel(display)).toBe('$0.25')
      expect(isFreeBillingTier(saved)).toBe(false)
      expect(getTierBasePrice(saved, 'year')).toBe(499)
      expect(await getPlans(tx)).toMatchObject(
        input.ownerType === 'organization'
          ? [{ seatPriceId: 'price_monthly' }, { seatPriceId: 'price_yearly' }]
          : [{ priceId: 'price_monthly', annualDiscountPriceId: 'price_yearly' }]
      )
      expect(f.price.mock.calls.flat()).toEqual(['price_monthly', 'price_yearly'])
    }
  )

  it('checks the Stripe amount when an undisplayed active price becomes the free default', async () => {
    const input = { ...personal, monthlyPriceUsd: null }
    data.set(systemBillingTier, { ...input, isDefault: false })
    expect((await saveTier(input)).status).toBe(400)
    expect(f.transaction).not.toHaveBeenCalled()
  })

  it('does not reactivate a tier archived while an active edit waits for the lock', async () => {
    const archived = { ...tier, status: 'archived' }
    f.lock.mockImplementationOnce(() => data.set(systemBillingTier, archived))
    expect(await rejected({})).toContain('status changed')
    expect(f.price).not.toHaveBeenCalled()
  })

  it.each(['workflow', 'function'])(
    'rejects zero %s multipliers on occupied tiers',
    async (kind) => {
      const message = await rejected({ [`${kind}ExecutionMultiplier`]: 0 })
      expect(message).toContain(`${kind} execution multiplier`)
      expect(message).toContain('Create a separate free tier')
    }
  )

  it('archives a tier that still has subscriptions', async () => {
    const response = await saveTier({ status: 'archived' })
    expect(response.status).toBe(200)
    expect(f.price).not.toHaveBeenCalled()
    expect(await response.json()).toEqual({ success: true })
    expect(f.count).toHaveBeenCalled()
    expect(f.enabled).toHaveBeenCalledWith(tx)
    expect(f.transaction).toHaveBeenCalledOnce()
    expect(f.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'archived', pricingFeatures: tier.pricingFeatures })
    )
    expect(f.where).toHaveBeenCalledOnce()
  })

  it('does not expose a hard-delete handler', () => {
    expect(route).not.toHaveProperty('DELETE')
  })

  it.each([
    ['stripeMonthlyPriceId', 'price_replacement'],
    ['monthlyPriceUsd', 1],
  ] as const)('protects activated %s from incompatible edits', async (field, value) => {
    f.count.mockResolvedValueOnce([{ count: 0 }])
    expect(await rejected({ [field]: value })).toBe(
      `Cannot change ${field} after a tier has been activated. Duplicate the tier and archive the old tier instead.`
    )
  })

  it.each(['POST', 'PATCH'])(
    '%s derives team seat settings from membership billing',
    async (method) => {
      const edit = { seatMode: 'fixed', seatCount: 6, seatMaximum: 10, includedUsageLimitUsd: 50 }
      expect((await saveTier(edit, 'tier-pro', method)).status).toBe(method === 'POST' ? 201 : 200)
      const prices = method === 'POST' ? ['price_monthly', 'price_yearly'] : []
      expect(f.price.mock.calls.flat()).toEqual(prices)
      expect(f.set.mock.calls[0][0]).toMatchObject({
        seatMode: 'adjustable',
        seatCount: 1,
        seatMaximum: null,
        includedUsageLimitUsd: '50',
      })
      if (method === 'PATCH') expect(f.update).toHaveBeenCalledExactlyOnceWith(systemBillingTier)
    }
  )

  it.each(['existing', 'new'])('does not archive the %s default tier', async (kind) => {
    const existing = kind === 'existing'
    f.enabled.mockResolvedValueOnce(existing)
    if (existing) data.set(systemBillingTier, personal)
    const changes = existing ? {} : personal
    expect(
      await rejected({ ...changes, status: 'archived' }, existing ? 'tier-default' : undefined)
    ).toBe('The default tier cannot be archived')
    expect(f.count).toHaveBeenCalledOnce()
  })

  it.each(['POST', 'PATCH'])(
    '%s preserves the admitted onboarding period when replacing the default',
    async (method) => {
      const userId = 'actor'
      const row = {
        id: 'sub',
        billingTierId: 'old',
        referenceType: 'user',
        referenceId: userId,
        stripeSubscriptionId: null,
        periodStart: new Date(),
      }
      const stats = {
        currentPeriodCost: '2',
        currentPeriodCopilotCost: '0',
        billedOverageThisPeriod: '0',
        grantedOnboardingAllowanceUsd: '7',
      }
      data.set(userStats, stats)
      data.set(subscription, row)
      data.set(systemBillingTier, { ...personal, id: 'old', stripeMonthlyPriceId: 'price_old' })
      const admit = () => resolveWorkspaceBillingContext({ actorUserId: userId }, tx)
      const before = await admit()
      data.set(subscription, { ...row, metadata: { usageSubscription: before.subscription } })

      if (method === 'PATCH')
        data.set(systemBillingTier, { ...personal, status: 'draft', isDefault: false })
      f.price.mockResolvedValueOnce({ ...price, unit_amount: 0 })
      const response = await saveTier(personal, 'replacement', method)
      expect(response.status).toBe(method === 'POST' ? 201 : 200)
      expect(f.price).toHaveBeenCalledExactlyOnceWith('price_monthly')
      expect(f.price).toHaveBeenCalledBefore(f.transaction)
      const [[clear], [selected]] = f.set.mock.calls
      expect(selected).toMatchObject({
        isDefault: true,
        seatMode: 'fixed',
        seatCount: null,
        seatMaximum: null,
      })
      expect(f.set).toHaveBeenCalledTimes(2)
      data.set(systemBillingTier, { ...before.tier, ...clear })

      const fresh = await admit()
      const sub = fresh.subscription!
      expect(sub.tier.isDefault).toBe(false)
      f.where.mockReturnValue({
        returning: () => {
          const { params } = new PgDialect().sqlToQuery(f.set.mock.lastCall![0].currentPeriodCost)
          stats.currentPeriodCost = String(Number(stats.currentPeriodCost) + Number(params[0]))
          return [stats]
        },
      })
      for (const billingContext of [fresh, before])
        await accrueUserUsageCost({ userId, cost: 1, reason: 'usage', billingContext }, tx)
      expect(getSubscribedPersonalUsageMinimumLimit({ subscription: sub, ...stats })).toBe(7)
      const next = await closeUsagePeriod(sub, tx)
      expect(next.usageSettlements![usagePeriodKey(before.subscription!)]).toMatchObject({
        onboardingAllowanceUsd: '7',
        currentPeriodCost: '4',
      })
      const reset = f.set.mock.calls.find(([values]) => values.lastPeriodCost === '4')![0]
      expect(new PgDialect().sqlToQuery(reset.grantedOnboardingAllowanceUsd).sql).toBe(
        'greatest(0, "user_stats"."granted_onboarding_allowance_usd" - "user_stats"."current_period_cost")'
      )

      data.delete(subscription)
      const replacement = { id: 'replacement', ...selected }
      data.set(systemBillingTier, replacement)
      f.set.mockImplementationOnce((values) => ({
        onConflictDoNothing: () => data.set(subscription, values),
      }))
      expect((await ensureDefaultUserSubscription('new', tx)).billingTierId).toBe(replacement.id)
    }
  )
})
