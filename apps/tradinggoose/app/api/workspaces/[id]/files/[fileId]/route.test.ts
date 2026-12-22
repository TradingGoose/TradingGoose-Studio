/** @vitest-environment node */

import { drizzle } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { cleanupExpiredIdempotencyKeys } from '@/lib/idempotency/cleanup'
import { uploadWorkspaceFile } from '@/lib/uploads/contexts/workspace'
import { DELETE } from './route'

const f = vi.hoisted(() => ({
  session: vi.fn(),
  query: vi.fn(),
  transaction: vi.fn(),
  lock: vi.fn(),
  deleting: vi.fn(),
  record: vi.fn(),
  change: vi.fn(),
  commit: vi.fn(),
  remove: vi.fn(),
  put: vi.fn(),
  subscription: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: Object.assign((await import('drizzle-orm/pg-proxy')).drizzle(f.query), {
    transaction: f.transaction,
  }),
}))
vi.mock('@/lib/auth', () => ({ getSession: f.session }))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: () => true }))
vi.mock('@/lib/billing/core/billing', () => ({ getOrganizationSubscription: f.subscription }))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: () => ({ tier: { ownerType: 'user', storageLimitGb: 1 } }),
}))
vi.mock('@/lib/env', () => ({
  env: {
    STORAGE_PROVIDER: 'vercel',
    VERCEL_BLOB_READ_WRITE_TOKEN: 'synthetic-token',
    VERCEL_BLOB_ACCESS: 'private',
  },
}))
vi.mock('@vercel/blob', () => ({ del: f.remove, get: vi.fn(), put: f.put }))

const actor = 'current-writer'
const workspaceId = 'workspace-1'
const fileId = 'file-1'
const file = { id: fileId, workspaceId, key: 'flat-shared-private-key.png', size: 70 }
let live: boolean
let balance: number
let receiptId: string
const namespace = 'workspace-file-delete'
let pending: string | undefined
let staged: { live: boolean; balance: number; pending?: string }
let owner: string | null
let grant: string | null
let team: string | null
let returned: typeof file
const uploadText = () =>
  uploadWorkspaceFile(workspaceId, actor, Buffer.from('abc'), 'a.txt', 'text')
const call = (id = workspaceId, file = fileId) =>
  DELETE(
    new NextRequest(`https://studio.example/api/workspaces/${id}/files/${file}`, {
      method: 'DELETE',
    }),
    { params: Promise.resolve({ id, fileId: file }) }
  )

async function read(sql: string, params: unknown[], locked = false) {
  if (sql.includes('from "idempotency_key"')) {
    return { rows: pending && !sql.includes('created_at') ? [[receiptId, namespace]] : [] }
  }
  if (sql.includes('from "workspace_file"')) return { rows: locked && live ? [[fileId]] : [] }
  if (sql.includes('from "user_stats"')) {
    expect(params).toEqual(['payer'])
    return { rows: [[balance]] }
  }
  if (sql.includes('from "workspace"')) {
    expect(sql).toContain('"workspace"."id" = $1')
    if (locked) {
      expect(sql).toContain('for update')
      await f.lock()
    }
    const payer = team ? ['organization', null, team] : ['user', 'payer', null]
    return { rows: owner ? [[params[0], 'Workspace', owner, ...payer]] : [] }
  }
  if (sql.includes('from "member"')) {
    expect(params.slice(0, 2)).toEqual(['team', actor])
    return { rows: [] }
  }
  expect(sql).toContain('from "permissions"')
  expect(sql).toContain('"permissions"."user_id" = $1')
  expect(sql).toContain('"permissions"."entity_type" = $2')
  expect(sql).toContain('"permissions"."entity_id" = $3')
  expect(params.slice(0, 2)).toEqual([actor, 'workspace'])
  return { rows: grant && params[2] === workspaceId ? [[grant]] : [] }
}

const tx = drizzle(async (sql, params) => {
  if (sql.startsWith('insert into "idempotency_key"')) {
    if (params[2] === JSON.stringify('stored-key')) receiptId = params[0]
    else expect(params).toEqual([receiptId, namespace, JSON.stringify(file.key)])
    await f.record()
    staged.pending = params[2]
    return { rows: [] }
  }
  if (sql.startsWith('delete from "idempotency_key"')) {
    expect(params[0]).toBe(namespace)
    if (!staged.pending || params[1] !== receiptId) return { rows: [] }
    const key = staged.pending
    staged.pending = undefined
    return { rows: [[key]] }
  }
  if (sql.includes('"storage_used_bytes"')) {
    const table = team ? 'organization' : 'user_stats'
    expect(sql).toContain(`"${table}"`)
    expect(params.at(-1)).toBe(team ?? 'payer')
    if (sql.startsWith('select')) expect(sql).toContain('for no key update')
    else {
      expect(sql).toContain('update')
      await f.change(table, ...params)
      staged.balance += params[0]
    }
    return { rows: [[staged.balance]] }
  }
  if (sql.startsWith('insert into "workspace_file"')) {
    expect(params.slice(1, 5)).toEqual([workspaceId, 'a.txt', 'stored-key', 3])
    staged.live = true
    return { rows: [] }
  }
  if (!sql.startsWith('delete')) return read(sql, params, true)
  expect(sql).toContain('delete from "workspace_file"')
  expect(sql).toContain('"workspace_file"."id" = $1')
  expect(sql).toContain('"workspace_file"."workspace_id" = $2')
  expect(sql).toContain('returning "id", "workspace_id", "key", "size"')
  await f.deleting()
  if (!staged.live || params[0] !== fileId || params[1] !== workspaceId) return { rows: [] }
  staged.live = false
  return { rows: [Object.values(returned)] }
})
beforeEach(() => {
  vi.resetAllMocks()
  owner = 'different-owner'
  team = null
  grant = 'write'
  live = true
  pending = undefined
  receiptId = `${workspaceId}/${fileId}`
  balance = 100
  returned = file
  f.session.mockResolvedValue({ user: { id: actor } })
  f.query.mockImplementation((sql, params) => read(sql, params))
  f.subscription.mockResolvedValue({ tier: { ownerType: 'organization', storageLimitGb: 1 } })
  f.transaction.mockImplementation(async (write) => {
    staged = { live, balance, pending }
    const key = await write(tx)
    await f.commit()
    live = staged.live
    balance = staged.balance
    pending = staged.pending
    return key
  })
})

it.each(['write', 'admin'])('debits the locked payer before %s cleanup', async (level) => {
  grant = level
  const response = await call()
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ success: true })
  expect(f.lock).toHaveBeenCalledOnce()
  expect(f.change).toHaveBeenCalledExactlyOnceWith('user_stats', -70, 'payer')
  expect(f.change).toHaveBeenCalledBefore(f.commit)
  expect(f.commit).toHaveBeenCalledBefore(f.remove)
  expect(f.remove).toHaveBeenCalledExactlyOnceWith(file.key, { token: 'synthetic-token' })
  expect(live).toBe(false)
})

it('allows a current personal owner without manufacturing a permission row', async () => {
  owner = actor
  grant = null
  expect((await call()).status).toBe(200)
  expect(f.remove).toHaveBeenCalledOnce()
})

it.each(['unauthenticated', 'read', 'revoked', 'absent workspace', 'retained team creator'])(
  'rejects %s before mutation',
  async (mode) => {
    if (mode === 'unauthenticated') f.session.mockResolvedValue(null)
    if (mode === 'read') grant = 'read'
    if (mode === 'revoked') grant = null
    if (mode === 'absent workspace') owner = null
    if (mode === 'retained team creator') {
      owner = actor
      grant = null
      team = 'team'
    }
    expect((await call()).status).toBe(mode === 'unauthenticated' ? 401 : 403)
    if (mode === 'unauthenticated') expect(f.query).not.toHaveBeenCalled()
    if (mode === 'retained team creator')
      expect(f.query.mock.calls.some(([sql]) => sql.includes('from "member"'))).toBe(true)
    expect(f.transaction).not.toHaveBeenCalled()
    expect(f.remove).not.toHaveBeenCalled()
  }
)

it('debits the transferred payer when deletion waits on the workspace lock', async () => {
  let release!: () => void
  const transfer = new Promise<void>((resolve) => {
    release = resolve
  })
  f.lock.mockReturnValueOnce(transfer)
  const deleting = call()
  await vi.waitFor(() => expect(f.lock).toHaveBeenCalledOnce())
  expect(f.change).not.toHaveBeenCalled()
  team = 'team'
  release()
  expect((await deleting).status).toBe(200)
  expect(f.change).toHaveBeenCalledExactlyOnceWith('organization', -70, 'team')
})

it.each(['grant', 'id', 'workspaceId'])('rolls back mismatched %s under lock', async (field) => {
  if (field === 'grant')
    f.lock.mockImplementationOnce(() => {
      grant = null
    })
  else returned = { ...file, [field]: 'malformed-off-scope' }
  expect((await call()).status).toBe(403)
  if (field === 'grant') expect(f.deleting).not.toHaveBeenCalled()
  expect(f.commit).not.toHaveBeenCalled()
  expect(f.change).not.toHaveBeenCalled()
  expect(f.remove).not.toHaveBeenCalled()
  expect(live).toBe(true)
})

it('treats authorized absence as success without deleting a different row', async () => {
  owner = actor
  expect((await call('other-workspace')).status).toBe(200)
  expect((await call(workspaceId, 'other-file')).status).toBe(200)
  expect(live).toBe(true)
  expect(f.change).not.toHaveBeenCalled()
  expect(f.remove).not.toHaveBeenCalled()
})

it.each(['deleting', 'change', 'record', 'commit'] as const)(
  'retries after %s failure',
  async (step) => {
    f[step].mockRejectedValueOnce(new Error('Database unavailable'))
    expect((await call()).status).toBe(500)
    expect(balance).toBe(100)
    expect(live).toBe(true)
    expect(f.remove).not.toHaveBeenCalled()
    expect((await call()).status).toBe(200)
    expect(balance).toBe(30)
    expect(live).toBe(false)
    expect(f.remove).toHaveBeenCalledOnce()
  }
)

it.each(['storage', 'acknowledgement'])(
  'retains the exact key on %s failure until retry',
  async (failure) => {
    if (failure === 'storage')
      f.remove.mockRejectedValueOnce(new Error('Provider refused deletion'))
    else f.commit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Commit failed'))
    const response = await call()
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      success: false,
      error: 'File deletion could not be confirmed',
    })
    expect(pending).toBe(JSON.stringify(file.key))
    expect(balance).toBe(30)
    expect(live).toBe(false)
    grant = null
    expect((await call()).status).toBe(403)
    grant = 'write'
    expect((await call(workspaceId, 'other-file')).status).toBe(200)
    expect(f.remove).toHaveBeenCalledOnce()
    expect((await call()).status).toBe(200)
    expect(pending).toBeUndefined()
    expect((await call()).status).toBe(200)
    expect(f.remove.mock.calls.map(([key]) => key)).toEqual([file.key, file.key])
    expect(f.change).toHaveBeenCalledOnce()
  }
)

it('finishes a failed deletion during cleanup without a browser retry', async () => {
  f.remove.mockRejectedValue(new Error('Storage error'))
  expect((await call()).status).toBe(500)
  await expect(cleanupExpiredIdempotencyKeys({ maxAgeSeconds: 0 })).rejects.toThrow(
    'File deletion could not be confirmed'
  )
  expect(pending).toBe(JSON.stringify(file.key))
  f.remove.mockResolvedValue(undefined)
  await cleanupExpiredIdempotencyKeys()
  expect(pending).toBeUndefined()
  expect(f.remove).toHaveBeenCalledTimes(3)
  expect(f.change).toHaveBeenCalledOnce()
})

it.each([true, false])(
  'protects saved uploads and retries rejected upload cleanup (committed %s)',
  async (committed) => {
    live = false
    f.put.mockResolvedValue({ pathname: 'stored-key' })
    f.commit.mockImplementationOnce(() => {
      if (committed) {
        live = true
        balance = 103
      }
      throw new Error('Lost acknowledgement')
    })
    f.remove.mockRejectedValueOnce(new Error('Storage unavailable'))
    await expect(uploadText()).rejects.toThrow(
      committed ? 'Lost acknowledgement' : 'File deletion could not be confirmed'
    )
    await cleanupExpiredIdempotencyKeys()
    expect(f.remove.mock.calls.map(([key]) => key)).toEqual(
      committed ? [] : ['stored-key', 'stored-key']
    )
    expect(balance).toBe(committed ? 103 : 100)
  }
)

it.each([
  ['allowed', ''],
  ['quota', 'Storage limit'],
  ['revoked', 'access denied'],
  ['commit', 'Commit failed'],
])(
  'rechecks the new team after provider upload and cleans up only a rejected object (%s)',
  async (mode, reason) => {
    live = false
    let finish!: () => void
    const put = new Promise((resolve) => {
      finish = () => resolve({ pathname: 'stored-key' })
    })
    f.put.mockReturnValueOnce(put)
    const upload = uploadText()
    await vi.waitFor(() => expect(f.put).toHaveBeenCalledOnce())
    expect(f.transaction).not.toHaveBeenCalled()
    team = 'team'
    if (mode === 'quota') f.subscription.mockResolvedValueOnce(null)
    if (mode === 'revoked') grant = null
    if (mode === 'commit') f.commit.mockRejectedValueOnce(new Error('Commit failed'))
    finish()
    if (mode === 'allowed') {
      await expect(upload).resolves.toMatchObject({ key: 'stored-key' })
      expect(f.change).toHaveBeenCalledExactlyOnceWith('organization', 3, 'team')
      expect(live).toBe(true)
      expect(balance).toBe(103)
      expect(f.remove).not.toHaveBeenCalled()
    } else {
      await expect(upload).rejects.toThrow(reason)
      expect(live).toBe(false)
      expect(balance).toBe(100)
      expect(f.remove).toHaveBeenCalledExactlyOnceWith('stored-key', { token: 'synthetic-token' })
    }
  }
)
