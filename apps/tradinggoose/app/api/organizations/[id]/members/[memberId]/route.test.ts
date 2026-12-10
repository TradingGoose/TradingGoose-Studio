/** @vitest-environment node */
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'

const f = vi.hoisted(() => ({ change: vi.fn() }))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'owner' } }) }))
vi.mock('@/lib/organization/membership', () => ({
  changeOrganizationMember: f.change,
  MembershipError: class extends Error {
    constructor(
      message: string,
      public status: number
    ) {
      super(message)
    }
  },
}))

import { DELETE, PUT } from './route'

beforeEach(() => {
  f.change.mockReset().mockResolvedValue({ userId: 'retained-owner', role: null })
})
const params = { params: Promise.resolve({ id: 'team', memberId: 'retained-owner' }) }
it('A6 forwards retained owner removal using the custom user ID contract', async () => {
  const response = await DELETE(
    new NextRequest('http://localhost/api/member', { method: 'DELETE' }),
    params
  )
  expect(response.status).toBe(200)
  expect(f.change).toHaveBeenCalledExactlyOnceWith({
    organizationId: 'team',
    actorUserId: 'owner',
    userId: 'retained-owner',
    role: null,
  })
})
it('A12 allows the owner role at the boundary and rejects unknown roles', async () => {
  const put = (role: string) =>
    PUT(
      new NextRequest('http://localhost/api/member', {
        method: 'PUT',
        body: JSON.stringify({ role }),
      }),
      params
    )
  expect((await put('owner')).status).toBe(200)
  expect((await put('super-admin')).status).toBe(400)
  expect(f.change).toHaveBeenCalledOnce()
})
it('preserves lifecycle authorization status from the shared transaction', async () => {
  const { MembershipError } = await import('@/lib/organization/membership')
  f.change.mockRejectedValue(new MembershipError('Team must retain an owner', 409))
  expect((await DELETE(new NextRequest('http://localhost/api/member'), params)).status).toBe(409)
})
