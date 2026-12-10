/** @vitest-environment node */
import { member, pendingExecution, workspace } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { changeOrganizationMember } from '@/lib/organization/membership'
import { cancelPendingWorkflowExecution } from '@/lib/workflows/queued-execution-cancellation'

const state = vi.hoisted(() => ({
  members: [] as any[],
  pending: null as any,
  environment: null as any,
  reads: 0,
  events: [] as string[],
}))
vi.mock('@/lib/permissions/utils', () => ({
  checkWorkspaceAccess: async (_ws: string, userId: string) => ({
    canWrite: state.members.some((m) => m.userId === userId),
  }),
}))
vi.mock('@/lib/chat/published-deployment', () => ({ removePublishedChatsForWorkflowTx: vi.fn() }))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: async (_target: unknown, mutate: () => unknown) => mutate(),
}))
vi.mock('@/app/api/monitors/reconcile', () => ({
  notifyMonitorsReconcile: async () => state.events.push('reconcile'),
}))
vi.mock('@/lib/auth/workflow-scope', () => ({
  authorizeWorkflowScope: async () => ({ ok: false }),
}))
vi.mock('@/lib/workflows/human-in-the-loop/service', () => ({
  readWorkflowCheckpointChildren: async () => [],
}))
vi.mock('@/lib/execution/pending-execution', () => ({
  PENDING_EXECUTION_LOCK_NAMESPACE: 1,
  PENDING_EXECUTION_CANCELLATION_ERROR: 'cancelled',
  isPendingExecutionPayload: (payload: unknown) => Boolean(payload),
  pendingExecutionCancellationUpdate: () => ({ payload: { cancelRequestedAt: 'now' } }),
  reconcileStoppedWorkflowOwner: vi.fn(),
  settlePendingExecutionOwner: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => {
  const db: any = {
    transaction: async (write: any) => {
      const result = await write(db)
      state.events.push('commit')
      return result
    },
    execute: async () => undefined,
    select: () => {
      let table: unknown
      let condition: any
      const read = () => {
        if (table === member) return state.members.map((m) => ({ ...m }))
        if (table === workspace) return [{ id: 'ws' }]
        if (table !== pendingExecution || !state.pending) return []
        const query = new PgDialect().sqlToQuery(condition)
        if (query.sql.includes('"execution_type"')) {
          state.reads++
          // Evaluate the actual cancellation/drain type predicate against the held monitor row.
          if (!query.params.includes(state.pending.executionType)) return []
          if (
            state.pending.executionType === 'monitor' &&
            !query.params.includes(state.pending.source)
          )
            return []
        }
        return [{ ...state.pending, cancelling: Boolean(state.pending.payload.cancelRequestedAt) }]
      }
      const q: any = {
        from: (t: unknown) => {
          table = t
          return q
        },
        where: (c: unknown) => {
          condition = c
          return q
        },
        innerJoin: () => q,
        orderBy: () => q,
        for: () => q,
        limit: async () => read(),
        then: (resolve: any) => Promise.resolve(read()).then(resolve),
      }
      return q
    },
    delete: (table: unknown) => ({
      where: async () => {
        if (table === member) state.members = state.members.filter((m) => m.userId !== 'A')
      },
    }),
    update: (table: unknown) => ({
      set: (values: any) => ({
        where: () => {
          const write = () => {
            if (table !== pendingExecution || !state.pending) return []
            Object.assign(state.pending, values)
            state.events.push('cancel-requested')
            return [{ ...state.pending }]
          }
          return {
            returning: async () => write(),
            then: (resolve: any) => Promise.resolve(write()).then(resolve),
          }
        },
      }),
    }),
  }
  return { db, organizationAdmissionDb: db }
})
beforeEach(() => {
  state.members = [
    { id: 'A', userId: 'A', role: 'member' },
    { id: 'B', userId: 'B', role: 'owner' },
  ]
  state.pending = {
    id: 'monitor-A',
    workflowId: 'workflow',
    workspaceId: 'ws',
    userId: 'A',
    executionType: 'monitor',
    source: 'monitor:portfolio',
    status: 'processing',
    billingScopeType: 'local',
    payload: {},
  }
  state.environment = { userId: 'A', variables: { TOKEN: 'mock-personal-environment' } }
  state.events = []
  state.reads = 0
})
it('L2 removal waits for the active portfolio block and departed actor environment to retire', async () => {
  let release!: () => void
  const activeBlock = new Promise<void>((resolve) => {
    release = resolve
  }).then(() => {
    state.environment = null
    state.pending = null
    state.events.push('block-retired')
  })
  const acknowledged = vi.fn()
  const removal = changeOrganizationMember({
    organizationId: 'team',
    actorUserId: 'B',
    userId: 'A',
    role: null,
  }).then(acknowledged)
  try {
    await vi.waitFor(() => expect(state.reads).toBeGreaterThanOrEqual(2))
    expect(state.members.some((m) => m.userId === 'A')).toBe(false)
    expect(state.pending.payload.cancelRequestedAt).toBe('now')
    expect(state.environment.userId).toBe('A')
    expect(acknowledged).not.toHaveBeenCalled()
    release()
    await activeBlock
    await removal
    expect(acknowledged).toHaveBeenCalledOnce()
    expect(state.events.indexOf('reconcile')).toBeGreaterThan(state.events.indexOf('block-retired'))
  } finally {
    release()
    await activeBlock
    await removal
  }
})
it.each([
  { descendantCancellation: false, source: 'monitor:portfolio' },
  { descendantCancellation: true, source: 'monitor:price' },
])(
  'L2 retains public Stop and non-portfolio monitor boundaries: $descendantCancellation / $source',
  async ({ descendantCancellation, source }) => {
    state.pending.source = source
    await expect(
      cancelPendingWorkflowExecution({
        pendingExecutionId: 'monitor-A',
        workflowId: 'workflow',
        workspaceId: 'ws',
        userId: 'A',
        descendantCancellation,
      })
    ).resolves.toEqual({ status: 'not_found' })
    expect(state.events).not.toContain('cancel-requested')
  }
)
