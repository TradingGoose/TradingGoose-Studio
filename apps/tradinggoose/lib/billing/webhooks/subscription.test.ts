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
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import type { BillingTierRecord } from '@/lib/billing/tiers'
import {
  accrueUserUsageCost,
  assertSubscriptionWorkSettled,
  getSubscriptionUsagePeriods,
  snapshotSubscriptionUsage,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { admittedWorkflow, resolveExecutionBillingContext } from '@/lib/billing/workspace-billing'
import { copilotThreadOwnerId } from '@/lib/copilot/agent/ownership'
import { claimCopilotAdmission } from '@/lib/copilot/agent/receipts'
import { handleCopilotWorkerOperation } from '@/lib/copilot/agent/worker-server'
import { nativeAdmissionId } from '@/lib/copilot/native/identity'
import { activeFunctions, completePendingExecution } from '@/lib/execution/pending-execution'
import { executeFunctionRequest, recoverFunctionRequest } from '@/lib/function/execution'
import { cleanupExpiredIdempotencyKeys } from '@/lib/idempotency/cleanup'
import { recoverInterruptedDocuments } from '@/lib/knowledge/documents/claim'
import { executionLogger } from '@/lib/logs/execution/logger'
import type { NativeCost } from '@/lib/mastra/usage'
import { dispatchWorkflowPauseNotifications } from '@/lib/workflows/human-in-the-loop/notifications'
import { assertOrganizationCanBeDeleted } from '@/lib/workspaces/billing-owner'
import { POST as functionPost } from '@/app/api/function/execute/route'
import { GET as cleanup } from '@/app/api/webhooks/cleanup/idempotency/route'
import { DELETE as deleteWorkflow } from '@/app/api/workflows/[id]/route'
import * as workers from '@/background/pending-execution-worker'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { saveExecutionContext } from '@/executor/checkpoint'
import { FunctionBlockHandler } from '@/executor/handlers/function/function-handler'
import { functionExecuteTool } from '@/tools/function/execute'
import { createToolConfig } from '@/tools/utils'
import { handleInvoiceFinalized } from './invoices'
import { handleStripeSubscriptionDeleted, lockOrganizationBillingAccount } from './subscription'

const f = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  invoices: [] as any[],
  lines: vi.fn(),
  payerLock: vi.fn(),
  logLock: vi.fn(),
  pendingRead: vi.fn(),
  resume: vi.fn(),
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
  actor: 'actor',
  runtime: vi.fn(),
  gate: vi.fn(),
  service: vi.fn(),
  sandbox: vi.fn(),
  receiptWrite: vi.fn(),
  start: vi.fn(),
  stalled: vi.fn(() => deferred().promise),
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
  const points = row.executionData?.checkpoint?.pausePoints ?? []
  const waitsFor = (id: string) => points.some((p: any) => p.childExecutionId === id)
  if (query.sql.includes('"workflow_id" is null')) {
    if (row.endedAt || !row.executionData.pause || !row.executionData.checkpoint) return false
    const deleted = (child: any) => child.workflowId === null && waitsFor(child.executionId)
    return row.workflowId === null || f.tables.workflow_execution_logs.some(deleted)
  }
  if (query.sql.includes("->'pausePoints' @>"))
    return !row.endedAt && waitsFor(JSON.parse(String(query.params[0]))[0].childExecutionId)
  if (query.sql.includes("->'context'->'billingOwner'->>'organizationId'"))
    return contextOf(row)?.billingOwner?.organizationId === query.params[0]
  const period = query.sql.includes("->>'stripeSubscriptionId'")
  if (query.sql.includes('copilot:admission:%')) {
    if (!row.id.startsWith('copilot:admission:')) return false
    if (!period)
      return JSON.parse(row.value).billingContext?.billingOwner.organizationId === query.params[0]
  }
  if (period) {
    expect.soft(query.sql).toContain("->>'stripeSubscriptionId' = $1 and ")
    expect.soft(query.sql).toContain("->>'periodStart' is not distinct from $2")
    const sub = contextOf(row)?.subscription
    if (
      query.params[0] == null ||
      sub?.stripeSubscriptionId !== query.params[0] ||
      (sub.periodStart ? new Date(sub.periodStart).toISOString() : null) !== query.params[1]
    )
      return false
    if (row.namespace !== 'function-admission')
      return (
        !row.namespace ||
        (query.params.slice(2, 4).includes(row.namespace) && row.result.accounted === false)
      )
  }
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
  if (query.sql.includes('not pg_try_advisory_xact_lock')) {
    const [first, ...params] = query.params
    const cleanup = query.sql.includes('"created_at" <')
    if (!cleanup && !period && row.result?.billingContext?.billingOwner?.organizationId !== first)
      return false
    if (row.namespace !== 'function-admission')
      return (
        !cleanup &&
        (row.namespace === 'function-execution'
          ? !row.result.settled
          : params.includes(row.namespace) && !row.result.accounted)
      )
    const i = params.indexOf(90_000)
    const live =
      params.slice(0, i).includes(row.key) ||
      f.owners.has(`${params[i + 1]}:${row.result.ownerId}`) ||
      row.createdAt.getTime() + Number(params[i]) > Date.now()
    return cleanup ? !live && row.createdAt < new Date(first as string) : live
  }
  if (query.sql.includes("->>'ownerId'"))
    return (
      row.namespace === query.params[0] &&
      row.result.ownerId === query.params[query.params.length === 2 ? 1 : 2] &&
      (query.params.length === 2 || row.key === query.params[1]) &&
      (!query.sql.includes("->>'started' is null") ||
        !row.result.started ||
        row.result.started === query.params[3])
    )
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
  row.id?.startsWith('copilot:admission:')
    ? JSON.parse(row.value).billingContext
    : (row.payload?.billingContext ??
      row.executionData?.billing?.context ??
      row.result?.billingContext)
function project(row: any, fields?: Record<string, any>) {
  if (!fields) return structuredClone(row)
  const billingContext = contextOf(row)
  const expressions: Record<string, unknown> = {
    workspacePermission: row.workspacePermission,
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
function mutation(write: (fields?: Record<string, any>) => any[]) {
  const returning = async (fields?: Record<string, any>) => write(fields)
  return {
    returning,
    then: (resolve: any, reject: any) => returning().then(resolve, reject),
  }
}
function connection(acquire?: (key: string) => void) {
  let locked = false
  return {
    execute: async (statement: SQL) => {
      const { sql, params } = dialect.sqlToQuery(statement)
      if (sql.includes('pg_advisory_xact_lock_shared')) {
        if (f.failure === 'renew' || f.failure === 'stall') throw new Error('Disconnected')
        acquire!(params.join(':'))
      }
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
          if (table === 'workflow_execution_logs' && mode === 'update') f.logLock()
          if (table === 'subscription' && mode === 'update') locked = true
          return q
        },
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
          if (!updates.result && updates.createdAt instanceof SQL) {
            if (f.failure === 'renew') throw new Error('Renewal failed')
            if (f.failure === 'stall') return f.stalled()
          }
          return mutation(() => {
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
            if (updates.result?.started) f.start(rows[0])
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
          if (table === 'pending_execution') fail('resume insert')
          if (row.namespace === 'function-execution') {
            f.receiptWrite(locked, row)
            value.result.mapToDriverValue(row.result)
          }
          const byId = table === 'verification' || table === 'pending_execution'
          const key = byId ? 'id' : table === 'idempotency_key' ? 'key' : 'userId'
          if (rows.some((r) => r[key] === row[key] && r.namespace === row.namespace)) {
            if (ignore) return []
            throw new Error('Duplicate key')
          }
          if (row.namespace === 'function-admission') {
            expect(dialect.sqlToQuery(row.createdAt).sql).toBe(utcNow)
            rows.push(structuredClone({ ...row, createdAt: new Date() }))
          } else {
            const stored = JSON.parse(JSON.stringify(row))
            rows.push({ currentPeriodCost: '0', totalCost: '0', ...stored })
          }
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
          fail('cleanup')
          const removed = f.tables[table].filter((row) => matches(row, condition))
          f.tables[table] = f.tables[table].filter((row) => !removed.includes(row))
          if (table === 'workflow')
            for (const log of f.tables.workflow_execution_logs)
              if (removed.some((row) => row.id === log.workflowId)) log.workflowId = null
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
          if (value?.fingerprint) fail('receipt rollback')
          if (!owner && f.failure === 'commit' && !value?.fingerprint)
            throw new Error('commit failed')
          return value
        } catch (error) {
          if (!owner) f.tables = before
          throw error
        } finally {
          if (owner) f.owners.delete(owner)
        }
      })
      const result = Promise.race([callback, closed.promise]).then((value) => {
        if (value?.mode === 'local') fail('dispatch')
        if (value?.fingerprint) fail('receipt acknowledgement')
        return value
      })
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
vi.mock('@/lib/redis', () => ({ getRedisClient: () => null, getRedisStorageMode: () => 'local' }))
vi.mock('@/lib/workflows/execution-runner', () => ({
  runPreparedWorkflowExecution: f.resume,
  runWorkflowExecution: vi.fn(),
}))
vi.mock('@/lib/trigger/settings', async (original) => ({
  ...(await original<object>()),
  getTriggerExecutionState: async () => ({ mode: 'local' }),
}))
vi.mock('@/lib/utils-server', async (original) => ({
  ...(await original<object>()),
  decryptSecret: async (decrypted: string) => ({ decrypted }),
}))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'actor' } }) }))
vi.mock('@/lib/workflows/db-helpers', () => ({ refreshWorkflowList: vi.fn() }))
vi.mock('@/lib/mastra/workflow-memory', () => ({ deleteWorkflowMemories: vi.fn() }))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: (_: unknown, write: any) => db.transaction(write),
}))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({
  lockSavedEntityList: vi.fn(),
  readEntityListMembersFromDb: async () => [{ id: 'notify', name: 'Notify' }],
}))
vi.mock('@/lib/auth/internal', () => ({ verifyCronAuth: () => null }))
vi.mock('@/lib/auth/hybrid', () => ({
  AuthType: { API_KEY: 'api_key', INTERNAL_JWT: 'internal_jwt' },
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
  extractJavaScriptImports: (remainingCode: string) => ({
    remainingCode,
    imports: '',
    importLineCount: 0,
  }),
}))
vi.mock('@/app/api/function/e2b-execution', () => ({ executeFunctionWithRuntimeGate: f.gate }))
vi.mock('@/lib/system-services/runtime', () => ({
  resolveE2BServiceConfig: f.service,
  resolveLocalExecutionServiceConfig: async () => ({ maxConcurrentExecutions: 1 }),
}))
vi.mock('@e2b/code-interpreter', async (original) => ({
  NotFoundError: (await original<typeof import('@e2b/code-interpreter')>()).NotFoundError,
  Sandbox: { create: f.sandbox },
}))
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
    list: vi.fn(({ customer, created }) =>
      f.invoices.filter((i) => i.customer === customer && (!created || i.created >= created.gte))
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
  f.live = true
  f.failure = ''
  f.context = null
  f.actor = 'actor'
  f.gate.mockImplementation(async (args) => {
    await args.beforeRun?.()
    return f.runtime(args)
  })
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
      status: 'processing',
      billingScopeId: 'team',
      billingScopeType: 'organization',
      payload: { billingContext: context },
    })
    await expectPendingCancellation()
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
    const childContext: any = { ...actorContext('other'), subscription: null }
    const chain = resumed ? ['ancestor:resume:1', parentId, childId] : [parentId, childId]
    const jobs = chain.map((id, index) => {
      const executionId = id.split(':')[0]
      const context = index ? childContext : actorContext()
      const source = executionId === 'ancestor' ? undefined : 'workflow_block'
      const parentPendingExecutionId = chain[index - 1]
      const parentExecutionId = parentPendingExecutionId?.split(':')[0]
      const metadata = index ? { source, parentPendingExecutionId, parentExecutionId } : null
      const quote = { baseCharge: 0 }
      const billing = { context, pendingExecutionId: id, quote, accountedCost: 0 }
      const trigger = { data: { queuedExecution: metadata } }
      const executionData = { billing, trigger }
      f.tables.workflow_execution_logs.push({ executionId, endedAt: new Date(), executionData })
      const ownerCompletedAt = id === childId ? undefined : 'done'
      const payload = { billingContext: context, metadata, ownerCompletedAt }
      return { id, executionType: 'workflow', source, status: 'processing', payload }
    })
    f.tables.pending_execution.push(...jobs)
    await expectPendingCancellation()
    f.tables.pending_execution.push({ ...jobs.at(-1), id: 'sibling' })
    await completePendingExecution({ pendingExecutionId: 'sibling', wake: false })
    expect(f.tables.pending_execution.some((row) => row.id === parentId)).toBe(true)
    expect(f.invoices).toEqual([])
    f.failure = 'payment'
    const child = {
      pendingExecutionId: childId,
      billingContext: childContext,
      executionType: 'workflow',
    } as const
    await expect(completePendingExecution({ ...child, wake: false })).rejects.toThrow(
      'payment failed'
    )
    expect(f.tables.pending_execution).toEqual([])
    expect(receipt().settled).toBe(false)
    f.tables.user_stats[0].currentPeriodCost = '3'
    await workers.executePendingExecutionRun(child)
    const parent = { id: parentId, status: 'pending' }
    f.tables.pending_execution.push(parent)
    f.pendingRead.mockReturnValueOnce(undefined).mockImplementationOnce(() => {
      parent.status = 'processing'
    })
    await workers.executePendingExecutionRun(child)
    expect(f.tables.pending_execution).toEqual([{ id: parentId, status: 'processing' }])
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
    await expectPendingCancellation()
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
it.each([true, false])(
  'honors the recorded balance after invoice void (acknowledged=%s)',
  async (acknowledged) => {
    f.retrieve.mockResolvedValue(sendInvoice)
    if (acknowledged) await cancel()
    else {
      f.failure = 'finalize acknowledgement'
      await expect(cancel()).rejects.toThrow('finalize acknowledgement')
    }
    expect(f.invoices[0].status).toBe('open')
    f.invoices[0].status = 'void'
    Object.assign(receipt(), { currentPeriodCost: 15, settled: false })
    if (!acknowledged) {
      await expect(cancel()).rejects.toThrow('not finalized')
      expect(receipt().settled).toBe(false)
      expect(f.items).toHaveLength(1)
      return
    }
    stripe.invoices.list.mockReturnValueOnce([])
    await cancel()
    expect(stripe.invoices.retrieve).toHaveBeenCalledExactlyOnceWith('in_0')
    expect(f.items.map((i) => i.amount)).toEqual([800, 200])
    expect(receipt()).toMatchObject({ settled: true, billedOverage: 10 })
  }
)

it('reconciles an ambiguous earlier invoice before charging additional late usage', async () => {
  f.failure = 'invoice acknowledgement'
  await expect(cancel()).rejects.toThrow('failed')
  receipt().currentPeriodCost += 2
  await cancel()
  expect(f.items.map((item) => item.amount)).toEqual([800, 200])
  expect(receipt()).toMatchObject({ settled: true, billedOverage: 10 })
  await cancel()
  expect(f.items).toHaveLength(2)
})
function workflowLog(
  context: unknown,
  baseCharge: number,
  endedAt: Date | null = null,
  executionId = 'parent',
  workflowId = 'wf'
) {
  const quote = { enabled: true, baseCharge, modelMultiplier: 1 }
  const billing = { context, counted: true, quote }
  const workspaceId = 'ws'
  f.tables.workflow_execution_logs.push({
    id: executionId,
    executionId,
    trigger: 'manual',
    endedAt,
    workflowId,
    workspaceId,
    executionData: { environment: { userId: 'actor' }, billing },
    startedAt: new Date(),
    workflowSummary: { id: workflowId },
  })
  f.tables.workflow.push({ id: workflowId, workspaceId, workspacePermission: 'admin' })
}
const job = { pendingExecutionId: 'parent:resume:1', executionType: 'workflow' } as const
function localResume(billingContext: unknown = null) {
  const scope = { workflowId: 'wf', workspaceId: 'ws', userId: 'actor' }
  const resume = { resumeExecutionId: 'parent', checkpointRevision: 1 }
  f.tables.pending_execution.push({
    ...scope,
    id: job.pendingExecutionId,
    executionType: job.executionType,
    source: 'human_in_the_loop',
    billingScopeType: 'local',
    status: 'processing',
    payload: { ...scope, ...resume, billingContext },
  })
  return () => workers.executePendingExecutionRun(job)
}
it.each(['before read', 'before claim'])(
  'settles a local resume ended %s and retries parent delivery before retirement',
  async (timing) => {
    const payer = teamContext()
    workflowLog(payer, 2, timing === 'before read' ? new Date() : null)
    workflowLog(payer, 0, null, 'waiting')
    const [ended, waiting] = f.tables.workflow_execution_logs
    ended.executionData.billing.pendingExecutionId = job.pendingExecutionId
    ended.executionData.finalOutput = { value: 42 }
    const point = { kind: 'child', id: 'child', childExecutionId: ended.executionId }
    const pause = { revision: 1 }
    const pausePoints = [point, { kind: 'human', id: 'review' }]
    Object.assign(waiting.executionData, { pause, checkpoint: { ...pause, pausePoints } })
    const deliver = localResume(payer)
    if (timing === 'before claim')
      f.logLock.mockImplementationOnce(() => {
        ended.endedAt = new Date()
      })
    f.logLock.mockReturnValueOnce(undefined).mockImplementationOnce(() => {
      throw Error('parent unavailable')
    })
    await expect(deliver()).rejects.toThrow('parent unavailable')
    expect(f.tables.pending_execution).toHaveLength(1)
    await deliver()
    await deliver()
    const [child, parent] = f.tables.workflow_execution_logs
    expect(child.executionData.billing.accountedCost).toBe(2)
    expect(parent.executionData.checkpoint.pausePoints[0].input).toMatchObject({
      success: true,
      output: { value: 42 },
    })
    expect(f.tables.organization_billing_ledger[0].totalCost).toBe(3)
    expect(f.tables.pending_execution).toEqual([])
    expect(f.resume).not.toHaveBeenCalled()
  }
)
it.each(['before read', 'before claim'])(
  'a newer checkpoint %s retires a delayed local resume once without replay',
  async (timing) => {
    workflowLog(null, 0)
    const pause = { revision: 2 }
    const checkpoint = { ...pause, activeJobId: null, pausePoints: [{ id: 'next', kind: 'human' }] }
    const [log] = f.tables.workflow_execution_logs
    Object.assign(log.executionData, { pause, checkpoint })
    const saved = structuredClone(log)
    if (timing === 'before claim') {
      log.executionData.pause = undefined
      log.executionData.checkpoint = { revision: 1, activeJobId: job.pendingExecutionId }
      f.logLock.mockImplementationOnce(() =>
        Object.assign(log.executionData, { pause, checkpoint })
      )
    }
    const deliver = localResume()
    expect(await deliver()).toEqual({ success: true, pendingExecutionId: job.pendingExecutionId })
    expect(f.tables.pending_execution).toEqual([])
    expect(await deliver()).toEqual({ success: true, skipped: 'not_processing' })
    expect(f.logLock).toHaveBeenCalledTimes(timing === 'before claim' ? 1 : 0)
    expect(f.tables.workflow_execution_logs).toEqual([saved])
    expect(f.resume).not.toHaveBeenCalled()
  }
)
it('retries paused child settlement and parent resume after workflow DELETE without double billing', async () => {
  const payer = teamContext('pooled', '13')
  workflowLog(payer, 2, null, 'child')
  workflowLog(payer, 1, null, 'parent', 'other')
  f.tables.workspace.push({ id: 'ws' })
  const log = () => f.tables.workflow_execution_logs[0]
  const pause = { revision: 1 }
  const point = { id: 'block', kind: 'child', childExecutionId: 'child', childWorkflowId: 'wf' }
  const queuedExecution = { source: 'workflow_block', parentExecutionId: 'parent' }
  const trigger = { data: { queuedExecution } }
  Object.assign(log().executionData, { pause, checkpoint: pause, trigger })
  const parent = () => f.tables.workflow_execution_logs[1].executionData
  const snapshot = { executor: {}, blueprint: { workflowId: 'other' }, workflowLogId: 'parent' }
  const checkpoint = { ...pause, pausePoints: [point], encryptedSnapshot: JSON.stringify(snapshot) }
  Object.assign(parent(), { pause, checkpoint })
  const release = deferred()
  const job = 'parent:resume:1'
  const execute = workers.executePendingExecutionRun
  const worker = vi.spyOn(workers, 'executePendingExecutionRun')
  let admission: unknown
  f.resume.mockImplementation(async () => {
    admission = admittedWorkflow.getStore()
    await release.promise
    f.tables.workflow_execution_logs[1].endedAt = new Date()
    await executionLogger.settleWorkflowExecutionUsage('parent')
    return { result: { success: true, output: {} } }
  })
  const measured = { tokens: { total: 2 }, cost: { total: 2, status: 'reported' } }
  Object.assign(log().executionData.billing, { accountedCost: 2, nativeUsage: { measured } })
  await expectPendingCancellation()
  const request = new NextRequest('http://localhost/api/workflows/wf', { method: 'DELETE' })
  const response = await deleteWorkflow(request, { params: Promise.resolve({ id: 'wf' }) })
  expect(response.status).toBe(200)
  expect(log().workflowId).toBeNull()
  f.failure = 'commit'
  expect((await recover()).status).toBe(200)
  expect(log().endedAt).toBeNull()
  expect(worker).not.toHaveBeenCalled()
  expect(f.items).toEqual([])
  await expect(canDelete()).rejects.toThrow('unfinished work')
  f.failure = ''
  expect(log().executionData.billing.accountedCost).toBe(2)
  log().executionData.billing.nativeUsage.live = { pendingUntil: Date.now() + 90_000 }
  await recover()
  expect(log().endedAt).toBeNull()
  await expect(canDelete()).rejects.toThrow('unfinished work')
  log().executionData.billing.nativeUsage.live = {
    tokens: { total: 3 },
    cost: { total: 1, status: 'reported' },
  }
  expect(worker).not.toHaveBeenCalled()
  f.failure = 'resume insert'
  await recover()
  expect(log().endedAt).toBeInstanceOf(Date)
  expect(parent().checkpoint.pausePoints[0].input).toBeUndefined()
  f.failure = 'dispatch'
  await recover()
  const result = parent().checkpoint.pausePoints[0].input
  const error = 'Workflow execution was cancelled'
  expect(result).toMatchObject({ success: false, error, output: {} })
  expect(parent().checkpoint.activeJobId).toBe(job)
  const [owner] = structuredClone(f.tables.pending_execution)
  expect(owner).toMatchObject({ id: job, status: 'processing', billingScopeType: 'local' })
  expect(worker).not.toHaveBeenCalled()
  f.tables.permissions[0].entityId = 'ws'
  for (const stale of [{ checkpointRevision: 2 }, { ownerCompletedAt: 'done' }]) {
    f.tables.pending_execution[0].payload = { ...owner.payload, ...stale }
    await recover()
    expect(worker).not.toHaveBeenCalled()
  }
  f.tables.pending_execution[0].payload = structuredClone(owner.payload)
  const dispatch = deferred()
  worker.mockImplementationOnce((...args) => dispatch.promise.then(() => execute(...args)))
  await Promise.all([recover(), recover()])
  dispatch.resolve()
  await vi.waitFor(() => expect(f.resume).toHaveBeenCalledOnce())
  await vi.waitFor(() =>
    expect(worker.mock.settledResults).toContainEqual({
      type: 'fulfilled',
      value: { success: true, skipped: 'checkpoint_already_claimed' },
    })
  )
  await recover()
  expect(parent().pause).toBeUndefined()
  expect(f.tables.pending_execution).toEqual([owner])
  await expect(canDelete()).rejects.toThrow('unfinished work')
  release.resolve()
  await Promise.all(worker.mock.results.map(({ value }) => value))
  expect(f.tables.pending_execution).toEqual([])
  await recover()
  expect(worker).toHaveBeenCalledTimes(2)
  expect(f.resume).toHaveBeenCalledOnce()
  expect(f.resume.mock.calls[0][0].resume.pausePoints[0].input).toEqual(result)
  expect(admission).toMatchObject({
    id: job,
    context: { scopeId: 'team', subscription: { stripeSubscriptionId: 'sub_old' } },
  })
  expect(log()).toMatchObject({
    endedAt: expect.any(Date),
    level: 'error',
    executionData: { billing: { accountedCost: 5, accountedTokens: 5 } },
  })
  expect(log().executionData).not.toHaveProperty('pause')
  expect(log().executionData).not.toHaveProperty('checkpoint')
  expect(receipt()).toMatchObject({ currentPeriodCost: 17, settled: true })
  expect(f.items.map((item) => item.amount)).toEqual([1200])
  await expect(canDelete()).resolves.toBeUndefined()
})
it('does not close a measured workflow receipt whose ledger settlement failed', async () => {
  const billingContext = { subscription: original() } as any
  workflowLog(billingContext, 1, new Date(), 'known')
  const check = () => checkAndBillOverageThreshold({ userId: 'actor', billingContext })
  f.tables.workflow_execution_logs[0].executionData.billing.accountedCost = 0
  await expectPendingCancellation()
  await check()
  expect(receipt().settled).toBe(false)
  f.tables.workflow_execution_logs[0].executionData.billing.accountedCost = 1
  await check()
  expect(receipt().settled).toBe(true)
})
it('does not let unrelated-contract work hold the original final invoice', async () => {
  f.tables.pending_execution.push({
    id: 'other',
    payload: {
      billingContext: { subscription: { ...original(), stripeSubscriptionId: 'sub_new' } },
    },
  })
  await cancel()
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
it.each([null, new Date(0)])(
  'holds pending work only for the matching period start %s',
  async (periodStart) => {
    const subscription = { ...f.tables.subscription[0], periodStart }
    const payload = { billingContext: { subscription } }
    f.tables.pending_execution.push({ payload })
    await expect(assertSubscriptionWorkSettled(subscription, db)).rejects.toThrow('unfinished work')
    await assertSubscriptionWorkSettled(
      { ...subscription, periodStart: periodStart ? null : new Date(0) },
      db
    )
  }
)
async function expectPendingCancellation() {
  await expect(cancel()).rejects.toThrow('unfinished work')
  const { subscription: sub, settled } = receipt()
  expect(settled).toBe(false)
  expect(f.invoices).toHaveLength(0)
  await assertSubscriptionWorkSettled({ ...sub, stripeSubscriptionId: 'sub_other' }, db)
  await assertSubscriptionWorkSettled({ ...sub, periodStart: new Date(0) }, db)
  const tier = { ...sub.tier, includedUsageLimitUsd: '99' }
  await assertSubscriptionWorkSettled({ ...sub, tier }, db)
}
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

it('releases an expired unmeasured Copilot admission and refuses work after payer deletion', async () => {
  f.context = teamContext()
  await admitCopilot()
  await expectPendingCancellation()
  f.live = false
  await cleanupExpiredIdempotencyKeys()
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
    await expectPendingCancellation()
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
    if (f.context) await expectPendingCancellation()
    else await cancel()
    f.live = false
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

const post = (payload: unknown, headers?: Headers) => {
  const init = { method: 'POST', headers, body: JSON.stringify(payload) }
  return functionPost(new NextRequest('http://localhost/api/function/execute', init))
}
async function expectDenied(response: Response) {
  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({
    success: false,
    error: 'Access denied',
    output: { result: null, stdout: '' },
  })
}
const standalone = {
  userId: 'actor',
  workspaceId: 'workspace',
  code: 'return 1',
  requestId: 'run',
  timeout: 600_000,
}
function seedActorLedger() {
  const actor = f.tables.user_stats[0]
  f.tables.organization_member_billing_ledger.push({ organizationId: 'team', ...actor })
}
const standaloneTeam = () => ({
  ...teamContext(),
  workspaceId: standalone.workspaceId,
  rates: { functionExecutionChargeUsd: 1 },
})

it.each(
  ['pooled', 'individual'].flatMap((scope) =>
    [false, true].map((deletionFirst) => ({ scope, deletionFirst }))
  )
)(
  'settles a reclaimed $scope Function once (deletion first: $deletionFirst)',
  async ({ scope, deletionFirst }) => {
    f.context = { ...teamContext(scope, '13'), rates: { functionExecutionChargeUsd: 1 } }
    if (scope === 'individual') {
      f.context.scopeType = 'organization_member'
      seedActorLedger()
    }
    f.sync.mockResolvedValue(f.context.tier)
    const runtime = deferred<unknown>()
    f.runtime.mockReturnValueOnce(runtime.promise)
    const work = executeFunctionRequest(standalone)
    await vi.waitFor(() => expect(f.tables.idempotency_key[0]?.result.started).toBeTruthy())
    await expectPendingCancellation()
    const [[, disconnect]] = f.owners
    disconnect()
    const [row] = f.tables.idempotency_key
    row.createdAt = new Date(0)
    const purge = () => cleanupExpiredIdempotencyKeys({ namespace: 'function-admission' })
    expect(await purge()).toBe(0)
    activeFunctions.delete(row.key) // A second process has no in-memory owner.
    expect(await purge()).toBe(1)
    await cleanupExpiredIdempotencyKeys()
    expect(receipt()).toMatchObject({ settled: true, billedOverage: 8 })
    await expect(canDelete()).resolves.toBeUndefined()
    if (deletionFirst) {
      f.tables.organization = []
      f.tables.organization_billing_ledger = []
      f.tables.organization_member_billing_ledger = []
    }
    f.failure = 'payment acknowledgement'
    runtime.resolve(savedOutput)
    expect((await work).statusCode).toBe(500)
    expect(f.receiptWrite).toHaveBeenCalledExactlyOnceWith(
      true,
      expect.objectContaining({ key: row.key })
    )
    if (!deletionFirst) await expect(canDelete()).rejects.toThrow('unfinished work')
    for (let i = 0; i < 2; i++)
      expect((await recoverFunctionRequest(standalone))?.body.output.result).toEqual(
        savedOutput.result
      )
    expect(receipt()).toMatchObject({ settled: true, currentPeriodCost: 15, billedOverage: 10 })
    if (scope === 'individual') expect(receipt().memberCosts.actor.currentPeriodCost).toBe(15)
    expect(f.items.map((i) => [i.customer, i.amount])).toEqual([
      ['cus', 800],
      ['cus', 200],
    ])
    if (deletionFirst) {
      expect(f.tables.organization).toEqual([])
      expect(f.tables.organization_billing_ledger).toEqual([])
      expect(f.tables.organization_member_billing_ledger).toEqual([])
    } else await expect(canDelete()).resolves.toBeUndefined()
    expect(f.runtime).toHaveBeenCalledOnce()
  }
)

const fetchCall = { ...standalone, code: 'return await fetch("https://example.com/")' }
async function configureRuntime(mode: string) {
  const { executeFunctionWithRuntimeGate } = await vi.importActual<
    typeof import('@/app/api/function/e2b-execution')
  >('@/app/api/function/e2b-execution')
  f.gate.mockImplementation(executeFunctionWithRuntimeGate)
  const warm = mode !== 'local' && mode !== 'cold'
  f.service.mockResolvedValue({
    apiKey: 'mock',
    enabled: mode !== 'local',
    keepWarmTargetMs: warm ? 1000 : 0,
    maxConcurrentWarmSandboxes: 1,
  })
  f.context = standaloneTeam()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  return warm
}

it.each(['local', 'bigint', 'cold', 'warm', 'script error', 'withdrawn'])(
  'dispatches once after a lost start acknowledgement (%s)',
  async (mode) => {
    const { NotFoundError } = await import('@e2b/code-interpreter')
    const bigint = mode === 'bigint'
    const call = bigint
      ? { ...fetchCall, code: 'return BigInt(await fetch("https://example.com/"))' }
      : fetchCall
    const warm = await configureRuntime(bigint ? 'local' : mode)
    const scriptError = mode === 'script error'
    const tick = (ms: number) => vi.setSystemTime(Date.now() + ms)
    const run = vi.fn(async () => {
      tick(500)
      return 42
    })
    vi.stubGlobal('fetch', run)
    const runCode = async () => {
      const result = { text: `__TG_RESULT__=${await run()}` }
      return scriptError ? { error: { name: 'Error', value: 'broken' } } : result
    }
    const kill = vi.fn()
    const missing = new NotFoundError('gone')
    const setTimeout = vi.fn(async () => {
      tick(200)
      throw missing
    })
    f.sandbox.mockResolvedValue({ runCode, kill, setTimeout })
    if (warm) f.sandbox.mockResolvedValueOnce({ runCode: vi.fn().mockRejectedValue(missing), kill })
    f.start.mockImplementationOnce(() => {
      tick(300)
      if (mode === 'withdrawn') f.tables.idempotency_key = []
      throw new Error('lost start acknowledgement')
    })
    try {
      const response = await executeFunctionRequest(call)
      expect(f.start).toHaveBeenCalledOnce()
      if (mode === 'withdrawn') {
        expect(run).not.toHaveBeenCalled()
        expect(f.sandbox).toHaveBeenCalledOnce()
        expect(kill).not.toHaveBeenCalled()
        expect(f.tables.idempotency_key).toEqual([])
      } else {
        expect(response.body.success).toBe(!scriptError && !bigint)
        if (bigint) expect(response.body.error).toContain('not JSON serializable')
        if (response.body.success) expect(response.body.output.result).toBe(42)
        if (warm) expect(setTimeout).toHaveBeenCalledOnce()
        expect(kill).toHaveBeenCalledTimes(warm ? 2 : mode === 'cold' ? 1 : 0)
        expect(f.receiptWrite).toHaveBeenCalledOnce()
        expect(response.body.requestId).toBe(call.requestId)
        expect(f.tables.idempotency_key[0].result).toMatchObject({ settled: true, cost: 0.5 })
        expect(await recoverFunctionRequest(call)).toEqual(response)
        expect(run).toHaveBeenCalledOnce()
      }
    } finally {
      await vi.advanceTimersByTimeAsync(1001)
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  }
)

it('keeps only the paid call on a shared owner across withdrawal and zero charges', async () => {
  const paid = deferred<unknown>()
  f.context = standaloneTeam()
  const context = f.context
  f.runtime.mockReturnValueOnce(paid.promise)
  const work = executeFunctionRequest(standalone)
  await vi.waitFor(() => expect(f.runtime).toHaveBeenCalledOnce())
  f.gate.mockImplementationOnce(async ({ beforeRun }) => {
    f.tables.idempotency_key.pop()
    await beforeRun()
  })
  expect((await executeFunctionRequest({ ...standalone, requestId: 'withdrawn' })).statusCode).toBe(
    500
  )
  for (const [duration, rate, multiplier] of [
    [0, 1, 1],
    [100, 0, 1],
    [100, 1, 0],
    [1, 0.00001, 1],
  ]) {
    f.context = {
      ...context,
      tier: { ...context.tier, functionExecutionMultiplier: multiplier },
      rates: { functionExecutionChargeUsd: rate },
    }
    f.runtime.mockResolvedValueOnce({ ...savedOutput, executionTime: duration })
    const zero = { ...standalone, requestId: `${duration}:${rate}` }
    expect((await executeFunctionRequest(zero)).body.success).toBe(true)
    expect(await recoverFunctionRequest(zero)).toBeNull()
    expect(f.tables.idempotency_key).toHaveLength(1)
    expect(f.receiptWrite).not.toHaveBeenCalled()
    expect(f.owners.size).toBe(1)
  }
  paid.resolve(savedOutput)
  expect((await work).body.success).toBe(true)
  expect(f.receiptWrite).toHaveBeenCalledOnce()
  expect(f.tables.organization_billing_ledger[0].totalCost).toBe(3)
  await vi.waitFor(() => expect(f.owners.size).toBe(0))
})

it('keeps zero-cost output if cleanup fails and refuses duplicate admission before expiry cleanup', async () => {
  f.context = standaloneTeam()
  f.failure = 'cleanup'
  f.runtime.mockResolvedValueOnce({ ...savedOutput, executionTime: 0 })
  expect((await executeFunctionRequest(standalone)).body.output.result).toEqual(savedOutput.result)
  expect(await recoverFunctionRequest(standalone)).toBeNull()
  f.tables.idempotency_key[0].createdAt = new Date(0)
  expect((await executeFunctionRequest(standalone)).statusCode).toBe(500)
  expect(f.runtime).toHaveBeenCalledOnce()
  expect(f.receiptWrite).not.toHaveBeenCalled()
  expect(await cleanupExpiredIdempotencyKeys()).toBe(1)
})

it.each([undefined, 'workflow', 'copilot'])(
  'retries active threshold payment after accrual (%s)',
  async (executionId) => {
    f.context = { ...actorContext(), rates: { functionExecutionChargeUsd: 1 } }
    f.failure = 'payment'
    const payload = { ...standalone, executionId }
    if (executionId === 'copilot') {
      await admitCopilot()
      await expect(copilotRecord()).rejects.toThrow('payment failed')
    } else expect((await executeFunctionRequest(payload)).statusCode).toBe(executionId ? 200 : 500)
    const saved = () => f.tables.idempotency_key[0].result
    expect(saved()).toMatchObject({ accounted: true, settled: false })
    await recover()
    expect(saved().settled).toBe(true)
    if (executionId === 'copilot') expect(f.tables.user_stats[0].totalCopilotCalls).toBe(1)
    else {
      expect(await recoverFunctionRequest(payload)).toEqual(saved().response)
      expect(f.runtime).toHaveBeenCalledOnce()
    }
    expect(f.tables.user_stats[0].totalCost).toBe(15)
    expect(f.items.map((item) => item.amount)).toEqual([1000])
    expect(stripe.invoices.list).toHaveBeenLastCalledWith(periodQuery)
    expect(f.invoices.map((invoice) => invoice.status)).toEqual(['paid'])
  }
)

it.each(['cost', 'fingerprint', 'billingContext'])(
  'refuses a conflicting first measurement (%s)',
  async (field) => {
    f.context = standaloneTeam()
    f.receiptWrite.mockImplementationOnce((_, row) => {
      const [admission] = f.tables.idempotency_key
      admission.result.ownerId = 'another'
      f.tables.idempotency_key.push({ ...row, result: { ...row.result, [field]: null } })
    })
    expect((await executeFunctionRequest(standalone)).statusCode).toBe(500)
    expect(f.tables.idempotency_key[0].result.ownerId).toBe('another')
    expect(f.tables.idempotency_key[1].result[field]).toBeNull()
    expect(f.tables.organization_billing_ledger[0].totalCost).toBe('1')
    expect(f.runtime).toHaveBeenCalledOnce()
  }
)

it.each(['receipt rollback', 'receipt acknowledgement'])(
  'retries only the write on %s',
  async (failure) => {
    f.context = standaloneTeam()
    f.failure = failure
    f.runtime.mockResolvedValueOnce({ ...savedOutput, success: false, error: 'billable failure' })
    const result = await executeFunctionRequest(standalone)
    expect(result.body.error).toBe('billable failure')
    expect(await recoverFunctionRequest(standalone)).toEqual(result)
    expect(f.runtime).toHaveBeenCalledOnce()
    expect(f.receiptWrite).toHaveBeenCalledTimes(2)
    expect(f.tables.idempotency_key).toHaveLength(1)
    expect(f.tables.organization_billing_ledger[0].totalCost).toBe(3)
  }
)

it.each(['live ledger', 'original period', 'customer'])(
  'keeps the Function pending for a missing or mismatched %s',
  async (fault) => {
    f.context = standaloneTeam()
    f.runtime.mockImplementationOnce(async () => {
      await expectPendingCancellation()
      if (fault === 'live ledger') f.tables.organization_billing_ledger = []
      if (fault === 'original period') receipt().subscription.periodStart = new Date(0)
      if (fault === 'customer') receipt().subscription.stripeCustomerId = 'replacement'
      return savedOutput
    })
    expect((await executeFunctionRequest(standalone)).statusCode).toBe(500)
    expect(f.tables.idempotency_key[0].result).toMatchObject({ accounted: false, settled: false })
    expect(receipt().currentPeriodCost).toBe(1)
    await expect(canDelete()).rejects.toThrow('unfinished work')
  }
)

it.each([
  ['cold', null, ''],
  ['local', 0, ''],
  ['local', 2, ''],
  ['cold', 2, 'renew'],
  ['local', 2, 'stall'],
  ['cold', 2, 'stall'],
  ['warm', 2, 'stall'],
] as const)(
  'protects %s Functions across lock loss (charge %s, renewal %s)',
  async (mode, charge, failure) => {
    const calls = mode === 'warm' ? [fetchCall, { ...fetchCall, requestId: 'queued' }] : [fetchCall]
    await configureRuntime(mode)
    const release = deferred()
    const pause = vi.fn(() => release.promise)
    const run = vi.fn(async () => {
      if (mode !== 'cold') await pause()
      if (charge === null) throw new Error('Sandbox request failed')
      return 42
    })
    vi.stubGlobal('fetch', run)
    f.sandbox.mockResolvedValue({
      runCode: async () => ({ text: `__TG_RESULT__=${await run()}` }),
      kill: mode === 'cold' ? pause : vi.fn(),
      setTimeout: vi.fn(),
    })
    const finish = Date.now() + 8 * 86_400_000 // Beyond cleanup's seven-day cutoff.
    f.context.rates.functionExecutionChargeUsd = charge === 0 ? 0 : 0.25 / 86_400
    f.sync.mockResolvedValue(f.context.tier)
    try {
      const work = [executeFunctionRequest(fetchCall)]
      await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce(), { interval: 0 })
      if (calls[1]) {
        work.push(executeFunctionRequest(calls[1]))
        await vi.advanceTimersByTimeAsync(0)
        expect(f.sandbox).toHaveBeenCalledOnce()
      }
      expect(f.owners.size, 'live calls share one workload lock').toBe(1)
      const [[originalOwner, disconnect]] = f.owners
      vi.setSystemTime(Date.now() + 240_000)
      await expectPendingCancellation()
      await expect(canDelete()).rejects.toThrow('unfinished work')
      await vi.advanceTimersByTimeAsync(240_000)
      disconnect()
      await expect(canDelete()).rejects.toThrow('unfinished work')
      f.service.mockResolvedValue({ enabled: true, apiKey: 'mock', keepWarmTargetMs: 0 })
      const peerRun = vi.fn(async () => {
        expect(f.owners.size).toBe(1)
        expect(f.owners.has(originalOwner)).toBe(false)
        return {}
      })
      f.sandbox.mockResolvedValue({ runCode: peerRun, kill: vi.fn() })
      const peers = Array.from({ length: 20 }, (_, i) =>
        executeFunctionRequest({ ...standalone, requestId: String(i) })
      )
      for (const peer of await Promise.all(peers)) expect(peer.statusCode).toBe(200)
      expect(f.owners.size).toBe(0)
      f.failure = failure
      vi.setSystemTime(finish - 91_000)
      await vi.advanceTimersByTimeAsync(91_000)
      expect(f.owners.has(originalOwner)).toBe(!failure)
      if (failure === 'stall') expect(f.stalled).toHaveBeenCalledOnce()
      f.context = null
      expect(run).toHaveBeenCalledOnce()
      expect(f.start).toHaveBeenCalledTimes(peers.length + 1)
      // Reload the handler's dependencies as a separate bundle sharing only process state.
      vi.resetModules()
      const other = await import('@/lib/idempotency/cleanup')
      expect(other.cleanupExpiredIdempotencyKeys).not.toBe(cleanupExpiredIdempotencyKeys)
      f.tables.idempotency_key.push({
        namespace: 'function-admission',
        key: 'abandoned',
        createdAt: new Date(0),
        result: { ownerId: 'gone' },
      })
      expect(await other.cleanupExpiredIdempotencyKeys()).toBe(1)
      const starts = f.tables.idempotency_key.map((row) => Boolean(row.result.started))
      expect(starts).toEqual(mode === 'warm' ? [true, false] : [true])
      for (const call of calls) await expect(recoverFunctionRequest(call)).resolves.toBeNull()
      await expect(canDelete()).rejects.toThrow('unfinished work')
      release.resolve()
      const responses = await Promise.all(work)
      await vi.advanceTimersByTimeAsync(1000)
      expect(vi.getTimerCount()).toBe(0)
      expect(f.tables.idempotency_key).toHaveLength(charge === 0 ? 0 : calls.length)
      for (const [i, response] of responses.entries()) {
        expect(response.statusCode).toBe(charge === null ? 500 : 200)
        if (charge !== null) expect(response.body.output.result).toBe(42)
        expect(await recoverFunctionRequest(calls[i])).toEqual(charge ? response : null)
      }
      if (charge === null) {
        await expect(canDelete()).rejects.toThrow('unfinished work')
        vi.setSystemTime(Date.now() + 91_000)
      }
      expect(peerRun).toHaveBeenCalledTimes(peers.length)
      expect(run).toHaveBeenCalledTimes(calls.length)
      expect(f.receiptWrite).toHaveBeenCalledTimes(charge ? calls.length : 0)
      if (charge)
        for (const { result } of f.tables.idempotency_key)
          expect(result).toMatchObject({ cost: charge, accounted: true, settled: true })
      const total = 1 + (charge ?? 0) * calls.length
      expect(Number(f.tables.organization_billing_ledger[0].totalCost)).toBe(total)
      if (!charge) await cleanupExpiredIdempotencyKeys()
      expect(receipt()).toMatchObject({ currentPeriodCost: total, settled: true })
      await expect(canDelete()).resolves.toBeUndefined()
      expect(f.owners.size).toBe(0)
    } finally {
      release.resolve()
      vi.useRealTimers()
      vi.unstubAllGlobals()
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
      seedActorLedger()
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
    await expectPendingCancellation()
    if (team) {
      // Isolate the measured-result hold from the retained-period hold.
      receipt().settled = true
      await expect(canDelete()).rejects.toThrow('unfinished work')
      f.tables.idempotency_key[0].result.accounted = true
      await expect(canDelete()).rejects.toThrow('unfinished work')
      f.tables.idempotency_key[0].result.settled = true
      await expect(canDelete()).resolves.toBeUndefined()
      f.tables.idempotency_key[0].result.settled = false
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
    f.tables.permissions[0].permissionType = 'read'
    const retryBody = tool.request.body!({
      ...params,
      _context: { ...params._context, requestId },
    }) as Record<string, unknown>
    expect((await post({ ...retryBody, code: 'different' })).status).toBe(409)
    f.actor = 'other'
    expect((await post({ ...retryBody, userId: 'actor' })).status).toBe(404)
    f.actor = 'actor'
    const otherScope = workflowId ? { workflowId: 'other' } : { workspaceId: 'other' }
    expect((await post({ ...retryBody, ...otherScope })).status).toBe(404)
    if (workflowId)
      expect(
        (await post({ ...retryBody, workflowId: undefined, workspaceId: 'workspace' })).status
      ).toBe(404)
    expect((await post({ ...retryBody, requestId: 'unknown' })).status).toBe(404)
    await expectDenied(await post(retryBody))
    expect((await post(body)).status).toBe(workflowId ? 404 : 403)
    expect(f.tables.idempotency_key[0].result.accounted).toBe(false)
    f.failure = 'payment'
    if (workflowId) expect((await recover()).status).toBe(200)
    else {
      f.tables.permissions[0].permissionType = 'write'
      expect((await post(retryBody)).status).toBe(500)
    }
    expect(f.tables.idempotency_key[0].result).toMatchObject({ accounted: true, settled: false })
    expect(receipt().currentPeriodCost).toBe(13.4)
    if (workflowId) {
      await Promise.all([recover(), recover()])
      expect(f.tables.idempotency_key[0].result.settled).toBe(true)
      expect(receipt().settled).toBe(true)
      await expectDenied(await post(retryBody))
      f.tables.permissions[0].permissionType = 'write'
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
    f.tables.permissions = []
    await expectDenied(await post(retryBody))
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
    workflowLog(context, 0.25, payment ? new Date() : null)
    f.tables.member = [{ organizationId: 'team', userId: 'actor', role: 'admin' }]
    f.tables.workspace.push({
      id: 'ws',
      billingOwnerType: 'organization',
      billingOwnerOrganizationId: 'team',
    })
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
        await expectPendingCancellation()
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
      f.tables.member = []
      vi.mocked(checkInternalAuth).mockImplementationOnce(auth.checkInternalAuth)
      const [retry] = await Promise.all([replay(), recover()])
      await expectDenied(retry)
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
