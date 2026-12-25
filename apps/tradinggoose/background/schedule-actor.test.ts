import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { admittedWorkflow } from '@/lib/billing/workspace-billing'
import { GET } from '@/app/api/schedules/execute/route'
import { executePendingExecutionRun } from './pending-execution-worker'

const f = vi.hoisted(() => ({
  pinnedActor: 'A',
  authorized: true,
  limited: false,
  pin: vi.fn(),
  enqueue: vi.fn(),
  claim: vi.fn(),
  usage: vi.fn(),
  access: vi.fn(),
  env: vi.fn(),
  executor: vi.fn(),
  execute: vi.fn(),
  start: vi.fn(),
  complete: vi.fn(),
  settle: vi.fn(),
  checkpointChildren: vi.fn().mockResolvedValue([]),
  occurrence: new Date('2026-12-09T12:00:00Z'),
}))
vi.mock('@tradinggoose/db', async () => {
  const schema = await import('@tradinggoose/db/schema')
  return {
    ...schema,
    db: {
      select: () => {
        let table: unknown
        const query: any = {
          from: (value: unknown) => {
            table = value
            return query
          },
          where: () => query,
          limit: () => query,
          then: (resolve: any) =>
            Promise.resolve(
              table === schema.workflowSchedule
                ? [
                    {
                      id: 'schedule',
                      workflowId: 'wf',
                      blockId: 'trigger',
                      cronExpression: '*/15 * * * *',
                      timezone: 'UTC',
                      failedCount: 0,
                      nextRunAt: f.occurrence,
                    },
                  ]
                : [
                    {
                      id: 'wf',
                      workspaceId: 'ws',
                      pinnedApiKeyId: `key-${f.pinnedActor}`,
                      variables: {},
                    },
                  ]
            ).then(resolve),
        }
        return query
      },
      update: () => ({
        set: (values: unknown) => ({
          where: async () => {
            f.settle(values)
          },
        }),
      }),
    },
  }
})
vi.mock('@/lib/api-key/service', () => ({ getApiKeyOwnerUserId: (id: string) => f.pin(id) }))
vi.mock('@/lib/auth/internal', () => ({ verifyCronAuth: () => null }))
vi.mock('@/lib/execution/pending-execution', () => ({
  enqueuePendingExecution: f.enqueue,
  getProcessingPendingExecution: f.claim,
  isWorkflowPendingExecution: () => true,
  listChildPendingWorkflowExecutions: async () => [],
  settlePendingExecutionOwner: vi.fn(),
  isPendingExecutionLimitError: () => false,
  isPendingWorkflowExecutionCancellationRequested: async () => false,
}))
vi.mock('@/lib/timezone/timezone-resolver', () => ({
  resolveTimezoneState: async () => ({ utcOffsetMinutes: -240 }),
}))
vi.mock('@/lib/billing', () => ({ checkServerSideUsageLimits: f.usage }))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: f.access }))
vi.mock('@/lib/environment/utils', () => ({ getPersonalAndWorkspaceEnv: f.env }))
vi.mock('@/lib/utils-server', () => ({
  decryptSecret: async (value: string) => ({ decrypted: value }),
}))
vi.mock('@/lib/logs/execution/logging-session', () => ({
  LoggingSession: class {
    start(params: unknown) {
      return f.start(params, admittedWorkflow.getStore())
    }
    complete = f.complete
  },
}))
vi.mock('@/lib/workflows/db-helpers', () => ({
  loadDeployedWorkflowState: async () => ({
    blocks: { trigger: { id: 'trigger', type: 'schedule', subBlocks: {} } },
    edges: [{ source: 'trigger', target: 'work' }],
    loops: {},
    parallels: {},
  }),
}))
vi.mock('@/lib/workflows/utils', () => ({ updateWorkflowRunCounts: async () => {} }))
vi.mock('@/lib/workflows/human-in-the-loop/service', () => ({
  completeWorkflowCheckpointChild: vi.fn(),
  readWorkflowCheckpointChildren: f.checkpointChildren,
  recoverWorkflowCheckpointSegment: async () => false,
  reconcileWorkflowCheckpointChildren: vi.fn(),
  saveWorkflowCheckpoint: vi.fn(),
}))
vi.mock('@/lib/workflows/human-in-the-loop/notifications', () => ({
  dispatchWorkflowPauseNotifications: vi.fn(),
}))
vi.mock('@/lib/execution/workflow-execution-events', () => ({
  readWorkflowExecutionEventState: async () => null,
}))
vi.mock('@/stores/workflows/server-utils', () => ({
  mergeSubblockState: (blocks: unknown) => blocks,
}))
vi.mock('@/serializer', () => ({
  Serializer: class {
    serializeWorkflow() {
      return {
        blocks: [],
        connections: [{ source: 'trigger', target: 'work' }],
        loops: {},
        parallels: {},
      }
    }
  },
}))
vi.mock('@/executor', () => ({
  Executor: class {
    constructor(options: unknown) {
      f.executor(options)
    }
    execute = f.execute
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: new Date('2026-12-09T12:00:00Z') })
  f.occurrence = new Date()
  f.pinnedActor = 'A'
  f.authorized = true
  f.limited = false
  f.pin.mockImplementation(async () => f.pinnedActor)
  f.enqueue.mockImplementation(async (value) => ({
    inserted: true,
    pendingExecutionId: value.pendingExecutionId,
  }))
  f.usage.mockImplementation(async ({ userId }) => ({ isExceeded: f.limited && userId === 'A' }))
  f.access.mockImplementation(async (_ws, userId) => ({ canWrite: userId === 'B' || f.authorized }))
  f.env.mockImplementation(async (userId) => ({
    personalEncrypted: { ACTOR: userId },
    workspaceEncrypted: {},
  }))
  f.start.mockResolvedValue('log')
  f.complete.mockResolvedValue(undefined)
  f.execute.mockResolvedValue({ success: true, output: {}, logs: [], metadata: { duration: 10 } })
})
afterEach(() => vi.useRealTimers())

it.each(['authorized', 'revoked', 'allowance exhausted'])(
  'D3 admitted A remains the dispatch, environment and settlement actor after B redeploys (%s)',
  async (status) => {
    const req = () => new NextRequest('http://localhost:3000/api/schedules/execute')
    expect((await GET(req())).status).toBe(200)
    const queued = f.enqueue.mock.calls[0][0]
    expect(queued).toMatchObject({
      userId: 'A',
      orderingKey: 'schedule:schedule',
      payload: { utcOffset: -240 },
    })
    expect(queued.pendingExecutionId).toBe('schedule_execution:schedule:2026-12-09T12:00:00.000Z')
    f.pinnedActor = 'B'
    f.authorized = status !== 'revoked'
    f.limited = status === 'allowance exhausted'
    const billingContext = { actorUserId: 'A', scopeId: 'team:A' }
    f.claim.mockResolvedValueOnce({
      ...queued,
      id: queued.pendingExecutionId,
      payload: { ...queued.payload, billingContext },
    })
    await executePendingExecutionRun(queued)
    expect(f.pin).toHaveBeenCalledOnce() // Dispatch never resolves the replacement key.
    expect(f.usage).toHaveBeenCalledWith({
      userId: 'A',
      workflowId: 'wf',
      workspaceId: 'ws',
      billingContext,
    })
    expect(f.start).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'A', workspaceId: 'ws' }),
      { id: queued.pendingExecutionId, userId: 'A', context: billingContext }
    )
    if (status === 'authorized') {
      expect(f.access).toHaveBeenCalledWith('ws', 'A')
      expect(f.env).toHaveBeenCalledWith('A', 'ws')
      expect(f.executor).toHaveBeenCalledWith(
        expect.objectContaining({
          contextExtensions: expect.objectContaining({
            userId: 'A',
            executionId: queued.pendingExecutionId,
          }),
          envVarValues: { ACTOR: 'A' },
        })
      )
      expect(f.complete).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    } else {
      expect(f.env).not.toHaveBeenCalled()
      expect(f.executor).not.toHaveBeenCalled()
      expect(f.complete).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          failureReason: expect.stringContaining(
            status === 'revoked' ? 'no longer has workspace access' : 'Usage limit exceeded'
          ),
        })
      )
      expect(f.checkpointChildren).toHaveBeenCalledExactlyOnceWith(queued.pendingExecutionId)
    }
    expect(f.settle).toHaveBeenCalledOnce()
    expect(f.settle.mock.calls[0][0].nextRunAt).toBeInstanceOf(Date)
    f.occurrence = new Date('2026-12-09T12:15:00Z')
    vi.setSystemTime(f.occurrence)
    expect((await GET(req())).status).toBe(200)
    const next = f.enqueue.mock.calls[1][0]
    expect(next).toMatchObject({ userId: 'B', payload: { utcOffset: -240 } })
    expect(next.pendingExecutionId).not.toBe(queued.pendingExecutionId)
    f.claim.mockResolvedValueOnce({
      ...next,
      id: next.pendingExecutionId,
      payload: { ...next.payload, userId: 'A', billingContext: null },
    })
    await executePendingExecutionRun(next)
    expect(f.pin).toHaveBeenCalledTimes(2)
    expect(f.env).toHaveBeenLastCalledWith('B', 'ws')
    expect(f.start).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'B' }), {
      id: next.pendingExecutionId,
      userId: 'B',
      context: null,
    })
  }
)
