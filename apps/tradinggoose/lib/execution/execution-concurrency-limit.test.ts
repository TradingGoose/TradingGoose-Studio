/** @vitest-environment node */
import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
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
  getTeam: vi.fn(),
  subscription: {} as any,
  writes: [] as { table: string; ids: unknown[] }[],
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
    select: () => {
      const q: any = {
        from: () => q,
        leftJoin: () => q,
        where: () => q,
        limit: async () => [f.row],
      }
      return q
    },
  },
}))
vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: f.getTeam,
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: async () => f.subscription,
  MissingBillingSubscriptionError: class extends Error {},
}))
vi.mock('@/lib/billing/threshold-billing', () => ({ checkAndBillOverageThreshold: vi.fn() }))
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
  f.getTeam.mockImplementation(async () => f.subscription)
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
    f.getTeam.mockRejectedValueOnce(new Error(message))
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
        skipThresholdBilling: true,
      },
      transaction as any
    )
  ).toEqual({ currentUsageBefore: 0, currentUsageAfter: 1 })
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
      skipThresholdBilling: true,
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
    { userId: 'B', cost: 1, reason: 'pooled', billingContext: pooled, skipThresholdBilling: true },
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
