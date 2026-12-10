/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { systemSettings, workspace } from '@tradinggoose/db/schema'
import { getTableName, type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { updateWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'
import { withWorkspaceStorage } from './tracking'

type Pool = {
  capacity: number
  active: number
  peak: number
  waiting: Array<() => void>
}
type Scope = { pool: 'main' | 'admission'; locked: boolean }
const f = vi.hoisted(() => ({
  enabled: true,
  stripeConfigured: true,
  main: {} as Pool,
  admission: {} as Pool,
  row: {} as Record<string, unknown>,
  query: vi.fn(),
  run: vi.fn(),
  globalReads: 0,
  settingsScopes: [] as string[],
  accountLocks: 0,
  workspaceHeld: false,
  workspaceWaiters: [] as Array<() => void>,
  holdWorkspace: Promise.resolve(),
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: {
    select: () => f.query(null),
    transaction: (write: unknown) => f.run('main', write),
  },
  organizationAdmissionDb: { transaction: (write: unknown) => f.run('admission', write) },
}))
vi.mock('@/lib/system-services/stripe-runtime', () => ({
  hasStripeSecretKey: () => f.stripeConfigured,
}))
vi.mock('@/lib/billing/tiers', () => ({
  getDefaultBillingTier: vi.fn(),
  isOrganizationSubscription: (sub: any) => sub?.tier.ownerType === 'organization',
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  getPersonalEffectiveSubscription: async (_userId: string, store: { scope: Scope }) => {
    expect(store.scope).toBeDefined()
    return { tier: { storageLimitGb: 1 } }
  },
  getActiveSubscriptionForReference: async (_reference: unknown, store: { scope: Scope }) => {
    expect(store.scope).toBeDefined()
    return { tier: { storageLimitGb: 1 } }
  },
}))
vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: async (_id: string, store: { scope: Scope }) => {
    expect(store.scope.pool).toBe('admission')
    return { tier: { ownerType: 'organization' } }
  },
}))
vi.mock('@/lib/permissions/utils', () => ({
  getWorkspaceById: async () => (await db.select().from(workspace).limit(1))[0],
}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: async (_target: unknown, write: () => unknown, tx: any) => {
    expect(tx.scope.pool).toBe('admission')
    return write()
  },
}))
vi.mock('@/lib/workspaces/access-revocation', () => ({
  revokeWorkspaceExecutions: async (tx: any) => {
    expect(tx.scope.pool).toBe('admission')
    return []
  },
  drainRevokedExecutions: vi.fn(),
}))

async function acquire(pool: Pool) {
  if (pool.active === pool.capacity) {
    await new Promise<void>((done) =>
      pool.waiting.push(() => {
        pool.active++
        done()
      })
    )
  } else pool.active++
  pool.peak = Math.max(pool.peak, pool.active)
  return () => {
    pool.active--
    pool.waiting.shift()?.()
  }
}
function query(scope: Scope | null) {
  let table: any
  let lock = false
  const chain: any = {
    from(value: any) {
      table = value
      return chain
    },
    innerJoin: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    groupBy: () => chain,
    for: () => {
      lock = true
      return chain
    },
    as: () => ({ storedDocuments: true, bytes: sql`bytes` }),
    then: (resolve: any, reject: any) =>
      (async () => {
        const release = scope ? null : await acquire(f.main)
        if (!scope) f.globalReads++
        try {
          const name = table.storedDocuments ? 'stored_documents' : getTableName(table)
          if (name === 'workspace') {
            if (lock && scope) {
              if (f.workspaceHeld) await new Promise<void>((done) => f.workspaceWaiters.push(done))
              else f.workspaceHeld = true
              scope.locked = true
              await f.holdWorkspace
            }
            return [{ ...f.row }]
          }
          if (name === 'system_settings' || name === 'system_billing_settings') {
            f.settingsScopes.push(scope?.pool ?? 'global')
            return [{ id: 'global', billingEnabled: f.enabled }]
          }
          if (name === 'member') return [{ role: 'owner' }]
          if (lock) f.accountLocks++
          return [{ bytes: 0 }]
        } finally {
          release?.()
        }
      })().then(resolve, reject),
  }
  return chain
}
beforeEach(() => {
  f.enabled = true
  f.stripeConfigured = true
  f.main = { capacity: 20, active: 0, peak: 0, waiting: [] }
  f.admission = { capacity: 10, active: 0, peak: 0, waiting: [] }
  f.row = {
    id: 'w1',
    ownerId: 'A',
    billingOwnerType: 'user',
    billingOwnerUserId: 'A',
    billingOwnerOrganizationId: null,
  }
  f.globalReads = 0
  f.settingsScopes = []
  f.accountLocks = 0
  f.workspaceHeld = false
  f.workspaceWaiters = []
  f.holdWorkspace = Promise.resolve()
  f.query.mockImplementation(query)
  f.run.mockReset().mockImplementation(async (pool: Scope['pool'], write: any) => {
    const release = await acquire(f[pool])
    const scope = { pool, locked: false }
    try {
      return await write({
        scope,
        select: () => query(scope),
        execute: async (statement: SQL) => {
          expect(new PgDialect().sqlToQuery(statement).params).toEqual([1910620202, 'team'])
        },
        update: () => ({
          set: (values: Record<string, unknown>) => ({
            where: () => ({
              returning: async () => [Object.assign(f.row, values)],
            }),
          }),
        }),
        delete: () => ({ where: async () => [] }),
      })
    } finally {
      if (scope.locked) {
        const next = f.workspaceWaiters.shift()
        if (next) next()
        else f.workspaceHeld = false
      }
      release()
    }
  })
})

const modes = [
  { name: 'billing enabled', enabled: true, stripeConfigured: true },
  { name: 'billing disabled', enabled: false, stripeConfigured: true },
  { name: 'Stripe unconfigured', enabled: true, stripeConfigured: false },
]
it.each(modes.flatMap((mode) => [false, true].map((supplied) => ({ ...mode, supplied }))))(
  'J1.1 $name supplied transaction=$supplied: twenty storage requests and unrelated reads progress',
  async ({ enabled, stripeConfigured, supplied }) => {
    Object.assign(f, { enabled, stripeConfigured })
    let resume!: () => void
    f.holdWorkspace = new Promise<void>((done) => {
      resume = done
    })
    const mutate = vi.fn(async () => 'done')
    const requests = Array.from({ length: 20 }, () =>
      supplied
        ? db.transaction((tx) => withWorkspaceStorage(['w1'], mutate, tx))
        : withWorkspaceStorage(['w1'], mutate)
    )
    await vi.waitFor(() => expect(f.workspaceWaiters).toHaveLength(19))
    expect(f.main.active).toBe(20)
    expect(mutate).not.toHaveBeenCalled()
    const unrelated = db
      .select()
      .from(systemSettings)
      .limit(1)
      .then((rows) => rows)
    await vi.waitFor(() => expect(f.main.waiting).toHaveLength(1))
    resume()
    expect(await Promise.all(requests)).toEqual(Array(20).fill('done'))
    expect(await unrelated).toHaveLength(1)
    expect(mutate).toHaveBeenCalledTimes(20)
    expect(f.run).toHaveBeenCalledTimes(20)
    expect(f.settingsScopes.filter((scope) => scope === 'main')).toHaveLength(40)
    expect(f.globalReads).toBe(1)
    expect(f.main).toMatchObject({ capacity: 20, peak: 20, active: 0, waiting: [] })
    expect(f.accountLocks).toBe(enabled && stripeConfigured ? 20 : 0)
  }
)

it.each(
  modes.flatMap((mode) => ['import', 'release'].map((direction) => ({ ...mode, direction })))
)(
  'J1.2 $name $direction: admission workspace holder releases twenty general-pool storage waiters',
  async ({ enabled, stripeConfigured, direction }) => {
    Object.assign(f, { enabled, stripeConfigured })
    if (direction === 'release') {
      Object.assign(f.row, {
        billingOwnerType: 'organization',
        billingOwnerUserId: null,
        billingOwnerOrganizationId: 'team',
      })
    }
    let resume!: () => void
    f.holdWorkspace = new Promise<void>((done) => {
      resume = done
    })
    const transfer = updateWorkspaceBillingOwner({
      actingUserId: 'A',
      workspaceId: 'w1',
      billingOwner:
        direction === 'import'
          ? { type: 'organization', organizationId: 'team' }
          : { type: 'user', userId: 'A' },
    })
    await vi.waitFor(() => expect(f.workspaceHeld).toBe(true))
    const mutate = vi.fn(async () => 'done')
    const requests = Array.from({ length: 20 }, () => withWorkspaceStorage(['w1'], mutate))
    await vi.waitFor(() => expect(f.workspaceWaiters).toHaveLength(20))
    expect(f.main.active).toBe(20)
    expect(f.admission.active).toBe(1)
    const unrelated = db
      .select()
      .from(systemSettings)
      .limit(1)
      .then((rows) => rows)
    await vi.waitFor(() => expect(f.main.waiting).toHaveLength(1))
    resume()
    expect((await transfer).billingOwnerType).toBe(direction === 'import' ? 'organization' : 'user')
    expect(await Promise.all(requests)).toEqual(Array(20).fill('done'))
    expect(await unrelated).toHaveLength(1)
    expect(f.settingsScopes.filter((scope) => scope === 'admission')).toHaveLength(
      direction === 'import' ? 4 : 2
    )
    expect(f.settingsScopes.filter((scope) => scope === 'main')).toHaveLength(40)
    expect(f.globalReads).toBe(2) // Preflight workspace read and the unrelated request only.
    expect(f.accountLocks).toBe(enabled && stripeConfigured ? 22 : 0)
    expect(f.main).toMatchObject({ capacity: 20, peak: 20, active: 0, waiting: [] })
    expect(f.admission).toMatchObject({ capacity: 10, peak: 1, active: 0, waiting: [] })
  }
)
