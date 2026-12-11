/**
 * @vitest-environment node
 */

import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockAuthHandler,
  mockStripeWebhookHandler,
  mockLoadSystemOAuthClientCredentials,
  mockRunWithSystemOAuthClientCredentials,
  mockIsSignInOAuthProviderId,
  mockGetSession,
  mockGetBillingTierById,
  mockGetActiveSubscriptionForReference,
  mockHasPrivateBillingTierAccess,
  mockAuthorizeSubscriptionReference,
  mockGetStoredStripeUserCustomerId,
  mockEnsurePlanChangePortalConfiguration,
  mockGetOccupiedSeatCount,
  findVerificationValue,
} = vi.hoisted(() => ({
  mockAuthHandler: vi.fn(),
  mockStripeWebhookHandler: vi.fn(),
  mockLoadSystemOAuthClientCredentials: vi.fn(),
  mockRunWithSystemOAuthClientCredentials: vi.fn(),
  mockIsSignInOAuthProviderId: vi.fn(
    (providerId: string) => providerId === 'github' || providerId === 'google'
  ),
  mockGetSession: vi.fn(),
  mockGetBillingTierById: vi.fn(),
  mockGetActiveSubscriptionForReference: vi.fn(),
  mockHasPrivateBillingTierAccess: vi.fn(),
  mockAuthorizeSubscriptionReference: vi.fn(),
  mockGetStoredStripeUserCustomerId: vi.fn(),
  mockEnsurePlanChangePortalConfiguration: vi.fn(),
  mockGetOccupiedSeatCount: vi.fn(),
  findVerificationValue: vi.fn(),
}))

const admission = vi.hoisted(() => ({ tail: Promise.resolve() }))
vi.mock('@/lib/organization/admission', () => ({
  withOrganizationAdmission: async (_target: unknown, write: () => Promise<unknown>) => {
    const previous = admission.tail
    let release!: () => void
    admission.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await write()
    } finally {
      release()
    }
  },
}))

// Native Checkout/session behavior is exercised by subscription-lifecycle.test.ts.
vi.mock('@tradinggoose/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) }) },
}))

vi.mock('better-auth/next-js', () => ({
  toNextJsHandler: (handler: (request: Request) => Promise<Response>) => ({
    GET: handler,
    POST: handler,
  }),
}))

vi.mock('@/lib/auth', () => ({
  auth: {
    handler: async (request: Request) => {
      if (new URL(request.url).pathname === '/api/auth/subscription/upgrade') {
        const { prepareSubscriptionUpgrade } = await import('@/lib/billing/checkout')
        const prepared = await prepareSubscriptionUpgrade(
          request,
          await request.clone().json(),
          (await mockGetSession())?.user?.id
        )
        if (prepared instanceof Response) return prepared
        return mockAuthHandler(new Request(request, { body: JSON.stringify(prepared) }))
      }
      return mockAuthHandler(request)
    },
    $context: Promise.resolve({ internalAdapter: { findVerificationValue } }),
  },
  createOAuthAuth: () => ({ handler: mockAuthHandler }),
  handleStripeWebhookWithAuth: mockStripeWebhookHandler,
  createOrganizationWithAuth: (request: Request) => mockAuthHandler(request),
  getSession: () => mockGetSession(),
}))

vi.mock('@/lib/auth-client', async () => {
  const { createAuthClient } = await import('better-auth/react')
  const { organizationClient } = await import('better-auth/client/plugins')
  return {
    client: createAuthClient({ baseURL: 'http://localhost', plugins: [organizationClient()] }),
  }
})

vi.mock('@/lib/billing/private-tier-access', () => ({
  hasPrivateBillingTierAccess: (...args: unknown[]) => mockHasPrivateBillingTierAccess(...args),
}))

vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: (...args: unknown[]) =>
    mockGetActiveSubscriptionForReference(...args),
}))

vi.mock('@/lib/billing/authorization', () => ({
  authorizeSubscriptionReference: (...args: unknown[]) =>
    mockAuthorizeSubscriptionReference(...args),
}))

vi.mock('@/lib/billing/stripe-client', () => ({
  requireStripeClient: () => ({ id: 'stripe-client' }),
}))

vi.mock('@/lib/billing/stripe-customers', () => ({
  getStoredStripeUserCustomerId: (...args: unknown[]) => mockGetStoredStripeUserCustomerId(...args),
}))

vi.mock('@/lib/billing/stripe-portal', () => ({
  ensurePlanChangePortalConfiguration: (...args: unknown[]) =>
    mockEnsurePlanChangePortalConfiguration(...args),
}))

vi.mock('@/lib/billing/tiers', () => ({
  getBillingTierById: (...args: unknown[]) => mockGetBillingTierById(...args),
}))

vi.mock('@/lib/billing/validation/seat-management', () => ({
  getOccupiedSeatCount: (...args: unknown[]) => mockGetOccupiedSeatCount(...args),
}))

vi.mock('@/lib/oauth', () => ({
  isSignInOAuthProviderId: (providerId: string) => mockIsSignInOAuthProviderId(providerId),
}))

vi.mock('@/lib/oauth/system-managed-config', () => ({
  loadSystemOAuthClientCredentials: (providerIds: string[]) =>
    mockLoadSystemOAuthClientCredentials(providerIds),
  runWithSystemOAuthClientCredentials: (
    callback: () => Promise<Response>,
    credentials: Record<string, unknown>
  ) => mockRunWithSystemOAuthClientCredentials(callback, credentials),
}))

describe('/api/auth/[...all] route', () => {
  const enableRobinhood = () =>
    mockLoadSystemOAuthClientCredentials.mockResolvedValue({
      robinhood: { clientId: '', clientSecret: '', fields: {} },
    })

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    mockLoadSystemOAuthClientCredentials.mockResolvedValue({})
    mockGetSession.mockResolvedValue({ user: { id: 'user-1' } })
    mockGetStoredStripeUserCustomerId.mockResolvedValue('cus_user_123')
    mockHasPrivateBillingTierAccess.mockResolvedValue(false)
    mockGetActiveSubscriptionForReference.mockResolvedValue(null)
    mockAuthorizeSubscriptionReference.mockResolvedValue(true)
    mockEnsurePlanChangePortalConfiguration.mockResolvedValue('bpc_default')
    mockGetOccupiedSeatCount.mockResolvedValue(1)
    mockRunWithSystemOAuthClientCredentials.mockImplementation(async (callback: () => Response) =>
      callback()
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  async function createTeam() {
    const { handleAuthRequest } = await import('./route')
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      handleAuthRequest(new Request(input, init))
    )
    const { organizationMutationOptions } = await import('@/hooks/queries/organization')
    const queryClient = new QueryClient()
    try {
      return await queryClient
        .getMutationCache()
        .build(queryClient, organizationMutationOptions.createOrganization(queryClient))
        .execute({ name: 'Trading Desk', slug: 'chosen-desk' })
    } finally {
      queryClient.clear()
    }
  }

  it.each([200, 400, 500])(
    'G1 routes the original Stripe webhook request through atomic native handling and preserves status %s',
    async (status) => {
      const { handleAuthRequest } = await import('./route')
      const request = new Request('http://localhost/api/auth/stripe/webhook', {
        method: 'POST',
        headers: { 'stripe-signature': 'signature' },
        body: '{"type":"customer.subscription.created"}',
      })
      const result = Response.json({ status }, { status })
      mockStripeWebhookHandler.mockResolvedValue(result)
      expect(await handleAuthRequest(request)).toBe(result)
      expect(mockStripeWebhookHandler).toHaveBeenCalledExactlyOnceWith(request)
      expect(mockAuthHandler).not.toHaveBeenCalled()
      expect(mockGetSession).not.toHaveBeenCalled()
    }
  )

  it('A10 creates a team without activating it through the existing UI mutation and Better Auth client', async () => {
    mockAuthHandler.mockImplementation(async () => Response.json({ id: 'org-1' }))
    await expect(createTeam()).resolves.toEqual({ success: true, organizationId: 'org-1' })
    const requests = mockAuthHandler.mock.calls.map(([request]) => request as Request)
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      '/api/auth/organization/create',
    ])
    await expect(requests[0].json()).resolves.toEqual({
      name: 'Trading Desk',
      slug: 'chosen-desk',
      keepCurrentActiveOrganization: true,
    })
  })

  it('preserves Better Auth creation refusals and does not activate an organization', async () => {
    mockAuthHandler.mockImplementation(async () =>
      Response.json({ message: 'Organization creation is not allowed' }, { status: 403 })
    )
    await expect(createTeam()).rejects.toThrow('Organization creation is not allowed')
    expect(mockAuthHandler).toHaveBeenCalledOnce()
  })

  it('delegates non-system-oauth routes directly to Better Auth', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/sign-in/sso', {
        method: 'POST',
      })
    )

    expect(response.status).toBe(204)
    expect(mockLoadSystemOAuthClientCredentials).not.toHaveBeenCalled()
    expect(mockAuthHandler).toHaveBeenCalledTimes(1)
  })

  it('delegates env-backed social auth callbacks directly to Better Auth', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/callback/github', {
        method: 'GET',
      })
    )

    expect(response.status).toBe(204)
    expect(mockLoadSystemOAuthClientCredentials).not.toHaveBeenCalled()
    expect(mockRunWithSystemOAuthClientCredentials).not.toHaveBeenCalled()
    expect(mockAuthHandler).toHaveBeenCalledTimes(1)
  })

  it.each([2, 0, -1, 1.5, null, '1'])(
    'K1 rejects unsupported personal seats=%s before subscription work or native dispatch',
    async (seats) => {
      mockGetBillingTierById.mockResolvedValue({
        id: 'personal',
        status: 'active',
        isPublic: true,
        ownerType: 'user',
      })
      const { handleAuthRequest } = await import('./route')
      const response = await handleAuthRequest(
        new Request('http://localhost/api/auth/subscription/upgrade', {
          method: 'POST',
          body: JSON.stringify({ plan: 'personal', referenceId: 'user-1', seats }),
        })
      )
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({
        error: 'Personal subscriptions require exactly one seat',
      })
      expect(mockAuthorizeSubscriptionReference).toHaveBeenCalled()
      expect(mockGetActiveSubscriptionForReference).not.toHaveBeenCalled()
      expect(mockAuthHandler).not.toHaveBeenCalled()
      expect(mockEnsurePlanChangePortalConfiguration).not.toHaveBeenCalled()
    }
  )

  it('starts first-subscription Checkout without requiring a Billing Portal configuration', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
    mockEnsurePlanChangePortalConfiguration.mockRejectedValue(
      new Error('Stripe Billing Portal is not configured')
    )
    mockGetBillingTierById.mockResolvedValue({
      id: 'public-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'user',
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'public-tier',
          referenceId: 'user-1',
        }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockAuthHandler).toHaveBeenCalledTimes(1)
    expect(mockHasPrivateBillingTierAccess).not.toHaveBeenCalled()
    expect(mockEnsurePlanChangePortalConfiguration).not.toHaveBeenCalled()
  })

  it.each([undefined, 'user', 'organization'])(
    'A4 derives organization customer mode from the validated tier (input: %s)',
    async (customerType) => {
      mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
      mockGetBillingTierById.mockResolvedValue({
        id: 'team',
        status: 'active',
        isPublic: true,
        ownerType: 'organization',
        seatMode: 'adjustable',
        seatCount: 1,
        seatMaximum: 10,
      })
      const { handleAuthRequest } = await import('./route')
      expect(
        (
          await handleAuthRequest(
            new Request('http://localhost/api/auth/subscription/upgrade', {
              method: 'POST',
              body: JSON.stringify({ plan: 'team', referenceId: 'org-1', customerType, seats: 2 }),
            })
          )
        ).status
      ).toBe(204)
      expect(await mockAuthHandler.mock.calls[0][0].json()).toMatchObject({
        customerType: 'organization',
        referenceId: 'org-1',
      })
    }
  )

  it('requires the plan-change Portal catalog for the subject existing subscription', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
    mockGetActiveSubscriptionForReference.mockResolvedValue({
      status: 'active',
      stripeCustomerId: 'cus_user_123',
      stripeSubscriptionId: 'sub_existing',
    })
    mockGetBillingTierById.mockResolvedValue({
      id: 'public-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'user',
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'public-tier',
          referenceId: 'user-1',
        }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockGetActiveSubscriptionForReference).toHaveBeenCalledWith({
      referenceType: 'user',
      referenceId: 'user-1',
    })
    expect(mockEnsurePlanChangePortalConfiguration).toHaveBeenCalledTimes(1)
    expect(mockAuthHandler).toHaveBeenCalledTimes(1)
    const delegatedRequest = mockAuthHandler.mock.calls[0]?.[0] as Request
    await expect(delegatedRequest.json()).resolves.toMatchObject({
      subscriptionId: 'sub_existing',
    })
  })

  it('rejects a supplied subscription outside the subject current subscription', async () => {
    mockGetBillingTierById.mockResolvedValue({
      id: 'public-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'user',
    })
    mockGetActiveSubscriptionForReference.mockResolvedValue({
      status: 'active',
      stripeSubscriptionId: 'sub_current',
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'public-tier',
          referenceId: 'user-1',
          subscriptionId: 'sub_other',
        }),
      })
    )

    expect(response.status).toBe(403)
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it('rejects plan confirmation for another user Stripe customer', async () => {
    mockGetBillingTierById.mockResolvedValue({
      id: 'public-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'user',
    })
    mockGetActiveSubscriptionForReference.mockResolvedValue({
      status: 'active',
      stripeCustomerId: 'cus_other_user',
      stripeSubscriptionId: 'sub_current',
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'public-tier',
          referenceId: 'user-1',
        }),
      })
    )

    expect(response.status).toBe(403)
    expect(mockEnsurePlanChangePortalConfiguration).not.toHaveBeenCalled()
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it('does not create a second subscription while the subject subscription is past due', async () => {
    mockGetBillingTierById.mockResolvedValue({
      id: 'public-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'user',
    })
    mockGetActiveSubscriptionForReference.mockResolvedValue({
      status: 'past_due',
      stripeSubscriptionId: 'sub_past_due',
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'public-tier',
          referenceId: 'user-1',
        }),
      })
    )

    expect(response.status).toBe(409)
    expect(mockEnsurePlanChangePortalConfiguration).not.toHaveBeenCalled()
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'configured minimum',
      tier: { seatMode: 'adjustable', seatCount: 3, seatMaximum: 10 },
      occupiedSeats: 1,
      requestedSeats: 2,
      authorizedSeats: 3,
    },
    {
      name: 'occupied seats',
      tier: { seatMode: 'adjustable', seatCount: 2, seatMaximum: 10 },
      occupiedSeats: 4,
      requestedSeats: 3,
      authorizedSeats: 4,
    },
  ])('normalizes organization seats to the $name', async (testCase) => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
    mockGetBillingTierById.mockResolvedValue({
      id: 'team-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'organization',
      ...testCase.tier,
    })
    mockGetOccupiedSeatCount.mockResolvedValue(testCase.occupiedSeats)

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'team-tier',
          referenceId: 'org-1',
          customerType: 'organization',
          seats: testCase.requestedSeats,
        }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockGetOccupiedSeatCount).toHaveBeenCalledWith('org-1')
    expect(mockAuthHandler).toHaveBeenCalledOnce()
    const delegatedRequest = mockAuthHandler.mock.calls[0]?.[0] as Request
    const delegatedBody = await delegatedRequest.json()
    expect(delegatedBody).toMatchObject({ seats: testCase.authorizedSeats })
    expect(delegatedBody).toHaveProperty('customerType', 'organization')
  })

  it.each([
    {
      name: 'adjustable maximum',
      tier: { seatMode: 'adjustable', seatCount: 2, seatMaximum: 5 },
      occupiedSeats: 1,
      requestedSeats: 6,
      error: 'Organization plan supports at most 5 seats',
    },
    {
      name: 'fixed tier seat count',
      tier: { seatMode: 'fixed', seatCount: 2, seatMaximum: null },
      occupiedSeats: 1,
      requestedSeats: 3,
      error: 'Organization plan supports at most 2 seats',
    },
    {
      name: 'fixed tier occupied seat count',
      tier: { seatMode: 'fixed', seatCount: 2, seatMaximum: null },
      occupiedSeats: 3,
      requestedSeats: 2,
      error: 'Organization plan supports at most 2 seats',
    },
  ])('rejects organization seats above the $name', async (testCase) => {
    mockGetBillingTierById.mockResolvedValue({
      id: 'team-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'organization',
      ...testCase.tier,
    })
    mockGetOccupiedSeatCount.mockResolvedValue(testCase.occupiedSeats)

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'team-tier',
          referenceId: 'org-1',
          seats: testCase.requestedSeats,
        }),
      })
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: testCase.error })
    expect(mockGetOccupiedSeatCount).toHaveBeenCalledWith('org-1')
    expect(mockEnsurePlanChangePortalConfiguration).not.toHaveBeenCalled()
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it('allows a cross-tier change to reduce licensed seats to the target fixed count', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
    mockGetBillingTierById.mockResolvedValue({
      id: 'team-new',
      status: 'active',
      isPublic: true,
      ownerType: 'organization',
      seatMode: 'fixed',
      seatCount: 2,
      seatMaximum: null,
    })
    mockGetActiveSubscriptionForReference.mockResolvedValue({
      status: 'active',
      stripeCustomerId: 'cus_user_123',
      stripeSubscriptionId: 'sub_current',
      seats: 8,
      tier: { id: 'team-old', seatCount: 2 },
    })
    mockGetOccupiedSeatCount.mockResolvedValue(2)

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'team-new',
          referenceId: 'org-1',
          subscriptionId: 'sub_current',
          seats: 2,
        }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockAuthHandler).toHaveBeenCalledOnce()
    const delegatedRequest = mockAuthHandler.mock.calls[0]?.[0] as Request
    await expect(delegatedRequest.json()).resolves.toMatchObject({ seats: 2 })
  })

  it('keeps seat reductions on the organization seat-management endpoint', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
    mockGetBillingTierById.mockResolvedValue({
      id: 'team-current',
      status: 'active',
      isPublic: true,
      ownerType: 'organization',
      seatMode: 'adjustable',
      seatCount: 2,
      seatMaximum: 10,
    })
    mockGetActiveSubscriptionForReference.mockResolvedValue({
      status: 'active',
      stripeCustomerId: 'cus_user_123',
      stripeSubscriptionId: 'sub_current',
      seats: 8,
      tier: { id: 'team-current', seatCount: 2 },
    })
    mockGetOccupiedSeatCount.mockResolvedValue(3)

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'team-current',
          referenceId: 'org-1',
          subscriptionId: 'sub_current',
          seats: 3,
        }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockEnsurePlanChangePortalConfiguration).toHaveBeenCalledTimes(1)
    expect(mockAuthHandler).toHaveBeenCalledOnce()
    const delegatedRequest = mockAuthHandler.mock.calls[0]?.[0] as Request
    await expect(delegatedRequest.json()).resolves.toMatchObject({ seats: 8 })
  })

  it('rejects an upgrade when the referenced billing subject does not match the tier', async () => {
    mockAuthorizeSubscriptionReference.mockResolvedValue(false)
    mockGetBillingTierById.mockResolvedValue({
      id: 'team-tier',
      status: 'active',
      isPublic: true,
      ownerType: 'organization',
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'team-tier',
          referenceId: 'user-1',
        }),
      })
    )

    expect(response.status).toBe(403)
    expect(mockAuthorizeSubscriptionReference).toHaveBeenCalledWith('user-1', {
      referenceType: 'organization',
      referenceId: 'user-1',
    })
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it.each([
    'subscription/billing-portal',
    'subscription/cancel',
    'organization/invite-member',
    'organization/update',
    'organization/cancel-invitation',
    'organization/update-member-role',
    'organization/remove-member',
    'organization/leave',
    'organization/delete',
    'organization/accept-invitation',
  ])('keeps the app-owned %s mutation unavailable through Better Auth', async (path) => {
    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request(`http://localhost/api/auth/${path}`, { method: 'POST' })
    )

    expect(response.status).toBe(404)
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it('rejects private tier upgrades without a persisted grant', async () => {
    mockGetBillingTierById.mockResolvedValue({
      id: 'private-tier',
      status: 'active',
      isPublic: false,
      ownerType: 'user',
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'private-tier',
          referenceId: 'user-1',
        }),
      })
    )

    expect(response.status).toBe(403)
    expect(mockHasPrivateBillingTierAccess).toHaveBeenCalledWith('user-1', 'private-tier')
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it('delegates private tier upgrades with a persisted grant', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
    mockGetBillingTierById.mockResolvedValue({
      id: 'private-tier',
      status: 'active',
      isPublic: false,
      ownerType: 'user',
    })
    mockHasPrivateBillingTierAccess.mockResolvedValue(true)

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/subscription/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          plan: 'private-tier',
          referenceId: 'user-1',
        }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockAuthHandler).toHaveBeenCalledTimes(1)
  })

  it('hydrates Alpaca paper credentials before delegating OAuth link routes', async () => {
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
    mockLoadSystemOAuthClientCredentials.mockResolvedValue({
      'alpaca-paper': {
        clientId: 'client-id',
        clientSecret: 'client-secret',
      },
    })

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/link-social', {
        method: 'POST',
        body: JSON.stringify({
          provider: 'alpaca-paper',
          callbackURL: 'http://localhost/workspace',
        }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockLoadSystemOAuthClientCredentials).toHaveBeenCalledWith(['alpaca-paper'])
    expect(mockRunWithSystemOAuthClientCredentials).toHaveBeenCalledTimes(1)
    expect(mockAuthHandler).toHaveBeenCalledTimes(1)
  })

  it.each(['github-repo', 'alpaca-paper'])(
    'hydrates %s credentials before delegating OAuth callbacks',
    async (providerId) => {
      mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))
      mockLoadSystemOAuthClientCredentials.mockResolvedValue({
        [providerId]: {
          clientId: 'client-id',
          clientSecret: 'client-secret',
        },
      })

      const { handleAuthRequest } = await import('./route')
      const response = await handleAuthRequest(
        new Request(`http://localhost/api/auth/callback/${providerId}?code=code`, {
          method: 'GET',
        })
      )

      expect(response.status).toBe(204)
      expect(mockLoadSystemOAuthClientCredentials).toHaveBeenCalledWith([providerId])
      expect(mockRunWithSystemOAuthClientCredentials).toHaveBeenCalledTimes(1)
      expect(mockAuthHandler).toHaveBeenCalledTimes(1)
    }
  )

  it('returns 400 when a system oauth callback provider is not configured', async () => {
    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/callback/github-repo', {
        method: 'GET',
      })
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'OAuth provider is not configured',
    })
    expect(mockAuthHandler).not.toHaveBeenCalled()
  })

  it('delegates Robinhood links with request-scoped registration credentials', async () => {
    enableRobinhood()
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/link-social', {
        method: 'POST',
        body: JSON.stringify({ provider: 'robinhood', callbackURL: '/workspace' }),
      })
    )

    expect(response.status).toBe(204)
    expect(mockLoadSystemOAuthClientCredentials).toHaveBeenCalledWith(['robinhood'])
    expect(mockRunWithSystemOAuthClientCredentials).toHaveBeenCalledWith(expect.any(Function), {
      robinhood: {
        clientId: '',
        clientSecret: '',
        fields: {},
      },
    })
  })

  it('uses the link registration stored in OAuth state for the Robinhood callback', async () => {
    enableRobinhood()
    findVerificationValue.mockResolvedValue({
      value: JSON.stringify({
        link: { userId: 'user-1' },
        serverContext: { providerId: 'robinhood', robinhoodClientId: 'registered-client' },
      }),
    })
    mockAuthHandler.mockResolvedValue(new Response(null, { status: 204 }))

    const { handleAuthRequest } = await import('./route')
    const response = await handleAuthRequest(
      new Request('http://localhost/api/auth/callback/robinhood?code=code&state=oauth-state')
    )

    expect(response.status).toBe(204)
    expect(mockLoadSystemOAuthClientCredentials).toHaveBeenCalledWith(['robinhood'])
    expect(findVerificationValue).toHaveBeenCalledWith('auth-state:oauth-state')
    expect(mockRunWithSystemOAuthClientCredentials).toHaveBeenCalledWith(expect.any(Function), {
      robinhood: { clientId: 'registered-client', clientSecret: '', fields: {} },
    })
  })
})
