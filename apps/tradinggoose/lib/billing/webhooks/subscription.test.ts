/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockAnd,
  mockCalculateSubscriptionOverage,
  mockDb,
  mockDecrementGrantedOnboardingAllowanceByCurrentPeriodUsage,
  mockEnsureDefaultUserSubscription,
  mockEq,
  mockGetBilledOverageForSubscription,
  mockGetSubscriptionByStripeSubscriptionId,
  mockIsPaidBillingTier,
  mockNe,
  mockRequireStripeClient,
  mockResetUsageForSubscription,
  mockResetUserDefaultUsageToOnboardingAllowanceBalance,
  mockSyncSubscriptionBillingTierFromStripeSubscription,
} = vi.hoisted(() => ({
  mockAnd: vi.fn(),
  mockCalculateSubscriptionOverage: vi.fn(),
  mockDb: {
    select: vi.fn(),
    transaction: vi.fn(),
    update: vi.fn(),
  },
  mockDecrementGrantedOnboardingAllowanceByCurrentPeriodUsage: vi.fn(),
  mockEnsureDefaultUserSubscription: vi.fn(),
  mockEq: vi.fn((field: unknown, value: unknown) => ({ field, value })),
  mockGetBilledOverageForSubscription: vi.fn(),
  mockGetSubscriptionByStripeSubscriptionId: vi.fn(),
  mockIsPaidBillingTier: vi.fn(),
  mockNe: vi.fn((field: unknown, value: unknown) => ({ field, value })),
  mockRequireStripeClient: vi.fn(),
  mockResetUsageForSubscription: vi.fn(),
  mockResetUserDefaultUsageToOnboardingAllowanceBalance: vi.fn(),
  mockSyncSubscriptionBillingTierFromStripeSubscription: vi.fn(),
}))

let updateCalls: Array<Record<string, unknown>> = []

vi.mock('@tradinggoose/db', () => ({
  db: mockDb,
}))

vi.mock('@tradinggoose/db/schema', () => ({
  subscription: {
    referenceType: 'subscription.referenceType',
    referenceId: 'subscription.referenceId',
    stripeSubscriptionId: 'subscription.stripeSubscriptionId',
    status: 'subscription.status',
    id: 'subscription.id',
    billingTierId: 'subscription.billingTierId',
  },
  systemBillingTier: { id: 'tier.id', isDefault: 'tier.isDefault' },
}))

vi.mock('drizzle-orm', () => ({
  and: mockAnd,
  eq: mockEq,
  ne: mockNe,
}))

vi.mock('@/lib/billing/core/usage', () => ({
  decrementGrantedOnboardingAllowanceByCurrentPeriodUsage:
    mockDecrementGrantedOnboardingAllowanceByCurrentPeriodUsage,
  resetUserDefaultUsageToOnboardingAllowanceBalance:
    mockResetUserDefaultUsageToOnboardingAllowanceBalance,
}))

vi.mock('@/lib/billing/core/subscription', () => ({
  ensureDefaultUserSubscription: mockEnsureDefaultUserSubscription,
  getSubscriptionByStripeSubscriptionId: mockGetSubscriptionByStripeSubscriptionId,
}))

vi.mock('@/lib/billing/tiers', () => ({
  isPaidBillingTier: mockIsPaidBillingTier,
}))

vi.mock('@/lib/billing/tiers/persistence', () => ({
  syncSubscriptionBillingTierFromStripeSubscription:
    mockSyncSubscriptionBillingTierFromStripeSubscription,
}))

vi.mock('@/lib/billing/webhooks/invoices', () => ({
  getBilledOverageForSubscription: mockGetBilledOverageForSubscription,
  resetUsageForSubscription: mockResetUsageForSubscription,
}))

vi.mock('@/lib/billing/core/billing', () => ({
  calculateSubscriptionOverage: mockCalculateSubscriptionOverage,
}))

vi.mock('@/lib/billing/stripe-client', () => ({
  requireStripeClient: mockRequireStripeClient,
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }),
}))

function createSelectQueryMock(result: unknown, terminal: 'where' | 'limit' = 'where') {
  const query = {
    from: vi.fn(() => query),
    innerJoin: vi.fn(() => query),
    where: vi.fn(() => (terminal === 'where' ? Promise.resolve(result) : query)),
    limit: vi.fn(() => Promise.resolve(result)),
  }

  return query
}

function createUpdateQueryMock() {
  const query = {
    set: vi.fn((values: Record<string, unknown>) => {
      updateCalls.push(values)
      return query
    }),
    where: vi.fn(() => Promise.resolve()),
  }

  return query
}

function createDeletedStripeSubscription(
  overrides: Partial<{
    id: string
    metadata: Record<string, string>
    priceId: string
  }> = {}
) {
  return {
    id: overrides.id ?? 'sub_stripe_123',
    cancel_at_period_end: true,
    metadata: overrides.metadata ?? {
      referenceId: 'user-1',
      subscriptionId: 'metadata_is_not_identity',
      userId: 'user-1',
    },
    items: {
      data: [
        {
          current_period_start: 1778910924,
          current_period_end: 1781589324,
          price: {
            id: overrides.priceId ?? 'price_payg',
            recurring: {},
          },
        },
      ],
    },
  }
}

function createDeletedSubscriptionEvent(stripeSubscription = createDeletedStripeSubscription()) {
  return {
    id: 'evt_deleted',
    data: {
      object: stripeSubscription,
    },
  }
}

function createDefaultSubscription(
  overrides: Partial<{
    id: string
    billingTierId: string | null
    metadata: Record<string, unknown>
    referenceId: string
    referenceType: 'user' | 'organization'
    status: string
    stripeSubscriptionId: string | null
    tier: Record<string, unknown>
  }> = {}
) {
  return {
    id: overrides.id ?? 'sub_default_user-1',
    billingTierId: overrides.billingTierId ?? 'tier_default',
    referenceType: overrides.referenceType ?? 'user',
    referenceId: overrides.referenceId ?? 'user-1',
    status: overrides.status ?? 'active',
    stripeSubscriptionId: overrides.stripeSubscriptionId ?? null,
    metadata: overrides.metadata ?? { source: 'default-tier' },
    tier: overrides.tier ?? {
      id: 'tier_default',
      isDefault: true,
      displayName: 'Pay As You Go',
    },
  }
}

describe('handleStripeSubscriptionDeleted', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()

    updateCalls = []
    mockDb.select.mockImplementation(() => createSelectQueryMock([], 'limit'))
    mockDb.transaction.mockImplementation(async (callback) => callback(mockDb))
    mockDb.update.mockImplementation(() => createUpdateQueryMock())
    mockCalculateSubscriptionOverage.mockResolvedValue(0)
    mockGetBilledOverageForSubscription.mockResolvedValue(0)
    mockGetSubscriptionByStripeSubscriptionId.mockResolvedValue(null)
    mockRequireStripeClient.mockReturnValue({})
    mockSyncSubscriptionBillingTierFromStripeSubscription.mockResolvedValue(undefined)
    mockResetUserDefaultUsageToOnboardingAllowanceBalance.mockResolvedValue(undefined)
    mockResetUsageForSubscription.mockResolvedValue(undefined)
  })

  it('settles a deleted Stripe PAYG subscription by Stripe subscription id before restoring default PAYG', async () => {
    const stripeBackedSubscription = createDefaultSubscription({
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
    })
    const defaultSubscription = createDefaultSubscription()
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(stripeBackedSubscription)
      .mockResolvedValueOnce(stripeBackedSubscription)
    mockEnsureDefaultUserSubscription.mockResolvedValue(defaultSubscription)

    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)

    expect(mockGetSubscriptionByStripeSubscriptionId).toHaveBeenCalledWith('sub_stripe_123')
    expect(mockEq).not.toHaveBeenCalledWith('subscription.id', 'metadata_is_not_identity')
    expect(mockSyncSubscriptionBillingTierFromStripeSubscription).toHaveBeenCalledWith({
      subscriptionId: 'sub_default_user-1',
      stripeSubscription: expect.objectContaining({ id: 'sub_stripe_123' }),
    })
    expect(mockCalculateSubscriptionOverage).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sub_default_user-1',
        referenceId: 'user-1',
        status: 'canceled',
        stripeSubscriptionId: 'sub_stripe_123',
      })
    )
    expect(mockEnsureDefaultUserSubscription).toHaveBeenCalledWith('user-1', mockDb)
    expect(mockResetUserDefaultUsageToOnboardingAllowanceBalance).toHaveBeenCalledWith(
      'user-1',
      mockDb
    )
    expect(mockDb.update.mock.invocationCallOrder[0]).toBeLessThan(
      mockCalculateSubscriptionOverage.mock.invocationCallOrder[0]
    )
    expect(mockCalculateSubscriptionOverage.mock.invocationCallOrder[0]).toBeLessThan(
      mockEnsureDefaultUserSubscription.mock.invocationCallOrder[0]
    )
    expect(updateCalls).toContainEqual(
      expect.objectContaining({
        status: 'canceled',
        stripeSubscriptionId: 'sub_stripe_123',
      })
    )
  })

  it('skips deleted Stripe subscription events without a local subscription row', async () => {
    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)

    expect(mockSyncSubscriptionBillingTierFromStripeSubscription).not.toHaveBeenCalled()
    expect(mockCalculateSubscriptionOverage).not.toHaveBeenCalled()
    expect(mockResetUsageForSubscription).not.toHaveBeenCalled()
    expect(mockEnsureDefaultUserSubscription).not.toHaveBeenCalled()
    expect(mockResetUserDefaultUsageToOnboardingAllowanceBalance).not.toHaveBeenCalled()
    expect(updateCalls).toEqual([])
  })

  it('settles against the signed event tier when the persisted tier is stale', async () => {
    const staleSubscription = createDefaultSubscription({
      id: 'sub_org',
      billingTierId: 'tier_old',
      referenceType: 'organization',
      referenceId: 'org-1',
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
      tier: {
        id: 'tier_old',
        isDefault: false,
        ownerType: 'organization',
        displayName: 'Old Team',
      },
    })
    const eventTierSubscription = createDefaultSubscription({
      ...staleSubscription,
      billingTierId: 'tier_new',
      tier: {
        id: 'tier_new',
        isDefault: false,
        ownerType: 'organization',
        displayName: 'New Team',
      },
    })
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(staleSubscription)
      .mockResolvedValueOnce(eventTierSubscription)

    const stripeSubscription = createDeletedStripeSubscription({
      metadata: {
        referenceType: 'organization',
        referenceId: 'org-1',
      },
      priceId: 'price_new',
    })
    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent(stripeSubscription) as any)

    expect(mockSyncSubscriptionBillingTierFromStripeSubscription).toHaveBeenCalledWith({
      subscriptionId: 'sub_org',
      stripeSubscription,
    })
    expect(mockCalculateSubscriptionOverage).toHaveBeenCalledWith(
      expect.objectContaining({
        billingTierId: 'tier_new',
        tier: expect.objectContaining({ id: 'tier_new' }),
      })
    )
    expect(mockResetUsageForSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        billingTierId: 'tier_new',
        tier: expect.objectContaining({ id: 'tier_new' }),
      })
    )
  })

  it('rejects when a matched subscription disappears during deletion settlement', async () => {
    const stripeBackedSubscription = createDefaultSubscription({
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
    })
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(stripeBackedSubscription)
      .mockResolvedValueOnce(null)

    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await expect(
      handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)
    ).rejects.toThrow(
      'Local subscription disappeared while settling deleted Stripe subscription sub_stripe_123'
    )

    expect(mockSyncSubscriptionBillingTierFromStripeSubscription).toHaveBeenCalled()
    expect(updateCalls).toContainEqual(
      expect.objectContaining({
        status: 'canceled',
        stripeSubscriptionId: 'sub_stripe_123',
      })
    )
    expect(mockCalculateSubscriptionOverage).not.toHaveBeenCalled()
    expect(mockEnsureDefaultUserSubscription).not.toHaveBeenCalled()
  })

  it('restores default entitlement even when settlement fails, then rethrows', async () => {
    const stripeBackedSubscription = createDefaultSubscription({
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
    })
    const defaultSubscription = createDefaultSubscription()
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(stripeBackedSubscription)
      .mockResolvedValueOnce(stripeBackedSubscription)
    mockEnsureDefaultUserSubscription.mockResolvedValue(defaultSubscription)
    mockCalculateSubscriptionOverage.mockRejectedValue(new Error('Stripe invoice failed'))

    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await expect(
      handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)
    ).rejects.toThrow('Stripe invoice failed')

    // Leaving the user with no entitled subscription is what breaks every billing read -
    // a failed final invoice must not cost them their default tier.
    expect(mockEnsureDefaultUserSubscription).toHaveBeenCalledWith('user-1', mockDb)
  })

  it('skips final settlement when the billing tier sync fails, but still restores entitlement', async () => {
    const stripeBackedSubscription = createDefaultSubscription({
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
    })
    const defaultSubscription = createDefaultSubscription()
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(stripeBackedSubscription)
      .mockResolvedValueOnce(stripeBackedSubscription)
    mockEnsureDefaultUserSubscription.mockResolvedValue(defaultSubscription)
    mockSyncSubscriptionBillingTierFromStripeSubscription.mockRejectedValue(
      new Error('Stripe subscription sub_stripe_123 matched 0 billing tiers')
    )

    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await expect(
      handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)
    ).rejects.toThrow('matched 0 billing tiers')

    // Overage is priced off the tier the sync writes, and the final invoice is created under a
    // fixed idempotency key - billing against an unverified tier would be locked in for good.
    expect(mockCalculateSubscriptionOverage).not.toHaveBeenCalled()
    expect(mockResetUsageForSubscription).not.toHaveBeenCalled()
    // Entitlement still has to come back; that never depended on settlement.
    expect(mockEnsureDefaultUserSubscription).toHaveBeenCalledWith('user-1', mockDb)
  })

  it('does not reset onboarding usage when another personal subscription remains entitled', async () => {
    const canceledSubscription = createDefaultSubscription({
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
    })
    const replacementSubscription = createDefaultSubscription({
      id: 'sub_replacement',
      stripeSubscriptionId: 'sub_stripe_replacement',
      tier: {
        id: 'tier_pro',
        isDefault: false,
        displayName: 'Pro',
      },
    })
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(canceledSubscription)
      .mockResolvedValueOnce(canceledSubscription)
    mockEnsureDefaultUserSubscription.mockResolvedValue(replacementSubscription)

    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)

    expect(mockEnsureDefaultUserSubscription).toHaveBeenCalledWith('user-1', mockDb)
    expect(mockResetUserDefaultUsageToOnboardingAllowanceBalance).not.toHaveBeenCalled()
    expect(mockCalculateSubscriptionOverage.mock.invocationCallOrder[0]).toBeLessThan(
      mockEnsureDefaultUserSubscription.mock.invocationCallOrder[0]
    )
  })

  it('keeps the Stripe id on the restored row when settlement could not complete', async () => {
    const stripeBackedSubscription = createDefaultSubscription({
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
    })
    const defaultSubscription = createDefaultSubscription()
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(stripeBackedSubscription)
      .mockResolvedValueOnce(stripeBackedSubscription)
    mockEnsureDefaultUserSubscription.mockResolvedValue(defaultSubscription)
    mockSyncSubscriptionBillingTierFromStripeSubscription.mockRejectedValue(
      new Error('Billing tier could not be resolved')
    )

    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await expect(
      handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)
    ).rejects.toThrow('Billing tier could not be resolved')

    // Without this the retry cannot resolve the row and the final overage is lost for good,
    // even though the usage ledger was already reset.
    expect(mockEnsureDefaultUserSubscription).toHaveBeenCalledWith('user-1', mockDb)
    expect(updateCalls).toContainEqual({ stripeSubscriptionId: 'sub_stripe_123' })
    expect(mockCalculateSubscriptionOverage).not.toHaveBeenCalled()
  })

  it('settles the canceled organization subscription without restoring a personal default', async () => {
    const organizationSubscription = createDefaultSubscription({
      id: 'sub_org',
      referenceType: 'organization',
      referenceId: 'org-1',
      status: 'canceled',
      stripeSubscriptionId: 'sub_stripe_123',
      tier: {
        id: 'tier_team',
        isDefault: false,
        ownerType: 'organization',
        displayName: 'Team',
      },
    })
    mockGetSubscriptionByStripeSubscriptionId
      .mockResolvedValueOnce(organizationSubscription)
      .mockResolvedValueOnce(organizationSubscription)

    const { handleStripeSubscriptionDeleted } = await import('./subscription')
    await handleStripeSubscriptionDeleted(
      createDeletedSubscriptionEvent(
        createDeletedStripeSubscription({
          metadata: {
            referenceType: 'organization',
            referenceId: 'org-1',
          },
        })
      ) as any
    )

    expect(mockEnsureDefaultUserSubscription).not.toHaveBeenCalled()
    expect(mockGetSubscriptionByStripeSubscriptionId).toHaveBeenCalledWith('sub_stripe_123')
    expect(mockResetUserDefaultUsageToOnboardingAllowanceBalance).not.toHaveBeenCalled()
    expect(mockResetUsageForSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sub_org',
        referenceType: 'organization',
        referenceId: 'org-1',
        status: 'canceled',
      })
    )
  })
})

describe('L9 final usage invoice payment method', () => {
  const card = 'pm_subscription_only'
  function stripeFixture(method: string | { id: string; customer: string } | null) {
    const stripe = {
      subscriptions: {
        retrieve: vi.fn(async () => ({
          id: 'sub_stripe_123',
          customer: 'cus_owner',
          default_payment_method: method,
          ended_at: 1700000000,
          canceled_at: 1700000000,
        })),
      },
      customers: { retrieve: vi.fn(), update: vi.fn() },
      invoices: {
        create: vi.fn(async (_params: any, _options: any) => ({ id: 'in_final', status: 'draft' })),
        finalizeInvoice: vi.fn(async (_id: string) => ({ id: 'in_final', status: 'open' })),
      },
      invoiceItems: { create: vi.fn(async (_params: any, _options: any) => ({ id: 'ii_final' })) },
    }
    mockRequireStripeClient.mockReturnValue(stripe)
    return stripe
  }
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    updateCalls = []
    mockDb.transaction.mockImplementation(async (write) => write(mockDb))
    mockDb.update.mockImplementation(() => createUpdateQueryMock())
    mockCalculateSubscriptionOverage.mockResolvedValue(12)
    mockGetBilledOverageForSubscription.mockResolvedValue(4)
    mockResetUsageForSubscription.mockResolvedValue(undefined)
    mockSyncSubscriptionBillingTierFromStripeSubscription.mockResolvedValue(undefined)
    mockEnsureDefaultUserSubscription.mockResolvedValue(createDefaultSubscription())
    mockResetUserDefaultUsageToOnboardingAllowanceBalance.mockResolvedValue(undefined)
  })

  it.each(
    (['user', 'organization'] as const).flatMap((referenceType) =>
      [card, { id: card, customer: 'cus_owner' }, null].map((method) => ({ referenceType, method }))
    )
  )(
    'L9.1 final $referenceType invoice selects $method before settling usage',
    async ({ referenceType, method }) => {
      const stripe = stripeFixture(method)
      const subscription = createDefaultSubscription({
        referenceType,
        stripeSubscriptionId: 'sub_stripe_123',
        status: 'canceled',
      })
      const { handleSubscriptionDeleted } = await import('./subscription')
      await handleSubscriptionDeleted(subscription as any)
      const [invoice, options] = stripe.invoices.create.mock.calls[0]
      expect(invoice).toMatchObject({
        customer: 'cus_owner',
        collection_method: 'charge_automatically',
        auto_advance: true,
      })
      expect(invoice).not.toHaveProperty('subscription')
      if (method) expect(invoice.default_payment_method).toBe(card)
      else expect(invoice).not.toHaveProperty('default_payment_method')
      expect(options).toEqual({
        idempotencyKey: 'final-overage-invoice:cus_owner:sub_stripe_123:2023-11',
      })
      expect(stripe.invoiceItems.create).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_owner',
          invoice: 'in_final',
          amount: 800,
          metadata: expect.objectContaining({
            usage: '8.00',
            totalOverage: '12.00',
            billedOverage: '4.00',
          }),
        }),
        { idempotencyKey: 'final-overage-item:cus_owner:sub_stripe_123:2023-11' }
      )
      expect(stripe.invoices.finalizeInvoice).toHaveBeenCalledExactlyOnceWith('in_final')
      expect(stripe.invoices.finalizeInvoice.mock.invocationCallOrder[0]).toBeLessThan(
        mockResetUsageForSubscription.mock.invocationCallOrder[0]
      )
      expect(mockResetUsageForSubscription).toHaveBeenCalledWith(subscription)
      // A repeated Stripe idempotency key returns the already finalized invoice.
      stripe.invoices.create.mockResolvedValue({ id: 'in_final', status: 'open' })
      await handleSubscriptionDeleted(subscription as any)
      expect(stripe.invoices.create.mock.calls[1]).toEqual(stripe.invoices.create.mock.calls[0])
      expect(stripe.invoiceItems.create.mock.calls[1]).toEqual(
        stripe.invoiceItems.create.mock.calls[0]
      )
      expect(stripe.invoices.finalizeInvoice).toHaveBeenCalledOnce()
      expect(stripe.customers.retrieve).not.toHaveBeenCalled()
      expect(stripe.customers.update).not.toHaveBeenCalled()
    }
  )

  it.each(['retrieve', 'invoice', 'item', 'finalize'] as const)(
    'L9.2 %s failure propagates without settlement and retains entitlement restoration',
    async (failure) => {
      const stripe = stripeFixture(card)
      const subscription = createDefaultSubscription({
        stripeSubscriptionId: 'sub_stripe_123',
        status: 'canceled',
      })
      mockGetSubscriptionByStripeSubscriptionId.mockResolvedValue(subscription)
      const error = new Error(`${failure} failed`)
      const boundary = {
        retrieve: stripe.subscriptions.retrieve,
        invoice: stripe.invoices.create,
        item: stripe.invoiceItems.create,
        finalize: stripe.invoices.finalizeInvoice,
      }[failure]
      boundary.mockRejectedValueOnce(error)
      const { handleStripeSubscriptionDeleted } = await import('./subscription')
      await expect(
        handleStripeSubscriptionDeleted(createDeletedSubscriptionEvent() as any)
      ).rejects.toBe(error)
      expect(mockResetUsageForSubscription).not.toHaveBeenCalled()
      expect(mockEnsureDefaultUserSubscription).toHaveBeenCalledExactlyOnceWith('user-1', mockDb)
      expect(updateCalls).toContainEqual({ stripeSubscriptionId: 'sub_stripe_123' })
      expect(stripe.customers.update).not.toHaveBeenCalled()
    }
  )

  it.each([12, 20])(
    'L9.3 billed overage %s leaves no final charge or payment-method lookup',
    async (billed) => {
      mockGetBilledOverageForSubscription.mockResolvedValue(billed)
      const stripe = stripeFixture(card)
      const subscription = createDefaultSubscription({ stripeSubscriptionId: 'sub_stripe_123' })
      const { handleSubscriptionDeleted } = await import('./subscription')
      await handleSubscriptionDeleted(subscription as any)
      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled()
      expect(stripe.invoices.create).not.toHaveBeenCalled()
      expect(mockResetUsageForSubscription).toHaveBeenCalledWith(subscription)
    }
  )
})
