/** @vitest-environment node */
import { subscription, workflowExecutionLogs } from '@tradinggoose/db/schema'
import { getTableColumns } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pg-proxy'
import { beforeEach, expect, it, vi } from 'vitest'
import { cleanupExpiredIdempotencyKeys } from '@/lib/idempotency/cleanup'
import { createDocumentRecords } from '@/lib/knowledge/documents/service'
import { executionLogger } from '@/lib/logs/execution/logger'
import type { InferenceFacts } from '@/lib/mastra/result'
import type { OrganizationTransaction } from '@/lib/organization/admission'
import {
  deleteWorkspaceFile,
  uploadWorkspaceFile,
} from '@/lib/uploads/contexts/workspace/workspace-file-manager'
import {
  updateWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
} from '@/lib/workspaces/billing-owner'
import { runYjsRevocationTransaction } from '@/lib/yjs/server/revocation-fence'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { PUT } from '@/app/api/organizations/[id]/members/[memberId]/route'
import { DELETE } from '@/app/api/workspaces/[id]/route'
import { checkStorageQuota } from './limits'
import { changeFileStorage, transferWorkspaceStorage, withKnowledgeStorage } from './tracking'

const f = vi.hoisted(() => ({
  read: vi.fn(),
  gate: vi.fn(),
  team: vi.fn(),
  personal: vi.fn(),
  transaction: vi.fn(),
  fence: vi.fn(),
  workspaces: vi.fn(),
  writer: vi.fn(),
  session: vi.fn(),
  cleanup: vi.fn(),
  lock: vi.fn(),
  delta: vi.fn(),
  assets: vi.fn(),
  transferLock: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: Object.assign((await import('drizzle-orm/pg-proxy')).drizzle(f.read), {
    transaction: f.writer,
  }),
  organizationAdmissionDb: { transaction: f.transaction },
}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({ runYjsDrainFencedTransaction: f.fence }))
vi.mock('@/lib/auth', () => ({ getSession: f.session }))
vi.mock('@/lib/uploads/core/storage-service', () => ({
  uploadFile: async () => ({ key: 'new-key' }),
  deleteFile: f.cleanup,
}))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({}))
vi.mock('@/app/api/knowledge/utils', () => ({}))
vi.mock('@/lib/billing/core/organization', () => ({}))
vi.mock('@/lib/workspaces/service', () => ({ getUserWorkspaces: f.workspaces }))
vi.mock('@/lib/logs/execution/cleanup', () => ({ deleteExecutionLogAssets: f.assets }))
vi.mock('@/lib/mastra/workflow-memory', () => ({ deleteWorkflowMemories: vi.fn() }))
vi.mock('@/lib/execution/pending-execution', () => ({}))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({ SAVED_ENTITY_LIST_LOCK_KINDS: [] }))
vi.mock('@/app/api/saved-entity-error-response', () => ({
  createSavedEntityErrorResponse: () => null,
}))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: f.gate }))
vi.mock('@/lib/billing/core/billing', () => ({ getOrganizationSubscription: f.team }))
vi.mock('@/lib/billing/core/subscription', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/core/subscription')>()),
  getActiveSubscriptionForReference: f.personal,
}))

const A = { type: 'user', userId: 'A' } as const
const B = { type: 'user', userId: 'B' } as const
const T = { type: 'organization', organizationId: 'T' } as const
const GB = 1024 ** 3
const account = (owner: WorkspaceBillingOwner) =>
  owner.type === 'user' ? owner.userId : owner.organizationId
const file = (workspaceId: string, payer: string, size: number, key = 'shared') => ({
  workspaceId,
  payer,
  size,
  url: `/api/files/serve/${key}`,
})
const initial = (owner: WorkspaceBillingOwner = A) => ({
  deleted: '',
  oldOwner: A as WorkspaceBillingOwner,
  role: 'admin',
  grant: 'write',
  owner,
  name: 'old',
  bytes: { A: 200, B: 20, T: 30 } as Record<string, number>,
  logs: [] as ReturnType<typeof historicalLog>[],
  costs: {} as Record<string, number>,
  uploads: [30, 70],
  inline: [10, 10],
  stored: [file('ws', account(owner), 50), file('ws', account(owner), 50)],
})
let data: ReturnType<typeof initial>
let failure: 'write' | 'commit' | 'settlement' | 'delete' | 'assets' | undefined
const locks: string[] = []
function workspaceRow(state: typeof data, id: string) {
  const owner = id === 'old' ? state.oldOwner : state.owner
  return [
    id,
    state.name,
    'A',
    owner.type,
    owner.type === 'user' ? owner.userId : null,
    owner.type === 'organization' ? owner.organizationId : null,
  ]
}

async function lockedWorkspace(state: typeof data, sql: string, id: string) {
  expect(sql).toContain('for update')
  await f.lock('workspace', id)
  Object.assign(state, structuredClone(data))
  return { rows: data.deleted === id ? [] : [workspaceRow(state, id)] }
}

function connection(state: typeof data, wait?: (id: string) => Promise<void>) {
  return drizzle(async (sql, p) => {
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] }
    if (sql.includes('from "member"') || sql.includes('from "permissions"'))
      return { rows: [['admin']] }
    if (sql.includes('from "workspace"')) return lockedWorkspace(state, sql, p[0])
    if (sql.startsWith('update "workspace"')) {
      const [name, type, userId, organizationId] = p
      state.name = name
      state.owner = type === 'user' ? { type, userId } : { type, organizationId }
      return { rows: [workspaceRow(state, 'ws')] }
    }
    return storageQuery(state, sql, p, wait)
  }) as unknown as OrganizationTransaction
}

async function storageQuery(
  state: typeof data,
  sql: string,
  p: any[],
  wait?: (id: string) => Promise<void>
) {
  if (sql.includes('from "workspace_file"')) {
    expect(sql).toMatch(/sum\(.*"size"\).*"workspace_id" =/)
    if (p[0] === 'old') return { rows: [[2]] }
    return { rows: [[state.uploads.reduce((a, b) => a + b, 0)]] }
  }
  if (sql.includes('from "document"')) {
    const ws = p[0]
    const payer = p[5]
    expect(sql).toContain(
      'max("document"."file_size") - coalesce(max("document"."file_size") filter (where "workspace"."id" <> $1), 0)'
    )
    expect(sql).toContain(
      '"document"."deleted_at" is null and "knowledge_base"."deleted_at" is null'
    )
    const column = payer === 'T' ? 'billing_owner_organization_id' : 'billing_owner_user_id'
    expect(sql).toContain(
      `("workspace"."id" = $2 and "document"."file_url" like $3) or ("document"."file_url" like $4 and ("workspace"."id" = $5 or "workspace"."${column}" = $6))`
    )
    expect(sql).toContain(
      'group by case when "document"."file_url" like $7 then "document"."id" else "document"."file_url" end'
    )
    expect(p).toEqual([ws, ws, 'data:%', '%/api/files/serve/%', ws, payer, 'data:%'])
    // Read Committed sees this workspace's staged writes and siblings committed before this query.
    const here = state.stored.filter((row) => row.workspaceId === ws)
    const others = data.stored.filter((row) => row.workspaceId !== ws && row.payer === payer)
    const maxSize = (rows: typeof here, url: string) =>
      Math.max(0, ...rows.filter((row) => row.url === url).map((row) => row.size))
    let bytes = ws === 'ws' ? state.inline.reduce((a, b) => a + b, 0) : 0
    for (const url of new Set(here.map((row) => row.url)))
      bytes += Math.max(0, maxSize(here, url) - maxSize(others, url))
    return { rows: [[bytes]] }
  }
  const id = p.at(-1)
  const team = id === 'T'
  expect(sql).toContain(team ? '"organization"' : '"user_stats"')
  expect(sql).toContain(team ? '"id" =' : '"user_id" =')
  if (sql.startsWith('select')) {
    expect(sql).toContain('for no key update')
    locks.push(id)
    await wait?.(id)
    if (state !== data && id in data.bytes) state.bytes[id] = data.bytes[id]
    if (!(id in state.bytes)) return { rows: [] }
  } else {
    expect(sql).toMatch(/set "storage_used_bytes" = greatest\(0, .*"storage_used_bytes" \+ /)
    if (failure === 'write' && team) return { rows: [] }
    f.delta(id, p[0])
    state.bytes[id] = Math.max(0, state.bytes[id] + p[0])
  }
  return { rows: [[state.bytes[id]]] }
}

beforeEach(() => {
  data = initial()
  failure = undefined
  locks.length = 0
  vi.clearAllMocks()
  f.lock.mockReset()
  f.workspaces.mockResolvedValue(['old', 'ws'])
  f.fence.mockImplementation(async ({ workspaceIds }, write, tx) => {
    await f.lock('fence', workspaceIds)
    return tx ? write(tx) : f.writer(write)
  })
  f.session.mockResolvedValue({ user: { id: 'A' } })
  f.transferLock.mockReset()
  f.read.mockImplementation(() => {
    throw new Error('unexpected general pool read')
  })
  f.gate.mockReturnValue(true)
  f.team.mockReturnValue({
    tier: { ownerType: 'organization', storageLimitGb: 1, usageScope: 'individual' },
  })
  f.personal.mockReturnValue({ tier: { ownerType: 'user', storageLimitGb: 1 } })
  f.transaction.mockImplementation(async (write) => {
    const staged = structuredClone(data)
    const touched = new Set<string>()
    const result = await write(
      connection(staged, (id) => {
        touched.add(id)
        return f.transferLock(id)
      })
    )
    if (failure === 'commit') throw new Error('commit failed')
    // Publish only the columns written by this transfer.
    const { owner, name } = staged
    Object.assign(data, { owner, name })
    for (const row of data.stored) if (row.workspaceId === 'ws') row.payer = account(owner)
    for (const id of touched) data.bytes[id] = staged.bytes[id]
    return result
  })
})

const move = (billingOwner: WorkspaceBillingOwner) =>
  updateWorkspaceBillingOwner({
    workspaceId: 'ws',
    workspaceOwnerId: 'A',
    actingUserId: 'A',
    sourceOrganizationId: data.owner.type === 'organization' ? data.owner.organizationId : null,
    billingOwner,
    updates: { name: 'new' },
  })

it('moves the locked payer A → B → T → A without changing the creator or refusing over-quota release', async () => {
  await move(B)
  expect(data.bytes).toEqual({ A: 30, B: 190, T: 30 })
  await move(B)
  expect(locks).toEqual(['A', 'B'])
  await move(T)
  expect(data.bytes).toEqual({ A: 30, B: 20, T: 200 })
  data.bytes.A = GB
  f.team.mockReturnValue(null)
  expect(await move(A)).toMatchObject({ ownerId: 'A', billingOwnerUserId: 'A' })
  expect(data.bytes).toEqual({ A: GB + 170, B: 20, T: 30 })
  expect(locks).toEqual(['A', 'B', 'T', 'B', 'T', 'A'])
  expect(f.read).not.toHaveBeenCalled()
  expect(f.personal).not.toHaveBeenCalled()
  const tx = connection(data)
  f.personal.mockImplementationOnce(() => {
    expect(locks).toHaveLength(6)
    return { tier: { ownerType: 'user', storageLimitGb: 1 } }
  })
  await expect(changeFileStorage(tx, A, 1)).rejects.toThrow('Storage limit exceeded')
  expect(f.personal).toHaveBeenCalledWith({ referenceType: 'user', referenceId: 'A' }, tx)
})

it.each([
  [{}, 170, 170],
  [{ A: [50] }, 120, 170],
  [{ T: [50] }, 170, 120],
  [{ A: [50], T: [50] }, 120, 120],
  [{ A: [30, 20], T: [40] }, 140, 130],
  [{ A: [60], T: [70] }, 120, 120],
] as const)(
  'counts stored references shared by %j once, inline and workspace rows separately',
  async (shared, debit, credit) => {
    for (const [payer, sizes] of Object.entries(shared))
      for (const size of sizes) data.stored.push(file(`sibling-${payer}`, payer, size))
    data.bytes.T = GB - credit + 1
    await expect(move(T)).rejects.toThrow('Storage limit exceeded')
    expect(data.bytes).toEqual({ A: 200, B: 20, T: GB - credit + 1 })
    data.bytes.T = GB - credit
    await move(T)
    expect(data.bytes).toEqual({ A: 200 - debit, B: 20, T: GB })
    expect(f.team).toHaveBeenCalledWith('T', expect.anything())
    await move(A)
    expect(data.bytes).toEqual({ A: 200, B: 20, T: GB - credit })
  }
)

it.each([
  ['ws', 'sibling', 110],
  ['sibling', 'ws', 105],
] as const)('preserves unrelated bytes deleting %s then %s', async (first, last, remaining) => {
  data.bytes.A = 100
  data.inline = []
  data.stored = []
  const change = async (id: string, size?: number) => {
    const staged = structuredClone(data)
    await withKnowledgeStorage(connection(staged), id, A, size ? 'add' : 'remove', async () => {
      if (size) staged.stored.push(file(id, 'A', size))
      else staged.stored = staged.stored.filter((row) => row.workspaceId !== id)
    })
    data = staged
  }
  await change('ws', 5)
  expect(data.bytes.A).toBe(105)
  await change('sibling', 10)
  expect(data.bytes.A).toBe(110)
  await change(first)
  expect(data.bytes.A).toBe(remaining)
  await change(last)
  expect(data.bytes).toEqual({ A: 100, B: 20, T: 30 })
})

it('keeps zero capacity without losing canceled-team bytes or using the actor counter', async () => {
  f.team.mockReturnValue(null)
  data.bytes.T = 0
  await expect(move(T)).rejects.toThrow('Storage limit exceeded')
  expect(data).toMatchObject({ name: 'old', owner: A, bytes: { A: 200, T: 0 } })
  data.uploads = data.inline = []
  data.stored = []
  data.bytes.T = 1
  await expect(move(T)).rejects.toThrow('Storage limit exceeded')
  data.bytes.T = 0
  await move(T)
  data.bytes.T = 100
  f.read.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('from "workspace"'))
      return { rows: [['ws', 'new', 'A', 'organization', null, 'T']] }
    expect(sql).toContain('from "organization"')
    expect(params).toEqual(['T'])
    return { rows: [[data.bytes.T]] }
  })
  await expect(checkStorageQuota('ws', 1)).rejects.toThrow('Limit: 0GB')
  const tx = connection(data)
  await expect(changeFileStorage(tx, T, 1)).rejects.toThrow('Storage limit exceeded')
  await changeFileStorage(tx, T, -30)
  expect(data.bytes).toEqual({ A: 200, B: 20, T: 70 })
})

it('skips quota and tracking while runtime billing is disabled', async () => {
  f.gate.mockReturnValue(false)
  await move(T)
  const tx = connection(data)
  await changeFileStorage(tx, T, GB)
  expect(await withKnowledgeStorage(tx, 'ws', T, 'add', async () => 42)).toBe(42)
  expect(data).toEqual({ ...initial(T), name: 'new' })
  expect(locks).toEqual([])
  expect(f.team).not.toHaveBeenCalled()
})

it.each(['write', 'commit'] as const)(
  'rolls back both counters, edits and ownership on %s failure and retries once',
  async (cause) => {
    failure = cause
    await expect(move(T)).rejects.toThrow(
      cause === 'write' ? 'Missing storage account' : 'commit failed'
    )
    expect(data).toEqual(initial())
    failure = undefined
    await move(T)
    expect(data).toMatchObject({ owner: T, name: 'new', bytes: { A: 30, T: 200 } })
  }
)

it('refuses missing accounts before mutating a workspace', async () => {
  data.bytes = { T: 0 }
  await expect(move(T)).rejects.toThrow('Missing storage account')
  expect(data.owner).toEqual(A)
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('admits competing workspaces against fresh capacity after the first team lock releases', async () => {
  data.bytes.T = GB - 170
  const held = deferred()
  const waiting = deferred()
  const second = connection(data, async (id) => {
    if (id === 'T') {
      waiting.resolve()
      await held.promise
    }
  })
  const first = connection(data, async (id) => {
    if (id === 'T') await waiting.promise
  })
  const winner = transferWorkspaceStorage(first, 'ws', A, T)
  const loser = transferWorkspaceStorage(second, 'other', B, T)
  await waiting.promise
  expect(locks).toEqual(['T', 'T'])
  await winner
  held.resolve()
  await expect(loser).rejects.toThrow('Storage limit exceeded')
  expect(data.bytes).toEqual({ A: 30, B: 20, T: GB })
})

function historicalLog(id: string, owner: WorkspaceBillingOwner | null, cost: number) {
  const team = owner?.type === 'organization'
  const individual = id === 'T'
  const context = owner && {
    billingOwner: owner,
    billingUserId: team ? 'actor' : id,
    scopeType: individual ? 'organization_member' : owner.type,
    scopeId: individual ? 'T:actor' : id,
    subscription: {
      id,
      referenceId: id,
      referenceType: owner.type,
      tier: { usageScope: individual ? 'individual' : 'pooled' },
    },
  }
  return {
    id,
    executionId: `execution-${cost}`,
    workspaceId: 'old',
    workflowId: 'workflow',
    endedAt: new Date().toISOString(),
    trigger: 'manual',
    executionData: {
      environment: { userId: 'actor' },
      billing: {
        context,
        quote: { enabled: !!owner, baseCharge: cost },
        nativeUsage: {} as Record<string, Partial<InferenceFacts>>,
        accountedCost: owner ? 1 : 0,
        counted: !!owner,
      },
    },
  }
}

const settledCosts = { A: 13, B: 22, T: 35, T0: 44, 'T:actor': 10, other: 70 }

function expectGrantLock(sql: string, params: unknown[], ws: string) {
  expect(sql).toMatch(
    /where \("permissions"."entity_type" = \$1 and "permissions"."entity_id" = \$2\) order by "permissions"."id" for update$/
  )
  expect(params).toEqual(['workspace', ws])
}

const removedUploads = (id: string, sizes: number[]) => ({
  rows: sizes.map((size, i) => [String(i), id, `${id}/${i}`, size]),
})

function deletionFixture(ws = 'ws', lock: (id: string) => Promise<void> = async () => {}) {
  // T sorts before T0, but its individual scope T:actor sorts after T0.
  if (ws === 'old')
    data.logs = [
      historicalLog('B', B, 3),
      historicalLog('A', A, 4),
      historicalLog('T0', { type: 'organization', organizationId: 'T0' }, 5),
      historicalLog('T', T, 6),
      historicalLog('free', null, 0),
    ]
  data.costs = { A: 10, B: 20, T: 30, T0: 40, 'T:actor': 5, other: 70 }
  let pending = new Map<string, string>()
  f.read.mockImplementation(async (sql: string, p: string[]) => {
    if (sql.includes('from "idempotency_key"'))
      return {
        rows: sql.includes('created_at')
          ? []
          : Array.from(pending.keys(), (key) => [key, 'workspace-file-delete']),
      }
    if (sql.includes('from "workspace"'))
      return { rows: data.deleted === p[0] ? [] : [workspaceRow(data, p[0])] }
    if (sql.includes('from "member"')) return { rows: [[data.role]] }
    if (sql.includes('from "user_stats"')) return { rows: [[data.bytes.A]] }
    expect(sql).toMatch(/from "(workflow_execution_logs|workspace_file)"/)
    return { rows: [] }
  })
  const row = (
    table: typeof workflowExecutionLogs | typeof subscription,
    record: Record<string, unknown>
  ) => Object.keys(getTableColumns(table)).map((key) => record[key] ?? null)
  const transact = async (write: (tx: OrganizationTransaction) => Promise<unknown>) => {
    const staged = structuredClone(data)
    const counters = new Set<string>()
    const charges = new Set<string>()
    const updates = new Set<string>()
    const receipts = new Map(pending)
    const tx = drizzle(async (sql, p) => {
      if (sql.startsWith('select "key" from "idempotency_key"')) {
        expect(sql).toContain('starts_with("idempotency_key"."key", $2)')
        expect(p).toEqual(['workspace-file-delete', `${ws}/`])
        return {
          rows: [...receipts.keys()].filter((key) => key.startsWith(p[1])).map((key) => [key]),
        }
      }
      if (sql.startsWith('insert into "idempotency_key"')) {
        for (let i = 0; i < p.length; i += 3) receipts.set(p[i], p[i + 2])
        return { rows: [] }
      }
      if (sql.startsWith('delete from "idempotency_key"')) {
        const key = receipts.get(p[1])
        receipts.delete(p[1])
        return { rows: key ? [[key]] : [] }
      }
      if (sql.startsWith('delete from "workspace_file"')) {
        if (p.length === 1) {
          expect(p).toEqual([ws])
          return removedUploads(ws, ws === 'old' ? [2] : staged.uploads)
        }
        expect(p).toEqual(['file', 'ws'])
        return { rows: [['file', 'ws', 'old-key', staged.uploads.shift()]] }
      }
      if (sql.includes('from "workspace_file"') && sql.includes('"key" =')) return { rows: [] }
      if (sql.startsWith('insert into "workspace_file"')) staged.uploads.push(p[4])
      if (sql.startsWith('insert into "document"')) staged.inline.push(p[4])
      if (sql.startsWith('insert into')) return { rows: [] }
      if (sql.startsWith('delete from')) {
        if (sql.startsWith('delete from "workspace"')) {
          expect(sql).toContain('returning "id"')
          expect(p).toEqual([ws])
          if (failure === 'delete') return { rows: [] }
          for (const {
            executionData: { billing },
          } of staged.logs) {
            const costs = Object.values(billing.nativeUsage)
            expect(billing.accountedCost).toBe(
              costs.reduce((sum, call) => sum + (call.cost?.total ?? 0), billing.quote.baseCharge)
            )
          }
          staged.deleted = ws
          staged.logs = []
          if (ws === 'ws') {
            staged.uploads = []
            staged.inline = []
          }
          return { rows: [[ws]] }
        }
        return { rows: [] }
      }
      if (sql.includes('from "knowledge_base"')) return { rows: [['kb']] }
      if (/from "(workspace_file|document)"|"storage_used_bytes"/.test(sql)) {
        if (sql.startsWith('update')) counters.add(p.at(-1))
        return storageQuery(staged, sql, p, async (id) => {
          await f.lock('storage', id)
          await lock(id)
        })
      }
      if (sql.includes('left join "permissions"')) {
        expect(sql).toContain('"workspace"."id" <>')
        return { rows: [['other']] }
      }
      if (sql.includes('from "workspace"')) return lockedWorkspace(staged, sql, p[0])
      if (sql.includes('from "permissions"')) {
        if (sql.endsWith('for update')) {
          expectGrantLock(sql, p, ws)
          if (data.grant) await f.lock('grant', ws)
        }
        return { rows: data.grant ? [[data.grant]] : [] }
      }
      if (sql.includes('from "member"')) {
        expect(p.slice(0, 2)).toEqual(['T', 'A'])
        await f.lock('authority', data.role)
        return { rows: [[data.role]] }
      }
      if (sql.includes('from "workflow_execution_logs"')) {
        if (!sql.includes("->'billingOwner'")) {
          expect(sql).toMatch(/for update$/)
          await f.lock('log', p[0])
          const log = staged.logs.find((l) => l.executionId === p[0])!
          return { rows: [row(workflowExecutionLogs, log)] }
        }
        expect(sql).toMatch(/order by "workflow_execution_logs"."id" for update$/)
        expect(p).toEqual([ws])
        const logs = [...data.logs].sort((a, b) => (a.id < b.id ? -1 : 1))
        for (const log of logs) await f.lock('log', log.executionId)
        staged.logs = structuredClone(logs)
        staged.costs = structuredClone(data.costs)
        expect(sql).toContain(`"execution_data"->'billing'->'context'->'billingOwner'`)
        expect(sql).toContain('"ended_at" is not null AND NOT EXISTS')
        expect(sql).toContain(`jsonb_each("execution_data"->'billing'->'nativeUsage')`)
        expect(sql).toContain("WHERE NOT (attempt.value ? 'tokens')")
        return {
          rows: staged.logs.map((l) => [
            l.id,
            l.workspaceId,
            l.executionId,
            [],
            l.executionData.billing.context?.billingOwner ?? null,
            !!l.endedAt &&
              Object.values(l.executionData.billing.nativeUsage).every((a) => 'tokens' in a),
          ]),
        }
      }
      if (sql.startsWith('update "workflow_execution_logs"')) {
        updates.add(p.at(-1))
        staged.logs.find((l) => l.id === p.at(-1))!.executionData = JSON.parse(p[0])
        return { rows: [] }
      }
      if (sql.includes('from "subscription"')) {
        const log = staged.logs.find((l) => l.id === p[0])!
        const sub = log.executionData.billing.context!.subscription
        return { rows: [row(subscription, { ...sub, metadata: { usageSubscription: sub } })] }
      }
      if (sql.endsWith('for no key update')) {
        await f.lock('settle', p[0])
        if (sql.includes('from "organization"')) await lock(p[0])
        return { rows: [[p[0]]] }
      }
      const member = sql.includes('"organization_member_billing_ledger"')
      const id = member ? p.slice(-2).join(':') : p.at(-1)
      if (sql.endsWith('for update')) {
        if (sql.includes('from "user_stats"')) await lock(id)
      } else {
        const index = Number(sql.match(/total_cost \+ \$(\d+)/)![1]) - 1
        if (failure === 'settlement') throw new Error('accrual failed')
        charges.add(id)
        staged.costs[id] += p[index]
      }
      return { rows: [[staged.costs[id]]] }
    })
    const result = await write(tx as unknown as OrganizationTransaction)
    if (failure === 'commit') throw new Error('commit failed')
    pending = receipts
    for (const id of counters) data.bytes[id] = staged.bytes[id]
    for (const id of charges) data.costs[id] = staged.costs[id]
    const { logs, deleted, uploads, inline } = staged
    if (deleted) Object.assign(data, { deleted, logs })
    else
      for (const log of logs)
        if (updates.has(log.id))
          data.logs.find((l) => l.id === log.id)!.executionData = log.executionData
    if (deleted) data.stored = data.stored.filter((row) => row.workspaceId !== deleted)
    if (deleted === 'ws' || (counters.size && !deleted)) Object.assign(data, { uploads, inline })
    return result
  }
  f.writer.mockImplementation(transact)
  return jsonRoute({ DELETE }, { id: ws })
}

it.each([
  ['delete', 'mixed'],
  ['transfer', 'mixed'],
  ['delete', 'A'],
  ['transfer', 'A'],
  ['delete', 'T'],
  ['transfer', 'T'],
] as const)(
  'settles old workspace payers alongside another workspace transfer (%s locks first, %s)',
  async (first, mode) => {
    const acquired = deferred()
    const contested = deferred()
    const released = { delete: deferred(), transfer: deferred() }
    const holders = new Map<string, typeof first>()
    const order: string[] = []
    let waiting: typeof first | undefined
    const lock = (request: typeof first) => async (id: string) => {
      if (request === 'delete') order.push(id)
      if (id !== 'A' && id !== 'T') return
      const holder = holders.get(id)
      if (holder === request) return
      if (!holder) holders.set(id, request)
      if (request === first) {
        acquired.resolve()
        await contested.promise
      } else contested.resolve()
      if (holder) {
        if (waiting === holder) throw new Error('Deletion and transfer are waiting on each other')
        waiting = request
        await released[holder].promise
      }
    }
    const remove = deletionFixture('old', lock('delete'))
    const mixed = mode === 'mixed'
    data.oldOwner = mode === 'T' ? T : A
    if (!mixed) data.logs = data.logs.filter((l) => l.id === (mode === 'T' ? 'A' : 'T'))
    const expectedCosts = { ...data.costs }
    for (const log of data.logs) {
      const id = log.id as keyof typeof settledCosts
      expectedCosts[id] = settledCosts[id]
      if (id === 'T') expectedCosts['T:actor'] = settledCosts['T:actor']
    }
    const assets = data.logs.map((l) => l.id).sort()
    f.transferLock.mockImplementation(lock('transfer'))
    const requests = { delete: () => remove('DELETE', 200), transfer: () => move(T) }
    const second = first === 'delete' ? 'transfer' : 'delete'
    const run = (request: typeof first) =>
      requests[request]().finally(() => {
        for (const [id, holder] of holders) if (holder === request) holders.delete(id)
        released[request].resolve()
      })
    const leader = run(first)
    await Promise.race([acquired.promise, leader])
    const outcomes = await Promise.allSettled([leader, run(second)])
    for (const result of outcomes) if (result.status === 'rejected') throw result.reason
    expect(waiting).toBe(second)
    expect(f.transferLock.mock.calls).toEqual([['T'], ['A']])
    expect(order).toEqual(mixed ? ['T', 'T0', 'A', 'A', 'B'] : ['T', 'A'])
    expect(data).toEqual({
      ...initial(T),
      name: 'new',
      oldOwner: mode === 'T' ? T : A,
      deleted: 'old',
      bytes: mode === 'T' ? { A: 30, B: 20, T: 198 } : { A: 28, B: 20, T: 200 },
      costs: expectedCosts,
    })
    expect(f.assets.mock.calls.map(([l]) => l.id)).toEqual(assets)
    if (mixed) {
      const steps = f.lock.mock.calls.map((args) => args.join(':'))
      expect(steps.indexOf('settle:A')).toBeGreaterThan(-1)
      expect(steps.indexOf('storage:A')).toBeGreaterThan(steps.indexOf('settle:A'))
    }
  }
)

it.each(['write', 'delete', 'commit', 'settlement', 'assets'] as const)(
  'keeps original deltas on %s failure and settles once on deletion retry',
  async (cause) => {
    const remove = deletionFixture('old')
    data.oldOwner = T
    const initialState = structuredClone(data)
    failure = cause
    if (cause === 'assets') f.assets.mockRejectedValueOnce(new Error('asset cleanup failed'))
    await remove('DELETE', 500)
    if (cause === 'assets') expect(f.assets).toHaveBeenCalledOnce()
    expect(data).toEqual(initialState)
    expect(f.cleanup).not.toHaveBeenCalled()
    failure = undefined
    await remove('DELETE', 200)
    expect(data).toEqual({
      ...initial(),
      deleted: 'old',
      oldOwner: T,
      bytes: { A: 200, B: 20, T: 28 },
      costs: settledCosts,
    })
    await remove('DELETE', 404)
  }
)

it.each(['pooled', 'individual', 'canceled'])(
  'refunds only disappearing team bytes (%s)',
  async (scope) => {
    f.team.mockReturnValue(scope === 'canceled' ? null : { tier: { usageScope: scope } })
    data.owner = T
    data.bytes.T = 70
    data.uploads = [40]
    data.inline = []
    const survivor = file('sibling', 'T', 10)
    data.stored = [file('ws', 'T', 20, 'unique'), file('ws', 'T', 10), survivor]
    await deletionFixture()('DELETE', 200)
    expect(data.bytes).toEqual({ A: 200, B: 20, T: 10 })
    expect(data.stored).toEqual([survivor])
    expect(f.cleanup).toHaveBeenCalledExactlyOnceWith({ key: 'ws/0', context: 'workspace' })
    expect(f.team).not.toHaveBeenCalled()
    expect(f.personal).not.toHaveBeenCalled()
  }
)

it('refunds the personal payer for uploads, inline rows and only the excess over surviving references', async () => {
  data = initial(B)
  data.bytes.B = 200
  data.stored.push(file('sibling', 'B', 30), file('ws', 'B', 40))
  await deletionFixture()('DELETE', 200)
  expect(data.bytes).toEqual({ A: 200, B: 60, T: 30 })
  expect(f.personal).not.toHaveBeenCalled()
})

it.each([true, false])('skips empty or disabled refunds (billing %s)', async (enabled) => {
  f.gate.mockReturnValue(enabled)
  if (enabled) {
    data.uploads = data.inline = []
    data.stored = []
  }
  await deletionFixture()('DELETE', 200)
  expect(locks).toEqual(enabled ? ['A'] : [])
  expect(f.gate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ select: expect.any(Function) })
  )
  expect(f.delta).not.toHaveBeenCalled()
  expect(data.deleted).toBe('ws')
  expect(f.cleanup).toHaveBeenCalledTimes(enabled ? 0 : 2)
})

it('keeps only failed workspace uploads pending and attempts every file after commit', async () => {
  const remove = deletionFixture()
  f.cleanup.mockImplementationOnce(async () => {
    expect(data.deleted).toBe('ws')
    throw new Error('Storage unavailable')
  })
  await remove('DELETE', 500)
  expect(f.cleanup.mock.calls.map(([file]) => file.key)).toEqual(['ws/0', 'ws/1'])
  await cleanupExpiredIdempotencyKeys()
  expect(f.cleanup.mock.calls.map(([file]) => file.key)).toEqual(['ws/0', 'ws/1', 'ws/0'])
  expect(data.bytes.A).toBe(30)
})

it('completes an earlier failed file deletion when removing the workspace without a second refund', async () => {
  const remove = deletionFixture()
  f.cleanup.mockRejectedValueOnce(new Error('Storage unavailable'))
  await expect(deleteWorkspaceFile('ws', 'file', 'A')).rejects.toThrow('could not be confirmed')
  await remove('DELETE', 200)
  expect(f.cleanup.mock.calls.map(([file]) => file.key).sort()).toEqual([
    'old-key',
    'old-key',
    'ws/0',
  ])
  expect(data.bytes.A).toBe(30)
})

it('requires the payer row even for a refund', async () => {
  data.bytes = { B: 20, T: 30 }
  const remove = deletionFixture()
  await remove('DELETE', 500)
  expect(data.deleted).toBe('')
  data.bytes.A = 200
  await remove('DELETE', 200)
  expect(data.bytes.A).toBe(30)
})

// Pause the first holder until the other request contends for that exact row.
async function contend(
  kind: string,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>
) {
  const held = deferred()
  const waiting = deferred()
  const released = deferred()
  const attempts: unknown[] = []
  f.lock.mockImplementation(async (key, id) => {
    if (key !== kind) return
    attempts.push(id)
    if (attempts.length === 1) {
      held.resolve()
      await waiting.promise
    } else if (attempts.length === 2) {
      waiting.resolve()
      await released.promise
    }
  })
  const leader = first().finally(released.resolve)
  await Promise.race([held.promise, leader])
  await Promise.all([leader, second().finally(waiting.resolve)])
  expect(attempts.length).toBeGreaterThanOrEqual(2)
  expect(attempts[1]).toEqual(attempts[0])
}

it('refunds once across concurrent and repeated deletes', async () => {
  const remove = deletionFixture()
  await contend(
    'workspace',
    () => remove('DELETE', 200),
    () => remove('DELETE', 404)
  )
  await remove('DELETE', 404)
  expect(f.delta).toHaveBeenCalledExactlyOnceWith('A', -170)
  expect(data.bytes.A).toBe(30)
})

it.each([true, false])(
  'refunds the locked payer after a competing transfer or release (release %s)',
  async (release) => {
    if (release) {
      data.owner = T
      data.bytes.T = 200
    }
    const remove = deletionFixture()
    await contend(
      'workspace',
      () => move(release ? A : T),
      () => remove('DELETE', 200)
    )
    const [source, destination] = release ? ['T', 'A'] : ['A', 'T']
    expect(f.delta.mock.calls).toEqual([
      [source, -170],
      [destination, 170],
      [destination, -170],
    ])
    expect(data.bytes).toEqual({ A: release ? 200 : 30, B: 20, T: 30 })
    expect(f.lock).toHaveBeenCalledWith('grant', 'ws')
  }
)

const writers = {
  upload: () => uploadWorkspaceFile('ws', 'A', Buffer.from('abc'), 'a.txt', 'text/plain'),
  remove: () => deleteWorkspaceFile('ws', 'file', 'A'),
  knowledge: () =>
    createDocumentRecords(
      [{ filename: 'a', fileUrl: 'data:text/plain,abc', fileSize: 3, mimeType: 'text/plain' }],
      'kb',
      'req',
      { workspaceId: 'ws', userId: 'A' }
    ),
  transfer: () => move(T),
}

it.each(['upload', 'remove', 'knowledge'] as const)(
  'includes the committed %s in the refund',
  async (action) => {
    const remove = deletionFixture()
    const delta = action === 'remove' ? -30 : 3
    await contend('workspace', writers[action], () => remove('DELETE', 200))
    expect(f.delta.mock.calls).toEqual([
      ['A', delta],
      ['A', -170 - delta],
    ])
    expect(data.bytes.A).toBe(30)
  }
)

it.each(['upload', 'remove', 'knowledge', 'transfer'] as const)(
  'prevents stale %s after deletion commits',
  async (action) => {
    const remove = deletionFixture()
    await contend(
      'workspace',
      () => remove('DELETE', 200),
      () =>
        expect(writers[action]()).rejects.toThrow(
          action === 'transfer' ? 'Workspace ownership changed' : 'File access denied'
        )
    )
    expect(f.delta).toHaveBeenCalledExactlyOnceWith('A', -170)
    expect(data).toMatchObject({
      deleted: 'ws',
      uploads: [],
      inline: [],
      owner: A,
      bytes: { A: 30, T: 30 },
    })
    const keys = action === 'upload' ? ['new-key', 'ws/0', 'ws/1'] : ['ws/0', 'ws/1']
    expect(f.cleanup.mock.calls.map(([file]) => file.key).sort()).toEqual(keys)
  }
)

it('preserves terminal logs until every model finishes, then settles late usage before cascade', async () => {
  const remove = deletionFixture('old')
  const { nativeUsage } = data.logs[0].executionData.billing
  nativeUsage.finished = { tokens: {} }
  nativeUsage.late = {}
  const before = structuredClone(data)
  await remove('DELETE', 409)
  expect(data).toEqual(before)
  expect(f.lock).not.toHaveBeenCalledWith('settle', expect.anything())
  expect(f.assets).not.toHaveBeenCalled()
  expect(f.delta).not.toHaveBeenCalled()
  nativeUsage.late = { tokens: { total: 7 }, cost: { total: 2, status: 'reported' } }
  await remove('DELETE', 200)
  expect(data).toMatchObject({
    deleted: 'old',
    logs: [],
    costs: { ...settledCosts, B: 24 },
    bytes: { A: 198 },
  })
})

it('locks logs before payers and observes concurrent standalone settlement exactly once', async () => {
  const remove = deletionFixture('old')
  data.logs = data.logs.filter((log) => log.id === 'A')
  data.oldOwner = T
  await contend(
    'log',
    () =>
      f.writer((tx: OrganizationTransaction) =>
        executionLogger.settleWorkflowExecutionUsage('execution-4', tx)
      ),
    () => remove('DELETE', 200)
  )
  expect(f.lock.mock.calls.filter(([key]) => ['storage', 'settle', 'log'].includes(key))).toEqual([
    ['log', 'execution-4'],
    ['log', 'execution-4'],
    ['settle', 'A'],
    ['storage', 'T'],
    ['log', 'execution-4'],
  ])
  expect(data.costs.A).toBe(13)
  expect(data.bytes.T).toBe(28)
})

function demote() {
  f.session.mockResolvedValueOnce({ user: { id: 'owner' } })
  f.transaction.mockImplementationOnce(async (write) => {
    let role = data.role
    const response = await write(
      drizzle(async (sql, p) => {
        if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] }
        if (sql.includes('from "member"')) {
          expect(p).toEqual(['T', 'owner', 'A'])
          return {
            rows: [
              ['admin-id', 'A', role],
              ['owner-id', 'owner', 'owner'],
            ],
          }
        }
        if (sql.includes('from "workspace"')) {
          expect(sql).toMatch(
            /not exists .*from "permissions".*"entity_id" = "workspace"."id".*"permission_type" in .*for share/
          )
          expect(p).toEqual(['A', 'workspace', 'write', 'admin', 'organization', 'T'])
          if (data.grant) await f.lock('grant', 'old')
          return { rows: data.deleted ? [] : [['old', !data.grant]] }
        }
        expect(sql).toContain('update "member"')
        expect(p).toEqual(['member', 'admin-id'])
        role = p[0]
        return { rows: [['admin-id', 'A', role]] }
      })
    )
    data.role = role
    await f.lock('demoted', data.deleted)
    return response
  })
  return jsonRoute({ PUT }, { id: 'T', memberId: 'A' })('PUT', 200, { role: 'member' })
}

it.each(['write', 'admin', ''])(
  'checks current authority after demotion with grant "%s"',
  async (grant) => {
    const remove = deletionFixture('old')
    data.oldOwner = T
    data.grant = grant
    const before = structuredClone(data)
    await contend(grant ? 'grant' : 'fence', demote, () =>
      remove('DELETE', grant === 'admin' ? 200 : 403)
    )
    expect(f.lock.mock.calls.filter(([key]) => key === 'fence')).toEqual(
      Array(grant ? 1 : 2).fill(['fence', ['old']])
    )
    expect(f.lock.mock.calls.filter(([key]) => key === 'demoted' || key === 'authority')).toEqual([
      ['demoted', ''],
      ['authority', 'member'],
    ])
    if (grant === 'admin') {
      expect(data.deleted).toBe('old')
      expect(data.costs).toEqual(settledCosts)
      expect(data.bytes.T).toBe(28)
    } else {
      expect(data).toEqual({ ...before, role: 'member' })
      expect(f.lock.mock.calls.some(([key]) => key === 'log' || key === 'storage')).toBe(false)
      expect(f.assets).not.toHaveBeenCalled()
    }
  }
)

it.each([200, 500])(
  'holds the grant against demotion until deletion completes (%i)',
  async (status) => {
    const remove = deletionFixture('old')
    data.oldOwner = T
    if (status === 500) failure = 'delete'
    const before = structuredClone(data)
    await contend('grant', () => remove('DELETE', status), demote)
    expect(f.lock.mock.calls.filter(([key]) => key === 'demoted' || key === 'authority')).toEqual([
      ['authority', 'admin'],
      ['demoted', status === 200 ? 'old' : ''],
    ])
    if (status === 500) expect(data).toEqual({ ...before, role: 'member' })
  }
)

it.each(['shared survivor', 'rollback and retry', 'last two references'] as const)(
  'finishes two team deletions while demoting another admin (%s)',
  async (scenario) => {
    const retry = scenario === 'rollback and retry'
    const last = scenario === 'last two references'
    data = initial(T)
    data.bytes.T = last ? 17 : 70
    data.inline = []
    const survivors = [
      file('W3', 'T', last ? 7 : 10, last ? 'unrelated' : 'shared'),
      file('other', 'A', 10),
    ]
    const firstFile = file('W1', 'T', 10)
    data.stored = [firstFile, file('W2', 'T', 10), ...survivors]
    const live = new Map([
      ['W1', { uploads: last ? [] : [40], grants: ['C1', 'B1'] }],
      ['W2', { uploads: last ? [] : [20], grants: [] }],
      ['W3', { uploads: [], grants: ['C3'] }],
    ])
    const original = structuredClone(live)
    const refunds: [string, number][] = []
    const rollback = vi.fn()
    f.workspaces.mockImplementation(async () => [...live.keys()])
    f.fence.mockImplementation((target, write, tx) =>
      runYjsRevocationTransaction(target, async () => {}, write, { tx })
    )
    f.read.mockImplementation(async (sql: string, p: string[]) => {
      if (sql.includes('from "workspace"')) return { rows: [workspaceRow(data, p[0])] }
      if (sql.includes('from "member"')) return { rows: [['owner']] }
      expect(sql).toContain('from "workflow_execution_logs"')
      return { rows: [] }
    })
    const firstReady = deferred()
    const secondWaiting = deferred()
    const grantWaiting = deferred()
    const fenceWaiting = deferred()
    const holders = new Map<string, ReturnType<typeof deferred>>()
    const waits: string[] = []
    const transaction =
      (id: string, fail = false) =>
      async (write: (tx: OrganizationTransaction) => Promise<unknown>) => {
        const released = deferred()
        const staged = structuredClone(data)
        const current = structuredClone(live.get(id))
        const acquire = async (key: string) => {
          const holder = holders.get(key)
          if (holder && holder !== released) {
            waits.push(`${id} on ${key}`)
            if (key === 'T') secondWaiting.resolve()
            if (key === 'B1') grantWaiting.resolve()
            if (key === 'workspace:W2') fenceWaiting.resolve()
            await holder.promise
          }
          holders.set(key, released)
        }
        const tx = drizzle(async (sql, p) => {
          if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] }
          if (sql.includes('set_config')) return { rows: [] }
          if (sql.includes('pg_advisory_xact_lock')) {
            await acquire(p[1])
            return { rows: [] }
          }
          if (!current) {
            if (sql.includes('from "member"')) {
              expect(p).toEqual(['T', 'A', 'B'])
              return {
                rows: [
                  ['owner', 'A', 'owner'],
                  ['admin', 'B', data.role],
                ],
              }
            }
            if (sql.includes('from "workspace"')) {
              expect(sql).toMatch(/not exists .*from "permissions".*for share/)
              expect(p).toEqual(['B', 'workspace', 'write', 'admin', 'organization', 'T'])
              const ids = [...live.keys()]
              await acquire('B1')
              return { rows: ids.map((ws) => [ws, !live.get(ws)?.grants.includes('B1')]) }
            }
            expect(sql).toContain('update "member"')
            expect(p).toEqual(['member', 'admin'])
            staged.role = p[0]
            return { rows: [['admin', 'B', staged.role]] }
          }
          if (sql.includes('left join "permissions"'))
            return { rows: live.has('W3') ? [['W3']] : [] }
          if (sql.startsWith('select') && sql.includes('from "workspace"')) {
            expect(sql).toMatch(/for update$/)
            expect(p).toEqual([id])
            return { rows: [workspaceRow(data, id)] }
          }
          if (sql.startsWith('select') && sql.includes('from "permissions"')) {
            expectGrantLock(sql, p, id)
            expect(holders.get(`workspace:${id}`)).toBe(released)
            expect(holders.get('T')).not.toBe(released)
            const grants = [...current.grants].sort()
            for (const grant of grants) await acquire(grant)
            return { rows: grants.map((grant) => [grant]) }
          }
          if (sql.includes('from "member"')) {
            expect(p).toEqual(['T', 'A', 1])
            for (const grant of current.grants) expect(holders.get(grant)).toBe(released)
            return { rows: [['owner']] }
          }
          if (sql.includes('from "workflow_execution_logs"')) return { rows: [] }
          if (sql.startsWith('delete from "workspace_file"'))
            return removedUploads(id, current.uploads)
          if (sql.includes('"idempotency_key"')) return { rows: [] }
          if (sql.startsWith('delete from "knowledge_base"')) {
            expect(p).toEqual([id])
            staged.stored = staged.stored.filter((row) => row.workspaceId !== id)
            return { rows: [] }
          }
          if (sql.startsWith('delete from "permissions"')) {
            expect(p).toEqual(['workspace', id])
            // Pause just before the bulk removal, with the payer and workspace fence held.
            if (id === 'W1') {
              firstReady.resolve()
              await grantWaiting.promise
            } else await fenceWaiting.promise
            for (const grant of current.grants) expect(holders.get(grant)).toBe(released)
            current.grants = []
            return { rows: [] }
          }
          if (sql.startsWith('delete from "workspace"')) {
            expect(p).toEqual([id])
            staged.deleted = id
            return { rows: [[id]] }
          }
          if (sql.startsWith('delete from')) return { rows: [] }
          staged.uploads = current.uploads
          return storageQuery(staged, sql, p, acquire)
        })
        try {
          const response = await write(tx as unknown as OrganizationTransaction)
          if (current) {
            expect(staged.deleted).toBe(id)
            expect(current.grants).toEqual([])
            expect(staged.stored.some((row) => row.workspaceId === id)).toBe(false)
            expect(holders.get('T')).toBe(released)
            if (fail) {
              rollback(data.bytes.T, staged.bytes.T)
              throw new Error('commit failed')
            }
            const refund = data.bytes.T - staged.bytes.T
            if (refund) refunds.push([id, refund])
            live.delete(id)
            data.stored = data.stored.filter((row) => row.workspaceId !== id)
            data.bytes.T = staged.bytes.T
          } else data.role = staged.role
          return response
        } finally {
          for (const [key, holder] of holders) if (holder === released) holders.delete(key)
          released.resolve()
        }
      }
    f.writer
      .mockImplementation((write) =>
        write(
          drizzle(async (sql) => {
            expect(sql).toContain('delete from "idempotency_key"')
            return { rows: [] }
          })
        )
      )
      .mockImplementationOnce(transaction('W1', retry))
      .mockImplementationOnce(transaction('W2'))
    f.transaction.mockImplementationOnce(transaction('demote'))
    const remove = (id: string, status = 200) => jsonRoute({ DELETE }, { id })('DELETE', status)
    const first = remove('W1', retry ? 500 : 200)
    await Promise.race([firstReady.promise, first])
    const second = remove('W2')
    await Promise.race([secondWaiting.promise, second])
    const change = jsonRoute({ PUT }, { id: 'T', memberId: 'B' })('PUT', 200, { role: 'member' })
    await Promise.all([first, second, change])
    expect(waits).toEqual(['W2 on T', 'demote on B1', 'demote on workspace:W2'])
    expect(data.role).toBe('member')
    expect(holders.size).toBe(0)
    if (retry) {
      expect(rollback).toHaveBeenCalledExactlyOnceWith(70, 30)
      expect([...live.keys()]).toEqual(['W1', 'W3'])
      expect(live.get('W1')).toEqual(original.get('W1'))
      expect(data.stored).toEqual([firstFile, ...survivors])
      expect(data.bytes.T).toBe(50)
      expect(refunds).toEqual([['W2', 20]])
      f.writer.mockImplementationOnce(transaction('W1'))
      await remove('W1')
    }
    expect([...live.keys()]).toEqual(['W3'])
    expect(live.get('W3')).toEqual(original.get('W3'))
    expect(data.bytes).toEqual({ A: 200, B: 20, T: last ? 7 : 10 })
    expect(data.stored).toEqual(survivors)
    if (last) {
      expect(refunds).toEqual([['W2', 10]])
      expect(f.delta).toHaveBeenCalledExactlyOnceWith('T', -10)
    } else
      expect(refunds).toEqual(
        retry
          ? [
              ['W2', 20],
              ['W1', 40],
            ]
          : [
              ['W1', 40],
              ['W2', 20],
            ]
      )
  }
)

it('charges only new knowledge content and credits only the last live reference', async () => {
  data = initial(T)
  const tx = connection(data)
  data.bytes.T = GB - 10
  const change = (mode: 'add' | 'remove', write: () => void) =>
    withKnowledgeStorage(tx, 'ws', T, mode, async () => {
      expect(locks.at(-1)).toBe('T')
      write()
    })
  await change('add', () => {
    data.stored.push(file('ws', 'T', 50))
    data.inline.push(10)
  })
  expect(data.bytes.T).toBe(GB)
  await change('remove', () => data.stored.pop())
  expect(data.bytes.T).toBe(GB)
  await change('remove', () => {
    data.stored = []
    data.inline = []
  })
  expect(data.bytes.T).toBe(GB - 80)
  expect(f.team).toHaveBeenCalledExactlyOnceWith('T', tx)
})
