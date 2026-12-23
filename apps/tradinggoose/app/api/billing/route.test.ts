import type { RemoteCallback } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockGetSession = vi.fn()
const mockGetBillingGateState = vi.fn()
const mockGetSimplifiedBillingSummary = vi.fn()
const mockGetOrganizationBillingData = vi.fn()
const query = vi.fn<RemoteCallback>()
vi.mock('@tradinggoose/db', async () => ({
  db: (await import('drizzle-orm/pg-proxy')).drizzle(query),
}))
vi.mock('@/lib/auth', () => ({
  getSession: mockGetSession,
}))

vi.mock('@/lib/billing/core/billing', () => ({
  getSimplifiedBillingSummary: mockGetSimplifiedBillingSummary,
}))

vi.mock('@/lib/billing/core/organization', () => ({
  getOrganizationBillingData: mockGetOrganizationBillingData,
}))

vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: mockGetBillingGateState,
}))

async function billing(context: 'user' | 'organization', status = 200) {
  const { GET } = await import('./route')
  const url = new URL('http://localhost:3000/api/billing')
  url.searchParams.set('context', context)
  if (context === 'organization') url.searchParams.set('id', 'org-1')
  const response = await GET(new NextRequest(url))
  expect(response.status).toBe(status)
  return response.json()
}
describe('/api/billing route', () => {
  const personalSummary = {
    id: 'sub_user_1',
    billingBlocked: false,
    type: 'individual',
    isPaid: false,
    status: null,
    seats: null,
    stripeSubscriptionId: null,
    periodEnd: null,
    tier: {
      id: 'tier_free',
      displayName: 'Free',
      ownerType: 'user',
      usageScope: 'individual',
      monthlyPriceUsd: 0,
      yearlyPriceUsd: 0,
    },
    usage: {
      current: 0,
      limit: 25,
      percentUsed: 0,
      isWarning: false,
      isExceeded: false,
      billingPeriodStart: null,
      billingPeriodEnd: null,
      lastPeriodCost: 0,
    },
  }
  const activeTeamSession = { user: { id: 'user-1' }, session: { activeOrganizationId: 'org-1' } }
  beforeEach(() => {
    vi.clearAllMocks()

    query.mockResolvedValue({ rows: [] })
    mockGetSession.mockResolvedValue({ user: { id: 'user-1' } })

    mockGetBillingGateState.mockResolvedValue({
      billingEnabled: true,
      stripeConfigured: true,
    })

    mockGetSimplifiedBillingSummary.mockResolvedValue(personalSummary)
  })

  it('returns the personal billing summary for context=user even when the session is org-active', async () => {
    mockGetSession.mockResolvedValue(activeTeamSession)

    const payload = await billing('user')
    expect(payload.context).toBe('user')
    expect(payload.userRole).toBeUndefined()
    expect(payload.data.tier.ownerType).toBe('user')
    expect(payload.data.usage.limit).toBe(25)
    expect(payload.data).toEqual({ ...personalSummary, billingEnabled: true })
    expect(payload.data.organizationId).toBeUndefined()
    expect(mockGetSimplifiedBillingSummary).toHaveBeenCalledWith('user-1')
    expect(mockGetOrganizationBillingData).not.toHaveBeenCalled()
  })

  it('keeps explicit organization billing access restricted to organization members', async () => {
    mockGetSession.mockResolvedValue(activeTeamSession)
    const payload = await billing('organization', 403)
    const [sql, params] = query.mock.calls[0]
    expect(sql).toContain(
      'from "member" where ("member"."organization_id" = $1 and "member"."user_id" = $2)'
    )
    expect(params).toEqual(['org-1', 'user-1', 1])
    expect(payload.error).toBe('Access denied - not a member of this organization')
    expect(mockGetOrganizationBillingData).not.toHaveBeenCalled()
  })

  it('returns an explicit unsubscribed projection for an authorized organization', async () => {
    mockGetSession.mockResolvedValue({ user: { id: 'user-1' } })
    query.mockResolvedValue({ rows: [['owner']] })
    mockGetOrganizationBillingData.mockResolvedValue({
      organizationId: 'org-1',
      organizationName: 'Acme',
      subscriptionTier: null,
      subscriptionStatus: null,
      seatPriceUsd: 0,
      totalSeats: 1,
      totalCurrentUsage: 0,
      totalUsageLimit: 0,
      warningThresholdPercent: 0,
      minimumUsageLimit: 0,
      averageUsagePerMember: 0,
      billingPeriodStart: null,
      billingPeriodEnd: null,
      members: [],
    })

    const payload = await billing('organization')
    expect(payload.userRole).toBe('owner')
    expect(payload.data).toMatchObject({
      organizationId: 'org-1',
      subscriptionTier: null,
      subscriptionStatus: null,
      billingEnabled: true,
    })
  })

  it.each(['member', 'owner', 'admin'])(
    'limits individual billing details to the roster for ordinary members (viewer: %s)',
    async (role) => {
      query.mockResolvedValue({ rows: [[role]] })
      const roster = [
        { userId: 'user-1', role, currentUsage: 8 },
        { userId: 'peer', role: 'member', currentUsage: 4 },
      ]
      const actors = ['grant-only', 'former'].map((userId) => ({
        userId,
        userName: userId,
        userEmail: `${userId}@example.com`,
        currentUsage: 2,
        role: null,
        joinedAt: null,
        lastActive: new Date('2026-04-10T00:00:00Z'),
      }))
      mockGetOrganizationBillingData.mockResolvedValue({
        organizationId: 'org-1',
        billingBlocked: true,
        subscriptionTier: { usageScope: 'individual' },
        totalCurrentUsage: 16,
        totalUsageLimit: 90,
        members: [...roster, ...actors],
      })

      const { data, userRole } = await billing('organization')
      expect(userRole).toBe(role)
      expect(data).toMatchObject({
        billingBlocked: true,
        totalCurrentUsage: 16,
        totalUsageLimit: 90,
      })
      expect(data.members.slice(0, 2)).toMatchObject(roster)
      expect(data.members.slice(2)).toEqual(
        role === 'member'
          ? []
          : actors.map((row) => ({ ...row, lastActive: row.lastActive.toISOString() }))
      )
    }
  )

  it('returns organization-shaped billing data only for explicit organization context', async () => {
    mockGetSession.mockResolvedValue(activeTeamSession)
    query.mockResolvedValue({ rows: [['admin']] })
    mockGetOrganizationBillingData.mockResolvedValue({
      organizationId: 'org-1',
      organizationName: 'Acme',
      subscriptionTier: {
        id: 'tier_org',
        displayName: 'Team',
        status: 'archived',
        ownerType: 'organization',
        usageScope: 'pooled',
        monthlyPriceUsd: 20,
        canEditUsageLimit: true,
        canConfigureSso: true,
        hasStripeMonthlyPriceId: true,
      },
      subscriptionStatus: 'active',
      billingInterval: 'year',
      cancelAtPeriodEnd: false,
      seatPriceUsd: 20,
      totalSeats: 3,
      totalCurrentUsage: 12,
      totalUsageLimit: 90,
      warningThresholdPercent: 80,
      minimumUsageLimit: 90,
      averageUsagePerMember: 6,
      billingPeriodStart: new Date('2026-04-01T00:00:00.000Z'),
      billingPeriodEnd: new Date('2026-05-01T00:00:00.000Z'),
      members: [
        {
          userId: 'user-1',
          userName: 'User One',
          userEmail: 'user@example.com',
          currentUsage: 12,
          usageLimit: 45,
          percentUsed: 26.67,
          isOverLimit: false,
          role: 'admin',
          joinedAt: new Date('2026-04-01T00:00:00.000Z'),
          lastActive: new Date('2026-04-10T00:00:00.000Z'),
        },
      ],
    })

    const payload = await billing('organization')
    expect(payload.context).toBe('organization')
    expect(payload.userRole).toBe('admin')
    expect(payload.data).toMatchObject({ billingInterval: 'year', cancelAtPeriodEnd: false })
    expect(payload.data.organizationId).toBe('org-1')
    expect(payload.data.subscriptionTier.ownerType).toBe('organization')
    expect(payload.data.subscriptionTier.status).toBe('archived')
    expect(payload.data.subscriptionTier.hasStripeMonthlyPriceId).toBe(true)
    expect(payload.data.minimumUsageLimit).toBe(90)
    expect(payload.data.members[0].joinedAt).toBe('2026-04-01T00:00:00.000Z')
    expect(payload.data.members).toHaveLength(1)
    expect(payload.data.totalSeats).toBe(3)
  })

  it('returns organization billing with billing disabled reflected in the payload', async () => {
    mockGetSession.mockResolvedValue(activeTeamSession)
    query.mockResolvedValue({ rows: [['admin']] })
    mockGetBillingGateState.mockResolvedValueOnce({
      billingEnabled: false,
      stripeConfigured: false,
    })
    mockGetOrganizationBillingData.mockResolvedValue({
      organizationId: 'org-1',
      organizationName: 'Acme',
      subscriptionTier: null,
      subscriptionStatus: null,
      seatPriceUsd: null,
      totalSeats: 0,
      totalCurrentUsage: 0,
      totalUsageLimit: Number.MAX_SAFE_INTEGER,
      warningThresholdPercent: 80,
      minimumUsageLimit: 0,
      averageUsagePerMember: 0,
      billingPeriodStart: null,
      billingPeriodEnd: null,
      members: [],
    })

    const payload = await billing('organization')
    expect(payload.billingEnabled).toBe(false)
    expect(payload.data.organizationId).toBe('org-1')
    expect(payload.data.subscriptionTier).toBeNull()
  })

  it('returns 500 when personal billing summary resolution fails', async () => {
    mockGetSession.mockResolvedValue(activeTeamSession)
    mockGetSimplifiedBillingSummary.mockRejectedValue(new Error('billing invariant failure'))

    const payload = await billing('user', 500)
    expect(payload.error).toBe('Internal server error')
  })
})
