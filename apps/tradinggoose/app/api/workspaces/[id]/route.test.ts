/** @vitest-environment node */
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute } from '@/app/api/__test-utils__/utils'

const mockGetSession = vi.fn()
const mockGetUserEntityPermissions = vi.fn()
const mockGetWorkspaceById = vi.fn()
const mockUpdateWorkspaceBillingOwner = vi.fn()
const mockUpdateWhere = vi.fn()
const drainHarness = vi.hoisted(() => ({
  events: [] as string[],
  select: vi.fn(),
  delete: vi.fn(),
  fenced: vi.fn(),
  lockList: vi.fn(),
  logs: [] as Record<string, any>[],
  workspaces: [] as Record<string, unknown>[],
  userWorkspaces: vi.fn(),
  permission: vi.fn(),
  returning: vi.fn(),
  terminalize: vi.fn(),
  settleUsage: vi.fn(),
  assets: vi.fn(),
  memories: vi.fn(),
}))
const tx = { delete: drainHarness.delete, select: drainHarness.select, update: vi.fn() }

const mockUpdateSet = vi.fn(() => ({
  where: () => ({ returning: mockUpdateWhere }),
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: drainHarness.select,
    update: () => ({ set: mockUpdateSet }),
  },
  knowledgeBase: {},
  permissions: {
    id: 'permissions.id',
    entityId: 'permissions.entityId',
    entityType: 'permissions.entityType',
  },
  workflowExecutionLogs: {
    id: 'logs.id',
    workspaceId: 'logs.workspaceId',
    executionId: 'logs.executionId',
    workflowId: 'logs.workflowId',
    executionData: 'logs.executionData',
  },
  workflow: {
    id: 'workflow.id',
    workspaceId: 'workflow.workspaceId',
  },
  workspace: { id: 'workspace.id' },
}))

vi.mock('@/lib/logs/execution/cleanup', () => ({ deleteExecutionLogAssets: drainHarness.assets }))
vi.mock('@/lib/mastra/workflow-memory', () => ({ deleteWorkflowMemories: drainHarness.memories }))
vi.mock('@/background/pending-execution-worker', () => ({
  terminalizeWorkflowExecution: drainHarness.terminalize,
}))
vi.mock('@/lib/logs/execution/logger', () => ({
  executionLogger: { settleWorkflowExecutionUsage: drainHarness.settleUsage },
}))

vi.mock('drizzle-orm', async () => {
  const actual = await vi.importActual<typeof import('drizzle-orm')>('drizzle-orm')
  return {
    ...actual,
    eq: (field: string | { name: string }, value: unknown) => (row: Record<string, unknown>) =>
      row[typeof field === 'string' ? field.split('.').at(-1)! : field.name] === value,
    ne: (field: string, value: unknown) => (row: Record<string, unknown>) =>
      row[field.split('.').at(-1)!] !== value,
    isNull: (field: string) => (row: Record<string, unknown>) =>
      row[field.split('.').at(-1)!] === null,
    and:
      (...conditions: Array<(row: Record<string, unknown>) => boolean>) =>
      (row: Record<string, unknown>) =>
        conditions.every((condition) => condition(row)),
  }
})

vi.mock('@/lib/auth', () => ({ getSession: mockGetSession }))

vi.mock('@/lib/permissions/utils', () => ({
  checkWorkspaceAccess: vi.fn(),
  buildWorkspaceAccessScope: () => ({
    accessFilter: (row: { accessible: boolean }) => row.accessible,
  }),
  getWorkspacePermission: drainHarness.permission,
  getUserEntityPermissions: mockGetUserEntityPermissions,
  getWorkspaceById: mockGetWorkspaceById,
}))

vi.mock('@/lib/workspaces/billing-owner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspaces/billing-owner')>()),
  updateWorkspaceBillingOwner: mockUpdateWorkspaceBillingOwner,
  toWorkspaceApiRecord: (workspace: unknown) => workspace,
}))

vi.mock('@/lib/workspaces/service', () => ({
  getUserWorkspaces: drainHarness.userWorkspaces,
}))

vi.mock('@/lib/yjs/server/entity-loaders', () => ({
  SAVED_ENTITY_LIST_LOCK_KINDS: ['workflow', 'watchlist'],
  lockSavedEntityList: drainHarness.lockList,
}))

vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: drainHarness.fenced,
  SocketServerBridgeError: class SocketServerBridgeError extends Error {},
}))

const executionLog = () => ({
  id: 'log',
  workspaceId: 'workspace-1',
  executionId: 'execution',
  files: [],
  workflowId: null,
  endedAt: null as Date | null,
  workflowSummary: { id: 'deleted-workflow' },
  executionData: {
    environment: { userId: 'original-actor' },
    pause: { revision: 1 },
    checkpoint: { revision: 1, activeJobId: null },
    billing: {
      billable: false,
      context: { billingOwner: { type: 'user', userId: 'payer' } },
      quote: { enabled: true, baseCharge: 1, modelMultiplier: 1 },
    },
  },
})

async function update(method: 'PATCH' | 'PUT', status: number, body: unknown) {
  const { PATCH, PUT } = await import('./route')
  return jsonRoute({ PATCH, PUT }, { id: 'workspace-1' })(method, status, body)
}

async function deleteWorkspace() {
  const { DELETE } = await import('./route')
  return DELETE(new NextRequest('http://localhost/api/workspaces/workspace-1'), {
    params: Promise.resolve({ id: 'workspace-1' }),
  })
}

describe('Workspace by id route', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()

    mockGetSession.mockResolvedValue({ user: { id: 'user-1' } })
    mockGetUserEntityPermissions.mockResolvedValue('admin')
    mockGetWorkspaceById.mockResolvedValue({ id: 'workspace-1', ownerId: 'user-1' })
    mockUpdateWorkspaceBillingOwner.mockReset()
    mockUpdateWhere.mockReset()
    drainHarness.events.length = 0
    drainHarness.logs = []
    drainHarness.workspaces = [
      {
        id: 'workspace-1',
        ownerId: 'user-1',
        billingOwnerType: 'user',
        billingOwnerUserId: 'payer',
        accessible: true,
      },
      { id: 'workspace-2', accessible: true },
    ]
    drainHarness.userWorkspaces.mockResolvedValue([{ id: 'workspace-1' }, { id: 'workspace-2' }])
    drainHarness.permission.mockResolvedValue('admin')
    drainHarness.settleUsage.mockReset().mockResolvedValue(undefined)
    drainHarness.terminalize.mockReset().mockImplementation(async ({ id }) => {
      drainHarness.logs.find((log) => log.executionId === id)!.endedAt = new Date()
    })
    drainHarness.assets.mockReset().mockResolvedValue(undefined)
    drainHarness.memories.mockReset().mockResolvedValue(undefined)
    drainHarness.returning.mockResolvedValue([{ id: 'workspace-1' }])
    drainHarness.delete.mockReturnValue({ where: () => ({ returning: drainHarness.returning }) })
    drainHarness.lockList.mockResolvedValue(undefined)
    drainHarness.select.mockImplementation((fields) => {
      let rows: Record<string, unknown>[] = fields?.ready
        ? drainHarness.logs.map((log) => {
            const attempts = Object.values<object>(log.executionData.billing.nativeUsage ?? {})
            return {
              ...log,
              billing: log.executionData.billing,
              ready: !!log.endedAt && attempts.every((a) => 'tokens' in a),
            }
          })
        : drainHarness.logs
      let predicate = (_row: Record<string, unknown>) => true
      let limit = Number.POSITIVE_INFINITY
      const query = {
        from: (table: { id: string }) => {
          if (fields?.bytes) rows = drainHarness.workspaces.map((row) => ({ ...row, bytes: 80 }))
          if (table.id === 'workspace.id') rows = drainHarness.workspaces
          if (table.id === 'permissions.id') rows = []
          return query
        },
        leftJoin: () => query,
        orderBy: () => query,
        where: (value: typeof predicate) => {
          predicate = value
          return query
        },
        for: () => query,
        limit: (value: number) => {
          limit = value
          return query
        },
        then: (resolve: (rows: unknown[]) => unknown) =>
          Promise.resolve(rows.filter(predicate).slice(0, limit)).then(resolve),
      }
      return query
    })
    tx.update.mockReturnValue({
      set: () => ({ where: () => ({ returning: () => [{ bytes: 0 }] }) }),
    })
    drainHarness.fenced.mockImplementation(async (_target, mutate) => {
      drainHarness.events.push('fence-begin')
      const result = await mutate(tx)
      drainHarness.events.push('fence-commit')
      return result
    })
  })

  it('fences every workspace document while deleting canonical rows', async () => {
    const response = await deleteWorkspace()

    expect(response.status).toBe(200)
    expect(drainHarness.fenced.mock.calls[0]?.[0]).toEqual({ workspaceIds: ['workspace-1'] })
    expect(drainHarness.events).toEqual(['fence-begin', 'fence-commit'])
    expect(drainHarness.lockList.mock.calls).toEqual([
      [tx, 'workflow', 'workspace-1'],
      [tx, 'watchlist', 'workspace-1'],
    ])
    expect(drainHarness.lockList.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      drainHarness.select.mock.invocationCallOrder.at(-1)!
    )
    expect(drainHarness.select.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      drainHarness.delete.mock.invocationCallOrder[0]
    )
    expect(drainHarness.permission).toHaveBeenCalledExactlyOnceWith(
      drainHarness.workspaces[0],
      'user-1',
      tx
    )
    expect(drainHarness.assets).not.toHaveBeenCalled()
    expect(drainHarness.delete).toHaveBeenCalledTimes(4)
  })

  it('refunds the current team before settling the previous personal payer and cascading', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core')
    const { organization } = await import('@tradinggoose/db/schema')
    Object.assign(drainHarness.workspaces[0], {
      billingOwnerType: 'organization',
      billingOwnerOrganizationId: 'team',
      billingOwnerUserId: null,
    })
    drainHarness.logs = [
      {
        ...executionLog(),
        workflowId: 'live',
        endedAt: new Date(),
      },
    ]
    tx.update.mockReturnValueOnce({
      set: ({ storageUsedBytes }: { storageUsedBytes: import('drizzle-orm').SQL }) => {
        expect(new PgDialect().sqlToQuery(storageUsedBytes).params).toEqual([-80])
        return {
          where: (matches: (owner: { id: string }) => boolean) => {
            expect(matches({ id: 'team' })).toBe(true)
            expect(matches({ id: 'payer' })).toBe(false)
            return { returning: () => [{ bytes: 0 }] }
          },
        }
      },
    })
    expect((await deleteWorkspace()).status).toBe(200)
    expect(tx.update).toHaveBeenCalledExactlyOnceWith(organization)
    expect(tx.update.mock.invocationCallOrder[0]).toBeLessThan(
      drainHarness.settleUsage.mock.invocationCallOrder[0]
    )
    expect(drainHarness.settleUsage.mock.invocationCallOrder[0]).toBeLessThan(
      drainHarness.delete.mock.invocationCallOrder[0]
    )
  })

  it.each([401, 404, 403, 400])('rejects %i before retained recovery', async (status) => {
    drainHarness.logs = [executionLog()]
    if (status === 401) mockGetSession.mockResolvedValueOnce(null)
    if (status === 404) mockGetWorkspaceById.mockResolvedValueOnce(null)
    if (status === 403) mockGetUserEntityPermissions.mockResolvedValueOnce('write')
    if (status === 400) drainHarness.userWorkspaces.mockResolvedValueOnce([{ id: 'workspace-1' }])
    expect((await deleteWorkspace()).status).toBe(status)
    expect(drainHarness.terminalize).not.toHaveBeenCalled()
    expect(drainHarness.fenced).not.toHaveBeenCalled()
  })

  it.each([404, 403, 400, 503])('rechecks deletion inside the fence (%i)', async (status) => {
    if (status === 404) drainHarness.workspaces[0] = { id: 'other' }
    if (status === 403) {
      Object.assign(drainHarness.workspaces[0], {
        billingOwnerType: 'organization',
        billingOwnerOrganizationId: 'team',
        billingOwnerUserId: null,
      })
      drainHarness.permission.mockResolvedValueOnce('write')
    }
    if (status === 400) drainHarness.workspaces[1].accessible = false
    if (status === 503) {
      const { SavedEntityRealtimeRequiredError } = await import('@/lib/yjs/entity-state')
      drainHarness.fenced.mockRejectedValueOnce(new SavedEntityRealtimeRequiredError())
    }
    expect((await deleteWorkspace()).status).toBe(status)
    expect(drainHarness.fenced).toHaveBeenCalledOnce()
    expect(drainHarness.lockList).not.toHaveBeenCalled()
    expect(tx.update).not.toHaveBeenCalled()
    expect(drainHarness.delete).not.toHaveBeenCalled()
  })

  it.each([null, 'other'])('refuses to commit an unexpected deleted ID %s', async (id) => {
    drainHarness.returning.mockResolvedValueOnce(id ? [{ id }] : [])
    expect((await deleteWorkspace()).status).toBe(500)
    expect(drainHarness.events).toEqual(['fence-begin'])
  })

  it.each([false, true])(
    'keeps unfinished execution history (workflow deleted: %s)',
    async (deleted) => {
      const log = executionLog()
      const { pause: _pause, ...running } = log.executionData
      drainHarness.logs = [
        {
          ...log,
          workflowId: deleted ? null : 'live-workflow',
          executionData: deleted
            ? { ...running, checkpoint: { ...running.checkpoint, activeJobId: 'resume-job' } }
            : log.executionData,
        },
      ]
      const response = await deleteWorkspace()
      expect(response.status).toBe(409)
      expect(drainHarness.delete).not.toHaveBeenCalled()
      expect(drainHarness.assets).not.toHaveBeenCalled()
      expect(drainHarness.memories).not.toHaveBeenCalled()
      expect(drainHarness.terminalize).not.toHaveBeenCalled()
    }
  )

  it('cleans all assets but settles only outstanding usage among 2,000 settled logs', async () => {
    const log = { ...executionLog(), workflowId: 'live', endedAt: new Date() }
    const billing = { ...log.executionData.billing, counted: true }
    drainHarness.logs = Array.from({ length: 2000 }, (_, index) => ({
      ...log,
      executionId: String(index),
      executionData: { billing },
    }))
    drainHarness.logs.push(log)
    expect((await deleteWorkspace()).status).toBe(200)
    expect(drainHarness.settleUsage).toHaveBeenCalledExactlyOnceWith(log.executionId, tx)
    expect(drainHarness.assets).toHaveBeenCalledTimes(2001)
  })

  it('allows deletion once a failed execution has recorded its last model result', async () => {
    const nativeUsage = { request: { pendingExecutionId: 'execution' } }
    drainHarness.logs = [
      {
        ...executionLog(),
        workflowId: 'workflow',
        level: 'error',
        endedAt: new Date(),
        executionData: {
          billing: { ...executionLog().executionData.billing, counted: true, nativeUsage },
        },
      },
    ]
    expect((await deleteWorkspace()).status).toBe(409)
    expect(drainHarness.delete).not.toHaveBeenCalled()
    expect(drainHarness.assets).not.toHaveBeenCalled()
    Object.assign(nativeUsage.request, { tokens: { total: 5 } })
    expect((await deleteWorkspace()).status).toBe(200)
    expect(drainHarness.settleUsage).toHaveBeenCalledOnce()
    expect(drainHarness.assets).toHaveBeenCalledOnce()
  })

  it('finishes a deleted workflow pause under its original actor before workspace deletion', async () => {
    const log = executionLog()
    const foreign = {
      ...executionLog(),
      id: 'foreign',
      executionId: 'foreign',
      workspaceId: 'workspace-2',
    }
    drainHarness.logs = [log, foreign]
    const response = await deleteWorkspace()
    expect(response.status).toBe(200)
    expect(drainHarness.terminalize).toHaveBeenCalledOnce()
    expect(drainHarness.terminalize.mock.calls[0][0]).toMatchObject({
      id: 'execution',
      workflowId: 'deleted-workflow',
      workspaceId: 'workspace-1',
      userId: 'original-actor',
      executionType: 'workflow',
      source: 'human_in_the_loop',
      payload: { resumeExecutionId: 'execution' },
    })
    expect(drainHarness.terminalize.mock.calls[0][3]).toBe(false)
    expect(foreign.endedAt).toBeNull()
    expect(drainHarness.terminalize.mock.invocationCallOrder[0]).toBeLessThan(
      drainHarness.fenced.mock.invocationCallOrder[0]
    )
    expect(drainHarness.settleUsage).toHaveBeenCalledExactlyOnceWith(
      'execution',
      expect.objectContaining({ select: drainHarness.select })
    )
    expect(drainHarness.settleUsage.mock.invocationCallOrder[0]).toBeLessThan(
      drainHarness.assets.mock.invocationCallOrder[0]
    )
    expect(drainHarness.assets).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(log))
    expect(drainHarness.delete).toHaveBeenCalledTimes(4)
  })

  it.each(['before completion', 'after completion', 'settlement'])(
    'retains execution ownership after failure during %s and retries deletion',
    async (phase) => {
      const log = executionLog()
      drainHarness.logs = [log]
      if (phase === 'settlement')
        drainHarness.settleUsage.mockRejectedValueOnce(new Error('Ledger unavailable'))
      else
        drainHarness.terminalize.mockImplementationOnce(async () => {
          if (phase === 'after completion') log.endedAt = new Date()
          throw new Error('Finalization unavailable')
        })
      expect((await deleteWorkspace()).status).toBe(500)
      expect(drainHarness.delete).not.toHaveBeenCalled()
      expect(drainHarness.events).not.toContain('fence-commit')
      expect(drainHarness.assets).not.toHaveBeenCalled()
      expect(drainHarness.memories).not.toHaveBeenCalled()
      expect((await deleteWorkspace()).status).toBe(200)
      expect(drainHarness.terminalize).toHaveBeenCalledTimes(2)
      expect(drainHarness.delete).toHaveBeenCalledTimes(4)
    }
  )

  it.each(['assets', 'memories'] as const)(
    'keeps workspace ownership after failed %s cleanup and retries before cascade',
    async (phase) => {
      const log = { ...executionLog(), endedAt: new Date() }
      drainHarness.logs = [log]
      drainHarness[phase].mockRejectedValueOnce(new Error('Native storage unavailable'))
      expect((await deleteWorkspace()).status).toBe(500)
      expect(drainHarness.events).toEqual(['fence-begin'])
      // The workflow delete remains uncommitted; parent/cascading deletes were never reached.
      expect(drainHarness.delete).toHaveBeenCalledTimes(1)
      expect((await deleteWorkspace()).status).toBe(200)
      expect(drainHarness.events).toEqual(['fence-begin', 'fence-begin', 'fence-commit'])
      expect(drainHarness.assets).toHaveBeenLastCalledWith(expect.objectContaining(log))
      expect(drainHarness.memories).toHaveBeenCalledWith('workspace-1')
      expect(drainHarness.delete).toHaveBeenCalledTimes(5)
      const cascade = drainHarness.delete.mock.invocationCallOrder.at(-1)!
      expect(drainHarness.assets.mock.invocationCallOrder.at(-1)!).toBeLessThan(cascade)
      expect(drainHarness.memories.mock.invocationCallOrder.at(-1)!).toBeLessThan(cascade)
    }
  )

  it('returns 500 when the workspace update fails unexpectedly', async () => {
    mockUpdateWhere.mockRejectedValue(new Error('database offline'))
    expect(await update('PATCH', 500, { name: 'Updated workspace' })).toEqual({
      error: 'Failed to update workspace',
    })
  })

  it.each(['PATCH', 'PUT'] as const)(
    '%s passes release and edits to the same authority change and returns the remaining grant',
    async (method) => {
      mockGetWorkspaceById.mockResolvedValue({
        ownerId: 'original',
        billingOwnerOrganizationId: 'team',
      })
      mockGetUserEntityPermissions.mockResolvedValueOnce('admin').mockResolvedValueOnce('read')
      mockUpdateWorkspaceBillingOwner.mockResolvedValue({ id: 'workspace-1', name: 'Returned' })
      const billingOwner = { type: 'user', userId: 'original' }
      const result = await update(method, 200, { billingOwner, name: 'Returned' })
      expect(mockUpdateWorkspaceBillingOwner).toHaveBeenCalledExactlyOnceWith({
        actingUserId: 'user-1',
        workspaceId: 'workspace-1',
        workspaceOwnerId: 'original',
        sourceOrganizationId: 'team',
        billingOwner,
        updates: { name: 'Returned' },
      })
      expect(mockUpdateSet).not.toHaveBeenCalled()
      expect(result).toMatchObject({ workspace: { permissions: 'read' } })
    }
  )

  it('keeps billing owner validation errors as 400 responses', async () => {
    const { WorkspaceBillingOwnerUpdateError } = await import('@/lib/workspaces/billing-owner')

    const error = 'Workspace billing owner user must have admin access'
    mockUpdateWorkspaceBillingOwner.mockRejectedValue(new WorkspaceBillingOwnerUpdateError(error))
    expect(
      await update('PATCH', 400, { billingOwner: { type: 'user', userId: 'user-2' } })
    ).toEqual({ error })
  })
})
