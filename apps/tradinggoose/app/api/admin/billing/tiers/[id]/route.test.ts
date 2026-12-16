/** @vitest-environment node */
import { subscription, systemBillingTier, userStats } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ensureDefaultUserSubscription,
  getSubscribedPersonalUsageMinimumLimit,
} from '@/lib/billing/core/subscription'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import {
  accrueUserUsageCost,
  switchSubscriptionUsage,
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
  tier: vi.fn(),
  update: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
}))
const data = new Map<unknown, unknown>()
const tx = {
  select: (fields?: { count?: unknown }) => ({
    from: (table: unknown) => {
      const rows = data.has(table) ? [data.get(table)] : []
      const read = () =>
        Object.assign(rows, { for: () => rows, limit: () => rows, orderBy: () => rows })
      return { where: fields?.count ? f.count : read }
    },
  }),
  update: f.update,
  insert: () => ({ values: f.set }),
} as unknown as UsageTransaction

vi.mock('@tradinggoose/db', () => ({ db: { transaction: f.transaction } }))
vi.mock('@/lib/admin/billing/authorization', () => ({
  requireAdminBillingUserId: async () => 'admin',
}))
vi.mock('@/lib/admin/billing/stripe-identifiers', () => ({
  isBillingTierStripeIdentifierError: () => false,
  validateBillingTierStripeCatalog: vi.fn(),
  validateBillingTierStripeMutation: f.tier,
}))
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({}),
  getBillingGateState: async () => ({ stripeConfigured: true }),
  isBillingEnabledForRuntime: f.enabled,
}))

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
  seatMode: 'adjustable',
  monthlyPriceUsd: 49,
  yearlyPriceUsd: 499,
  seatCount: 5,
  seatMaximum: 20,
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
    f.tier.mockResolvedValue({ ...tier, monthlyPriceUsd: '49', yearlyPriceUsd: '499' })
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
    expect(f.tier).not.toHaveBeenCalled()
    expect(f.transaction).not.toHaveBeenCalled()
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
    ['stripeMonthlyPriceId', 'price_replacement', {}],
    ['monthlyPriceUsd', 1, {}],
    ['seatCount', 6, { seatMode: 'fixed', seatMaximum: null }],
    ['seatCount', 6, {}],
    ['seatMaximum', 19, { status: 'archived' }],
    ['seatMaximum', 20, { seatMaximum: null }],
  ] as const)(
    'protects activated %s from incompatible edits (%j, %j)',
    async (field, value, current) => {
      if (field === 'seatCount' || field === 'seatMaximum')
        f.tier.mockResolvedValueOnce({ ...tier, ...current })
      else f.count.mockResolvedValueOnce([{ count: 0 }])
      expect(await rejected({ ...current, [field]: value })).toBe(
        `Cannot change ${field} after a tier has been activated. Duplicate the tier and archive the old tier instead.`
      )
    }
  )

  it.each([
    ['draft', { seatCount: 6, seatMaximum: 10 }],
    ['active', { seatCount: 3, seatMaximum: 25 }],
    ['active', { seatMaximum: null }],
  ] as const)('allows compatible %s seat edits %j', async (status, edit) => {
    f.tier.mockResolvedValueOnce({ ...tier, status })
    expect((await saveTier(edit)).status).toBe(200)
    expect(f.set).toHaveBeenCalledWith(expect.objectContaining(edit))
  })

  it.each(['existing', 'new'])('does not archive the %s default tier', async (kind) => {
    const existing = kind === 'existing'
    f.enabled.mockResolvedValueOnce(existing)
    if (existing) f.tier.mockResolvedValueOnce({ id: 'tier-default', isDefault: true })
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
      const stats = { currentPeriodCost: 2, grantedOnboardingAllowanceUsd: '7' }
      data.set(userStats, stats)
      data.set(subscription, row)
      data.set(systemBillingTier, { ...personal, id: 'old', stripeMonthlyPriceId: 'price_old' })
      const admit = () => resolveWorkspaceBillingContext({ actorUserId: userId }, tx)
      const before = await admit()
      data.set(subscription, { ...row, metadata: { usageSubscription: before.subscription } })

      f.tier.mockResolvedValueOnce(method === 'PATCH' ? { ...personal, isDefault: false } : null)
      const response = await saveTier(personal, 'replacement', method)
      expect(response.status).toBe(method === 'POST' ? 201 : 200)
      const [[clear], [selected]] = f.set.mock.calls
      expect(selected.isDefault).toBe(true)
      expect(f.set).toHaveBeenCalledTimes(2)
      data.set(systemBillingTier, { ...before.tier, ...clear })

      const fresh = await admit()
      const sub = fresh.subscription!
      expect(sub.tier.isDefault).toBe(false)
      f.where.mockReturnValue({
        returning: () => {
          const { params } = new PgDialect().sqlToQuery(f.set.mock.lastCall![0].currentPeriodCost)
          stats.currentPeriodCost += Number(params[0])
          return [stats]
        },
      })
      for (const billingContext of [fresh, before])
        await accrueUserUsageCost({ userId, cost: 1, reason: 'usage', billingContext }, tx)
      expect(getSubscribedPersonalUsageMinimumLimit({ subscription: sub, ...stats })).toBe(7)
      const paid = { ...sub, stripeSubscriptionId: 'sub_paid' }
      const next = await switchSubscriptionUsage(sub, paid, tx)
      expect(next.usageSettlements![usagePeriodKey(before.subscription!)]).toMatchObject({
        settled: true,
        onboardingAllowanceUsd: 7,
        currentPeriodCost: 4,
      })
      expect(f.set.mock.lastCall![0]).toMatchObject({ grantedOnboardingAllowanceUsd: '3' })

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
