/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockGetSession = vi.fn()
const authorize = vi.fn()
const team = vi.fn()
vi.mock('@/lib/billing/authorization', () => ({ authorizeSubscriptionReference: authorize }))
vi.mock('@tradinggoose/db', async () => ({
  organization: (await import('@tradinggoose/db/schema')).organization,
  db: { select: () => ({ from: () => ({ where: () => ({ limit: team }) }) }) },
}))
const mockGetBillingGateState = vi.fn()
const mockRequireStripeClient = vi.fn()
const mockGetStoredStripeUserCustomerId = vi.fn()
const mockStripeBillingPortalSessionsCreate = vi.fn()
const mockStripeBillingPortalConfigurationsList = vi.fn()
const mockStripeBillingPortalConfigurationsCreate = vi.fn()
vi.mock('@/lib/auth', () => ({
  getSession: mockGetSession,
}))

vi.mock('@/lib/billing/settings', () => ({
  BILLING_DISABLED_ERROR: 'Billing is not enabled.',
  getBillingGateState: mockGetBillingGateState,
}))

vi.mock('@/lib/billing/stripe-client', () => ({
  requireStripeClient: mockRequireStripeClient,
}))

vi.mock('@/lib/billing/stripe-customers', () => ({
  getStoredStripeUserCustomerId: mockGetStoredStripeUserCustomerId,
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: vi.fn() }),
}))

vi.mock('@/lib/urls/utils', () => ({
  getBaseUrl: () => 'https://example.com',
}))

async function postPortal(body = {}) {
  const { POST } = await import('./route')
  return POST(
    new Request('https://example.com/api/billing/portal', {
      method: 'POST',
      body: JSON.stringify(body),
    })
  )
}

function expectPortalSession(customer: string) {
  expect(mockStripeBillingPortalSessionsCreate).toHaveBeenCalledWith({
    customer,
    return_url: 'https://example.com/workspace',
    configuration: 'bpc_management',
  })
}

describe('/api/billing/portal route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()

    mockGetSession.mockResolvedValue({
      user: { id: 'user-1' },
    })
    mockGetBillingGateState.mockResolvedValue({
      billingEnabled: true,
    })
    mockRequireStripeClient.mockReturnValue({
      billingPortal: {
        configurations: {
          create: mockStripeBillingPortalConfigurationsCreate,
          list: mockStripeBillingPortalConfigurationsList,
        },
        sessions: {
          create: mockStripeBillingPortalSessionsCreate,
        },
      },
    })
    mockGetStoredStripeUserCustomerId.mockResolvedValue('cus_user_123')
    mockStripeBillingPortalSessionsCreate.mockResolvedValue({
      url: 'https://billing.stripe.test/session',
    })
    mockStripeBillingPortalConfigurationsCreate.mockResolvedValue({ id: 'bpc_management' })
    mockStripeBillingPortalConfigurationsList.mockReturnValue({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'bpc_default',
          is_default: true,
          business_profile: {
            headline: null,
            privacy_policy_url: null,
            terms_of_service_url: null,
          },
          login_page: { enabled: false },
          features: {
            customer_update: { enabled: true, allowed_updates: ['email'] },
            invoice_history: { enabled: true },
            payment_method_update: { enabled: true },
            subscription_cancel: {
              enabled: true,
              mode: 'at_period_end',
              proration_behavior: 'none',
              cancellation_reason: { enabled: false, options: [] },
            },
            subscription_update: { enabled: false },
          },
        }
      },
    })
  })

  it('opens a personal portal using the existing native canonical Customer', async () => {
    const response = await postPortal()
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload.url).toBe('https://billing.stripe.test/session')
    expect(mockGetStoredStripeUserCustomerId).toHaveBeenCalledWith('user-1')
    expectPortalSession('cus_user_123')
  })

  it('A2 another current owner opens the canonical team Customer portal with plan updates disabled', async () => {
    mockGetSession.mockResolvedValue({ user: { id: 'owner-B' } })
    authorize.mockResolvedValueOnce(true)
    team.mockResolvedValueOnce([{ stripeCustomerId: 'cus_team' }])
    expect((await postPortal({ organizationId: 'team' })).status).toBe(200)
    expect(authorize).toHaveBeenCalledWith('owner-B', {
      referenceType: 'organization',
      referenceId: 'team',
    })
    expectPortalSession('cus_team')
    expect(mockGetStoredStripeUserCustomerId).not.toHaveBeenCalled()
    expect(mockStripeBillingPortalConfigurationsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        features: expect.objectContaining({ subscription_update: { enabled: false } }),
      }),
      expect.objectContaining({ idempotencyKey: 'billing-portal:management-configuration' })
    )
  })

  it.each(['admin', 'member', 'departed-owner'])(
    'A2 refuses the team portal for %s',
    async (role) => {
      mockGetSession.mockResolvedValue({ user: { id: role } })
      authorize.mockResolvedValueOnce(false)
      expect((await postPortal({ organizationId: 'team' })).status).toBe(403)
      expect(team).not.toHaveBeenCalled()
      expect(mockStripeBillingPortalSessionsCreate).not.toHaveBeenCalled()
    }
  )

  it.each(['personal', 'team'])(
    'returns 404 when the %s has no canonical Customer',
    async (context) => {
      if (context === 'team') {
        authorize.mockResolvedValueOnce(true)
        team.mockResolvedValueOnce([{ stripeCustomerId: null }])
      } else mockGetStoredStripeUserCustomerId.mockResolvedValueOnce(null)

      const response = await postPortal(context === 'team' ? { organizationId: 'team' } : {})
      const payload = await response.json()

      expect(response.status).toBe(404)
      expect(payload.error).toBe('Billing customer not found')
      expect(mockStripeBillingPortalSessionsCreate).not.toHaveBeenCalled()
    }
  )

  it('returns 500 when canonical personal Customer lookup fails', async () => {
    mockGetStoredStripeUserCustomerId.mockRejectedValueOnce(new Error('Database unavailable'))

    const response = await postPortal()
    const payload = await response.json()

    expect(response.status).toBe(500)
    expect(payload.error).toBe('Failed to create billing portal session')
    expect(mockStripeBillingPortalSessionsCreate).not.toHaveBeenCalled()
  })
})
