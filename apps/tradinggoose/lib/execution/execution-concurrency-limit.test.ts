/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { getUserStorageUsage, lockStorageWorkspace } from '@/lib/billing/storage'
import { accrueUserUsageCost } from '@/lib/billing/usage-accrual'
import {
  resolveWorkflowBillingContext,
  resolveWorkspaceBillingContext,
  toRateLimitBillingScope,
} from '@/lib/billing/workspace-billing'
import { resolveServerExecutionBillingContext } from './execution-concurrency-limit'

const f = vi.hoisted(() => ({
  prod: false,
  row: {} as any,
  getSubscription: vi.fn(),
  subscription: {} as any,
  writes: [] as { table: string; ids: unknown[]; delta?: unknown }[],
  reads: [] as { table: string; ids: unknown[] }[],
}))
vi.mock('@/lib/environment', async (original) => ({
  ...(await original<object>()),
  get isProd() {
    return f.prod
  },
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    transaction(run: (tx: unknown) => unknown) {
      return run(this)
    },
    update: (table: Parameters<typeof getTableName>[0]) => ({
      set: ({ storageUsedBytes }: { storageUsedBytes: SQL }) => ({
        where: (predicate: SQL) => {
          f.writes.push({
            table: getTableName(table),
            ids: new PgDialect().sqlToQuery(predicate).params,
            delta: new PgDialect().sqlToQuery(storageUsedBytes).params[0],
          })
          return {
            returning: async () => [
              { bytes: f.row.storageUsedBytes + Number(f.writes.at(-1)!.delta) },
            ],
          }
        },
      }),
    }),
    select: () => {
      let table: string
      const q: any = {
        from: (source: Parameters<typeof getTableName>[0]) => {
          table = getTableName(source)
          return q
        },
        leftJoin: () => q,
        where: (predicate: SQL) => {
          if (table === 'organization' || table === 'user_stats')
            f.reads.push({ table, ids: new PgDialect().sqlToQuery(predicate).params })
          return q
        },
        limit: async () => [f.row],
        for: async () => [f.row],
      }
      return q
    },
  },
}))
vi.mock('@/lib/billing/core/subscription', async (original) => ({
  ...(await original<object>()),
  getActiveSubscriptionForReference: f.getSubscription,
}))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => true,
  getResolvedBillingSettings: async () => ({
    workflowExecutionChargeUsd: 0.25,
    functionExecutionChargeUsd: 0.01,
  }),
}))
vi.mock('@/lib/workspaces/billing-owner', () => ({
  serializeWorkspaceBillingOwner: (row: any) =>
    row.billingOwnerType === 'organization'
      ? { type: 'organization', organizationId: row.billingOwnerOrganizationId }
      : { type: 'user', userId: row.billingOwnerUserId },
}))
beforeEach(() => {
  f.row = {
    ownerId: 'A',
    workflowUserId: 'A',
    workspaceId: 'ws',
    billingOwnerType: 'organization',
    billingOwnerOrganizationId: 'team',
    billingOwnerUserId: null,
  }
  f.subscription = {
    id: 'sub',
    stripeSubscriptionId: 'stripe-sub',
    periodStart: null,
    periodEnd: null,
    referenceId: 'team',
    referenceType: 'organization',
    tier: { ownerType: 'organization', usageScope: 'individual' },
  }
  f.prod = false
  f.getSubscription.mockImplementation(async () => f.subscription)
  f.writes = []
  f.reads = []
})
const scope = { actorUserId: 'B', workspaceId: 'ws' }

it.each([true, false])('requires a subscription only in production (prod=%s)', async (prod) => {
  f.prod = prod
  f.subscription = null
  const warn = vi.fn()
  const result = resolveServerExecutionBillingContext({ ...scope, logger: { warn } })
  if (prod) await expect(result).rejects.toThrow('No active subscription found for this workspace')
  else {
    await expect(result).resolves.toBeNull()
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('continuing without billing limits in local development'),
      expect.objectContaining(scope)
    )
  }
})

it.each(['database connection failed', 'No active subscription query failed'])(
  'propagates local lookup errors: %s',
  async (message) => {
    const warn = vi.fn()
    f.getSubscription.mockRejectedValueOnce(new Error(message))
    await expect(
      resolveServerExecutionBillingContext({ ...scope, logger: { warn } })
    ).rejects.toThrow(message)
    expect(warn).not.toHaveBeenCalled()
  }
)

const transaction = {
  insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
  select: () => ({
    from: (table: any) => ({
      where: (where: SQL) => ({
        for: async () => {
          const ids = new PgDialect().sqlToQuery(where).params
          f.reads.push({ table: getTableName(table), ids })
          if (getTableName(table) === 'subscription')
            return [
              {
                ...structuredClone(f.subscription),
                metadata: { usageSubscription: structuredClone(f.subscription) },
              },
            ]
          return [{ currentPeriodCost: ids.includes('A') ? 100 : 0 }]
        },
      }),
    }),
  }),
  update: (table: any) => ({
    set: () => ({
      where: (where: SQL) => ({
        returning: async () => {
          const ids = new PgDialect().sqlToQuery(where).params
          f.writes.push({ table: getTableName(table), ids })
          return [{ currentPeriodCost: ids.includes('A') ? 101 : 1 }]
        },
      }),
    }),
  }),
}
it('A18 new individual team work resolves B for workspace/workflow/rate scope even when A retains both structural owner fields', async () => {
  const context = (await resolveServerExecutionBillingContext(scope))!
  expect(context).toMatchObject({
    billingUserId: 'B',
    actorUserId: 'B',
    scopeId: 'team:B',
    scopeType: 'organization_member',
  })
  expect(
    await resolveWorkflowBillingContext({ workflowId: 'workflow', actorUserId: 'B' })
  ).toMatchObject({ billingUserId: 'B', scopeId: 'team:B' })
  expect(toRateLimitBillingScope(context)).toEqual({
    userId: 'B',
    scopeId: 'team:B',
    scopeType: 'organization_member',
    organizationId: 'team',
  })
  expect(
    await accrueUserUsageCost(
      {
        userId: 'B',
        cost: 1,
        reason: 'model',
        billingContext: context,
      },
      transaction as any
    )
  ).toEqual({ currentUsageBefore: 0, currentUsageAfter: 1, report: expect.any(Function) })
  expect(f.reads.at(-1)?.ids).toEqual(['team', 'B'])
  expect(f.writes.at(-1)?.ids).toEqual(['team', 'B'])
})
it('A18 incurred A usage still settles to A team ledger after departure, independently of the latest caller', async () => {
  const incurred = await resolveWorkspaceBillingContext({ workspaceId: 'ws', actorUserId: 'A' })
  await accrueUserUsageCost(
    {
      userId: 'B',
      cost: 1,
      reason: 'settlement',
      billingContext: incurred,
    },
    transaction as any
  )
  expect(f.writes).toEqual([
    { table: 'organization_billing_ledger', ids: ['team'] },
    { table: 'organization_member_billing_ledger', ids: ['team', 'A'] },
  ])
})
it('A18 pooled and personal billing preserve their original ledger scopes', async () => {
  f.subscription.tier.usageScope = 'pooled'
  const pooled = await resolveWorkspaceBillingContext({ workspaceId: 'ws', actorUserId: 'B' })
  expect(pooled.scopeId).toBe('team')
  await accrueUserUsageCost(
    { userId: 'B', cost: 1, reason: 'pooled', billingContext: pooled },
    transaction as any
  )
  expect(f.writes).toEqual([{ table: 'organization_billing_ledger', ids: ['team'] }])
  f.row.billingOwnerType = 'user'
  f.row.billingOwnerUserId = 'A'
  f.row.billingOwnerOrganizationId = null
  f.subscription = {
    referenceId: 'A',
    referenceType: 'user',
    tier: { ownerType: 'user', usageScope: 'individual' },
  }
  expect(
    await resolveWorkspaceBillingContext({ workspaceId: 'ws', actorUserId: 'B' })
  ).toMatchObject({ billingUserId: 'A', scopeId: 'A', scopeType: 'user' })
})
it('A18 never substitutes the retained owner for a missing team execution actor', async () => {
  await expect(resolveWorkspaceBillingContext({ workspaceId: 'ws' })).rejects.toThrow(
    'requires an actor'
  )
  await expect(resolveWorkflowBillingContext({ workflowId: 'workflow' })).rejects.toThrow(
    'requires an actor'
  )
})

it.each(['individual', 'pooled', 'personal'])(
  'uses the storage payer independently of execution scope (%s)',
  async (mode) => {
    const personal = mode === 'personal'
    f.row.storageUsedBytes = 14
    if (personal) {
      f.row.billingOwnerType = 'user'
      f.row.billingOwnerUserId = 'A'
      f.subscription = {
        referenceType: 'user',
        referenceId: 'A',
        tier: { ownerType: 'user', usageScope: 'individual' },
      }
    } else f.subscription.tier.usageScope = mode
    f.subscription.tier.storageLimitGb = 1
    const payer = personal
      ? { table: 'user_stats', ids: ['A'] }
      : { table: 'organization', ids: ['team'] }
    expect(await getUserStorageUsage('B', 'ws')).toBe(14)
    await db.transaction(async (tx) => {
      const track = await lockStorageWorkspace(tx, 'ws')
      await track(5)
      await track(-5)
    })
    expect(f.reads).toEqual([payer])
    expect(f.writes).toEqual([
      { ...payer, delta: 5 },
      { ...payer, delta: -5 },
    ])
  }
)
