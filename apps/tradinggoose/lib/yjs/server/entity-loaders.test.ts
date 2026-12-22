import { drizzle } from 'drizzle-orm/pg-proxy'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  transaction: vi.fn(),
  admission: vi.fn(),
  workspace: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  download: vi.fn(),
  cleanup: vi.fn(),
  error: vi.fn(),
  enqueue: vi.fn(),
  permission: vi.fn(),
  gate: vi.fn(),
  subscription: vi.fn(),
  fenced: vi.fn(),
  refresh: vi.fn(),
  members: [] as Array<Record<string, unknown>>,
  events: [] as string[],
}))

vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: { select: mocks.select, transaction: mocks.transaction },
  organizationAdmissionDb: { transaction: mocks.admission },
}))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: mocks.gate }))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: () => ({ tier: { ownerType: 'user', storageLimitGb: 1 } }),
}))
vi.mock('@/lib/billing/core/billing', () => ({ getOrganizationSubscription: mocks.subscription }))
vi.mock('@/lib/permissions/utils', () => ({
  getWorkspaceById: mocks.workspace,
  getWorkspacePermission: mocks.permission,
  getUserEntityPermissions: async () => 'write',
}))
vi.mock('@/lib/uploads', () => ({ getServePathPrefix: () => '/api/files/serve/' }))
vi.mock('@/lib/uploads/core/storage-service', () => ({
  downloadFile: mocks.download,
  uploadFile: mocks.put,
  deleteFile: mocks.remove,
}))
vi.mock('@/lib/auth', () => ({}))
vi.mock('@/lib/auth/hybrid', () => ({
  checkSessionOrInternalAuth: async () => ({ success: true, userId: 'actor' }),
}))
vi.mock('@/lib/auth/workflow-scope', () => ({}))
vi.mock('@/lib/telemetry/tracer', () => ({ trackPlatformEvent: vi.fn() }))
vi.mock('@/app/api/knowledge/utils', () => ({
  checkKnowledgeBaseAccess: async () => ({
    hasAccess: true,
    knowledgeBase: { workspaceId: 'target' },
  }),
}))
vi.mock('@/lib/execution/pending-execution', () => ({ enqueuePendingExecution: mocks.enqueue }))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: mocks.error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}))
vi.mock(import('@/lib/knowledge/documents/storage'), async (importOriginal) => ({
  ...(await importOriginal()),
  deleteKnowledgeDocumentFiles: mocks.cleanup,
}))
vi.mock('@/lib/yjs/server/apply-entity-state', () => ({}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: mocks.fenced,
  refreshEntityListSession: mocks.refresh,
}))

import { bulkDocumentOperation, deleteDocument } from '@/lib/knowledge/documents/service'
import { withKnowledgeStorageContext } from '@/lib/knowledge/documents/storage'
import { copyKnowledgeBaseToWorkspace, createKnowledgeBase } from '@/lib/knowledge/service'
import {
  deleteWorkspaceFile,
  uploadWorkspaceFile,
} from '@/lib/uploads/contexts/workspace/workspace-file-manager'
import { updateWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'
import { deleteSavedEntity } from '@/lib/yjs/server/entity-loaders'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { POST } from '@/app/api/knowledge/[id]/documents/route'

const protectedKinds = ['skill', 'custom_tool', 'indicator', 'mcp_server', 'watchlist'] as const
const query = (read: () => unknown[]) => ({
  from: () => ({ where: () => ({ limit: read, orderBy: read }) }),
})
const member = (id: string) => ({
  id,
  settings: { showLogo: true, showTicker: true, showDescription: true },
})
const mutation = { where: () => ({ returning: async () => [{}] }) }
const protectedScenarios = protectedKinds.map(
  (entityKind) => [entityKind, [`${entityKind}-1`], 409, ['lock', 'read']] as const
)

describe('deleteSavedEntity', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.members = []
    mocks.events = []
    mocks.select.mockReturnValue(query(() => [{ workspaceId: 'workspace-1' }]))
    mocks.fenced.mockImplementation((_target, mutate) =>
      mutate({
        execute: async () => void mocks.events.push('lock'),
        select: () =>
          query(() => {
            mocks.events.push('read')
            return mocks.members
          }),
        delete: () => mutation,
        update: () => ({ set: () => mutation }),
      })
    )
    mocks.refresh.mockImplementation(async () => void mocks.events.push('refresh'))
  })

  it.each([
    ...protectedScenarios,
    ['skill', ['skill-1', 'remaining'], true, ['lock', 'read', 'refresh']],
    ['skill', ['remaining'], false, ['lock', 'read']],
  ] as const)(
    'enforces the locked %s deletion scenario',
    async (entityKind, ids, expected, events) => {
      mocks.members = ids.map(member)
      const deletion = deleteSavedEntity(entityKind, `${entityKind}-1`, 'workspace-1')
      if (expected === 409)
        await expect(deletion).rejects.toMatchObject({ status: 409, retryable: false })
      else await expect(deletion).resolves.toBe(expected)
      expect(mocks.events).toEqual(events)
    }
  )

  it('does not fence a target outside the workspace', async () => {
    mocks.select.mockReturnValue(query(() => [{ workspaceId: 'workspace-2' }]))
    await expect(deleteSavedEntity('skill', 'skill-1', 'workspace-1')).resolves.toBe(false)
    expect(mocks.fenced).not.toHaveBeenCalled()
  })
})

const actor = { userId: 'actor', workspaceId: 'target' }
const file = {
  filename: 'a.txt',
  fileUrl: 'data:text/plain,Hello',
  fileSize: 5,
  mimeType: 'text/plain',
}
const tag = { tagName: 'topic', fieldType: 'text', value: 'x' }
const post = jsonRoute({ POST }, { id: 'kb' })
const actions = {
  upload: () => uploadWorkspaceFile('target', 'actor', Buffer.from('abc'), 'new.txt', 'text/plain'),
  removeFile: () => deleteWorkspaceFile('target', 'old', 'actor'),
  create: (status = 200) =>
    post('POST', status, { ...file, documentTagsData: JSON.stringify([tag, tag]) }),
  delete: () => deleteDocument('kb', 'doc', 'req', actor),
  bulk: () => bulkDocumentOperation('kb', 'delete', ['doc'], 'req', actor),
  removeBase: () => deleteSavedEntity('knowledge_base', 'kb', 'target', 'actor'),
  copy: () => copyKnowledgeBaseToWorkspace('kb', 'target', 'actor', 'req'),
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

type Order = 'writer' | 'transfer' | 'standalone'
type Failure = 'accounting' | 'commit'
type Writer = keyof typeof actions | 'revoked'

function storageFixture(action: Writer, first: Order, failure?: Failure, billingEnabled = true) {
  vi.clearAllMocks()
  const events: string[] = []
  const movement: string[] = []
  const copy = action === 'copy' || action === 'revoked'
  const adding = copy || action === 'create' || action === 'upload'
  const source = {
    ...file,
    id: 'doc',
    knowledgeBaseId: 'kb',
    processingStatus: failure === 'commit' ? 'pending' : 'completed',
    fileUrl: '/api/files/serve/source',
  }
  const other = {
    id: 'other',
    knowledgeBaseId: 'outside',
    fileUrl: action === 'bulk' ? source.fileUrl : '/api/files/serve/other',
    fileSize: 5,
  }
  const original = {
    payer: first === 'standalone' ? 'team' : 'personal',
    bytes: { personal: 100, team: 30, outside: 50 } as Record<string, number>,
    uploads: [
      { id: 'old', workspaceId: 'target', key: 'old-key', size: 7 },
      { id: 'elsewhere', workspaceId: 'outside', key: 'kept', size: 11 },
    ],
    bases: [
      ['kb', copy ? 'source' : 'target'],
      ['outside', 'outside'],
    ],
    docs: [source, other],
    tags: [['tag', 'kb', 'tag1', 'existing', 'text']],
  }
  const files = new Set([source.fileUrl, other.fileUrl])
  const committed = structuredClone(original)
  let rolledBack: typeof original | undefined
  let fail = failure
  const held = deferred()
  const waiting = deferred()
  const released = deferred()
  const order: string[] = []
  let pendingFile: string | undefined
  let writerTx: ReturnType<typeof drizzle>
  const transaction = async (
    kind: 'writer' | 'transfer',
    write: (tx: ReturnType<typeof drizzle>) => Promise<unknown>
  ) => {
    const moving = kind === 'transfer'
    const log = moving ? movement : events
    let staged!: typeof original
    let outside = false
    let cleanup = false
    const tx = drizzle(async (sql, params) => {
      if (sql.startsWith('insert into "idempotency_key"')) pendingFile = params[2]
      if (sql.startsWith('delete from "idempotency_key"')) {
        expect(events.at(-1)).toBe('commit')
        cleanup = true
        return { rows: [[pendingFile]] }
      }
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] }
      if (sql.includes('from "member"')) {
        expect(params.slice(0, 2)).toEqual(['team', 'owner'])
        return { rows: [['admin']] }
      }
      if (sql.includes('from "workspace"')) {
        expect(sql).toMatch(/for update$/)
        const [id] = params
        log.push(id)
        if (id === 'source') return { rows: [[id, 'base', 'actor', 'user', 'outside', null]] }
        if (id === 'outside') {
          outside = true
          staged = structuredClone(committed)
          return { rows: [[id, 'other', 'actor', 'user', 'outside', null]] }
        }
        expect(id).toBe('target')
        // A waiting FOR UPDATE reads the row and balances committed by the holder.
        order.push(kind)
        if (first !== 'standalone' && order.length === 1) {
          held.resolve()
          await waiting.promise
        } else if (first !== 'standalone' && order.length === 2) {
          waiting.resolve()
          await released.promise
        }
        staged = structuredClone(committed)
        const payer =
          staged.payer === 'team' ? ['organization', null, 'team'] : ['user', 'personal', null]
        return { rows: [[id, 'name', 'owner', ...payer]] }
      }
      if (sql.startsWith('update "workspace"')) {
        expect(params.slice(0, 3)).toEqual(['organization', null, 'team'])
        expect(params.at(-1)).toBe('target')
        staged.payer = params[2]
        log.push('owner')
        return { rows: [['target', 'name', 'owner', ...params.slice(0, 3)]] }
      }
      if (sql.includes('pg_advisory_xact_lock')) log.push('list')
      if (sql.startsWith('select "id" from "knowledge_base"')) {
        expect(sql).toContain('"deleted_at" is null')
        expect(params).toEqual(
          outside ? ['outside', 'outside'] : ['kb', copy ? 'source' : 'target']
        )
        return { rows: [[params[0]]] }
      }
      if (sql.startsWith('select "id" from "document"'))
        return {
          rows: staged.docs.filter((d) => d.knowledgeBaseId === params[0]).map((d) => [d.id]),
        }
      if (sql.endsWith('for no key update') || sql.includes('set "storage_used_bytes"')) {
        const id = params.at(-1)
        expect(sql).toContain(id === 'team' ? '"organization"' : '"user_stats"')
        if (sql.startsWith('select')) log.push(`lock:${id}`)
        else {
          if (!moving && fail === 'accounting') return { rows: [] }
          staged.bytes[id] += params[0]
          log.push(`${id}:${params[0]}`)
        }
        return { rows: [[staged.bytes[id]]] }
      }
      if (sql.startsWith('insert into "workspace_file"')) {
        const [id, workspaceId, , key, size] = params
        staged.uploads.push({ id, workspaceId, key, size })
        log.push('file')
      }
      if (sql.startsWith('delete from "workspace_file"')) {
        const [id, ws] = params
        const row = staged.uploads.find((u) => u.id === id && u.workspaceId === ws)!
        staged.uploads = staged.uploads.filter((u) => u !== row)
        log.push('file')
        return { rows: [[row.id, row.workspaceId, row.key, row.size]] }
      }
      if (sql.includes('from "workspace_file"')) {
        log.push('uploads')
        const total = staged.uploads.reduce(
          (sum, u) => sum + (u.workspaceId === params[0] ? u.size : 0),
          0
        )
        return { rows: [[total]] }
      }
      if (sql.includes('coalesce(sum(')) {
        if (moving) log.push(`docs:${params[5]}`)
        const ids = staged.bases.filter(([, ws]) => ws === params[0]).map(([id]) => id)
        const sizes = new Map<string, number>()
        for (const doc of staged.docs) {
          if (!ids.includes(doc.knowledgeBaseId)) continue
          const key = doc.fileUrl.startsWith('data:') ? doc.id : doc.fileUrl
          sizes.set(key, Math.max(sizes.get(key) ?? 0, doc.fileSize))
        }
        const total = [...sizes.values()].reduce((sum, size) => sum + size, 0)
        return { rows: [[total]] }
      }
      if (sql.startsWith('insert into "knowledge_base"')) {
        staged.bases.push([params[0], params[2]])
        log.push('base')
      }
      if (sql.includes('from "knowledge_base_tag_definitions"')) return { rows: staged.tags }
      if (sql.startsWith('insert into "knowledge_base_tag_definitions"')) {
        staged.tags.push(params.slice(0, 5))
        log.push('tag')
      }
      if (sql.startsWith('delete from "pending_execution"')) log.push('marker')
      if (sql.startsWith('delete from "document"')) {
        const [base, ...ids] = params
        const rows = staged.docs.filter((d) => d.knowledgeBaseId === base && ids.includes(d.id))
        staged.docs = staged.docs.filter((d) => !rows.includes(d))
        log.push('document')
        return { rows: rows.map((d) => [d.id, d.fileUrl]) }
      }
      if (sql.startsWith('insert into "document"')) {
        for (const [, start] of sql.matchAll(/\(\$(\d+),/g)) {
          const [id, knowledgeBaseId, , fileUrl, fileSize] = params.slice(Number(start) - 1)
          staged.docs.push({ id, knowledgeBaseId, fileUrl, fileSize })
        }
        log.push('document')
      }
      if (sql.startsWith('update "knowledge_base"')) {
        expect(sql).toContain('"deleted_at" =')
        expect(params.slice(-2)).toEqual(['kb', 'target'])
        staged.bases = staged.bases.filter(([id]) => id !== 'kb')
        log.push('base')
        return { rows: [['kb']] }
      }
      return { rows: [] }
    })
    if (!moving) writerTx = tx
    try {
      const result = await write(tx)
      if (cleanup) return result
      expect(mocks.gate).toHaveBeenCalledWith(tx)
      if (billingEnabled && (moving || (staged.payer === 'team' && adding)))
        expect(mocks.subscription).toHaveBeenCalledWith('team', tx)
      else expect(mocks.subscription).not.toHaveBeenCalledWith('team', tx)
      if (!moving && fail === 'commit') throw new Error('commit failed')
      if (outside) {
        // Delay this payer's commit and publish only its own changes.
        held.resolve()
        await released.promise
        committed.docs = committed.docs.filter((doc) => staged.docs.some((d) => d.id === doc.id))
        committed.bytes.outside = staged.bytes.outside
      } else Object.assign(committed, staged)
      log.push('commit')
      return result
    } catch (error) {
      rolledBack = staged
      log.push('rollback')
      throw error
    } finally {
      if (kind === first) released.resolve()
    }
  }

  mocks.admission.mockImplementation((write) => transaction('transfer', write))
  mocks.transaction.mockImplementation((write) => transaction('writer', write))
  mocks.fenced.mockImplementation((_target, write, tx) =>
    tx ? write(tx) : mocks.transaction(write)
  )
  mocks.permission.mockImplementation(({ id }, userId, store) => {
    expect(store).toBe(writerTx)
    expect(userId).toBe('actor')
    return id === 'source' || action === 'revoked' ? 'read' : 'write'
  })
  mocks.gate.mockResolvedValue(billingEnabled)
  mocks.workspace.mockImplementation(async (id) => {
    expect(id).toBe('target')
    expect(events).toEqual([])
    return committed.payer === 'team'
      ? { billingOwnerType: 'organization', billingOwnerOrganizationId: 'team' }
      : { billingOwnerType: 'user', billingOwnerUserId: 'personal' }
  })
  mocks.subscription.mockResolvedValue({ tier: { ownerType: 'organization', storageLimitGb: 1 } })
  mocks.select.mockImplementation((fields) => {
    if ((copy || action === 'upload') && !events.length && fields?.bytes) {
      return drizzle(async (sql, params) => {
        const { payer } = committed
        expect(sql).toContain(payer === 'team' ? 'from "organization"' : 'from "user_stats"')
        expect(params).toEqual([payer])
        expect(sql).not.toContain(' for ')
        return { rows: [[committed.bytes[payer]]] }
      }).select(fields)
    }
    if (events.at(-1) !== 'commit') throw new Error('unexpected main pool read')
    if (fields?.fileUrl) {
      return drizzle(async (sql, params) => {
        expect(sql).toContain('from "document" inner join "knowledge_base"')
        expect(sql).toContain('"document"."deleted_at" is null')
        expect(sql).toContain('"knowledge_base"."deleted_at" is null')
        expect(params).toEqual([source.fileUrl])
        events.push('references')
        return {
          rows: committed.docs.filter((d) => params.includes(d.fileUrl)).map((d) => [d.fileUrl]),
        }
      }).select(fields)
    }
    return query(() => [{ workspaceId: 'target' }])
  })
  mocks.download.mockResolvedValue(Buffer.from('Hello'))
  mocks.cleanup.mockImplementation(async (urls: string[]) => {
    events.push('cleanup')
    for (const url of urls) files.delete(url)
  })
  mocks.enqueue.mockImplementation(async ({ pendingExecutionId }) => {
    events.push('enqueue')
    return { pendingExecutionId }
  })
  mocks.put.mockImplementation(async ({ customKey }) => {
    if (copy) {
      events.push('provider')
      const path = `/api/files/serve/${customKey}`
      files.add(withKnowledgeStorageContext(path))
      return { path }
    }
    events.push('put')
    return { key: 'new-key' }
  })
  mocks.remove.mockImplementation(async () => events.push('remove'))
  const run = () => {
    if (copy) {
      const base = {
        id: 'kb',
        workspaceId: 'source',
        name: 'base',
        chunkingConfig: { maxSize: 1000, minSize: 1, overlap: 20 },
      }
      mocks.select.mockReturnValueOnce(query(() => [base])).mockReturnValueOnce({
        from: () => ({ where: () => committed.docs.filter((d) => d.knowledgeBaseId === 'kb') }),
      })
      return actions.copy()
    }
    if (action === 'removeBase')
      mocks.select.mockReturnValueOnce(query(() => [{ workspaceId: 'target' }]))
    if (action === 'upload') mocks.select.mockReturnValueOnce(query(() => []))
    return actions[action](fail ? 500 : 200)
  }
  const move = () =>
    updateWorkspaceBillingOwner({
      workspaceId: 'target',
      workspaceOwnerId: 'owner',
      actingUserId: 'owner',
      sourceOrganizationId: null,
      billingOwner: { type: 'organization', organizationId: 'team' },
    })
  return {
    original,
    committed,
    held,
    released,
    files,
    events,
    movement,
    source,
    other,
    async race() {
      const write = async () => {
        const pending = run()
        if (action === 'revoked') await expect(pending).rejects.toThrow('File access denied')
        else if (fail === 'commit') await expect(pending).rejects.toThrow('commit failed')
        else if (fail) await expect(pending).resolves.toEqual({ error: 'Missing storage account' })
        else await pending
      }
      if (first === 'standalone') await write()
      else {
        const [leader, waiter] = first === 'writer' ? [write, move] : [move, write]
        await Promise.all([leader(), held.promise.then(async () => waiter())])
        expect(order).toEqual(first === 'writer' ? ['writer', 'transfer'] : ['transfer', 'writer'])
      }
      return rolledBack
    },
    retry() {
      fail = undefined
      events.length = 0
      return run()
    },
  }
}

async function exerciseStorage(action: Writer, first: Order, failure?: Failure) {
  const fixture = storageFixture(action, first, failure)
  const rolledBack = await fixture.race()
  const { original, committed, files, events, movement, source, other } = fixture
  const expectedFiles = new Set([source.fileUrl, other.fileUrl])
  if (action === 'revoked') {
    expect(events).toEqual(['provider', 'source', 'target', 'rollback', 'cleanup'])
    const newUrl = withKnowledgeStorageContext((await mocks.put.mock.results[0].value).path)
    expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith([newUrl])
    expect(files).toEqual(expectedFiles)
    return
  }
  const copy = action === 'copy'
  // The target starts with a 7-byte upload. Only copy keeps the 5-byte document elsewhere.
  const initial = copy ? 7 : 12
  const delta = {
    upload: 3,
    removeFile: -7,
    create: 5,
    copy: 5,
    delete: -5,
    bulk: -5,
    removeBase: -5,
  }[action]
  const afterMove: typeof original = {
    ...original,
    payer: 'team',
    bytes: { personal: 100 - initial, team: 30 + initial, outside: 50 },
  }
  if (failure) {
    expect(rolledBack?.bases).toHaveLength(copy ? 3 : 2)
    expect(rolledBack?.docs).toHaveLength(3)
    expect(rolledBack?.tags).toHaveLength(2)
    const before = first === 'transfer' ? afterMove : original
    expect(rolledBack?.bytes[before.payer]).toBe(before.bytes[before.payer] + (copy ? 5 : 0))
    expect(committed).toEqual(first === 'standalone' ? original : afterMove)
    expect(mocks.enqueue).not.toHaveBeenCalled()
    expect(mocks.refresh).not.toHaveBeenCalled()
    expect(files).toEqual(expectedFiles)
    if (copy) {
      expect(events.slice(-3)).toEqual([`${before.payer}:5`, 'rollback', 'cleanup'])
      expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith([rolledBack?.docs[2].fileUrl])
    } else expect(events.slice(-3)).toEqual(['tag', 'document', 'rollback'])
    await fixture.retry()
  }

  const payer = first === 'writer' && !failure ? 'personal' : 'team'
  if (first !== 'standalone') {
    const moved = initial + (payer === 'personal' ? delta : 0)
    expect(movement).toEqual([
      'target',
      'lock:team',
      'lock:personal',
      'uploads',
      'docs:personal',
      'docs:team',
      `personal:${-moved}`,
      `team:${moved}`,
      'owner',
      'commit',
    ])
  }
  const lock = `lock:${payer}`
  const charge = `${payer}:${delta}`
  const dispatch = action === 'create' || (copy && source.processingStatus === 'pending')
  const docDelete = ['target', lock, 'marker', 'document', charge, 'commit', 'references']
  const copyStart = ['provider', 'source', 'target', 'list', lock, 'base']
  const expected = {
    upload: ['put', 'target', lock, charge, 'file', 'commit'],
    removeFile: ['target', 'file', lock, charge, 'commit', 'remove'],
    create: ['target', lock, 'tag', 'document', charge, 'commit'],
    delete: [...docDelete, 'cleanup'],
    bulk: docDelete,
    copy: [...copyStart, 'tag', 'document', charge, 'commit'],
    removeBase: ['target', 'list', lock, 'base', charge, 'commit'],
  }[action]
  if (dispatch) expected.push('enqueue')
  expect(events).toEqual(expected)
  const base = first === 'standalone' ? original : afterMove
  expect(committed.payer).toBe('team')
  expect(committed.bytes).toEqual({ ...base.bytes, team: base.bytes.team + delta })
  expect(committed.uploads).toEqual(
    action === 'removeFile'
      ? [original.uploads[1]]
      : action === 'upload'
        ? [
            ...original.uploads,
            { id: expect.any(String), workspaceId: 'target', key: 'new-key', size: 3 },
          ]
        : original.uploads
  )
  if (action === 'removeFile')
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ key: 'old-key', context: 'workspace' })
  if (action === 'delete') expectedFiles.delete(source.fileUrl)
  if (copy || action === 'create') {
    const knowledgeBaseId = copy ? committed.bases[2][0] : 'kb'
    const documentId = committed.docs[2].id
    const fileUrl = copy
      ? `/api/files/serve/target/${knowledgeBaseId}/a.txt?context=knowledge-base`
      : file.fileUrl
    const definition = copy ? ['tag1', 'existing'] : ['tag2', 'topic']
    expect(committed.bases).toEqual(
      copy ? [...original.bases, [knowledgeBaseId, 'target']] : original.bases
    )
    expect(committed.docs).toEqual([
      ...original.docs,
      { id: documentId, knowledgeBaseId, fileUrl, fileSize: 5 },
    ])
    expect(committed.tags).toEqual([
      ...original.tags,
      [expect.any(String), knowledgeBaseId, ...definition, 'text'],
    ])
    if (copy) expectedFiles.add(fileUrl)
    expect(mocks.cleanup).toHaveBeenCalledTimes(copy && failure ? 1 : 0)
    if (dispatch) {
      expect(mocks.enqueue).toHaveBeenCalledOnce()
      expect(mocks.enqueue.mock.calls[0][0]).toMatchObject({
        ...actor,
        payload: { documentId, knowledgeBaseId, docData: { fileUrl } },
      })
    }
  } else {
    expect(committed.docs).toEqual(
      action === 'bulk' || action === 'delete' ? [other] : original.docs
    )
    expect(committed.bases).toEqual(action === 'removeBase' ? [original.bases[1]] : original.bases)
    expect(committed.tags).toEqual(original.tags)
  }
  expect(files).toEqual(expectedFiles)
  if (action === 'removeBase')
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith('knowledge_base', 'target')
}

describe.each(['writer', 'transfer'] as const)('%s locks the workspace first', (first) => {
  it.each(['upload', 'removeFile', 'create', 'delete', 'bulk', 'removeBase', 'copy'] as const)(
    'settles %s once across both payers',
    (action) => exerciseStorage(action, first)
  )
})

describe.each(['standalone', 'writer', 'transfer'] as const)('writer rollback (%s)', (first) => {
  it('retries a tagged create after accounting fails', () =>
    exerciseStorage('create', first, 'accounting'))
  it('cleans only the failed copy before retry and dispatch', () =>
    exerciseStorage('copy', first, 'commit'))
})

it('cleans an uncommitted copy after revocation', () => exerciseStorage('revoked', 'standalone'))

describe('knowledge copy quota', () => {
  const capacity = 1024 ** 3

  it.each(['personal', 'pooled', 'individual'])('rejects full %s storage early', async (scope) => {
    const { committed, race } = storageFixture('copy', 'standalone')
    if (scope === 'personal') committed.payer = 'personal'
    else
      mocks.subscription.mockResolvedValue({
        tier: { ownerType: 'organization', storageLimitGb: 1, usageScope: scope },
      })
    committed.bytes[committed.payer] = capacity
    Object.assign(committed.docs[0], { processingStatus: 'pending' })
    const before = structuredClone(committed)
    await expect(race()).rejects.toThrow('Storage limit exceeded')
    expect(committed).toEqual(before)
    const { download, put, transaction, cleanup, refresh, enqueue } = mocks
    for (const mock of [download, put, transaction, cleanup, refresh, enqueue])
      expect(mock).not.toHaveBeenCalled()
  })

  it.each([
    ['a.txt', 'a.txt', 9],
    ['a b.txt', 'a-b.txt', 9],
    ['a!.txt', 'a?.txt', 9],
    ['a.txt', 'b.txt', 14],
  ] as const)('copies %s and %s at exactly %i bytes in both orders', async (a, b, bytes) => {
    for (const [first, second] of [
      [5, 9],
      [9, 5],
    ]) {
      const { committed, source, race, events } = storageFixture('copy', 'standalone')
      const left = { ...source, filename: a, fileSize: first }
      const right = { ...source, id: 'second', filename: b, fileSize: second }
      committed.docs.splice(0, 1, left, right)
      committed.bytes.team = capacity - bytes + 1
      await expect(race()).rejects.toThrow('Storage limit exceeded')
      expect(mocks.download).not.toHaveBeenCalled()
      expect(mocks.transaction).not.toHaveBeenCalled()
      committed.bytes.team--
      await race()
      expect(mocks.put).toHaveBeenCalledTimes(2)
      expect(committed.docs.slice(3).map((doc) => doc.fileSize)).toEqual([first, second])
      expect(committed.bytes.team).toBe(capacity)
      expect(events.filter((event) => event.startsWith('team:'))).toEqual([`team:${bytes}`])
    }
  })

  it.each(['empty', 'zero bytes', 'disabled'])('permits %s over quota', async (mode) => {
    const { committed, race } = storageFixture('copy', 'standalone', undefined, mode !== 'disabled')
    committed.bytes.team = capacity + 1
    if (mode === 'empty') committed.docs.shift()
    if (mode === 'zero bytes') committed.docs[0].fileSize = 0
    await race()
    expect(mocks.workspace).not.toHaveBeenCalled()
    expect(committed.bases).toHaveLength(3)
    expect(mocks.put).toHaveBeenCalledTimes(mode === 'empty' ? 0 : 1)
    expect(committed.bytes.team).toBe(capacity + 1)
  })

  it.each(['standalone', 'transfer'] as const)('rechecks locked quota (%s)', async (first) => {
    const { committed, files, race, events } = storageFixture('copy', first)
    Object.assign(committed.docs[0], { processingStatus: 'pending' })
    const expected = structuredClone(committed)
    expected.payer = 'team'
    expected.bytes.team = capacity
    const kept = new Set(files)
    if (first === 'transfer') {
      committed.bytes.team = capacity - 7
      expected.bytes.personal = 93
    } else {
      mocks.download.mockImplementationOnce(async () => {
        committed.bytes.team = capacity
        return Buffer.from('Hello')
      })
    }
    await expect(race()).rejects.toThrow('Storage limit exceeded')
    expect(mocks.workspace).toHaveBeenCalledExactlyOnceWith('target')
    expect(committed).toEqual(expected)
    const end = events.slice(-6)
    expect(end).toEqual(['lock:team', 'base', 'tag', 'document', 'rollback', 'cleanup'])
    const target = withKnowledgeStorageContext((await mocks.put.mock.results[0].value).path)
    expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith([target])
    expect(files).toEqual(kept)
    expect(mocks.refresh).not.toHaveBeenCalled()
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })
})

it('cleans the last shared file after overlapping single and bulk deletes by different payers', async () => {
  const { held, released, committed, files, other } = storageFixture('bulk', 'standalone')
  const single = deleteDocument('outside', 'other', 'req', { ...actor, workspaceId: 'outside' })
  await Promise.race([held.promise, single])
  await actions.bulk()
  expect(committed.docs).toEqual([other])
  expect(committed.bytes).toEqual({ personal: 100, team: 25, outside: 50 })
  expect(mocks.cleanup).not.toHaveBeenCalled()
  released.resolve()
  await single
  expect(committed.docs).toEqual([])
  expect(committed.bytes).toEqual({ personal: 100, team: 25, outside: 45 })
  expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith([other.fileUrl])
  expect(files.size).toBe(0)
})

it('cleans only unique stored URLs returned by the bulk delete', async () => {
  const { committed, source, other } = storageFixture('delete', 'standalone')
  const [doc] = committed.docs
  committed.docs.push(
    { ...doc, id: 'duplicate' },
    { ...doc, id: 'inline', fileUrl: 'data:text/plain,/api/files/serve/inline' }
  )
  const ids = ['doc', 'duplicate', 'inline', 'other']
  const result = await bulkDocumentOperation('kb', 'delete', ids, 'req', actor)
  expect(result.successCount).toBe(3)
  expect(committed.docs).toEqual([other])
  expect(committed.bytes.team).toBe(20)
  expect(mocks.cleanup).toHaveBeenCalledExactlyOnceWith([source.fileUrl])
})

it('skips reference checks and cleanup on rollback', async () => {
  const { original, committed } = storageFixture('delete', 'standalone', 'commit')
  await expect(actions.delete()).rejects.toThrow('commit failed')
  expect(committed).toEqual(original)
  expect(mocks.select).not.toHaveBeenCalled()
  expect(mocks.cleanup).not.toHaveBeenCalled()
})

it.each(['read', 'cleanup', 'provider'])(
  'logs a post-commit %s failure without failing deletion',
  async (step) => {
    const { committed, other } = storageFixture('delete', 'standalone')
    const failure = new Error(step)
    if (step === 'read') {
      mocks.select.mockImplementationOnce(() => {
        throw failure
      })
    } else if (step === 'provider') {
      const storage = await vi.importActual<typeof import('@/lib/knowledge/documents/storage')>(
        '@/lib/knowledge/documents/storage'
      )
      mocks.cleanup.mockImplementationOnce(storage.deleteKnowledgeDocumentFiles)
      mocks.remove.mockRejectedValueOnce(failure)
    } else mocks.cleanup.mockRejectedValueOnce(failure)
    await expect(actions.delete()).resolves.toMatchObject({ success: true })
    expect(committed.docs).toEqual([other])
    expect(committed.bytes.team).toBe(25)
    expect(mocks.cleanup).toHaveBeenCalledTimes(step === 'read' ? 0 : 1)
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('file'), failure)
  }
)

it('uses the Copilot review transaction after locking the workspace and before inserting a base', async () => {
  const events: string[] = []
  const tx = drizzle(async (sql) => {
    if (sql.endsWith('for update')) {
      events.push('workspace')
      return { rows: [['target', 'name', 'owner', 'user', 'payer']] }
    }
    if (sql.includes('pg_advisory_xact_lock')) events.push('list')
    if (sql.startsWith('insert into "knowledge_base"')) events.push('insert')
    return { rows: [] }
  })
  mocks.transaction.mockImplementation((write) => write(tx))
  mocks.permission.mockResolvedValue('admin')
  await createKnowledgeBase(
    {
      ...actor,
      name: 'test',
      embeddingModel: 'openai/text-embedding-3-small',
      embeddingDimension: 1536,
      chunkingConfig: { maxSize: 1024, minSize: 1, overlap: 200 },
    },
    'req',
    {
      beforeInsert: (store) => {
        expect(store).toBe(tx)
        events.push('review')
      },
    }
  )
  expect(events).toEqual(['workspace', 'list', 'review', 'insert'])
})
