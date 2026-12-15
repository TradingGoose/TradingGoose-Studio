/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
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
const tx = { select: () => ({ from: () => ({ where: f.count }) }), update: f.update }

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
  getBillingGateState: async () => ({ stripeConfigured: true }),
  isBillingEnabledForRuntime: f.enabled,
}))

const tier = {
  ...EMPTY_BILLING_TIER_SUMMARY,
  displayName: 'Pro',
  description: 'Paid tier',
  accessCode: null,
  status: 'active',
  ownerType: 'organization',
  usageScope: 'pooled',
  seatMode: 'adjustable',
  monthlyPriceUsd: 49,
  yearlyPriceUsd: 499,
  includedUsageLimitUsd: 100,
  storageLimitGb: 100,
  concurrencyLimit: 10,
  workflowExecutionTimeLimitSeconds: null,
  seatCount: 5,
  seatMaximum: 20,
  stripeMonthlyPriceId: 'price_monthly',
  stripeYearlyPriceId: 'price_yearly',
  stripeProductId: null,
  syncRateLimitPerMinute: 120,
  asyncRateLimitPerMinute: 60,
  apiEndpointRateLimitPerMinute: 300,
  canConfigureSso: true,
  workflowModelCostMultiplier: 1.5,
  pricingFeatures: [{ icon: 'headphones', text: 'Priority support' }],
  isPublic: true,
  isDefault: false,
}

function patchTier(changes: Record<string, unknown>, id = 'tier-pro') {
  return route.PATCH(
    new Request(`http://localhost/api/admin/billing/tiers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ ...tier, ...changes }),
    }),
    { params: Promise.resolve({ id }) }
  )
}

async function rejected(changes: Record<string, unknown>, id?: string) {
  const response = await patchTier(changes, id)
  expect(response.status).toBe(409)
  expect(f.transaction).toHaveBeenCalledOnce()
  expect(f.update).not.toHaveBeenCalled()
  return (await response.json()).error
}

describe('PATCH /api/admin/billing/tiers/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    f.tier.mockResolvedValue({
      ...tier,
      id: 'tier-pro',
      includedUsageLimitUsd: '100',
      monthlyPriceUsd: '49',
      yearlyPriceUsd: '499',
    })
    f.set.mockReturnValue({ where: f.where })
    f.update.mockReturnValue({ set: f.set })
    f.transaction.mockImplementation(async (callback) => callback(tx))
  })

  it.each([
    ['stripeMonthlyPriceId', 'Stripe yearly prices require a Stripe monthly price ID'],
    ['includedUsageLimitUsd', 'Billing tiers must configure an included usage limit'],
  ])('rejects a missing %s before starting a transaction', async (field, error) => {
    const response = await patchTier({ [field]: null })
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
    const response = await patchTier({ status: 'archived' })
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
    expect((await patchTier(edit)).status).toBe(200)
    expect(f.set).toHaveBeenCalledWith(expect.objectContaining(edit))
  })

  it.each(['existing', 'new'])('does not archive the %s default tier', async (kind) => {
    const existing = kind === 'existing'
    f.enabled.mockResolvedValueOnce(existing)
    if (existing) f.tier.mockResolvedValueOnce({ id: 'tier-default', isDefault: true })
    const changes = existing
      ? {}
      : {
          ownerType: 'user',
          usageScope: 'individual',
          seatMode: 'fixed',
          monthlyPriceUsd: 0,
          yearlyPriceUsd: null,
          seatCount: null,
          seatMaximum: null,
          canConfigureSso: false,
          isDefault: true,
        }
    expect(
      await rejected({ ...changes, status: 'archived' }, existing ? 'tier-default' : undefined)
    ).toBe('The default tier cannot be archived')
    expect(f.count).toHaveBeenCalledOnce()
  })
})
