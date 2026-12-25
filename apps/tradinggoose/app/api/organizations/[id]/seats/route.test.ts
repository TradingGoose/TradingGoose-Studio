import { NextRequest } from 'next/server'
import { expect, it, vi } from 'vitest'
import { GET } from './route'

const members = vi.hoisted(() => vi.fn())
vi.mock('@tradinggoose/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: members }) }) }) },
}))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'viewer' } }) }))
vi.mock('@/lib/billing/settings', () => ({ getBillingGateState: () => ({ billingEnabled: true }) }))
vi.mock('@/lib/billing/validation/seat-management', () => ({
  getOrganizationSeatInfo: () => ({ memberSeats: 2, pendingInvitations: 2 }),
}))

it.each(['owner', 'admin', 'member', null])(
  'reports member seats and pending invitations separately to members only (%s)',
  async (role) => {
    members.mockResolvedValueOnce(role ? [{ role }] : [])
    const response = await GET(new NextRequest('http://localhost/seats'), {
      params: Promise.resolve({ id: 'team' }),
    })
    expect(response.status).toBe(role ? 200 : 403)
    if (role)
      expect((await response.json()).data).toMatchObject({
        memberSeats: 2,
        pendingInvitations: 2,
      })
  }
)
