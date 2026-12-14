import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { DELETE, PUT } from './route'

const { db, tx, updateProfile, canDelete } = vi.hoisted(() => {
  const reader = () => {
    const limit = vi.fn().mockResolvedValue([])
    return { limit, select: vi.fn(() => ({ from: () => ({ where: () => ({ limit }) }) })) }
  }
  return {
    db: reader(),
    tx: { ...reader(), delete: vi.fn() },
    updateProfile: vi.fn(),
    canDelete: vi.fn(),
  }
})
vi.mock('@tradinggoose/db', async () => ({ ...(await import('@tradinggoose/db/schema')), db }))
vi.mock('@/lib/auth', () => ({
  createProfileAuth: () => ({ api: { updateOrganization: updateProfile } }),
  getSession: async () => ({ user: { id: 'user-1' } }),
}))
vi.mock('@/lib/organization/admission', () => ({
  withOrganizationAdmission: (target: unknown, write: (store: typeof tx) => unknown) => {
    expect(target).toEqual({ organizationId: 'org-B' })
    return write(tx)
  },
}))
vi.mock('@/lib/billing/validation/seat-management', () => ({}))
vi.mock('@/lib/workspaces/billing-owner', () => ({ assertOrganizationCanBeDeleted: canDelete }))

describe('Organization profile and DELETE routes', () => {
  const request = jsonRoute({ PUT, DELETE }, { id: 'org-B' })
  beforeEach(() => {
    vi.clearAllMocks()
  })
  it.each(['owner', 'admin'])(
    'A10 %s updates the explicit team through native profile sync without changing its slug',
    async (role) => {
      db.limit.mockResolvedValueOnce([{ role }])
      updateProfile.mockResolvedValueOnce({
        id: 'org-B',
        name: 'New name',
        logo: '/team.png',
        slug: 'unchanged-slug',
      })
      const data = await request('PUT', 200, { name: ' New name ', logo: '/team.png' })
      expect(updateProfile).toHaveBeenCalledExactlyOnceWith({
        headers: expect.any(Headers),
        body: { organizationId: 'org-B', data: { name: 'New name', logo: '/team.png' } },
      })
      expect(data.data.slug).toBe('unchanged-slug')
    }
  )

  it.each(['absent', 'member'])(
    'A10 rejects team profile edits without current owner/admin membership: %j',
    async (role) => {
      db.limit.mockResolvedValueOnce(role === 'absent' ? [] : [{ role }])
      await request('PUT', 403, { name: 'New name' })
      expect(updateProfile).not.toHaveBeenCalled()
    }
  )

  it('S4 trims the explicit slug once before native profile update', async () => {
    db.limit.mockResolvedValueOnce([{ role: 'admin' }])
    updateProfile.mockResolvedValueOnce({ id: 'org-B', name: 'New name', slug: 'chosen_team-2' })
    await request('PUT', 200, { name: ' New name ', slug: ' chosen_team-2 ' })
    expect(updateProfile).toHaveBeenCalledExactlyOnceWith({
      headers: expect.any(Headers),
      body: { organizationId: 'org-B', data: { name: 'New name', slug: 'chosen_team-2' } },
    })
    expect(db.select).toHaveBeenCalledOnce()
  })

  it.each(['', 'UPPER', 'invalid slug'])(
    'S1 rejects invalid profile slug %j before native update',
    async (slug) => {
      db.limit.mockResolvedValueOnce([{ role: 'owner' }])
      await request('PUT', 400, { slug })
      expect(updateProfile).not.toHaveBeenCalled()
    }
  )

  it.each([
    [
      'workspaces are still billed to it',
      'Cannot delete an organization while workspaces are billed to it',
    ],
    [
      'it still has a billing subscription',
      'Cannot delete an organization while it still has a billing subscription',
    ],
  ])('blocks deleting an organization while %s', async (_, error) => {
    canDelete.mockRejectedValueOnce(new Error(error))
    tx.limit.mockResolvedValueOnce([{ id: 'member-1', role: 'owner' }])
    expect(await request('DELETE', 409)).toEqual({ error })
    expect(tx.select).toHaveBeenCalledOnce()
    expect(db.select).not.toHaveBeenCalled()
    expect(tx.delete).not.toHaveBeenCalled()
    expect(canDelete).toHaveBeenCalledExactlyOnceWith('org-B', tx)
  })
})
