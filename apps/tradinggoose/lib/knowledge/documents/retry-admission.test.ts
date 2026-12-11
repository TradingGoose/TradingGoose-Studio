/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { knowledgeBase, pendingExecution, workspace } from '@tradinggoose/db/schema'
import { eq, getTableName, type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { withWorkspaceStorage } from '@/lib/billing/storage/tracking'
import {
  enqueuePendingExecution,
  PENDING_EXECUTION_LOCK_NAMESPACE,
} from '@/lib/execution/pending-execution'
import { reserveDocumentRetry } from './claim'
import { deleteDocumentRecordsInTransaction } from './service'

type Data = {
  workspace: boolean
  base: 'live' | 'deleted' | 'missing'
  doc: {
    id: string
    knowledgeBaseId: string
    processingStatus: string
    deletedAt: Date | null
  } | null
  queue: Array<Record<string, any>>
  bytes: number
}
type Lock = 'update' | 'key share'
const f = vi.hoisted(() => ({
  data: {} as Data,
  mode: 'local' as 'local' | 'trigger',
  enabled: true,
  failInsert: false,
  holders: new Map<string, Map<number, Lock>>(),
  waiting: new Map<number, number[]>(),
  wake: new Set<() => void>(),
  events: [] as string[],
  next: 0,
  afterLock: async (_key: string, _mode: Lock) => {},
  dispatch: vi.fn(),
  disarm: vi.fn(),
}))
const compile = (condition: SQL) => new PgDialect().sqlToQuery(condition)
async function lock(tx: number, key: string, mode: Lock) {
  const held = f.holders.get(key) ?? new Map<number, Lock>()
  f.holders.set(key, held)
  if (held.has(tx)) return
  for (;;) {
    const blockers = [...held]
      .filter(([id, other]) => id !== tx && (mode === 'update' || other === 'update'))
      .map(([id]) => id)
    if (!blockers.length) break
    f.waiting.set(tx, blockers)
    f.events.push(`${tx}:wait:${key}:${mode}`)
    if (blockers.some((id) => f.waiting.get(id)?.includes(tx)))
      throw new Error('Mock PostgreSQL lock cycle')
    await new Promise<void>((resolve) => f.wake.add(resolve))
  }
  f.waiting.delete(tx)
  held.set(tx, mode)
  f.events.push(`${tx}:lock:${key}:${mode}`)
  await f.afterLock(key, mode)
}
function release(tx: number) {
  for (const held of f.holders.values()) held.delete(tx)
  f.waiting.delete(tx)
  for (const wake of f.wake) wake()
  f.wake.clear()
}
function store(tx: number, read: () => Data, write: () => Data) {
  return {
    execute: async (statement: SQL) => {
      const { params } = compile(statement)
      await lock(tx, `advisory:${params.join(':')}`, 'update')
      return []
    },
    select: (_fields?: Record<string, unknown>) => {
      let table: any
      let condition: SQL | undefined
      let joined = false
      let ordered = false
      let mode: Lock | undefined
      const rows = async () => {
        const name = table.aggregate ? 'aggregate' : getTableName(table)
        const params = condition ? compile(condition).params : []
        if (mode) await lock(tx, name, mode)
        const data = read()
        if (name === 'workspace') {
          if (joined && (data.base === 'missing' || !params.includes('kb'))) return []
          if (
            joined &&
            data.base === 'deleted' &&
            condition &&
            compile(condition).sql.includes('"knowledge_base"."deleted_at" is null')
          )
            return []
          return data.workspace
            ? [{ id: 'space', billingOwnerType: 'user', billingOwnerUserId: 'actor' }]
            : []
        }
        if (name === 'knowledge_base')
          return data.base === 'missing'
            ? []
            : [
                {
                  id: 'kb',
                  workspaceId: 'space',
                  deletedAt: data.base === 'deleted' ? new Date() : null,
                },
              ]
        if (name === 'user_stats') return [{ bytes: data.bytes }]
        if (name === 'workspace_file') return [{ bytes: 0 }]
        if (name === 'aggregate')
          return [{ bytes: data.workspace && data.base === 'live' && data.doc ? 10 : 0 }]
        if (name === 'pending_execution') {
          // Admission is under test; the downstream worker sees no dispatchable candidate.
          if (
            ordered ||
            !condition ||
            !compile(condition).sql.includes('"pending_execution"."id" =')
          )
            return []
          return data.queue.filter((row) => params.includes(row.id))
        }
        if (name === 'document') return data.doc ? [data.doc] : []
        throw new Error(`Unexpected select: ${name}`)
      }
      const query: any = {
        from: (value: unknown) => {
          table = value
          return query
        },
        innerJoin: () => {
          joined = true
          return query
        },
        where: (value: SQL) => {
          condition = value
          return query
        },
        orderBy: () => {
          ordered = true
          return query
        },
        limit: () => query,
        groupBy: () => query,
        as: () => ({ aggregate: true, bytes: sql`bytes` }),
        for: (value: Lock, options?: { of: unknown }) => {
          if (value === 'key share') {
            expect(table).toBe(workspace)
            expect(options?.of).toBe(workspace)
            expect(joined).toBe(true)
          }
          mode = value
          return query
        },
        execute: rows,
        then: (resolve: any, reject: any) => rows().then(resolve, reject),
      }
      return query
    },
    update: (table: Parameters<typeof getTableName>[0]) => ({
      set: (values: any) => ({
        where: (condition: SQL) => {
          const mutate = async () => {
            const name = getTableName(table)
            await lock(tx, name, 'update')
            const data = write()
            if (name === 'document') {
              const doc = data.doc
              const params = compile(condition).params
              expect(params.slice(0, 3)).toEqual(['doc', 'kb', 'failed'])
              if (
                !doc ||
                doc.processingStatus !== 'failed' ||
                doc.deletedAt ||
                data.queue.some((row) => row.executionType === 'document')
              )
                return []
              Object.assign(doc, values)
              return [{ id: doc.id }]
            }
            if (name === 'user_stats')
              data.bytes += Number(compile(values.storageUsedBytes).params[0])
            else if (name === 'knowledge_base') data.base = 'deleted'
            else throw new Error(`Unexpected update: ${name}`)
            return []
          }
          return {
            returning: mutate,
            then: (resolve: any, reject: any) => mutate().then(resolve, reject),
          }
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (row: Record<string, any>) => {
        expect(table).toBe(pendingExecution)
        const mutate = async () => {
          // PostgreSQL's immediate workspace FK check takes this compatible parent lock.
          await lock(tx, 'workspace', 'key share')
          if (f.failInsert) throw new Error('Queue insertion failed')
          const data = write()
          if (!data.workspace) throw new Error('Workspace foreign key violation')
          data.queue = [
            ...f.data.queue,
            ...data.queue.filter((item) => !f.data.queue.some((saved) => saved.id === item.id)),
          ]
          if (data.queue.some((item) => item.id === row.id)) return []
          data.queue.push({ ...row, updatedAt: new Date() })
          return [{ id: row.id }]
        }
        const query: any = {
          onConflictDoNothing: () => query,
          returning: mutate,
          then: (resolve: any, reject: any) => mutate().then(resolve, reject),
        }
        return query
      },
    }),
    delete: (table: Parameters<typeof getTableName>[0]) => ({
      where: () => {
        const mutate = async () => {
          const name = getTableName(table)
          await lock(tx, name, 'update')
          const data = write()
          if (name === 'pending_execution') data.queue = []
          if (name === 'document') {
            const row = data.doc
            data.doc = null
            return row ? [{ id: row.id }] : []
          }
          if (name === 'knowledge_base') data.base = 'missing'
          if (name === 'workspace') data.workspace = false
          return []
        }
        return {
          returning: mutate,
          then: (resolve: any, reject: any) => mutate().then(resolve, reject),
        }
      },
    }),
  }
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: {
    select: (...args: Parameters<ReturnType<typeof store>['select']>) =>
      store(
        0,
        () => f.data,
        () => {
          throw new Error('Global write')
        }
      ).select(...args),
    transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      const id = ++f.next
      let draft: Data | undefined
      try {
        const result = await run(
          store(
            id,
            () => draft ?? f.data,
            () => (draft ??= structuredClone(f.data))
          )
        )
        if (draft) f.data = draft
        f.events.push(`${id}:commit`)
        return result
      } finally {
        release(id)
      }
    },
  },
}))
vi.mock('@/lib/trigger/settings', () => ({
  getTriggerExecutionState: async () => ({ mode: f.mode }),
  TriggerExecutionUnavailableError: class extends Error {},
}))
vi.mock('@/lib/execution/execution-concurrency-limit', () => ({
  resolveServerExecutionBillingContext: async () =>
    f.enabled ? { scopeId: 'actor', scopeType: 'user', tier: {} } : null,
  resolveServerExecutionBillingTierForScope: async () => null,
}))
vi.mock('@/lib/execution/background-execution', () => ({
  dispatchBackgroundExecution: f.dispatch,
  backgroundTaskIds: {},
}))
vi.mock('@/lib/knowledge/documents/local-heartbeat', () => ({
  armLocalDocument: async () => 'nonce',
  disarmLocalDocument: f.disarm,
}))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({ processDocument: vi.fn() }))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: f.enabled }),
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

beforeEach(() => {
  f.data = {
    workspace: true,
    base: 'live',
    doc: { id: 'doc', knowledgeBaseId: 'kb', processingStatus: 'failed', deletedAt: null },
    queue: [],
    bytes: 10,
  }
  f.enabled = true
  f.mode = 'local'
  f.failInsert = false
  f.holders.clear()
  f.waiting.clear()
  f.wake.clear()
  f.events = []
  f.next = 0
  f.afterLock = async () => {}
  vi.clearAllMocks()
})
const retry = () =>
  enqueuePendingExecution({
    executionType: 'document',
    pendingExecutionId: 'document_processing:doc:retry',
    userId: 'actor',
    workspaceId: 'space',
    source: 'document_processing',
    payload: { knowledgeBaseId: 'kb', documentId: 'doc' },
    beforeEnqueue: (tx) => reserveDocumentRetry(tx, 'kb', 'doc'),
  })
const remove = (kind: string) =>
  withWorkspaceStorage(['space'], async (tx) => {
    // These are the shared deletion boundary and parent mutations used by the three callers.
    if (kind === 'base')
      await tx
        .update(knowledgeBase)
        .set({ deletedAt: new Date() })
        .where(eq(knowledgeBase.id, 'kb'))
    await deleteDocumentRecordsInTransaction(
      [{ id: 'doc', knowledgeBaseId: 'kb', fileUrl: 'data:text/plain,0123456789', fileSize: 10 }],
      tx
    )
    if (kind === 'workspace') {
      await tx.delete(knowledgeBase).where(eq(knowledgeBase.id, 'kb'))
      await tx.delete(workspace).where(eq(workspace.id, 'space'))
    }
  })
function pause(key: string, mode: Lock) {
  let resume!: () => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  const reached = vi.fn()
  f.afterLock = async (current, currentMode) => {
    if (key === current && mode === currentMode) {
      reached()
      await gate
    }
  }
  return { reached, resume }
}
const scenarios = ['local', 'trigger'].flatMap((mode) =>
  [true, false].flatMap((enabled) =>
    ['document', 'base', 'workspace'].flatMap((kind) =>
      ['deletion', 'retry'].map((first) => ({ mode, enabled, kind, first }))
    )
  )
)
it.each(scenarios)(
  'retry/delete completes: $mode, billing=$enabled, $kind, $first first',
  async ({ mode, enabled, kind, first }) => {
    f.mode = mode as typeof f.mode
    f.enabled = enabled
    const gate = pause(first === 'deletion' ? 'workspace' : 'document', 'update')
    const leading = (first === 'deletion' ? remove(kind) : retry()).catch((error) => error)
    await vi.waitFor(() => expect(gate.reached).toHaveBeenCalled())
    const following = (first === 'deletion' ? retry() : remove(kind)).catch((error) => error)
    try {
      await vi.waitFor(() =>
        expect(f.events.some((event) => event.startsWith('2:wait:workspace:'))).toBe(true)
      )
    } finally {
      gate.resume()
    }
    const [a, b] = await Promise.all([leading, following])
    expect(a).not.toBeInstanceOf(Error)
    expect(b).not.toBeInstanceOf(Error)
    expect(first === 'retry' ? a : b).toMatchObject({ inserted: first === 'retry' })
    expect(f.data.doc).toBeNull()
    expect(f.data.queue).toEqual([])
    expect(f.data.bytes).toBe(enabled ? 0 : 10)
  }
)

it('compatible queue FK admission progresses while retry waits for its billing-scope lock', async () => {
  f.mode = 'trigger'
  const gate = pause(`advisory:${PENDING_EXECUTION_LOCK_NAMESPACE}:actor`, 'update')
  const ordinary = db
    .transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${PENDING_EXECUTION_LOCK_NAMESPACE}, hashtext(${'actor'}))`
      )
      await tx.insert(pendingExecution).values({
        id: 'ordinary',
        executionType: 'workflow',
        source: 'manual',
        userId: 'actor',
        workspaceId: 'space',
        payload: {},
        billingScopeId: 'actor',
        billingScopeType: 'user',
      })
    })
    .catch((error) => error)
  await vi.waitFor(() => expect(gate.reached).toHaveBeenCalledOnce())
  const retried = retry().catch((error) => error)
  try {
    await vi.waitFor(() =>
      expect(f.events).toContain(`2:wait:advisory:${PENDING_EXECUTION_LOCK_NAMESPACE}:actor:update`)
    )
  } finally {
    gate.resume()
  }
  expect(await ordinary).not.toBeInstanceOf(Error)
  expect(await retried).toMatchObject({ inserted: true })
  expect(f.events).toContain('2:lock:workspace:key share')
  expect(f.events).toContain('1:lock:workspace:key share')
  expect(f.data.queue.map((row) => row.id).sort()).toEqual([
    'document_processing:doc:retry',
    'ordinary',
  ])
})

it.each([
  'workspace',
  'base',
  'deleted base',
  'document',
  'deleted document',
  'completed',
  'active attempt',
  'duplicate attempt',
])('missing parent or ineligible retry creates no work: %s', async (reason) => {
  if (reason === 'workspace') f.data.workspace = false
  if (reason === 'base') f.data.base = 'missing'
  if (reason === 'deleted base') f.data.base = 'deleted'
  if (reason === 'document') f.data.doc = null
  if (reason === 'deleted document') f.data.doc!.deletedAt = new Date()
  if (reason === 'completed') f.data.doc!.processingStatus = 'completed'
  if (reason.endsWith('attempt'))
    f.data.queue.push({
      id: reason === 'duplicate attempt' ? 'document_processing:doc:retry' : 'existing',
      executionType: 'document',
    })
  const before = structuredClone(f.data)
  expect(await retry()).toMatchObject({ inserted: false })
  expect(f.data).toEqual(before)
  expect(f.dispatch).not.toHaveBeenCalled()
})
it.each(['local', 'trigger'] as const)(
  'queue failure rolls back %s reservation without accounting changes',
  async (mode) => {
    f.mode = mode
    f.failInsert = true
    const before = structuredClone(f.data)
    await expect(retry()).rejects.toThrow('Queue insertion failed')
    expect(f.data).toEqual(before)
    expect(f.dispatch).not.toHaveBeenCalled()
  }
)
