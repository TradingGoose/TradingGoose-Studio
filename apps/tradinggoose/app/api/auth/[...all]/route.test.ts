/** @vitest-environment node */
import { type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAuthRequest } from './route'

const f = vi.hoisted(() => ({
  auth: vi.fn(),
  webhook: vi.fn(),
  credentials: vi.fn(),
  scoped: vi.fn((run: () => Promise<Response>) => run()),
  session: vi.fn(),
  verify: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({
  auth: {
    handler: f.auth,
    $context: Promise.resolve({ internalAdapter: { findVerificationValue: f.verify } }),
  },
  createOAuthAuth: () => ({ handler: f.auth }),
  handleStripeWebhookWithAuth: f.webhook,
  handleProfileWriteWithAuth: f.auth,
  getSession: f.session,
}))
vi.mock('@/lib/oauth', () => ({
  isSignInOAuthProviderId: (id: string) => ['github', 'google'].includes(id),
}))
vi.mock('@/lib/oauth/system-managed-config', () => ({
  loadSystemOAuthClientCredentials: f.credentials,
  runWithSystemOAuthClientCredentials: f.scoped,
}))

function request(path: string, method = 'GET', body?: unknown) {
  return handleAuthRequest(
    new Request(`http://localhost/api/auth/${path}`, { method, body: JSON.stringify(body) })
  )
}

describe('/api/auth/[...all] route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    f.auth.mockResolvedValue(new Response(null, { status: 204 }))
    f.credentials.mockResolvedValue({})
    f.session.mockResolvedValue({ user: { id: 'user-1' } })
  })
  it.each([200, 400, 500])(
    'G1 routes the original Stripe webhook request through atomic native handling and preserves status %s',
    async (status) => {
      const request = new Request('http://localhost/api/auth/stripe/webhook', {
        method: 'POST',
        headers: { 'stripe-signature': 'signature' },
        body: '{"type":"customer.subscription.created"}',
      })
      const result = Response.json({ status }, { status })
      f.webhook.mockResolvedValue(result)
      expect(await handleAuthRequest(request)).toBe(result)
      expect(f.webhook).toHaveBeenCalledExactlyOnceWith(request)
      expect(f.auth).not.toHaveBeenCalled()
      expect(f.session).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['sign-in/sso', 'POST'],
    ['callback/github', 'GET'],
  ])('delegates %s directly to Better Auth', async (path, method) => {
    expect((await request(path, method)).status).toBe(204)
    expect(f.credentials).not.toHaveBeenCalled()
    expect(f.scoped).not.toHaveBeenCalled()
    expect(f.auth).toHaveBeenCalledOnce()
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
    expect((await request(path, 'POST')).status).toBe(404)
    expect(f.auth).not.toHaveBeenCalled()
  })

  it.each([
    ['alpaca-paper', 'link-social'],
    ['alpaca-paper', 'callback'],
    ['github-repo', 'callback'],
    ['robinhood', 'link-social'],
    ['robinhood', 'callback'],
  ])('hydrates %s credentials for %s', async (provider, route) => {
    const robinhood = provider === 'robinhood'
    const callback = route === 'callback'
    const credentials = robinhood
      ? { clientId: '', clientSecret: '', fields: {} }
      : { clientId: 'client-id', clientSecret: 'client-secret' }
    f.credentials.mockResolvedValue({ [provider]: credentials })
    if (robinhood && callback)
      f.verify.mockResolvedValue({
        value: JSON.stringify({
          link: { userId: 'user-1' },
          serverContext: { providerId: provider, robinhoodClientId: 'registered-client' },
        }),
      })
    const response = callback
      ? await request(`callback/${provider}?code=code${robinhood ? '&state=oauth-state' : ''}`)
      : await request(route, 'POST', {
          provider,
          callbackURL: robinhood ? '/workspace' : 'http://localhost/workspace',
        })
    expect(response.status).toBe(204)
    expect(f.auth).toHaveBeenCalledOnce()
    expect(f.credentials).toHaveBeenCalledExactlyOnceWith([provider])
    if (robinhood && callback) expect(f.verify).toHaveBeenCalledWith('auth-state:oauth-state')
    expect(f.scoped).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
      [provider]:
        robinhood && callback ? { ...credentials, clientId: 'registered-client' } : credentials,
    })
  })

  it('rejects an unconfigured system OAuth callback', async () => {
    const response = await request('callback/github-repo')
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'OAuth provider is not configured' })
    expect(f.auth).not.toHaveBeenCalled()
  })
})

vi.hoisted(() => vi.stubEnv('DATABASE_URL', 'postgres://mock-only/no-network'))
vi.mock('@/lib/billing/tiers', () => ({
  getBillingTierById: async () => ({ status: 'active', ownerType: 'organization' }),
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
    const { db, organizationAdmissionDb } = await import('@tradinggoose/db')
    const { withOrganizationAdmission } = await import('@/lib/organization/admission')
    const customers = new Set<string>()
    const create = vi.fn()
    let release!: () => void
    const persistence = new Promise<void>((resolve) => {
      release = resolve
    })
    const teams = Array.from({ length: 30 }, (_, i) => (mode === 'same' ? 'team' : `team-${i}`))
    f.auth.mockImplementation(async (request: Request) => {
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
      request('subscription/upgrade', 'POST', { plan: 'team', referenceId, customerType: 'user' })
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
