import { db } from '@tradinggoose/db'
import {
  document,
  embedding,
  pendingExecution,
  systemSettings,
  workspace,
} from '@tradinggoose/db/schema'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { TriggerExecutionBusyError, upsertSystemSettings } from '@/lib/system-settings/service'
import { runYjsRevocationTransaction } from '@/lib/yjs/server/revocation-fence'
import {
  failDocumentAttempt,
  failLockedDocument,
  recoverInterruptedDocuments,
  recoverInterruptedDocumentsOnRead,
  reserveDocumentRetry,
  writeDocumentAttempt,
} from './claim'

const { transaction, remoteRows, remoteRecovery, cached, cache, locked } = vi.hoisted(() => ({
  transaction: vi.fn(),
  remoteRows: vi.fn(),
  remoteRecovery: vi.fn(),
  cached: vi.fn(),
  cache: vi.fn(),
  locked: vi.fn(),
}))
vi.mock('@/lib/cache/server-json-cache', () => ({
  readServerJsonCache: cached,
  writeServerJsonCache: cache,
}))
vi.mock('@/lib/redis', () => ({ acquireLock: locked }))
vi.mock('@/lib/execution/pending-execution', () => ({
  recoverTriggerDocumentOwners: remoteRecovery,
}))
vi.mock('@tradinggoose/db', () => ({
  db: { transaction, select: () => ({ from: () => ({ where: remoteRows }) }) },
}))

const { access, closeout } = vi.hoisted(() => ({ access: vi.fn(), closeout: vi.fn() }))
vi.mock('@/lib/permissions/utils', () => ({ getWorkspacePermission: access }))
vi.mock('@/lib/billing/threshold-billing', () => ({ checkAndBillOverageThreshold: closeout }))

const selection = {
  from: vi.fn().mockReturnThis(),
  innerJoin: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  limit: vi.fn().mockReturnThis(),
  orderBy: vi.fn().mockReturnThis(),
  for: vi.fn(),
}
const mutation = {
  set: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  returning: vi.fn(),
}
const tx = {
  execute: vi.fn().mockResolvedValue([]),
  select: () => selection,
  update: vi.fn(() => mutation),
  delete: vi.fn(() => mutation),
}
const payload = {
  documentId: 'doc',
  knowledgeBaseId: 'kb',
  workspaceId: 'space',
  userId: 'actor',
  requestId: 'request',
  docData: { filename: 'doc.txt', fileUrl: '/doc.txt', fileSize: 4, mimeType: 'text/plain' },
  processingOptions: { chunkSize: 512, minCharactersPerChunk: 24, chunkOverlap: 100 },
}
const id = 'document_processing:doc:request'
const marker = { id, payload, workspaceId: payload.workspaceId, userId: payload.userId }
const doc = { id: payload.documentId, processingStatus: 'processing' }
const dialect = new PgDialect()
beforeEach(() => {
  vi.clearAllMocks()
  access.mockResolvedValue('write')
  remoteRows.mockReset().mockResolvedValue([])
  remoteRecovery.mockReset().mockResolvedValue(0)
  cached.mockReset().mockResolvedValue(null)
  cache.mockReset().mockResolvedValue(undefined)
  locked.mockReset().mockResolvedValue(true)
  selection.for.mockReset().mockResolvedValue([])
  mutation.returning.mockReset().mockResolvedValue([{ id }])
  transaction.mockReset().mockImplementation((write) => write(tx))
})

it('returns saved state when optional Redis read coordination fails', async () => {
  locked.mockRejectedValueOnce(new Error('Redis unavailable'))
  await expect(recoverInterruptedDocumentsOnRead('redis-failure')).resolves.toBe(0)
  expect(remoteRows).not.toHaveBeenCalled()
  expect(remoteRecovery).not.toHaveBeenCalled()
})

it('atomically fails an expired queued document before reserving its retry', async () => {
  selection.for
    .mockResolvedValueOnce([{ ...doc, processingStatus: 'pending' }])
    .mockResolvedValueOnce([{ id: 'space' }])
  await db.transaction(async (store) => {
    await failLockedDocument(store, marker as Parameters<typeof failLockedDocument>[1], 'Expired')
    expect(mutation.set).toHaveBeenCalledWith(
      expect.objectContaining({ processingStatus: 'failed', processingError: 'Expired' })
    )
    expect(tx.delete.mock.calls).toEqual([[embedding], [pendingExecution]])
    await expect(
      reserveDocumentRetry(store, payload.knowledgeBaseId, payload.documentId)
    ).resolves.toBe(true)
  })
  const reservation = dialect.sqlToQuery(mutation.where.mock.lastCall![0] as SQL)
  expect(reservation.params).toContain('failed')
  expect(reservation.sql).toContain('not exists')
})

it.each(['complete', 'failure', 'recovery', 'rollback'])(
  'closes admitted document usage only after committed %s retirement',
  async (stage) => {
    const billingContext = { actorUserId: 'actor', scopeId: 'original-team' }
    const saved = { ...marker, payload: { ...payload, billingContext } }
    let committed = false
    closeout.mockImplementation(async () => {
      expect(committed).toBe(true)
      expect(mutation.returning).toHaveBeenCalled()
    })
    transaction.mockImplementation(async (run) => {
      const result = await run(tx)
      if (stage === 'rollback') throw new Error('commit failed')
      committed = true
      return result
    })
    if (stage === 'complete') selection.for.mockResolvedValueOnce([{ id: 'space' }])
    selection.for.mockResolvedValueOnce([saved]).mockResolvedValueOnce([doc])
    const done =
      stage === 'complete'
        ? writeDocumentAttempt({ id }, payload, 'complete', async () => {})
        : stage === 'recovery'
          ? recoverInterruptedDocuments()
          : failDocumentAttempt({ id }, 'failed')
    if (stage === 'rollback') {
      await expect(done).rejects.toThrow('commit failed')
      expect(closeout).not.toHaveBeenCalled()
    } else {
      await done
      expect(closeout).toHaveBeenCalledExactlyOnceWith({ userId: 'actor', billingContext })
    }
  }
)

it('serializes closeouts and still recovers remote work on reads after a billing failure', async () => {
  const rows = ['first', 'second'].map((requestId) => ({
    ...marker,
    id: `document_processing:doc:${requestId}`,
    payload: { ...payload, requestId, billingContext: { actorUserId: 'actor' } },
  }))
  selection.for.mockResolvedValueOnce(rows)
  remoteRows.mockResolvedValueOnce([{ id: 'remote' }])
  remoteRecovery.mockResolvedValueOnce(1)
  let fail!: () => void
  const first = new Promise<void>((_, reject) => {
    fail = () => reject(new Error('billing pending'))
  })
  closeout.mockReturnValueOnce(first).mockResolvedValueOnce(undefined)
  const read = recoverInterruptedDocumentsOnRead('kb')
  await vi.waitFor(() => expect(closeout).toHaveBeenCalled())
  fail()
  expect(closeout).toHaveBeenCalledOnce()
  await expect(read).resolves.toBe(3)
  expect(closeout).toHaveBeenCalledTimes(2)
})

it('batches synchronous remote recovery for Retry and mode changes', async () => {
  const rows = [{ id: 'first' }, { id: 'second' }]
  remoteRows.mockResolvedValueOnce(rows)
  remoteRecovery.mockResolvedValueOnce(2)
  await expect(recoverInterruptedDocuments('kb')).resolves.toBe(2)
  expect(remoteRecovery).toHaveBeenCalledExactlyOnceWith(rows)
  expect(cached).not.toHaveBeenCalled()
})

it.each(['success', 'failure'])(
  'shares a held recovery %s across list and detail reads',
  async (outcome) => {
    const rows = [{ id: 'processing' }]
    remoteRows.mockResolvedValue(rows)
    const error = new Error('Document cleanup failed')
    let finish!: () => void
    remoteRecovery.mockReturnValueOnce(
      new Promise<number>((resolve, reject) => {
        finish = () => (outcome === 'success' ? resolve(1) : reject(error))
      })
    )
    const settled = vi.fn()
    const observe = (documentId?: string) =>
      recoverInterruptedDocumentsOnRead('kb', documentId).finally(settled)
    const first = observe('doc')
    await vi.waitFor(() => expect(remoteRecovery).toHaveBeenCalledOnce())
    const results = Promise.allSettled([first, observe()])
    try {
      await transaction.mock.results[1].value
      expect(settled).not.toHaveBeenCalled()
      expect(remoteRecovery).toHaveBeenCalledExactlyOnceWith(rows)
      expect(locked).toHaveBeenCalledOnce()
      expect(cache).toHaveBeenCalledWith(expect.any(String), true, 30)
      expect(dialect.sqlToQuery(remoteRows.mock.calls[0][0]).params).not.toContain('doc')
    } finally {
      finish()
    }
    for (const result of await results) {
      if (outcome === 'failure') expect(result.status === 'rejected' && result.reason).toBe(error)
      else expect(result).toEqual({ status: 'fulfilled', value: 1 })
    }
  }
)

it.each(['cached', 'another instance'])('keeps read recovery bounded when %s', async (caseName) => {
  if (caseName === 'cached') cached.mockResolvedValueOnce(true)
  if (caseName === 'another instance') locked.mockResolvedValueOnce(false)
  await expect(recoverInterruptedDocumentsOnRead('kb')).resolves.toBe(0)
  expect(remoteRecovery).not.toHaveBeenCalled()
  await expect(recoverInterruptedDocuments('kb', 'doc')).resolves.toBe(0)
})

it.each(['vectors', 'retirement'])(
  'exposes actual %s cleanup rejection on reads',
  async (phase) => {
    const error = new Error('Cleanup failed')
    remoteRows.mockResolvedValueOnce([marker])
    selection.for
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([marker])
      .mockResolvedValueOnce([doc])
    remoteRecovery.mockImplementationOnce(async () =>
      Number(await failDocumentAttempt({ id }, 'Interrupted'))
    )
    if (phase === 'vectors')
      mutation.where.mockReturnValueOnce(mutation).mockRejectedValueOnce(error)
    else mutation.returning.mockRejectedValueOnce(error)
    await expect(recoverInterruptedDocumentsOnRead(`cleanup-${phase}`)).rejects.toBe(error)
    expect(tx.delete.mock.calls).toEqual(
      phase === 'retirement' ? [[embedding], [pendingExecution]] : [[embedding]]
    )
  }
)

it('exposes the failed document owner read, shares its cooldown and retries after expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  let expiresAt = 0
  cached.mockImplementation(async () => (Date.now() < expiresAt ? true : null))
  cache.mockImplementation(async (_key, _value, seconds) => {
    expiresAt = Date.now() + seconds * 1000
  })
  const error = new Error('Document owner SELECT failed')
  remoteRows.mockRejectedValueOnce(error).mockResolvedValueOnce([{ id: 'retry' }])
  try {
    await expect(recoverInterruptedDocumentsOnRead('failed-read')).rejects.toBe(error)
    await expect(recoverInterruptedDocumentsOnRead('failed-read', 'doc')).resolves.toBe(0)
    expect(remoteRows).toHaveBeenCalledOnce()
    vi.setSystemTime(Date.now() + 30_001)
    await recoverInterruptedDocumentsOnRead('failed-read')
    expect(remoteRows).toHaveBeenCalledTimes(2)
    expect(remoteRecovery).toHaveBeenCalledExactlyOnceWith([{ id: 'retry' }])
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['local', 'batch', 'nonce'],
  ['trigger', 'batch', undefined],
  ['local', 'complete', 'nonce'],
  ['trigger', 'complete', undefined],
] as const)(
  'waits for revocation before the %s %s write and retires only on completion',
  async (_mode, stage, localDocumentNonce) => {
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    tx.execute.mockReturnValueOnce(wait.then(() => []))
    selection.for
      .mockResolvedValueOnce([{ id: 'space' }])
      .mockResolvedValueOnce([marker])
      .mockResolvedValueOnce([doc])
    const write = vi.fn(async () => {
      expect(tx.delete).not.toHaveBeenCalled()
    })
    const result = writeDocumentAttempt({ id, localDocumentNonce }, payload, stage, write)
    expect(selection.from).not.toHaveBeenCalled()
    expect(access).not.toHaveBeenCalled()
    release()
    await expect(result).resolves.toBe(true)
    const owner = dialect.sqlToQuery(selection.where.mock.calls[1][0] as SQL)
    expect(owner.sql).toContain('"pending_execution"."id" = $4')
    expect(owner.params).toContain(id)
    expect(owner.params).toContain('local')
    if (localDocumentNonce) {
      expect(owner.params).toContain(localDocumentNonce)
      expect(owner.sql).toContain("->>'localDocumentNonce' = $6")
      expect(owner.sql).toContain("interval '90 seconds'")
    } else {
      expect(owner.sql).toContain('<>')
    }
    expect(dialect.sqlToQuery(tx.execute.mock.calls[0][0]).params).toContain('workspace:space')
    expect(tx.execute).toHaveBeenCalledBefore(selection.for)
    expect(selection.for).toHaveBeenCalledBefore(access)
    expect(selection.for.mock.calls).toEqual([['share', { of: workspace }], ['update'], ['update']])
    expect(write).toHaveBeenCalledExactlyOnceWith(tx, doc)
    expect(tx.delete.mock.calls).toEqual(stage === 'complete' ? [[pendingExecution]] : [])
  }
)

it('recovers only expired local claims for the requested document and skips locked owners', async () => {
  selection.for.mockResolvedValueOnce([marker]).mockResolvedValueOnce([doc])
  await expect(recoverInterruptedDocuments('kb', 'doc')).resolves.toBe(1)
  const scope = dialect.sqlToQuery(selection.where.mock.calls[0][0])
  expect(scope.params).toEqual([
    'document',
    'processing',
    'document_processing',
    'kb',
    'doc',
    'local',
  ])
  expect(scope.sql).toMatch(/updated_at" <= .*interval '90 seconds'/s)
  expect(selection.for).toHaveBeenCalledWith('update', { skipLocked: true })
  expect(tx.update).toHaveBeenCalledExactlyOnceWith(document)
  expect(mutation.set).toHaveBeenCalledWith(expect.objectContaining({ processingStatus: 'failed' }))
  expect(tx.delete.mock.calls).toEqual([[embedding], [pendingExecution]])
  await expect(recoverInterruptedDocuments('kb', 'doc')).resolves.toBe(0)
})

it('waits for interrupted document cleanup to commit before other work blocks a mode switch', async () => {
  const owners = new Set([id, 'unrelated-work'])
  const partialVectors = new Set([doc.id])
  let status = doc.processingStatus
  let release!: () => void
  const commit = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
  )
  const lockMode = vi.fn()
  selection.for.mockResolvedValueOnce([marker]).mockResolvedValueOnce([doc])
  transaction
    .mockImplementationOnce(async (run) => {
      const recovered = await run(tx)
      expect(recovered).toHaveLength(1)
      expect(tx.update).toHaveBeenCalledExactlyOnceWith(document)
      expect(tx.delete.mock.calls).toEqual([[embedding], [pendingExecution]])
      const ids = mutation.where.mock.calls.map(([scope]) => dialect.sqlToQuery(scope).params[0])
      expect(ids).toEqual([doc.id, doc.id, id])
      await commit()
      status = mutation.set.mock.calls[0][0].processingStatus
      partialVectors.delete(String(ids[1]))
      owners.delete(String(ids[2]))
      return recovered
    })
    .mockImplementationOnce((run) =>
      run({
        execute: lockMode,
        select: () => ({
          from: (table: unknown) => {
            if (table === systemSettings) return { where: () => ({ limit: () => [] }) }
            expect(table).toBe(pendingExecution)
            expect([...owners]).toEqual(['unrelated-work'])
            return { limit: () => [...owners].map((id) => ({ id })) }
          },
        }),
      })
    )

  const outcome = upsertSystemSettings({ triggerDevEnabled: true }).catch((error) => error)
  await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce())
  expect(transaction).toHaveBeenCalledOnce()
  expect(lockMode).not.toHaveBeenCalled()
  expect([status, [...partialVectors], [...owners]]).toEqual([
    'processing',
    ['doc'],
    [id, 'unrelated-work'],
  ])
  release()
  await expect(outcome).resolves.toBeInstanceOf(TriggerExecutionBusyError)
  expect(lockMode).toHaveBeenCalledOnce()
  expect([status, [...partialVectors], [...owners]]).toEqual(['failed', [], ['unrelated-work']])
})

it.each(['completed', 'wrong owner'])(
  'keeps document data when retiring a %s attempt',
  async (kind) => {
    selection.for.mockResolvedValueOnce([
      kind === 'completed' ? marker : { ...marker, userId: 'another-user' },
    ])
    if (kind === 'completed')
      selection.for.mockResolvedValueOnce([{ ...doc, processingStatus: 'completed' }])
    await expect(failDocumentAttempt({ id }, 'late failure')).resolves.toBe(true)
    expect(tx.update).not.toHaveBeenCalled()
    expect(tx.delete).toHaveBeenCalledExactlyOnceWith(pendingExecution)
  }
)

it.each([
  ['local', 'first-nonce'],
  ['trigger', undefined],
] as const)(
  'rolls back failed %s retirement and fences the predecessor after Retry',
  async (_mode, nonce) => {
    const first = {
      ...marker,
      executionType: 'document',
      source: 'document_processing',
      status: 'processing' as const,
      billingScopeId: payload.userId,
      billingScopeType: nonce ? 'local' : 'user',
      payload: { ...payload, localDocumentNonce: nonce as string | undefined },
    }
    const next = {
      ...first,
      id: 'document_processing:doc:retry',
      payload: { ...payload, requestId: 'retry', localDocumentNonce: nonce && 'second-nonce' },
    }
    const initial = { status: 'processing', vectors: ['partial'], owner: first }
    let visible: { status: string; vectors: string[]; owner: typeof first | null } =
      structuredClone(initial)
    let release!: (allow: boolean) => void
    const retire = vi.fn(async (_draft: typeof visible) => true)
    const holdRetirement = () =>
      new Promise<boolean>((resolve) => {
        release = resolve
      })
    retire.mockImplementationOnce(holdRetirement)

    // Each callback sees committed rows. Its staged writes become visible together on success.
    transaction.mockImplementation(async (run) => {
      const draft = structuredClone(visible)
      const result = await run({
        execute: tx.execute,
        select: () => ({
          from: (table: unknown) => {
            if (table === workspace) {
              let retry = false
              const parent = {
                innerJoin: () => {
                  retry = true
                  return parent
                },
                where: () => parent,
                limit: () => parent,
                for: (lock: string, options: { of: unknown }) => {
                  expect(lock).toBe(retry ? 'key share' : 'share')
                  expect(options.of).toBe(workspace)
                  return [{ id: 'space' }]
                },
              }
              return parent
            }
            return {
              where: (scope: SQL) => ({
                for: (lock: string) => {
                  expect(lock).toBe('update')
                  if (table === document) return [{ ...doc, processingStatus: draft.status }]
                  expect(table).toBe(pendingExecution)
                  const { params } = dialect.sqlToQuery(scope)
                  const owner = draft.owner
                  return owner &&
                    params.includes(owner.id) &&
                    (!owner.payload.localDocumentNonce ||
                      params.includes(owner.payload.localDocumentNonce))
                    ? [owner]
                    : []
                },
              }),
            }
          },
        }),
        update: (table: unknown) => ({
          set: ({ processingStatus }: { processingStatus: string }) => ({
            where: (scope: SQL) => {
              expect(table).toBe(document)
              const query = dialect.sqlToQuery(scope)
              if (processingStatus === 'failed') {
                expect(query.params).toEqual([doc.id])
                draft.status = processingStatus
                return
              }
              expect(processingStatus).toBe('pending')
              expect(query.sql).toContain('not exists')
              expect(query.sql).toContain('"execution_type" = \'document\'')
              expect(query.params).toEqual([
                'doc',
                'kb',
                'failed',
                'pending',
                'processing',
                'kb',
                'doc',
              ])
              return {
                returning: () => {
                  if (draft.status !== 'failed' || draft.owner) return []
                  draft.status = processingStatus
                  return [{ id: doc.id }]
                },
              }
            },
          }),
        }),
        delete: (table: unknown) => ({
          where: (scope: SQL) => {
            const { params } = dialect.sqlToQuery(scope)
            if (table === embedding) {
              expect(params).toEqual([doc.id])
              draft.vectors = []
              return
            }
            expect(table).toBe(pendingExecution)
            expect(params).toEqual([draft.owner?.id])
            return {
              returning: async () => {
                if (!(await retire(structuredClone(draft)))) return []
                draft.owner = null
                return [{ id: params[0] }]
              },
            }
          },
        }),
        insert: (table: unknown) => ({
          values: (owner: typeof first) => {
            expect(table).toBe(pendingExecution)
            draft.owner = owner
          },
        }),
      })
      visible = draft
      return result
    })

    const predecessor = { id, localDocumentNonce: nonce }
    const cleanup = () => failDocumentAttempt(predecessor, 'interrupted')
    const retry = () => db.transaction((store) => reserveDocumentRetry(store, 'kb', doc.id))
    const rejected = expect(cleanup()).rejects.toThrow('Document attempt retirement failed')
    await vi.waitFor(() => expect(retire).toHaveBeenCalledOnce())
    expect(retire).toHaveBeenCalledWith({ status: 'failed', vectors: [], owner: first })
    expect(visible).toEqual(initial)
    await expect(retry()).resolves.toBe(false)
    release(false)
    await rejected
    expect(transaction.mock.settledResults[0]?.type).toBe('rejected')
    expect(visible).toEqual(initial)

    // A metadata edit can mark the document failed while its owner still holds the partial vectors.
    visible.status = 'failed'
    retire.mockImplementationOnce(holdRetirement)
    const cleaning = cleanup()
    await vi.waitFor(() => expect(retire).toHaveBeenCalledTimes(2))
    await expect(retry()).resolves.toBe(false)
    expect(visible).toEqual({ ...initial, status: 'failed' })
    release(true)
    await expect(cleaning).resolves.toBe(true)
    expect(visible).toEqual({ status: 'failed', vectors: [], owner: null })
    await db.transaction(async (store) => {
      expect(await reserveDocumentRetry(store, 'kb', doc.id)).toBe(true)
      await store.insert(pendingExecution).values(next)
    })
    expect(visible).toEqual({ status: 'pending', vectors: [], owner: next })
    visible.status = 'processing'
    visible.vectors.push('replacement')
    await expect(cleanup()).resolves.toBe(false)
    const write = vi.fn()
    for (const stage of ['prepare', 'batch', 'complete'] as const)
      await expect(writeDocumentAttempt(predecessor, payload, stage, write)).rejects.toThrow(
        'no longer active'
      )
    expect(write).not.toHaveBeenCalled()
    expect(visible).toEqual({ status: 'processing', vectors: ['replacement'], owner: next })
    await expect(
      writeDocumentAttempt(
        { id: next.id, localDocumentNonce: next.payload.localDocumentNonce },
        next.payload,
        'complete',
        write
      )
    ).resolves.toBe(true)
    expect(write).toHaveBeenCalledOnce()
  }
)

it('holds the team revocation fence while waiting for the attempt row', async () => {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  selection.for
    .mockResolvedValueOnce([{ id: 'space' }])
    .mockReturnValueOnce(wait.then(() => [marker]))
    .mockResolvedValueOnce([doc])
  const writer = writeDocumentAttempt({ id }, payload, 'batch', vi.fn())
  await vi.waitFor(() => expect(selection.from).toHaveBeenCalledWith(pendingExecution))
  const shared = dialect.sqlToQuery(tx.execute.mock.calls[0][0])
  expect(shared.sql).toContain('pg_advisory_xact_lock_shared')
  const execute = vi.fn(async (statement: SQL) => {
    const request = dialect.sqlToQuery(statement)
    if (!request.sql.includes('pg_advisory_xact_lock(')) return
    expect(request.params).toEqual(shared.params)
    await writer
  })
  transaction.mockImplementationOnce((run) => run({ execute }))
  const drain = vi.fn()
  const revoke = runYjsRevocationTransaction({ workspaceIds: ['space'] }, drain, vi.fn())
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
  expect(drain).not.toHaveBeenCalled()
  release()
  await revoke
  expect(drain).toHaveBeenCalledOnce()
})

it.each(['prepare', 'batch', 'complete'] as const)(
  'refuses %s after actual write-access loss before touching an attempt',
  async (stage) => {
    selection.for.mockResolvedValueOnce([{ id: 'space' }])
    tx.execute.mockImplementationOnce(async () => {
      access.mockResolvedValueOnce('read')
      return []
    })
    const write = vi.fn()
    await expect(writeDocumentAttempt({ id }, payload, stage, write)).rejects.toThrow(
      'current workspace write access'
    )
    expect(selection.from).toHaveBeenCalledExactlyOnceWith(workspace)
    expect(write).not.toHaveBeenCalled()
    expect(tx.delete).not.toHaveBeenCalled()
  }
)
