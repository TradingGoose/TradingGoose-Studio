/** @vitest-environment node */

import { db } from '@tradinggoose/db'
import { subscription } from '@tradinggoose/db/schema'
import { getTableName, SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { checkInternalAuth } from '@/lib/auth/hybrid'
import { verifyInternalTokenDetailed } from '@/lib/auth/internal-token'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import type { BillingTierRecord } from '@/lib/billing/tiers'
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
import { executeFunctionRequest, recoverFunctionRequest } from '@/lib/function/execution'
import { executionLogger } from '@/lib/logs/execution/logger'
import type { NativeCost } from '@/lib/mastra/usage'
import { dispatchWorkflowPauseNotifications } from '@/lib/workflows/human-in-the-loop/notifications'
import { assertOrganizationCanBeDeleted } from '@/lib/workspaces/billing-owner'
import { POST as functionPost } from '@/app/api/function/execute/route'
import { GET as cleanup } from '@/app/api/webhooks/cleanup/idempotency/route'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { saveExecutionContext } from '@/executor/checkpoint'
import { FunctionBlockHandler } from '@/executor/handlers/function/function-handler'
import { functionExecuteTool } from '@/tools/function/execute'
import { createToolConfig } from '@/tools/utils'
import { handleInvoiceFinalized } from './invoices'
import { handleStripeSubscriptionDeleted } from './subscription'

const f = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  invoices: [] as any[],
  lines: vi.fn(),
  payerLock: vi.fn(),
  owners: new Map<string, () => void>(),
  live: true,
  items: [] as any[],
  failure: '',
  method: null as any,
  customerMethod: 'pm_customer',
  calls: [] as string[],
  retrieve: vi.fn(),
  restore: vi.fn(),
  sync: vi.fn(),
  context: null as any,
  canWrite: false,
  actor: 'actor',
  runtime: vi.fn(),
  modelCost: { total: 2, currency: 'USD' } as NativeCost,
  transactions: Promise.resolve() as Promise<unknown>,
}))
const dialect = new PgDialect()
const utcNow = "(clock_timestamp() at time zone 'UTC')"
function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
const matches = (row: any, condition?: SQL) => {
  if (!condition) return true
  const query = dialect.sqlToQuery(condition)
  if (query.sql.includes('copilot:admission:%'))
    return (
      row.id.startsWith('copilot:admission:') &&
      JSON.parse(row.value).billingContext?.billingOwner.organizationId === query.params[0]
    )
  if (query.sql.includes("->'billing'->>'pendingExecutionId'"))
    return (
      Boolean(row.endedAt) &&
      (row.executionId === query.params[0] ||
        row.executionData?.billing?.pendingExecutionId === query.params[1])
    )
  if (query.sql.includes('"ended_at" is not null') && !row.endedAt) return false
  if (query.sql.includes("->'metadata'->>"))
    return (
      row.executionType === 'workflow' &&
      row.payload.metadata?.[String(query.params[1])] === query.params[2]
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
  if (query.sql.includes('"created_at" <')) return false
  if (query.sql.includes('not pg_try_advisory_xact_lock')) {
    const [namespace, team, lock, ttl] = query.params
    return (
      row.namespace === namespace &&
      row.result.billingContext.billingOwner.organizationId === team &&
      (f.owners.has(`${lock}:${row.result.ownerId}`) || row.createdAt > Date.now() - Number(ttl))
    )
  }
  if (query.sql.includes("->>'ownerId'"))
    return row.namespace === query.params[0] && row.result.ownerId === query.params[1]
  if (query.sql.includes("->>'settled' = 'false'"))
    return row.namespace === query.params[0] && row.result.settled === false
  if (query.sql.includes("->>'accounted'")) {
    if (!query.params.slice(0, 2).includes(row.namespace) || row.result.accounted) return false
    const context = row.result.billingContext
    return query.sql.includes("->>'organizationId'")
      ? context.billingOwner.organizationId === query.params[2]
      : context.subscription?.stripeSubscriptionId === query.params[2] &&
          (context.subscription.periodStart
            ? new Date(context.subscription.periodStart).toISOString()
            : null) === query.params[3]
  }
  if (query.sql.includes("->>'stripeSubscriptionId'")) {
    const sub = (row.payload?.billingContext ?? row.executionData?.billing?.context)?.subscription
    return (
      sub?.stripeSubscriptionId === query.params[0] &&
      (sub.periodStart ? new Date(sub.periodStart).toISOString() : null) === query.params[1]
    )
  }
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
function project(row: any, fields?: Record<string, any>) {
  if (!fields) return structuredClone(row)
  const billingContext =
    row.payload?.billingContext ?? row.executionData?.billing?.context ?? row.result?.billingContext
  const expressions: Record<string, unknown> = {
    billingContext,
    captured: billingContext?.subscription,
    parent: row.executionData?.trigger?.data?.queuedExecution,
    parentPendingExecutionId:
      row.source === 'workflow_block' ? row.payload.metadata?.parentPendingExecutionId : null,
  }
  return Object.fromEntries(
    Object.entries(fields).map(([key, col]) => [
      key,
      col instanceof SQL ? expressions[key] : row[camel(col.name)],
    ])
  )
}
function connection(acquire?: (key: string) => void) {
  return {
    execute: async (statement: SQL) => {
      const { sql, params } = dialect.sqlToQuery(statement)
      if (sql.includes('pg_advisory_xact_lock_shared')) acquire!(params.join(':'))
      return []
    },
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
        for: (mode: string) => {
          if (table === 'organization') f.payerLock(mode)
          return q
        },
        orderBy: () => q,
        then: (resolve: any, reject: any) =>
          Promise.resolve()
            .then(() =>
              (f.tables[table] ?? [])
                .filter((row) => matches(row, where))
                .map((row) => project(row, fields))
            )
            .then(resolve, reject),
      }
      return q
    },
    update: (value: any) => ({
      set: (updates: any) => ({
        where: (condition: SQL) => {
          const write = () => {
            const rows = f.tables[getTableName(value)].filter((row) => matches(row, condition))
            for (const row of rows)
              for (const [key, entry] of Object.entries(updates)) {
                if (entry instanceof SQL) {
                  const query = dialect.sqlToQuery(entry)
                  row[key] =
                    query.sql === utcNow
                      ? new Date()
                      : query.sql.includes(' + ')
                        ? Number(row[key]) + Number(query.params[0] ?? 1)
                        : row[camel([...query.sql.matchAll(/"(\w+)"/g)].at(-1)![1])]
                } else row[key] = structuredClone(entry)
              }
            return rows
          }
          return {
            then: (resolve: any) => Promise.resolve().then(write).then(resolve),
            returning: async () => write(),
          }
        },
      }),
    }),
    insert: (value: any) => ({
      values: (row: any) => {
        const insert = () => {
          const table = getTableName(value)
          const rows = f.tables[table]
          const key =
            table === 'verification' ? 'id' : table === 'idempotency_key' ? 'key' : 'userId'
          if (rows.some((existing) => existing[key] === row[key])) return []
          if (row.namespace === 'function-admission') {
            expect(dialect.sqlToQuery(row.createdAt).sql).toBe(utcNow)
            rows.push(structuredClone({ ...row, createdAt: new Date() }))
          } else {
            const stored = JSON.parse(JSON.stringify(row))
            rows.push({ currentPeriodCost: '0', totalCost: '0', ...stored })
          }
          return [row]
        }
        const q = {
          returning: async () => insert(),
          then: (resolve: any, reject: any) => Promise.resolve().then(insert).then(resolve, reject),
          onConflictDoNothing: () => q,
        }
        return q
      },
    }),
    delete: (value: any) => ({
      where: (condition: SQL) => {
        const remove = (fields?: Record<string, any>) => {
          const table = getTableName(value)
          const removed = f.tables[table].filter((row) => matches(row, condition))
          f.tables[table] = f.tables[table].filter((row) => !removed.includes(row))
          return removed.map((row) => project(row, fields))
        }
        return {
          returning: async (fields: Record<string, any>) => remove(fields),
          then: (resolve: any, reject: any) =>
            Promise.resolve()
              .then(() => remove())
              .then(resolve, reject),
        }
      },
    }),
  }
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await vi.importActual('@tradinggoose/db/schema')),
  db: {
    ...connection(),
    transaction: (write: any) => {
      const reading = deferred()
      const closed = deferred<never>()
      const callback = f.transactions.then(async () => {
        const before = structuredClone(f.tables)
        let owner: string | undefined
        try {
          const value = await write(
            connection((id) => {
              owner = id
              f.owners.set(id, () => {
                f.owners.delete(id)
                closed.reject(new Error('Lock connection closed'))
              })
              reading.resolve()
            })
          )
          if (!owner && f.failure === 'commit') throw new Error('commit failed')
          return value
        } catch (error) {
          if (!owner) f.tables = before
          throw error
        } finally {
          if (owner) f.owners.delete(owner)
        }
      })
      const result = Promise.race([callback, closed.promise])
      f.transactions = Promise.race([reading.promise, result.catch(() => {})])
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
vi.mock('@/lib/yjs/server/entity-loaders', () => ({
  readEntityListMembersFromDb: async () => [{ id: 'notify', name: 'Notify' }],
}))
vi.mock('@/lib/permissions/utils', () => ({
  checkWorkspaceAccess: async () => ({ hasAccess: f.canWrite, canWrite: f.canWrite }),
}))
vi.mock('@/lib/auth/internal', () => ({ verifyCronAuth: () => null }))
vi.mock('@/lib/auth/hybrid', () => ({
  checkInternalAuth: vi.fn(async () => ({ success: true, userId: f.actor })),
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
}))
vi.mock('@/app/api/function/e2b-execution', () => ({ executeFunctionWithRuntimeGate: f.runtime }))
vi.mock('@/lib/copilot/agent/ownership', async (original) => ({
  ...(await original<object>()),
  readCopilotJob: async () => ({ id: copilot.runId, runId: copilot.runId }),
}))
vi.mock('@/lib/mastra/runtime', () => ({
  getNativeWorkflowsStore: async () => ({
    getRunOwnership: async ({ runId }: { runId: string }) =>
      runId === fence.runId ? { ...fence, live: f.live } : null,
  }),
}))
vi.mock('@/lib/billing/workspace-billing', async (original) => ({
  ...(await original<object>()),
  resolveExecutionBillingContext: vi.fn(async () => f.context),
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
function updateInvoice(id: string, values: Record<string, unknown>) {
  const row = Object.assign(
    f.invoices.find((invoice) => invoice.id === id),
    values
  )
  if (row.auto_advance)
    f.calls.push(
      row.collection_method === 'send_invoice' ? 'native notification' : 'automatic collection'
    )
  return row
}
const stripe = {
  subscriptions: { retrieve: f.retrieve, list: async function* () {} },
  checkout: { sessions: { list: async function* () {} } },
  customers: {
    retrieve: async () => ({ invoice_settings: { default_payment_method: f.customerMethod } }),
  },
  invoices: {
    list: async function* () {
      yield* f.invoices
    },
    retrieve: async (id: string) => f.invoices.find((row) => row.id === id),
    create: async (values: any) => {
      fail('invoice')
      const row = { id: `in_${f.invoices.length}`, status: 'draft', ...values }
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
const event: any = {
  id: 'event',
  type: 'customer.subscription.deleted',
  data: {
    object: {
      id: 'sub_old',
      customer: 'cus',
      status: 'canceled',
      cancel_at_period_end: false,
      items: { data: [{ current_period_start: 1767225600, current_period_end: 1769904000 }] },
    },
  },
}
const receipt = () => Object.values(f.tables.subscription[0].metadata.usageSettlements)[0] as any
function actorContext() {
  return {
    subscription: original(),
    tier,
    billingOwner: { type: 'user', userId: 'actor' },
    billingUserId: 'actor',
    actorUserId: 'actor',
    scopeType: 'user',
    scopeId: 'actor',
  } as const
}

const savedOutput = {
  success: true,
  result: { completed: 1 },
  stdout: 'saved output',
  executionTime: 2000,
  userCodeStartLine: 3,
}
beforeEach(() => {
  vi.clearAllMocks()
  f.live = true
  f.failure = ''
  f.context = null
  f.canWrite = false
  f.actor = 'actor'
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
    workspace: [],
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
    await handleStripeSubscriptionDeleted(event)
    expect(f.invoices[0].default_payment_method).toBe(method ? 'pm_subscription' : 'pm_customer')
    expect(f.items).toHaveLength(1)
    expect(f.items[0].amount).toBe(800)
    expect(f.calls).toEqual(['invoice', 'item', 'finalize', 'automatic collection', 'pay'])
    expect(receipt()).toMatchObject({ settled: true, invoiceId: 'in_0', billedOverage: 8 })
    await handleStripeSubscriptionDeleted(event)
    expect(f.invoices).toHaveLength(1)
    expect(f.items).toHaveLength(1)
  }
)
it.each(['invoice', 'invoice acknowledgement', 'item', 'item acknowledgement', 'finalize'])(
  'reconciles native %s failure before closing the receipt, even after row reuse',
  async (stage) => {
    f.failure = stage
    await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('failed')
    expect(f.tables.subscription[0]).toMatchObject({ status: 'active', stripeSubscriptionId: null })
    expect(receipt().settled).toBe(false)
    Object.assign(f.tables.subscription[0], {
      stripeSubscriptionId: 'sub_new',
      periodStart: new Date('2026-02-01'),
      periodEnd: new Date('2026-03-01'),
    })
    f.tables.user_stats[0].currentPeriodCost = '4'
    await handleStripeSubscriptionDeleted(event)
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
const canDelete = () => assertOrganizationCanBeDeleted('team', connection() as any)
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
  return {
    subscription: structuredClone(sub),
    tier: sub.tier,
    billingOwner: { type: 'organization', organizationId: 'team' },
    billingUserId: 'actor',
    actorUserId: 'actor',
    scopeId: 'team',
    scopeType: 'organization',
  }
}
it.each([0, 2])(
  'automatically closes under-allowance team usage after the final marker retires (late cost=%s)',
  async (cost) => {
    const context = teamContext()
    f.tables.pending_execution.push({
      id: 'pending',
      billingScopeId: 'team',
      billingScopeType: 'organization',
      payload: { billingContext: context },
    })
    await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('unfinished work')
    await accrueUserUsageCost({
      userId: 'actor',
      cost,
      billingContext: context,
      reason: 'completion',
    })
    expect(receipt().settled).toBe(false)
    await expect(canDelete()).rejects.toThrow('unfinished work')
    await completePendingExecution({ pendingExecutionId: 'pending', wake: false })
    expect(receipt()).toMatchObject({ settled: true, currentPeriodCost: 1 + cost })
    await expect(canDelete()).resolves.toBeUndefined()
    await completePendingExecution({ pendingExecutionId: 'pending', wake: false })
    expect(f.invoices).toEqual([])
    expect(f.items).toEqual([])
  }
)

it.each([false, true])(
  'child retry retains its different parent payer after retirement (nested/resumed=%s)',
  async (resumed) => {
    const parentId = resumed ? 'parent:resume:2' : 'parent'
    const childId = resumed ? 'child:resume:3' : 'child'
    const parentContext: any = actorContext()
    const childContext: any = {
      ...parentContext,
      subscription: null,
      billingOwner: { type: 'user', userId: 'other' },
      billingUserId: 'other',
      actorUserId: 'other',
      scopeId: 'other',
    }
    const parent = {
      source: 'workflow_block',
      parentPendingExecutionId: parentId,
      parentExecutionId: 'parent',
    }
    const ancestor = resumed
      ? {
          source: 'workflow_block',
          parentPendingExecutionId: 'ancestor:resume:1',
          parentExecutionId: 'ancestor',
        }
      : null
    const parentBilling = resumed ? childContext : parentContext
    if (ancestor)
      f.tables.pending_execution.push({
        id: ancestor.parentPendingExecutionId,
        executionType: 'workflow',
        status: 'processing',
        payload: { billingContext: parentContext, ownerCompletedAt: 'done' },
      })
    f.tables.pending_execution.push(
      {
        id: parentId,
        executionType: 'workflow',
        status: 'processing',
        source: 'workflow_block',
        payload: { billingContext: parentBilling, ownerCompletedAt: 'done', metadata: ancestor },
      },
      {
        id: childId,
        executionType: 'workflow',
        source: 'workflow_block',
        payload: { billingContext: childContext, metadata: parent },
      }
    )
    for (const [executionId, pendingExecutionId, context, metadata] of [
      ...(ancestor
        ? ([['ancestor', ancestor.parentPendingExecutionId, parentContext, null]] as const)
        : []),
      ['parent', parentId, parentBilling, ancestor],
      ['child', childId, childContext, parent],
    ] as const)
      f.tables.workflow_execution_logs.push({
        executionId,
        endedAt: new Date(),
        executionData: {
          billing: { context, pendingExecutionId, quote: { baseCharge: 0 }, accountedCost: 0 },
          trigger: { data: { queuedExecution: metadata } },
        },
      })
    await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('unfinished work')
    f.tables.pending_execution.push({
      id: 'sibling',
      executionType: 'workflow',
      source: 'workflow_block',
      payload: { billingContext: childContext, metadata: parent },
    })
    await completePendingExecution({ pendingExecutionId: 'sibling', wake: false })
    expect(f.tables.pending_execution.some((row) => row.id === parentId)).toBe(true)
    expect(f.invoices).toEqual([])
    f.failure = 'payment'
    const complete = () =>
      completePendingExecution({
        pendingExecutionId: childId,
        billingContext: childContext,
        wake: false,
      })
    await expect(complete()).rejects.toThrow('payment failed')
    expect(f.tables.pending_execution).toEqual([])
    expect(receipt().settled).toBe(false)
    f.tables.user_stats[0].currentPeriodCost = '3'
    await complete()
    await complete()
    expect(receipt().settled).toBe(true)
    expect(f.invoices).toHaveLength(1)
    expect(f.invoices[0]).toMatchObject({
      status: 'paid',
      customer: 'cus',
      metadata: { subscriptionId: 'sub_old' },
    })
    expect(f.items.map((item) => item.amount)).toEqual([800])
    expect(f.calls.filter((call) => call === 'pay')).toHaveLength(1)
    expect(f.tables.user_stats[0].currentPeriodCost).toBe('3')
  }
)

it.each(['invoice acknowledgement', 'payment', 'payment acknowledgement'])(
  'retries %s through completion after capacity release without charging the replacement period',
  async (failure) => {
    const context: any = actorContext()
    f.tables.pending_execution.push({ id: 'pending', payload: { billingContext: context } })
    await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('unfinished work')
    f.failure = failure
    await expect(
      completePendingExecution({ pendingExecutionId: 'pending', wake: false })
    ).rejects.toThrow(`${failure} failed`)
    expect(receipt().settled).toBe(false)
    expect(f.tables.pending_execution).toEqual([])
    expect(f.restore).toHaveBeenCalledOnce()
    f.tables.user_stats[0].currentPeriodCost = '3'
    const retry = { pendingExecutionId: 'pending', billingContext: context, wake: false }
    await completePendingExecution(retry)
    await completePendingExecution(retry)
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
    await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('failed')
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
  await handleStripeSubscriptionDeleted(event)
  expect(f.items[0].amount).toBe(800)
  expect(f.restore).not.toHaveBeenCalled()
  expect(f.tables.user_stats[0].currentPeriodCost).toBe('13')
})
it('closes a period with no unbilled overage without a payment lookup', async () => {
  f.tables.user_stats[0].billedOverageThisPeriod = '8'
  await handleStripeSubscriptionDeleted(event)
  expect(f.retrieve).not.toHaveBeenCalled()
  expect(f.invoices).toEqual([])
  expect(receipt().settled).toBe(true)
})

it('skips acknowledged paid invoices while reconciling an unacknowledged payment', async () => {
  f.tables.user_stats[0].billedOverageThisPeriod = '1'
  f.failure = 'payment acknowledgement'
  await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('failed')
  for (let i = 1; i <= 100; i++) {
    const id = `paid_${i}`
    const metadata = {
      ...f.invoices[0].metadata,
      settlementKey: id,
      totalCents: String(i),
      amountCents: '1',
    }
    f.invoices.push({ id, customer: 'cus', status: 'paid', metadata })
    f.items.push({ invoice: id, metadata, amount: 1 })
  }
  f.lines.mockClear()
  await handleStripeSubscriptionDeleted(event)
  expect(f.lines).toHaveBeenCalledExactlyOnceWith('in_0')
  expect(receipt()).toMatchObject({ settled: true, billedOverage: 8, invoiceId: 'in_0' })
})

it('reconciles an ambiguous earlier invoice before charging additional late usage', async () => {
  f.failure = 'invoice acknowledgement'
  await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('failed')
  receipt().currentPeriodCost += 2
  await handleStripeSubscriptionDeleted(event)
  expect(f.items.map((item) => item.amount)).toEqual([800, 200])
  expect(receipt()).toMatchObject({ settled: true, billedOverage: 10 })
  await handleStripeSubscriptionDeleted(event)
  expect(f.items).toHaveLength(2)
})
it('does not close a measured workflow receipt whose ledger settlement failed', async () => {
  const billing = {
    context: { subscription: original() },
    quote: { enabled: true, baseCharge: 1, modelMultiplier: 1 },
    accountedCost: 0,
  }
  f.tables.workflow_execution_logs.push({
    id: 'known',
    endedAt: new Date(),
    executionData: { billing },
  })
  await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('unfinished work')
  expect(f.invoices).toEqual([])
  await checkAndBillOverageThreshold({ userId: 'actor', billingContext: billing.context as any })
  expect(receipt().settled).toBe(false)
  f.tables.workflow_execution_logs[0].executionData.billing.accountedCost = 1
  await checkAndBillOverageThreshold({ userId: 'actor', billingContext: billing.context as any })
  expect(receipt().settled).toBe(true)
})
it('does not let unrelated-contract work hold the original final invoice', async () => {
  f.tables.pending_execution.push({
    id: 'other',
    payload: {
      billingContext: { subscription: { ...original(), stripeSubscriptionId: 'sub_new' } },
    },
  })
  await handleStripeSubscriptionDeleted(event)
  expect(receipt().settled).toBe(true)
})
it.each(['first delivery', 'finalize acknowledgement', 'advance acknowledgement'])(
  'retains native send-invoice advancement through %s without charging a card',
  async (stage) => {
    f.retrieve.mockResolvedValue({
      customer: 'cus',
      collection_method: 'send_invoice',
      days_until_due: 14,
      default_payment_method: null,
    })
    if (stage === 'advance acknowledgement') {
      f.failure = 'finalize'
      await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('finalize failed')
      // A native Dashboard finalization can leave the same invoice open with advancement off.
      await stripe.invoices.finalizeInvoice('in_0', { auto_advance: false })
    }
    if (stage !== 'first delivery') {
      f.failure = stage
      await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow(`${stage} failed`)
    }
    await handleStripeSubscriptionDeleted(event)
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

it.each(['mixed', 'later page', 'initial', 'manual', 'unrelated'])(
  'selects the original recurring invoice period: %s',
  async (kind) => {
    const line = (id: string, subscription: string, proration: boolean, start: number) => ({
      id,
      invoice: 'renewal',
      period: { start },
      parent: {
        type: 'subscription_item_details',
        subscription_item_details: { subscription, proration },
      },
    })
    const recurring = line('recurring', 'sub_old', false, 1769904000)
    const others = [
      line('proration', 'sub_old', true, 1768000000),
      line('unrelated', 'sub_other', false, 1769904000),
    ]
    f.tables.subscription[0].metadata.usageSubscription = original()
    if (kind === 'later page') f.items.push(recurring)
    await handleInvoiceFinalized({
      data: {
        object: {
          id: 'renewal',
          parent: { subscription_details: { subscription: 'sub_old' } },
          billing_reason:
            kind === 'initial'
              ? 'subscription_create'
              : kind === 'manual'
                ? 'manual'
                : 'subscription_cycle',
          lines: {
            data: kind === 'later page' || kind === 'unrelated' ? others : [...others, recurring],
            has_more: kind === 'later page',
          },
        },
      },
    } as any)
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
    }
  )
  await allowCopilot()
}

it('releases an expired unmeasured Copilot admission and refuses work after payer deletion', async () => {
  f.context = teamContext()
  await admitCopilot()
  await handleStripeSubscriptionDeleted(event)
  f.live = false
  await expect(canDelete()).resolves.toBeUndefined()
  expect(f.payerLock).toHaveBeenLastCalledWith('no key update')
  f.payerLock.mockImplementationOnce((mode) => {
    expect(mode).toBe('share')
    f.tables.organization = []
  })
  f.live = true
  await expect(allowCopilot()).rejects.toMatchObject({ status: 409 })
})

it.each([
  [{ total: 2, currency: 'USD' }, 3],
  [{ status: 'partial', availableTotal: 2 }, 1],
  [{ status: 'unavailable' }, 1],
  [{ total: 0 }, 1],
] as const)(
  'releases team deletion after recovering late Copilot usage %j',
  async (cost, balance) => {
    f.context = teamContext()
    f.modelCost = cost
    Object.assign(f.tables.organization_billing_ledger[0], {
      totalCopilotCalls: 0,
      totalCopilotTokens: 0,
    })
    await admitCopilot()
    await handleStripeSubscriptionDeleted(event)
    expect(receipt().settled).toBe(true)
    await expect(canDelete()).rejects.toThrow('unfinished work')
    f.failure = 'commit'
    await expect(copilotRecord()).rejects.toThrow('commit failed')
    f.failure = ''
    f.live = false
    await expect(canDelete()).rejects.toThrow('unfinished work')
    expect((await recover()).status).toBe(200)
    await copilotRecord()
    expect(receipt()).toMatchObject({ currentPeriodCost: balance, settled: true })
    expect(receipt().currentPeriodCopilotCost).toBe(balance - 1)
    expect(f.tables.organization_billing_ledger[0]).toMatchObject({
      totalCopilotCalls: 1,
      totalCopilotTokens: 15,
    })
    await expect(canDelete()).resolves.toBeUndefined()
  }
)

it.each(['payment', 'commit', 'duplicate', 'partial', 'unavailable', 'disabled'])(
  'records Copilot attempts once and retries original-period settlement after %s',
  async (mode) => {
    f.context = mode === 'disabled' ? null : actorContext()
    await admitCopilot()
    await handleStripeSubscriptionDeleted(event)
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
          'unfinished work'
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
  await handleStripeSubscriptionDeleted(event)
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

const post = (payload: unknown, headers?: Headers) => {
  const init = { method: 'POST', headers, body: JSON.stringify(payload) }
  return functionPost(new NextRequest('http://localhost/api/function/execute', init))
}
const standalone = {
  userId: 'actor',
  workspaceId: 'workspace',
  code: 'return 1',
  requestId: 'run',
  timeout: 600_000,
}
const standaloneTeam = () => ({
  ...teamContext(),
  workspaceId: standalone.workspaceId,
  rates: { functionExecutionChargeUsd: 1 },
})

it('expires an abandoned Function admission when the workload connection is gone', async () => {
  const { billingOwner } = standaloneTeam()
  await handleStripeSubscriptionDeleted(event)
  f.tables.idempotency_key.push({
    namespace: 'function-admission',
    createdAt: new Date(),
    result: { ownerId: 'crashed', billingContext: { billingOwner } },
  })
  await expect(canDelete()).rejects.toThrow('unfinished work')
  f.tables.idempotency_key[0].createdAt = new Date(Date.now() - 240_000)
  await expect(canDelete()).resolves.toBeUndefined()
})

it.each([null, 0, 2000])(
  'protects the standalone payer across lock loss until rejection or completion (%s ms)',
  async (executionTime) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      f.context = standaloneTeam()
      f.sync.mockResolvedValue(f.context.tier)
      const runtime = deferred<unknown>()
      f.runtime.mockReturnValueOnce(runtime.promise)
      const work = executeFunctionRequest(standalone)
      await vi.waitFor(() => expect(f.runtime).toHaveBeenCalledOnce())
      const [[originalOwner, disconnect]] = f.owners
      vi.setSystemTime(Date.now() + 240_000)
      await handleStripeSubscriptionDeleted(event)
      expect(receipt().settled).toBe(true)
      await expect(canDelete()).rejects.toThrow('unfinished work')
      await vi.advanceTimersByTimeAsync(240_000)
      disconnect()
      await expect(canDelete()).rejects.toThrow('unfinished work')
      f.runtime.mockImplementation(async () => {
        expect(f.owners.size).toBe(1)
        expect(f.owners.has(originalOwner)).toBe(false)
        return { ...savedOutput, executionTime: 0 }
      })
      const peers = Array.from({ length: 20 }, (_, i) =>
        executeFunctionRequest({ ...standalone, requestId: String(i) })
      )
      for (const peer of await Promise.all(peers)) expect(peer.statusCode).toBe(200)
      expect(f.owners.size).toBe(0)
      await vi.advanceTimersByTimeAsync(240_000)
      f.context = null
      await expect(recoverFunctionRequest(standalone)).resolves.toBeNull()
      await expect(canDelete()).rejects.toThrow('unfinished work')
      if (executionTime === null) runtime.reject(new Error('Sandbox request failed'))
      else runtime.resolve({ ...savedOutput, executionTime })
      const response = await work
      expect(vi.getTimerCount()).toBe(0)
      expect(response.statusCode).toBe(executionTime === null ? 500 : 200)
      expect(f.tables.idempotency_key).toHaveLength(executionTime ? 1 : 0)
      expect(await recoverFunctionRequest(standalone)).toEqual(executionTime ? response : null)
      expect(f.runtime).toHaveBeenCalledTimes(peers.length + 1)
      expect(Number(f.tables.organization_billing_ledger[0].totalCost)).toBe(
        1 + (executionTime ?? 0) / 1000
      )
      await expect(canDelete()).resolves.toBeUndefined()
      expect(f.owners.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each(['deleted', 'commit', 'disconnect'])(
  'refuses standalone work when payer admission fails (%s)',
  async (failure) => {
    f.context = standaloneTeam()
    if (failure === 'deleted')
      f.payerLock.mockImplementationOnce(() => {
        f.tables.organization = []
      })
    else if (failure === 'disconnect')
      f.payerLock.mockImplementationOnce(() => {
        const [[, disconnect]] = f.owners
        disconnect()
      })
    else f.failure = failure
    expect((await executeFunctionRequest(standalone)).statusCode).toBe(
      failure === 'deleted' ? 409 : 500
    )
    expect(f.payerLock).toHaveBeenCalledWith('share')
    expect(f.runtime).not.toHaveBeenCalled()
    expect(f.tables.idempotency_key).toHaveLength(0)
  }
)

it.each(
  ['user', 'organization', 'organization_member'].flatMap((scopeType) =>
    [undefined, 'wf'].map((workflowId) => ({ scopeType, workflowId }))
  )
)(
  'recovers measured standalone Function/custom-tool results against original $scopeType terms after rollback and transfer (workflow $workflowId)',
  async ({ scopeType, workflowId }) => {
    const sub = f.tables.subscription[0]
    const team = scopeType !== 'user'
    const context = team
      ? teamContext(scopeType === 'organization' ? 'pooled' : 'individual', '13')
      : actorContext()
    sub.tier = { ...context.tier, functionExecutionMultiplier: '2' }
    sub.metadata.usageSubscription = { ...sub, metadata: null }
    if (team) {
      f.tables.organization_member_billing_ledger.push({
        organizationId: 'team',
        ...f.tables.user_stats[0],
      })
      f.sync.mockResolvedValue(sub.tier)
    }
    f.context = {
      ...context,
      workspaceId: 'workspace',
      subscription: structuredClone(sub),
      tier: sub.tier,
      scopeType,
      rates: { functionExecutionChargeUsd: 0.1 },
    }
    f.canWrite = true
    if (workflowId) f.tables.workflow.push({ id: workflowId, workspaceId: 'workspace' })
    const params = {
      code: 'return { completed: 1 }',
      _context: { workflowId, workspaceId: 'workspace', userId: 'actor' },
    }
    const parameters = { type: 'object', properties: { code: { type: 'string' } } }
    const custom = { code: params.code, title: 'Custom', schema: { function: { parameters } } }
    const tool = team ? createToolConfig(custom, 'custom_fixture') : functionExecuteTool
    const body = tool.request.body!(params)
    f.runtime.mockImplementationOnce(async () => {
      f.context = {
        ...f.context,
        scopeId: 'replacement',
        rates: { functionExecutionChargeUsd: 99 },
      }
      f.failure = 'commit'
      return savedOutput
    })
    const failed = await post(body)
    expect(failed.status).toBe(500)
    const { requestId } = await failed.json()
    expect(requestId).toEqual(expect.any(String))
    expect(f.tables.idempotency_key[0].result).toMatchObject({
      accounted: false,
      cost: 0.4,
      billingContext: { scopeType, rates: { functionExecutionChargeUsd: 0.1 } },
    })
    f.tables.workflow = []
    f.failure = ''
    await expect(handleStripeSubscriptionDeleted(event)).rejects.toThrow('unfinished work')
    if (team) {
      // Isolate the measured-result hold from the retained-period hold.
      receipt().settled = true
      await expect(canDelete()).rejects.toThrow('unfinished work')
      f.tables.idempotency_key[0].result.accounted = true
      await expect(canDelete()).resolves.toBeUndefined()
      f.tables.idempotency_key[0].result.accounted = false
      receipt().settled = false
    }
    if (team)
      f.tables.subscription.push({
        ...original(),
        id: 'replacement',
        stripeSubscriptionId: 'sub_new',
        referenceType: 'organization',
        referenceId: 'team',
        tier: sub.tier,
      })
    else
      Object.assign(f.tables.subscription[0], {
        stripeSubscriptionId: 'sub_new',
        periodStart: new Date('2026-02-01'),
        tier,
      })
    const payer = () => (team ? f.tables.organization_billing_ledger[0] : f.tables.user_stats[0])
    payer().currentPeriodCost = '4'
    f.context = null
    f.canWrite = false
    const retryBody = tool.request.body!({
      ...params,
      _context: { ...params._context, requestId },
    }) as Record<string, unknown>
    expect((await post({ ...retryBody, code: 'different' })).status).toBe(409)
    f.actor = 'other'
    expect((await post(retryBody)).status).toBe(404)
    f.actor = 'actor'
    const otherScope = workflowId ? { workflowId: 'other' } : { workspaceId: 'other' }
    expect((await post({ ...retryBody, ...otherScope })).status).toBe(404)
    if (workflowId)
      expect(
        (await post({ ...retryBody, workflowId: undefined, workspaceId: 'workspace' })).status
      ).toBe(404)
    expect((await post({ ...retryBody, requestId: 'unknown' })).status).toBe(404)
    expect(f.tables.idempotency_key[0].result.accounted).toBe(false)
    f.failure = 'payment'
    if (workflowId) expect((await recover()).status).toBe(200)
    else expect((await post(retryBody)).status).toBe(500)
    expect(f.tables.idempotency_key[0].result).toMatchObject({ accounted: true, settled: false })
    expect(receipt().currentPeriodCost).toBe(13.4)
    if (workflowId) {
      await Promise.all([recover(), recover()])
      expect(f.tables.idempotency_key[0].result.settled).toBe(true)
      expect(receipt().settled).toBe(true)
    }
    const results = await Promise.all([post(retryBody), post(retryBody)])
    for (const response of results) {
      expect(response.status).toBe(200)
      expect(await tool.transformResponse!(response)).toMatchObject({ success: true, requestId })
    }
    expect(await (await post(retryBody)).json()).toMatchObject({
      requestId,
      output: { result: { completed: 1 }, stdout: 'saved output' },
    })
    expect(f.runtime).toHaveBeenCalledOnce()
    expect(f.tables.idempotency_key[0].result.accounted).toBe(true)
    expect(receipt()).toMatchObject({ currentPeriodCost: 13.4, settled: true })
    expect(payer()).toMatchObject({ totalCost: 13.4, currentPeriodCost: '4' })
    expect(f.items.map((item) => item.amount)).toEqual([840])
    expect(f.invoices).toHaveLength(1)
    expect((await post(body)).status).toBe(workflowId ? 404 : 403)
    expect(f.runtime).toHaveBeenCalledOnce()
  }
)

it('separates new Function invocations and replays measured runtime failures without rerunning them', async () => {
  const payload = {
    userId: 'actor',
    workspaceId: 'workspace',
    code: 'throw Error("runtime failure")',
  }
  f.context = { ...actorContext(), rates: { functionExecutionChargeUsd: 1 } }
  f.runtime.mockResolvedValue({
    success: false,
    error: 'runtime failure',
    stdout: 'before failure',
    executionTime: 2000,
    userCodeStartLine: 3,
  })
  const first = await executeFunctionRequest(payload)
  expect(first.statusCode).toBe(500)
  expect(await recoverFunctionRequest({ ...payload, requestId: first.body.requestId })).toEqual(
    first
  )
  f.failure = 'commit'
  const second = await executeFunctionRequest(payload)
  expect(second.body.requestId).not.toBe(first.body.requestId)
  expect(f.tables.idempotency_key[1].result.accounted).toBe(false)
  f.failure = ''
  await Promise.all([recover(), recover()])
  expect(f.tables.idempotency_key[1].result.settled).toBe(true)
  expect(
    (await recoverFunctionRequest({ ...payload, requestId: second.body.requestId }))?.body.error
  ).toBe('runtime failure')
  expect(f.runtime).toHaveBeenCalledTimes(2)
  expect(f.tables.user_stats[0].totalCost).toBe(17)
  expect(f.tables.idempotency_key).toHaveLength(2)
  f.context = null
  expect((await executeFunctionRequest(payload)).body.error).toBe('runtime failure')
  expect(f.tables.idempotency_key).toHaveLength(2)
})

it.each([undefined, 'parallel-2', 'approval-2', 'canceled-block', 'canceled-approval'])(
  'bills a signed Function block or approval tool to the captured payer after transfer or parent cancellation (%s)',
  async (currentVirtualBlockId) => {
    const ctx = {
      ...createMockContext({ workflowId: 'wf', workspaceId: 'ws', currentVirtualBlockId }),
      userId: 'actor',
      executionId: 'parent',
    }
    const block = ctx.workflow.blocks[1]
    ctx.workflow.loops.loop = { id: 'loop', nodes: [block.id], iterations: 3 }
    ctx.loopIterations.set('loop', 2)
    const rollback = !currentVirtualBlockId
    const payment = currentVirtualBlockId === 'parallel-2'
    const team = currentVirtualBlockId?.startsWith('canceled-')
    const context = {
      ...(team ? teamContext() : actorContext()),
      workspaceId: 'ws',
      rates: { functionExecutionChargeUsd: 0.1 },
    }
    f.tables.workflow_execution_logs.push({
      id: 'log',
      executionId: ctx.executionId,
      endedAt: payment ? new Date() : null,
      workflowId: 'wf',
      workspaceId: 'ws',
      trigger: 'manual',
      executionData: {
        environment: { userId: 'actor' },
        billing: {
          context,
          counted: true,
          quote: { enabled: true, baseCharge: 0.25, modelMultiplier: 1 },
        },
      },
    })
    f.tables.workflow.push({ id: 'wf', workspaceId: 'ws' })
    f.tables.workspace.push({
      id: 'ws',
      billingOwnerType: 'organization',
      billingOwnerOrganizationId: 'team',
    })
    f.canWrite = true
    const auth = await vi.importActual<typeof import('@/lib/auth/hybrid')>('@/lib/auth/hybrid')
    const billing = await vi.importActual<typeof import('@/lib/billing/workspace-billing')>(
      '@/lib/billing/workspace-billing'
    )
    vi.mocked(checkInternalAuth).mockImplementationOnce(auth.checkInternalAuth)
    vi.mocked(resolveExecutionBillingContext).mockImplementationOnce(
      billing.resolveExecutionBillingContext
    )
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost')
    vi.stubEnv('INTERNAL_API_SECRET', 'test-function-block-signature-secret')
    if (rollback) f.failure = 'commit'
    if (team) {
      f.sync.mockResolvedValue(context.tier)
      f.runtime.mockImplementationOnce(async () => {
        f.tables.workspace = []
        f.tables.workflow_execution_logs[0].endedAt = new Date()
        await executionLogger.settleWorkflowExecutionUsage(ctx.executionId)
        await handleStripeSubscriptionDeleted(event)
        expect(receipt().settled).toBe(true)
        await expect(canDelete()).rejects.toThrow('unfinished work')
        return savedOutput
      })
    }
    if (payment) {
      await db.transaction((tx) => snapshotSubscriptionUsage(f.tables.subscription[0], tx))
      f.tables.user_stats[0].currentPeriodCost = '4'
      f.failure = 'payment'
    }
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
        requestId: expect.any(String),
        output: { result: { completed: 1 }, stdout: 'saved output' },
      })
      const saved = () => f.tables.idempotency_key[0].result
      expect(saved()).toMatchObject({
        executionId: ctx.executionId,
        billingContext: { billingOwner: context.billingOwner },
        accounted: !rollback,
        settled: !rollback && !payment,
        cost: 0.2,
        response: { statusCode: 200, body: result },
      })
      const body = { ...(await request.json()), requestId: result.requestId }
      const replay = () => post(body, request.headers)
      f.tables.workflow = []
      f.canWrite = false
      expect((await replay()).status).toBe(409)
      expect(saved().accounted).toBe(!rollback)
      if (rollback) {
        vi.mocked(checkInternalAuth).mockImplementationOnce(auth.checkInternalAuth)
        expect(await (await replay()).json()).toEqual(result)
        expect(saved().accounted).toBe(false)
        f.failure = ''
        await executionLogger.settleWorkflowExecutionUsage('parent')
        expect(f.tables.workflow_execution_logs[0].executionData.billing.accountedCost).toBe(0.25)
        f.tables.workflow_execution_logs = []
        await recover()
        expect(saved().settled).toBe(true)
      }
      vi.mocked(checkInternalAuth).mockImplementationOnce(auth.checkInternalAuth)
      const [retry] = await Promise.all([replay(), recover()])
      expect(await retry.json()).toEqual(result)
      expect(saved().settled).toBe(true)
      expect(f.runtime).toHaveBeenCalledOnce()
      if (team) {
        expect(f.tables.organization_billing_ledger[0].totalCost).toBeCloseTo(1.45)
        expect(f.tables.user_stats[0].totalCost).toBe('13')
        await expect(canDelete()).resolves.toBeUndefined()
        return
      }
      expect(f.tables.user_stats[0].totalCost).toBeCloseTo(13.45)
      if (payment) {
        expect(f.items.map((item) => item.amount)).toEqual([845])
        expect(receipt().settled).toBe(true)
        expect(f.tables.user_stats[0].currentPeriodCost).toBe('4')
      } else expect(f.tables.user_stats[0].currentPeriodCost).toBeCloseTo(13.45)
      expect(f.tables.organization_billing_ledger).toEqual([])
    } finally {
      transport.mockRestore()
      vi.unstubAllEnvs()
    }
  }
)
