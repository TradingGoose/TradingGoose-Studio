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
import {
  type BillingTierRecord,
  getSubscriptionBillingScope,
  type SubscriptionWithTier,
} from '@/lib/billing/tiers'
import {
  accrueUserUsageCost,
  assertSubscriptionWorkSettled,
  checkAndBillOverageThreshold,
  getSubscriptionUsagePeriods,
  snapshotSubscriptionUsage,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { resolveExecutionBillingContext } from '@/lib/billing/workspace-billing'
import { executionLogger } from '@/lib/logs/execution/logger'
import { dispatchWorkflowPauseNotifications } from '@/lib/workflows/human-in-the-loop/notifications'
import { POST as functionPost } from '@/app/api/function/execute/route'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { saveExecutionContext } from '@/executor/checkpoint'
import { FunctionBlockHandler } from '@/executor/handlers/function/function-handler'
import { handleInvoiceFinalized } from './invoices'
import { handleStripeSubscriptionDeleted, lockOrganizationBillingAccount } from './subscription'

const f = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  invoices: [] as any[],
  lines: vi.fn(),
  items: [] as any[],
  failure: '',
  method: null as any,
  customerMethod: 'pm_customer',
  calls: [] as string[],
  retrieve: vi.fn(),
  restore: vi.fn(),
  sync: vi.fn(),
  runtime: vi.fn(),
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
    expect.soft(query.sql).toContain("->>'periodStart' is not distinct from $2 and ")
    expect.soft(query.sql).toContain("->'tier'->>'usageScope' = $3")
    const sub = row.executionData.billing.context.subscription
    if (
      query.params[0] == null ||
      sub?.stripeSubscriptionId !== query.params[0] ||
      sub.tier.usageScope !== query.params[2] ||
      (sub.periodStart ? new Date(sub.periodStart).toISOString() : null) !== query.params[1]
    )
      return false
    return true
  }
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
  const terms = [...query.sql.matchAll(/"(\w+)"\."(\w+)" = \$(\d+)/g)]
  return terms.every(([, , field, n]) => row[camel(field)] === query.params[Number(n) - 1])
}
function project(row: any, fields?: Record<string, any>) {
  if (!fields) return structuredClone(row)
  const expressions: Record<string, unknown> = {
    workspacePermission: row.workspacePermission,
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
          if (rows.some((r) => r.userId === row.userId)) {
            if (ignore) return []
            throw new Error('Duplicate key')
          }
          const stored = JSON.parse(JSON.stringify(row))
          rows.push({
            currentPeriodCost: '0',
            currentPeriodCopilotCost: '0',
            totalCost: '0',
            ...stored,
          })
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
  }
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await vi.importActual('@tradinggoose/db/schema')),
  db: {
    ...connection(),
    transaction: async (write: any) => {
      const before = structuredClone(f.tables)
      try {
        return await write(connection())
      } catch (error) {
        f.tables = before
        throw error
      }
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
vi.mock('@/lib/yjs/server/entity-loaders', () => ({
  readEntityListMembersFromDb: async () => [{ id: 'notify', name: 'Notify' }],
}))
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
vi.mock('@/lib/billing/calculations/usage-monitor', () => ({
  checkServerSideUsageLimits: async () => ({ isExceeded: false }),
}))
vi.mock('@/app/api/monitors/reconcile', () => ({ notifyMonitorsReconcile: async () => {} }))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => true,
  getResolvedBillingSettings: async () => {
    fail('settings')
    return { overageThresholdDollars: 10 }
  },
}))
vi.mock('@/lib/billing/core/subscription', async (original) => ({
  ...(await original<object>()),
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
  stripeMonthlyPriceId: 'price_tier',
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
  } as SubscriptionWithTier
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
    workspaceId: null,
    rates: { workflowExecutionChargeUsd: 0, functionExecutionChargeUsd: 0 },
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
  f.runtime.mockReset().mockResolvedValue(savedOutput)
  f.method = 'pm_subscription'
  f.invoices = []
  f.items = []
  f.calls = []
  f.tables = {
    subscription: [original()],
    system_billing_tier: [tier],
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
    workflow_execution_logs: [],
    workspace: [{ id: 'workspace', billingOwnerType: 'user' }],
    permissions: [
      { userId: 'actor', entityType: 'workspace', entityId: 'workspace', permissionType: 'write' },
    ],
    workflow: [],
    organization: [{ id: 'team', stripeCustomerId: 'cus' }],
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
  f.tables.system_billing_tier = [sub.tier]
  f.tables.organization_billing_ledger.push({
    organizationId: 'team',
    currentPeriodCost: balance,
    currentPeriodCopilotCost: '0',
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
it.each([0, 2])('bills late team cost %s once', async (cost) => {
  const context = teamContext()
  await cancel()
  expect(receipt().settled).toBe(true)
  await accrueUserUsageCost({
    userId: 'actor',
    cost,
    billingContext: context,
    reason: 'completion',
  })
  expect(receipt()).toMatchObject({ settled: true, currentPeriodCost: 1 + cost })
  expect(f.invoices).toEqual([])
  expect(f.items).toEqual([])
})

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
    {
      organizationId: 'team',
      userId: 'guest',
      currentPeriodCost: '13',
      currentPeriodCopilotCost: '0',
    },
    {
      organizationId: 'team',
      userId: 'former',
      currentPeriodCost: '5',
      currentPeriodCopilotCost: '0',
    }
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
      ? () => checkAndBillOverageThreshold({ userId: 'actor', billingContext })
      : cancel
    const manual = method === 'send_invoice'
    if (manual) f.retrieve.mockResolvedValueOnce(sendInvoice)
    f.failure = 'finalize acknowledgement'
    if (threshold) await settle()
    else await expect(settle()).rejects.toThrow('finalize acknowledgement')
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
      if (threshold) await settle()
      else await expect(settle()).rejects.toThrow('payment failed')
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
  ['void', true, 0],
  ['void', false, 0],
  ['void', true, 2],
  ['void', false, 2],
  ['uncollectible', true, 2],
  ['uncollectible', false, 2],
  ['uncollectible', false, 0],
] as const)(
  'counts manual invoice status %s once (acknowledged=%s, late usage=%s)',
  async (status, acknowledged, cost) => {
    f.retrieve.mockResolvedValue(sendInvoice)
    if (acknowledged) await cancel()
    else {
      f.failure = 'finalize acknowledgement'
      await expect(cancel()).rejects.toThrow('finalize acknowledgement')
    }
    expect(f.invoices[0].status).toBe('open')
    f.invoices[0].status = status
    const original = structuredClone(f.invoices[0])
    if (cost) {
      await db.transaction((tx) =>
        accrueUserUsageCost(
          {
            userId: 'actor',
            billingContext: {
              ...actorContext(),
              subscription: receipt().subscription,
            },
            cost,
            reason: 'late',
          },
          tx
        )
      )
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

const poolIncreases = [
  { seats: 2, allowance: 5 },
  { seats: 3, allowance: 5 },
  { seats: 1, allowance: 20 },
]
it.each(
  ['open', 'void', 'paid'].flatMap((status) => poolIncreases.map((pool) => ({ status, ...pool })))
)(
  'retains a recovered $status threshold invoice after increasing to $seats seats with $allowance allowance',
  async ({ status, seats, allowance }) => {
    const billingContext = teamContext('pooled', '15')
    const manual = status !== 'paid'
    if (manual) f.retrieve.mockResolvedValue(sendInvoice)
    f.failure = manual ? 'finalize acknowledgement' : 'payment acknowledgement'
    await checkAndBillOverageThreshold({ userId: 'actor', billingContext })
    expect(f.tables.organization_billing_ledger[0].billedOverageThisPeriod).toBe('0')
    if (status === 'void') f.invoices[0].status = 'void'
    const original = structuredClone(f.invoices[0])
    f.tables.subscription[0].seats = seats
    f.tables.system_billing_tier[0].includedUsageLimitUsd = String(allowance)
    await cancel()
    const recovered = { settled: true, invoiceId: 'in_0', billedOverage: 10 }
    expect.soft(receipt()).toMatchObject(recovered)
    const accrue = (cost: number) =>
      accrueUserUsageCost({ userId: 'actor', billingContext, cost, reason: 'late' })
    await accrue(1)
    await cancel()
    expect(receipt()).toMatchObject(recovered)
    expect(f.invoices).toEqual([original])
    await accrue(seats * allowance + 12.004 - receipt().currentPeriodCost)
    await cancel()
    expect(receipt()).toMatchObject({ settled: true, invoiceId: 'in_1' })
    expect(receipt().billedOverage).toBeCloseTo(12.004, 5)
    expect(f.invoices[0]).toEqual(original)
    expect(f.items.map((item) => item.amount)).toEqual([1000, 200])
    expect(f.calls.filter((call) => call === 'pay')).toHaveLength(manual ? 0 : 2)
  }
)

it.each(['0', '5', '15'])(
  'closes zero recalculated overage without inventing an invoice at $%s usage',
  async (cost) => {
    teamContext('pooled', cost)
    f.tables.subscription[0].seats = 3
    await cancel()
    expect(stripe.invoices.list).toHaveBeenCalledTimes(cost === '0' ? 0 : 1)
    expect(f.retrieve).not.toHaveBeenCalled()
    expect(receipt()).toMatchObject({ settled: true, billedOverage: 0 })
    expect(receipt().invoiceId).toBeUndefined()
    expect(f.invoices).toEqual([])
  }
)

it.each(
  ['open', 'void', 'uncollectible'].flatMap((status) =>
    poolIncreases.map((pool) => ({ status, ...pool }))
  )
)(
  'keeps an unpaid $status automatic invoice unresolved after increasing to $seats seats with $allowance allowance',
  async ({ status, seats, allowance }) => {
    const billingContext = teamContext('pooled', '15')
    f.failure = 'payment'
    await checkAndBillOverageThreshold({ userId: 'actor', billingContext })
    expect(f.tables.organization_billing_ledger[0].billedOverageThisPeriod).toBe('0')
    f.tables.subscription[0].seats = seats
    f.tables.system_billing_tier[0].includedUsageLimitUsd = String(allowance)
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
  const check = () => checkAndBillOverageThreshold({ userId: 'actor', billingContext })
  f.retrieve.mockResolvedValueOnce(sendInvoice)
  f.failure = 'finalize acknowledgement'
  await check()
  expect(f.tables.organization_billing_ledger[0].billedOverageThisPeriod).toBe('0')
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
        currentPeriodCopilotCost: '0',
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

it('cannot switch the admitted personal payer or Customer before recording', async () => {
  const context = actorContext()
  for (const billingContext of [
    { ...context, billingUserId: 'other' },
    { ...context, subscription: { ...context.subscription, stripeCustomerId: 'other' } },
  ])
    await expect(
      accrueUserUsageCost({ userId: 'actor', cost: 7, billingContext, reason: 'model' })
    ).rejects.toThrow(/Invalid admitted billing owner|no settlement receipt/)
  expect(f.tables.user_stats[0].totalCost).toBe('13')
  expect(f.invoices).toEqual([])
})

it('rejects a missing live ledger and a mismatched retained Customer', async () => {
  const billingContext = teamContext()
  await cancel()
  f.tables.organization_billing_ledger = []
  const accrue = () =>
    accrueUserUsageCost({ userId: 'actor', cost: 7, billingContext, reason: 'model' })
  await expect(accrue()).rejects.toThrow('billing ledger is missing')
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
    await assertSubscriptionWorkSettled({ ...sub, tier: { ...sub.tier, usageScope: 'pooled' } }, db)
  }
)

it('settles the outstanding workflow delta once at close only after execution ends', async () => {
  workflowLog(actorContext(), 1)
  f.tables.workflow_execution_logs[0].executionData.billing.accountedCost = 0
  await expect(cancel()).rejects.toThrow('unaccounted usage')
  expect(receipt().settled).toBe(false)
  f.tables.workflow_execution_logs[0].endedAt = new Date()
  await cancel()
  await cancel()
  expect(receipt()).toMatchObject({ settled: true, currentPeriodCost: 14, billedOverage: 9 })
  expect(f.tables.workflow_execution_logs[0].executionData.billing.accountedCost).toBe(1)
  expect(f.items.map((item) => item.amount)).toEqual([900])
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

const line = (
  subscription: string,
  proration = false,
  start = 1769904000,
  price = 'price_tier'
) => ({
  pricing: { price_details: { price } },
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
        customer: 'cus',
        parent: { subscription_details: { subscription: 'sub_old' } },
        billing_reason,
        lines: { data, has_more },
      },
    },
  } as any)

it.each(['mixed', 'later page', 'initial', 'manual', 'unrelated'])(
  'selects the original recurring invoice period: %s',
  async (kind) => {
    // The cancellation has already reached the native row before this closing invoice.
    f.tables.subscription[0].status = 'canceled'
    await db.transaction((tx) => snapshotSubscriptionUsage(original(), tx))
    const lines = [
      line('sub_old', true, 1768000000),
      line('sub_other'),
      line('sub_old', false, kind === 'unrelated' ? 1769904000 : 1768000000, 'price_addon'),
    ]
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

it.each([
  ['live', 'start'],
  ['retained', 'start'],
  ['live', 'read'],
  ['retained', 'read'],
  ['duplicate model', 'start'],
  ['duplicate model', 'read'],
  ['workflow retry', 'start'],
  ['workflow retry', 'read'],
])(
  'handles %s usage when collection fails at transaction %s without double billing',
  async (source, failure) => {
    const duplicate = source === 'duplicate model'
    const workflow = source === 'workflow retry'
    const scope = {
      actorUserId: 'actor',
      runId: 'attempt',
      model: 'model',
      purpose: duplicate ? 'copilot' : 'embedding',
      claimUsage: duplicate
        ? vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
        : undefined,
      funding: 'account',
      billingContext: teamContext('pooled', '13'),
    } as const
    if (source !== 'live') await cancel()
    if (workflow) workflowLog(scope.billingContext, 2, new Date())
    const settle = () =>
      workflow
        ? executionLogger.settleWorkflowExecutionUsage('parent')
        : recordModelUsage(scope, {}, { total: 2 })
    if (workflow || duplicate) {
      f.failure = 'retrieve'
      await expect(settle()).rejects.toThrow('retrieve failed')
    }
    const accrue = db.transaction
    const error = new Error('collection transaction failed')
    const transactions = vi
      .spyOn(db, 'transaction')
      .mockImplementationOnce(accrue)
      .mockImplementationOnce(async (collect) => {
        if (failure === 'start') throw error
        return accrue((tx) => {
          vi.spyOn(tx, 'select').mockImplementationOnce(() => {
            throw error
          })
          return collect(tx)
        })
      })
    try {
      const result = settle()
      if (source !== 'live') await expect(result).rejects.toBe(error)
      else await expect(result).resolves.toEqual({ total: 2 })
      expect(transactions).toHaveBeenCalledTimes(2)
      expect(f.tables.organization_billing_ledger[0].totalCost).toBe(15)
    } finally {
      transactions.mockRestore()
    }
    if (source === 'live') {
      f.failure = 'settings'
      await checkAndBillOverageThreshold({ userId: 'actor', billingContext: scope.billingContext })
      expect(f.failure).toBe('')
      expect(f.tables.organization_billing_ledger[0].currentPeriodCost).toBe(15)
      expect(f.invoices).toEqual([])
      return
    }
    expect(receipt()).toMatchObject({ currentPeriodCost: 15, billedOverage: 8, settled: false })
    const retry = source === 'retained' ? cancel : settle
    await retry()
    await retry()
    if (workflow)
      expect(f.tables.workflow_execution_logs[0].executionData.billing.accountedCost).toBe(2)
    expect(f.tables.organization_billing_ledger[0].totalCost).toBe(15)
    expect(receipt()).toMatchObject({ currentPeriodCost: 15, billedOverage: 10, settled: true })
    expect(f.items.map((item) => item.amount)).toEqual([800, 200])
  }
)

it('collects a retained charge independently of live threshold settings', async () => {
  await cancel()
  f.failure = 'settings'
  await accrueUserUsageCost({
    userId: 'actor',
    cost: 2,
    billingContext: actorContext() as any,
    reason: 'late-admitted-usage',
  })
  expect(receipt()).toMatchObject({ currentPeriodCost: 15, billedOverage: 10, settled: true })
  expect(f.items.map((item) => item.amount)).toEqual([800, 200])
})

it('propagates failed final payment for a late charge after successful cancellation, then reuses its invoice on cancellation retry', async () => {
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
  await cancel()
  await cancel()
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
