/** @vitest-environment node */

import { db } from '@tradinggoose/db'
import { subscription } from '@tradinggoose/db/schema'
import { eq, getTableName, SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import type Stripe from 'stripe'
import { beforeEach, expect, it, vi } from 'vitest'
import { checkInternalAuth } from '@/lib/auth/hybrid'
import { verifyInternalTokenDetailed } from '@/lib/auth/internal-token'
import { beginWorkflowModelUsage, recordModelUsage } from '@/lib/billing/model-usage'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import { type BillingTierRecord, getSubscriptionBillingScope } from '@/lib/billing/tiers'
import {
  accrueUserUsageCost,
  assertSubscriptionWorkSettled,
  getSubscriptionUsagePeriods,
  snapshotSubscriptionUsage,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { resolveExecutionBillingContext } from '@/lib/billing/workspace-billing'
import { copilotThreadOwnerId } from '@/lib/copilot/agent/ownership'
import { claimCopilotAdmission } from '@/lib/copilot/agent/receipts'
import { handleCopilotWorkerOperation } from '@/lib/copilot/agent/worker-server'
import { nativeAdmissionId } from '@/lib/copilot/native/identity'
import { completePendingExecution } from '@/lib/execution/pending-execution'
import { cleanupExpiredIdempotencyKeys } from '@/lib/idempotency/cleanup'
import { recoverInterruptedDocuments } from '@/lib/knowledge/documents/claim'
import { executionLogger } from '@/lib/logs/execution/logger'
import type { NativeCost } from '@/lib/mastra/usage'
import { dispatchWorkflowPauseNotifications } from '@/lib/workflows/human-in-the-loop/notifications'
import { POST as functionPost } from '@/app/api/function/execute/route'
import { GET as cleanup } from '@/app/api/webhooks/cleanup/idempotency/route'
import * as workers from '@/background/pending-execution-worker'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { saveExecutionContext } from '@/executor/checkpoint'
import { FunctionBlockHandler } from '@/executor/handlers/function/function-handler'
import { handleInvoiceFinalized } from './invoices'
import { handleStripeSubscriptionDeleted, lockOrganizationBillingAccount } from './subscription'

const f = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  invoices: [] as any[],
  lines: vi.fn(),
  pendingRead: vi.fn(),
  items: [] as any[],
  failure: '',
  method: null as any,
  customerMethod: 'pm_customer',
  calls: [] as string[],
  retrieve: vi.fn(),
  restore: vi.fn(),
  sync: vi.fn(),
  context: null as any,
  runtime: vi.fn(),
  modelCost: { total: 2, currency: 'USD' } as NativeCost,
  transactions: Promise.resolve() as Promise<unknown>,
}))
const dialect = new PgDialect()
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
const matches = (row: any, condition?: SQL) => {
  if (!condition) return true
  const query = dialect.sqlToQuery(condition)
  if (
    query.sql.includes("->'environment'->>'userId' =") &&
    row.executionData.environment.userId !== query.params.at(-1)
  )
    return false
  if (query.sql.includes("->>'stripeSubscriptionId'")) {
    expect.soft(query.sql).toContain("->>'stripeSubscriptionId' = $1 and ")
    expect.soft(query.sql).toContain("->>'periodStart' is not distinct from $2")
    const sub = contextOf(row)?.subscription
    if (
      query.params[0] == null ||
      sub?.stripeSubscriptionId !== query.params[0] ||
      (sub.periodStart ? new Date(sub.periodStart).toISOString() : null) !== query.params[1]
    )
      return false
    return !row.namespace || (row.namespace === query.params[2] && row.result.accounted === false)
  }
  if (query.sql.includes("->'billing'->>'pendingExecutionId'"))
    return (
      Boolean(row.endedAt) &&
      (row.executionId === query.params[0] ||
        row.executionData?.billing?.pendingExecutionId === query.params[1])
    )
  if (query.sql.includes('@.settled == false'))
    return Object.values(row.metadata?.usageSettlements ?? {}).some(
      (period: any) => !period.settled
    )
  if (query.sql.includes(' @? ')) {
    const id = query.params[0]
    expect(subscription.metadata.getSQLType()).toBe('json')
    expect(query.sql).toBe(
      `("subscription"."stripe_subscription_id" = $1 or ("subscription"."metadata"->'usageSettlements')::jsonb @? $2::jsonpath)`
    )
    expect(query.params).toEqual([
      id,
      `$.* ? (@.subscription.stripeSubscriptionId == ${JSON.stringify(id)})`,
    ])
    return (
      row.stripeSubscriptionId === id ||
      Object.values(row.metadata?.usageSettlements ?? {}).some(
        (receipt: any) => receipt.subscription.stripeSubscriptionId === id
      )
    )
  }
  if (query.sql.includes('"created_at" <'))
    return row.createdAt < new Date(query.params[0] as string)
  if (query.sql.includes("->>'settled' = 'false'"))
    return row.namespace === query.params[0] && row.result.settled === false
  if (query.sql.includes('exists (select 1 from "knowledge_base"'))
    return (
      row.id === query.params[0] &&
      row.knowledgeBaseId === query.params[1] &&
      f.tables.knowledge_base.some(
        (base) => base.id === query.params[2] && base.workspaceId === query.params[3]
      )
    )
  const terms = [...query.sql.matchAll(/"(\w+)"\."(\w+)" = \$(\d+)/g)]
  return terms.every(([, , field, n]) => row[camel(field)] === query.params[Number(n) - 1])
}
const contextOf = (row: any) =>
  row.payload?.billingContext ?? row.executionData?.billing?.context ?? row.result?.billingContext
function project(row: any, fields?: Record<string, any>) {
  if (!fields) return structuredClone(row)
  const billingContext = contextOf(row)
  const expressions: Record<string, unknown> = {
    workspacePermission: row.workspacePermission,
    billingContext,
    captured: billingContext?.subscription,
    billing: row.executionData?.billing,
  }
  return Object.fromEntries(
    Object.entries(fields).map(([key, col]) => [
      key,
      col instanceof SQL ? expressions[key] : row[camel(col.name)],
    ])
  )
}
function mutation(write: (fields?: Record<string, any>) => any[]) {
  const returning = async (fields?: Record<string, any>) => write(fields)
  return {
    returning,
    then: (resolve: any, reject: any) => returning().then(resolve, reject),
  }
}
function connection() {
  return {
    execute: async () => [],
    select: (fields?: Record<string, any>) => {
      let table = ''
      let where: SQL | undefined
      const q: any = {
        from: (value: any) => {
          table = getTableName(value)
          return q
        },
        where: (condition: SQL) => {
          where = condition
          return q
        },
        limit: () => q,
        innerJoin: () => q,
        leftJoin: () => q,
        for: () => q,
        orderBy: () => q,
        then: (resolve: any, reject: any) =>
          Promise.resolve()
            .then(() => {
              const rows = (f.tables[table] ?? [])
                .filter((row) => matches(row, where))
                .map((row) => project(row, fields))
              if (table === 'pending_execution') f.pendingRead()
              return rows
            })
            .then(resolve, reject),
      }
      return q
    },
    update: (value: any) => ({
      set: (updates: any) => ({
        where: (condition: SQL) => {
          return mutation(() => {
            const rows = f.tables[getTableName(value)].filter((row) => matches(row, condition))
            for (const row of rows)
              for (const [key, entry] of Object.entries(updates)) {
                if (entry instanceof SQL) {
                  const query = dialect.sqlToQuery(entry)
                  row[key] = query.sql.includes(' + ')
                    ? Number(row[key]) + Number(query.params[0] ?? 1)
                    : row[camel([...query.sql.matchAll(/"(\w+)"/g)].at(-1)![1])]
                } else row[key] = structuredClone(entry)
              }
            return rows
          })
        },
      }),
    }),
    insert: (value: any) => ({
      values: (row: any) => {
        let ignore = false
        const insert = () => {
          const table = getTableName(value)
          const rows = f.tables[table]
          const byId = table === 'verification' || table === 'pending_execution'
          const key = byId ? 'id' : table === 'idempotency_key' ? 'key' : 'userId'
          if (rows.some((r) => r[key] === row[key] && r.namespace === row.namespace)) {
            if (ignore) return []
            throw new Error('Duplicate key')
          }
          const stored = JSON.parse(JSON.stringify(row))
          rows.push({ currentPeriodCost: '0', totalCost: '0', ...stored })
          return [row]
        }
        return {
          ...mutation(insert),
          onConflictDoNothing() {
            ignore = true
            return this
          },
        }
      },
    }),
    delete: (value: any) => ({
      where: (condition: SQL) =>
        mutation((fields) => {
          const table = getTableName(value)
          const removed = f.tables[table].filter((row) => matches(row, condition))
          f.tables[table] = f.tables[table].filter((row) => !removed.includes(row))
          return removed.map((row) => project(row, fields))
        }),
    }),
  }
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await vi.importActual('@tradinggoose/db/schema')),
  db: {
    ...connection(),
    transaction: (write: any) => {
      const result = f.transactions.then(async () => {
        const before = structuredClone(f.tables)
        try {
          const value = await write(connection())
          if (f.failure === 'commit') throw new Error('commit failed')
          return value
        } catch (error) {
          f.tables = before
          throw error
        }
      })
      f.transactions = result.catch(() => {})
      return result
    },
  },
}))
vi.mock('@/lib/yjs/server/bootstrap-review-target', () => ({
  readSavedEntityFieldsForExecution: async () => ({
    codeText: 'return 1',
    schemaText: JSON.stringify({
      type: 'function',
      function: { parameters: { type: 'object', properties: {} } },
    }),
  }),
}))
vi.mock('@/lib/redis', () => ({ getRedisClient: () => null, getRedisStorageMode: () => 'local' }))
vi.mock('@/lib/trigger/settings', async (original) => ({
  ...(await original<object>()),
  getTriggerExecutionState: async () => ({ mode: 'local' }),
}))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({
  readEntityListMembersFromDb: async () => [{ id: 'notify', name: 'Notify' }],
}))
vi.mock('@/lib/auth/internal', () => ({ verifyCronAuth: () => null }))
vi.mock('@/lib/auth/hybrid', () => ({
  AuthType: { API_KEY: 'api_key', INTERNAL_JWT: 'internal_jwt' },
  checkInternalAuth: vi.fn(async () => ({ success: true, userId: 'actor' })),
}))
vi.mock('@/lib/billing', () => ({
  checkServerSideUsageLimits: async () => ({ isExceeded: false }),
}))
vi.mock('@/lib/indicators/custom/operations', () => ({
  listCustomIndicatorRuntimeEntries: async () => [],
}))
vi.mock('@/lib/indicators/default/runtime', () => ({ DEFAULT_INDICATOR_RUNTIME_ENTRIES: [] }))
vi.mock('@/app/api/function/code-resolution', () => ({
  resolveCodeVariables: (code: string) => ({ resolvedCode: code, contextVariables: {} }),
}))
vi.mock('@/app/api/function/typescript-utils', () => ({
  findFunctionPineDisallowedReason: async () => null,
  transpileTypeScriptCode: async (code: string) => code,
  extractJavaScriptImports: (remainingCode: string) => ({
    remainingCode,
    imports: '',
    importLineCount: 0,
  }),
}))
vi.mock('@/app/api/function/e2b-execution', () => ({ executeFunctionWithRuntimeGate: f.runtime }))
vi.mock('@/lib/copilot/agent/ownership', async (original) => ({
  ...(await original<object>()),
  readCopilotJob: async () => ({ id: copilot.runId, runId: copilot.runId }),
}))
vi.mock('@/lib/mastra/runtime', () => ({
  getNativeWorkflowsStore: async () => ({
    getRunOwnership: async ({ runId }: { runId: string }) =>
      runId === fence.runId ? { ...fence, live: true } : null,
  }),
}))
vi.mock('@/lib/billing/calculations/usage-monitor', () => ({
  checkServerSideUsageLimits: async () => ({ isExceeded: false }),
}))
vi.mock('@/lib/mastra/pricing', () => ({ calculateNativeCost: async () => f.modelCost }))
vi.mock('@/app/api/monitors/reconcile', () => ({ notifyMonitorsReconcile: async () => {} }))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => true,
  getResolvedBillingSettings: async () => ({ overageThresholdDollars: 10 }),
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  getSubscriptionByStripeSubscriptionId: async (id: string) =>
    f.tables.subscription.find((row) => row.stripeSubscriptionId === id) ?? null,
  readEffectiveSubscription: async () =>
    f.tables.subscription.find((row) => ['active', 'trialing', 'past_due'].includes(row.status)) ??
    null,
  ensureDefaultUserSubscription: f.restore,
}))
vi.mock('@/lib/billing/tiers/persistence', () => ({
  syncSubscriptionBillingTierFromStripeSubscription: f.sync,
}))
function fail(stage: string) {
  if (f.failure === stage) {
    f.failure = ''
    throw new Error(`${stage} failed`)
  }
}
const invoiceById = (id: string) => f.invoices.find((row) => row.id === id)
function updateInvoice(id: string, values: Record<string, unknown>) {
  const row = Object.assign(invoiceById(id), values)
  if (row.auto_advance)
    f.calls.push(
      row.collection_method === 'send_invoice' ? 'native notification' : 'automatic collection'
    )
  return row
}
const periodQuery = { customer: 'cus', created: { gte: 1767225600 }, limit: 100 }
const stripe = {
  subscriptions: { retrieve: f.retrieve, list: async function* () {} },
  checkout: { sessions: { list: async function* () {} } },
  customers: {
    retrieve: async () => ({ invoice_settings: { default_payment_method: f.customerMethod } }),
  },
  invoices: {
    list: vi.fn(({ customer, created, subscription, status }) =>
      f.invoices.filter(
        (i) =>
          i.customer === customer &&
          (!created || i.created >= created.gte) &&
          (!subscription || i.parent?.subscription_details.subscription === subscription) &&
          (!status || i.status === status)
      )
    ),
    retrieve: vi.fn(invoiceById),
    create: async (values: any) => {
      fail('invoice')
      const row = { id: `in_${f.invoices.length}`, status: 'draft', created: 1767225600, ...values }
      f.invoices.push(row)
      f.calls.push('invoice')
      fail('invoice acknowledgement')
      return row
    },
    listLineItems: async function* (id: string) {
      f.lines(id)
      yield* f.items.filter((row) => row.invoice === id)
    },
    finalizeInvoice: async (id: string, values: any) => {
      fail('finalize')
      f.calls.push('finalize')
      const row = updateInvoice(id, { status: 'open', ...values })
      fail('finalize acknowledgement')
      return row
    },
    update: async (id: string, values: any) => {
      const row = updateInvoice(id, values)
      fail('advance acknowledgement')
      return row
    },
    pay: async (id: string) => {
      fail('payment')
      f.calls.push('pay')
      const invoice = updateInvoice(id, { status: 'paid', auto_advance: false })
      fail('payment acknowledgement')
      return invoice
    },
  },
  invoiceItems: {
    create: async (values: any) => {
      fail('item')
      f.items.push(values)
      f.calls.push('item')
      fail('item acknowledgement')
    },
  },
}
vi.mock('@/lib/billing/stripe-client', () => ({ requireStripeClient: () => stripe }))
const tier = {
  id: 'payg',
  ownerType: 'user',
  usageScope: 'individual',
  displayName: 'PAYG',
  includedUsageLimitUsd: '5',
} as BillingTierRecord
const original = () => {
  const sub = {
    id: 'local',
    referenceType: 'user',
    referenceId: 'actor',
    stripeSubscriptionId: 'sub_old',
    stripeCustomerId: 'cus',
    status: 'active',
    seats: null,
    periodStart: new Date('2026-01-01'),
    periodEnd: new Date('2026-02-01'),
    metadata: null,
    tier,
  }
  return { ...sub, metadata: { usageSubscription: sub } }
}
async function cancel() {
  const remote = { id: 'sub_old', customer: 'cus', status: 'canceled' } as Stripe.Subscription
  const settle = await db.transaction(async (tx) => {
    await lockOrganizationBillingAccount(remote.customer, tx)
    await tx
      .update(subscription)
      .set({ status: remote.status })
      .where(eq(subscription.stripeSubscriptionId, remote.id))
    return handleStripeSubscriptionDeleted(remote, tx)
  })
  await settle()
}
const receipt = () => Object.values(f.tables.subscription[0].metadata.usageSettlements)[0] as any
const actorContext = (userId = 'actor') =>
  ({
    subscription: original(),
    tier,
    billingOwner: { type: 'user', userId },
    billingUserId: userId,
    actorUserId: userId,
    scopeType: 'user',
    scopeId: userId,
  }) as const

const savedOutput = {
  success: true,
  result: { completed: 1 },
  stdout: 'saved output',
  executionTime: 2000,
  userCodeStartLine: 3,
}
beforeEach(() => {
  vi.clearAllMocks()
  f.failure = ''
  f.context = null
  f.runtime.mockReset().mockResolvedValue(savedOutput)
  f.modelCost = { total: 2, currency: 'USD' }
  f.transactions = Promise.resolve()
  f.method = 'pm_subscription'
  f.invoices = []
  f.items = []
  f.calls = []
  f.tables = {
    subscription: [original()],
    user_stats: [
      {
        userId: 'actor',
        currentPeriodCost: '13',
        totalCost: '13',
        currentPeriodCopilotCost: '0',
        totalCopilotCost: '0',
        totalCopilotCalls: 0,
        totalCopilotTokens: 0,
        totalTokensUsed: 0,
        billedOverageThisPeriod: '0',
        grantedOnboardingAllowanceUsd: '7',
      },
    ],
    organization_billing_ledger: [],
    organization_member_billing_ledger: [],
    pending_execution: [],
    workflow_execution_logs: [],
    workspace: [{ id: 'workspace', billingOwnerType: 'user' }],
    permissions: [
      { userId: 'actor', entityType: 'workspace', entityId: 'workspace', permissionType: 'write' },
    ],
    workflow: [],
    document: [],
    embedding: [],
    knowledge_base: [],
    organization: [{ id: 'team', stripeCustomerId: 'cus' }],
    verification: [],
    idempotency_key: [],
  }
  f.retrieve.mockImplementation(async () => {
    fail('retrieve')
    return {
      customer: 'cus',
      status: 'canceled',
      items: { data: [{ current_period_start: 1772323200 }] },
      collection_method: 'charge_automatically',
      default_payment_method: f.method,
    }
  })
  f.sync.mockImplementation(async () => {
    fail('sync')
    return tier
  })
  f.restore.mockImplementation(async () => {
    const row = f.tables.subscription[0]
    if (row.status !== 'canceled') return row
    f.tables.user_stats[0].currentPeriodCost = '0'
    return Object.assign(row, {
      status: 'active',
      stripeSubscriptionId: null,
      periodStart: null,
      periodEnd: null,
      tier: { ...tier, isDefault: true },
    })
  })
})
it.each(['pm_subscription', { id: 'pm_subscription' }, null])(
  'final invoices preserve native payment-method precedence: %j',
  async (method) => {
    f.method = method
    await cancel()
    expect(f.invoices[0].default_payment_method).toBe(method ? 'pm_subscription' : 'pm_customer')
    expect(f.items).toHaveLength(1)
    expect(f.items[0].amount).toBe(800)
    expect(f.calls).toEqual(['invoice', 'item', 'finalize', 'automatic collection', 'pay'])
    expect(receipt()).toMatchObject({ settled: true, invoiceId: 'in_0', billedOverage: 8 })
    await cancel()
    expect(f.invoices).toHaveLength(1)
    expect(f.items).toHaveLength(1)
  }
)
it.each(['invoice', 'invoice acknowledgement', 'item', 'item acknowledgement', 'finalize'])(
  'reconciles native %s failure before closing the receipt, even after row reuse',
  async (stage) => {
    f.failure = stage
    await expect(cancel()).rejects.toThrow('failed')
    expect(f.tables.subscription[0]).toMatchObject({ status: 'active', stripeSubscriptionId: null })
    expect(receipt().settled).toBe(false)
    Object.assign(f.tables.subscription[0], {
      stripeSubscriptionId: 'sub_new',
      periodStart: new Date('2026-02-01'),
      periodEnd: new Date('2026-03-01'),
    })
    f.tables.user_stats[0].currentPeriodCost = '4'
    await cancel()
    expect(f.invoices).toHaveLength(1)
    expect(f.items).toHaveLength(1)
    expect(receipt().settled).toBe(true)
    expect(f.tables.user_stats[0]).toMatchObject({
      currentPeriodCost: '4',
      grantedOnboardingAllowanceUsd: '7',
    })
    expect(f.tables.subscription[0].stripeSubscriptionId).toBe('sub_new')
  }
)
function teamContext(usageScope = 'pooled', balance = '1'): any {
  const sub = f.tables.subscription[0]
  Object.assign(sub, {
    referenceType: 'organization',
    referenceId: 'team',
    tier: { ...tier, ownerType: 'organization', usageScope },
  })
  sub.metadata.usageSubscription = { ...sub, metadata: null }
  f.tables.organization_billing_ledger.push({
    organizationId: 'team',
    currentPeriodCost: balance,
    totalCost: balance,
    billedOverageThisPeriod: '0',
  })
  const { scopeId, scopeType } = getSubscriptionBillingScope('actor', sub)
  return {
    subscription: structuredClone(sub),
    tier: sub.tier,
    billingOwner: { type: 'organization', organizationId: 'team' },
    billingUserId: 'actor',
    actorUserId: 'actor',
    scopeId,
    scopeType,
  }
}
it.each([0, 2])(
  'closes team usage despite an unmeasured queue row and bills late cost %s once',
  async (cost) => {
    const context = teamContext()
    f.tables.pending_execution.push({
      id: 'pending',
      status: 'processing',
      billingScopeId: 'team',
      billingScopeType: 'organization',
      payload: { billingContext: context },
    })
    await cancel()
    expect(receipt().settled).toBe(true)
    await accrueUserUsageCost({
      userId: 'actor',
      cost,
      billingContext: context,
      reason: 'completion',
    })
    expect(receipt()).toMatchObject({ settled: true, currentPeriodCost: 1 + cost })
    await completePendingExecution({ pendingExecutionId: 'pending', wake: false })
    expect(f.invoices).toEqual([])
    expect(f.items).toEqual([])
  }
)

it.each([
  ['workload', 'invoice acknowledgement'],
  ['failure', 'payment'],
  ['supervisor', 'payment acknowledgement'],
  ['document', 'payment'],
])(
  'a missed %s lookup preserves pending and reclaimed work and retries %s after retirement',
  async (path, failure) => {
    const billingContext: any = actorContext()
    const id = 'pending'
    const scope = { billingScopeId: 'actor', billingScopeType: 'user', billingContext }
    const job = { ...scope, pendingExecutionId: id, executionType: 'workflow' } as const
    const retry = () => {
      if (path === 'workload') return workers.executePendingExecutionRun(job)
      if (path === 'failure') return workers.finalizePendingExecutionRunFailure(job, Error(), 0)
      if (path === 'document')
        return workers.executePendingExecution({ ...job, documentRecoveryRunId: 'doc' })
      return workers.executePendingExecution(job)
    }
    const row = { id, status: 'pending', payload: { billingContext } }
    f.tables.pending_execution.push(row)
    await retry()
    expect(f.tables.pending_execution).toEqual([row])
    f.pendingRead.mockImplementationOnce(() => {
      row.status = 'processing'
    })
    await retry()
    expect(f.tables.pending_execution).toEqual([{ ...row, status: 'processing' }])
    f.tables.user_stats[0].currentPeriodCost = '3'
    await cancel()
    await accrueUserUsageCost({
      userId: 'actor',
      billingContext,
      cost: 10,
      reason: 'late',
      skipThresholdBilling: true,
    })
    f.failure = failure
    await expect(
      completePendingExecution({ pendingExecutionId: 'pending', wake: false })
    ).rejects.toThrow(`${failure} failed`)
    expect(receipt().settled).toBe(false)
    expect(f.tables.pending_execution).toEqual([])
    expect(f.restore).toHaveBeenCalledOnce()
    f.tables.user_stats[0].currentPeriodCost = '3'
    await retry()
    await retry()
    expect(receipt().settled).toBe(true)
    expect(f.invoices).toHaveLength(1)
    expect(f.items).toHaveLength(1)
    expect(f.calls.filter((call) => call === 'pay')).toHaveLength(1)
    expect(f.tables.user_stats[0]).toMatchObject({
      currentPeriodCost: '3',
      grantedOnboardingAllowanceUsd: '7',
    })
  }
)
it.each(['retrieve', 'sync', 'payment', 'payment acknowledgement'])(
  'keeps a retryable %s failure without leaving personal entitlement canceled',
  async (stage) => {
    f.failure = stage
    await expect(cancel()).rejects.toThrow('failed')
    expect(f.restore).toHaveBeenCalledOnce()
    expect(f.invoices).toHaveLength(stage.startsWith('payment') ? 1 : 0)
    expect(receipt().settled).toBe(false)
    expect(f.tables.subscription[0].status).toBe('active')
  }
)
it.each(['current', 'retained', 'missing'])(
  'finds %s billing periods using the actual json column and bound PostgreSQL jsonb operator',
  async (match) => {
    const row = f.tables.subscription[0]
    const captured = structuredClone(row.metadata.usageSubscription)
    if (match !== 'current') {
      row.stripeSubscriptionId = 'sub_new'
      row.metadata.usageSubscription = { ...captured, stripeSubscriptionId: 'sub_new' }
      if (match === 'retained')
        row.metadata.usageSettlements = {
          [usagePeriodKey(captured)]: { subscription: captured },
        }
    }
    expect(await getSubscriptionUsagePeriods('sub_old')).toEqual(
      match === 'missing' ? [] : [captured]
    )
  }
)

it('settles individual team actors without inventing seats or personal charges', async () => {
  teamContext('individual', '18')
  f.tables.organization_member_billing_ledger.push(
    { organizationId: 'team', userId: 'guest', currentPeriodCost: '13' },
    { organizationId: 'team', userId: 'former', currentPeriodCost: '5' }
  )
  await cancel()
  expect(f.items[0].amount).toBe(800)
  expect(f.restore).not.toHaveBeenCalled()
  expect(f.tables.user_stats[0].currentPeriodCost).toBe('13')
})
it('closes a period with no unbilled overage without a payment lookup', async () => {
  f.tables.user_stats[0].billedOverageThisPeriod = '8'
  await cancel()
  expect(f.retrieve).not.toHaveBeenCalled()
  expect(f.invoices).toEqual([])
  expect(receipt().settled).toBe(true)
})

it('excludes older history and skips acknowledged invoices while recovering a late payment', async () => {
  f.tables.user_stats[0].billedOverageThisPeriod = '1'
  f.failure = 'payment acknowledgement'
  await expect(cancel()).rejects.toThrow('failed')
  const late = f.invoices[0]
  late.created = 1769904001
  f.invoices.push({ ...late, id: 'prior', created: 1767225599 })
  for (let i = 1; i <= 100; i++) {
    const id = `paid_${i}`
    const metadata = {
      ...late.metadata,
      settlementKey: id,
      totalCents: String(i),
      amountCents: '1',
    }
    f.invoices.unshift({ ...late, id, metadata })
    f.items.push({ invoice: id, metadata, amount: 1 })
  }
  f.lines.mockClear()
  await cancel()
  expect(stripe.invoices.list).toHaveBeenLastCalledWith(periodQuery)
  expect(f.lines).toHaveBeenCalledExactlyOnceWith('in_0')
  expect(receipt()).toMatchObject({ settled: true, billedOverage: 8, invoiceId: 'in_0' })
})

const sendInvoice = {
  customer: 'cus',
  collection_method: 'send_invoice',
  days_until_due: 14,
  default_payment_method: null,
}

it.each(
  ['send_invoice', 'charge_automatically'].flatMap((method) =>
    ['threshold', 'final'].map((path) => ({ method, path }))
  )
)(
  'retries an open $method $path invoice on its original terms after a subscription change',
  async ({ method, path }) => {
    const billingContext = teamContext('pooled', '15')
    const threshold = path === 'threshold'
    const settle = threshold
      ? () => checkAndBillOverageThreshold({ userId: 'actor', billingContext, strict: true })
      : cancel
    const manual = method === 'send_invoice'
    if (manual) f.retrieve.mockResolvedValueOnce(sendInvoice)
    f.failure = 'finalize acknowledgement'
    await expect(settle()).rejects.toThrow('finalize acknowledgement')
    const [invoice] = structuredClone(f.invoices)
    const billingPeriod = usagePeriodKey(billingContext.subscription)
    expect(invoice).toMatchObject({
      customer: 'cus',
      collection_method: method,
      status: 'open',
      metadata: { subscriptionId: 'sub_old', billingPeriod },
    })
    if (!manual) {
      f.retrieve.mockResolvedValue(sendInvoice)
      f.failure = 'payment'
      await expect(settle()).rejects.toThrow('payment failed')
      if (threshold)
        expect(f.tables.organization_billing_ledger[0].billedOverageThisPeriod).toBe('0')
      else expect(receipt().settled).toBe(false)
    }
    await settle()
    await settle()
    expect(f.invoices).toEqual([
      manual ? invoice : { ...invoice, status: 'paid', auto_advance: false },
    ])
    expect(f.items).toMatchObject([
      { invoice: invoice.id, customer: 'cus', metadata: invoice.metadata, amount: 1000 },
    ])
    expect(f.calls.filter((call) => call === 'pay')).toHaveLength(manual ? 0 : 1)
    if (threshold) expect(f.tables.organization_billing_ledger[0].billedOverageThisPeriod).toBe(10)
    else expect(receipt()).toMatchObject({ settled: true, invoiceId: 'in_0', billedOverage: 10 })
  }
)

it.each([
  [true, 0],
  [false, 0],
  [true, 2],
  [false, 2],
] as const)(
  'counts a voided manual invoice once (acknowledged=%s, late usage=%s)',
  async (acknowledged, cost) => {
    f.retrieve.mockResolvedValue(sendInvoice)
    if (acknowledged) await cancel()
    else {
      f.failure = 'finalize acknowledgement'
      await expect(cancel()).rejects.toThrow('finalize acknowledgement')
    }
    expect(f.invoices[0].status).toBe('open')
    f.invoices[0].status = 'void'
    const original = structuredClone(f.invoices[0])
    if (cost) {
      await accrueUserUsageCost({
        userId: 'actor',
        billingContext: {
          ...actorContext(),
          subscription: receipt().subscription,
          workspaceId: null,
          rates: { workflowExecutionChargeUsd: 0, functionExecutionChargeUsd: 0 },
        },
        cost,
        reason: 'late',
        skipThresholdBilling: true,
      })
      if (acknowledged) stripe.invoices.list.mockReturnValueOnce([])
    }
    await cancel()
    await cancel()
    if (acknowledged && cost)
      expect(stripe.invoices.retrieve).toHaveBeenCalledExactlyOnceWith('in_0')
    expect(f.invoices[0]).toEqual(original)
    expect(f.invoices).toHaveLength(cost ? 2 : 1)
    expect(f.items.map((i) => i.amount)).toEqual(cost ? [800, 200] : [800])
    expect(receipt()).toMatchObject({ settled: true, billedOverage: 8 + cost })
    expect(f.calls).not.toContain('pay')
  }
)

it.each(['open', 'void', 'paid'].flatMap((status) => [2, 3].map((seats) => ({ status, seats }))))(
  'retains a recovered $status threshold invoice after increasing to $seats pooled seats',
  async ({ status, seats }) => {
    const billingContext = teamContext('pooled', '15')
    const manual = status !== 'paid'
    if (manual) f.retrieve.mockResolvedValue(sendInvoice)
    f.failure = manual ? 'finalize acknowledgement' : 'payment acknowledgement'
    await expect(
      checkAndBillOverageThreshold({ userId: 'actor', billingContext, strict: true })
    ).rejects.toThrow('acknowledgement')
    if (status === 'void') f.invoices[0].status = 'void'
    const original = structuredClone(f.invoices[0])
    f.tables.subscription[0].seats = seats
    await cancel()
    const recovered = { settled: true, invoiceId: 'in_0', billedOverage: 10 }
    expect.soft(receipt()).toMatchObject(recovered)
    const accrue = (cost: number) =>
      accrueUserUsageCost({ userId: 'actor', billingContext, cost, reason: 'late' })
    await accrue(1)
    await cancel()
    expect(receipt()).toMatchObject(recovered)
    expect(f.invoices).toEqual([original])
    await accrue(seats === 2 ? 6.004 : 11.004)
    await cancel()
    expect(receipt()).toMatchObject({ settled: true, invoiceId: 'in_1' })
    expect(receipt().billedOverage).toBeCloseTo(12.004, 5)
    expect(f.invoices[0]).toEqual(original)
    expect(f.items.map((item) => item.amount)).toEqual([1000, 200])
    expect(f.calls.filter((call) => call === 'pay')).toHaveLength(manual ? 0 : 2)
  }
)

it.each(['5', '15'])(
  'closes zero recalculated overage without inventing an invoice at $%s usage',
  async (cost) => {
    teamContext('pooled', cost)
    f.tables.subscription[0].seats = 3
    await cancel()
    expect(stripe.invoices.list).toHaveBeenCalledTimes(cost === '5' ? 0 : 1)
    expect(receipt()).toMatchObject({ settled: true, billedOverage: 0 })
    expect(receipt().invoiceId).toBeUndefined()
    expect(f.invoices).toEqual([])
  }
)

it.each(['open', 'void'])(
  'keeps an unpaid %s automatic invoice unresolved at zero recalculated overage',
  async (status) => {
    const billingContext = teamContext('pooled', '15')
    f.failure = 'payment'
    await expect(
      checkAndBillOverageThreshold({ userId: 'actor', billingContext, strict: true })
    ).rejects.toThrow('payment failed')
    f.tables.subscription[0].seats = 3
    f.invoices[0].status = status
    f.failure = 'payment'
    await expect(cancel()).rejects.toThrow(
      status === 'open' ? 'payment failed' : 'payment is unresolved'
    )
    expect(receipt()).toMatchObject({ settled: false, billedOverage: 0 })
    if (status === 'open') {
      await cancel()
      await cancel()
      expect(receipt()).toMatchObject({ settled: true, invoiceId: 'in_0', billedOverage: 10 })
    }
    expect(f.invoices).toHaveLength(1)
    expect(f.items.map((item) => item.amount)).toEqual([1000])
    expect(f.calls.filter((call) => call === 'pay')).toHaveLength(status === 'open' ? 1 : 0)
  }
)

it('applies the threshold to the remainder after a voided manual invoice', async () => {
  const billingContext = teamContext('pooled', '15')
  const check = () =>
    checkAndBillOverageThreshold({ userId: 'actor', billingContext, strict: true })
  f.retrieve.mockResolvedValueOnce(sendInvoice)
  f.failure = 'finalize acknowledgement'
  await expect(check()).rejects.toThrow('finalize acknowledgement')
  f.invoices[0].status = 'void'
  const charge = (cost: number) =>
    accrueUserUsageCost({ userId: 'actor', billingContext, cost, reason: 'late' })
  await charge(2)
  await check()
  expect(f.tables.organization_billing_ledger[0].billedOverageThisPeriod).toBe(10)
  await charge(8)
  await check()
  expect(f.items.map((i) => i.amount)).toEqual([1000, 1000])
  expect(f.invoices.map((i) => i.status)).toEqual(['void', 'paid'])
  expect(f.tables.organization_billing_ledger[0].billedOverageThisPeriod).toBe(20)
})

it.each([
  'automatic void',
  'customer',
  'subscriptionId',
  'billingPeriod',
  'settlementKey',
  'totalCents',
  'missing line',
  'line key',
  'line amount',
])('rejects unverified settlement for %s', async (defect) => {
  if (defect !== 'automatic void') f.retrieve.mockResolvedValueOnce(sendInvoice)
  f.failure = 'finalize acknowledgement'
  await expect(cancel()).rejects.toThrow('finalize acknowledgement')
  const [invoice] = f.invoices
  const [line] = f.items
  invoice.status = 'void'
  if (defect === 'automatic void') f.retrieve.mockResolvedValue(sendInvoice)
  else if (defect === 'customer') invoice.customer = 'other'
  else if (defect === 'missing line') f.items = []
  else if (defect === 'line key') line.metadata = { ...line.metadata, settlementKey: 'other' }
  else if (defect === 'line amount') line.amount++
  else invoice.metadata[defect] = '801'
  stripe.invoices.list.mockReturnValueOnce([invoice])
  const before = structuredClone([f.invoices, f.items, f.calls])
  await expect(cancel()).rejects.toThrow(
    defect === 'automatic void' ? 'payment is unresolved' : /overage invoice/i
  )
  expect(receipt()).toMatchObject({ settled: false, billedOverage: 0 })
  expect([f.invoices, f.items, f.calls]).toEqual(before)
})

it('reconciles an ambiguous earlier invoice before charging additional late usage', async () => {
  f.failure = 'invoice acknowledgement'
  await expect(cancel()).rejects.toThrow('failed')
  receipt().currentPeriodCost += 2
  f.failure = 'invoice acknowledgement'
  await expect(cancel()).rejects.toThrow('invoice acknowledgement')
  stripe.invoices.list.mockReturnValueOnce([...f.invoices].reverse())
  await cancel()
  expect(f.items.map((item) => item.amount)).toEqual([800, 200])
  expect(receipt()).toMatchObject({ settled: true, billedOverage: 10 })
  await cancel()
  expect(f.items).toHaveLength(2)
})
function workflowLog(context: unknown, baseCharge: number, endedAt: Date | null = null) {
  const quote = { enabled: true, baseCharge, modelMultiplier: 1 }
  const billing = { context, counted: true, quote }
  f.tables.workflow_execution_logs.push({
    id: 'parent',
    executionId: 'parent',
    trigger: 'manual',
    endedAt,
    workflowId: 'wf',
    workspaceId: 'ws',
    executionData: { environment: { userId: 'actor' }, billing },
  })
  f.tables.workflow.push({ id: 'wf', workspaceId: 'ws', workspacePermission: 'admin' })
}

it.each(['pooled', 'individual'])(
  'settles a late %s measurement once after team deletion',
  async (scope) => {
    const context = teamContext(scope, '4')
    if (scope === 'individual')
      f.tables.organization_member_billing_ledger.push({
        organizationId: 'team',
        userId: 'other',
        currentPeriodCost: '4',
      })
    workflowLog(context, 0)
    const request = {
      actorUserId: 'actor',
      workspaceId: 'ws',
      workflowId: 'wf',
      executionId: 'parent',
      runId: 'attempt',
      model: 'model',
      funding: 'account',
      purpose: 'workflow',
    } as const
    await beginWorkflowModelUsage(request, request.runId)
    await cancel()
    f.tables.organization = []
    f.tables.organization_billing_ledger = []
    f.tables.organization_member_billing_ledger = []
    f.tables.workflow_execution_logs[0].endedAt = new Date()
    const complete = () => recordModelUsage(request, { totalTokens: 12 }, { total: 7 })
    f.failure = 'payment acknowledgement'
    await expect(complete()).rejects.toThrow('payment acknowledgement failed')
    expect(receipt()).toMatchObject({ settled: false, currentPeriodCost: 11 })
    await complete()
    await complete()
    const overage = scope === 'pooled' ? 6 : 2
    expect(receipt()).toMatchObject({
      settled: true,
      currentPeriodCost: 11,
      billedOverage: overage,
    })
    if (scope === 'individual') expect(receipt().memberCosts.actor.currentPeriodCost).toBe(7)
    expect(f.tables.workflow_execution_logs[0].executionData.billing).toMatchObject({
      accountedCost: 7,
      accountedTokens: 12,
    })
    expect(f.calls.filter((call) => call === 'pay')).toHaveLength(1)
    expect(f.items.map((item) => item.amount)).toEqual([overage * 100])
    expect(f.invoices).toMatchObject([
      {
        customer: 'cus',
        status: 'paid',
        metadata: {
          subscriptionId: 'sub_old',
          billingPeriod: usagePeriodKey(context.subscription),
        },
      },
    ])
    expect(f.tables.organization_billing_ledger).toEqual([])
    expect(f.tables.organization_member_billing_ledger).toEqual([])
    expect(f.tables.user_stats[0].totalCost).toBe('13')
  }
)

it('rejects a missing live ledger and a mismatched retained Customer', async () => {
  const billingContext = teamContext()
  await cancel()
  f.tables.organization_billing_ledger = []
  const accrue = () =>
    accrueUserUsageCost({ userId: 'actor', cost: 7, billingContext, reason: 'model' })
  expect(await accrue()).toBeNull()
  f.tables.organization = []
  billingContext.subscription.stripeCustomerId = 'other'
  await expect(accrue()).rejects.toThrow('no settlement receipt')
  expect(receipt().currentPeriodCost).toBe(1)
  expect(f.invoices).toEqual([])
})

it.each([null, new Date(0)])(
  'matches measured costs only for the original period %s',
  async (periodStart) => {
    const sub = { ...f.tables.subscription[0], periodStart }
    workflowLog({ subscription: sub }, 0)
    f.tables.workflow_execution_logs[0].executionData.billing.nativeUsage = {
      measured: { model: 'model', tokens: { total: 2 }, cost: { total: 2 } },
    }
    await expect(assertSubscriptionWorkSettled(sub, db)).rejects.toThrow('unaccounted usage')
    await assertSubscriptionWorkSettled(
      { ...sub, periodStart: periodStart ? null : new Date(0) },
      db
    )
    await assertSubscriptionWorkSettled({ ...sub, stripeSubscriptionId: 'sub_other' }, db)
    await assertSubscriptionWorkSettled(
      { ...sub, tier: { ...tier, includedUsageLimitUsd: '99' } },
      db
    )
  }
)

it('does not close a measured workflow receipt whose ledger settlement failed', async () => {
  workflowLog(actorContext(), 1, new Date())
  const check = () => completePendingExecution({ pendingExecutionId: 'parent', wake: false })
  f.tables.workflow_execution_logs[0].executionData.billing.accountedCost = 0
  await expect(cancel()).rejects.toThrow('unaccounted usage')
  await check()
  expect(receipt().settled).toBe(false)
  f.tables.workflow_execution_logs[0].executionData.billing.accountedCost = 1
  await check()
  expect(receipt().settled).toBe(true)
})
it.each(['first delivery', 'finalize acknowledgement', 'advance acknowledgement'])(
  'retains native send-invoice advancement through %s without charging a card',
  async (stage) => {
    f.retrieve.mockResolvedValue(sendInvoice)
    if (stage === 'advance acknowledgement') {
      f.failure = 'finalize'
      await expect(cancel()).rejects.toThrow('finalize failed')
      // A native Dashboard finalization can leave the same invoice open with advancement off.
      await stripe.invoices.finalizeInvoice('in_0', { auto_advance: false })
    }
    if (stage !== 'first delivery') {
      f.failure = stage
      await expect(cancel()).rejects.toThrow(`${stage} failed`)
    }
    await cancel()
    expect(f.invoices[0]).toMatchObject({
      collection_method: 'send_invoice',
      days_until_due: 14,
      auto_advance: true,
    })
    expect(f.invoices).toHaveLength(1)
    expect(f.items).toHaveLength(1)
    expect(f.calls.filter((value) => value === 'native notification')).toHaveLength(1)
    expect(f.calls).not.toContain('pay')
  }
)

const line = (subscription: string, proration = false, start = 1769904000) => ({
  id: `${subscription}:${start}`,
  invoice: 'renewal',
  period: { start },
  parent: {
    type: 'subscription_item_details',
    subscription_item_details: { subscription, proration },
  },
})
const renewal = (
  data = [line('sub_old')],
  billing_reason = 'subscription_cycle',
  has_more = false
) =>
  handleInvoiceFinalized({
    data: {
      object: {
        id: 'renewal',
        parent: { subscription_details: { subscription: 'sub_old' } },
        billing_reason,
        lines: { data, has_more },
      },
    },
  } as any)

async function retainPeriods() {
  const row = f.tables.subscription[0]
  await db.transaction(async (tx) => {
    await snapshotSubscriptionUsage({ ...row, tier: { ...tier, includedUsageLimitUsd: '6' } }, tx)
    await snapshotSubscriptionUsage(row, tx)
  })
  return row
}

it('closes both retired local document periods on ordinary cleanup after failed invoice preparation', async () => {
  await retainPeriods()
  const periods = () => Object.values<any>(f.tables.subscription[0].metadata.usageSettlements)
  const scope = { userId: 'actor', workspaceId: 'ws' }
  f.tables.knowledge_base.push({ id: 'kb', workspaceId: scope.workspaceId })
  for (const { subscription } of periods()) {
    const documentId = usagePeriodKey(subscription)
    f.tables.document.push({
      id: documentId,
      knowledgeBaseId: 'kb',
      processingStatus: 'processing',
    })
    f.tables.pending_execution.push({
      id: `document_processing:${documentId}:req`,
      ...scope,
      status: 'processing',
      source: 'document_processing',
      executionType: 'document',
      billingScopeType: 'local',
      updatedAt: new Date(0),
      payload: {
        documentId,
        ...scope,
        knowledgeBaseId: 'kb',
        requestId: 'req',
        docData: { filename: 'a', fileUrl: 'a', fileSize: 1, mimeType: 'text/plain' },
        processingOptions: { chunkSize: 1, minCharactersPerChunk: 1, chunkOverlap: 0 },
        billingContext: { ...actorContext(), subscription },
      },
    })
  }
  const failure = new Error('lookup failed')
  f.retrieve.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
  await expect(recoverInterruptedDocuments()).rejects.toBe(failure)
  expect(f.tables.document.map((row) => row.processingStatus)).toEqual(['failed', 'failed'])
  expect(f.tables.pending_execution).toEqual([])
  expect(f.retrieve).toHaveBeenCalledTimes(2)
  expect(f.invoices).toHaveLength(0)
  await cleanupExpiredIdempotencyKeys()
  expect(periods().map((period) => period.settled)).toEqual([true, true])
  expect(f.items.map((i) => i.amount)).toEqual([700, 800])
})

it.each(['cancel', 'renew', 'update'])(
  'settles later periods despite one failed payment on %s',
  async (kind) => {
    const row = await retainPeriods()
    if (kind === 'update') row.periodStart = new Date('2026-01-16')
    const deliver = () =>
      kind === 'cancel'
        ? cancel()
        : renewal(undefined, kind === 'update' ? 'subscription_update' : 'subscription_cycle')
    f.failure = 'payment'
    await expect(deliver()).rejects.toThrow('payment failed')
    if (kind === 'cancel') expect(f.restore).toHaveBeenCalledOnce()
    expect(f.invoices.map((i) => i.status)).toEqual(['open', 'paid'])
    await deliver()
    expect(f.invoices.map((i) => i.status)).toEqual(['paid', 'paid'])
    expect(f.items.map((i) => i.amount)).toEqual([700, 800])
  }
)

it.each(['mixed', 'later page', 'initial', 'manual', 'unrelated'])(
  'selects the original recurring invoice period: %s',
  async (kind) => {
    const lines = [line('sub_old', true, 1768000000), line('sub_other')]
    if (kind === 'later page') f.items.push(line('sub_old'))
    else if (kind !== 'unrelated') lines.push(line('sub_old'))
    const reason =
      kind === 'initial'
        ? 'subscription_create'
        : kind === 'manual'
          ? 'manual'
          : 'subscription_cycle'
    await renewal(lines, reason, kind === 'later page')
    if (['initial', 'manual', 'unrelated'].includes(kind)) {
      expect(f.invoices).toEqual([])
      return
    }
    expect(f.invoices).toHaveLength(1)
    expect(f.invoices[0]).toMatchObject({
      status: 'paid',
      metadata: {
        subscriptionId: 'sub_old',
        billingPeriod: usagePeriodKey(original()),
        amountCents: '800',
      },
    })
    expect(receipt().settled).toBe(true)
  }
)

const copilotScope = { actorUserId: 'actor', workspaceId: null }
const copilot = {
  ...copilotScope,
  runId: nativeAdmissionId(copilotScope, 'request'),
  jobId: nativeAdmissionId(copilotScope, 'request'),
  threadId: 'thread',
  model: 'configured/model',
}
const copilotRecord = (attempt = '1') =>
  handleCopilotWorkerOperation(copilot, 'usage.record', {
    attemptId: `${copilot.runId}:${attempt}`,
    usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
  })

const recover = () => cleanup(new NextRequest('http://localhost/api/webhooks/cleanup/idempotency'))
const fence = {
  runId: copilotThreadOwnerId(copilotScope, copilot.threadId),
  ownerId: copilot.runId,
  generation: 1,
}
const allowCopilot = () => handleCopilotWorkerOperation(copilot, 'usage.allow', { fence })
async function admitCopilot() {
  await claimCopilotAdmission(
    { ...copilot, scope: copilotScope },
    {
      command: 'message',
      requestId: 'request',
      workspaceId: null,
      model: copilot.model,
      input: { content: 'hello' },
    },
    f.context
  )
  await allowCopilot()
}

it('settles measured usage with a live Copilot turn and an unpriced workflow attempt', async () => {
  f.context = teamContext()
  await admitCopilot()
  workflowLog(f.context, 1)
  const { billing } = f.tables.workflow_execution_logs[0].executionData
  billing.accountedCost = 1
  billing.nativeUsage = { attempt: { model: 'model', cost: { status: 'unavailable' } } }
  await cancel()
  expect(receipt()).toMatchObject({ settled: true, currentPeriodCost: 1 })
})

it.each([
  [{ total: 2, currency: 'USD' }, 3],
  [{ status: 'partial', availableTotal: 2 }, 1],
  [{ status: 'unavailable' }, 1],
  [{ total: 0 }, 1],
] as const)('settles recovered late Copilot usage %j', async (cost, balance) => {
  f.context = teamContext()
  f.modelCost = cost
  Object.assign(f.tables.organization_billing_ledger[0], {
    totalCopilotCalls: 0,
    totalCopilotTokens: 0,
  })
  await admitCopilot()
  await cancel()
  f.failure = 'commit'
  await expect(copilotRecord()).rejects.toThrow('commit failed')
  f.failure = ''
  expect((await recover()).status).toBe(200)
  await copilotRecord()
  expect(receipt()).toMatchObject({ currentPeriodCost: balance, settled: true })
  expect(receipt().currentPeriodCopilotCost).toBe(balance - 1)
  expect(f.tables.organization_billing_ledger[0]).toMatchObject({
    totalCopilotCalls: 1,
    totalCopilotTokens: 15,
  })
})

it.each(['payment', 'commit', 'duplicate', 'partial', 'unavailable', 'disabled'])(
  'records Copilot attempts once and retries original-period settlement after %s',
  async (mode) => {
    f.context = mode === 'disabled' ? null : actorContext()
    await admitCopilot()
    await cancel()
    await cleanupExpiredIdempotencyKeys()
    // The original period is retained on a row now serving a different live contract.
    Object.assign(f.tables.subscription[0], {
      stripeSubscriptionId: 'sub_new',
      periodStart: new Date('2026-02-01'),
      tier,
    })
    f.tables.user_stats[0].currentPeriodCost = '4'
    f.context = null
    if (mode === 'partial') f.modelCost = { status: 'partial', availableTotal: 2 }
    if (mode === 'unavailable') f.modelCost = { status: 'unavailable' }
    if (mode === 'payment' || mode === 'commit') {
      f.failure = mode
      await expect(copilotRecord()).rejects.toThrow(`${mode} failed`)
      expect(receipt().currentPeriodCost).toBe(mode === 'payment' ? 15 : 13)
      expect(f.tables.idempotency_key).toMatchObject([
        {
          key: `${copilot.runId}:1`,
          result: {
            accounted: mode === 'payment',
            settled: false,
            cost: { total: 2 },
            usage: { totalTokens: 15 },
            billingContext: { subscription: { stripeSubscriptionId: 'sub_old' } },
          },
        },
      ])
      if (mode === 'commit')
        await expect(assertSubscriptionWorkSettled(original() as any, db)).rejects.toThrow(
          'unaccounted usage'
        )
      f.failure = ''
      f.modelCost = { total: 77 }
      const responses = await Promise.all([recover(), recover()])
      expect(responses.map((r) => r.status)).toEqual([200, 200])
      expect(receipt()).toMatchObject({ currentPeriodCost: 15, settled: true })
      expect(f.tables.user_stats[0].totalCopilotCalls).toBe(1)
      expect(f.tables.idempotency_key[0].result.settled).toBe(true)
      await expect(copilotRecord()).resolves.toMatchObject({ total: 2 })
      f.modelCost = { total: 2, currency: 'USD' }
    }
    await Promise.all([copilotRecord(), copilotRecord()])
    await copilotRecord()
    const billed = !['partial', 'unavailable', 'disabled'].includes(mode)
    expect(receipt()).toMatchObject({
      currentPeriodCost: billed ? 15 : 13,
      settled: true,
    })
    expect(f.tables.user_stats[0]).toMatchObject({
      currentPeriodCost: '4',
      totalCost: billed ? 15 : mode === 'disabled' ? '13' : 13,
      currentPeriodCopilotCost: '0',
      totalCopilotCost: billed ? 2 : '0',
      totalCopilotCalls: mode === 'disabled' ? 0 : 1,
      totalCopilotTokens: mode === 'disabled' ? 0 : 15,
      totalTokensUsed: mode === 'disabled' ? 0 : 15,
    })
    expect(f.invoices.map((invoice) => [invoice.status, invoice.metadata.amountCents])).toEqual(
      billed
        ? [
            ['paid', '800'],
            ['paid', '200'],
          ]
        : [['paid', '800']]
    )
    expect(f.items).toHaveLength(billed ? 2 : 1)
    expect(f.tables.subscription[0].stripeSubscriptionId).toBe('sub_new')
    await copilotRecord('2')
    expect(receipt().currentPeriodCost).toBe(billed ? 17 : 13)
    expect(f.tables.user_stats[0].totalCopilotCalls).toBe(mode === 'disabled' ? 0 : 2)
  }
)

it('propagates failed final payment for a late charge after successful cancellation, then reuses its invoice on completion retry', async () => {
  const context: any = actorContext()
  await cancel()
  expect(receipt().settled).toBe(true)
  f.failure = 'payment'
  await expect(
    accrueUserUsageCost({
      userId: 'actor',
      cost: 2,
      billingContext: context,
      reason: 'late-admitted-usage',
    })
  ).rejects.toThrow('payment failed')
  expect(receipt()).toMatchObject({ currentPeriodCost: 15, settled: false })
  expect(f.tables.user_stats[0]).toMatchObject({ currentPeriodCost: '0', totalCost: 15 })
  const retry = () =>
    completePendingExecution({
      pendingExecutionId: 'retired',
      billingContext: context,
      wake: false,
    })
  await retry()
  await retry()
  expect(receipt()).toMatchObject({ currentPeriodCost: 15, billedOverage: 10, settled: true })
  expect(f.invoices.map((invoice) => [invoice.status, invoice.metadata.amountCents])).toEqual([
    ['paid', '800'],
    ['paid', '200'],
  ])
  expect(f.items).toHaveLength(2)
  expect(f.calls.filter((call) => call === 'pay')).toHaveLength(2)
})

it('rejects another actor before a Function can use the captured parent quote', async () => {
  workflowLog(actorContext(), 0.25)
  await expect(
    resolveExecutionBillingContext({
      workspaceId: 'ws',
      executionId: 'parent',
      actorUserId: 'other',
    })
  ).rejects.toThrow('Workflow billing receipt not found')
})

it.each([undefined, 'approval-2'])(
  'bills a signed Function block or approval tool separately from its parent and model (%s)',
  async (currentVirtualBlockId) => {
    const ctx = {
      ...createMockContext({ workflowId: 'wf', workspaceId: 'ws', currentVirtualBlockId }),
      userId: 'actor',
      executionId: 'parent',
    }
    const block = ctx.workflow.blocks[1]
    ctx.workflow.loops.loop = { id: 'loop', nodes: [block.id], iterations: 3 }
    ctx.loopIterations.set('loop', 2)
    const context = {
      ...actorContext(),
      workspaceId: 'ws',
      rates: { functionExecutionChargeUsd: 0.1 },
    }
    workflowLog(context, 0.25)
    const billing = f.tables.workflow_execution_logs[0].executionData.billing
    billing.nativeUsage = {
      measured: { tokens: { total: 2 }, cost: { total: 2, status: 'reported' } },
    }
    f.tables.member = [{ organizationId: 'team', userId: 'actor', role: 'admin' }]
    f.tables.workspace.push({
      id: 'ws',
      billingOwnerType: 'organization',
      billingOwnerOrganizationId: 'team',
    })
    const auth = await vi.importActual<typeof import('@/lib/auth/hybrid')>('@/lib/auth/hybrid')
    vi.mocked(checkInternalAuth).mockImplementationOnce(auth.checkInternalAuth)
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost')
    vi.stubEnv('INTERNAL_API_SECRET', 'test-function-block-signature-secret')
    let request!: NextRequest
    let response!: Response
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      request = new NextRequest(new Request(input, init))
      response = await functionPost(new NextRequest(request.clone()))
      return response.clone()
    })
    try {
      if (currentVirtualBlockId?.includes('approval')) {
        await dispatchWorkflowPauseNotifications(
          {
            workflow: ctx.workflow,
            context: saveExecutionContext(ctx),
            currentBlockStates: {},
            iteration: 2,
            finalOutput: {},
          },
          [
            {
              id: currentVirtualBlockId,
              blockId: block.id,
              blockName: 'Approval',
              kind: 'human',
              displayData: {},
              inputFormat: [],
              notification: [{ toolId: 'custom_notify' }],
            },
          ]
        )
      } else await new FunctionBlockHandler().execute(block, { code: 'return 1' }, ctx)
      expect(request.nextUrl.pathname).toBe('/api/function/execute')
      const token = await verifyInternalTokenDetailed(
        request.headers.get('authorization')!.slice(7)
      )
      expect(token.workflowExecution).toMatchObject({
        parentWorkflowId: 'wf',
        parentExecutionId: 'parent',
        parentBlockId: currentVirtualBlockId ?? 'block1:loop:2',
      })
      const result = await response.json()
      expect(result).toMatchObject({
        success: true,
        output: { result: { completed: 1 }, stdout: 'saved output' },
      })
      expect(f.runtime).toHaveBeenCalledOnce()
      expect(f.tables.user_stats[0].totalCost).toBeCloseTo(13.2)
      await executionLogger.settleWorkflowExecutionUsage(ctx.executionId)
      await executionLogger.settleWorkflowExecutionUsage(ctx.executionId)
      expect(f.tables.user_stats[0].totalCost).toBeCloseTo(15.45)
      expect(f.tables.user_stats[0].totalTokensUsed).toBe(2)
      expect(f.tables.organization_billing_ledger).toEqual([])
    } finally {
      transport.mockRestore()
      vi.unstubAllEnvs()
    }
  }
)
