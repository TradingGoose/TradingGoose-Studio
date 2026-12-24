import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { DELETE, GET, PUT } from './route'

const { db, tx, admit, updateProfile, seats, analytics } = vi.hoisted(() => {
  const reader = () => {
    const lock = vi.fn().mockResolvedValue([])
    const limit = vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), { for: lock }))
    const where = vi.fn((_condition: SQL) => ({ limit, for: lock }))
    return { where, limit, lock, select: vi.fn(() => ({ from: () => ({ where }) })) }
  }
  return {
    db: reader(),
    tx: {
      ...reader(),
      deleteOrganization: vi.fn(),
    },
    admit: vi.fn(),
    updateProfile: vi.fn(),
    seats: vi.fn(() => ({ memberSeats: 2 })),
    analytics: vi.fn(() => ({ activeMembers: 1 })),
  }
})
vi.mock('@tradinggoose/db', async () => ({ ...(await import('@tradinggoose/db/schema')), db }))
vi.mock('@/lib/auth', () => ({
  createProfileAuth: () => ({
    api: { updateOrganization: updateProfile, deleteOrganization: tx.deleteOrganization },
  }),
  getSession: async () => ({ user: { id: 'user-1' } }),
}))
vi.mock('@/lib/organization/admission', () => ({
  withOrganizationAdmission: (target: unknown, write: (store: typeof tx) => unknown) => {
    expect(target).toMatchObject({ organizationId: 'org-B' })
    admit(target)
    return write(tx)
  },
}))
vi.mock('@/lib/billing/validation/seat-management', () => ({
  getOrganizationSeatInfo: seats,
  getOrganizationSeatAnalytics: analytics,
}))
vi.mock('@/lib/billing/core/billing', () => ({}))

describe('Organization routes', () => {
  const request = jsonRoute({ PUT, DELETE }, { id: 'org-B' })
  beforeEach(() => {
    vi.clearAllMocks()
  })
  it.each(['owner', 'admin', 'member', 'absent'])(
    'scopes GET seat analytics for %s',
    async (role) => {
      const req = new NextRequest('http://localhost/api/organizations/org-B?include=seats')
      db.limit.mockResolvedValueOnce(role === 'absent' ? [] : [{ role }])
      if (role !== 'absent') db.limit.mockResolvedValueOnce([{ id: 'org-B' }])
      const result = await GET(req, { params: Promise.resolve({ id: 'org-B' }) })
      expect(new PgDialect().sqlToQuery(db.where.mock.calls[0][0]).params).toEqual([
        'org-B',
        'user-1',
      ])
      if (role === 'absent') {
        expect(result.status).toBe(403)
        expect(seats).not.toHaveBeenCalled()
        expect(analytics).not.toHaveBeenCalled()
        return
      }
      expect(result.status).toBe(200)
      const { data } = await result.json()
      expect(seats).toHaveBeenCalledExactlyOnceWith('org-B')
      expect(data.seats).toEqual({ memberSeats: 2 })
      if (role === 'member') {
        expect(analytics).not.toHaveBeenCalled()
        expect(data).not.toHaveProperty('seatAnalytics')
      } else {
        expect(analytics).toHaveBeenCalledExactlyOnceWith('org-B')
        expect(data.seatAnalytics).toEqual({ activeMembers: 1 })
      }
    }
  )

  it.each([
    { role: 'owner', fields: { name: 'New name' } },
    { role: 'admin', fields: { logo: '/team.png' } },
    { role: 'owner', fields: { name: 'New name', logo: '/team.png' } },
    { role: 'admin', fields: { name: 'New name', logo: '/team.png' } },
  ])('A10 $role updates $fields without claiming a slug', async ({ role, fields }) => {
    db.limit.mockResolvedValueOnce([{ role }])
    updateProfile.mockResolvedValueOnce({ id: 'org-B', ...fields, slug: 'unchanged-slug' })
    const body = 'name' in fields ? { ...fields, name: ' New name ' } : fields
    const data = await request('PUT', 200, body)
    expect(admit.mock.calls).toStrictEqual([[{ organizationId: 'org-B' }]])
    expect(tx.select).toHaveBeenCalledTimes('logo' in fields ? 1 : 0)
    expect(updateProfile).toHaveBeenCalledExactlyOnceWith({
      headers: expect.any(Headers),
      body: { organizationId: 'org-B', data: fields },
    })
    expect(data.data.slug).toBe('unchanged-slug')
  })

  it.each(['absent', 'member'])(
    'A10 rejects team profile edits without current owner/admin membership: %j',
    async (role) => {
      db.limit.mockResolvedValueOnce(role === 'absent' ? [] : [{ role }])
      await request('PUT', 403, { name: 'New name', slug: 'chosen' })
      expect(admit).not.toHaveBeenCalled()
      expect(updateProfile).not.toHaveBeenCalled()
    }
  )

  it('S4 trims the explicit slug once before native profile update', async () => {
    db.limit.mockResolvedValueOnce([{ role: 'admin' }])
    updateProfile.mockResolvedValueOnce({ id: 'org-B', name: 'New name', slug: 'chosen_team-2' })
    await request('PUT', 200, { name: ' New name ', slug: ' chosen_team-2 ' })
    expect(admit.mock.calls).toStrictEqual([[{ organizationId: 'org-B', slug: 'chosen_team-2' }]])
    expect(updateProfile).toHaveBeenCalledExactlyOnceWith({
      headers: expect.any(Headers),
      body: { organizationId: 'org-B', data: { name: 'New name', slug: 'chosen_team-2' } },
    })
    expect(db.select).toHaveBeenCalledOnce()
  })

  it.each(['', '   ', 'UPPER', 'invalid slug', null, 123])(
    'S1 rejects invalid profile slug %j before native update',
    async (slug) => {
      db.limit.mockResolvedValueOnce([{ role: 'owner' }])
      await request('PUT', 400, { slug })
      expect(admit).not.toHaveBeenCalled()
      expect(updateProfile).not.toHaveBeenCalled()
    }
  )

  it.each(['absent', 'member'])('denies deletion before billing checks for %s', async (role) => {
    tx.limit.mockResolvedValueOnce(role === 'absent' ? [] : [{ role }])
    await request('DELETE', 403)
    expect(tx.select).toHaveBeenCalledOnce()
    expect(tx.lock).not.toHaveBeenCalled()
    expect(tx.deleteOrganization).not.toHaveBeenCalled()
  })

  it.each([
    ['workspaces are billed to it', [[{ id: 'workspace' }]]],
    ['it still has a billing subscription', [[], [{ id: 'subscription' }]]],
  ] as const)('blocks deleting an organization while %s', async (reason, results) => {
    tx.limit.mockResolvedValueOnce([{ role: 'owner' }])
    for (const rows of results) tx.limit.mockResolvedValueOnce(rows)
    expect(await request('DELETE', 409)).toEqual({
      error: `Cannot delete an organization while ${reason}`,
    })
    expect(tx.deleteOrganization).not.toHaveBeenCalled()
  })

  it('deletes without a Customer or usage owner after the local checks clear', async () => {
    tx.limit.mockResolvedValueOnce([{ role: 'admin' }])
    tx.lock.mockResolvedValueOnce([{ id: 'org-B' }])
    expect(await request('DELETE', 200)).toEqual({ success: true })
    expect(admit.mock.calls).toStrictEqual([[{ organizationId: 'org-B' }]])
    const dialect = new PgDialect()
    const [, ...checks] = tx.where.mock.calls.map(([condition]) => dialect.sqlToQuery(condition))
    expect(checks.map(({ params }) => params)).toEqual([
      ['org-B'],
      ['organization', 'org-B'],
      ['organization', 'org-B', 'active', 'trialing', true, 'canceled', 'incomplete_expired'],
      ['organization', 'org-B'],
    ])
    expect(checks[0].sql).toBe('"organization"."id" = $1')
    expect(checks[2].sql).toContain(
      'or ("subscription"."cancel_at_period_end" = $5 and "subscription"."status" <> $6 and "subscription"."status" <> $7)'
    )
    expect(checks[3].sql).toContain("->>'usageSubscription' is not null")
    expect(tx.lock.mock.calls).toEqual([['no key update', undefined], ['update']])
    expect(db.select).not.toHaveBeenCalled()
    expect(tx.deleteOrganization).toHaveBeenCalledExactlyOnceWith({
      headers: expect.any(Headers),
      body: { organizationId: 'org-B' },
    })
  })
})
