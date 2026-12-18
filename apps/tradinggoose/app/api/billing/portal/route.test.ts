/** @vitest-environment node */
import { beforeEach, expect, it, vi } from 'vitest'

const session = vi.fn()
const authorize = vi.fn()
const customer = vi.fn()
const createSession = vi.fn()
const createConfig = vi.fn()
const stripe = vi.fn()
const admit = vi.fn((_target: unknown, issue: () => Promise<Response>) => issue())
vi.mock('@/lib/organization/admission', () => ({ withOrganizationAdmission: admit }))
vi.mock('@/lib/billing/authorization', () => ({ authorizeSubscriptionReference: authorize }))
vi.mock('@/lib/auth', () => ({ getSession: session }))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: true }),
}))
vi.mock('@/lib/billing/stripe-client', () => ({ requireStripeClient: stripe }))
vi.mock('@/lib/billing/stripe-customers', () => ({ resolveBillingCustomer: customer }))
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

beforeEach(() => {
  vi.clearAllMocks()
  session.mockResolvedValue({ user: { id: 'owner-B' } })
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
  authorize.mockResolvedValue(true)
  createSession.mockResolvedValue({ url: 'https://billing.stripe.test/session' })
  createConfig.mockResolvedValue({ id: 'bpc_management' })
})

it.each(['null', '[]', 'true', '42', '"team"', '{'])(
  'rejects invalid body %s before portal lookup',
  async (body) => {
    expect((await postPortal(body)).status).toBe(400)
    for (const call of [authorize, customer, stripe]) expect(call).not.toHaveBeenCalled()
  }
)

const team = { organizationId: 'team' }
it.each([undefined, '', '{}', team])('A2 opens the canonical portal for %j', async (body) => {
  const isTeam = body === team
  const reference = isTeam
    ? { referenceType: 'organization', referenceId: 'team' }
    : { referenceType: 'user', referenceId: 'owner-B' }
  const id = isTeam ? 'cus_team' : 'cus_user_123'
  customer.mockResolvedValueOnce({ customerId: id })
  const response = await postPortal(body)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ url: 'https://billing.stripe.test/session' })
  expect(admit).toHaveBeenCalledTimes(isTeam ? 1 : 0)
  if (isTeam) expect(authorize).toHaveBeenCalledWith('owner-B', reference)
  expect(customer).toHaveBeenCalledExactlyOnceWith(expect.anything(), reference)
  expect(createSession).toHaveBeenCalledWith({
    customer: id,
    return_url: 'https://example.com/workspace',
    configuration: 'bpc_management',
  })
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
    expect((await postPortal(team)).status).toBe(403)
    expect(customer).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
  }
)

it.each([
  [team, 404, 'Billing customer not found'],
  [{}, 404, 'Billing customer not found'],
  [{}, 500, 'Failed to create billing portal session'],
] as const)('handles a failed lookup for %j with %i', async (body, status, error) => {
  if (status === 500) customer.mockRejectedValueOnce(new Error('Database unavailable'))
  else customer.mockResolvedValueOnce({ customerId: null })
  const response = await postPortal(body)
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({ error })
  expect(createSession).not.toHaveBeenCalled()
})
