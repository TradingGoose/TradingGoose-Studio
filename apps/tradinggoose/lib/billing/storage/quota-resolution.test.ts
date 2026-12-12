/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { getTableName, type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { ensureDefaultUserSubscription } from '@/lib/billing/core/subscription'
import { resetUserDefaultUsageToOnboardingAllowanceBalance } from '@/lib/billing/core/usage'
import { checkStorageQuota, getUserStorageLimit } from './limits'
import { getStorageLimit, withWorkspaceStorage } from './tracking'

const f = vi.hoisted(() => ({
  events: [] as string[],
  owners: new Map<string, string>(),
  waiters: new Map<string, Array<() => void>>(),
  tiers: [] as any[],
  subs: [] as any[],
  writes: [] as string[],
  reads: [] as string[],
  enabled: true,
  bytes: 0,
  usage: 0,
  next: 'storage',
  run: null as any,
  global: null as any,
  onStats: () => {},
  onSubscription: () => {},
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: {
    transaction: (write: any) => f.run(write),
    select: (...args: any[]) => f.global.select(...args),
    insert: (...args: any[]) => f.global.insert(...args),
  },
}))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: f.enabled }),
  getResolvedBillingSettings: async () => ({ billingEnabled: f.enabled }),
  isBillingEnabledForRuntime: async () => f.enabled,
}))
vi.mock('@/lib/urls/utils', () => ({ getBaseUrl: () => 'http://localhost:3000' }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}))

const personal = { type: 'user' as const, userId: 'A' }
const team = { type: 'organization' as const, organizationId: 'team' }
const params = (condition: SQL) => new PgDialect().sqlToQuery(condition).params
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
async function lock(name: string, actor: string) {
  if (f.owners.has(name) && f.owners.get(name) !== actor) {
    f.events.push(`${actor}:wait:${name}`)
    // Report the known cycle immediately instead of letting the fixture hit its deadline.
    if (actor === 'storage' && name === 'subscription' && f.owners.get('stats') === actor)
      throw new Error('quota attempted a subscription write while holding stats')
    await new Promise<void>((done) => f.waiters.set(name, [...(f.waiters.get(name) ?? []), done]))
  }
  f.owners.set(name, actor)
  f.events.push(`${actor}:lock:${name}`)
}
function release(name: string, actor: string) {
  if (f.owners.get(name) !== actor) return
  f.owners.delete(name)
  f.waiters.get(name)?.shift()?.()
}
function store(actor: string) {
  const local: any[] = []
  return {
    select: () => {
      let table: any
      let condition: SQL
      let locking = false
      const q: any = {
        from: (value: any) => {
          table = value
          return q
        },
        innerJoin: () => q,
        where: (value: SQL) => {
          condition = value
          return q
        },
        limit: () => q,
        orderBy: () => q,
        groupBy: () => q,
        for: () => {
          locking = true
          return q
        },
        as: () => ({ stored: true, bytes: sql`bytes` }),
        then: (resolve: any, reject: any) =>
          (async () => {
            const name = table.stored ? 'stored' : getTableName(table)
            f.reads.push(`${actor}:${name}`)
            const values = condition ? params(condition) : []
            if (name === 'workspace')
              return [{ id: 'ws', ownerId: 'A', billingOwnerType: 'user', billingOwnerUserId: 'A' }]
            if (name === 'user_stats') {
              if (locking) {
                await lock('stats', actor)
                f.onStats()
              }
              return [{ bytes: f.usage, grantedOnboardingAllowanceUsd: '10' }]
            }
            if (name === 'workspace_file') return [{ bytes: f.bytes }]
            if (name === 'stored') return [{ bytes: 0 }]
            if (name === 'subscription')
              return [...f.subs, ...local].filter(
                (row) =>
                  row.referenceType === values[0] &&
                  row.referenceId === values[1] &&
                  values.slice(2).includes(row.status)
              )
            if (name === 'system_billing_tier')
              return values.includes(true)
                ? f.tiers.filter((tier) => tier.isDefault)
                : f.tiers.filter((tier) => values.includes(tier.id))
            throw new Error(`Unexpected read: ${name}`)
          })().then(resolve, reject),
      }
      return q
    },
    insert: (table: any) => ({
      values: (row: any) => ({
        onConflictDoUpdate: async () => {
          expect(getTableName(table)).toBe('subscription')
          f.writes.push(`${actor}:subscription`)
          await lock('subscription', actor)
          local.push(row)
          f.onSubscription()
        },
      }),
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: async () => {
          expect(getTableName(table)).toBe('user_stats')
          await lock('stats', actor)
          f.writes.push(`${actor}:stats`)
          if (values.storageUsedBytes) f.usage += Number(params(values.storageUsedBytes)[0])
        },
      }),
    }),
  }
}
const tier = (id: string, limit: number | null, ownerType = 'user') => ({
  id,
  storageLimitGb: limit,
  isDefault: id === 'default',
  ownerType,
  usageScope: ownerType === 'user' ? 'individual' : 'pooled',
  status: 'active',
})
const sub = (billingTierId: string, status = 'active', ownerType = 'user', periodEnd = 1) => ({
  id: billingTierId,
  billingTierId,
  status,
  referenceType: ownerType,
  referenceId: ownerType === 'user' ? 'A' : 'team',
  periodEnd: new Date(periodEnd),
})
beforeEach(() => {
  f.events = []
  f.writes = []
  f.reads = []
  f.owners.clear()
  f.waiters.clear()
  f.tiers = [tier('default', 1)]
  f.subs = []
  f.enabled = true
  f.bytes = 0
  f.usage = 0
  f.next = 'storage'
  f.onStats = () => {}
  f.onSubscription = () => {}
  f.global = store('global')
  f.run = async (write: any) => {
    const actor = f.next
    try {
      return await write(store(actor))
    } finally {
      release('stats', actor)
      release('subscription', actor)
    }
  }
})

it('M2.1 actual storage quota progresses while cancellation holds subscription and waits for stats', async () => {
  const stats = deferred()
  const subscription = deferred()
  const mutate = deferred()
  f.onStats = stats.resolve
  f.onSubscription = subscription.resolve
  const storing = withWorkspaceStorage(['ws'], async () => {
    await mutate.promise
    f.bytes = 1
  })
  await stats.promise
  f.next = 'cancellation'
  const cancelling = db.transaction(async (tx) => {
    await ensureDefaultUserSubscription('A', tx)
    await resetUserDefaultUsageToOnboardingAllowanceBalance('A', tx)
  })
  await subscription.promise
  await vi.waitFor(() => expect(f.events).toContain('cancellation:wait:stats'))
  mutate.resolve()
  const results = await Promise.allSettled([storing, cancelling])
  expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
  expect(f.events).not.toContain('storage:wait:subscription')
  expect(f.writes).toEqual(['cancellation:subscription', 'storage:stats', 'cancellation:stats'])
  expect(f.usage).toBe(1)
  expect(f.owners.size).toBe(0)
  expect(f.reads.some((read) => read.startsWith('global:'))).toBe(false)
})

it.each(['missing', 'canceled'])(
  'M2.2 %s personal entitlement uses the configured default without repair',
  async (state) => {
    if (state === 'canceled') f.subs = [sub('default', 'canceled')]
    expect(await getStorageLimit(personal, store('quota') as any)).toBe(1024 ** 3)
    expect(f.writes).toEqual([])
    expect(f.reads.every((read) => read.startsWith('quota:'))).toBe(true)
  }
)

it.each([0, 2, null, -1, Number.NaN])(
  'M2.3 active personal limit %s retains its configured allowance instead of default',
  async (limit) => {
    f.tiers.push(tier('active', limit))
    f.subs = [sub('active')]
    expect(await getStorageLimit(personal)).toBe(limit === 2 ? 2 * 1024 ** 3 : 0)
    expect(f.writes).toEqual([])
  }
)

it('M2.4 absent configured default retains zero allowance without subscription mutation', async () => {
  f.tiers = []
  expect(await getStorageLimit(personal)).toBe(0)
  expect(f.writes).toEqual([])
})

it('M2.5 organization uses effective entitled selection and never falls back to personal default', async () => {
  expect(await getStorageLimit(team)).toBe(0)
  f.tiers.push(tier('older', 2, 'organization'), tier('newer', 3, 'organization'))
  f.subs = [sub('older', 'active', 'organization', 1), sub('newer', 'trialing', 'organization', 2)]
  expect(await getStorageLimit(team)).toBe(3 * 1024 ** 3)
  f.subs.forEach((row) => {
    row.status = 'canceled'
  })
  expect(await getStorageLimit(team)).toBe(0)
  expect(f.writes).toEqual([])
})

it('M2.6 scoped and unscoped quotas retain default allowance and disabled billing skips reads/writes', async () => {
  expect(await getUserStorageLimit('A')).toBe(1024 ** 3)
  expect(await checkStorageQuota('collaborator', 1, 'ws')).toMatchObject({
    allowed: true,
    limit: 1024 ** 3,
  })
  expect(await checkStorageQuota('A', 1024 ** 3 + 1)).toMatchObject({ allowed: false })
  expect(f.writes).toEqual([])
  f.enabled = false
  f.reads = []
  expect(await getUserStorageLimit('A')).toBe(Number.MAX_SAFE_INTEGER)
  expect(await checkStorageQuota('A', Number.MAX_SAFE_INTEGER, 'ws')).toMatchObject({
    allowed: true,
  })
  expect(f.reads).toEqual([])
  expect(f.writes).toEqual([])
})
