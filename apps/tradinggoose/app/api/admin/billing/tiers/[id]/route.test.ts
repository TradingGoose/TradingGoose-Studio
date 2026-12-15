/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockRequireAdminBillingUserId,
  mockGetBillingGateState,
  mockIsBillingEnabledForRuntime,
  mockCountWhere,
  mockTransaction,
  mockValidateBillingTierStripeCatalog,
  mockValidateBillingTierStripeMutation,
  mockUpdate,
  mockUpdateSet,
  mockUpdateWhere,
} = vi.hoisted(() => ({
  mockRequireAdminBillingUserId: vi.fn(),
  mockGetBillingGateState: vi.fn(),
  mockIsBillingEnabledForRuntime: vi.fn(),
  mockCountWhere: vi.fn(),
  mockTransaction: vi.fn(),
  mockValidateBillingTierStripeCatalog: vi.fn(),
  mockValidateBillingTierStripeMutation: vi.fn(),
  mockUpdate: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockUpdateWhere: vi.fn(),
}))

const transactionClient = {
  select: () => ({ from: () => ({ where: mockCountWhere }) }),
  update: mockUpdate,
}

vi.mock('@tradinggoose/db', () => ({
  db: {
    transaction: mockTransaction,
  },
}))

vi.mock('@/lib/admin/billing/authorization', () => ({
  requireAdminBillingUserId: mockRequireAdminBillingUserId,
}))

vi.mock('@/lib/admin/billing/stripe-identifiers', () => ({
  isBillingTierStripeIdentifierError: () => false,
  validateBillingTierStripeCatalog: mockValidateBillingTierStripeCatalog,
  validateBillingTierStripeMutation: mockValidateBillingTierStripeMutation,
}))

vi.mock('@/lib/billing/settings', () => ({
  ADMIN_BILLING_UNAVAILABLE_ERROR: 'Billing is unavailable',
  getBillingGateState: mockGetBillingGateState,
  isBillingEnabledForRuntime: mockIsBillingEnabledForRuntime,
}))

vi.mock('@/lib/billing/core/subscription', () => ({ getActiveSubscriptionForReference: vi.fn() }))
vi.mock('@/lib/billing/usage-accrual', () => ({
  switchSubscriptionUsage: vi.fn(),
  usagePeriodKey: vi.fn(),
}))

function createPayload() {
  return {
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
    maxPendingAgeSeconds: null,
    maxPendingCount: null,
    canEditUsageLimit: true,
    canConfigureSso: true,
    logRetentionDays: 30,
    workflowExecutionMultiplier: 1,
    workflowModelCostMultiplier: 1.5,
    functionExecutionMultiplier: 1,
    copilotCostMultiplier: 1,
    pricingFeatures: [{ icon: 'headphones', text: 'Priority support' }],
    isPublic: true,
    isDefault: false,
    displayOrder: 1,
  }
}

async function patchTier(changes: Record<string, unknown>, id = 'tier-pro') {
  const { PATCH } = await import('./route')
  return PATCH(
    new Request(`http://localhost/api/admin/billing/tiers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ ...createPayload(), ...changes }),
    }),
    { params: Promise.resolve({ id }) }
  )
}

describe('PATCH /api/admin/billing/tiers/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireAdminBillingUserId.mockResolvedValue('admin-user-1')
    mockGetBillingGateState.mockResolvedValue({ stripeConfigured: true })
    mockIsBillingEnabledForRuntime.mockResolvedValue(true)
    mockValidateBillingTierStripeMutation.mockResolvedValue({
      ...createPayload(),
      id: 'tier-pro',
      includedUsageLimitUsd: '100',
      monthlyPriceUsd: '49',
      yearlyPriceUsd: '499',
    })
    mockCountWhere.mockResolvedValue([{ count: 3 }])
    mockUpdateWhere.mockResolvedValue(undefined)
    mockUpdateSet.mockImplementation(() => ({ where: mockUpdateWhere }))
    mockUpdate.mockImplementation(() => ({ set: mockUpdateSet }))
    mockTransaction.mockImplementation(async (callback) => callback(transactionClient))
  })

  it('rejects edits that omit the Stripe monthly price ID', async () => {
    const response = await patchTier({ stripeMonthlyPriceId: null })
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toBe('Stripe yearly prices require a Stripe monthly price ID')
    expect(mockValidateBillingTierStripeMutation).not.toHaveBeenCalled()
    expect(mockTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['workflowExecutionMultiplier', 'workflow execution multiplier'],
    ['functionExecutionMultiplier', 'function execution multiplier'],
  ])('rejects zero %s for tiers that already have subscriptions', async (field, label) => {
    const response = await patchTier({ [field]: 0 })
    const data = await response.json()

    expect(response.status).toBe(409)
    expect(data.error).toContain(label)
    expect(data.error).toContain('Create a separate free tier')
    expect(mockTransaction).toHaveBeenCalledOnce()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('archives a tier that still has subscriptions', async () => {
    const response = await patchTier({ status: 'archived' })
    await expect(response.json()).resolves.toEqual({ success: true })
    expect(response.status).toBe(200)
    expect(mockCountWhere).toHaveBeenCalled()
    expect(mockIsBillingEnabledForRuntime).toHaveBeenCalledWith(transactionClient)
    expect(mockTransaction).toHaveBeenCalledOnce()
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'archived',
        pricingFeatures: [{ icon: 'headphones', text: 'Priority support' }],
      })
    )
    expect(mockUpdateWhere).toHaveBeenCalledOnce()
  })

  it.each([
    ['stripeMonthlyPriceId', 'price_replacement'],
    ['monthlyPriceUsd', 1],
  ] as const)('keeps activated %s immutable', async (field, value) => {
    mockCountWhere.mockResolvedValueOnce([{ count: 0 }])
    const response = await patchTier({ [field]: value })
    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: `Cannot change ${field} after a tier has been activated. Duplicate the tier and archive the old tier instead.`,
    })
    expect(mockTransaction).toHaveBeenCalledOnce()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('does not expose a hard-delete handler', async () => {
    await expect(import('./route')).resolves.not.toHaveProperty('DELETE')
  })

  it.each([
    ['fixed', { seatMode: 'fixed', seatMaximum: null }, { seatCount: 6 }],
    ['higher minimum', {}, { seatCount: 6 }],
    ['lower maximum', { status: 'archived' }, { seatMaximum: 19 }],
    ['new maximum', { seatMaximum: null }, { seatMaximum: 20 }],
  ] as const)('protects purchased quantities against %s edits', async (_, tier, edit) => {
    mockValidateBillingTierStripeMutation.mockResolvedValueOnce({ ...createPayload(), ...tier })
    const response = await patchTier({ ...tier, ...edit })
    expect(response.status).toBe(409)
    expect((await response.json()).error).toContain(Object.keys(edit)[0])
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['draft', { seatCount: 6, seatMaximum: 10 }],
    ['active', { seatCount: 3, seatMaximum: 25 }],
    ['active', { seatMaximum: null }],
  ] as const)('allows compatible %s seat edits %j', async (status, edit) => {
    mockValidateBillingTierStripeMutation.mockResolvedValueOnce({ ...createPayload(), status })
    expect((await patchTier(edit)).status).toBe(200)
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining(edit))
  })

  it('does not archive the default tier', async () => {
    mockValidateBillingTierStripeMutation.mockResolvedValueOnce({
      id: 'tier-default',
      isDefault: true,
    })
    const response = await patchTier({ status: 'archived' }, 'tier-default')
    await expect(response.json()).resolves.toEqual({ error: 'The default tier cannot be archived' })
    expect(response.status).toBe(409)
    expect(mockCountWhere).toHaveBeenCalledOnce()
    expect(mockTransaction).toHaveBeenCalledOnce()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('does not make an archived tier the default tier', async () => {
    mockIsBillingEnabledForRuntime.mockResolvedValueOnce(false)
    const response = await patchTier({
      status: 'archived',
      ownerType: 'user',
      usageScope: 'individual',
      seatMode: 'fixed',
      monthlyPriceUsd: 0,
      yearlyPriceUsd: null,
      seatCount: null,
      seatMaximum: null,
      canConfigureSso: false,
      isDefault: true,
    })
    await expect(response.json()).resolves.toEqual({ error: 'The default tier cannot be archived' })
    expect(response.status).toBe(409)
    expect(mockCountWhere).toHaveBeenCalledOnce()
    expect(mockTransaction).toHaveBeenCalledOnce()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})
