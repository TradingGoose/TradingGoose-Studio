/** @vitest-environment node */
import { getTableName, type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { checkStorageQuota } from '@/lib/billing/storage/limits'
import { getAccountStorageBytes } from '@/lib/billing/storage/tracking'
import {
  bulkDocumentOperation,
  createDocumentRecords,
  deleteDocument,
} from '@/lib/knowledge/documents/service'
import { deleteSavedEntity } from '@/lib/yjs/server/entity-loaders'
import { createKnowledgeBase } from './service'

const f = vi.hoisted(() => ({
  workspaces: [] as any[],
  bases: [] as any[],
  docs: [] as any[],
  embeddings: [] as any[],
  queue: [] as any[],
  tags: [] as any[],
  objects: new Set<string>(),
  balances: {} as Record<string, number>,
  limits: {} as Record<string, number>,
  events: [] as string[],
  deltas: [] as number[],
  tail: Promise.resolve(),
  requests: 0,
  globalReads: 0,
  locked: false,
  enabled: true,
  fail: '',
  beforeBaseDelete: async () => {},
  beforeDocumentInsert: async () => {},
  store: {} as any,
  deleteFile: vi.fn(),
  logError: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: (...args: any[]) => {
      f.globalReads++
      return f.store.select(...args)
    },
    transaction: async (write: any) => {
      f.requests++
      const prior = f.tail
      let release!: () => void
      f.tail = new Promise<void>((resolve) => {
        release = resolve
      })
      await prior
      expect(f.locked).toBe(false)
      const snapshot = structuredClone({
        bases: f.bases,
        docs: f.docs,
        embeddings: f.embeddings,
        queue: f.queue,
        tags: f.tags,
        balances: f.balances,
        deltas: f.deltas,
      })
      f.locked = true
      f.events.push('begin')
      try {
        const result = await write(f.store)
        if (f.fail === 'commit') throw new Error('commit failed')
        f.events.push('commit')
        return result
      } catch (error) {
        Object.assign(f, snapshot)
        f.events.push('rollback')
        throw error
      } finally {
        f.locked = false
        f.events.push('release')
        release()
      }
    },
  },
}))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({ processDocument: vi.fn() }))
vi.mock('@/lib/uploads/core/storage-service', () => ({
  deleteFile: f.deleteFile,
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: f.logError, info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/permissions/utils', () => ({
  getUserEntityPermissions: async () => 'admin',
  checkWorkspaceAccess: async (_workspace: string, actor: string, tx: unknown) => {
    expect(actor).toBe('actor')
    expect(tx).toBe(f.store)
    expect(f.locked).toBe(true)
    return { canWrite: true }
  },
}))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => f.enabled,
  getBillingGateState: async (tx: unknown) => {
    expect(tx).toBe(f.store)
    expect(f.locked).toBe(true)
    return { billingEnabled: f.enabled }
  },
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: async ({ referenceId }: any) => ({
    tier: { storageLimitGb: f.limits[referenceId] / 1024 ** 3 },
  }),
}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  refreshEntityListSession: async () => {
    expect(f.locked).toBe(false)
    f.events.push('refresh')
  },
  runYjsDrainFencedTransaction: async (_target: unknown, write: any) => {
    f.events.push('fence')
    return (await import('@tradinggoose/db')).db.transaction(write)
  },
}))
const compile = (condition: SQL) => new PgDialect().sqlToQuery(condition)
const params = (condition: SQL) => compile(condition).params
const owner = (workspace: any) =>
  workspace.billingOwnerOrganizationId ?? workspace.billingOwnerUserId
function mockStore() {
  return {
    execute: async (condition: SQL) => {
      expect(f.locked).toBe(true)
      expect(params(condition)[0]).toBe(1904202618)
      f.events.push('list')
    },
    select: () => {
      let table: any
      let condition: SQL
      let locked = false
      let joined = false
      const q: any = {
        from: (value: any) => {
          table = value
          return q
        },
        innerJoin: () => {
          joined = true
          return q
        },
        where: (value: SQL) => {
          condition = value
          return q
        },
        orderBy: () => q,
        limit: () => q,
        groupBy: () => q,
        for: () => {
          locked = true
          return q
        },
        as: () => ({ storedDocuments: true, condition, bytes: sql`bytes` }),
        then: async (resolve: any, reject: any) => {
          try {
            const name = table.storedDocuments ? 'stored_documents' : getTableName(table)
            const values = condition ? params(condition) : []
            const text = condition ? compile(condition).sql : ''
            let rows: any[] = []
            if (name === 'workspace') {
              if (locked) {
                expect(f.locked).toBe(true)
                f.events.push('workspace')
              }
              rows = f.workspaces.filter((row) => values.includes(row.id))
            } else if (name === 'knowledge_base') {
              rows = f.bases.filter(
                (row) =>
                  values.includes(row.id) &&
                  (!text.includes('"knowledge_base"."deleted_at" is null') || !row.deletedAt) &&
                  (!text.includes('"knowledge_base"."workspace_id" =') ||
                    values.includes(row.workspaceId))
              )
            } else if (name === 'document') {
              rows = f.docs.filter((row) =>
                joined
                  ? values.includes(row.fileUrl) &&
                    !row.deletedAt &&
                    !f.bases.find((base) => base.id === row.knowledgeBaseId)?.deletedAt
                  : (!text.includes('"document"."id"') || values.includes(row.id)) &&
                    (!text.includes('"document"."knowledge_base_id"') ||
                      values.includes(row.knowledgeBaseId)) &&
                    (!text.includes('"document"."deleted_at" is null') || !row.deletedAt)
              )
            } else if (name === 'knowledge_base_tag_definitions') {
              rows = f.tags.filter((row) => values.includes(row.knowledgeBaseId))
            } else if (name === 'organization' || name === 'user_stats') {
              if (locked) {
                expect(f.locked).toBe(true)
                f.events.push('account')
              }
              rows = [{ bytes: f.balances[String(values[0])] }]
            } else if (name === 'workspace_file') rows = [{ bytes: 0 }]
            else if (name === 'stored_documents') {
              const account = String(params(table.condition)[1])
              const totals = new Map<string, number>()
              for (const doc of f.docs) {
                const base = f.bases.find((base) => base.id === doc.knowledgeBaseId)
                const workspace = f.workspaces.find((row) => row.id === base?.workspaceId)
                if (
                  !workspace ||
                  !base ||
                  base.deletedAt ||
                  doc.deletedAt ||
                  owner(workspace) !== account
                )
                  continue
                if (!doc.fileUrl.startsWith('data:') && !doc.fileUrl.includes('/api/files/serve/'))
                  continue
                const key = doc.fileUrl.startsWith('data:') ? doc.id : doc.fileUrl
                totals.set(key, Math.max(totals.get(key) ?? 0, doc.fileSize))
              }
              rows = [{ bytes: [...totals.values()].reduce((a, b) => a + b, 0) }]
            } else throw new Error(`Unexpected read ${name}`)
            return resolve(rows.map((row) => ({ ...row })))
          } catch (error) {
            return reject(error)
          }
        },
      }
      return q
    },
    insert: (table: any) => ({
      values: async (input: any) => {
        expect(f.locked).toBe(true)
        const name = getTableName(table)
        if (name === 'document') await f.beforeDocumentInsert()
        const rows = Array.isArray(input) ? input : [input]
        if (name === 'knowledge_base') f.bases.push(...rows)
        else if (name === 'document') f.docs.push(...rows)
        else if (name === 'knowledge_base_tag_definitions') f.tags.push(...rows)
        else throw new Error(`Unexpected insert ${name}`)
        f.events.push(`insert:${name}`)
      },
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: (condition: SQL) => {
          const write = async () => {
            expect(f.locked).toBe(true)
            const name = getTableName(table)
            if (name === 'knowledge_base') {
              await f.beforeBaseDelete()
              const ids = params(condition)
              const base = f.bases.find(
                (base) => ids.includes(base.id) && ids.includes(base.workspaceId) && !base.deletedAt
              )
              if (!base) return []
              Object.assign(base, values)
              f.events.push('base-delete')
              return [{ ...base }]
            }
            expect(['user_stats', 'organization']).toContain(name)
            if (f.fail === 'account') throw new Error('account failed')
            const delta = Number(params(values.storageUsedBytes)[0])
            f.balances[String(params(condition)[0])] += delta
            f.deltas.push(delta)
            f.events.push('account-delta')
            return []
          }
          return {
            then: (resolve: any, reject: any) => write().then(resolve, reject),
            returning: write,
          }
        },
      }),
    }),
    delete: (table: any) => ({
      where: (condition: SQL) => {
        const write = async () => {
          expect(f.locked).toBe(true)
          const name = getTableName(table)
          const ids = params(condition)
          if (f.fail === name) throw new Error(`${name} failed`)
          f.events.push(`delete:${name}`)
          if (name === 'pending_execution') {
            expect(ids[0]).toBe('document')
            f.queue = f.queue.filter(
              (row) =>
                row.executionType !== 'document' || !row.id.startsWith(String(ids[1]).slice(0, -1))
            )
            return []
          }
          if (name === 'embedding') {
            f.embeddings = f.embeddings.filter((row) => !ids.includes(row.documentId))
            return []
          }
          expect(name).toBe('document')
          const removed = f.docs.filter((row) => ids.includes(row.id))
          f.docs = f.docs.filter((row) => !ids.includes(row.id))
          return removed.map((row) => ({ id: row.id }))
        }
        return {
          then: (resolve: any, reject: any) => write().then(resolve, reject),
          returning: write,
        }
      },
    }),
  }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
const inline = {
  filename: 'hello.txt',
  fileUrl: 'data:text/plain;base64,aGVsbG8=',
  fileSize: 5,
  mimeType: 'text/plain',
}
const url = (name: string) => `/api/files/serve/vercel/ws%2Fkb%2F${name}.txt?context=knowledge-base`
async function createBase() {
  return createKnowledgeBase(
    {
      userId: 'actor',
      workspaceId: 'ws',
      name: 'Test',
      embeddingModel: 'openai/text-embedding-3-small',
      embeddingDimension: 1536,
      chunkingConfig: { maxSize: 1024, minSize: 1, overlap: 200 },
    },
    'request'
  )
}
function seedBase() {
  f.bases = [{ id: 'kb', workspaceId: 'ws', deletedAt: null }]
  f.docs = [{ ...inline, id: 'doc', knowledgeBaseId: 'kb', fileUrl: url('owned') }]
  f.embeddings = [{ id: 'embedding', documentId: 'doc', knowledgeBaseId: 'kb' }]
  f.queue = [
    { id: 'document_processing:doc:request', executionType: 'document', status: 'pending' },
  ]
  f.objects.add('ws/kb/owned.txt')
  f.balances.actor = 5
}
beforeEach(() => {
  vi.clearAllMocks()
  f.workspaces = ['ws', 'other-ws'].map((id) => ({
    id,
    ownerId: 'actor',
    billingOwnerType: 'user',
    billingOwnerUserId: 'actor',
    billingOwnerOrganizationId: null,
  }))
  f.bases = []
  f.docs = []
  f.embeddings = []
  f.queue = []
  f.tags = []
  f.objects = new Set()
  f.balances = { actor: 0, team: 0 }
  f.limits = { actor: 100, team: 100 }
  f.events = []
  f.deltas = []
  f.tail = Promise.resolve()
  f.requests = 0
  f.globalReads = 0
  f.locked = false
  f.enabled = true
  f.fail = ''
  f.beforeBaseDelete = async () => {}
  f.beforeDocumentInsert = async () => {}
  f.store = mockStore()
  f.deleteFile.mockImplementation(async ({ key, context }) => {
    expect(f.locked).toBe(false)
    expect(context).toBe('knowledge-base')
    f.events.push('provider')
    f.objects.delete(key)
  })
})

it('L10.1 three actual five-byte inline upload/delete cycles purge content as quota is restored', async () => {
  f.limits.actor = 5
  for (let i = 0; i < 3; i++) {
    const base = await createBase()
    await createDocumentRecords([inline], base.id, 'request', 'actor')
    expect(f.balances.actor).toBe(5)
    expect((await checkStorageQuota('actor', 1, 'ws')).allowed).toBe(false)
    await expect(deleteSavedEntity('knowledge_base', base.id, 'ws')).resolves.toBe(true)
    expect(f.balances.actor).toBe(0)
    expect(f.docs).toEqual([])
    expect((await checkStorageQuota('actor', 5, 'ws')).allowed).toBe(true)
  }
  expect(f.bases).toHaveLength(3)
  expect(f.bases.every((base) => base.deletedAt)).toBe(true)
  expect(await getAccountStorageBytes(f.store, { type: 'user', userId: 'actor' })).toBe(0)
  expect(f.deleteFile).not.toHaveBeenCalled()
})

it.each(
  [true, false].flatMap((enabled) =>
    ['user', 'organization'].map((ownerType) => ({ enabled, ownerType }))
  )
)(
  'L10.2 purges dependent rows and only unreferenced files (billing=$enabled, owner=$ownerType)',
  async ({ enabled, ownerType }) => {
    f.enabled = enabled
    if (ownerType === 'organization')
      f.workspaces.forEach((row) =>
        Object.assign(row, {
          billingOwnerType: 'organization',
          billingOwnerUserId: null,
          billingOwnerOrganizationId: 'team',
        })
      )
    const account = ownerType === 'user' ? 'actor' : 'team'
    f.bases = [
      { id: 'kb', workspaceId: 'ws' },
      { id: 'other', workspaceId: 'other-ws' },
    ]
    f.docs = [
      { id: 'one', knowledgeBaseId: 'kb', fileUrl: url('owned'), fileSize: 7 },
      { id: 'two', knowledgeBaseId: 'kb', fileUrl: url('owned'), fileSize: 7 },
      { id: 'shared', knowledgeBaseId: 'kb', fileUrl: url('shared'), fileSize: 11 },
      {
        id: 'inline',
        knowledgeBaseId: 'kb',
        fileUrl: 'data:text/plain,/api/files/serve/inline-content',
        fileSize: 5,
      },
      {
        id: 'external',
        knowledgeBaseId: 'kb',
        fileUrl: 'https://example.com/external.txt',
        fileSize: 9,
      },
      { id: 'other-shared', knowledgeBaseId: 'other', fileUrl: url('shared'), fileSize: 11 },
      { id: 'other-owned', knowledgeBaseId: 'other', fileUrl: url('other'), fileSize: 13 },
    ]
    f.embeddings = f.docs.map((doc) => ({
      id: `embedding:${doc.id}`,
      documentId: doc.id,
      knowledgeBaseId: doc.knowledgeBaseId,
    }))
    f.queue = f.docs.map((doc) => ({
      id: `document_processing:${doc.id}:request`,
      executionType: 'document',
      status: doc.id === 'one' ? 'processing' : 'pending',
    }))
    const unrelated = { id: 'document_processing:one:workflow', executionType: 'workflow' }
    f.queue.push(unrelated)
    f.objects = new Set(['ws/kb/owned.txt', 'ws/kb/shared.txt', 'ws/kb/other.txt'])
    f.balances[account] = 36
    await expect(deleteSavedEntity('knowledge_base', 'kb', 'ws')).resolves.toBe(true)
    expect(f.docs.map((doc) => doc.id)).toEqual(['other-shared', 'other-owned'])
    expect(f.embeddings.map((row) => row.documentId)).toEqual(['other-shared', 'other-owned'])
    expect(f.queue.map((row) => row.id)).toEqual([
      'document_processing:other-shared:request',
      'document_processing:other-owned:request',
      unrelated.id,
    ])
    expect(f.objects).toEqual(new Set(['ws/kb/shared.txt', 'ws/kb/other.txt']))
    expect(f.deleteFile).toHaveBeenCalledExactlyOnceWith({
      key: 'ws/kb/owned.txt',
      context: 'knowledge-base',
    })
    expect(f.balances[account]).toBe(enabled ? 24 : 36)
    expect(f.deltas).toEqual(enabled ? [-12] : [])
    expect(f.requests).toBe(1)
    expect(f.globalReads).toBe(1)
    expect(f.events.indexOf('workspace')).toBeLessThan(f.events.indexOf('list'))
    expect(f.events.lastIndexOf('delete:pending_execution')).toBeLessThan(
      f.events.indexOf('delete:embedding')
    )
    expect(f.events.indexOf('delete:embedding')).toBeLessThan(f.events.indexOf('delete:document'))
    expect(f.events.indexOf('commit')).toBeLessThan(f.events.indexOf('release'))
    expect(f.events.indexOf('release')).toBeLessThan(f.events.indexOf('provider'))
  }
)

it.each(['pending_execution', 'embedding', 'document', 'account', 'commit'])(
  'L10.3 %s failure rolls back base/dependent records and accounting without provider cleanup',
  async (failure) => {
    seedBase()
    const before = structuredClone({
      bases: f.bases,
      docs: f.docs,
      embeddings: f.embeddings,
      queue: f.queue,
      balances: f.balances,
    })
    f.fail = failure
    await expect(deleteSavedEntity('knowledge_base', 'kb', 'ws')).rejects.toThrow(
      `${failure} failed`
    )
    expect({
      bases: f.bases,
      docs: f.docs,
      embeddings: f.embeddings,
      queue: f.queue,
      balances: f.balances,
    }).toEqual(before)
    expect(f.deltas).toEqual([])
    expect(f.events).toContain('rollback')
    expect(f.events).not.toContain('refresh')
    expect(f.objects.has('ws/kb/owned.txt')).toBe(true)
    expect(f.deleteFile).not.toHaveBeenCalled()
  }
)

it('L10.4 actual best-effort provider cleanup logs failure after committed row/account removal', async () => {
  seedBase()
  f.deleteFile.mockImplementationOnce(async () => {
    expect(f.locked).toBe(false)
    expect(f.docs).toEqual([])
    expect(f.balances.actor).toBe(0)
    throw new Error('Cleanup failed')
  })
  await expect(deleteSavedEntity('knowledge_base', 'kb', 'ws')).resolves.toBe(true)
  expect(f.queue).toEqual([])
  expect(f.embeddings).toEqual([])
  expect(f.deltas).toEqual([-5])
  expect(f.objects.has('ws/kb/owned.txt')).toBe(true)
  expect(f.logError).toHaveBeenCalledWith(
    expect.stringContaining('ws/kb/owned.txt'),
    expect.objectContaining({ message: 'Cleanup failed' })
  )
  expect(f.events.at(-1)).toBe('refresh')
})

it('L10.5 duplicate deletion while cleanup is pending cannot credit or purge twice', async () => {
  seedBase()
  const cleanup = deferred()
  const reached = deferred()
  f.deleteFile.mockImplementationOnce(async () => {
    expect(f.locked).toBe(false)
    reached.resolve()
    await cleanup.promise
  })
  const deleting = deleteSavedEntity('knowledge_base', 'kb', 'ws')
  await reached.promise
  await expect(deleteSavedEntity('knowledge_base', 'kb', 'ws')).resolves.toBe(false)
  expect(f.requests).toBe(1)
  expect(f.deltas).toEqual([-5])
  expect(f.docs).toEqual([])
  expect(f.deleteFile).toHaveBeenCalledOnce()
  cleanup.resolve()
  await expect(deleting).resolves.toBe(true)
})

it.each([true, false])(
  'L10.6 creation waiting behind deletion rejects the now-deleted base before tags (billing=%s)',
  async (enabled) => {
    f.enabled = enabled
    const base = await createBase()
    await createDocumentRecords([inline], base.id, 'request', 'actor')
    const reached = deferred()
    const proceed = deferred()
    f.beforeBaseDelete = async () => {
      reached.resolve()
      await proceed.promise
    }
    const deleting = deleteSavedEntity('knowledge_base', base.id, 'ws')
    await reached.promise
    const before = f.requests
    const creating = createDocumentRecords(
      [
        {
          ...inline,
          documentTagsData: JSON.stringify([
            { tagName: 'Department', fieldType: 'text', value: 'Research' },
          ]),
        },
      ],
      base.id,
      'late',
      'actor'
    )
    const rejected = expect(creating).rejects.toThrow('Knowledge base not found')
    await vi.waitFor(() => expect(f.requests).toBe(before + 1))
    expect(f.bases[0].deletedAt).toBeNull()
    proceed.resolve()
    await expect(deleting).resolves.toBe(true)
    await rejected
    expect(f.docs).toEqual([])
    expect(f.tags).toEqual([])
    expect(f.balances.actor).toBe(0)
    expect(f.events.filter((event) => event === 'rollback')).toHaveLength(1)
    expect(f.deleteFile).not.toHaveBeenCalled()
  }
)

it('L10.7 creation that holds the workspace first commits before deletion purges its new content', async () => {
  const base = await createBase()
  const reached = deferred()
  const proceed = deferred()
  f.beforeDocumentInsert = async () => {
    reached.resolve()
    await proceed.promise
  }
  const creating = createDocumentRecords([inline], base.id, 'request', 'actor')
  await reached.promise
  const before = f.requests
  const deleting = deleteSavedEntity('knowledge_base', base.id, 'ws')
  await vi.waitFor(() => expect(f.requests).toBe(before + 1))
  proceed.resolve()
  expect(await creating).toHaveLength(1)
  await expect(deleting).resolves.toBe(true)
  expect(f.docs).toEqual([])
  expect(f.deltas).toEqual([5, -5])
  expect(f.balances.actor).toBe(0)
})

it('L10.8 a wrong-workspace target does not start deletion or touch its data', async () => {
  seedBase()
  await expect(deleteSavedEntity('knowledge_base', 'kb', 'other-ws')).resolves.toBe(false)
  expect(f.requests).toBe(0)
  expect(f.docs).toHaveLength(1)
  expect(f.balances.actor).toBe(5)
  expect(f.deleteFile).not.toHaveBeenCalled()
})

it('L10.9 deleting an empty live base has no dependent or provider targets and no account delta', async () => {
  const base = await createBase()
  await expect(deleteSavedEntity('knowledge_base', base.id, 'ws')).resolves.toBe(true)
  expect(f.events.some((event) => event.startsWith('delete:'))).toBe(false)
  expect(f.deltas).toEqual([])
  expect(f.deleteFile).not.toHaveBeenCalled()
})

it.each(['single', 'bulk'])(
  'L10.10 existing %s document deletion shares one atomic cleanup and account delta',
  async (mode) => {
    seedBase()
    if (mode === 'single')
      await expect(deleteDocument('doc', 'request')).resolves.toMatchObject({ success: true })
    else
      await expect(
        bulkDocumentOperation('kb', 'delete', ['doc'], 'request')
      ).resolves.toMatchObject({
        success: true,
        successCount: 1,
        updatedDocuments: [{ id: 'doc', deletedAt: expect.any(Date) }],
      })
    expect(f.requests).toBe(1)
    expect(f.globalReads).toBe(2)
    expect(f.docs).toEqual([])
    expect(f.embeddings).toEqual([])
    expect(f.queue).toEqual([])
    expect(f.deltas).toEqual([-5])
    expect(f.bases[0].deletedAt).toBeNull()
    expect(f.deleteFile).toHaveBeenCalledExactlyOnceWith({
      key: 'ws/kb/owned.txt',
      context: 'knowledge-base',
    })
    expect(f.events.indexOf('release')).toBeLessThan(f.events.indexOf('provider'))
  }
)
