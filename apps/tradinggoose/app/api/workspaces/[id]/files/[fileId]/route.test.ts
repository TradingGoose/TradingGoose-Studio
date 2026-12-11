/** @vitest-environment node */

import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  session: vi.fn(),
  providerDelete: vi.fn(),
  storageMutation: vi.fn(),
  workspaceReads: 0,
  revokeAtRead: 0,
  rows: [] as Record<string, unknown>[],
  permissions: [] as Record<string, unknown>[],
  workspaces: [] as Record<string, unknown>[],
  beforeMutation: () => {},
  commitError: false,
  lookupError: false,
  locked: false,
  bytes: 70,
  delta: 0,
  tail: Promise.resolve(),
  events: [] as string[],
  logError: vi.fn(),
  queryError: false,
  sql: [] as { table: string; text: string; params: unknown[]; operation: string }[],
  deletes: 0,
}))
function predicate(table: string, condition: SQL, operation: string) {
  const query = new PgDialect().sqlToQuery(condition)
  state.sql.push({ table, text: query.sql, params: query.params, operation })
  if (state.lookupError) throw new Error('Lookup failed')
  if (table === 'workspace') {
    expect(query.sql).toBe('"workspace"."id" = $1')
    state.workspaceReads++
    return state.workspaces.filter((row) => row.id === query.params[0])
  }
  if (table === 'permissions') {
    expect(query.sql).toContain('"permissions"."user_id" = $1')
    expect(query.sql).toContain('"permissions"."entity_type" = $2')
    expect(query.sql).toContain('"permissions"."entity_id" = $3')
    if (state.revokeAtRead && state.workspaceReads >= state.revokeAtRead) return []
    return state.permissions.filter(
      (row) =>
        row.userId === query.params[0] &&
        row.entityType === query.params[1] &&
        row.entityId === query.params[2]
    )
  }
  expect(table).toBe('workspace_file')
  if (query.params.length === 1 && query.sql.includes('workspace_id'))
    return state.rows.filter((row) => row.workspaceId === query.params[0])
  expect(query.sql).toContain('"workspace_file"."id" = $1')
  expect(query.sql).toContain('"workspace_file"."workspace_id" = $2')
  expect(query.params).toHaveLength(2)
  if (state.queryError) throw new Error('Database unavailable')
  const found = state.rows.filter(
    (row) => row.id === query.params[0] && row.workspaceId === query.params[1]
  )
  if (operation === 'delete') {
    state.deletes += found.length
    state.rows = state.rows.filter((row) => !found.includes(row))
  }
  return found
}
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: (table: Parameters<typeof getTableName>[0]) => ({
        where: (condition: SQL) => ({
          orderBy: async () => predicate(getTableName(table), condition, 'select'),
          limit: async (limit: number) =>
            predicate(getTableName(table), condition, 'select').slice(0, limit),
          then: (
            resolve: (rows: Record<string, unknown>[]) => unknown,
            reject: (error: unknown) => unknown
          ) =>
            Promise.resolve()
              .then(() => predicate(getTableName(table), condition, 'select'))
              .then(resolve, reject),
        }),
      }),
    }),
    delete: (table: Parameters<typeof getTableName>[0]) => ({
      where: (condition: SQL) => ({
        returning: async () => predicate(getTableName(table), condition, 'delete'),
      }),
    }),
  },
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: state.logError }),
}))
vi.mock('@/lib/billing/storage/tracking', () => ({
  getStorageUsage: async () => state.bytes,
  getStorageLimit: async () => 70,
}))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: async () => true }))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: async () => ({ tier: null }),
  getPersonalBillingSnapshot: vi.fn(),
}))
vi.mock('@/lib/auth/hybrid', () => ({
  AuthType: { SESSION: 'session', API_KEY: 'api_key', INTERNAL_JWT: 'internal_jwt' },
  checkHybridAuth: async () => ({ success: true, userId: 'current-writer' }),
}))
vi.mock('@/services/queue', () => ({ ExecutionLimiter: vi.fn() }))
vi.mock('@/lib/auth', () => ({ getSession: state.session }))
vi.mock('@/lib/billing/storage', () => ({
  withWorkspaceStorage: async (ids: string[], mutate: (tx: unknown) => unknown) => {
    state.storageMutation(ids)
    const before = state.tail
    let release!: () => void
    state.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await before
    state.beforeMutation()
    const snapshot = structuredClone(state.rows)
    state.locked = true
    try {
      const result = await mutate((await import('@tradinggoose/db')).db)
      if (state.commitError) throw new Error('Transaction failed')
      const delta = snapshot.length - state.rows.length
      state.delta += delta
      state.bytes -= delta * 70
      state.events.push('commit')
      return result
    } catch (error) {
      state.rows = snapshot
      state.events.push('rollback')
      throw error
    } finally {
      state.locked = false
      state.events.push('unlock')
      release()
    }
  },
  checkStorageQuota: vi.fn(),
  getUserStorageUsage: vi.fn(),
  getUserStorageLimit: vi.fn(),
}))
vi.mock('@/lib/env', () => ({
  env: {
    STORAGE_PROVIDER: 'vercel',
    VERCEL_BLOB_READ_WRITE_TOKEN: 'synthetic-token',
    VERCEL_BLOB_ACCESS: 'private',
  },
}))
vi.mock('@/lib/uploads', () => ({ getServePathPrefix: () => '/api/files/serve/vercel/' }))
vi.mock('@vercel/blob', () => ({ del: state.providerDelete, get: vi.fn(), put: vi.fn() }))

import { GET as readUsage } from '@/app/api/users/me/usage-limits/route'
import { GET as listFiles } from '@/app/api/workspaces/[id]/files/route'
import { DELETE } from './route'

const actor = 'current-writer'
const workspaceId = 'workspace-1'
const fileId = 'file-1'
const original = () => ({
  id: fileId,
  workspaceId,
  name: 'owned.png',
  key: 'flat-shared-private-key.png',
  size: 70,
  type: 'image/png',
  uploadedBy: 'original-uploader',
  uploadedAt: new Date(0),
})
const permission = (permissionType = 'write', id = workspaceId) => ({
  userId: actor,
  entityType: 'workspace',
  entityId: id,
  permissionType,
})
const call = (id = workspaceId, file = fileId) =>
  DELETE(
    new NextRequest(`https://studio.example/api/workspaces/${id}/files/${file}`, {
      method: 'DELETE',
    }),
    { params: Promise.resolve({ id, fileId: file }) }
  )
const noMutation = () => {
  expect(state.providerDelete).not.toHaveBeenCalled()
  expect(state.deletes).toBe(0)
  expect(state.storageMutation).not.toHaveBeenCalled()
  expect(state.rows).toHaveLength(1)
}
beforeEach(() => {
  vi.resetAllMocks()
  state.workspaceReads = 0
  state.revokeAtRead = 0
  state.beforeMutation = () => {}
  state.commitError = false
  state.lookupError = false
  state.locked = false
  state.bytes = 70
  state.delta = 0
  state.tail = Promise.resolve()
  state.events = []
  state.queryError = false
  state.sql = []
  state.deletes = 0
  state.session.mockResolvedValue({ user: { id: actor } })
  state.providerDelete.mockImplementation(async () => {
    expect(state.locked).toBe(false)
    state.events.push('provider')
  })
  state.storageMutation.mockResolvedValue(undefined)
  state.workspaces = [
    {
      id: workspaceId,
      ownerId: 'different-owner',
      billingOwnerType: 'user',
      billingOwnerUserId: 'different-owner',
      name: 'Synthetic workspace',
    },
  ]
  state.permissions = [permission()]
  state.rows = [original()]
})

describe('canonical workspace-file deletion actual route/helper/guard', () => {
  it.each(['write', 'admin'])(
    'allows the current %s writer only through the exact row, DELETE purpose and scoped row/counter commit before the actual provider',
    async (level) => {
      state.permissions = [permission(level)]
      const response = await call()
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ success: true })
      expect(state.workspaceReads).toBe(3)
      expect(state.providerDelete).toHaveBeenCalledExactlyOnceWith(original().key, {
        token: 'synthetic-token',
      })
      expect(state.sql.filter((query) => query.table === 'workspace_file')).toEqual([
        expect.objectContaining({ operation: 'delete', params: [fileId, workspaceId] }),
      ])
      expect(state.rows).toEqual([])
      expect(state.storageMutation).toHaveBeenCalledExactlyOnceWith([workspaceId])
    }
  )
  it('allows a current workspace owner without manufacturing a permission row', async () => {
    state.workspaces[0].ownerId = actor
    state.permissions = []
    expect((await call()).status).toBe(200)
    expect(state.workspaceReads).toBe(3)
    expect(state.providerDelete).toHaveBeenCalledOnce()
  })
  it('refuses an unauthenticated caller before DB/provider/counter mutation', async () => {
    state.session.mockResolvedValue(null)
    expect((await call()).status).toBe(401)
    expect(state.sql).toEqual([])
    noMutation()
  })
  it.each(['read', 'revoked', 'absent-workspace'])(
    'refuses %s authorization before row lookup and transport',
    async (mode) => {
      if (mode === 'read') state.permissions = [permission('read')]
      if (mode === 'revoked') state.permissions = []
      if (mode === 'absent-workspace') state.workspaces = []
      expect((await call()).status).toBe(403)
      expect(state.sql.some((query) => query.table === 'workspace_file')).toBe(false)
      noMutation()
    }
  )
  it('rechecks fresh authorization between the route and helper and preserves the object on revocation', async () => {
    state.revokeAtRead = 2
    expect((await call()).status).toBe(403)
    expect(state.workspaceReads).toBe(2)
    expect(state.sql.some((query) => query.table === 'workspace_file')).toBe(false)
    noMutation()
  })
  it.each(['wrong-workspace', 'wrong-file', 'missing-row'])(
    'B3.2 authorized %s is an absent scoped DELETE without a provider target',
    async (mode) => {
      if (mode === 'wrong-workspace')
        state.workspaces.push({ id: 'other-workspace', ownerId: actor, billingOwnerType: 'user' })
      if (mode === 'missing-row') state.rows = []
      const response = await call(
        mode === 'wrong-workspace' ? 'other-workspace' : workspaceId,
        mode === 'wrong-file' ? 'other-file' : fileId
      )
      expect(response.status).toBe(200)
      expect(state.providerDelete).not.toHaveBeenCalled()
      expect(state.deletes).toBe(0)
      expect(state.delta).toBe(0)
      expect(state.sql.find((query) => query.table === 'workspace_file')).toMatchObject({
        operation: 'delete',
        params: [
          mode === 'wrong-file' ? 'other-file' : fileId,
          mode === 'wrong-workspace' ? 'other-workspace' : workspaceId,
        ],
      })
    }
  )
  it('L3 transaction authorization denies a departed writer before physical deletion at the actual API boundary', async () => {
    state.revokeAtRead = 3
    expect((await call()).status).toBe(403)
    expect(state.workspaceReads).toBe(3)
    expect(state.storageMutation).toHaveBeenCalledExactlyOnceWith([workspaceId])
    expect(state.providerDelete).not.toHaveBeenCalled()
    expect(state.deletes).toBe(0)
    expect(state.rows).toHaveLength(1)
  })
  it('L3 keeps the committed logical deletion and successful response when provider cleanup fails after commit', async () => {
    state.providerDelete.mockRejectedValueOnce(new Error('Provider refused deletion'))
    const response = await call()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(state.providerDelete).toHaveBeenCalledOnce()
    expect(state.deletes).toBe(1)
    expect(state.bytes).toBe(0)
    expect(state.logError).toHaveBeenCalledWith(
      'Workspace file cleanup failed after logical deletion',
      expect.objectContaining({
        workspaceId,
        fileId,
        key: original().key,
        context: 'workspace',
        error: expect.any(Error),
      })
    )
    expect(state.storageMutation).toHaveBeenCalledExactlyOnceWith([workspaceId])
    expect(state.rows).toEqual([])
    expect(state.storageMutation.mock.invocationCallOrder[0]).toBeLessThan(
      state.providerDelete.mock.invocationCallOrder[0]
    )
  })
  it('treats an authorized already-absent file as a successful no-op with no provider call or row restoration', async () => {
    state.rows = []
    const response = await call()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true })
    expect(state.providerDelete).not.toHaveBeenCalled()
    expect(state.deletes).toBe(0)
    expect(state.storageMutation).toHaveBeenCalledExactlyOnceWith([workspaceId])
    expect(state.delta).toBe(0)
    expect(state.rows).toEqual([])
  })
  it.each(['lookup', 'delete', 'commit'])(
    'B3.2 %s failure stays unsuccessful without provider deletion or counter change',
    async (failure) => {
      state.lookupError = failure === 'lookup'
      state.queryError = failure === 'delete'
      state.commitError = failure === 'commit'
      expect((await call()).status).toBe(500)
      expect(state.rows).toEqual([original()])
      expect(state.bytes).toBe(70)
      expect(state.delta).toBe(0)
      expect(state.providerDelete).not.toHaveBeenCalled()
    }
  )
  it('B3.1 cleanup uses only the transaction-returned target after a lock waiter resumes', async () => {
    state.beforeMutation = () => {
      state.rows[0].key = 'current-key.png'
    }
    expect((await call()).status).toBe(200)
    expect(state.providerDelete).toHaveBeenCalledWith('current-key.png', {
      token: 'synthetic-token',
    })
    expect(
      state.sql.filter((row) => row.table === 'workspace_file').map((row) => row.operation)
    ).toEqual(['delete'])
  })
  it('B3.2/B3.3 duplicate deletion succeeds while first cleanup is pending with one target and one delta', async () => {
    let entered!: () => void
    let finish!: () => void
    const cleanup = new Promise<void>((resolve) => {
      entered = resolve
    })
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    state.providerDelete.mockImplementationOnce(async () => {
      expect(state.locked).toBe(false)
      expect(state.events).toEqual(['commit', 'unlock'])
      entered()
      await pending
    })
    const first = call()
    await cleanup
    expect(state.rows).toEqual([])
    expect(state.bytes).toBe(0)
    const listing = await listFiles(
      new NextRequest(`https://studio.example/api/workspaces/${workspaceId}/files`),
      { params: Promise.resolve({ id: workspaceId }) }
    )
    expect(await listing.json()).toMatchObject({ success: true, files: [] })
    const usage = await readUsage(
      new NextRequest(`https://studio.example/api/users/me/usage-limits?workspaceId=${workspaceId}`)
    )
    expect(await usage.json()).toMatchObject({ success: true, storage: { usedBytes: 0 } })
    expect((await call()).status).toBe(200)
    expect(state.delta).toBe(1)
    expect(state.providerDelete).toHaveBeenCalledOnce()
    finish()
    expect((await first).status).toBe(200)
  })
})
