/**
 * @vitest-environment node
 */

import { type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockAuthHandler,
  mockStripeWebhookHandler,
  mockLoadSystemOAuthClientCredentials,
  mockRunWithSystemOAuthClientCredentials,
  mockIsSignInOAuthProviderId,
  mockGetSession,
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
  findVerificationValue: vi.fn(),
}))

vi.mock('better-auth/next-js', () => ({
  toNextJsHandler: (handler: (request: Request) => Promise<Response>) => ({
    GET: handler,
    POST: handler,
  }),
}))

vi.mock('@/lib/auth', () => ({
  auth: {
    handler: mockAuthHandler,
    $context: Promise.resolve({ internalAdapter: { findVerificationValue } }),
  },
  createOAuthAuth: () => ({ handler: mockAuthHandler }),
  handleStripeWebhookWithAuth: mockStripeWebhookHandler,
  handleProfileWriteWithAuth: (request: Request) => mockAuthHandler(request),
  getSession: () => mockGetSession(),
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
    mockRunWithSystemOAuthClientCredentials.mockImplementation(async (callback: () => Response) =>
      callback()
    )
  })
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

vi.hoisted(() => vi.stubEnv('DATABASE_URL', 'postgres://mock-only/no-network'))
vi.mock('@/lib/billing/tiers', () => ({
  getBillingTierById: async () => ({ ownerType: 'organization' }),
}))
vi.mock('@tradinggoose/db', (original) => original())
vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: (client: unknown) => client }))
const locks = new Set<string>()
vi.mock('postgres', () => ({
  default: (_url: string, { max }: { max: number }) => {
    const waiting: Array<() => void> = []
    let active = 0
    const run = async (work: () => Promise<unknown>) => {
      if (active === max) await new Promise<void>((resolve) => waiting.push(resolve))
      else active++
      try {
        return await work()
      } finally {
        const next = waiting.shift()
        if (next) next()
        else active--
      }
    }
    return {
      max,
      get active() {
        return active
      },
      execute: () => run(async () => []),
      transaction: (write: (tx: unknown) => Promise<unknown>) =>
        run(async () => {
          let held: string | undefined
          try {
            return await write({
              execute: (statement: SQL) => {
                const { params } = new PgDialect().sqlToQuery(statement)
                expect(params[0]).toBe(1910620202)
                const id = String(params[1])
                if (locks.has(id)) return [{ acquired: false }]
                locks.add(id)
                held = id
                return [{ acquired: true }]
              },
            })
          } finally {
            if (held) locks.delete(held)
          }
        }),
    }
  },
}))
afterAll(() => vi.unstubAllEnvs())

it.each(['same', 'different'])(
  'keeps the main pool available through %s-team Checkout persistence',
  async (mode) => {
    const { handleAuthRequest } = await import('./route')
    const { db, organizationAdmissionDb } = await import('@tradinggoose/db')
    const { withOrganizationAdmission } = await import('@/lib/organization/admission')
    const customers = new Set<string>()
    const create = vi.fn()
    let release!: () => void
    const persistence = new Promise<void>((resolve) => {
      release = resolve
    })
    const teams = Array.from({ length: 30 }, (_, i) => (mode === 'same' ? 'team' : `team-${i}`))
    mockAuthHandler.mockImplementation(async (request: Request) => {
      const { referenceId } = await request.json()
      await db.execute(sql`lookup`)
      if (!customers.has(referenceId)) {
        create(referenceId)
        await persistence
        await db.execute(sql`persist`)
        expect(locks.has(referenceId)).toBe(true)
        customers.add(referenceId)
      }
      return Response.json({ referenceId })
    })
    const requests = teams.map((referenceId) =>
      handleAuthRequest(
        new Request('http://localhost/api/auth/subscription/upgrade', {
          method: 'POST',
          body: JSON.stringify({ plan: 'team', referenceId, customerType: 'user' }),
        })
      )
    )
    try {
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(mode === 'same' ? 1 : 10))
      expect(db).toMatchObject({ max: 20, active: 0 })
      expect(organizationAdmissionDb).toMatchObject({ max: 10 })
      await expect(db.execute(sql`unrelated`)).resolves.toEqual([])
      const writer = withOrganizationAdmission({ organizationId: teams[0] }, async () => {
        expect(customers.has(teams[0])).toBe(true)
        throw new Error('rejected')
      })
      const rejected = expect(writer).rejects.toThrow('rejected')
      release()
      expect((await Promise.all(requests)).every((r) => r.ok)).toBe(true)
      await rejected
      expect(customers).toEqual(new Set(teams))
      expect(create).toHaveBeenCalledTimes(customers.size)
      expect(organizationAdmissionDb).toMatchObject({ active: 0 })
      expect(locks.size).toBe(0)
    } finally {
      release()
      await Promise.allSettled(requests)
    }
  }
)
