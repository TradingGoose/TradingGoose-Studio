/** @vitest-environment node */
import {
  apiKey,
  pendingExecution,
  workflow,
  workflowDeploymentVersion,
  workflowExecutionLogs,
  workflowSchedule,
} from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { drainRevokedExecutions, revokeWorkspaceExecutions } from './access-revocation'

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  chats: vi.fn(),
  cancel: vi.fn(),
  drain: vi.fn(),
  reconcile: vi.fn(),
}))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: mocks.access }))
vi.mock('@/lib/chat/published-deployment', () => ({
  removePublishedChatsForWorkflowTx: mocks.chats,
}))
vi.mock('@/lib/execution/pending-execution', () => ({
  pendingExecutionCancellationUpdate: () => ({
    error: 'cancelled',
    payload: { cancellationRequested: true },
  }),
}))
vi.mock('@/lib/workflows/queued-execution-cancellation', () => ({
  cancelPendingWorkflowExecution: mocks.cancel,
  waitForPendingWorkflowExecutionDrain: mocks.drain,
}))
vi.mock('@/app/api/monitors/reconcile', () => ({ notifyMonitorsReconcile: mocks.reconcile }))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({ runYjsDrainFencedTransaction: vi.fn() }))
vi.mock('@/lib/organization/admission', () => ({ withOrganizationAdmission: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.access.mockImplementation(async (_workspaceId, userId) => ({ canWrite: userId === 'B' }))
  mocks.cancel.mockResolvedValue({ status: 'cancelling' })
  mocks.drain.mockResolvedValue(undefined)
})
it('A17 retires only departed pinned creators and saved actors, including detached pauses, without touching keys', async () => {
  const writes: Array<{ table: unknown; values?: unknown; params: unknown[] }> = []
  const rows = new Map<unknown, any[]>([
    [
      workflow,
      ['A', 'B'].map((userId) => ({ id: `deployment-${userId}`, workspaceId: 'ws', userId })),
    ],
    [
      pendingExecution,
      ['workflow', 'schedule', 'webhook'].flatMap((executionType) =>
        ['A', 'B'].map((userId) => ({
          id: `${executionType}-${userId}`,
          executionType,
          workflowId: `deployment-${userId}`,
          workspaceId: 'ws',
          userId,
        }))
      ),
    ],
    [
      workflowExecutionLogs,
      ['A', 'B'].map((userId) => ({
        executionId: `pause-${userId}`,
        workflowId: null,
        workflowSummary: { id: `deleted-${userId}` },
        workspaceId: 'ws',
        executionData: { environment: { userId } },
      })),
    ],
  ])
  const tx: any = {
    select: () => {
      let table: unknown
      const q: any = {
        from: (t: unknown) => {
          table = t
          return q
        },
        innerJoin: () => q,
        where: () => q,
        then: (resolve: any) => Promise.resolve(rows.get(table)).then(resolve),
      }
      return q
    },
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: async (condition: any) => {
          writes.push({ table, values, params: new PgDialect().sqlToQuery(condition).params })
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: async (condition: any) => {
        writes.push({ table, params: new PgDialect().sqlToQuery(condition).params })
      },
    }),
  }
  const targets = await revokeWorkspaceExecutions(tx, ['ws'], ['A'])
  expect(targets.map((row) => row.pendingExecutionId)).toEqual([
    'workflow-A',
    'schedule-A',
    'webhook-A',
    'pause-A',
  ])
  expect(targets.at(-1)).toMatchObject({ workflowId: 'deleted-A', userId: 'A' })
  expect(mocks.chats).toHaveBeenCalledExactlyOnceWith(tx, 'deployment-A')
  expect(writes.filter((row) => row.table === workflow)).toEqual([
    {
      table: workflow,
      params: ['deployment-A'],
      values: { isDeployed: false, deployedAt: null, deployedState: null, pinnedApiKeyId: null },
    },
  ])
  expect(writes.filter((row) => row.table === workflowSchedule)).toEqual([
    { table: workflowSchedule, params: ['deployment-A'] },
  ])
  expect(writes.find((row) => row.table === workflowDeploymentVersion)?.values).toEqual({
    isActive: false,
  })
  expect(writes.some((row) => row.table === apiKey)).toBe(false)
  expect(writes.filter((row) => row.table === pendingExecution)).toHaveLength(3)
  await drainRevokedExecutions(targets)
  expect(mocks.cancel).toHaveBeenCalledTimes(4)
  expect(mocks.drain).toHaveBeenCalledTimes(4)
  for (const [target] of mocks.cancel.mock.calls)
    expect(target).toMatchObject({ userId: 'A', descendantCancellation: true, wake: false })
  expect(mocks.reconcile).toHaveBeenCalledOnce()
  expect(mocks.drain.mock.invocationCallOrder.at(-1)).toBeLessThan(
    mocks.reconcile.mock.invocationCallOrder[0]
  )
})
it('A17 reconciles retired deployments even when no pending execution remains', async () => {
  await drainRevokedExecutions([])
  expect(mocks.cancel).not.toHaveBeenCalled()
  expect(mocks.reconcile).toHaveBeenCalledOnce()
})
