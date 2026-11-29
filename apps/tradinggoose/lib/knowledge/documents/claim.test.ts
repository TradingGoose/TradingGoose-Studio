import { db } from '@tradinggoose/db'
import { document, embedding, pendingExecution, systemSettings } from '@tradinggoose/db/schema'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { TriggerExecutionBusyError, upsertSystemSettings } from '@/lib/system-settings/service'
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

const selection = {
  from: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  orderBy: vi.fn().mockReturnThis(),
  for: vi.fn(),
}
const mutation = {
  set: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  returning: vi.fn(),
}
const tx = { select: () => selection, update: vi.fn(() => mutation), delete: vi.fn(() => mutation) }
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
  remoteRows.mockReset().mockResolvedValue([])
  remoteRecovery.mockReset().mockResolvedValue(0)
  cached.mockReset().mockResolvedValue(null)
  cache.mockReset().mockResolvedValue(undefined)
  locked.mockReset().mockResolvedValue(true)
  selection.for.mockReset().mockResolvedValue([])
  mutation.returning.mockReset().mockResolvedValue([{ id }])
  transaction.mockReset().mockImplementation((write) => write(tx))
})

it('exposes a remote-owner database read failure to the authorized caller', async () => {
  remoteRows.mockRejectedValueOnce(new Error('Document owner SELECT failed'))
  await expect(recoverInterruptedDocumentsOnRead('database-read')).rejects.toThrow(
    'Document owner SELECT failed'
  )
})

it('returns saved state when optional Redis read coordination fails', async () => {
  locked.mockRejectedValueOnce(new Error('Redis unavailable'))
  await expect(recoverInterruptedDocumentsOnRead('redis-failure')).resolves.toBe(0)
  expect(remoteRows).not.toHaveBeenCalled()
  expect(remoteRecovery).not.toHaveBeenCalled()
})

it('atomically fails an expired queued document before reserving its retry', async () => {
  selection.for.mockResolvedValueOnce([{ ...doc, processingStatus: 'pending' }])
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

it('batches synchronous remote recovery for Retry and mode changes', async () => {
  const rows = [{ id: 'first' }, { id: 'second' }]
  remoteRows.mockResolvedValueOnce(rows)
  remoteRecovery.mockResolvedValueOnce(2)
  await expect(recoverInterruptedDocuments('kb')).resolves.toBe(2)
  expect(remoteRecovery).toHaveBeenCalledExactlyOnceWith(rows)
  expect(cached).not.toHaveBeenCalled()
})

it('waits for the shared list/detail recovery before returning its result', async () => {
  const rows = [{ id: 'processing' }]
  remoteRows.mockResolvedValue(rows)
  let release!: () => void
  remoteRecovery.mockImplementationOnce(
    () =>
      new Promise<number>((resolve) => {
        release = () => resolve(1)
      })
  )
  const settled = vi.fn()
  const first = recoverInterruptedDocumentsOnRead('shared-read', 'doc').then((result) => {
    settled()
    return result
  })
  await vi.waitFor(() => expect(remoteRecovery).toHaveBeenCalledOnce())
  const second = recoverInterruptedDocumentsOnRead('shared-read').then((result) => {
    settled()
    return result
  })
  try {
    await transaction.mock.results[1].value
    expect(settled).not.toHaveBeenCalled()
    expect(remoteRecovery).toHaveBeenCalledExactlyOnceWith(rows)
    expect(locked).toHaveBeenCalledOnce()
    expect(cache).toHaveBeenCalledWith(expect.any(String), true, 30)
    expect(dialect.sqlToQuery(remoteRows.mock.calls[0][0]).params).not.toContain('doc')
  } finally {
    release()
  }
  await expect(Promise.all([first, second])).resolves.toEqual([1, 1])
})

it.each(['cached', 'another instance'])('keeps read recovery bounded when %s', async (caseName) => {
  if (caseName === 'cached') cached.mockResolvedValueOnce(true)
  if (caseName === 'another instance') locked.mockResolvedValueOnce(false)
  await expect(recoverInterruptedDocumentsOnRead('kb')).resolves.toBe(0)
  expect(remoteRecovery).not.toHaveBeenCalled()
  await expect(recoverInterruptedDocuments('kb', 'doc')).resolves.toBe(0)
})

it('propagates the shared recovery failure to every awaiting reader', async () => {
  const error = new Error('Document cleanup failed')
  let fail!: () => void
  remoteRows.mockResolvedValue([{ id: 'processing' }])
  remoteRecovery.mockImplementationOnce(
    () =>
      new Promise<number>((_resolve, reject) => {
        fail = () => reject(error)
      })
  )
  const first = expect(recoverInterruptedDocumentsOnRead('shared-failure', 'doc')).rejects.toBe(
    error
  )
  await vi.waitFor(() => expect(remoteRecovery).toHaveBeenCalledOnce())
  const second = expect(recoverInterruptedDocumentsOnRead('shared-failure')).rejects.toBe(error)
  try {
    await transaction.mock.results[1].value
    expect(locked).toHaveBeenCalledOnce()
  } finally {
    fail()
  }
  await Promise.all([first, second])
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

it('keeps failed read checks on a shared cooldown and retries after expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  let expiresAt = 0
  cached.mockImplementation(async () => (Date.now() < expiresAt ? true : null))
  cache.mockImplementation(async (_key, _value, seconds) => {
    expiresAt = Date.now() + seconds * 1000
  })
  remoteRows
    .mockRejectedValueOnce(new Error('queue read failed'))
    .mockResolvedValueOnce([{ id: 'retry' }])
  try {
    await expect(recoverInterruptedDocumentsOnRead('failed-read')).rejects.toThrow(
      'queue read failed'
    )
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
  ['local', 'nonce'],
  ['trigger', undefined],
] as const)(
  'requires the %s owner and retires it after its final write',
  async (_mode, localDocumentNonce) => {
    selection.for.mockResolvedValueOnce([marker]).mockResolvedValueOnce([doc])
    const write = vi.fn(async () => {
      expect(tx.delete).not.toHaveBeenCalled()
    })
    await expect(
      writeDocumentAttempt({ id, localDocumentNonce }, payload, 'complete', write)
    ).resolves.toBe(true)
    const owner = dialect.sqlToQuery(selection.where.mock.calls[0][0] as SQL)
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
    expect(selection.for.mock.calls).toEqual([['update'], ['update']])
    expect(write).toHaveBeenCalledExactlyOnceWith(tx, doc)
    expect(tx.delete).toHaveBeenCalledExactlyOnceWith(pendingExecution)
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
      expect(recovered).toBe(1)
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
        select: () => ({
          from: (table: unknown) => ({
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
          }),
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
