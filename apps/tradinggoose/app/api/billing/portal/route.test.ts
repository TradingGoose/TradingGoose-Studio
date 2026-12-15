/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.fn()
const authorize = vi.fn()
const team = vi.fn()
const personal = vi.fn()
const createSession = vi.fn()
const createConfig = vi.fn()
const stripe = vi.fn()
vi.mock('@/lib/billing/authorization', () => ({ authorizeSubscriptionReference: authorize }))
vi.mock('@tradinggoose/db', async () => ({
  organization: (await import('@tradinggoose/db/schema')).organization,
  db: { select: () => ({ from: () => ({ where: () => ({ limit: team }) }) }) },
}))
vi.mock('@/lib/auth', () => ({ getSession: session }))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: true }),
}))
vi.mock('@/lib/billing/stripe-client', () => ({ requireStripeClient: stripe }))
vi.mock('@/lib/billing/stripe-customers', () => ({ getStoredStripeUserCustomerId: personal }))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }))
vi.mock('@/lib/urls/utils', () => ({ getBaseUrl: () => 'https://example.com' }))

async function postPortal(body?: unknown) {
  const { POST } = await import('./route')
  return POST(
    new Request('https://example.com/api/billing/portal', {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  )
}

function expectPortalSession(customer: string) {
  expect(createSession).toHaveBeenCalledWith({
    customer,
    return_url: 'https://example.com/workspace',
    configuration: 'bpc_management',
  })
}

describe('/api/billing/portal route', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    session.mockResolvedValue({ user: { id: 'user-1' } })
    stripe.mockReturnValue({
      billingPortal: {
        sessions: { create: createSession },
        configurations: {
          create: createConfig,
          list: () => [
            {
              is_default: true,
              business_profile: {},
              features: { subscription_update: { enabled: true } },
            },
          ],
        },
      },
    })
    personal.mockResolvedValue('cus_user_123')
    createSession.mockResolvedValue({ url: 'https://billing.stripe.test/session' })
    createConfig.mockResolvedValue({ id: 'bpc_management' })
  })

  it.each(['null', '[]', 'true', '42', '"team"', '{'])(
    'rejects invalid body %s before portal lookup',
    async (body) => {
      expect((await postPortal(body)).status).toBe(400)
      for (const call of [authorize, team, personal, stripe]) expect(call).not.toHaveBeenCalled()
    }
  )

  it.each([undefined, '', '{}'])(
    'opens the existing personal Customer portal for %j',
    async (body) => {
      const response = await postPortal(body)
      const payload = await response.json()

      expect(response.status).toBe(200)
      expect(payload.url).toBe('https://billing.stripe.test/session')
      expect(personal).toHaveBeenCalledWith('user-1')
      expectPortalSession('cus_user_123')
    }
  )

  it('A2 another current owner opens the canonical team Customer portal with plan updates disabled', async () => {
    session.mockResolvedValue({ user: { id: 'owner-B' } })
    authorize.mockResolvedValueOnce(true)
    team.mockResolvedValueOnce([{ stripeCustomerId: 'cus_team' }])
    expect((await postPortal({ organizationId: 'team' })).status).toBe(200)
    expect(authorize).toHaveBeenCalledWith('owner-B', {
      referenceType: 'organization',
      referenceId: 'team',
    })
    expectPortalSession('cus_team')
    expect(personal).not.toHaveBeenCalled()
    expect(createConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        features: expect.objectContaining({ subscription_update: { enabled: false } }),
      }),
      expect.objectContaining({ idempotencyKey: 'billing-portal:management-configuration' })
    )
  })

  it.each(['admin', 'member', 'departed-owner'])(
    'A2 refuses the team portal for %s',
    async (role) => {
      session.mockResolvedValue({ user: { id: role } })
      authorize.mockResolvedValueOnce(false)
      expect((await postPortal({ organizationId: 'team' })).status).toBe(403)
      expect(team).not.toHaveBeenCalled()
      expect(createSession).not.toHaveBeenCalled()
    }
  )

  it.each(['personal', 'team'])(
    'returns 404 when the %s has no canonical Customer',
    async (context) => {
      if (context === 'team') {
        authorize.mockResolvedValueOnce(true)
        team.mockResolvedValueOnce([{ stripeCustomerId: null }])
      } else personal.mockResolvedValueOnce(null)

      const response = await postPortal(context === 'team' ? { organizationId: 'team' } : {})
      const payload = await response.json()

      expect(response.status).toBe(404)
      expect(payload.error).toBe('Billing customer not found')
      expect(createSession).not.toHaveBeenCalled()
    }
  )

  it('returns 500 when canonical personal Customer lookup fails', async () => {
    personal.mockRejectedValueOnce(new Error('Database unavailable'))

    const response = await postPortal()
    const payload = await response.json()

    expect(response.status).toBe(500)
    expect(payload.error).toBe('Failed to create billing portal session')
    expect(createSession).not.toHaveBeenCalled()
  })
})
