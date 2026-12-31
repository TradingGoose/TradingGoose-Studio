/** @vitest-environment node */
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import { GET, POST } from './route'

const f = vi.hoisted(() => ({
  auth: vi.fn(),
  authorize: vi.fn(),
  options: { max: 10 },
  transaction: vi.fn(),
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
  authorizeUpgradeTier: f.authorize,
  handleBillingWriteWithAuth: f.webhook,
  handleProfileWriteWithAuth: f.auth,
  getSession: f.session,
}))
vi.mock('@tradinggoose/db', () => ({
  organizationAdmissionDb: { $client: { options: f.options }, transaction: f.transaction },
}))
vi.mock('@/lib/oauth', () => ({
  isSignInOAuthProviderId: (id: string) => ['github', 'google'].includes(id),
}))
vi.mock('@/lib/oauth/system-managed-config', () => ({
  loadSystemOAuthClientCredentials: f.credentials,
  runWithSystemOAuthClientCredentials: f.scoped,
}))

function request(path: string, method = 'GET', body?: unknown) {
  const handler = method === 'POST' ? POST : GET
  return handler(
    new Request(`http://localhost/api/auth/${path}`, { method, body: JSON.stringify(body) })
  )
}

describe('/api/auth/[...all] route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    f.auth.mockResolvedValue(new Response(null, { status: 204 }))
    f.credentials.mockResolvedValue({})
  })
  it.each([
    [10, 200],
    [4, 409],
    [3, 'throw'],
  ] as const)(
    'reserves two of %i connections and releases upgrades on %s',
    async (max, outcome) => {
      f.options.max = max
      const execute = vi.fn(async (_lock: SQL) => [{ acquired: true }])
      f.transaction.mockImplementation((run) => run({ execute }))
      f.authorize.mockImplementation((_, { customerType, referenceId }) => ({
        tier: { ownerType: customerType },
        reference: { referenceId },
      }))
      let release!: () => void
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      f.auth.mockImplementation(async () => {
        await pending
        if (outcome === 'throw') throw new Error(outcome)
        return new Response(null, { status: outcome })
      })
      const accounts = Array.from({ length: max }, (_, i) => ({
        customerType: i % 2 ? 'user' : 'organization',
        referenceId: `account-${i}`,
      }))
      const results = Promise.allSettled(
        accounts.map((body) => request('subscription/upgrade', 'POST', body))
      )
      await vi.waitFor(() => expect(f.authorize).toHaveBeenCalledTimes(max))
      expect(f.transaction).toHaveBeenCalledTimes(max - 2)
      expect(f.auth).toHaveBeenCalledTimes(max - 2)
      await expect(
        withOrganizationAdmission({ organizationId: 'other' }, async () => 'ok')
      ).resolves.toBe('ok')
      release()
      for (const result of await results)
        expect(result.status === 'fulfilled' ? result.value.status : result.reason.message).toBe(
          outcome
        )
      expect(f.auth).toHaveBeenCalledTimes(max)
      const locks = execute.mock.calls.map(([lock]) => new PgDialect().sqlToQuery(lock).params)
      expect(locks).toHaveLength(max + 1)
      for (const { customerType, referenceId } of accounts)
        expect(locks).toContainEqual([
          customerType === 'user' ? 1910620201 : 1910620202,
          referenceId,
        ])
    }
  )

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
      expect(await POST(request)).toBe(result)
      expect(f.webhook).toHaveBeenCalledExactlyOnceWith(request)
      expect(f.auth).not.toHaveBeenCalled()
      expect(f.session).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['sign-in/sso', 'POST'],
    ['subscription/billing-portal', 'POST'],
    ['subscription/restore', 'POST'],
    ['callback/github', 'GET'],
  ])('delegates %s directly to Better Auth', async (path, method) => {
    expect((await request(path, method)).status).toBe(204)
    expect(f.credentials).not.toHaveBeenCalled()
    expect(f.scoped).not.toHaveBeenCalled()
    expect(f.auth).toHaveBeenCalledOnce()
  })

  it.each([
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
