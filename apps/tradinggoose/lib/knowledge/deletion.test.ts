/** @vitest-environment node */

import { workspaceFile } from '@tradinggoose/db/schema'
import { getTableName, type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkStorageQuota } from '@/lib/billing/storage/limits'
import { getAccountStorageBytes, withWorkspaceStorage } from '@/lib/billing/storage/tracking'
import {
  bulkDocumentOperation,
  createDocumentRecords,
  deleteDocument,
} from '@/lib/knowledge/documents/service'
import { updateWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'
import { deleteSavedEntity } from '@/lib/yjs/server/entity-loaders'
import { DELETE } from '@/app/api/workspaces/[id]/route'
import { createKnowledgeBase } from './service'

const f = vi.hoisted(() => ({
  workspaces: [] as any[],
  files: [] as any[],
  permission: 'admin',
  transactionPermission: 'admin',
  active: false,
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
  aborted: false,
  enabled: true,
  fail: '',
  beforeBaseDelete: async () => {},
  beforeDocumentInsert: async () => {},
  store: {} as any,
  deleteFile: vi.fn(),
  logError: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => {
  const db = {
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
      const before = snapshot()
      f.locked = true
      f.aborted = false
      f.events.push('begin')
      try {
        const result = await write(f.store)
        if (f.aborted) throw new Error('Transaction aborted by duplicate tag name')
        if (f.fail === 'commit') throw new Error('commit failed')
        f.events.push('commit')
        return result
      } catch (error) {
        Object.assign(f, before)
        f.events.push('rollback')
        throw error
      } finally {
        f.locked = false
        f.events.push('release')
        release()
      }
    },
  }
  return { ...(await import('@tradinggoose/db/schema')), db, organizationAdmissionDb: db }
})
vi.mock('@/lib/knowledge/documents/document-processor', () => ({ processDocument: vi.fn() }))
vi.mock('@/lib/uploads/core/storage-service', () => ({
  deleteFile: f.deleteFile,
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: f.logError, info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'actor' } }) }))
vi.mock('@/lib/workspaces/service', () => ({ getUserWorkspaces: async () => f.workspaces }))
vi.mock('@/lib/workspaces/access-revocation', () => ({
  revokeWorkspaceExecutions: async () => [],
  drainRevokedExecutions: async () => {},
  withWorkspaceAccessMutation: async (_id: string, write: any) => {
    f.events.push('fence')
    return (await import('@tradinggoose/db')).db.transaction(write)
  },
}))
vi.mock('@/lib/logs/execution/logger', () => ({
  executionLogger: { settleWorkflowExecutionUsage: vi.fn() },
}))
vi.mock('@/lib/logs/execution/cleanup', () => ({ deleteExecutionLogAssets: vi.fn() }))
vi.mock('@/lib/mastra/workflow-memory', () => ({ deleteWorkflowMemories: vi.fn() }))
vi.mock('@/lib/permissions/utils', () => ({
  getWorkspaceById: async (id: string) => f.workspaces.find((row) => row.id === id),
  getUserEntityPermissions: async (_actor: string, _type: string, _id: string, tx: unknown) =>
    tx ? f.transactionPermission : f.permission,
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
  getPersonalEffectiveSubscription: async (userId: string) => ({
    tier: { storageLimitGb: f.limits[userId] / 1024 ** 3 },
  }),
  getActiveSubscriptionForReference: async ({ referenceId }: any) => ({
    tier: { storageLimitGb: f.limits[referenceId] / 1024 ** 3 },
  }),
}))
vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: async () => ({ tier: { ownerType: 'organization' } }),
}))
vi.mock('@/lib/billing/tiers', () => ({ isOrganizationSubscription: () => true }))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  SocketServerBridgeError: class SocketServerBridgeError extends Error {},
  refreshEntityListSession: async () => {
    expect(f.locked).toBe(false)
    f.events.push('refresh')
  },
  runYjsDrainFencedTransaction: async (_target: unknown, write: any, tx?: unknown) => {
    f.events.push('fence')
    return tx ? write(tx) : (await import('@tradinggoose/db')).db.transaction(write)
  },
}))
const snapshot = () =>
  structuredClone(
    Object.fromEntries(
      [
        'workspaces',
        'files',
        'bases',
        'docs',
        'embeddings',
        'queue',
        'tags',
        'balances',
        'deltas',
      ].map((key) => [key, f[key as keyof typeof f]])
    )
  )
const compile = (condition: SQL) => new PgDialect().sqlToQuery(condition)
const params = (condition: SQL) => compile(condition).params
const owner = (workspace: any) =>
  workspace.billingOwnerOrganizationId ?? workspace.billingOwnerUserId
function mockStore() {
  return {
    execute: async (condition: SQL) => {
      expect(f.locked).toBe(true)
      const lock = params(condition)[0]
      expect([1904202618, 1910620202]).toContain(lock)
      f.events.push(lock === 1904202618 ? 'list' : 'organization')
    },
    select: (selection?: any) => {
      let table: any
      let condition: SQL
      let locked = false
      let joined = false
      let groups: SQL[] = []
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
        groupBy: (...value: SQL[]) => {
          groups = value
          return q
        },
        for: () => {
          locked = true
          return q
        },
        as: () => ({ storedDocuments: true, condition, groups, bytes: sql`bytes` }),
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
                  (!text.includes('"knowledge_base"."id"') || values.includes(row.id)) &&
                  (!text.includes('"knowledge_base"."deleted_at" is null') || !row.deletedAt) &&
                  (!text.includes('"knowledge_base"."workspace_id" =') ||
                    values.includes(row.workspaceId))
              )
            } else if (name === 'document') {
              rows = f.docs.filter((row) =>
                joined
                  ? (text.includes('"knowledge_base"."workspace_id"')
                      ? values.includes(
                          f.bases.find((base) => base.id === row.knowledgeBaseId)?.workspaceId
                        )
                      : values.includes(row.fileUrl)) &&
                    (!text.includes('"document"."deleted_at" is null') || !row.deletedAt) &&
                    (!text.includes('"knowledge_base"."deleted_at" is null') ||
                      !f.bases.find((base) => base.id === row.knowledgeBaseId)?.deletedAt)
                  : (!text.includes('"document"."id"') || values.includes(row.id)) &&
                    (!text.includes('"document"."knowledge_base_id"') ||
                      values.includes(row.knowledgeBaseId)) &&
                    (!text.includes('"document"."deleted_at" is null') || !row.deletedAt)
              )
            } else if (name === 'member') rows = [{ role: 'owner' }]
            else if (name === 'knowledge_base_tag_definitions') {
              rows = f.tags.filter((row) => values.includes(row.knowledgeBaseId))
            } else if (name === 'organization' || name === 'user_stats') {
              if (locked) {
                expect(f.locked).toBe(true)
                f.events.push(`account:${name}:${values[0]}`)
              }
              rows = [{ bytes: f.balances[String(values[0])] }]
            } else if (name === 'workflow_execution_logs')
              rows = f.active && !text.includes('workflow_id') ? [{ id: 'active' }] : []
            else if (name === 'workspace_file')
              rows = selection?.bytes
                ? [
                    {
                      bytes: f.files
                        .filter(
                          (file) =>
                            owner(f.workspaces.find((row) => row.id === file.workspaceId)) ===
                            values[1]
                        )
                        .reduce((sum, file) => sum + file.size, 0),
                    },
                  ]
                : f.files.filter((file) => values.includes(file.workspaceId))
            else if (name === 'stored_documents') {
              const stored = compile(table.condition)
              expect(stored.sql).toContain('"knowledge_base"."deleted_at" is null')
              expect(stored.sql).toContain('"document"."deleted_at" is null')
              expect(stored.sql).toContain("like 'data:%'")
              expect(compile(table.groups[1]).sql).toBe(
                'case when "document"."file_url" like \'data:%\' then "document"."id" end'
              )
              const account = String(stored.params[1])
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
        if (f.aborted) throw new Error('Transaction aborted by duplicate tag name')
        const name = getTableName(table)
        if (name === 'document') await f.beforeDocumentInsert()
        const rows = Array.isArray(input) ? input : [input]
        if (name === 'knowledge_base') f.bases.push(...rows)
        else if (name === 'document') f.docs.push(...rows)
        else if (name === 'workspace_file') f.files.push(...rows)
        else if (name === 'knowledge_base_tag_definitions') {
          for (const row of rows) {
            if (
              f.tags.some(
                (tag) =>
                  tag.knowledgeBaseId === row.knowledgeBaseId && tag.displayName === row.displayName
              )
            ) {
              f.aborted = true
              throw new Error('Duplicate knowledge-base tag name')
            }
            f.tags.push(row)
          }
        } else throw new Error(`Unexpected insert ${name}`)
        f.events.push(`insert:${name}`)
      },
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: (condition: SQL) => {
          const write = async () => {
            expect(f.locked).toBe(true)
            const name = getTableName(table)
            if (name === 'workspace') {
              const row = f.workspaces.find((row) => row.id === params(condition)[0])
              Object.assign(row, values)
              return [{ ...row }]
            }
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
          if (name === 'workflow' || name === 'permissions') return []
          if (name === 'workspace') {
            f.files = f.files.filter((file) => !ids.includes(file.workspaceId))
            f.workspaces = f.workspaces.filter((row) => !ids.includes(row.id))
            return []
          }
          if (name === 'knowledge_base') {
            const baseIds = f.bases
              .filter((base) => ids.includes(base.workspaceId))
              .map((base) => base.id)
            f.bases = f.bases.filter((base) => !baseIds.includes(base.id))
            f.docs = f.docs.filter((doc) => !baseIds.includes(doc.knowledgeBaseId))
            f.embeddings = f.embeddings.filter((row) => !baseIds.includes(row.knowledgeBaseId))
            f.tags = f.tags.filter((row) => !baseIds.includes(row.knowledgeBaseId))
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
  f.files = []
  f.permission = 'admin'
  f.transactionPermission = 'admin'
  f.active = false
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
    expect(['workspace', 'knowledge-base']).toContain(context)
    f.events.push('provider')
    f.objects.delete(key)
  })
})

it.each(['new', 'existing', 'over quota'])('O3 repeated structured tags: %s', async (mode) => {
  const base = await createBase()
  if (mode === 'existing')
    f.tags.push({
      id: 'tag',
      knowledgeBaseId: base.id,
      tagSlot: 'tag1',
      displayName: 'Topic',
      fieldType: 'text',
    })
  if (mode === 'over quota') f.limits.actor = 4
  const documentTagsData = JSON.stringify([
    { tagName: ' Topic ', fieldType: 'text', value: ' first ' },
    { tagName: 'Topic', fieldType: 'text', value: ' last ' },
  ])
  const creating = createDocumentRecords(
    [
      { ...inline, documentTagsData },
      { ...inline, filename: 'second.txt', documentTagsData },
    ],
    base.id,
    'request',
    'actor'
  )
  if (mode === 'over quota') {
    await expect(creating).rejects.toThrow('Storage limit exceeded')
    expect(f).toMatchObject({ tags: [], docs: [], balances: { actor: 0 }, deltas: [] })
  } else {
    await creating
    expect(f.tags).toHaveLength(1)
    expect(f.tags[0].displayName).toBe('Topic')
    expect(f.docs.map((doc) => doc[f.tags[0].tagSlot])).toEqual(['last', 'last'])
    expect(f.balances.actor).toBe(10)
    expect(f.deltas).toEqual([10])
    expect(f.events).not.toContain('rollback')
  }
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
    const before = snapshot()
    f.fail = failure
    await expect(deleteSavedEntity('knowledge_base', 'kb', 'ws')).rejects.toThrow(
      `${failure} failed`
    )
    expect(snapshot()).toEqual(before)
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

const removeWorkspace = () =>
  DELETE(new NextRequest('http://localhost/api/workspaces/ws'), {
    params: Promise.resolve({ id: 'ws' }),
  })
function seedWorkspace() {
  seedBase()
  f.files = [{ id: 'upload', workspaceId: 'ws', key: 'ws/upload.txt', size: 3 }]
  f.objects.add('ws/upload.txt')
  f.balances.actor += 3
}

it.each(
  [true, false].flatMap((enabled) =>
    ['user', 'organization'].map((ownerType) => ({ enabled, ownerType }))
  )
)(
  'M1.1 actual workspace DELETE purges uploads and owned documents after commit; preserves shared content (billing=$enabled, owner=$ownerType)',
  async ({ enabled, ownerType }) => {
    seedWorkspace()
    f.enabled = enabled
    const account = ownerType === 'user' ? 'actor' : 'team'
    if (ownerType === 'organization')
      f.workspaces.forEach((row) =>
        Object.assign(row, {
          billingOwnerType: 'organization',
          billingOwnerUserId: null,
          billingOwnerOrganizationId: 'team',
        })
      )
    f.bases.push(
      { id: 'other', workspaceId: 'other-ws' },
      { id: 'old', workspaceId: 'ws', deletedAt: new Date() }
    )
    f.docs.push(
      { id: 'duplicate', knowledgeBaseId: 'kb', fileUrl: url('owned'), fileSize: 5 },
      { id: 'shared', knowledgeBaseId: 'kb', fileUrl: url('shared'), fileSize: 7 },
      { id: 'survivor', knowledgeBaseId: 'other', fileUrl: url('shared'), fileSize: 7 },
      {
        id: 'old',
        knowledgeBaseId: 'old',
        fileUrl: url('old'),
        fileSize: 9,
        deletedAt: new Date(),
      },
      { id: 'inline', knowledgeBaseId: 'kb', ...inline },
      { id: 'external', knowledgeBaseId: 'kb', fileUrl: 'https://example.com/file', fileSize: 20 }
    )
    f.queue = f.docs.map((doc) => ({
      id: `document_processing:${doc.id}:request`,
      executionType: 'document',
    }))
    f.embeddings = f.docs.map((doc) => ({
      documentId: doc.id,
      knowledgeBaseId: doc.knowledgeBaseId,
    }))
    f.objects.add('ws/kb/shared.txt')
    f.objects.add('ws/kb/old.txt')
    f.balances[account] = 20
    const response = await removeWorkspace()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(f.objects).toEqual(new Set(['ws/kb/shared.txt']))
    expect(f.deleteFile.mock.calls.map(([target]) => target)).toEqual(
      expect.arrayContaining([
        { key: 'ws/upload.txt', context: 'workspace' },
        { key: 'ws/kb/owned.txt', context: 'knowledge-base' },
        { key: 'ws/kb/old.txt', context: 'knowledge-base' },
      ])
    )
    expect(f.deleteFile).toHaveBeenCalledTimes(3)
    expect(f.workspaces.map((row) => row.id)).toEqual(['other-ws'])
    expect(f.files).toEqual([])
    expect(f.docs.map((row) => row.id)).toEqual(['survivor'])
    expect(f.embeddings.map((row) => row.documentId)).toEqual(['survivor'])
    expect(f.queue.map((row) => row.id)).toEqual(['document_processing:survivor:request'])
    expect(f.balances[account]).toBe(enabled ? 7 : 20)
    expect(f.deltas).toEqual(enabled ? [-13] : [])
    expect(f.requests).toBe(1)
    expect(f.events.lastIndexOf('delete:pending_execution')).toBeLessThan(
      f.events.indexOf('delete:document')
    )
    expect(f.events.indexOf('release')).toBeLessThan(f.events.indexOf('provider'))
  }
)

it.each([
  'denied',
  'revoked',
  'last-workspace',
  'active',
  'pending_execution',
  'account',
  'workspace',
  'commit',
])('M1.2 %s prevents provider cleanup and preserves owned data and accounting', async (failure) => {
  seedWorkspace()
  if (failure === 'denied') f.permission = 'read'
  else if (failure === 'revoked') f.transactionPermission = 'read'
  else if (failure === 'last-workspace') f.workspaces.pop()
  else if (failure === 'active') f.active = true
  else f.fail = failure
  const before = snapshot()
  expect((await removeWorkspace()).status).toBe(
    failure === 'denied'
      ? 403
      : failure === 'last-workspace'
        ? 400
        : failure === 'active'
          ? 409
          : 500
  )
  expect(snapshot()).toEqual(before)
  expect(f.deltas).toEqual([])
  expect(f.deleteFile).not.toHaveBeenCalled()
  expect(f.objects.size).toBe(2)
})

it('M1.3 cleanup failure is logged after commit without reversing logical DELETE success or skipping the other context', async () => {
  seedWorkspace()
  f.deleteFile.mockImplementation(async ({ key }) => {
    expect(f.locked).toBe(false)
    expect(f.files).toEqual([])
    expect(f.docs).toEqual([])
    expect(f.balances.actor).toBe(0)
    throw new Error(`cleanup failed: ${key}`)
  })
  expect((await removeWorkspace()).status).toBe(200)
  expect(f.deleteFile).toHaveBeenCalledTimes(2)
  expect(f.logError).toHaveBeenCalledTimes(2)
  expect(f.deltas).toEqual([-8])
  expect(f.objects.size).toBe(2)
  expect((await removeWorkspace()).status).toBe(404)
  expect(f.deleteFile).toHaveBeenCalledTimes(2)
  expect(f.deltas).toEqual([-8])
})

it.each(['user', 'organization'])(
  'M1.4 repeated %s workspace upload/delete cycles use one deletion delta and leave no owned objects',
  async (ownerType) => {
    const template = {
      ...f.workspaces[0],
      ...(ownerType === 'organization'
        ? {
            billingOwnerType: 'organization',
            billingOwnerUserId: null,
            billingOwnerOrganizationId: 'team',
          }
        : {}),
    }
    const account = ownerType === 'user' ? 'actor' : 'team'
    for (let i = 0; i < 3; i++) {
      f.workspaces = [{ ...template }, f.workspaces.find((row) => row.id === 'other-ws')]
      const base = await createBase()
      const fileUrl = url(`cycle-${i}`)
      f.objects.add(`ws/kb/cycle-${i}.txt`)
      f.objects.add('ws/upload.txt')
      await withWorkspaceStorage(['ws'], async (tx) => {
        await tx.insert(workspaceFile).values({
          id: 'file',
          workspaceId: 'ws',
          key: 'ws/upload.txt',
          size: 3,
          name: 'file',
          uploadedBy: 'actor',
          type: 'text/plain',
        })
      })
      await createDocumentRecords([{ ...inline, fileUrl }], base.id, 'request', 'actor')
      expect(f.balances[account]).toBe(8)
      const transactions = f.requests
      expect((await removeWorkspace()).status).toBe(200)
      expect(f.requests).toBe(transactions + 1)
      expect(f.balances[account]).toBe(0)
      expect(f.deltas.slice(-3)).toEqual([3, 5, -8])
      expect(f.files).toEqual([])
      expect(f.docs).toEqual([])
      expect(f.objects.size).toBe(0)
    }
  }
)

describe('A14–A16/D2 storage transfers and inline accounting', () => {
  beforeEach(() => {
    f.bases = [
      { id: 'kb-ws', workspaceId: 'ws' },
      { id: 'kb-other-ws', workspaceId: 'other-ws' },
      { id: 'deleted-kb', workspaceId: 'ws', deletedAt: new Date() },
    ]
  })
  function storedDoc(workspaceId: string, fileUrl = '/api/files/serve/shared') {
    return {
      id: `physical-${workspaceId}-${fileUrl}`,
      knowledgeBaseId: `kb-${workspaceId}`,
      fileUrl,
      fileSize: 20,
    }
  }
  const personal = { type: 'user' as const, userId: 'actor' }
  const team = { type: 'organization' as const, organizationId: 'team' }
  const move = (id = 'ws') =>
    updateWorkspaceBillingOwner({ actingUserId: 'actor', workspaceId: id, billingOwner: team })
  const release = () =>
    updateWorkspaceBillingOwner({
      actingUserId: 'team-admin',
      workspaceId: 'ws',
      sourceOrganizationId: 'team',
      billingOwner: personal,
    })
  it('A14 moves current bytes on import/release and deletion debits the current account', async () => {
    await withWorkspaceStorage(['ws'], async () => {
      f.files.push({ workspaceId: 'ws', size: 40 })
    })
    await move()
    expect(f.balances).toEqual({ actor: 0, team: 40 })
    f.limits.actor = 10
    await release()
    expect(f.balances).toEqual({ actor: 40, team: 0 })
    expect((await checkStorageQuota('actor', 1, 'ws')).allowed).toBe(false)
    await withWorkspaceStorage(['ws'], async () => {
      f.files = []
    })
    expect(f.balances).toEqual({ actor: 0, team: 0 })
  })
  it('A15 a held upload transaction commits before import, then delete uses the imported scope', async () => {
    let unblock!: () => void
    const uploaded = withWorkspaceStorage(['ws'], async () => {
      f.files.push({ workspaceId: 'ws', size: 40 })
      await new Promise<void>((resolve) => {
        unblock = resolve
      })
    })
    await vi.waitFor(() => expect(f.files).toHaveLength(1))
    const importing = move()
    expect(f.workspaces[0].billingOwnerType).toBe('user')
    unblock()
    await uploaded
    await importing
    expect(f.balances).toEqual({ actor: 0, team: 40 })
    await withWorkspaceStorage(['ws'], async () => {
      f.files = []
    })
    expect(f.balances).toEqual({ actor: 0, team: 0 })
    const transferOrder = f.events.slice(f.events.indexOf('organization'))
    expect(transferOrder.slice(0, 5)).toEqual([
      'organization',
      'fence',
      'workspace',
      'account:organization:team',
      'account:user_stats:actor',
    ])
  })
  it('A15 two workspace imports competing for remaining team storage admit only the fitting transfer', async () => {
    f.files = [
      { workspaceId: 'ws', size: 40 },
      { workspaceId: 'other-ws', size: 40 },
    ]
    f.balances.actor = 80
    f.limits.team = 60
    const results = await Promise.allSettled([move('ws'), move('other-ws')])
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(f.balances).toEqual({ actor: 40, team: 40 })
    expect(f.workspaces.map((row) => row.billingOwnerType)).toEqual(['organization', 'user'])
  })
  const unicode = () => {
    const content = '¡búho 🦉'
    return {
      filename: 'inline.txt',
      fileUrl: `data:text/plain;base64,${Buffer.from(content).toString('base64')}`,
      fileSize: Buffer.byteLength(content, 'utf8'),
      mimeType: 'text/plain',
    }
  }
  it('D2 actual inline document creation enforces exhausted quota and rolls records/counters back', async () => {
    f.limits.actor = unicode().fileSize
    await createDocumentRecords([unicode()], 'kb-ws', 'request', 'actor')
    expect(f.balances.actor).toBe(unicode().fileSize)
    await expect(createDocumentRecords([unicode()], 'kb-ws', 'request', 'actor')).rejects.toThrow(
      'Storage limit exceeded'
    )
    expect(f.docs).toHaveLength(1)
    expect(f.balances.actor).toBe(unicode().fileSize)
    expect(f.events).toContain('rollback')
  })
  it('D2 identical live inline rows count independently alongside shared physical references and deleted/external exclusions', async () => {
    f.docs = [
      storedDoc('ws'),
      storedDoc('other-ws'),
      storedDoc('ws', 'https://external.test/file'),
      { ...storedDoc('ws', '/api/files/serve/deleted'), deletedAt: new Date() },
      { ...storedDoc('ws', '/api/files/serve/deleted-base'), knowledgeBaseId: 'deleted-kb' },
      { ...unicode(), id: 'deleted', knowledgeBaseId: 'kb-ws', deletedAt: new Date() },
      { ...unicode(), id: 'deleted-base', knowledgeBaseId: 'deleted-kb' },
    ]
    f.balances.actor = 20
    await createDocumentRecords([unicode(), unicode()], 'kb-ws', 'request', 'actor')
    expect(
      new Set(
        f.docs
          .filter(
            (doc) =>
              doc.id !== 'deleted' && doc.id !== 'deleted-base' && doc.fileUrl.startsWith('data:')
          )
          .map((doc) => doc.id)
      ).size
    ).toBe(2)
    expect(await getAccountStorageBytes(f.store, personal)).toBe(20 + 2 * unicode().fileSize)
    expect(f.balances.actor).toBe(20 + 2 * unicode().fileSize)
    await move()
    expect(f.balances).toEqual({ actor: 20, team: 20 + 2 * unicode().fileSize })
    f.limits.actor = 0
    await release()
    expect(f.balances).toEqual({ actor: 20 + 2 * unicode().fileSize, team: 0 })
    await withWorkspaceStorage(['ws'], async () => {
      f.docs.find(
        (doc) =>
          doc.fileUrl.startsWith('data:') && !doc.deletedAt && doc.knowledgeBaseId === 'kb-ws'
      ).deletedAt = new Date()
    })
    expect(f.balances.actor).toBe(20 + unicode().fileSize)
    const live = f.docs.find(
      (doc) => doc.fileUrl.startsWith('data:') && !doc.deletedAt && doc.knowledgeBaseId === 'kb-ws'
    )
    await deleteDocument(live.id, 'request')
    expect(f.deleteFile).not.toHaveBeenCalled()
    expect(f.balances.actor).toBe(20)
  })
  it('D2 inline import rejects insufficient destination capacity without moving ownership or bytes', async () => {
    await createDocumentRecords([unicode(), unicode()], 'kb-ws', 'request', 'actor')
    f.limits.team = unicode().fileSize
    await expect(move()).rejects.toThrow('Team storage limit exceeded')
    expect(f.workspaces[0].billingOwnerType).toBe('user')
    expect(f.balances).toEqual({ actor: 2 * unicode().fileSize, team: 0 })
  })
})
