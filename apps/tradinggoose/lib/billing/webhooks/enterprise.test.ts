/**
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { insertValues, requireBillingTierById, canonical, portal } = vi.hoisted(() => ({
  insertValues: vi.fn(),
  canonical: { customer: null as string | null },
  portal: vi.fn(),
  requireBillingTierById: vi.fn(),
}))

const insertQuery = {
  values: insertValues,
  onConflictDoUpdate: vi.fn().mockReturnThis(),
  returning: vi.fn().mockResolvedValue([{ id: 'sub_enterprise' }]),
}
const selectQuery = {
  from: vi.fn().mockReturnThis(),
  innerJoin: vi.fn().mockReturnThis(),
  then: (resolve: any) =>
    Promise.resolve([{ id: 'owner-B', name: 'Current owner', email: 'b@example.test' }]).then(
      resolve
    ),
  where: vi.fn().mockReturnThis(),
  limit: vi.fn().mockResolvedValue([]),
}

vi.mock('@tradinggoose/db', async () => ({
  organization: (await import('@tradinggoose/db/schema')).organization,
  db: {
    insert: vi.fn(() => insertQuery),
    select: vi.fn(() => selectQuery),
    update: () => ({
      set: (values: any) => ({
        where: async (condition: any) => {
          const conditions = Array.isArray(condition) ? condition : [condition]
          const matches = conditions.every((c: any) =>
            c.isNull ? canonical.customer === null : c.value === 'org_123'
          )
          if (matches && 'stripeCustomerId' in values) canonical.customer = values.stripeCustomerId
        },
      }),
    }),
  },
}))

vi.mock('@tradinggoose/db/schema', () => ({
  member: { organizationId: 'member.organizationId', role: 'member.role', userId: 'member.userId' },
  organization: {
    id: 'organization.id',
    name: 'organization.name',
    stripeCustomerId: 'organization.stripeCustomerId',
  },
  subscription: { stripeSubscriptionId: 'subscription.stripeSubscriptionId' },
  user: {
    id: 'user.id',
    name: 'user.name',
    email: 'user.email',
    stripeCustomerId: 'user.stripeCustomerId',
  },
}))

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((field, value) => ({ field, value })),
  and: vi.fn((...conditions) => conditions),
  isNull: (field: unknown) => ({ field, isNull: true }),
}))

vi.mock('@/lib/billing/tiers', () => ({
  getTierIncludedUsageLimit: vi.fn(() => 100),
  isOrganizationBillingTier: vi.fn(() => true),
  requireBillingTierById,
}))

vi.mock('@/components/emails/render-email', () => ({
  getEmailSubject: vi.fn(),
  renderEnterpriseSubscriptionEmail: vi.fn(),
}))

vi.mock('@/lib/email/locale', () => ({ resolveEmailLocale: vi.fn() }))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: vi.fn().mockResolvedValue({ success: true }) }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}))

describe('handleManualEnterpriseSubscription', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
    vi.clearAllMocks()
    insertValues.mockReturnValue(insertQuery)
    canonical.customer = null
    selectQuery.limit.mockImplementation(
      async () => [{ id: 'org_123', name: 'Team', stripeCustomerId: canonical.customer }] as never
    )
    portal.mockResolvedValue({ url: 'https://billing.example/portal' })
    requireBillingTierById.mockResolvedValue({
      id: 'tier_enterprise',
      displayName: 'Enterprise',
      ownerType: 'organization',
      usageScope: 'individual',
    })
  })

  it.each([null, 'cus_established'])(
    'L4 enterprise provisioning opens the canonical team portal without replacing %s',
    async (existing) => {
      canonical.customer = existing
      const { handleManualEnterpriseSubscription } = await import('./enterprise')
      await handleManualEnterpriseSubscription({
        data: {
          object: {
            id: 'sub_stripe_enterprise',
            customer: 'cus_enterprise',
            status: 'active',
            metadata: {
              referenceType: 'organization',
              referenceId: 'org_123',
              billingTierId: 'tier_enterprise',
              monthlyPrice: '100',
              seats: '5',
            },
            items: { data: [] },
          },
        },
      } as any)
      const { POST } = await import('@/app/api/billing/portal/route')
      const response = await POST(
        new Request('http://localhost/api/billing/portal', {
          method: 'POST',
          body: JSON.stringify({ organizationId: 'org_123' }),
        })
      )
      expect(response.status).toBe(200)
      expect(canonical.customer).toBe(existing ?? 'cus_enterprise')
      expect(portal).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ customer: existing ?? 'cus_enterprise' })
      )
      expect(insertValues).toHaveBeenCalledWith(
        expect.objectContaining({ referenceId: 'org_123', stripeCustomerId: 'cus_enterprise' })
      )
    }
  )

  it('A3 normalizes enterprise identifiers and notifies current owners by team reference', async () => {
    const { handleManualEnterpriseSubscription } = await import('./enterprise')

    await handleManualEnterpriseSubscription({
      data: {
        object: {
          id: 'sub_stripe_enterprise',
          customer: 'cus_enterprise',
          metadata: {
            referenceType: 'organization',
            referenceId: ' org_123 ',
            billingTierId: ' tier_enterprise ',
            monthlyPrice: '100',
            seats: '5',
          },
          items: { data: [] },
          status: 'active',
        },
      },
    } as any)

    const { sendEmail } = await import('@/lib/email/mailer')
    expect(selectQuery.where).toHaveBeenCalledWith([
      { field: 'member.organizationId', value: 'org_123' },
      { field: 'member.role', value: 'owner' },
    ])
    expect(sendEmail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: 'b@example.test' })
    )
    expect(requireBillingTierById).toHaveBeenCalledWith('tier_enterprise')
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceId: 'org_123',
        billingTierId: 'tier_enterprise',
        metadata: expect.objectContaining({
          referenceId: 'org_123',
          billingTierId: 'tier_enterprise',
        }),
      })
    )
  })
})

vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'owner-B' } }) }))
vi.mock('@/lib/billing/authorization', () => ({ authorizeSubscriptionReference: async () => true }))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: true }),
  BILLING_DISABLED_ERROR: 'Disabled',
}))
vi.mock('@/lib/billing/stripe-client', () => ({ requireStripeClient: () => ({}) }))
vi.mock('@/lib/billing/stripe-customers', () => ({ ensureStripeUserCustomer: vi.fn() }))
vi.mock('@/lib/billing/stripe-portal', () => ({ createBillingManagementPortalSession: portal }))

afterEach(() => vi.unstubAllEnvs())
