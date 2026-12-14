import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { DELETE, GET, PUT } from './route'

const f = vi.hoisted(() => ({
  session: vi.fn(),
  read: vi.fn(),
  access: vi.fn(),
  loadState: vi.fn(),
  refresh: vi.fn(),
  refreshOne: vi.fn(),
  fence: vi.fn(),
  remove: vi.fn(),
  memories: vi.fn(),
  workspaceLock: vi.fn(),
  lock: vi.fn(),
  rename: vi.fn(),
  error: vi.fn(),
  set: vi.fn(),
  returning: vi.fn(),
  update: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ getSession: f.session }))
vi.mock('@/lib/mastra/workflow-memory', () => ({ deleteWorkflowMemories: f.memories }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: f.error }),
}))
vi.mock('@/lib/workflows/db-helpers', () => ({
  isWorkflowRealtimeRequiredError: () => false,
  requireWorkflowRealtimeState: f.loadState,
  refreshWorkflowListForWorkflow: f.refreshOne,
  refreshWorkflowList: f.refresh,
}))
vi.mock('@/lib/listing/hydrate-ui', () => ({ hydrateListingUI: async (blocks: unknown) => blocks }))
vi.mock('@/lib/saved-entities/identity', () => ({
  renameSavedEntityIdentityInTx: f.rename,
  SavedEntityIdentityError: class extends Error {},
}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: f.fence,
  SocketServerBridgeError: class extends Error {},
}))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({ lockSavedEntityList: f.lock }))
vi.mock('@/lib/workflows/utils', async (original) => ({
  ...(await original<typeof import('@/lib/workflows/utils')>()),
  readWorkflowById: f.read,
  readWorkflowAccessContext: f.access,
}))
const tx = {
  select: () => ({ from: () => ({ where: () => ({ for: f.workspaceLock }) }) }),
  update: f.update,
  delete: () => ({ where: f.remove }),
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: { transaction: (write: (db: typeof tx) => unknown) => write(tx) },
}))

describe('Workflow By ID API Route', () => {
  const workflow = {
    id: 'workflow-123',
    userId: 'user-123',
    name: 'Test Workflow',
    workspaceId: 'workspace-456',
  }
  const request = jsonRoute({ GET, PUT, DELETE }, { id: workflow.id })
  const access = (workflowData: unknown, overrides: Record<string, unknown> = {}) => ({
    workflow: workflowData,
    workspaceOwnerId: null,
    workspaceBillingOwnerType: 'user',
    workspacePermission: 'write',
    isOwner: true,
    isWorkspaceOwner: false,
    ...overrides,
  })
  function collaborator(workspacePermission: string | null) {
    const row = { ...workflow, userId: 'other-user' }
    f.read.mockResolvedValue(row)
    f.access.mockResolvedValue(
      access(row, { workspaceOwnerId: 'workspace-456', workspacePermission, isOwner: false })
    )
  }
  beforeEach(() => {
    vi.resetAllMocks()
    f.session.mockResolvedValue({ user: { id: 'user-123' } })
    f.read.mockResolvedValue(workflow)
    f.access.mockResolvedValue(access(workflow))
    f.loadState.mockResolvedValue(null)
    f.update.mockReturnValue({ set: f.set })
    f.set.mockReturnValue({ where: () => ({ returning: f.returning }) })
    f.fence.mockImplementation((_target, mutate) => mutate(tx))
    f.workspaceLock.mockResolvedValue([{ id: workflow.workspaceId }])
    f.remove.mockResolvedValue([{ id: workflow.id }])
    f.rename.mockResolvedValue({
      name: 'Updated Workflow',
      updatedAt: new Date('2026-03-17T11:00:00.000Z'),
    })
  })
  function expectWorkflowRenameApplied() {
    expect(f.loadState).not.toHaveBeenCalled()
    expect(f.rename).toHaveBeenCalledWith(expect.objectContaining({ update: f.update }), {
      entityKind: 'workflow',
      entityId: 'workflow-123',
      workspaceId: 'workspace-456',
      name: 'Updated Workflow',
    })
    expect(f.refreshOne).toHaveBeenCalledWith('workflow-123')
    expect(f.lock).toHaveBeenCalledWith(expect.anything(), 'workflow', 'workspace-456')
  }

  describe('GET /api/workflows/[id]', () => {
    it('should return 401 when user is not authenticated', async () => {
      f.session.mockResolvedValueOnce(null)
      expect((await request('GET', 401)).error).toBe('Unauthorized')
    })
    it('should return 404 when workflow does not exist', async () => {
      f.read.mockResolvedValueOnce(null)
      expect((await request('GET', 404)).error).toBe('Workflow not found')
    })
    it.each([
      ['should allow a workflow creator with workspace read permission', true],
      ['should allow access when user has workspace permissions', false],
    ] as const)('%s', async (_, creator) => {
      if (creator) f.access.mockResolvedValue(access(workflow, { workspacePermission: 'read' }))
      else collaborator('admin')
      f.loadState.mockResolvedValue({ blocks: {}, edges: [], loops: {}, parallels: {} })
      expect((await request('GET', 200)).data.id).toBe('workflow-123')
    })
    it('should deny access when user has no workspace permissions', async () => {
      collaborator(null)
      expect((await request('GET', 403)).error).toBe('Access denied')
    })
    it('should return current workflow state when the loader has it', async () => {
      f.access.mockResolvedValue(access(workflow, { workspacePermission: 'read' }))
      const mockWorkflowState = {
        blocks: { 'block-1': { id: 'block-1', type: 'input_trigger' } },
        edges: [{ id: 'edge-1', source: 'block-1', target: 'block-2' }],
        loops: {},
        parallels: {},
      }

      f.loadState.mockResolvedValueOnce(mockWorkflowState)
      expect((await request('GET', 200)).data.state).toMatchObject({
        blocks: mockWorkflowState.blocks,
        edges: mockWorkflowState.edges,
      })
    })
    it('should return 409 when current workflow state is missing', async () => {
      f.access.mockResolvedValue(access(workflow, { workspacePermission: 'read' }))
      expect((await request('GET', 409)).error).toBe('Workflow state is missing')
    })
  })
  describe('DELETE /api/workflows/[id]', () => {
    it('retains workflow ownership when native cleanup fails and retries inside the deletion fence', async () => {
      const events: string[] = []
      let committed = false
      f.memories.mockImplementation(async () => {
        events.push('native-cleanup')
        if (f.memories.mock.calls.length === 1) throw new Error('Native storage unavailable')
      })
      f.remove.mockImplementation(async () => {
        events.push('db-delete')
        return [{ id: workflow.id }]
      })
      f.fence.mockImplementation(async (_target, mutate) => {
        events.push('fence-begin')
        const result = await mutate(tx)
        committed = true
        events.push('fence-commit')
        return result
      })
      f.access.mockImplementation(async () =>
        committed ? null : access(workflow, { workspacePermission: 'read' })
      )
      await request('DELETE', 500)
      expect(committed).toBe(false)
      expect(f.refresh).not.toHaveBeenCalled()
      expect((await request('DELETE', 200)).success).toBe(true)
      expect(committed).toBe(true)
      expect(events).toEqual([
        'fence-begin',
        'db-delete',
        'native-cleanup',
        'fence-begin',
        'db-delete',
        'native-cleanup',
        'fence-commit',
      ])
      expect(f.memories).toHaveBeenLastCalledWith('workspace-456', 'workflow-123')
      expect(f.fence.mock.calls[0]?.[0]).toEqual({
        sessionIds: ['workflow-123'],
      })
    })

    it('should return 500 if workflow row deletion fails inside the fence', async () => {
      f.remove.mockRejectedValueOnce(new Error('db offline'))
      expect((await request('DELETE', 500)).error).toBe('Internal server error')
      expect(f.fence).toHaveBeenCalledOnce()
      expect(f.remove).toHaveBeenCalledOnce()
    })
    it('should deny a removed workflow creator before deletion fencing', async () => {
      f.access.mockResolvedValue(
        access(workflow, { workspaceOwnerId: 'workspace-owner', workspacePermission: null })
      )
      await request('DELETE', 403)
      expect(f.fence).not.toHaveBeenCalled()
      expect(f.lock).not.toHaveBeenCalled()
      expect(f.refresh).not.toHaveBeenCalled()
    })
    it.each([
      { workspaceBillingOwnerType: 'organization', workspacePermission: 'read' },
      { workspaceBillingOwnerType: 'user', workspacePermission: null },
    ])('rechecks deletion after the drain under the workspace lock: %j', async (current) => {
      f.access
        .mockResolvedValueOnce(access(workflow, { workspacePermission: 'read' }))
        .mockResolvedValueOnce(access(workflow, current))
      await request('DELETE', 403)
      expect(f.workspaceLock).toHaveBeenCalledExactlyOnceWith('no key update')
      expect(f.access).toHaveBeenLastCalledWith(workflow.id, 'user-123', tx)
      expect(f.workspaceLock.mock.invocationCallOrder[0]).toBeLessThan(
        f.access.mock.invocationCallOrder[1]!
      )
      expect(f.lock).not.toHaveBeenCalled()
      expect(f.remove).not.toHaveBeenCalled()
      expect(f.memories).not.toHaveBeenCalled()
      expect(f.refresh).not.toHaveBeenCalled()
    })
    it.each(
      ['user', 'organization'].flatMap((billingOwnerType) => [
        {
          billingOwnerType,
          permission: 'read',
          creator: true,
          status: billingOwnerType === 'user' ? 200 : 403,
        },
        { billingOwnerType, permission: 'write', creator: true, status: 200 },
        { billingOwnerType, permission: 'write', creator: false, status: 403 },
        { billingOwnerType, permission: 'admin', creator: false, status: 200 },
      ])
    )(
      'DELETE authority: $billingOwnerType $permission creator=$creator -> $status',
      async ({ billingOwnerType, permission, creator, status }) => {
        f.access.mockResolvedValue({
          workflow: {
            id: 'workflow-123',
            userId: creator ? 'user-123' : 'other-user',
            workspaceId: 'workspace-456',
          },
          workspaceOwnerId: 'owner',
          workspaceBillingOwnerType: billingOwnerType,
          workspacePermission: permission,
          isOwner: creator,
          isWorkspaceOwner: false,
        })
        const result = await request('DELETE', status)
        if (status === 403) {
          expect(result).toEqual({ error: 'Access denied' })
          expect(f.fence).not.toHaveBeenCalled()
          expect(f.memories).not.toHaveBeenCalled()
          expect(f.refresh).not.toHaveBeenCalled()
        } else {
          expect(result).toEqual({ success: true })
          expect(f.remove).toHaveBeenCalledOnce()
          expect(f.memories).toHaveBeenCalledExactlyOnceWith('workspace-456', 'workflow-123')
          expect(f.refresh).toHaveBeenCalledWith('workspace-456')
          expect(f.lock).toHaveBeenCalledWith(expect.anything(), 'workflow', 'workspace-456')
        }
      }
    )
  })

  describe('PUT /api/workflows/[id]', () => {
    it.each([
      ['should allow a workflow creator with workspace write permission', true],
      ['should allow users with write permission to update workflow', false],
    ] as const)('%s', async (_, creator) => {
      if (!creator) collaborator('write')
      const data = await request('PUT', 200, { name: 'Updated Workflow' })
      expect(data.workflow.name).toBe('Updated Workflow')
      expect(data.workflow.updatedAt).toBe('2026-03-17T11:00:00.000Z')
      expectWorkflowRenameApplied()
      expect(f.set).not.toHaveBeenCalled()
    })

    it.each([
      ['updates workflow metadata without loading workflow state', false],
      ['updates workflow row metadata and publishes list fields', true],
    ] as const)('%s', async (_, rename) => {
      const row = { ...workflow, description: 'Old description', folderId: null }
      const updateData = {
        description: 'New description',
        ...(rename ? { name: 'Updated Workflow', folderId: 'folder-1' } : {}),
      }
      f.returning.mockResolvedValueOnce([{ ...row, ...updateData, updatedAt: new Date() }])
      f.access.mockResolvedValue(access(row))
      expect((await request('PUT', 200, updateData)).workflow).toMatchObject(updateData)
      expect(f.loadState).not.toHaveBeenCalled()
      expect(f.set).toHaveBeenCalledWith(
        expect.objectContaining({
          description: 'New description',
          ...(rename ? { folderId: 'folder-1' } : {}),
        })
      )
      expect(f.set.mock.lastCall![0]).not.toHaveProperty('name')
      if (rename) expectWorkflowRenameApplied()
      else expect(f.refreshOne).toHaveBeenCalledWith('workflow-123')
    })

    it('should deny update for users with only read permission', async () => {
      collaborator('read')
      expect((await request('PUT', 403, { name: 'Updated Workflow' })).error).toBe('Access denied')
    })
    it('should validate request data', async () => {
      f.access.mockResolvedValue(
        access({ ...workflow, workspaceId: null }, { workspacePermission: null })
      )
      expect((await request('PUT', 400, { name: '   ' })).error).toBe('Invalid request data')
      expect(f.set).not.toHaveBeenCalled()
    })
    it('should reject generated workflow color updates', async () => {
      const data = await request('PUT', 400, { color: '#3972F6' })
      expect(data.error).toBe('Invalid request data')
      expect(JSON.stringify(data.details)).toContain('color')
    })
  })
  describe('Error handling', () => {
    it('should handle database errors gracefully', async () => {
      f.read.mockRejectedValueOnce(new Error('Database connection timeout'))
      expect((await request('GET', 500)).error).toBe('Internal server error')
      expect(f.error).toHaveBeenCalled()
    })
  })
})
