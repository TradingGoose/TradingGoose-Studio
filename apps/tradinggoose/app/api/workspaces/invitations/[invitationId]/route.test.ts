import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockAuth, mockConsoleLogger } from '@/app/api/__test-utils__/utils'

/**
 * Tests for workspace invitation by ID API route
 * Tests GET (details + token acceptance), DELETE (cancellation)
 *
 * @vitest-environment node
 */

describe('Workspace Invitation [invitationId] API Route', () => {
  const mockUser = {
    id: 'user-123',
    email: 'test@example.com',
    name: 'Test User',
  }

  const mockWorkspace = {
    id: 'workspace-456',
    name: 'Test Workspace',
  }

  const mockInvitation = {
    id: 'invitation-789',
    workspaceId: 'workspace-456',
    email: 'invited@example.com',
    inviterId: 'inviter-321',
    status: 'pending',
    token: 'token-abc123',
    permissions: 'read',
    expiresAt: new Date(Date.now() + 86400000), // 1 day from now
    createdAt: new Date(),
    updatedAt: new Date(),
  }

  let mockDbResults: any[] = []
  let mockGetSession: any
  let mockHasWorkspaceAdminAccess: any
  let mockGrantWorkspaceAccessInTx: any
  let mockTransaction: any

  beforeEach(async () => {
    vi.resetModules()
    vi.resetAllMocks()

    mockDbResults = []
    vi.doMock('@/lib/organization/invitations', () => ({
      manageOrganizationInvitation: vi.fn().mockResolvedValue({}),
      OrganizationInvitationError: class extends Error {},
    }))
    mockConsoleLogger()
    mockAuth(mockUser)

    vi.doMock('crypto', () => ({
      randomUUID: vi.fn().mockReturnValue('mock-uuid-1234'),
    }))

    mockGetSession = vi.fn()
    vi.doMock('@/lib/auth', () => ({
      getSession: mockGetSession,
    }))

    mockHasWorkspaceAdminAccess = vi.fn()
    mockGrantWorkspaceAccessInTx = vi.fn()
    vi.doMock('@/lib/permissions/utils', () => ({
      hasWorkspaceAdminAccess: mockHasWorkspaceAdminAccess,
    }))
    vi.doMock('@/lib/workspaces/service', () => ({
      grantWorkspaceAccessInTx: mockGrantWorkspaceAccessInTx,
    }))

    vi.doMock('@/lib/env', () => {
      const mockEnv = {
        NEXT_PUBLIC_APP_URL: 'https://test.tradinggoose.ai',
        BILLING_ENABLED: false,
      }
      return {
        env: mockEnv,
        isTruthy: (value: string | boolean | number | undefined) =>
          typeof value === 'string'
            ? value.toLowerCase() === 'true' || value === '1'
            : Boolean(value),
        getEnv: (variable: string) =>
          mockEnv[variable as keyof typeof mockEnv] ?? process.env[variable],
      }
    })

    mockTransaction = vi.fn()
    const mockDbChain = {
      select: vi.fn().mockReturnThis(),
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      then: vi.fn().mockImplementation((callback: any) => {
        const result = mockDbResults.shift() || []
        return callback ? callback(result) : Promise.resolve(result)
      }),
      insert: vi.fn().mockReturnThis(),
      values: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      delete: vi.fn().mockReturnThis(),
      transaction: mockTransaction,
    }

    vi.doMock('@tradinggoose/db', () => ({
      db: mockDbChain,
    }))

    vi.doMock('@tradinggoose/db/schema', () => ({
      workspaceInvitation: {
        id: 'id',
        workspaceId: 'workspaceId',
        email: 'email',
        inviterId: 'inviterId',
        status: 'status',
        token: 'token',
        permissions: 'permissions',
        expiresAt: 'expiresAt',
      },
      workspace: {
        id: 'id',
        name: 'name',
      },
      user: {
        id: 'id',
        email: 'email',
      },
      permissions: {
        id: 'id',
        entityType: 'entityType',
        entityId: 'entityId',
        userId: 'userId',
        permissionType: 'permissionType',
      },
    }))

    vi.doMock('drizzle-orm', () => ({
      eq: vi.fn((a, b) => ({ type: 'eq', a, b })),
      and: vi.fn((...args) => ({ type: 'and', args })),
    }))
  })

  it.each([null, 'org-invite'])(
    'L5 standalone acceptance cannot bypass team membership (linked: %s)',
    async (orgInvitationId) => {
      mockGetSession.mockResolvedValue({ user: { ...mockUser, email: mockInvitation.email } })
      mockDbResults = [
        [{ ...mockInvitation, orgInvitationId }],
        [
          {
            ...mockWorkspace,
            billingOwnerType: 'organization',
            billingOwnerOrganizationId: 'team',
          },
        ],
      ]
      const { GET } = await import('./route')
      const response = await GET(
        new NextRequest(
          'https://test.tradinggoose.ai/api/workspaces/invitations/invitation-789?token=token-abc123'
        ),
        { params: Promise.resolve({ invitationId: mockInvitation.id }) }
      )
      expect(response.status).toBe(orgInvitationId ? 307 : 409)
      if (orgInvitationId)
        expect(response.headers.get('location')).toBe(
          'https://test.tradinggoose.ai/en/invite/org-invite'
        )
      expect(mockTransaction).not.toHaveBeenCalled()
      expect(mockGrantWorkspaceAccessInTx).not.toHaveBeenCalled()
    }
  )

  it('L5 rechecks a personal invitation after concurrent team assignment before granting access', async () => {
    mockGetSession.mockResolvedValue({ user: { ...mockUser, email: mockInvitation.email } })
    mockDbResults = [[mockInvitation], [mockWorkspace], [mockUser]]
    mockTransaction.mockImplementation(async (write: any) =>
      write({
        select: () => ({
          from: () => ({
            where: () => ({
              for: async () => [{ ...mockWorkspace, billingOwnerType: 'organization' }],
            }),
          }),
        }),
      })
    )
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        'https://test.tradinggoose.ai/api/workspaces/invitations/invitation-789?token=token-abc123'
      ),
      { params: Promise.resolve({ invitationId: mockInvitation.id }) }
    )
    expect(response.status).toBe(409)
    expect(mockGrantWorkspaceAccessInTx).not.toHaveBeenCalled()
  })

  it.each([null, 'org-invite'])(
    'L5 resends the canonical acceptance link (linked: %s)',
    async (orgInvitationId) => {
      const renderEmail = vi.fn().mockResolvedValue('<html>invite</html>')
      vi.doMock('@/components/emails/render-email', () => ({
        renderWorkspaceInvitationEmail: renderEmail,
        getEmailSubject: () => 'Invitation',
      }))
      vi.doMock('@/lib/email/locale', () => ({ resolveEmailLocale: async () => 'en' }))
      vi.doMock('@/lib/email/mailer', () => ({ sendEmail: async () => ({ success: true }) }))
      mockGetSession.mockResolvedValue({ user: mockUser })
      mockHasWorkspaceAdminAccess.mockResolvedValue(true)
      mockDbResults = [[{ ...mockInvitation, orgInvitationId }], [mockWorkspace]]
      const { POST } = await import('./route')
      const response = await POST(
        new NextRequest('https://test.tradinggoose.ai/api/workspaces/invitations/invitation-789', {
          method: 'POST',
        }),
        { params: Promise.resolve({ invitationId: mockInvitation.id }) }
      )
      expect(response.status).toBe(200)
      const { manageOrganizationInvitation } = await import('@/lib/organization/invitations')
      if (orgInvitationId)
        expect(manageOrganizationInvitation).toHaveBeenCalledWith({
          invitationId: orgInvitationId,
          userId: mockUser.id,
          action: 'resend',
        })
      else expect(manageOrganizationInvitation).not.toHaveBeenCalled()
      expect(renderEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          invitationLink: orgInvitationId
            ? 'https://test.tradinggoose.ai/en/invite/org-invite'
            : 'https://test.tradinggoose.ai/en/invite/invitation-789?token=mock-uuid-1234',
        })
      )
    }
  )

  describe('GET /api/workspaces/invitations/[invitationId]', () => {
    it('should return invitation details when called without token', async () => {
      const { GET } = await import('./route')

      mockGetSession.mockResolvedValue({ user: mockUser })

      mockDbResults.push([mockInvitation])
      mockDbResults.push([mockWorkspace])

      const request = new NextRequest('http://localhost/api/workspaces/invitations/invitation-789')
      const params = Promise.resolve({ invitationId: 'invitation-789' })

      const response = await GET(request, { params })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data).toMatchObject({
        id: 'invitation-789',
        email: 'invited@example.com',
        status: 'pending',
        workspaceName: 'Test Workspace',
      })
    })

    it('should redirect to login when unauthenticated with token', async () => {
      const { GET } = await import('./route')

      mockGetSession.mockResolvedValue(null)

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/token-abc123?token=token-abc123',
        { headers: { referer: 'https://test.tradinggoose.ai/es/invite/token-abc123' } }
      )
      const params = Promise.resolve({ invitationId: 'token-abc123' })

      const response = await GET(request, { params })

      expect(response.status).toBe(307)
      expect(response.headers.get('location')).toBe(
        'https://test.tradinggoose.ai/es/invite/token-abc123?token=token-abc123'
      )
    })

    it('should accept invitation when called with valid token', async () => {
      const { GET } = await import('./route')

      mockGetSession.mockResolvedValue({
        user: { ...mockUser, email: 'invited@example.com' },
      })

      mockDbResults.push([mockInvitation])
      mockDbResults.push([mockWorkspace])
      mockDbResults.push([{ ...mockUser, email: 'invited@example.com' }])

      mockTransaction.mockImplementation(async (callback: any) => {
        await callback({
          select: () => ({ from: () => ({ where: () => ({ for: async () => [mockWorkspace] }) }) }),
          insert: vi.fn().mockReturnThis(),
          values: vi.fn().mockResolvedValue(undefined),
          update: vi.fn().mockReturnThis(),
          set: vi.fn().mockReturnThis(),
          where: vi.fn().mockResolvedValue(undefined),
        })
      })

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/token-abc123?token=token-abc123',
        { headers: { referer: 'https://test.tradinggoose.ai/es/invite/token-abc123' } }
      )
      const params = Promise.resolve({ invitationId: 'token-abc123' })

      const response = await GET(request, { params })

      expect(response.status).toBe(307)
      expect(response.headers.get('location')).toBe(
        'https://test.tradinggoose.ai/es/workspace/workspace-456/dashboard'
      )
      expect(mockGrantWorkspaceAccessInTx).toHaveBeenCalledWith(expect.any(Object), {
        workspaceId: 'workspace-456',
        userId: 'user-123',
        permissionType: 'read',
      })
    })

    it.each(['write', 'admin'] as const)(
      'merges an accepted %s invitation with existing workspace access',
      async (permissionType) => {
        const { GET } = await import('./route')
        mockGetSession.mockResolvedValue({
          user: { ...mockUser, email: 'invited@example.com' },
        })
        mockDbResults.push([{ ...mockInvitation, permissions: permissionType }])
        mockDbResults.push([mockWorkspace])
        mockDbResults.push([{ ...mockUser, email: 'invited@example.com' }])
        mockTransaction.mockImplementation(async (callback: any) => {
          await callback({
            select: () => ({
              from: () => ({ where: () => ({ for: async () => [mockWorkspace] }) }),
            }),
            update: vi.fn().mockReturnThis(),
            set: vi.fn().mockReturnThis(),
            where: vi.fn().mockResolvedValue(undefined),
          })
        })

        const request = new NextRequest(
          'http://localhost/api/workspaces/invitations/token-abc123?token=token-abc123',
          { headers: { referer: 'https://test.tradinggoose.ai/invite/token-abc123' } }
        )
        const response = await GET(request, {
          params: Promise.resolve({ invitationId: 'token-abc123' }),
        })

        expect(response.status).toBe(307)
        expect(mockGrantWorkspaceAccessInTx).toHaveBeenCalledWith(expect.any(Object), {
          workspaceId: 'workspace-456',
          userId: 'user-123',
          permissionType,
        })
      }
    )

    it('should redirect to error page when invitation expired', async () => {
      const { GET } = await import('./route')

      mockGetSession.mockResolvedValue({
        user: { ...mockUser, email: 'invited@example.com' },
      })

      const expiredInvitation = {
        ...mockInvitation,
        expiresAt: new Date(Date.now() - 86400000), // 1 day ago
      }

      mockDbResults.push([expiredInvitation])
      mockDbResults.push([mockWorkspace])

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/token-abc123?token=token-abc123',
        { headers: { referer: 'https://test.tradinggoose.ai/es/invite/token-abc123' } }
      )
      const params = Promise.resolve({ invitationId: 'token-abc123' })

      const response = await GET(request, { params })

      expect(response.status).toBe(307)
      expect(response.headers.get('location')).toBe(
        'https://test.tradinggoose.ai/es/invite/invitation-789?error=expired'
      )
    })

    it('should redirect to error page when email mismatch', async () => {
      const { GET } = await import('./route')

      mockGetSession.mockResolvedValue({
        user: { ...mockUser, email: 'wrong@example.com' },
      })

      mockDbResults.push([mockInvitation])
      mockDbResults.push([mockWorkspace])
      mockDbResults.push([{ ...mockUser, email: 'wrong@example.com' }])

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/token-abc123?token=token-abc123',
        { headers: { referer: 'https://test.tradinggoose.ai/es/invite/token-abc123' } }
      )
      const params = Promise.resolve({ invitationId: 'token-abc123' })

      const response = await GET(request, { params })

      expect(response.status).toBe(307)
      expect(response.headers.get('location')).toBe(
        'https://test.tradinggoose.ai/es/invite/invitation-789?error=email-mismatch'
      )
    })
  })

  describe('DELETE /api/workspaces/invitations/[invitationId]', () => {
    it('should return 401 when user is not authenticated', async () => {
      const { DELETE } = await import('./route')

      mockGetSession.mockResolvedValue(null)

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/invitation-789',
        {
          method: 'DELETE',
        }
      )
      const params = Promise.resolve({ invitationId: 'invitation-789' })

      const response = await DELETE(request, { params })
      const data = await response.json()

      expect(response.status).toBe(401)
      expect(data).toEqual({ error: 'Unauthorized' })
    })

    it('should return 404 when invitation does not exist', async () => {
      const { DELETE } = await import('./route')

      mockGetSession.mockResolvedValue({ user: mockUser })

      mockDbResults.push([])

      const request = new NextRequest('http://localhost/api/workspaces/invitations/non-existent', {
        method: 'DELETE',
      })
      const params = Promise.resolve({ invitationId: 'non-existent' })

      const response = await DELETE(request, { params })
      const data = await response.json()

      expect(response.status).toBe(404)
      expect(data).toEqual({ error: 'Invitation not found' })
    })

    it('should return 403 when user lacks admin access', async () => {
      const { DELETE } = await import('./route')

      mockGetSession.mockResolvedValue({ user: mockUser })
      mockHasWorkspaceAdminAccess.mockResolvedValue(false)

      mockDbResults.push([mockInvitation])

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/invitation-789',
        {
          method: 'DELETE',
        }
      )
      const params = Promise.resolve({ invitationId: 'invitation-789' })

      const response = await DELETE(request, { params })
      const data = await response.json()

      expect(response.status).toBe(403)
      expect(data).toEqual({ error: 'Insufficient permissions' })
      expect(mockHasWorkspaceAdminAccess).toHaveBeenCalledWith('user-123', 'workspace-456')
    })

    it('should return 400 when trying to delete non-pending invitation', async () => {
      const { DELETE } = await import('./route')

      mockGetSession.mockResolvedValue({ user: mockUser })
      mockHasWorkspaceAdminAccess.mockResolvedValue(true)

      const acceptedInvitation = { ...mockInvitation, status: 'accepted' }
      mockDbResults.push([acceptedInvitation])

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/invitation-789',
        {
          method: 'DELETE',
        }
      )
      const params = Promise.resolve({ invitationId: 'invitation-789' })

      const response = await DELETE(request, { params })
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data).toEqual({ error: 'Can only delete pending invitations' })
    })

    it('should successfully delete pending invitation when user has admin access', async () => {
      const { DELETE } = await import('./route')

      mockGetSession.mockResolvedValue({ user: mockUser })
      mockHasWorkspaceAdminAccess.mockResolvedValue(true)

      mockDbResults.push([mockInvitation])

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/invitation-789',
        {
          method: 'DELETE',
        }
      )
      const params = Promise.resolve({ invitationId: 'invitation-789' })

      const response = await DELETE(request, { params })
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data).toEqual({ success: true })
    })

    it('should return 500 when database error occurs', async () => {
      vi.resetModules()

      const mockErrorDb = {
        select: vi.fn().mockReturnThis(),
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        then: vi.fn().mockRejectedValue(new Error('Database connection failed')),
      }

      vi.doMock('@tradinggoose/db', () => ({ db: mockErrorDb }))
      vi.doMock('@/lib/auth', () => ({
        getSession: vi.fn().mockResolvedValue({ user: mockUser }),
      }))
      vi.doMock('@/lib/permissions/utils', () => ({
        hasWorkspaceAdminAccess: vi.fn(),
      }))
      vi.doMock('@/lib/workspaces/service', () => ({
        grantWorkspaceAccessInTx: vi.fn(),
      }))
      vi.doMock('@/lib/env', () => {
        const mockEnv = {
          NEXT_PUBLIC_APP_URL: 'https://test.tradinggoose.ai',
          BILLING_ENABLED: false,
        }
        return {
          env: mockEnv,
          isTruthy: (value: string | boolean | number | undefined) =>
            typeof value === 'string'
              ? value.toLowerCase() === 'true' || value === '1'
              : Boolean(value),
          getEnv: (variable: string) =>
            mockEnv[variable as keyof typeof mockEnv] ?? process.env[variable],
        }
      })
      vi.doMock('@tradinggoose/db/schema', () => ({
        workspaceInvitation: { id: 'id' },
      }))
      vi.doMock('drizzle-orm', () => ({
        eq: vi.fn(),
      }))

      const { DELETE } = await import('./route')

      const request = new NextRequest(
        'http://localhost/api/workspaces/invitations/invitation-789',
        {
          method: 'DELETE',
        }
      )
      const params = Promise.resolve({ invitationId: 'invitation-789' })

      const response = await DELETE(request, { params })
      const data = await response.json()

      expect(response.status).toBe(500)
      expect(data).toEqual({ error: 'Failed to delete invitation' })
    })
  })
})
