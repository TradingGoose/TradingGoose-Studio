/** @vitest-environment node */
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import * as hybrid from '@/lib/auth/hybrid'
import * as owners from '@/lib/workspaces/billing-owner'
import { GET } from './route'

const f = vi.hoisted(() => ({
  read: vi.fn(),
  session: vi.fn(),
  key: vi.fn(),
  stripe: vi.fn(),
  team: vi.fn(),
  personal: vi.fn(),
  snapshot: vi.fn(),
  rate: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: (await import('drizzle-orm/pg-proxy')).drizzle(f.read),
}))
vi.mock('@/lib/auth', () => ({ getSession: f.session }))
vi.mock('@/lib/api-key/service', () => ({
  authenticateApiKeyFromHeader: f.key,
  updateApiKeyLastUsed: vi.fn(),
}))
vi.mock('@/lib/system-services/stripe-runtime', () => ({ hasStripeSecretKey: f.stripe }))
vi.mock('@/lib/billing/core/billing', () => ({ getOrganizationSubscription: f.team }))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: f.personal,
  getPersonalBillingSnapshot: f.snapshot,
}))
vi.mock('@/services/queue', () => ({
  ExecutionLimiter: class {
    getRateLimitStatusWithSubscription = f.rate
  },
}))
vi.mock('@/lib/workflows/db-helpers', () => ({}))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }))

const auth = vi.spyOn(hybrid, 'checkHybridAuth')
const payer = vi.spyOn(owners, 'serializeWorkspaceBillingOwner')
const GB = 1024 ** 3
const scope = '?workspaceId=ws'
const tier = { ownerType: 'user', displayName: 'Solo', storageLimitGb: 2, accessCode: 'private' }
const usage = { currentPeriodCost: 3, limit: 9, tier: { displayName: 'Actor' } }
const callers = ['session', 'personal', 'workspace']
let rows: Record<string, unknown[][]>

beforeEach(() => {
  vi.clearAllMocks()
  f.session.mockResolvedValue({ user: { id: 'actor' } })
  f.stripe.mockReturnValue(true)
  f.personal.mockResolvedValue({ tier, stripeCustomerId: 'private' })
  f.snapshot.mockResolvedValue({
    ...usage,
    subscription: { id: 'private', tier },
    storageUsedBytes: GB,
  })
  rows = {
    workspace: [['ws', 'name', 'creator', 'user', 'payer', null, true]],
    permissions: [['read']],
    member: [],
    system_billing_settings: [],
    system_settings: [['global', 'open', true]],
    user_stats: [[GB]],
    organization: [[3 * GB]],
  }
  f.read.mockImplementation(async (sql: string, params: unknown[]) => {
    const table = sql.match(/from "(\w+)"/)![1]
    expect(sql).not.toContain(' for ')
    if (table === 'workspace') expect(params[0]).toBe('ws')
    if (table === 'permissions') expect(params).toEqual(['actor', 'workspace', 'ws'])
    if (table === 'organization' || table === 'user_stats')
      expect(sql).toMatch(/^select "storage_used_bytes" from/)
    return { rows: rows[table] }
  })
})

async function get(status = 200, query = scope, keyType = 'session', workspaceId?: string) {
  if (keyType !== 'session') {
    f.session.mockResolvedValueOnce(null)
    f.key.mockResolvedValue({ success: true, keyId: 'id', userId: 'actor', keyType, workspaceId })
  }
  const request = new NextRequest(`http://localhost/api/users/me/usage-limits${query}`, {
    headers: keyType === 'session' ? {} : { 'x-api-key': 'key' },
  })
  const response = await GET(request)
  expect(auth).toHaveBeenCalledWith(request, { requireWorkflowId: false })
  expect(response.status).toBe(status)
  if (query) {
    if (status === 200) {
      expect(reads('workspace')).toEqual(['ws'])
      expect(reads('permissions')).toEqual(['actor'])
      expect(payer).toHaveBeenCalledOnce()
    }
    expect(f.snapshot).not.toHaveBeenCalled()
    expect(f.rate).not.toHaveBeenCalled()
  }
  return response.json()
}

const reads = (table: string) =>
  f.read.mock.calls.filter(([sql]) => sql.includes(`from "${table}"`)).map(([, p]) => p[0])

it.each(callers)('shows reassigned storage to a %s reader', async (kind) => {
  rows.workspace[0][6] = kind === 'personal'
  expect(await get(200, scope, kind, kind === 'workspace' ? 'ws' : undefined)).toEqual({
    success: true,
    storage: { usedBytes: GB, limitBytes: 2 * GB, percentUsed: 50 },
    tier: { displayName: 'Solo', isPaid: false },
  })
  expect(reads('user_stats')).toEqual(['payer'])
  const owner = { referenceType: 'user', referenceId: 'payer' }
  expect(f.personal).toHaveBeenCalledExactlyOnceWith(owner, expect.anything())
})

it.each(['pooled', 'individual', 'inactive'])('uses %s team storage', async (usageScope) => {
  rows.workspace = [['ws', 'name', 'actor', 'organization', null, 'team', false]]
  const active = usageScope !== 'inactive'
  const plan = { ...tier, ownerType: 'organization', displayName: 'Team', yearlyPriceUsd: '12' }
  f.team.mockResolvedValue(active ? { seats: 3, tier: { ...plan, usageScope } } : null)
  expect(await get()).toEqual({
    success: true,
    storage: { usedBytes: 3 * GB, limitBytes: active ? 2 * GB : 0, percentUsed: active ? 150 : 0 },
    tier: active ? { displayName: 'Team', isPaid: true } : null,
  })
  expect(f.team).toHaveBeenCalledExactlyOnceWith('team', expect.anything())
  expect(reads('organization')).toEqual(['team'])
  expect(f.personal).not.toHaveBeenCalled()
})

it.each(['disabled', 'unconfigured'])('bypasses billing when %s', async (mode) => {
  rows.system_settings[0][2] = mode !== 'disabled'
  f.stripe.mockReturnValue(mode !== 'unconfigured')
  expect(await get()).toEqual({
    success: true,
    storage: { usedBytes: 0, limitBytes: Number.MAX_SAFE_INTEGER, percentUsed: 0 },
    tier: null,
  })
  expect(reads('user_stats')).toEqual([])
  expect(f.personal).not.toHaveBeenCalled()
})

it('rejects unauthenticated, empty and repeated scopes before any reads', async () => {
  f.session.mockResolvedValueOnce(null)
  await get(401)
  await get(400, '?workspaceId=')
  await get(400, `${scope}&workspaceId=ws`)
  expect(f.read).not.toHaveBeenCalled()
})

it('enforces key policy and current read permission before resolving a payer', async () => {
  await get(403, scope, 'workspace', 'other')
  await get(403, scope, 'workspace')
  rows.workspace[0][6] = false
  await get(403, scope, 'personal')
  rows.workspace[0][6] = true
  rows.permissions = []
  await get(403, scope, 'workspace', 'ws')
  await get(403)
  rows.permissions = [['read']]
  rows.workspace = []
  await get(403)
  expect(payer).not.toHaveBeenCalled()
  expect(f.stripe).not.toHaveBeenCalled()
  expect(f.personal).not.toHaveBeenCalled()
  expect(reads('user_stats')).toEqual([])
})

it('keeps scoped lookup failures private', async () => {
  f.personal.mockRejectedValueOnce(new Error('private'))
  expect(await get(500)).toEqual({
    error: 'Failed to load workspace storage',
    code: 'FAILED_TO_LOAD_WORKSPACE_STORAGE',
  })
})

it.each([
  ['session', undefined],
  ['personal', undefined],
  ['workspace', undefined],
  ['workspace', 'ws'],
])('preserves unscoped %s limits with binding %s', async (kind, binding) => {
  // The personal snapshot already contains this payer's tier and storage.
  rows.user_stats = [[3 * GB]]
  const authType = kind === 'session' ? 'manual' : 'api'
  const sync = { limit: 10, remaining: 0, resetAt: 10 }
  const queued = { limit: 20, remaining: 15, resetAt: 20 }
  f.rate.mockResolvedValueOnce(sync).mockResolvedValueOnce(queued)
  expect(await get(200, '', kind, binding)).toEqual({
    success: true,
    rateLimit: {
      sync: { ...sync, isLimited: true },
      async: { ...queued, isLimited: false },
      authType,
    },
    usage,
    storage: { usedBytes: GB, limitBytes: 2 * GB, percentUsed: 50 },
  })
  expect(f.rate.mock.calls).toEqual(
    [false, true].map((isAsync) => ['actor', { id: 'private', tier }, authType, isAsync])
  )
  expect(f.snapshot).toHaveBeenCalledExactlyOnceWith('actor')
  expect(reads('workspace')).toEqual([])
  expect(payer).not.toHaveBeenCalled()
  expect(reads('permissions')).toEqual([])
  expect(f.personal).not.toHaveBeenCalled()
  expect(f.read).not.toHaveBeenCalled()
})

it('keeps disabled personal storage unlimited without another billing query', async () => {
  f.snapshot.mockResolvedValue({ ...usage, subscription: null, storageUsedBytes: GB })
  f.rate.mockResolvedValue({ remaining: 1 })
  expect((await get(200, '')).storage).toEqual({
    usedBytes: 0,
    limitBytes: Number.MAX_SAFE_INTEGER,
    percentUsed: 0,
  })
  expect(f.read).not.toHaveBeenCalled()
})
