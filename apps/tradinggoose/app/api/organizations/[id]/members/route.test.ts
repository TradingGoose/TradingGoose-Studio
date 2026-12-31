/** @vitest-environment node */
import type { RemoteCallback } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET } from './route'

const f = vi.hoisted(() => ({
  session: vi.fn(),
  query: vi.fn<RemoteCallback>(),
  billing: vi.fn(),
  personal: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => ({
  db: (await import('drizzle-orm/pg-proxy')).drizzle(f.query),
}))
vi.mock('@/lib/auth', () => ({ getSession: f.session }))
vi.mock('@/lib/billing/core/organization', () => ({ getOrganizationBillingData: f.billing }))
vi.mock('@/lib/billing/core/usage', () => ({ getUserUsageData: f.personal }))
vi.mock('@/lib/billing/validation/seat-management', () => ({
  reserveOrganizationInvitations: vi.fn(),
}))
vi.mock('@/components/emails/render-email', () => ({}))
vi.mock('@/lib/email/mailer', () => ({}))

const joined = '2026-01-01T00:00:00.000Z'
const personal = {
  currentPeriodCost: '91.25',
  customUsageLimit: '92',
  customUsageLimitUpdatedAt: new Date('2024-01-01'),
  billingPeriodStart: new Date('2024-02-01'),
  billingPeriodEnd: new Date('2024-03-01'),
}
const teams = {
  A: {
    cost: '12.25',
    totalCurrentUsage: 42.5,
    totalUsageLimit: 60,
    billingPeriodStart: new Date('2026-04-01'),
    billingPeriodEnd: new Date('2026-05-01'),
  },
  B: {
    cost: '23.75',
    totalCurrentUsage: 70,
    totalUsageLimit: 80,
    billingPeriodStart: null,
    billingPeriodEnd: new Date('2026-12-01'),
  },
  undated: {
    cost: '6',
    totalCurrentUsage: 6,
    totalUsageLimit: 10,
    billingPeriodStart: null,
    billingPeriodEnd: null,
  },
}
function roster(organizationId: string) {
  return ['actor', 'zero', 'missing'].map((userId) => ({
    id: `membership-${userId}`,
    userId,
    organizationId,
    role: 'member',
    createdAt: joined,
    userName: userId,
    userEmail: `${userId}@example.com`,
  }))
}

beforeEach(() => {
  vi.resetAllMocks()
  f.session.mockReturnValue({ user: { id: 'viewer' } })
  f.personal.mockReturnValue(personal)
})
afterEach(() => {
  expect(f.personal).not.toHaveBeenCalled()
  expect(f.query.mock.calls.map(([sql]) => sql).join(' ')).not.toContain('user_stats')
})

async function get(
  role: string | null,
  scope?: 'individual' | 'pooled' | 'inactive' | 'disabled',
  id: keyof typeof teams = 'A'
) {
  const { cost, ...team } = teams[id]
  const individual = scope === 'individual'
  const active = individual || scope === 'pooled'
  f.billing.mockReturnValue({
    ...team,
    subscriptionTier: active ? { usageScope: scope } : null,
    subscriptionStatus: active ? 'past_due' : null,
    ...(!active && { billingPeriodStart: null, billingPeriodEnd: null }),
    ...(scope === 'disabled' && { totalUsageLimit: Number.MAX_SAFE_INTEGER }),
    members: roster(id).map((row) => ({
      ...row,
      currentUsage: 0,
      lastActive: new Date('2025-03-01'),
    })),
  })
  f.query.mockImplementation(async (sql, params) => {
    if (!sql.includes('join "user"')) {
      expect(sql).toContain('where ("member"."organization_id" = $1 and "member"."user_id" = $2)')
      expect(params).toEqual([id, 'viewer', 1])
      return { rows: role ? [[role]] : [] }
    }
    expect(params).toEqual([id])
    expect(sql).toContain('where "member"."organization_id" = $1')
    if (individual && role !== 'member') {
      expect(sql).toContain(
        'left join "organization_member_billing_ledger" on ("organization_member_billing_ledger"."organization_id" = "member"."organization_id" and "organization_member_billing_ledger"."user_id" = "member"."user_id")'
      )
    } else expect(sql).not.toContain('organization_member_billing_ledger')
    const columns = sql.slice(7, sql.indexOf(' from ')).replaceAll('"', '').split(', ')
    const costs: Record<string, string> = { actor: cost, zero: '0' }
    return {
      rows: roster(id).map((row) => {
        const values: Record<string, unknown> = {
          'member.id': row.id,
          'member.user_id': row.userId,
          'member.organization_id': id,
          'member.role': row.role,
          'member.created_at': new Date(row.createdAt),
          'user.display_name': row.userName,
          'user.email': row.userEmail,
          'organization_member_billing_ledger.current_period_cost': costs[row.userId] ?? null,
          'user_stats.current_period_cost': personal.currentPeriodCost,
          'user_stats.custom_usage_limit': personal.customUsageLimit,
          'user_stats.custom_usage_limit_updated_at': personal.customUsageLimitUpdatedAt,
        }
        return columns.map((column) => values[column])
      }),
    }
  })
  const url = `http://localhost/api/organizations/${id}/members${scope ? '?include=usage' : ''}`
  return GET(new NextRequest(url), { params: Promise.resolve({ id }) })
}

describe.each(['owner', 'admin'])('%s selected team usage', (userRole) => {
  it.each([
    ['A', 'individual'],
    ['B', 'individual'],
    ['undated', 'individual'],
    ['A', 'pooled'],
    ['B', 'pooled'],
  ] as const)('shows only team %s %s charges and available dates', async (id, usageScope) => {
    const { cost, totalCurrentUsage, billingPeriodStart, billingPeriodEnd } = teams[id]
    const response = await get(userRole, usageScope, id)
    expect(response.status).toBe(200)
    expect(f.billing).toHaveBeenCalledExactlyOnceWith(id)
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(await response.json()).toEqual({
      success: true,
      total: 3,
      userRole,
      hasAdminAccess: true,
      usageScope,
      ...(usageScope === 'pooled' && { sharedCurrentPeriodCost: totalCurrentUsage }),
      data: roster(id).map((row) => ({
        ...row,
        ...(billingPeriodStart && { billingPeriodStart: billingPeriodStart.toISOString() }),
        ...(billingPeriodEnd && { billingPeriodEnd: billingPeriodEnd.toISOString() }),
        ...(usageScope === 'individual' &&
          row.userId !== 'missing' && {
            currentPeriodCost: row.userId === 'zero' ? 0 : Number(cost),
          }),
      })),
    })
  })
})

it.each([
  ['owner', undefined],
  ['admin', undefined],
  ['member', undefined],
  ['member', 'individual'],
  ['owner', 'inactive'],
  ['admin', 'inactive'],
  ['owner', 'disabled'],
  ['admin', 'disabled'],
] as const)('keeps the %s roster private for %s requests', async (userRole, scope) => {
  const response = await get(userRole, scope)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    success: true,
    data: roster('A'),
    total: 3,
    userRole,
    hasAdminAccess: userRole !== 'member',
  })
  expect(f.billing).toHaveBeenCalledTimes(scope && userRole !== 'member' ? 1 : 0)
})

it('rejects anonymous and nonmember usage requests before reading the roster or billing', async () => {
  f.session.mockReturnValueOnce(null)
  expect((await get(null, 'individual')).status).toBe(401)
  expect(f.query).not.toHaveBeenCalled()
  expect((await get(null, 'individual')).status).toBe(403)
  expect(f.query).toHaveBeenCalledOnce()
  expect(f.billing).not.toHaveBeenCalled()
})
