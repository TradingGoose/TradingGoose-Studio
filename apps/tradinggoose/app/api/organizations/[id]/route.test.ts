/**
 * @vitest-environment node
 */
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('Organization profile and DELETE routes', () => {
  const mockGetBillingGateState = vi.fn()
  const selectResults: any[][] = []
  const deleteMock = vi.fn()
  const updateProfile = vi.fn()
  const selectMock = vi.fn(() => ({
    from: vi.fn(() => ({
      where: vi.fn(() => ({
        limit: vi.fn(() => selectResults.shift() ?? []),
      })),
    })),
  }))
  const mockAssertOrganizationCanBeDeleted = vi.fn()
  const tx = { select: selectMock, delete: deleteMock }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    selectResults.length = 0

    vi.doMock('@tradinggoose/db', () => ({
      db: {
        select: selectMock,
        delete: deleteMock,
      },
      member: {
        id: 'member.id',
        userId: 'member.userId',
        organizationId: 'member.organizationId',
        role: 'member.role',
      },
      organization: {
        id: 'organization.id',
        name: 'organization.name',
        slug: 'organization.slug',
        logo: 'organization.logo',
        createdAt: 'organization.createdAt',
        updatedAt: 'organization.updatedAt',
      },
    }))

    vi.doMock('@/lib/auth', () => ({
      auth: { api: { updateOrganization: updateProfile } },
      getSession: vi.fn().mockResolvedValue({
        user: {
          id: 'user-1',
          email: 'admin@example.com',
          name: 'Admin',
        },
      }),
    }))

    vi.doMock('@/lib/organization/admission', () => ({
      withOrganizationAdmission: async (target: unknown, write: (store: typeof tx) => unknown) => {
        expect(target).toEqual({ organizationId: 'org-1' })
        return write(tx)
      },
    }))

    vi.doMock('@/lib/billing/settings', () => ({
      getBillingGateState: mockGetBillingGateState,
    }))

    vi.doMock('@/lib/billing/validation/seat-management', () => ({
      getOrganizationSeatAnalytics: vi.fn(),
      getOrganizationSeatInfo: vi.fn(),
      updateOrganizationSeats: vi.fn(),
    }))

    vi.doMock('@/lib/logs/console/logger', () => ({
      createLogger: vi.fn(() => ({
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
      })),
    }))

    vi.doMock('@/lib/workspaces/billing-owner', () => ({
      assertOrganizationCanBeDeleted: mockAssertOrganizationCanBeDeleted,
    }))

    mockGetBillingGateState.mockResolvedValue({
      billingEnabled: true,
      stripeConfigured: true,
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it.each(['owner', 'admin'])(
    'A10 %s updates the explicit team through native profile sync without changing its slug',
    async (role) => {
      selectResults.push([{ role }])
      updateProfile.mockResolvedValueOnce({
        id: 'org-B',
        name: 'New name',
        logo: '/team.png',
        slug: 'unchanged-slug',
      })
      const { PUT } = await import('./route')
      const response = await PUT(
        new NextRequest('http://localhost/api/organizations/org-B', {
          method: 'PUT',
          body: JSON.stringify({ name: ' New name ', logo: '/team.png' }),
        }),
        { params: Promise.resolve({ id: 'org-B' }) }
      )
      expect(response.status).toBe(200)
      expect(updateProfile).toHaveBeenCalledExactlyOnceWith({
        headers: expect.any(Headers),
        body: { organizationId: 'org-B', data: { name: 'New name', logo: '/team.png' } },
      })
      expect((await response.json()).data.slug).toBe('unchanged-slug')
    }
  )

  it.each(['absent', 'member'])(
    'A10 rejects team profile edits without current owner/admin membership: %j',
    async (role) => {
      selectResults.push(role === 'absent' ? [] : [{ role }])
      const { PUT } = await import('./route')
      expect(
        (
          await PUT(
            new NextRequest('http://localhost/api/organizations/org-B', {
              method: 'PUT',
              body: JSON.stringify({ name: 'New name' }),
            }),
            { params: Promise.resolve({ id: 'org-B' }) }
          )
        ).status
      ).toBe(403)
      expect(updateProfile).not.toHaveBeenCalled()
    }
  )

  it('S4 trims the explicit slug once before native profile update', async () => {
    selectResults.push([{ role: 'admin' }])
    updateProfile.mockResolvedValueOnce({ id: 'org-B', name: 'New name', slug: 'chosen_team-2' })
    const { PUT } = await import('./route')
    const response = await PUT(
      new NextRequest('http://localhost/api/organizations/org-B', {
        method: 'PUT',
        body: JSON.stringify({ name: ' New name ', slug: ' chosen_team-2 ' }),
      }),
      { params: Promise.resolve({ id: 'org-B' }) }
    )
    expect(response.status).toBe(200)
    expect(updateProfile).toHaveBeenCalledExactlyOnceWith({
      headers: expect.any(Headers),
      body: { organizationId: 'org-B', data: { name: 'New name', slug: 'chosen_team-2' } },
    })
    expect(selectMock).toHaveBeenCalledOnce()
  })

  it.each(['', 'UPPER', 'invalid slug'])(
    'S1 rejects invalid profile slug %j before native update',
    async (slug) => {
      selectResults.push([{ role: 'owner' }])
      const { PUT } = await import('./route')
      const response = await PUT(
        new NextRequest('http://localhost/api/organizations/org-B', {
          method: 'PUT',
          body: JSON.stringify({ slug }),
        }),
        { params: Promise.resolve({ id: 'org-B' }) }
      )
      expect(response.status).toBe(400)
      expect(updateProfile).not.toHaveBeenCalled()
    }
  )

  it('blocks deleting an organization while workspaces are still billed to it', async () => {
    mockAssertOrganizationCanBeDeleted.mockRejectedValue(
      new Error('Cannot delete an organization while workspaces are billed to it')
    )
    selectResults.push([{ id: 'member-1', role: 'owner' }])

    const { DELETE } = await import('./route')
    const response = await DELETE(
      new NextRequest('http://localhost/api/organizations/org-1', {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ id: 'org-1' }) }
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Cannot delete an organization while workspaces are billed to it',
    })
    expect(deleteMock).not.toHaveBeenCalled()
    expect(mockAssertOrganizationCanBeDeleted).toHaveBeenCalledWith('org-1', tx)
  })

  it('blocks deleting an organization while it still has a billing subscription', async () => {
    mockAssertOrganizationCanBeDeleted.mockRejectedValue(
      new Error('Cannot delete an organization while it still has a billing subscription')
    )
    selectResults.push([{ id: 'member-1', role: 'owner' }])

    const { DELETE } = await import('./route')
    const response = await DELETE(
      new NextRequest('http://localhost/api/organizations/org-1', {
        method: 'DELETE',
      }),
      { params: Promise.resolve({ id: 'org-1' }) }
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: 'Cannot delete an organization while it still has a billing subscription',
    })
    expect(deleteMock).not.toHaveBeenCalled()
    expect(mockAssertOrganizationCanBeDeleted).toHaveBeenCalledWith('org-1', tx)
  })
})
