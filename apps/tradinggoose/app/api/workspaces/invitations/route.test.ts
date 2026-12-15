import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest, mockConsoleLogger } from '@/app/api/__test-utils__/utils'

describe('Workspace Invitations API Route', () => {
  const mockWorkspace = {
    id: 'workspace-1',
    name: 'Test Workspace',
    ownerId: 'creator',
    billingOwnerType: 'organization' as const,
    billingOwnerOrganizationId: 'team',
  }
  const mockUser = { id: 'user-1', email: 'test@example.com' }
  const mockInvitation = { id: 'invitation-1', status: 'pending' }

  let mockDbResults: unknown[][] = []
  let mockGetSession: any
  let mockInsertValues: any
  let mockSendEmail: any
  const team = [[mockWorkspace], [mockWorkspace], [{ role: 'admin' }]]
  const grant = vi.fn()
  const from = vi.fn()

  beforeEach(() => {
    vi.resetModules()
    vi.resetAllMocks()

    mockDbResults = []
    mockConsoleLogger()

    vi.doMock('crypto', () => ({
      randomUUID: vi.fn().mockReturnValue('mock-uuid-1234'),
    }))

    mockGetSession = vi.fn()
    vi.doMock('@/lib/auth', () => ({
      getSession: mockGetSession,
    }))

    mockInsertValues = vi.fn().mockResolvedValue(undefined)
    vi.doMock('@/lib/workspaces/service', () => ({ grantWorkspaceAccessInTx: grant }))
    const mockDbChain = {
      select: vi.fn().mockReturnThis(),
      from: from.mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      leftJoin: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      for: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([{ acquired: true }]),
      then: vi.fn().mockImplementation((callback: any) => {
        const result = mockDbResults.shift() || []
        return callback ? callback(result) : Promise.resolve(result)
      }),
      insert: vi.fn().mockReturnThis(),
      values: mockInsertValues,
      transaction: (write: (tx: object) => Promise<void>) => write(mockDbChain),
    }

    vi.doMock('@tradinggoose/db', () => ({
      db: mockDbChain,
      organizationAdmissionDb: mockDbChain,
    }))

    mockSendEmail = vi.fn().mockResolvedValue({
      success: true,
      message: 'Email sent successfully',
    })
    vi.doMock('@/lib/email/mailer', () => ({
      sendEmail: mockSendEmail,
    }))

    vi.doMock('@/lib/email/locale', () => ({
      resolveEmailLocale: vi.fn().mockResolvedValue('en'),
    }))

    vi.doMock('@/components/emails/render-email', () => ({
      getEmailSubject: vi.fn().mockReturnValue('Workspace invitation'),
      renderWorkspaceInvitationEmail: vi.fn().mockResolvedValue('<html>email content</html>'),
    }))

    vi.doMock('@/lib/urls/utils', () => ({
      getBaseUrl: vi.fn().mockReturnValue('https://test.tradinggoose.ai'),
    }))

    vi.doMock('@/lib/yjs/server/snapshot-bridge', () => ({}))
  })

  it.each(['members', 'invitations'])(
    'allows an explicit admin outside the team to grant a derived admin access through %s POST',
    async (route) => {
      mockGetSession.mockResolvedValue({ user: { id: 'manager', name: 'Manager' } })
      const { getWorkspacePermission } = await import('@/lib/permissions/utils')
      mockDbResults = [[{ role: 'admin' }]]
      expect(await getWorkspacePermission(mockWorkspace, mockUser.id)).toBe('admin')
      const direct = route === 'members'
      const { POST } = direct ? await import('../members/route') : await import('./route')
      mockDbResults = [
        [mockWorkspace],
        [mockWorkspace],
        [],
        [{ permissionType: 'admin' }],
        [mockUser],
        [],
        [],
      ]
      const response = await POST(
        createMockRequest('POST', {
          workspaceId: mockWorkspace.id,
          [direct ? 'userEmail' : 'email']: mockUser.email,
          permission: 'write',
        })
      )
      expect(response.status).toBe(200)
      const { permissions } = await import('@tradinggoose/db/schema')
      expect(from.mock.calls.filter(([table]) => table === permissions)).toHaveLength(2)
      if (direct) {
        expect(grant).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
          workspaceId: mockWorkspace.id,
          userId: mockUser.id,
          permissionType: 'write',
        })
        expect(mockInsertValues).not.toHaveBeenCalled()
      } else {
        expect(mockInsertValues).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            workspaceId: mockWorkspace.id,
            email: mockUser.email,
            permissions: 'write',
          })
        )
        expect(mockSendEmail).toHaveBeenCalledOnce()
        expect(grant).not.toHaveBeenCalled()
      }
    }
  )

  it('rejects non-admin callers, existing grants and personal owners on direct add', async () => {
    mockGetSession.mockResolvedValue({ user: { id: 'manager' } })
    const { POST } = await import('../members/route')
    const add = () =>
      POST(createMockRequest('POST', { workspaceId: mockWorkspace.id, userEmail: mockUser.email }))
    mockDbResults = [
      [mockWorkspace],
      [mockWorkspace],
      [{ role: 'member' }],
      [{ permissionType: 'write' }],
    ]
    expect((await add()).status).toBe(403)
    mockDbResults = [
      [mockWorkspace],
      [mockWorkspace],
      [{ role: 'owner' }],
      [mockUser],
      [{ permissionType: 'read' }],
    ]
    expect((await add()).status).toBe(400)
    const personal = {
      ...mockWorkspace,
      billingOwnerType: 'user',
      billingOwnerOrganizationId: null,
      ownerId: mockUser.id,
    }
    mockDbResults = [[personal], [personal], [{ permissionType: 'admin' }], [mockUser]]
    expect((await add()).status).toBe(400)
    expect(grant).not.toHaveBeenCalled()
  })

  describe('GET /api/workspaces/invitations', () => {
    it('should return 401 when user is not authenticated', async () => {
      mockGetSession.mockResolvedValue(null)

      const { GET } = await import('@/app/api/workspaces/invitations/route')
      const req = createMockRequest('GET')
      const response = await GET(req)
      const data = await response.json()

      expect(response.status).toBe(401)
      expect(data).toEqual({ error: 'Unauthorized' })
    })

    it('should return empty invitations when user has no workspaces', async () => {
      mockGetSession.mockResolvedValue({ user: { id: 'user-123' } })
      mockDbResults = [[], []] // No workspaces, no invitations

      const { GET } = await import('@/app/api/workspaces/invitations/route')
      const req = createMockRequest('GET')
      const response = await GET(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data).toEqual({ invitations: [] })
    })

    it('should return invitations for user workspaces', async () => {
      mockGetSession.mockResolvedValue({ user: { id: 'user-123' } })
      const mockWorkspaces = [{ id: 'workspace-1' }, { id: 'workspace-2' }]
      const mockInvitations = [
        { id: 'invitation-1', workspaceId: 'workspace-1', email: 'test@example.com' },
        { id: 'invitation-2', workspaceId: 'workspace-2', email: 'test2@example.com' },
      ]
      mockDbResults = [mockWorkspaces, mockInvitations]

      const { GET } = await import('@/app/api/workspaces/invitations/route')
      const req = createMockRequest('GET')
      const response = await GET(req)
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data).toEqual({ invitations: mockInvitations })
    })
  })

  describe('POST /api/workspaces/invitations', () => {
    const invitation = { workspaceId: mockWorkspace.id, email: mockUser.email }
    const invite = async (body: object = invitation) => {
      const { POST } = await import('./route')
      return POST(createMockRequest('POST', body))
    }

    beforeEach(() => {
      mockGetSession.mockResolvedValue({ user: { id: 'user-123', name: 'Test User' } })
    })

    it('rejects unauthenticated invitations', async () => {
      mockGetSession.mockResolvedValue(null)
      const response = await invite()
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it.each([
      [{ email: mockUser.email }, 'Workspace ID and email are required'],
      [{ workspaceId: mockWorkspace.id }, 'Workspace ID and email are required'],
      [
        { ...invitation, permission: 'invalid' },
        'Invalid permission: must be one of admin, write, read',
      ],
    ] as const)('rejects invalid invitation %j', async (body, error) => {
      const response = await invite(body)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error })
    })

    it('requires workspace admin access', async () => {
      mockDbResults = [[mockWorkspace], [mockWorkspace], [], []]
      const response = await invite()
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'You need admin permissions to invite users' })
    })

    it('returns 404 when the workspace is missing', async () => {
      const response = await invite()
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Workspace not found' })
    })

    it.each([
      ['already has access to this workspace', [mockUser], [{ permissionType: 'read' }]],
      ['has already been invited to this workspace', [], [mockInvitation]],
    ] as const)('rejects duplicate invitations when the user %s', async (reason, users, rows) => {
      mockDbResults = [...team, [...users], [...rows]]
      const response = await invite()
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: `${mockUser.email} ${reason}`,
        email: mockUser.email,
      })
      expect(mockInsertValues).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    })

    it('creates an invitation and emails the new user', async () => {
      mockDbResults = [...team, [], []]
      const response = await invite({ ...invitation, permission: 'read' })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        success: true,
        invitation: { email: mockUser.email, permissions: 'read', token: 'mock-uuid-1234' },
      })
      expect(mockInsertValues).toHaveBeenCalledOnce()
      expect(mockSendEmail).toHaveBeenCalledOnce()
    })
  })
})
