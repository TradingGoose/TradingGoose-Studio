/** @vitest-environment node */
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync } from 'node:fs'
import { db } from '@tradinggoose/db'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { organization, testUtils } from 'better-auth/plugins'
import { getTableName, SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkServerSideUsageLimits } from '@/lib/billing/calculations/usage-monitor'
import { updateOrganizationUsageLimit } from '@/lib/billing/core/organization'
import {
  getActiveSubscriptionForReference,
  getPersonalBillingSnapshot,
} from '@/lib/billing/core/subscription'
import {
  getUserUsageData,
  getUserUsageLimitInfo,
  updateUserUsageLimit,
} from '@/lib/billing/core/usage'
import { getSettlementAmounts } from '@/lib/billing/threshold-billing'
import { getSubscriptionUsageAllowanceUsd } from '@/lib/billing/tiers'
import {
  accrueUserUsageCost,
  checkAndBillOverageThreshold,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import {
  getOrganizationSeatInfo,
  validateSeatAvailability,
} from '@/lib/billing/validation/seat-management'
import { resolveWorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import {
  dispatchNextPendingExecution,
  enqueuePendingExecution,
} from '@/lib/execution/pending-execution'
import { executeFunctionRequest } from '@/lib/function/execution'
import { enqueueDocumentProcessingJobs } from '@/lib/knowledge/documents/service'
import { executionLogger } from '@/lib/logs/execution/logger'
import { requireOrganizationSsoEnabled } from '@/lib/sso/management'
import { POST as authPost } from '@/app/api/auth/[...all]/route'
import { POST as portalRoute } from '@/app/api/billing/portal/route'
import { GET as getBilling } from '@/app/api/billing/route'
import { DELETE as deleteTeam, PUT as profileRoute } from '@/app/api/organizations/[id]/route'
import { PUT as updateSeats } from '@/app/api/organizations/[id]/seats/route'
import { GET as getUsage } from '@/app/api/usage/route'
import {
  executePendingExecution,
  executePendingExecutionRun,
} from '@/background/pending-execution-worker'

vi.mock('@/lib/environment', async (original) => ({ ...(await original<object>()), isProd: true }))

type Row = Record<string, any>
type Tables = Record<string, Row[]>
const f = vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  const initialState = () => ({
    stripeSubscriptions: [] as Stripe.Subscription[],
    currentSubscriptions: new Map<string, Stripe.Subscription>(),
    tail: Promise.resolve(),
    billingEnabled: true,
    threshold: 10,
    held: false,
    failCommit: false,
    finalInvoices: [] as Row[],
    finalItems: [] as Row[],
    failure: '',
    transactionOptions: [] as unknown[],
    events: [] as string[],
    queries: [] as { sql: string; params: unknown[] }[],
  })
  return {
    initialState,
    ...initialState(),
    tables: {} as Tables,
    getSession: vi.fn(),
    listSubscriptions: vi.fn(),
    afterLock: vi.fn(),
    afterCommit: vi.fn(),
    trigger: vi.fn(),
    embed: vi.fn(),
    pay: vi.fn(),
    render: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    renderFailure: vi.fn(async () => 'failure notice'),
    writes: vi.fn(),
    portal: vi.fn(),
    portalConfiguration: vi.fn(),
    mail: vi.fn(),
    native: vi.fn(),
    verify: vi.fn(),
    retrieve: vi.fn(),
    releaseSchedule: vi.fn(async () => {}),
    customerCreate: vi.fn(),
    customerSearch: vi.fn(),
    customerRetrieve: vi.fn(),
    price: vi.fn(),
    customerUpdate: vi.fn(),
    sessions: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn(), expire: vi.fn() },
  }
})
const camel = (name: string) =>
  name === 'display_name' ? 'name' : name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
const compile = (condition: SQL) => new PgDialect().sqlToQuery(condition)
function matching(table: string, condition: SQL | undefined, tables: Tables) {
  const rows = tables[table] ?? []
  if (!condition) return rows
  const query = compile(condition)
  f.queries.push(query)
  const matches = (row: Row, expression: string): boolean => {
    const marker = expression.match(/^"subscription"\."metadata"->>'(\w+)' is not null$/)
    if (marker) return row.metadata?.[marker[1]] != null
    if (expression.includes(' @? ')) {
      const receipts: Row[] = Object.values(row.metadata?.usageSettlements ?? {})
      const [first, id, path, shared] = query.params
      if (!path)
        return (
          row.stripeSubscriptionId === first ||
          receipts.some((r) => r.subscription.stripeSubscriptionId === first)
        )
      if (row.referenceType !== first || row.referenceId !== id) return false
      expect(query.sql).toContain(
        `("subscription"."metadata"->'usageSettlements')::jsonb @? $3::jsonpath`
      )
      const [, key, rank] =
        /^\$\.\*\.opening \? \(@\.sharedPeriod == (.+) && @\.rank > (\d+)\)$/.exec(String(path))!
      expect(query.sql).toContain(
        `or "subscription"."metadata"->'usageOpening'->>'sharedPeriod' = $4`
      )
      expect(shared).toBe(JSON.parse(key))
      return (
        row.metadata?.usageOpening?.sharedPeriod === shared ||
        receipts.some(
          ({ opening }) => opening?.sharedPeriod === shared && opening.rank > Number(rank)
        )
      )
    }
    // Evaluate the emitted boolean groups.
    for (const operator of [' or ', ' and ']) {
      let depth = 0
      for (let i = 0; i < expression.length; i++) {
        if (expression[i] === '(') depth++
        if (expression[i] === ')') depth--
        if (depth === 0 && expression.startsWith(operator, i)) {
          const left = matches(row, expression.slice(0, i))
          const right = matches(row, expression.slice(i + operator.length))
          return operator === ' or ' ? left || right : left && right
        }
      }
    }
    if (expression.startsWith('(')) return matches(row, expression.slice(1, -1))
    const zeroPrice = expression.match(
      /^coalesce\("system_billing_tier"\."((?:monthly|yearly)_price_usd)", '0'\)::numeric = 0$/
    )
    if (zeroPrice) return Number(row[camel(zeroPrice[1])] ?? 0) === 0
    if (expression.startsWith('exists (select 1 from "knowledge_base"')) {
      const [baseId, workspaceId] = query.params.slice(-2)
      return tables.knowledge_base.some(
        (base) => base.id === baseId && base.workspaceId === workspaceId
      )
    }
    const term = expression.match(/^"\w+"\."(\w+)" (=|<>|<=|in|is null|is not null)(.*)$/)
    if (!term) throw new Error(`Unsupported mock predicate: ${expression}`)
    const [, column, operator, parameters] = term
    const value = row[camel(column)]
    if (operator === 'is null') return value === null
    if (operator === 'is not null') return value !== null && value !== undefined
    const values = [...parameters.matchAll(/\$(\d+)/g)].map(([, n]) => query.params[Number(n) - 1])
    if (operator === '<=') return value <= new Date(values[0] as string)
    return operator === '<>' ? value !== values[0] : values.includes(value)
  }
  return rows.filter((row) => matches(row, query.sql))
}
function store(read: () => Tables, scope: string, waitForLock?: (id: string) => Promise<void>) {
  return {
    select: (fields?: Record<string, any>) => {
      let table = ''
      let condition: SQL | undefined
      let ordered = false
      let joined = false
      let limit: number | undefined
      const rows = () => {
        if (lifecycle.getStore() && scope === 'global')
          throw new Error('Global DB read while transaction held')
        if (f.failure === 'plans' && table === 'system_billing_tier')
          throw new Error('Plan read failed')
        if (f.failure === 'recipients' && table === 'member' && fields?.email) {
          throw new Error('Recipient query failed')
        }
        if (f.failure === 'locale' && table === 'settings') throw new Error('Locale query failed')
        let result = matching(table, condition, read())
        if (ordered) result.sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1))
        if (joined)
          result = result.map((row) => ({
            ...row,
            ...read().user.find((u) => u.id === row.userId),
          }))
        if (fields?.count instanceof SQL) return [{ count: result.length }]
        const project = (row: Row) =>
          fields
            ? Object.fromEntries(
                Object.entries(fields).map(([k, col]) => [k, row[camel(col.name)]])
              )
            : row
        return structuredClone(result.slice(0, limit).map(project))
      }
      const query = {
        from: (value: Parameters<typeof getTableName>[0]) => {
          table = getTableName(value)
          return query
        },
        orderBy: (column: { name: string }) => {
          ordered = table === 'subscription' && column.name === 'id'
          return query
        },
        leftJoin: () => query,
        innerJoin: () => {
          joined = true
          return query
        },
        where: (value: SQL) => {
          condition = value
          return query
        },
        limit: (value: number) => {
          limit = value
          return query
        },
        execute: async () => rows(),
        for: async (mode: string) => {
          if (table === 'workspace') expect(mode).toBe('key share')
          else if (table === 'user') expect(mode).toBe('no key update')
          else if (table === 'organization') expect(['update', 'no key update']).toContain(mode)
          else expect(mode).toBe('update')
          if (waitForLock) await waitForLock(matching(table, condition, read())[0]?.id)
          else expect(f.held).toBe(true)
          f.events.push(table === 'subscription' ? 'read-subscription' : 'read-canonical')
          const result = rows()
          if (table === 'subscription') await f.afterLock(result[0]?.id)
          return result
        },
        then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
      }
      return query
    },
    update: (value: Parameters<typeof getTableName>[0]) => ({
      set: (values: Row) => ({
        where: (condition: SQL) => {
          const write = () => {
            const table = getTableName(value)
            const rows = matching(table, condition, read())
            f.writes(scope, table, values)
            if (
              f.failure === 'usage' &&
              ['user_stats', 'organization_billing_ledger'].includes(table)
            ) {
              throw new Error('Usage update failed')
            }
            for (const row of rows) {
              const previous = { ...row }
              for (const [key, value] of Object.entries(values)) {
                if (!(value instanceof SQL)) {
                  row[key] = value
                  continue
                }
                const {
                  sql,
                  params: [arg, fieldName],
                } = compile(value)
                const field = [...sql.matchAll(/"(\w+)"/g)].at(-1)?.[1]
                if (key === 'metadata')
                  row[key] = { ...previous.metadata, ...JSON.parse(arg as string) }
                else if (sql.includes('::jsonb ->')) {
                  expect(sql).toBe(
                    'coalesce(($1::jsonb -> "organization_member_billing_ledger"."user_id" ->> $2::text)::numeric, 0)'
                  )
                  expect(fieldName).toBe(key)
                  row[key] = String(JSON.parse(arg as string)[row.userId]?.[key] ?? 0)
                } else if (sql.includes(' + '))
                  row[key] = Number(previous[key] ?? 0) + Number(arg ?? 1)
                else {
                  const source = previous[camel(field!)]
                  row[key] = sql.startsWith('greatest(0,')
                    ? Math.max(0, Number(source) - Number(arg))
                    : source
                }
              }
            }
            return rows
          }
          return {
            returning: async () => structuredClone(write()),
            then: (resolve: any, reject: any) =>
              Promise.resolve().then(write).then(resolve, reject),
          }
        },
      }),
    }),
    delete: (table: Parameters<typeof getTableName>[0]) => ({
      where: (filter: SQL) => {
        const name = getTableName(table)
        const tables = read()
        const rows = matching(name, filter, tables)
        tables[name] = tables[name].filter((row) => !rows.includes(row))
        if (name === 'organization')
          tables.member = tables.member.filter(
            (member) => !rows.some((row) => row.id === member.organizationId)
          )
        return { returning: () => rows }
      },
    }),
    insert: (table: Parameters<typeof getTableName>[0]) => {
      const name = getTableName(table)
      return {
        values: (row: Row) => ({
          then: (resolve: () => void) => {
            expect(name).toBe('pending_execution')
            read()[name].push({
              ...row,
              status: 'pending',
              nextAttemptAt: new Date(0),
              payload: JSON.parse(JSON.stringify(row.payload)),
            })
            resolve()
          },
          onConflictDoNothing: async () => {
            const rows = read()[name]
            if (name === 'subscription') {
              expect(row.id).toBe(`sub_default_${row.referenceId}`)
              if (!rows.some((sub) => sub.id === row.id)) rows.push(row)
              return
            }
            expect(['organization_billing_ledger', 'organization_member_billing_ledger']).toContain(
              name
            )
            const { organizationId, userId } = row
            if (!rows.some((r) => r.organizationId === organizationId && r.userId === userId))
              rows.push({ ...newLedger(), totalCost: '0', ...row })
          },
        }),
      }
    },
  }
}
function createBarrier() {
  let release!: () => void
  const promise = new Promise<void>((done) => {
    release = done
  })
  return { promise, release }
}
const lifecycle = new AsyncLocalStorage<boolean>()
async function lifecycleTransaction(write: (tx: any) => Promise<unknown>, options?: unknown) {
  f.transactionOptions.push(options)
  const previous = f.tail
  const { promise, release } = createBarrier()
  f.tail = promise
  await previous
  const wasHeld = f.held
  f.held = true
  const draft = structuredClone(f.tables)
  let result
  try {
    result = await lifecycle.run(true, write, {
      ...store(() => draft, 'transaction'),
      tables: draft,
      execute: async (statement: SQL) => {
        expect(compile(statement).sql).toMatch(/^select pg_advisory_xact_lock\(/)
      },
    })
    if (f.failCommit) throw new Error('Commit failed')
    Object.assign(f.tables, draft)
    f.events.push('commit')
  } catch (error) {
    f.events.push('rollback')
    throw error
  } finally {
    f.held = wasHeld
    release()
  }
  await f.afterCommit()
  return result
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: {
    ...store(() => f.tables, 'global'),
    transaction: lifecycleTransaction,
  },
  organizationAdmissionDb: {
    $client: { options: { max: 10 } },
    transaction: async (write: (tx: any) => Promise<unknown>) => {
      let locked = false
      let draft: Tables | undefined
      const read = () => (draft ??= structuredClone(f.tables))
      try {
        const result = await write({
          ...store(read, 'transaction'),
          get tables() {
            return read()
          },
          execute: async (statement: SQL) => {
            const query = compile(statement)
            expect(query.sql).toBe('select pg_try_advisory_xact_lock($1, hashtext($2)) as acquired')
            expect([1910620201, 1910620202]).toContain(query.params[0])
            expect(['user_123', 'org_123']).toContain(query.params[1])
            f.events.push('wait')
            if (f.held && !locked) return [{ acquired: false }]
            if (locked) expect(query.params[0]).toBe(1910620202)
            locked = f.held = true
            f.events.push('lock')
            return [{ acquired: true }]
          },
        })
        if (f.failCommit) throw new Error('Commit failed')
        if (draft) Object.assign(f.tables, draft)
        f.events.push('commit')
        return result
      } finally {
        if (locked) {
          f.held = false
          f.events.push('unlock')
        }
      }
    },
  },
}))
vi.mock('@/lib/auth/database', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory')
  return {
    authDatabase: memoryAdapter(f.tables),
    nativeAuthDatabase: (tx: { tables: Tables }) => memoryAdapter(tx.tables),
  }
})
vi.mock('@/lib/auth', () => ({
  getSession: f.getSession,
  authorizeUpgradeTier: (...args: Parameters<typeof authorizeUpgradeTier>) =>
    authorizeUpgradeTier(...args),
  auth: { handler: f.native },
  createProfileAuth: (tx: Parameters<typeof createProfileAuth>[0]) => createProfileAuth(tx),
  createOAuthAuth: vi.fn(),
  handleProfileWriteWithAuth: vi.fn(),
  handleStripeWebhookWithAuth: (request: Request) => actualWebhook(request),
}))
vi.mock('@/components/emails/render-email', () => ({
  getPlanWelcomeSubject: (name: string) => `${name} activated`,
  renderPlanWelcomeEmail: f.render,
  getEmailSubject: (type: string) => type,
  renderPaymentFailedEmail: f.renderFailure,
  renderUsageThresholdEmail: f.render,
  renderFreeTierUpgradeEmail: vi.fn(),
}))
vi.mock('@/lib/email/mailer', () => ({
  resolveEmailClients: async () => ({ resend: null, azureEmailClient: null }),
  sendEmail: f.mail,
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: f.error, info: f.info, warn: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: f.billingEnabled, stripeConfigured: true }),
  ADMIN_BILLING_UNAVAILABLE_ERROR: 'Unavailable',
  getResolvedBillingSettings: async () => ({
    billingEnabled: f.billingEnabled,
    overageThresholdDollars: f.threshold,
    usageWarningThresholdPercent: 80,
    workflowExecutionChargeUsd: 1,
    functionExecutionChargeUsd: 1,
  }),
  isBillingEnabledForRuntime: async () => f.billingEnabled,
  BILLING_DISABLED_ERROR: 'Disabled',
}))
vi.mock('@/lib/system-services/stripe-runtime', () => ({
  createStripeClientProxy: () => ({
    webhooks: { constructEventAsync: f.verify },
    subscriptions: { retrieve: f.retrieve, list: async () => ({ data: f.stripeSubscriptions }) },
    subscriptionSchedules: {
      retrieve: async () => ({ status: 'active' }),
      release: f.releaseSchedule,
    },
    billingPortal: { sessions: { create: f.portal } },
    customers: {
      create: f.customerCreate,
      search: f.customerSearch,
      retrieve: f.customerRetrieve,
      update: f.customerUpdate,
    },
    checkout: { sessions: f.sessions },
  }),
  hasStripeSecretKey: () => true,
  getStripeServiceConfig: () => ({ webhookSecret: 'whsec_mock' }),
}))
const updateInvoice = (id: string, patch: Row) =>
  Object.assign(f.finalInvoices.find((invoice) => invoice.id === id)!, patch)

vi.mock('@/lib/indicators/custom/operations', () => ({
  listCustomIndicatorRuntimeEntries: () => [],
}))
vi.mock('@/app/api/knowledge/utils', () => ({
  checkKnowledgeBaseAccess: async () => ({ hasAccess: true, knowledgeBase: { workspaceId: 'ws' } }),
}))
vi.mock('@/lib/yjs/server/revocation-fence', async (original) => ({
  ...(await original<object>()),
  lockWorkspaceWriteAccess: async () => true,
}))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({
  processDocument: async () => ({ chunks: [{ text: 'hello' }] }),
}))
vi.mock('@/lib/mastra/connections', () => ({
  resolveConfiguredModel: async () => ({
    providerId: 'openai',
    modelId: 'text-embedding-3-small',
    apiKey: 'mock',
  }),
}))
vi.mock('@/lib/mastra/pricing', () => ({ calculateNativeCost: async () => ({ total: 29 }) }))
vi.mock('ai', async (original) => ({ ...(await original<object>()), embedMany: f.embed }))

vi.mock('@/lib/trigger/settings', () => ({
  getTriggerExecutionState: async () => ({ mode: 'trigger' }),
}))
vi.mock('@trigger.dev/sdk', async (original) => ({
  ...(await original<object>()),
  tasks: {
    trigger: f.trigger,
    triggerAndWait: (_: string, { pendingExecutionId }: Row) =>
      executePendingExecutionRun({ pendingExecutionId, executionType: 'document' }).then(
        (output) => ({ ok: true, output }),
        (error) => ({ ok: false, error })
      ),
  },
  idempotencyKeys: { create: async (key: string) => key },
  runs: { list: async () => ({ data: [{ isCompleted: false }] }) },
}))

vi.mock('@/lib/billing/stripe-client', () => ({
  requireStripeClient: vi.fn(() => ({
    customers: { retrieve: f.customerRetrieve },
    prices: { retrieve: f.price },
    paymentMethods: { retrieve: async (id: string) => ({ card: { last4: id.slice(-4) } }) },
    paymentIntents: {
      retrieve: async (id: string) => ({ last_payment_error: { message: `Declined ${id}` } }),
    },
    charges: { retrieve: async (id: string) => ({ failure_message: `Failed ${id}` }) },
    subscriptions: {
      retrieve: f.retrieve,
      list: f.listSubscriptions,
      update: async (id: string, { items }: Row) => {
        const current = f.currentSubscriptions.get(id)!
        current.items.data[0].quantity = items[0].quantity
        return current
      },
    },
    invoices: {
      list: ({ customer, status, subscription }: Row) =>
        f.finalInvoices.filter(
          (i) =>
            i.customer === customer &&
            (!status || i.status === status) &&
            (!subscription || i.parent?.subscription_details.subscription === subscription)
        ),
      retrieve: async (id: string) => f.finalInvoices.find((invoice) => invoice.id === id),
      create: async (data: Row) => {
        const invoice = { id: `final_${f.finalInvoices.length}`, status: 'draft', ...data }
        f.finalInvoices.push(invoice)
        return invoice
      },
      listLineItems: async function* (id: string) {
        yield* f.finalItems.filter((item) => item.invoice === id)
      },
      finalizeInvoice: async (id: string, options: Row) =>
        updateInvoice(id, { ...options, status: 'open' }),
      update: updateInvoice,
      pay: f.pay,
    },
    invoiceItems: {
      create: async (data: Row) => {
        f.finalItems.push(data)
      },
    },
    checkout: { sessions: f.sessions },
  })),
}))
vi.mock('@/lib/billing/stripe-portal', () => ({
  createBillingManagementPortalSession: f.portal,
  ensurePlanChangePortalConfiguration: f.portalConfiguration,
}))
vi.mock('@/lib/env', async (original) => ({
  ...(await original<typeof import('@/lib/env')>()),
  env: process.env,
}))

// Import the actual configured native hook graph outside individual test deadlines.
const {
  auth: configuredAuth,
  authorizeUpgradeTier,
  createOAuthAuth,
  createProfileAuth,
  handleStripeWebhookWithAuth: actualWebhook,
} = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth')
const stripeObject = (value: Stripe.Event) => value.data.object as Stripe.Subscription
const stripeEvent = (type: Stripe.Event.Type, object: Row) =>
  ({ id: `event_${object.id}`, type, data: { object } }) as Stripe.Event
const event = (customer = 'cus_team', id = 'sub_stripe') =>
  stripeEvent('customer.subscription.created', {
    id,
    customer,
    status: 'active',
    cancel_at_period_end: false,
    metadata: { referenceId: ' org_123 ' },
    items: {
      data: [
        {
          id: 'item_tier',
          quantity: 5,
          price: { id: 'price_monthly', recurring: { interval: 'month' } },
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
        },
      ],
    },
  })
const payInvoice = (id: string) =>
  stripeEvent('invoice.payment_succeeded', updateInvoice(id, { status: 'paid' }))
const paidInvoice = (sub: Stripe.Subscription) =>
  stripeEvent('invoice.payment_succeeded', {
    customer: sub.customer,
    parent: { subscription_details: { subscription: sub.id } },
  })
const unpaidInvoice = (sub: Stripe.Subscription, status = 'open') => ({
  id: `in_${sub.id}_${status}`,
  parent: { subscription_details: { subscription: sub.id } },
  customer: sub.customer,
  status,
  amount_remaining: 100,
  attempt_count: 1,
})
const failedInvoice = (sub: Stripe.Subscription, attempt_count: number, details?: Row) => {
  const invoice = { ...unpaidInvoice(sub), attempt_count, ...details }
  if (!f.finalInvoices.some((i) => i.id === invoice.id))
    f.finalInvoices.push(structuredClone(invoice))
  return stripeEvent('invoice.payment_failed', invoice)
}

function updateEvent(created: Stripe.Event) {
  return { ...created, type: 'customer.subscription.updated' } as Stripe.Event
}
const deletionEvent = (created: Stripe.Event) =>
  stripeEvent('customer.subscription.deleted', { ...stripeObject(created), status: 'canceled' })

function expectNoWritesOrMail() {
  expect(f.writes).not.toHaveBeenCalled()
  expect(f.mail).not.toHaveBeenCalled()
}

const recipients = () => f.mail.mock.calls.map(([message]) => message.to)

function openPortal(organizationId?: string) {
  const body = JSON.stringify({ organizationId })
  return portalRoute(new Request('http://localhost/api/billing/portal', { method: 'POST', body }))
}

async function portal(customer: string) {
  f.portal.mockImplementationOnce(async () => {
    expect(f.held).toBe(true)
    return { url: 'https://billing.example/portal' }
  })
  expect((await openPortal('org_123')).status).toBe(200)
  expect(f.portal.mock.lastCall![1]).toMatchObject({ customer })
  expect(f.tables.organization[0].stripeCustomerId).toBe(customer)
  expect(f.tables.subscription.every((row) => row.stripeCustomerId === customer)).toBe(true)
}
function personal() {
  Object.assign(firstTier(), {
    id: 'tier_personal',
    displayName: 'Personal',
    ownerType: 'user',
    usageScope: 'individual',
    seatMode: 'fixed',
    seatCount: null,
    seatMaximum: null,
  })
  const value = event('cus_personal')
  const sub = stripeObject(value)
  sub.metadata.referenceId = 'user_123'
  sub.items.data[0].quantity = 1
  return value
}
function authRequest(path: string, body: string, extra?: Record<string, string>) {
  const headers = { 'content-type': 'application/json', ...extra }
  return authPost(
    new Request(`http://localhost:3000/api/auth/${path}`, { method: 'POST', headers, body })
  )
}
const upgradeBody = (customerType: Owner, seats?: number) => ({
  plan: firstTier().id,
  customerType,
  seats,
  referenceId: customerType === 'user' ? 'user_123' : 'org_123',
  successUrl: '/workspace',
  cancelUrl: '/workspace',
  disableRedirect: true,
})
async function nativeFixture(userId = 'owner-B') {
  const auth = betterAuth({
    ...configuredAuth.options,
    advanced: {
      ...configuredAuth.options.advanced,
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    database: memoryAdapter(f.tables),
    plugins: [
      ...configuredAuth.options.plugins.map((plugin) =>
        plugin.id === 'organization'
          ? organization({ ...plugin.options, organizationHooks: undefined })
          : plugin
      ),
      testUtils(),
    ],
    secret: 'mock-only-native-lifecycle-test-secret',
  })
  const { headers } = await (await auth.$context).test.login({ userId })
  f.getSession.mockImplementation((headers?: Headers) =>
    headers ? auth.api.getSession({ headers }) : { user: { id: userId } }
  )
  f.native.mockImplementation((request: Request) => auth.handler(request))
  async function deliver(value: Stripe.Event) {
    if (value.type.startsWith('customer.subscription.')) {
      const sub = stripeObject(value)
      f.currentSubscriptions.set(sub.id, structuredClone(sub))
    }
    const payload = JSON.stringify(value)
    const secret = f.failure === 'signature' ? 'whsec_other' : 'whsec_mock'
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret })
    return authRequest('stripe/webhook', payload, { 'stripe-signature': signature })
  }
  function request(body: Row, extra?: Record<string, string>, raw?: string) {
    return authRequest('subscription/upgrade', raw ?? JSON.stringify(body), {
      ...Object.fromEntries(headers),
      origin: 'http://localhost:3000',
      ...extra,
    })
  }
  return {
    auth,
    headers,
    request,
    upgrade: (customerType: Owner, seats?: number, overrides?: Row) =>
      request({ ...upgradeBody(customerType, seats), ...overrides }),
    deliver,
    async expectDelivery(value: Stripe.Event | Stripe.Event[], status = 200) {
      for (const item of Array.isArray(value) ? value : [value])
        expect((await deliver(item)).status).toBe(status)
    },
  }
}
const usageCosts = (currentPeriodCost: string, currentPeriodCopilotCost: string) => ({
  currentPeriodCost,
  currentPeriodCopilotCost,
})
const newLedger = (cost = '0', copilot = '0') => ({
  ...usageCosts(cost, copilot),
  billedOverageThisPeriod: '0',
})
const checkoutResponse = { id: 'checkout_native', url: 'https://checkout.stripe.test/session' }
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  vi.clearAllMocks()
  Object.assign(f, f.initialState())
  for (const name of Object.keys(f.tables)) delete f.tables[name]
  Object.assign(f.tables, {
    organization: [{ id: 'org_123', name: 'Team', stripeCustomerId: null, orgUsageLimit: null }],
    user: [
      { id: 'user_123', name: 'Personal owner', email: 'personal@example.test' },
      { id: 'owner-B', name: 'Current owner', email: 'b@example.test' },
      { id: 'member-C', name: 'Current member', email: 'c@example.test' },
      { id: 'departed-A', name: 'Departed owner', email: 'a@example.test' },
    ].map((user) => ({ ...user, stripeCustomerId: null })),
    member: [
      { id: 'mb', organizationId: 'org_123', userId: 'owner-B', role: 'owner' },
      { id: 'mc', organizationId: 'org_123', userId: 'member-C', role: 'member' },
    ],
    settings: ['user_123', 'owner-B', 'member-C'].map((userId) => ({
      userId,
      preferredLocale: 'en',
    })),
    invitation: [],
    subscription: [],
    pending_execution: [],
    organization_billing_ledger: [{ organizationId: 'org_123', ...newLedger('12', '2') }],
    organization_member_billing_ledger: [
      { organizationId: 'org_123', userId: 'member-C', ...usageCosts('7', '1') },
    ],
    user_stats: [
      { userId: 'user_123', ...newLedger('3', '1'), grantedOnboardingAllowanceUsd: '10' },
    ],
    system_billing_tier: [
      {
        id: 'tier_team',
        isDefault: false,
        displayName: 'Studio team',
        ownerType: 'organization',
        usageScope: 'pooled',
        status: 'active',
        isPublic: true,
        seatMode: 'adjustable',
        seatCount: 2,
        seatMaximum: 8,
        stripeMonthlyPriceId: 'price_monthly',
        stripeYearlyPriceId: 'price_yearly',
        monthlyPriceUsd: '49',
        yearlyPriceUsd: null,
        stripeProductId: null,
        includedUsageLimitUsd: '10',
      },
    ],
  })
  f.getSession.mockResolvedValue({ user: { id: 'owner-B' } })
  f.afterCommit.mockReset()
  f.pay.mockReset().mockImplementation(async (id: string) => {
    expect(f.finalInvoices).toContainEqual(
      expect.objectContaining({ id, status: 'open', auto_advance: true })
    )
    return updateInvoice(id, { status: 'paid', auto_advance: false })
  })
  f.listSubscriptions
    .mockReset()
    .mockImplementation(({ customer }: Row) =>
      f.stripeSubscriptions.filter((sub) => sub.customer === customer)
    )
  f.retrieve.mockReset().mockImplementation(async (id: string) => {
    const current = f.currentSubscriptions.get(id)
    if (!current) throw new Error(`Unconfigured provider subscription: ${id}`)
    return current
  })
  f.verify.mockImplementation(Stripe.webhooks.constructEventAsync.bind(Stripe.webhooks))
  f.render.mockReset().mockImplementation(async ({ planName }) => planName)
  f.portal.mockResolvedValue({ url: 'https://billing.example/portal' })
  f.mail.mockImplementation(async ({ subject }) => {
    if (subject !== 'payment-failed') {
      f.events.push(lifecycle.getStore() ? 'premature' : 'send')
      expect(
        f.tables.subscription.some((row) => row.metadata?.initializedStripeSubscriptionId)
      ).toBe(true)
    }
    return { success: f.failure !== 'transport' }
  })
  f.customerSearch.mockReset().mockResolvedValue({ data: [] })
  f.customerCreate.mockImplementation(async ({ metadata }: Row) => {
    if (Object.keys(metadata).length > 50) throw new Error('Stripe metadata limit exceeded')
    return { id: metadata.customerType === 'organization' ? 'cus_team' : 'cus_personal', metadata }
  })
  f.customerRetrieve.mockReset().mockImplementation(async (id: string) => ({ id, deleted: false }))
  f.customerUpdate.mockResolvedValue({ id: 'cus_team' })
  f.price.mockReset().mockResolvedValue({ active: true, recurring: { usage_type: 'licensed' } })
  f.sessions.expire.mockReset()
  f.sessions.list.mockReset().mockReturnValue([])
  f.sessions.create.mockReset().mockResolvedValue(checkoutResponse)
})

afterEach(() => vi.unstubAllEnvs())

describe('native subscription lifecycle', () => {
  it.each([null, 'cus_team'])(
    'N1 native team Checkout owns first Customer creation/reuse: %s',
    async (customerId) => {
      f.tables.organization[0].stripeCustomerId = customerId
      const { upgrade } = await nativeFixture()
      expect((await upgrade('organization', 5)).status).toBe(200)
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
      expect(f.customerCreate).toHaveBeenCalledTimes(customerId ? 0 : 1)
      expect(f.tables.subscription).toHaveLength(1)
      expect(contract()).toMatchObject({
        referenceId: 'org_123',
        stripeCustomerId: 'cus_team',
        seats: 5,
      })
      const [params, options] = f.sessions.create.mock.lastCall!
      expect(options).toBeUndefined()
      expect(params).toMatchObject({
        customer: 'cus_team',
        payment_method_collection: 'always',
        line_items: [{ price: 'price_monthly', quantity: 5 }],
      })
      expectNoWritesOrMail()
      expect(f.portalConfiguration).not.toHaveBeenCalled()
      await portal('cus_team')
    }
  )

  it('requires a matching team subject and a persisted grant for private Checkout', async () => {
    const { upgrade } = await nativeFixture()
    firstTier().isPublic = false
    f.tables.private_tier_access = []
    expect((await upgrade('organization', 5)).status).toBe(403)
    f.tables.private_tier_access.push({ userId: 'owner-B', billingTierId: 'tier_team' })
    expect((await upgrade('organization', 5, { referenceId: 'user_123' })).status).toBe(403)
    expect(f.sessions.create).not.toHaveBeenCalled()
    expect(f.events).toEqual([])
    expect((await upgrade('organization', 5)).status).toBe(200)
    expect(f.sessions.create).toHaveBeenCalledOnce()
  })

  it.each(['user', 'organization'] as const)(
    'only clears a confirmed stale %s portal mapping and preserves a racing replacement',
    async (owner) => {
      const team = owner === 'organization'
      const record = f.tables[owner][0]
      const open = () => openPortal(team ? record.id : undefined)
      record.stripeCustomerId = 'cus_stale'
      await nativeFixture(team ? 'owner-B' : record.id)
      f.customerRetrieve.mockRejectedValueOnce(new Error('unavailable'))
      expect((await open()).status).toBe(500)
      expect(record.stripeCustomerId).toBe('cus_stale')
      f.customerRetrieve.mockResolvedValueOnce({ deleted: true })
      expect((await open()).status).toBe(404)
      expect(record.stripeCustomerId).toBeNull()
      record.stripeCustomerId = 'cus_stale'
      f.customerRetrieve.mockImplementationOnce(async () => {
        record.stripeCustomerId = 'cus_replacement'
        throw Object.assign(new Error(), { code: 'resource_missing' })
      })
      expect((await open()).status).toBe(200)
      expect(record.stripeCustomerId).toBe('cus_replacement')
      expect(f.customerRetrieve).toHaveBeenLastCalledWith('cus_replacement')
      expect(f.portal).toHaveBeenCalledOnce()
      expect(f.portal.mock.lastCall![1]).toMatchObject({ customer: 'cus_replacement' })
      expect(f.customerCreate).not.toHaveBeenCalled()
    }
  )

  it('verifies the current contract and portal before personal plan changes', async () => {
    const { native } = await paidContract('user')
    const change = (id?: string) => native.upgrade('user', 1, { annual: true, subscriptionId: id })
    expect((await change('sub_unrelated')).status).toBe(403)
    const current = contract()
    current.status = 'past_due'
    expect((await change()).status).toBe(409)
    current.status = 'active'
    current.stripeCustomerId = 'cus_other'
    expect((await change()).status).toBe(403)
    current.stripeCustomerId = 'cus_personal'
    f.portalConfiguration.mockRejectedValueOnce(new Error('unavailable'))
    const unavailable = await change()
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toEqual({ error: 'Stripe Billing Portal is unavailable' })
    expect(f.portal).not.toHaveBeenCalled()
    expect(f.sessions.create).not.toHaveBeenCalled()
  })

  it.each([null, 'cus_other'])(
    'rejects an active team contract with canonical Customer %s',
    async (customer) => {
      const { native, sub } = await paidContract()
      f.tables.organization[0].stripeCustomerId = customer
      const change = () => native.upgrade('organization', 2, { subscriptionId: sub.id })
      expect((await change()).status).toBe(403)
      contract().status = 'past_due'
      expect((await change()).status).toBe(409)
      expect(f.sessions.create).not.toHaveBeenCalled()
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.portalConfiguration).not.toHaveBeenCalled()
      expect(contract().seats).toBe(5)
    }
  )

  it('only locks an authenticated, authorized subject of an active tier', async () => {
    const { auth, request, upgrade } = await nativeFixture()
    const body = upgradeBody('organization', 2)
    expect((await request(body, { cookie: '' })).status).toBe(401)
    expect((await upgrade('user', 1)).status).toBe(403)
    Object.assign(firstTier(), { status: 'draft', ownerType: 'user' })
    expect((await request(body)).status).toBe(403)
    firstTier().status = 'active'
    expect((await upgrade('user', 1)).status).toBe(403)
    expect(f.events).toEqual([])
    Object.assign(firstTier(), { status: 'active', ownerType: 'organization' })
    expect((await request({ ...body, customerType: 'user' })).status).toBe(200)
    expect(f.events).toEqual(['wait', 'lock', 'commit', 'unlock'])
    f.native.mockImplementationOnce((req: Request) => {
      f.tables.member[0].role = 'admin'
      return auth.handler(req)
    })
    expect((await request(body)).status).toBe(403)
    expect(f.sessions.create).toHaveBeenCalledOnce()
  })

  it.each(['deleted', 'resource_missing'])(
    'recovers a %s personal Customer via native Checkout',
    async (state) => {
      personalPurchase(true)
      const owner = f.tables.user[0]
      owner.stripeCustomerId = 'cus_old'
      const { upgrade } = await nativeFixture(owner.id)
      const snapshot = structuredClone(contract())
      if (state === 'deleted') f.customerRetrieve.mockResolvedValueOnce({ deleted: true })
      else f.customerRetrieve.mockRejectedValueOnce(Object.assign(new Error(), { code: state }))
      expect((await upgrade('user')).status).toBe(200)
      expect(f.sessions.create.mock.lastCall![0].customer).toBe('cus_personal')
      expect(f.tables.user[0].stripeCustomerId).toBe('cus_personal')
      expect(contract()).toEqual(snapshot)
    }
  )

  it.each([
    ['deleted', 58, false],
    ['portal cleanup', 58, false],
    ['resource_missing', 58, false],
    ['resource_missing', 0, true],
    ['resource_missing', 58, true],
  ] as const)(
    'resubscribes a team after %s with $%i outstanding usage (delayed tier change: %s)',
    async (state, cost, changed) => {
      const { native, value, sub } = await paidContract()
      const key = usagePeriodKey(contract().metadata.usageSubscription)
      ledger('organization').currentPeriodCost = String(cost)
      const cancel = deletionEvent(structuredClone(value))
      if (changed) {
        addTier('next', 'next_price', { includedUsageLimitUsd: '1' })
        stripeObject(cancel).items.data[0].price.id = 'next_price'
      }
      f.currentSubscriptions.set(sub.id, stripeObject(cancel))
      const buy = () => native.upgrade('organization', 3, { subscriptionId: sub.id })
      if (state === 'portal cleanup') {
        f.customerRetrieve.mockResolvedValueOnce({ id: 'cus_team', deleted: true })
        expect((await openPortal('org_123')).status).toBe(404)
      }
      f.customerRetrieve.mockRejectedValueOnce(new Error('unavailable'))
      expect((await buy()).status).toBe(503)
      expect(f.tables.organization[0].stripeCustomerId).toBe(
        state === 'portal cleanup' ? null : 'cus_team'
      )
      if (state === 'portal cleanup') {
        f.customerRetrieve.mockResolvedValueOnce({ id: 'cus_team', deleted: true })
        expect((await native.upgrade('organization', 9)).status).toBe(409)
      }
      expect(f.sessions.create).not.toHaveBeenCalled()
      if (state === 'resource_missing')
        f.customerRetrieve.mockRejectedValueOnce(Object.assign(new Error(), { code: state }))
      else f.customerRetrieve.mockResolvedValueOnce({ id: 'cus_team', deleted: true })
      f.customerCreate.mockResolvedValueOnce({ id: 'cus_new' })
      expect((await buy()).status).toBe(200)
      expect(f.customerRetrieve).toHaveBeenLastCalledWith('cus_team')
      expect(f.sessions.create.mock.lastCall![0]).toMatchObject({
        customer: 'cus_new',
        line_items: [{ quantity: 3 }],
      })
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_new')
      expect(f.customerCreate).toHaveBeenCalledOnce()
      expect(contract().stripeCustomerId).toBe('cus_team')
      expect(f.portalConfiguration).not.toHaveBeenCalled()
      const next = event('cus_new', 'sub_new')
      const replacement = stripeObject(next)
      replacement.items.data[0].quantity = 3
      if (state === 'resource_missing') {
        await native.expectDelivery(cancel)
        expect(contract().metadata.usageSettlements[key]).toMatchObject({
          settled: true,
          currentPeriodCost: cost,
          subscription: { billingTierId: 'tier_team', stripeCustomerId: 'cus_team' },
        })
        await native.expectDelivery(cancel)
      }
      const completed = completion(replacement)
      await native.expectDelivery([completed, cancel, completed])
      expectNativeSubscription('organization', replacement)
      expect(contract().metadata.usageSettlements[key].subscription.stripeCustomerId).toBe(
        'cus_team'
      )
      expect(f.finalInvoices.map((invoice) => invoice.customer)).toEqual(cost ? ['cus_team'] : [])
      expect(invoiced()).toEqual(cost ? [800] : [])
      expect(ledger('organization').currentPeriodCost).toBe('0')
    }
  )

  it('opens replacement Checkout with the recovered Customer and preserves the old invoice', async () => {
    const { native, value, sub } = await creation('organization')
    sub.collection_method = 'send_invoice'
    await native.expectDelivery(value)
    ledger('organization').currentPeriodCost = '58'
    await native.expectDelivery(deletionEvent(value))
    expect(f.finalInvoices).toMatchObject([{ customer: 'cus_team', status: 'open' }])
    f.customerRetrieve.mockResolvedValueOnce({ deleted: true })
    expect((await openPortal('org_123')).status).toBe(404)
    f.customerSearch.mockResolvedValueOnce({ data: [{ id: 'cus_recovered' }] })
    expect((await native.upgrade('organization', 3)).status).toBe(200)
    expect(f.customerCreate).not.toHaveBeenCalled()
    expect(f.sessions.create.mock.lastCall![0].customer).toBe('cus_recovered')
    expect(f.tables.organization[0].stripeCustomerId).toBe('cus_recovered')
    expect(contract().stripeCustomerId).toBe('cus_team')
  })

  it.each(['checkout', 'update'] as const)(
    'honors issued seats after a range edit (%s first)',
    async (first) => {
      const { native, completed, created, sub } = await checkoutFixture('organization')
      firstTier().seatMaximum = 4
      const update = updateEvent(created)
      await native.expectDelivery(first === 'checkout' ? [completed, update] : [update, completed])
      expectNativeSubscription('organization', sub)
    }
  )

  it.each([
    'annual',
    'fixed annual',
    'adjustable',
    'fixed',
    'fixed after joins',
    'fixed to adjustable',
  ])('checks hosted capacity for %s changes', async (mode) => {
    const fixed = mode.startsWith('fixed')
    const change = !mode.endsWith('annual')
    const { native, value, sub } = await creation('organization')
    const item = sub.items.data[0]
    const tier = firstTier()
    const downsizing = mode === 'fixed to adjustable'
    if (fixed) {
      item.quantity = downsizing ? 100 : 5
      Object.assign(tier, { seatMode: 'fixed', seatCount: item.quantity })
    } else {
      tier.seatCount = 1
      item.quantity = 2
      f.tables.member.pop()
    }
    await native.expectDelivery(value)
    f.stripeSubscriptions = [sub]
    const next = {
      ...tier,
      id: 'next',
      seatMode: downsizing ? 'adjustable' : tier.seatMode,
      seatCount: downsizing ? 2 : fixed ? 3 : 1,
      seatMaximum: downsizing ? 50 : fixed ? null : 2,
      stripeMonthlyPriceId: 'next_price',
      stripeYearlyPriceId: 'next_yearly',
    }
    if (change) f.tables.system_billing_tier.push(next)
    const plan = change ? next.id : tier.id
    const upgrade = () => native.upgrade('organization', next.seatCount, { annual: !change, plan })
    if (!change) {
      firstTier().seatCount = fixed ? 3 : 4
    }
    expect((await upgrade()).status).toBe(200)
    const [confirmed] = f.portal.mock.calls[0][0].flow_data.subscription_update_confirm.items
    expect(confirmed.quantity).toBe(change ? next.seatCount : item.quantity)
    expect(f.sessions.create).not.toHaveBeenCalled()
    f.tables.invitation.push({ organizationId: 'org_123', status: 'pending' })
    const stale = structuredClone(updateEvent(value))
    item.quantity = confirmed.quantity
    item.price.id = confirmed.price
    if (downsizing) {
      next.seatMaximum = 2
      expect((await upgrade()).status).toBe(409)
      next.seatMaximum = 50
    } else if (fixed && change) {
      f.tables.invitation.push({ organizationId: 'org_123', status: 'pending' })
      expect((await upgrade()).status).toBe(409)
      next.seatCount = 4
      expect(contract()).toMatchObject({ seats: 5, billingTierId: tier.id })
      const joined = mode === 'fixed after joins'
      if (joined) {
        f.tables.invitation = []
        for (const userId of ['d', 'e'])
          f.tables.member.push({ userId, role: 'member', organizationId: 'org_123' })
      }
      const members = structuredClone(f.tables.member)
      ledger('organization').currentPeriodCost = '60'
      await native.expectDelivery([updateEvent(value), updateEvent(value)])
      f.retrieve.mockResolvedValueOnce(sub)
      await native.expectDelivery(stale)
      expect(await getOrganizationSeatInfo('org_123')).toMatchObject({
        currentSeats: 4,
        memberSeats: joined ? 4 : 2,
        pendingInvitations: joined ? 0 : 2,
        maxSeats: 3,
        availableSeats: 0,
      })
      expect(ledger('organization').currentPeriodCost).toBe('60')
      expect(f.tables.member).toEqual(members)
      expect(getSubscriptionUsageAllowanceUsd(contract().metadata.usageSubscription)).toBe(30)
      expect((await validateSeatAvailability('org_123')).canInvite).toBe(false)
      const interval = await native.upgrade('organization', 3, { plan, annual: true })
      expect(interval.status).toBe(200)
      expect(f.portal.mock.lastCall![0].flow_data.subscription_update_confirm.items).toEqual([
        { id: 'item_tier', price: 'next_yearly', quantity: 3 },
      ])
    }
    await native.expectDelivery(updateEvent(value))
    expect(contract()).toMatchObject({ seats: confirmed.quantity, billingTierId: plan })
    if (change && fixed && !downsizing) {
      await native.expectDelivery([deletionEvent(value), deletionEvent(value)])
      expect(invoiced()).toEqual([3000])
    }
  })

  it.each([
    [2, 5],
    [5, 3],
  ])('confirms an adjustable switch from %i to %i at destination limits', async (seats, chosen) => {
    const { native, value, sub } = await creation('organization')
    const increase = chosen > seats
    if (increase) firstTier().seatMaximum = 3
    sub.items.data[0].quantity = seats
    await native.expectDelivery(value)
    f.stripeSubscriptions = [sub]
    const next = addTier('next', 'price_next', {
      seatCount: increase ? 5 : 1,
      seatMaximum: increase ? 8 : 3,
    })
    const reserve = () => f.tables.invitation.push({ organizationId: 'org_123', status: 'pending' })
    if (!increase) reserve()
    const change = (quantity: number) => native.upgrade('organization', quantity, { plan: next.id })
    expect((await change(seats)).status).toBe(409)
    expect((await change(chosen)).status).toBe(200)
    expect(f.portal.mock.lastCall![0].flow_data.subscription_update_confirm.items).toEqual([
      { id: 'item_tier', price: 'price_next', quantity: chosen },
    ])
    if (!increase) {
      reserve()
      expect((await change(chosen)).status).toBe(409)
    }
    expect(f.portal).toHaveBeenCalledOnce()
    expect(contract()).toMatchObject({ seats, billingTierId: firstTier().id })
  })

  it('keeps the chosen quantity after occupancy falls back to the purchased seats', async () => {
    const { native, value, sub } = await creation('organization')
    sub.items.data[0].quantity = 2
    await native.expectDelivery(value)
    f.stripeSubscriptions = [sub]
    const next = addTier('next', 'price_next', {})
    const change = (seats: number) => native.upgrade('organization', seats, { plan: next.id })
    f.tables.invitation.push({ organizationId: 'org_123', status: 'pending' })
    expect((await change(2)).status).toBe(409)
    f.tables.invitation.pop()
    expect((await change(4)).status).toBe(200)
    expect(f.portal.mock.lastCall![0].flow_data.subscription_update_confirm.items).toEqual([
      { id: 'item_tier', price: 'price_next', quantity: 4 },
    ])
    expect(f.portal).toHaveBeenCalledOnce()
  })

  it('A5 serializes two owners through native Customer persistence and Checkout replacement', async () => {
    const open: Row[] = []
    f.sessions.list.mockImplementation(() => [...open])
    f.sessions.expire.mockImplementation(async (id) => {
      expect(f.held).toBe(true)
      expect(id).toBe(open[0].id)
      return { ...open.shift(), status: 'expired' }
    })
    f.sessions.create.mockImplementation(async (params) => {
      expect(open).toHaveLength(0)
      open.push({ ...params, id: `cs_${params.metadata.userId}`, status: 'open' })
      return checkoutResponse
    })
    f.tables.member.push({ ...f.tables.member[0], id: 'other-owner', userId: 'user_123' })
    const firstOwner = await nativeFixture()
    const secondOwner = await nativeFixture('user_123')
    const { promise: hold, release } = createBarrier()
    f.customerCreate.mockImplementation(async () => {
      expect(f.held).toBe(true)
      await hold
      return { id: 'cus_team' }
    })
    const locks = () => f.events.filter((e) => e === 'lock' || e === 'unlock')
    const first = firstOwner.upgrade('organization', 5)
    try {
      await vi.waitFor(() => expect(f.customerCreate).toHaveBeenCalledOnce())
      const second = secondOwner.upgrade('organization', 5)
      await vi.waitFor(() => expect(f.events.filter((e) => e === 'wait').length).toBeGreaterThan(1))
      expect(locks()).toEqual(['lock'])
      expect(f.tables.organization[0].stripeCustomerId).toBeNull()
      release()
      expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([200, 200])
      expect(locks()).toEqual(['lock', 'unlock', 'lock', 'unlock'])
      expect(f.customerCreate).toHaveBeenCalledOnce()
      expect(f.customerSearch).toHaveBeenCalledOnce()
      const purchases = f.sessions.create.mock.calls.map(([params]) => params)
      expect(purchases.map((p) => p.customer)).toEqual(['cus_team', 'cus_team'])
      expect(purchases.map((p) => p.metadata.userId)).toEqual(['owner-B', 'user_123'])
      expect(f.sessions.expire).toHaveBeenCalledExactlyOnceWith('cs_owner-B')
      expect(open).toMatchObject([{ id: 'cs_user_123' }])
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
    } finally {
      release()
      await first
    }
  })

  it.each(
    ['fixed', 'adjustable'].flatMap((mode) =>
      ['month', 'year'].flatMap((interval) =>
        ['pooled', 'individual'].map((scope) => [mode, interval, scope])
      )
    )
  )(
    'N2 native %s %s %s team creation uses configured tier and initializes only once',
    async (mode, interval, scope) => {
      Object.assign(firstTier(), {
        seatMode: mode,
        seatCount: mode === 'fixed' ? 5 : 2,
        usageScope: scope,
        status: 'archived',
        includedUsageLimitUsd: '0',
      })
      const { native, value, sub } = await creation('organization')
      sub.metadata = {
        referenceId: 'unrelated',
        referenceType: 'user',
        billingTierId: 'ignored',
        monthlyPrice: '9999',
        seats: '999',
      }
      sub.items.data[0].price.id = interval === 'month' ? 'price_monthly' : 'price_yearly'
      sub.items.data[0].price.recurring!.interval = interval as 'month' | 'year'
      await native.expectDelivery([value, value])
      expectNativeSubscription('organization', sub)
      expect(contract().billingInterval).toBe(interval)
      expect(getSubscriptionUsageAllowanceUsd(contract().metadata.usageSubscription)).toBe(0)
      expect(f.tables.organization[0].orgUsageLimit).toBeNull()
      expectLedgerReset('organization')
      expect(f.tables.organization_member_billing_ledger[0].currentPeriodCost).toBe('0')
      expect(recipients()).toEqual(welcomeRecipients('organization'))
      expect(writesTo('organization_billing_ledger')).toHaveLength(1)
      expect(
        f.writes.mock.calls.some(([, table]) => table === 'organization' || table === 'user')
      ).toBe(false)
    }
  )
  it.each(['price_monthly', 'price_yearly'])(
    'N3 native personal %s creation ignores enterprise metadata',
    async (priceId) => {
      const { native, value, sub } = await creation('user')
      sub.metadata = {}
      sub.items.data[0].price.id = priceId
      await native.expectDelivery(value)
      expectNativeSubscription('user', sub)
      expectPersonalBalance('0', '10')
      expect(f.mail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: 'personal@example.test', subject: 'Personal activated' })
      )
    }
  )
})

async function creation(owner: Owner) {
  const value = owner === 'user' ? personal() : event()
  f.tables.user[0].stripeCustomerId = 'cus_personal'
  f.tables.organization[0].stripeCustomerId = 'cus_team'
  const native = await nativeFixture(owner === 'user' ? 'user_123' : 'owner-B')
  return { native, value, sub: stripeObject(value) }
}

function expectNativeSubscription(owner: Owner, sub: Stripe.Subscription) {
  const item = sub.items.data[0]
  expect(f.tables.subscription).toHaveLength(1)
  expect(contract()).toMatchObject({
    referenceType: owner,
    referenceId: owner === 'user' ? 'user_123' : 'org_123',
    billingTierId: owner === 'user' ? 'tier_personal' : 'tier_team',
    stripeCustomerId: sub.customer,
    stripeSubscriptionId: sub.id,
    status: sub.status,
    seats: item.quantity,
    periodEnd: new Date(item.current_period_end * 1000),
  })
  expect(contract().metadata?.initializedStripeSubscriptionId).toBe(
    sub.status === 'incomplete' ? undefined : sub.id
  )
}

async function deferred(owner: Owner) {
  const { native, value, sub } = await creation(owner)
  sub.status = 'incomplete'
  const accounting = structuredClone({
    user_stats: f.tables.user_stats,
    organization_billing_ledger: f.tables.organization_billing_ledger,
    organization_member_billing_ledger: f.tables.organization_member_billing_ledger,
  })
  await native.expectDelivery([value, value])
  expectNativeSubscription(owner, sub)
  expect(f.tables).toMatchObject(accounting)
  expect(f.render).not.toHaveBeenCalled()
  expect(f.mail).not.toHaveBeenCalled()
  return { native, sub, accounting, updated: updateEvent(value) }
}

const owners = ['user', 'organization'] as const
const welcomeRecipients = (owner: Owner) =>
  owner === 'user' ? ['personal@example.test'] : ['b@example.test', 'c@example.test']
type Owner = (typeof owners)[number]
const ownerStatuses = (...statuses: Stripe.Subscription.Status[]) =>
  owners.flatMap((owner) => statuses.map((status) => ({ owner, status })))
type Activation = 'created' | 'checkout' | 'updated'
const ledgerTable = (owner: Owner) =>
  owner === 'user' ? 'user_stats' : 'organization_billing_ledger'
const firstTier = () => f.tables.system_billing_tier[0]
function addTier(id: string, stripeMonthlyPriceId: string | null, values: Row) {
  const tier = { ...firstTier(), id, stripeMonthlyPriceId, stripeYearlyPriceId: null, ...values }
  f.tables.system_billing_tier.push(tier)
  return tier
}
const contract = () => f.tables.subscription[0]
const ledger = (owner: Owner) => f.tables[ledgerTable(owner)][0]
function expectPersonalBalance(cost: string, grant: string | number) {
  expect(ledger('user').currentPeriodCost).toBe(cost)
  expect(ledger('user').grantedOnboardingAllowanceUsd).toBe(grant)
}
const personalContext = () => resolveWorkspaceBillingContext({ actorUserId: 'user_123' })
async function expectDefaultLimit(limit: number) {
  const usage = await checkServerSideUsageLimits({ userId: 'user_123' })
  expect(usage).toMatchObject({ isExceeded: false, limit })
}
const writesTo = (table: string) => f.writes.mock.calls.filter(([, target]) => target === table)
const expectSerializable = (count: number) =>
  expect(f.transactionOptions).toEqual(Array(count).fill({ isolationLevel: 'serializable' }))
function expectLedgerReset(owner: Owner) {
  const lastPeriodCost = owner === 'user' ? '3' : '12'
  expect(ledger(owner)).toMatchObject({ currentPeriodCost: '0', lastPeriodCost })
}

function expectUnchanged(before: Tables) {
  expect(f.tables).toEqual(before)
  expectNoWritesOrMail()
}

function changePeriod(sub: Stripe.Subscription, owner: Owner) {
  const item = sub.items.data[0]
  item.current_period_end += 100
  if (owner === 'organization') item.quantity = 6
}

async function activation(source: Activation, owner: Owner) {
  if (source === 'checkout') {
    const { native, completed, sub } = await checkoutFixture(owner)
    return { native, value: completed, sub }
  }
  if (source === 'updated') {
    const { native, sub, updated } = await deferred(owner)
    sub.status = 'active'
    changePeriod(sub, owner)
    return { native, value: updated, sub }
  }
  return creation(owner)
}

it('keeps receipts and rotated private tier codes out of personal billing', async () => {
  const { native, value, sub } = await creation('user')
  Object.assign(firstTier(), { isPublic: false, accessCode: 'private-before' })
  await native.expectDelivery(value)
  firstTier().accessCode = 'private-after'
  renew(sub.items.data[0])
  await native.expectDelivery(updateEvent(value))
  const { usageSubscription, usageSettlements } = contract().metadata
  expect(usageSubscription.tier.accessCode).toBe('private-after')
  expect(Object.keys(usageSettlements)).toHaveLength(1)

  const response = await getBilling(new NextRequest('http://localhost/api/billing?context=user'))
  expect(response.status).toBe(200)
  const payload = await response.json()
  expect(payload.data.tier).toMatchObject({ id: 'tier_personal', isPublic: false })
  expect(payload.data).not.toHaveProperty('metadata')
  expect(JSON.stringify(payload)).not.toMatch(/accessCode|private-before|private-after/)
})

describe('G/H/I native initialization rollback and once-only redelivery', () => {
  const failures = (source: Activation, owner: Owner, ...stages: string[]) =>
    stages.map((failure) => ({ source, owner, failure }))
  const retrieval = ['retrieve-client', 'retrieve-metadata', 'retrieve-client-precedence']
  it.each([
    ...(['created', 'updated'] as const).flatMap((source) =>
      owners.flatMap((owner) => failures(source, owner, 'plans', 'usage', 'commit'))
    ),
    ...failures('checkout', 'user', 'usage', 'commit'),
    ...owners.flatMap((owner) => failures('checkout', owner, ...retrieval)),
  ])(
    '$source $owner $failure rolls back and redelivers without repeated settlement or mail',
    async ({ source, owner, failure }) => {
      const { native, value, sub } = await activation(source, owner)
      const before = structuredClone(f.tables)
      const customerCalls = f.customerCreate.mock.calls.length
      const session = failure.startsWith('retrieve')
        ? (value.data.object as Stripe.Checkout.Session)
        : null
      if (session) {
        if (failure === 'retrieve-metadata') session.client_reference_id = null
        if (failure === 'retrieve-client-precedence')
          session.metadata!.referenceId = 'unrelated-reference'
        f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
      } else if (failure === 'commit') f.failCommit = true
      else f.failure = failure
      f.events = []
      const failed = await native.deliver(value)
      expect(failed.status).toBe(500)
      expect(await failed.json()).toEqual({ error: 'Subscription initialization failed' })
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.events.at(-1)).toBe('rollback')
      expect(f.render).not.toHaveBeenCalled()
      if (session) {
        expect(f.retrieve).toHaveBeenCalledExactlyOnceWith(sub.id)
        expect(f.writes).not.toHaveBeenCalled()
        const id = session.metadata!.subscriptionId
        const reads = f.queries.filter(({ sql }) => sql.includes('"subscription"."id" ='))
        expect(reads.some(({ params }) => params.includes(id))).toBe(true)
      }
      f.failCommit = false
      f.failure = ''
      f.writes.mockClear()
      await native.expectDelivery(value)
      expectNativeSubscription(owner, sub)
      expectLedgerReset(owner)
      const grant = owner === 'user' && source === 'checkout' ? '7' : '10'
      expect(ledger('user').grantedOnboardingAllowanceUsd).toBe(grant)
      ledger(owner).currentPeriodCost = '4'
      const committed = structuredClone(f.tables)
      await native.expectDelivery(value)
      expect(f.tables).toEqual(committed)
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
      expect(recipients()).toEqual(welcomeRecipients(owner))
      expect(f.mail.mock.calls.every(([message]) => message.emailType === 'updates')).toBe(true)
      expect(f.events.indexOf('send')).toBeGreaterThan(f.events.indexOf('commit'))
      expectSerializable(source === 'updated' ? 5 : 3)
      expect(f.customerCreate).toHaveBeenCalledTimes(customerCalls)
    }
  )

  it.each(
    (['created', 'updated'] as const).flatMap((source) => [
      ...failures(source, 'user', 'locale', 'transport'),
      ...failures(source, 'organization', 'recipients', 'locale', 'template'),
    ])
  )(
    '$source $owner commits billing despite welcome $failure failure',
    async ({ source, owner, failure }) => {
      const { native, value, sub } = await activation(source, owner)
      f.failure = failure
      if (failure === 'template') f.render.mockRejectedValueOnce(new Error('Template failed'))
      await native.expectDelivery(value)
      expectNativeSubscription(owner, sub)
      expect(ledger(owner).currentPeriodCost).toBe('0')
      f.failure = ''
      await native.expectDelivery(value)
      expect(f.mail).toHaveBeenCalledTimes(failure === 'transport' ? 1 : 0)
      expect(f.events).not.toContain('premature')
      expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('10')
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
    }
  )

  it('stale updates cannot remove or reinstate a schedule across native restore', async () => {
    const { native, value, sub } = await creation('organization')
    sub.schedule = null
    await native.expectDelivery(value)
    ledger('organization').currentPeriodCost = '4'
    const cleared = structuredClone(updateEvent(value))
    sub.schedule = 'sub_sched_team'
    const scheduled = updateEvent(value)
    f.retrieve.mockResolvedValueOnce({ ...sub, schedule: { id: sub.schedule } })
    await native.expectDelivery(scheduled)
    expect(contract().stripeScheduleId).toBe(sub.schedule)

    f.retrieve.mockResolvedValueOnce(sub)
    await native.expectDelivery(cleared)
    expect(contract().stripeScheduleId).toBe(sub.schedule)
    const body = { customerType: 'organization', referenceId: 'org_123', subscriptionId: sub.id }
    const restored = await authRequest('subscription/restore', JSON.stringify(body), {
      ...Object.fromEntries(native.headers),
      origin: 'http://localhost:3000',
    })
    expect(restored.status).toBe(200)
    expect(f.releaseSchedule).toHaveBeenCalledExactlyOnceWith(sub.schedule)
    expect(contract().stripeScheduleId).toBeNull()
    f.retrieve.mockResolvedValueOnce(stripeObject(cleared))
    await native.expectDelivery(scheduled)
    expect(contract().stripeScheduleId).toBeNull()
    expect(ledger('organization').currentPeriodCost).toBe('4')
    expect(recipients()).toEqual(welcomeRecipients('organization'))
  })

  it.each(['cancel_at', 'canceled_at', 'ended_at'] as const)(
    'ignores an otherwise identical stale %s without repeating activation',
    async (field) => {
      const { native, value, sub } = await creation('user')
      sub[field] = sub.items.data[0].current_period_end
      await native.expectDelivery(value)
      ledger('user').currentPeriodCost = '4'
      const prior = structuredClone(f.tables)
      const stale = structuredClone(updateEvent(value))
      stripeObject(stale)[field] = null
      f.retrieve.mockResolvedValueOnce(sub)
      await native.expectDelivery(stale)
      expect(f.tables).toEqual(prior)
      expect(recipients()).toEqual(welcomeRecipients('user'))
    }
  )

  it.each(owners)('BR6 concurrent %s creations retain scheduled cancellation', async (owner) => {
    const { native, value, sub } = await creation(owner)
    sub.cancel_at_period_end = true
    sub.cancel_at = sub.items.data[0].current_period_end
    await Promise.all([native.expectDelivery(value), native.expectDelivery(value)])
    expectNativeSubscription(owner, sub)
    expect(contract()).toMatchObject({
      cancelAtPeriodEnd: true,
      cancelAt: new Date(sub.cancel_at * 1000),
    })
    expect(writesTo(ledgerTable(owner))).toHaveLength(1)
    expect(recipients()).toEqual(welcomeRecipients(owner))
    expectSerializable(2)
  })
})

function personalSubscription(tier: Row, values: Row) {
  const row: Row = {
    referenceId: 'user_123',
    referenceType: 'user',
    billingTierId: tier.id,
    plan: tier.id,
    ...values,
  }
  row.metadata = { usageSubscription: { ...row, metadata: null, tier: structuredClone(tier) } }
  return row
}

function personalPurchase(payg: boolean) {
  const created = personal()
  const tier = payg ? firstTier() : { ...firstTier(), id: 'tier_default' }
  if (!payg) {
    firstTier().yearlyPriceUsd = '490'
    Object.assign(tier, { stripeMonthlyPriceId: null, stripeYearlyPriceId: null })
    f.tables.system_billing_tier.push(tier)
  }
  Object.assign(tier, {
    isDefault: true,
    monthlyPriceUsd: '0',
    yearlyPriceUsd: '0',
    includedUsageLimitUsd: '0',
  })
  const row = personalSubscription(tier, {
    id: 'sub_default_user_123',
    status: 'active',
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    periodStart: new Date('2023-01-01'),
  })
  row.metadata.source = 'default-tier'
  f.tables.subscription.push(row)
  return created
}

function completion(sub: Stripe.Subscription) {
  const params = f.sessions.create.mock.lastCall![0]
  sub.metadata = params.subscription_data.metadata
  f.currentSubscriptions.set(sub.id, sub)
  return stripeEvent('checkout.session.completed', {
    mode: 'subscription',
    customer: sub.customer,
    subscription: sub.id,
    client_reference_id: params.client_reference_id,
    metadata: { ...params.metadata },
  })
}

async function checkoutFixture(owner: Owner = 'user', payg = true) {
  const user = owner === 'user'
  const created = user ? personalPurchase(payg) : event()
  const native = await nativeFixture(user ? 'user_123' : 'owner-B')
  expect((await native.upgrade(owner, user ? 1 : 5)).status).toBe(200)
  const sub = stripeObject(created)
  const completed = completion(sub)
  const session = completed.data.object as Stripe.Checkout.Session
  return { native, created, sub, completed, session }
}

function recoverCustomer(owner: Owner, id: Stripe.Subscription['customer']) {
  const account = f.tables[owner][0]
  account.stripeCustomerId = null
  const metadata = { customerType: owner, [`${owner}Id`]: account.id }
  f.customerSearch.mockResolvedValueOnce({ data: [{ id, metadata }] })
}

const openSession = () => ({
  ...f.sessions.create.mock.lastCall![0],
  id: 'cs_open',
  status: 'open',
})

describe('team deletion during native Checkout', () => {
  const remove = () =>
    deleteTeam(
      new NextRequest('http://localhost/api/organizations/org_123', { method: 'DELETE' }),
      { params: Promise.resolve({ id: 'org_123' }) }
    )
  it('denies a portal if team deletion commits during Customer lookup', async () => {
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    f.customerRetrieve.mockImplementationOnce(async () => {
      expect((await remove()).status).toBe(200)
      return { id: 'cus_team' }
    })
    expect((await openPortal('org_123')).status).toBe(403)
    expect(f.tables.organization).toEqual([])
    expect(f.portal).not.toHaveBeenCalled()
  })

  it('checks local authority and records before contacting Stripe', async () => {
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    f.tables.subscription.push({ id: 'other', referenceId: 'other', status: 'incomplete' })
    f.tables.member[0].role = 'member'
    expect((await remove()).status).toBe(403)
    expect(f.listSubscriptions).not.toHaveBeenCalled()
    f.tables.member[0].role = 'admin'
    expect((await remove()).status).toBe(200)
    expect(f.sessions.list).not.toHaveBeenCalled()
    expect(f.listSubscriptions).toHaveBeenCalledOnce()
  })

  const bindings: Stripe.Metadata[] = [{}, { referenceId: 'other' }, { subscriptionId: 'unknown' }]
  it.each(
    bindings.flatMap((metadata) => ['empty', 'incomplete'].map((state) => ({ state, metadata })))
  )(
    'protects Dashboard contracts with $state local rows and $metadata',
    async ({ state, metadata }) => {
      const { native, value, sub } = await creation('organization')
      const buy = () => native.upgrade('organization', 5, { annual: true })
      if (state === 'incomplete') expect((await buy()).status).toBe(200)
      sub.metadata = metadata
      f.stripeSubscriptions = [sub]
      vi.clearAllMocks()
      const before = structuredClone(f.tables)
      expect((await buy()).status).toBe(409)
      expect((await remove()).status).toBe(409)
      expectUnchanged(before)
      expect(f.sessions.create).not.toHaveBeenCalled()
      await native.expectDelivery(sub.metadata.subscriptionId ? value : [value, value])
      expect((await buy()).status).toBe(200)
      expect(f.portal).toHaveBeenCalledOnce()
      expect(f.sessions.create).not.toHaveBeenCalled()
    }
  )

  it('ignores unrelated Dashboard products and blocks archived yearly Prices until terminal', async () => {
    const { sub } = await creation('organization')
    sub.metadata = {}
    sub.status = 'incomplete'
    addTier('archive', 'archived', { status: 'archived', stripeYearlyPriceId: 'yearly' })
    addTier('personal', 'personal', { ownerType: 'user' })
    sub.items.data[0].price.id = 'yearly'
    f.stripeSubscriptions = [sub]
    expect((await remove()).status).toBe(409)
    sub.status = 'incomplete_expired'
    for (const id of ['personal', 'unknown']) {
      const other = stripeObject(event('cus_team', id))
      other.metadata = {}
      other.items.data[0].price.id = id
      f.stripeSubscriptions.push(other)
    }
    expect((await remove()).status).toBe(200)
  })

  it.each(['canceled', 'incomplete_expired', null] as const)(
    'keeps open Checkout after a cancel redirect, then permits expiry with %s',
    async (status) => {
      const { sub } = await checkoutFixture('organization')
      Object.assign(contract(), { referenceType: 'user', stripeSubscriptionId: null })
      const open = openSession()
      expect(open.cancel_url).toBe('http://localhost:3000/workspace')
      vi.clearAllMocks()
      const unrelated = [
        { ...open, mode: 'payment' },
        { ...open, metadata: { ...open.metadata, referenceId: 'other' } },
        { ...open, metadata: { ...open.metadata, subscriptionId: 'other' } },
      ]
      f.sessions.list.mockImplementation(async function* () {
        yield* Array.from({ length: 100 }, (_, i) => unrelated[i % unrelated.length])
        if (open.status === 'open') yield open
      })
      expect((await remove()).status).toBe(409)
      expect(f.sessions.list).toHaveBeenCalledExactlyOnceWith({
        customer: 'cus_team',
        status: 'open',
        limit: 100,
      })
      expect(f.sessions.expire).not.toHaveBeenCalled()
      expect(f.listSubscriptions).not.toHaveBeenCalled()
      expect(contract().status).toBe('incomplete')
      open.status = 'expired'
      f.tables.subscription.push({ id: 'other', referenceId: 'other' })
      f.stripeSubscriptions = [
        { ...sub, customer: 'cus_old' },
        { ...sub, metadata: { ...sub.metadata, subscriptionId: 'other' } },
      ]
      if (status) f.stripeSubscriptions.push({ ...sub, status })
      expect((await remove()).status).toBe(200)
      expect(f.tables.organization).toEqual([])
    }
  )

  it.each(['past_due', 'unpaid', 'paused'] as const)(
    'protects an established %s subscription created outside Checkout until it terminates',
    async (status) => {
      const { native, value, sub } = await creation('organization')
      sub.metadata = {}
      sub.status = status
      await native.expectDelivery(value)
      expect(contract()).toMatchObject({ status, stripeSubscriptionId: sub.id })
      f.stripeSubscriptions = [sub]
      expect((await remove()).status).toBe(409)
      await portal('cus_team')

      f.tables.subscription.push({
        id: 'other',
        referenceId: 'other',
        stripeSubscriptionId: 'sub_other',
      })
      f.stripeSubscriptions = [{ ...sub, id: 'sub_other', metadata: { subscriptionId: 'unknown' } }]
      expect((await remove()).status).toBe(409)
      f.stripeSubscriptions = [
        { ...sub, id: 'sub_other' },
        { ...sub, customer: 'cus_other' },
        { ...sub, status: 'canceled' },
      ]
      expect((await remove()).status).toBe(200)
    }
  )

  it('allows deletion after failed Session creation', async () => {
    const { upgrade } = await nativeFixture()
    f.sessions.create.mockRejectedValueOnce(new Error('Session rejected'))
    expect((await upgrade('organization', 5)).status).toBe(400)
    expect(f.tables.subscription).toMatchObject([{ status: 'incomplete' }])
    expect((await remove()).status).toBe(200)
  })

  it.each(['active', 'incomplete'] as const)(
    'protects %s payment before its webhook',
    async (status) => {
      const { native, sub } = await checkoutFixture('organization')
      const reusedId = contract().id
      Object.assign(contract(), {
        referenceType: 'user',
        stripeCustomerId: 'cus_old',
        stripeSubscriptionId: 'sub_old',
      })
      expect((await native.upgrade('organization', 5)).status).toBe(200)
      const completed = completion(sub)
      expect(sub.metadata.subscriptionId).toBe(reusedId)
      sub.status = status
      const paid = () => f.stripeSubscriptions.push(sub)
      if (status === 'active') paid()
      else
        f.sessions.list.mockImplementationOnce(async function* () {
          yield { mode: 'setup' }
          paid()
        })
      f.listSubscriptions.mockImplementationOnce(async function* () {
        const unrelated = structuredClone(sub)
        unrelated.metadata = {}
        unrelated.items.data[0].price.id = 'unmapped'
        yield* Array(100).fill(unrelated)
        yield* f.stripeSubscriptions
      })
      expect((await remove()).status).toBe(409)
      expect(f.listSubscriptions).toHaveBeenLastCalledWith({ customer: 'cus_team', limit: 100 })
      const sparse: Stripe.Metadata = { subscriptionId: reusedId }
      for (const metadata of [sparse, { ...sub.metadata, referenceId: 'other' }]) {
        f.stripeSubscriptions = [{ ...sub, metadata }]
        expect((await native.upgrade('organization', 5)).status).toBe(409)
        expect((await remove()).status).toBe(409)
      }
      expect((await openPortal('org_123')).status).toBe(200)
      expect(f.portal.mock.lastCall![1]).toMatchObject({ customer: 'cus_team' })
      sub.status = 'active'
      await native.expectDelivery(completed)
      expectNativeSubscription('organization', sub)
    }
  )

  it.each(['checkout', 'delete'])(
    'serializes Checkout and deletion with %s first',
    async (first) => {
      const { upgrade } = await nativeFixture()
      const buy = () => upgrade('organization', 5)
      const { promise, release } = createBarrier()
      const checkoutFirst = first === 'checkout'
      if (checkoutFirst) {
        f.sessions.create.mockImplementationOnce(async () => {
          await promise
          f.sessions.list.mockReturnValueOnce([openSession()])
          return checkoutResponse
        })
      } else {
        expect((await buy()).status).toBe(200)
        f.sessions.list.mockImplementationOnce(async function* () {
          await promise
          yield { mode: 'payment' }
        })
      }
      vi.clearAllMocks()
      f.events = []
      const started = checkoutFirst ? buy() : remove()
      try {
        await vi.waitFor(() =>
          expect(checkoutFirst ? f.sessions.create : f.sessions.list).toHaveBeenCalledOnce()
        )
        const waiting = checkoutFirst ? remove() : buy()
        await vi.waitFor(() =>
          expect(f.events.filter((e) => e === 'wait').length).toBeGreaterThan(1)
        )
        expect(f.events.filter((e) => e === 'lock')).toHaveLength(1)
        release()
        expect((await started).status).toBe(200)
        expect((await waiting).status).toBe(checkoutFirst ? 409 : 403)
        expect(f.sessions.create).toHaveBeenCalledTimes(checkoutFirst ? 1 : 0)
        expect(f.tables.organization).toHaveLength(checkoutFirst ? 1 : 0)
      } finally {
        release()
        await started
      }
    }
  )
})

it.each(ownerStatuses('canceled', 'unpaid'))(
  'blocks duplicate $owner Checkout on first purchase and replacement after $status',
  async ({ owner, status }) => {
    const { native, created, completed, sub } = await checkoutFixture(owner)
    const buy = (annual = false) => native.upgrade(owner, sub.items.data[0].quantity, { annual })
    async function confirmOnce(value: Stripe.Event, annual = false) {
      f.writes.mockClear()
      f.mail.mockClear()
      const before = structuredClone(f.tables)
      expect((await buy(annual)).status).toBe(409)
      expectUnchanged(before)
      await native.expectDelivery([value, value])
      expect(recipients()).toEqual(welcomeRecipients(owner))
    }
    f.stripeSubscriptions = [sub]
    await confirmOnce(completed, true)
    expectNativeSubscription(owner, sub)
    expect(writesTo(ledgerTable(owner))).toHaveLength(1)
    expect((await buy(true)).status).toBe(200)
    expect(f.portal).toHaveBeenCalledOnce()
    expect(f.sessions.create).toHaveBeenCalledOnce()

    const key = usagePeriodKey(contract().metadata.usageSubscription)
    ledger(owner).currentPeriodCost = '58'
    const next = { ...sub, id: 'sub_next' }
    sub.status = status
    if (status === 'unpaid') await native.expectDelivery(updateEvent(created))
    else f.stripeSubscriptions = [] // Cancellation webhook has not arrived.
    expect((await buy()).status).toBe(200)
    f.stripeSubscriptions.push(next)
    await confirmOnce(completion(next))
    expect(f.sessions.create).toHaveBeenCalledTimes(2)
    expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe(58)
    expect(f.tables.subscription.at(-1)?.metadata.initializedStripeSubscriptionId).toBe(next.id)
  }
)

it.each(ownerStatuses('active', 'incomplete'))(
  'blocks a recovered $owner Customer with an unconfirmed $status subscription',
  async ({ owner, status }) => {
    f.tables.user[0].emailVerified = true
    const { native, sub } = await creation(owner)
    const buy = () => native.upgrade(owner, sub.items.data[0].quantity)
    if (status === 'incomplete') {
      expect((await buy()).status).toBe(200)
      contract().stripeCustomerId = owner === 'user' ? null : 'cus_old'
    }
    sub.customer = 'cus_recovered'
    recoverCustomer(owner, sub.customer)
    f.stripeSubscriptions = [{ ...sub, status, metadata: {} }]
    vi.clearAllMocks()
    expect((await buy()).status).toBe(409)
    expect(f.tables[owner][0].stripeCustomerId).toBe(sub.customer)
    expect(f.listSubscriptions).toHaveBeenCalledExactlyOnceWith({
      customer: sub.customer,
      limit: 100,
    })
    expect(f.sessions.create).not.toHaveBeenCalled()
  }
)

it('blocks personal Checkout before a Dashboard subscription is delivered', async () => {
  const { native, value, sub } = await creation('user')
  sub.metadata = {}
  f.stripeSubscriptions = [sub]
  const buy = () => native.upgrade('user', 1, { annual: true })
  expect((await buy()).status).toBe(409)
  expect(f.sessions.create).not.toHaveBeenCalled()
  await native.expectDelivery(value)
  expect((await buy()).status).toBe(200)
  expect(f.portal).toHaveBeenCalledOnce()
})

it.each(owners)('BR1 binds %s updates preceding Checkout to both prepared IDs', async (owner) => {
  const { native, created, completed, session, sub } = await checkoutFixture(owner)
  const before = structuredClone(f.tables)
  const invalid = structuredClone(created)
  stripeObject(invalid).metadata.referenceId = 'other'
  const mismatch = structuredClone(session)
  mismatch.client_reference_id = 'other'
  await native.expectDelivery(
    [updateEvent(invalid), stripeEvent('checkout.session.completed', mismatch)],
    500
  )
  expect(f.tables).toEqual(before)
  stripeObject(invalid).metadata = {}
  await native.expectDelivery(updateEvent(invalid), 500)
  expect(f.tables).toEqual(before)
  await native.expectDelivery([updateEvent(created), created, completed, updateEvent(created)])
  expectNativeSubscription(owner, sub)
  expect(writesTo(ledgerTable(owner))).toHaveLength(1)
  expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
})

it('BR1 selects the new personal contract beside onboarding without duplicate Checkout', async () => {
  const value = personalPurchase(false)
  f.tables.user[0].stripeCustomerId = 'cus_personal'
  const userId = 'user_123'
  const native = await nativeFixture(userId)
  const sub = stripeObject(value)
  sub.metadata = {}
  sub.items.data[0].current_period_end = 2_000_000_000
  await native.expectDelivery(value)
  expect((await personalContext()).subscription?.stripeSubscriptionId).toBe(sub.id)
  f.stripeSubscriptions = [sub]
  expect((await native.upgrade('user', 1)).status).toBe(400)
  expect(f.sessions.create).not.toHaveBeenCalled()
  ledger('user').currentPeriodCost = '4'
  sub.status = 'unpaid'
  await native.expectDelivery(updateEvent(value))
  expect(ledger('user').currentPeriodCost).toBe('0')
  const billingContext = await personalContext()
  expect(billingContext.subscription?.stripeSubscriptionId).toBeNull()
  await accrueUserUsageCost({ userId, billingContext, cost: 2, reason: 'onboarding' })
  sub.status = 'active'
  await native.expectDelivery(updateEvent(value))
  expectPersonalBalance('4', '5')
})

describe('H1–H2 actual native handler isolation and completion acknowledgment', () => {
  it('H1 scoped webhook and OAuth initialization leave global hooks and profile Stripe effects isolated', async () => {
    const route = new URL('../../app/api/auth/stripe/webhook/route.ts', import.meta.url)
    expect(existsSync(route)).toBe(false)
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const context = await configuredAuth.$context
    const loginAuth = betterAuth({
      ...configuredAuth.options,
      database: memoryAdapter(f.tables),
      secret: context.secret,
      plugins: [testUtils()],
    })
    const { headers } = await (await loginAuth.$context).test.login({ userId: 'owner-B' })
    const query = { organizationId: 'org_123' }
    const team = await configuredAuth.api.getFullOrganization({ headers, query })
    expect(team).toMatchObject({ id: 'org_123', stripeCustomerId: 'cus_team' })
    const teamPlugin = (plugins: readonly { id: string }[]) =>
      plugins.find((plugin) => plugin.id === 'organization') as ReturnType<typeof organization>
    const orgPlugin = teamPlugin(configuredAuth.options.plugins)
    const hooks = orgPlugin.options.organizationHooks
    async function profile(name: string) {
      const response = await profileRoute(
        new NextRequest('http://localhost:3000/api/organizations/org_123', {
          method: 'PUT',
          headers,
          body: JSON.stringify({ name }),
        }),
        { params: Promise.resolve({ id: 'org_123' }) }
      )
      expect(response.status).toBe(200)
      expect(f.customerRetrieve).toHaveBeenCalledExactlyOnceWith('cus_team')
      expect(f.customerUpdate).toHaveBeenCalledExactlyOnceWith('cus_team', { name })
      expect(f.tables.organization[0]).toMatchObject({ name, stripeCustomerId: 'cus_team' })
      f.customerRetrieve.mockClear()
      f.customerUpdate.mockClear()
    }
    await profile('Before rejected webhooks')
    const queriesBefore = f.queries.length
    for (const type of [
      'customer.subscription.created',
      'checkout.session.completed',
      'customer.subscription.updated',
      'customer.subscription.created',
    ]) {
      const response = await authRequest('stripe/webhook', JSON.stringify({ type }))
      expect(response.status).toBe(400)
      expect(orgPlugin.options.organizationHooks).toBe(hooks)
    }
    expect(f.queries).toHaveLength(queriesBefore)
    expect(f.transactionOptions).toEqual([])
    expect(f.verify).not.toHaveBeenCalled()
    expect(f.retrieve).not.toHaveBeenCalled()
    expectNoWritesOrMail()
    await profile('After rejected webhooks')
    const scopedHooks = new Set([hooks])
    for (const [providerId, explicitLink] of [
      ['github-repo', false],
      ['github-repo', true],
      ['alpaca-paper', true],
    ] as const) {
      const scoped = createOAuthAuth(
        providerId,
        { clientId: 'fixture-client', clientSecret: 'fixture-secret', fields: {} },
        explicitLink
      )
      await scoped.$context
      await profile(`After ${providerId} (link: ${explicitLink})`)
      const scopedOrg = teamPlugin(scoped.options.plugins)
      expect(scopedOrg).not.toBe(orgPlugin)
      expect(scopedHooks.has(scopedOrg.options.organizationHooks)).toBe(false)
      scopedHooks.add(scopedOrg.options.organizationHooks)
      expect(orgPlugin.options.organizationHooks).toBe(hooks)
    }
  })

  it.each([
    'payment',
    'setup',
    'unmapped-price',
    'missing-subscription-id',
    'missing-reference',
    'unrelated-event',
    'retrieve-missing-row',
    'retrieve-different-reference',
    'retrieve-missing-reference',
    'retrieve-missing-subscription-id',
  ])('H2 native %s completion stays a no-op', async (scenario) => {
    const { native, sub, completed, session } = await checkoutFixture()
    const kind = scenario.replace('retrieve-', '')
    if (kind === 'payment' || kind === 'setup') session.mode = kind
    if (kind === 'unmapped-price') sub.items.data[0].price.id = 'price_unmapped'
    if (kind === 'missing-row') session.metadata!.subscriptionId = 'not-a-local-subscription'
    if (kind === 'different-reference') session.client_reference_id = 'not-the-local-owner'
    if (kind === 'missing-reference') {
      session.client_reference_id = null
      session.metadata = { subscriptionId: session.metadata!.subscriptionId }
    }
    if (kind === 'missing-subscription-id')
      session.metadata = { referenceId: session.metadata!.referenceId }
    if (scenario.startsWith('retrieve-'))
      f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
    const before = structuredClone(f.tables)
    await native.expectDelivery(
      kind === 'unrelated-event' ? stripeEvent('customer.created', session) : completed
    )
    expectUnchanged(before)
    expect(f.render).not.toHaveBeenCalled()
    const skipped = ['payment', 'setup', 'unrelated-event'].includes(kind)
    expect(f.retrieve).toHaveBeenCalledTimes(skipped ? 0 : 1)
  })

  it('H2.4 already initialized duplicate acknowledges native retrieval failure with no repeated settlement or email', async () => {
    const { native, completed } = await checkoutFixture()
    await native.expectDelivery(completed)
    ledger('user').currentPeriodCost = '4'
    const before = structuredClone(f.tables)
    f.writes.mockClear()
    f.mail.mockClear()
    f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
    await native.expectDelivery(completed)
    expectUnchanged(before)
    expectPersonalBalance('4', '7')
  })

  it('H2.5 signed unmapped created events and a later valid request do not inherit another request failure', async () => {
    const { native, completed } = await checkoutFixture()
    f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
    await native.expectDelivery(completed, 500)
    const before = structuredClone(f.tables)
    const unmappedCustomer = event('cus_unmapped', 'sub_unmapped')
    Object.assign(stripeObject(unmappedCustomer).metadata, {
      referenceType: 'organization',
      billingTierId: 'tier_team',
      seats: '5',
      monthlyPrice: '49',
    })
    await native.expectDelivery(unmappedCustomer)
    const unmappedPrice = personal()
    stripeObject(unmappedPrice).id = 'sub_unmapped_price'
    stripeObject(unmappedPrice).items.data[0].price.id = 'price_unmapped'
    await native.expectDelivery(unmappedPrice)
    expectUnchanged(before)
    await native.expectDelivery(completed)
    expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('7')
    expect(f.mail).toHaveBeenCalledOnce()
  })

  it.each(['created', 'checkout'] as const)(
    'rejects an invalid %s signature before locks and reads',
    async (source) => {
      const { native, value } = await activation(source, 'user')
      const before = structuredClone(f.tables)
      f.queries = []
      f.failure = 'signature'
      await native.expectDelivery(value, 400)
      expectUnchanged(before)
      expect(f.transactionOptions).toEqual([])
      expect(f.queries).toEqual([])
      expect(f.retrieve).not.toHaveBeenCalled()
    }
  )
})

function setupTeamWorkspace() {
  const team = { billingOwnerType: 'organization', billingOwnerOrganizationId: 'org_123' }
  f.tables.workspace = [{ id: 'ws', ownerId: 'owner-B', ...team }]
}

it.each(owners)('retries a missing-row %s update after delayed native creation', async (owner) => {
  const { native, value, sub } = await creation(owner)
  const delayed = structuredClone(value)
  stripeObject(delayed).status = 'incomplete'
  changePeriod(sub, owner)
  const updated = updateEvent(value)
  await native.expectDelivery(updated, 500)
  expect(f.tables.subscription).toHaveLength(0)
  expectNoWritesOrMail()
  f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
  await native.expectDelivery(delayed, 500)
  expect(f.tables.subscription).toHaveLength(0)
  f.retrieve.mockResolvedValueOnce(sub)
  await native.expectDelivery(delayed)
  expectNativeSubscription(owner, sub)
  ledger(owner).currentPeriodCost = '4'
  f.retrieve.mockClear()
  await native.expectDelivery([delayed, updated])
  expect(f.retrieve).toHaveBeenCalledExactlyOnceWith(sub.id)
  expect(ledger(owner).currentPeriodCost).toBe('4')
  expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
})

it.each([
  { owner: 'organization', userId: 'member-C', workspaceId: 'ws', currentUsage: 12, limit: 50 },
  { owner: 'user', userId: 'user_123', workspaceId: null, currentUsage: 3, limit: 10 },
] as const)(
  'accrues a delayed first past_due $owner contract through recovery',
  async ({ owner, userId, workspaceId, currentUsage, limit }) => {
    const { native, value, sub } = await creation(owner)
    sub.collection_method = 'send_invoice'
    const delayed = structuredClone(value)
    sub.status = 'past_due'
    f.retrieve.mockResolvedValueOnce(sub)
    await native.expectDelivery(delayed)
    if (workspaceId) setupTeamWorkspace()
    const actor = { actorUserId: userId, workspaceId }
    const billingContext = await resolveWorkspaceBillingContext(actor)
    expect(billingContext.subscription?.status).toBe('past_due')
    const usage = () => checkServerSideUsageLimits({ userId, billingContext })
    expect(await usage()).toMatchObject({ currentUsage, limit, isExceeded: false })
    await accrueUserUsageCost({ userId, billingContext, cost: 1, reason: 'past due' })
    await native.expectDelivery(failedInvoice(sub, 2))
    const updated = updateEvent(value)
    await native.expectDelivery([delayed, updated])
    expect((await usage()).isExceeded).toBe(true)
    expect(f.mail).not.toHaveBeenCalled()
    sub.status = 'active'
    await native.expectDelivery([updated, updated])
    expect(Number(ledger(owner).currentPeriodCost)).toBe(currentUsage + 1)
    expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
  }
)

describe('I1–I2 actual native eligibility and activated PAYG', () => {
  it.each([
    { isDefault: true, status: 'active', activated: true, preserves: true },
    { isDefault: true, status: 'trialing', activated: true, preserves: true },
    { isDefault: true, status: 'active', activated: false, preserves: false },
    { isDefault: true, status: 'canceled', activated: true, preserves: false },
    { isDefault: false, status: 'active', activated: true, preserves: true },
    { isDefault: false, status: 'trialing', activated: true, preserves: true },
  ])(
    'I1 existing default=$isDefault status=$status activated=$activated preserves usage=$preserves',
    async ({ isDefault, status, activated, preserves }) => {
      const value = personal()
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      const tier = addTier('tier_existing', 'price_existing', {
        isDefault,
        monthlyPriceUsd: isDefault ? '0' : '49',
        includedUsageLimitUsd: isDefault ? '0' : '10',
      })
      const existing = personalSubscription(tier, {
        id: 'existing_subscription',
        stripeCustomerId: 'cus_personal',
        stripeSubscriptionId: activated ? 'sub_existing' : null,
        status,
        periodEnd: activated ? new Date('2030-01-01') : null,
      })
      f.tables.subscription.push(structuredClone(existing))
      const native = await nativeFixture('user_123')
      await native.expectDelivery([value, value])
      expect(f.tables.subscription).toHaveLength(2)
      const saved = f.tables.subscription.find((row) => row.id === existing.id)!
      if (preserves) expect(saved).toEqual(existing)
      else
        expect(
          saved.metadata.usageSettlements[usagePeriodKey(existing.metadata.usageSubscription)]
        ).toMatchObject({ currentPeriodCost: 3 })
      expectPersonalBalance(preserves ? '3' : '0', activated ? '10' : '7')
      expect(ledger('user').currentPeriodCopilotCost).toBe(preserves ? '1' : '0')
      expect(writesTo('user_stats')).toHaveLength(preserves ? 0 : 1)
      expect(f.mail).toHaveBeenCalledOnce()
      expect(f.customerCreate).not.toHaveBeenCalled()
    }
  )

  it.each(ownerStatuses('active', 'trialing'))(
    'I2.1 incomplete $owner activates on $status update only once',
    async ({ owner, status }) => {
      const { native, sub, value: updated } = await activation('updated', owner)
      sub.status = status
      await native.expectDelivery(updated)
      expectNativeSubscription(owner, sub)
      expectLedgerReset(owner)
      if (owner === 'user') expect(ledger(owner).grantedOnboardingAllowanceUsd).toBe('10')
      ledger(owner).currentPeriodCost = '4'
      await native.expectDelivery(updated)
      sub.status = 'active'
      await native.expectDelivery(updated)
      expect(contract().status).toBe('active')
      expect(ledger(owner).currentPeriodCost).toBe('4')
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(f.tables.user[0].stripeCustomerId).toBe('cus_personal')
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
      expect(f.customerCreate).not.toHaveBeenCalled()
      expectSerializable(5)
    }
  )

  it.each(ownerStatuses('canceled', 'incomplete_expired', 'past_due', 'unpaid', 'paused'))(
    'I2.2 incomplete $owner to $status preserves accounting without activation',
    async ({ owner, status }) => {
      const { native, sub, updated, accounting } = await deferred(owner)
      sub.status = status
      f.retrieve.mockClear()
      await native.expectDelivery([updated, updated])
      if (status === 'canceled' || status === 'incomplete_expired')
        expect(f.retrieve).not.toHaveBeenCalled()
      expect(contract().status).toBe(status)
      if (status === 'past_due') expect(contract().metadata.usageSubscription.status).toBe(status)
      expect(contract().metadata?.initializedStripeSubscriptionId).toBeUndefined()
      expect(f.tables).toMatchObject(accounting)
      expect(f.render).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.writes.mock.calls.every(([, table]) => table === 'subscription')).toBe(true)
    }
  )

  it.each(owners)(
    'I2.5 native %s Checkout completion defers incomplete activation to the eligible update',
    async (owner) => {
      const { native, created, completed, sub } = await checkoutFixture(owner)
      sub.status = 'incomplete'
      await native.expectDelivery(completed)
      expect(contract().status).toBe('incomplete')
      expect(contract().metadata?.initializedStripeSubscriptionId).toBeUndefined()
      expectPersonalBalance('3', '10')
      expect(ledger('organization').currentPeriodCost).toBe('12')
      expect(f.mail).not.toHaveBeenCalled()
      sub.status = 'active'
      const updated = updateEvent(created)
      await native.expectDelivery([updated, updated])
      await native.expectDelivery(completed)
      expect(f.tables.subscription).toHaveLength(1)
      expect(contract().metadata.initializedStripeSubscriptionId).toBe(sub.id)
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
    }
  )

  it.each(['workflow', 'document'] as const)(
    'dispatches %s with live onboarding limits during incomplete Checkout and replay',
    async (executionType) => {
      const userId = 'user_123'
      const { native, completed, sub } = await checkoutFixture('user', executionType === 'workflow')
      const onboarding = contract().metadata.usageSubscription
      sub.status = 'incomplete'
      await native.expectDelivery(completed)
      expect(contract().status).toBe('incomplete')
      const tier = () =>
        f.tables.system_billing_tier.find((row) => row.id === onboarding.billingTierId)!
      Object.assign(tier(), { concurrencyLimit: 1, workflowExecutionTimeLimitSeconds: 45 })
      f.tables.pending_execution.push({
        id: 'busy',
        billingScopeId: userId,
        status: 'processing',
        payload: {},
      })
      const job = {
        executionType,
        pendingExecutionId: 'queued',
        userId,
        source: executionType === 'workflow' ? 'workflow_api' : 'document_processing',
        payload: {},
      }
      expect((await enqueuePendingExecution(job)).inserted).toBe(true)
      expect(f.trigger).not.toHaveBeenCalled()
      await native.expectDelivery(completed)
      Object.assign(tier(), { concurrencyLimit: 2, workflowExecutionTimeLimitSeconds: 30 })
      f.afterLock.mockClear()
      const dispatch = () => dispatchNextPendingExecution({ billingScopeId: userId })
      expect(await dispatch()).toMatchObject({ status: 'dispatched', pendingExecutionId: 'queued' })
      expect(await dispatch()).toEqual({ status: 'empty' })
      expect(f.afterLock).not.toHaveBeenCalled()
      expect(f.trigger).toHaveBeenCalledOnce()
      const [, { executionMaxDuration }] = f.trigger.mock.calls[0]
      const billingContext = f.tables.pending_execution.find((row) => row.id === 'queued')!.payload
        .billingContext
      expect(executionMaxDuration).toBe(30)
      expect(billingContext.tier).toEqual(onboarding.tier)
      expect(usagePeriodKey(billingContext.subscription)).toBe(usagePeriodKey(onboarding))
      expect(await checkServerSideUsageLimits({ userId, billingContext })).toMatchObject({
        currentUsage: 3,
        limit: 10,
        isExceeded: false,
      })
      expectPersonalBalance('3', '10')
    }
  )

  it('does not reopen a settled onboarding grant to dispatch an incomplete purchase', async () => {
    const { native, completed, sub } = await checkoutFixture()
    const billingContext = await personalContext()
    sub.status = 'incomplete'
    await native.expectDelivery(completed)
    const { usageSubscription } = contract().metadata
    contract().metadata.usageSettlements = {
      [usagePeriodKey(usageSubscription)]: { settled: true },
    }
    await expect(
      enqueuePendingExecution({
        executionType: 'workflow',
        pendingExecutionId: 'continuation',
        userId: 'user_123',
        source: 'human_in_the_loop',
        payload: {},
        billingContext,
      })
    ).rejects.toThrow('No active subscription for queued execution')
    expect(f.trigger).not.toHaveBeenCalled()
    expectPersonalBalance('3', '10')
  })

  it.each(
    (['active', 'past_due', 'incomplete_expired', 'canceled'] as const).flatMap((status) =>
      [true, false].map((payg) => ({ status, payg }))
    )
  )(
    'keeps default usage through incomplete Checkout, success redirect and $status (PAYG $payg)',
    async ({ status, payg }) => {
      const { native, created, completed, session, sub } = await checkoutFixture('user', payg)
      const billingContext = await personalContext()
      const key = usagePeriodKey(billingContext.subscription!)
      sub.status = 'incomplete'
      await native.expectDelivery(completed)
      if (status === 'active') {
        sub.status = status
        f.sessions.retrieve.mockResolvedValue({ ...session, payment_status: 'paid' })
        const url = new URL(f.sessions.create.mock.lastCall![0].success_url)
        url.searchParams.set('checkoutSessionId', 'cs_paid')
        if (payg) url.searchParams.set('callbackURL', '/workspace?id={CHECKOUT_SESSION_ID}')
        const redirect = () => native.auth.handler(new Request(url, { headers: native.headers }))
        const response = await redirect()
        expect(response.status).toBe(302)
        expect(response.headers.get('location')).toBe(
          `http://localhost:3000/workspace${payg ? '?id=cs_paid' : ''}`
        )
        url.searchParams.set('callbackURL', '/{CHECKOUT_SESSION_ID}')
        url.searchParams.set('checkoutSessionId', '/untrusted.example')
        expect((await redirect()).status).toBe(403)
        expect(f.sessions.retrieve).not.toHaveBeenCalled()
        expect(contract().status).toBe('incomplete')
      }
      const pending = await personalContext()
      expect(usagePeriodKey(pending.subscription!)).toBe(key)
      expect(pending.tier.isDefault).toBe(true)
      expect(contract().stripeSubscriptionId).toBe(sub.id)
      const charge = { userId: 'user_123', billingContext, cost: 2, reason: 'late usage' }
      await accrueUserUsageCost({ ...charge, billingContext: pending })
      sub.status = status
      const transition = status === 'canceled' ? deletionEvent : updateEvent
      await native.expectDelivery(transition(created))
      const current = await personalContext()
      await accrueUserUsageCost(charge)
      if (status === 'active' || status === 'past_due') {
        expect(current.subscription?.stripeSubscriptionId).toBe(sub.id)
        sub.status = 'active'
        await native.expectDelivery(updateEvent(created))
        expect(f.mail).toHaveBeenCalledOnce()
        expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe(7)
        expect(Number(ledger('user').grantedOnboardingAllowanceUsd)).toBe(3)
        expect(ledger('user').currentPeriodCost).toBe('0')
      } else {
        expect(usagePeriodKey(current.subscription!)).toBe(key)
        expect(Number(ledger('user').currentPeriodCost)).toBe(7)
        expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('10')
      }
    }
  )

  it.each(['unmapped-items', 'unmapped-single-item', 'missing-row', 'invalid-signature'])(
    'I2.6 native updated %s retains native no-op or rejection without initialization',
    async (kind) => {
      const { native, sub, updated } = await deferred('user')
      sub.status = 'active'
      if (kind.startsWith('unmapped')) sub.items.data[0].price.id = 'price_unmapped'
      // Native skips unmatched multi-item updates, but invokes the callback for a single item.
      if (kind === 'unmapped-items') {
        sub.items.data.push({
          ...sub.items.data[0],
          id: 'item_other',
          price: { ...sub.items.data[0].price, id: 'price_other_unmapped' },
        })
      }
      if (kind === 'missing-row') f.tables.subscription = []
      if (kind === 'invalid-signature') f.failure = 'signature'
      const before = structuredClone(f.tables)
      f.writes.mockClear()
      const status = kind === 'invalid-signature' ? 400 : kind === 'unmapped-items' ? 200 : 500
      await native.expectDelivery(updated, status)
      expectUnchanged(before)
    }
  )
})

it.each([
  [9, 'charge_automatically'],
  [11, 'charge_automatically'],
  [11, 'send_invoice'],
] as const)('threshold bills $%i overage via %s', async (cost, method) => {
  const { native, completed, sub } = await checkoutFixture()
  sub.collection_method = method
  if (method === 'send_invoice') sub.days_until_due = 14
  else sub.default_payment_method = 'pm_card'
  await native.expectDelivery(completed)
  const userId = 'user_123'
  const billingContext = await personalContext()
  await accrueUserUsageCost({ userId, billingContext, cost, reason: 'threshold' })
  expect(Number(ledger('user').billedOverageThisPeriod)).toBe(cost < 10 ? 0 : cost)
  if (cost < 10) {
    expect(f.finalInvoices).toEqual([])
    expect(f.finalItems).toEqual([])
    return
  }
  expect(f.finalItems).toMatchObject([
    { customer: sub.customer, amount: 1100, description: 'Usage overage ($11.00)' },
  ])
  expect(f.finalInvoices).toMatchObject([
    { collection_method: method, auto_advance: method === 'send_invoice' },
  ])
  if (method === 'send_invoice') expect(f.pay).not.toHaveBeenCalled()
  else expect(f.pay).toHaveBeenCalledExactlyOnceWith('final_0', { payment_method: 'pm_card' })
})

it.each(owners)(
  'invoice.payment_failed blocks only the %s payer and notifies on attempt one',
  async (owner) => {
    const team = owner === 'organization'
    const { native, sub } = await paidContract(team ? 'pooled' : 'user')
    f.mail.mockClear()
    const secondOwner = { id: 'owner-D', name: 'Second owner', email: 'd@example.test' }
    f.tables.user.push(secondOwner)
    f.tables.settings.push({ userId: secondOwner.id, preferredLocale: 'en' })
    f.tables.member.push(
      { userId: secondOwner.id, organizationId: 'org_123', role: 'owner' },
      { userId: 'user_123', organizationId: 'org_123', role: 'admin' },
      { userId: 'departed-A', organizationId: 'other', role: 'owner' }
    )
    f.customerRetrieve.mockResolvedValue({
      invoice_settings: { default_payment_method: 'pm_1234' },
    })
    const charge = { payment: { type: 'charge', charge: 'ch_1' } }
    const intent = { type: 'payment_intent', payment_intent: { id: 'pi_1' } }
    const invoice = {
      id: 'in_failed',
      amount_due: 1234,
      hosted_invoice_url: 'https://invoice.stripe.test/pay',
      default_payment_method: team ? null : 'pm_4242',
      payments: { data: team ? [charge] : [charge, { is_default: true, payment: intent }] },
    }
    const failed = failedInvoice(sub, 1, invoice)
    f.failCommit = true
    await native.expectDelivery(failed, 400)
    expect(f.mail).not.toHaveBeenCalled()
    f.failCommit = false
    f.afterCommit.mockRejectedValueOnce(new Error('Interrupted after blocking'))
    await native.expectDelivery(failed, 400)
    expect(ledger(owner).billingBlocked).toBe(true)
    expect(contract().metadata.paymentFailureNotices).toBeUndefined()
    expect(f.mail).not.toHaveBeenCalled()
    let lockedAtDispatch = false
    f.mail.mockImplementationOnce(async () => {
      lockedAtDispatch = lifecycle.getStore() === true && f.events.at(-1) === 'read-subscription'
      return { success: false, message: 'delivery failed' }
    })
    await Promise.all([
      native.expectDelivery(failed),
      native.expectDelivery({ ...failed, id: 'evt_duplicate' }),
    ])
    expect(ledger(owner).billingBlocked).toBe(true)
    expect(ledger(team ? 'user' : 'organization').billingBlocked).toBeFalsy()
    expect(lockedAtDispatch).toBe(true)
    const payers = team ? [f.tables.user[1], secondOwner] : [f.tables.user[0]]
    expect(f.mail).toHaveBeenCalledTimes(payers.length)
    expect(f.info).not.toHaveBeenCalledWith(
      'Payment failure email sent',
      expect.objectContaining({ email: payers[0].email })
    )
    expect(f.error).toHaveBeenCalledWith(
      'Failed to send payment failure email',
      expect.objectContaining({ email: payers[0].email })
    )
    for (const { name, email } of payers) {
      expect(f.renderFailure).toHaveBeenCalledWith({
        userName: name,
        amountDue: 12.34,
        paymentUrl: invoice.hosted_invoice_url,
        lastFourDigits: team ? '1234' : '4242',
        failureReason: team ? 'Failed ch_1' : 'Declined pi_1',
        locale: 'en',
      })
      expect(f.mail).toHaveBeenCalledWith(
        {
          to: email,
          from: 'noreply@tradinggoose.ai',
          subject: 'payment-failed',
          html: 'failure notice',
          emailType: 'transactional',
        },
        { resend: null, azureEmailClient: null }
      )
    }
    expect(contract().metadata.paymentFailureNotices).toEqual([invoice.id])
    await native.expectDelivery([failed, failedInvoice(sub, 2, { ...invoice, id: 'in_later' })])
    expect(ledger(owner).billingBlocked).toBe(true)
    expect(f.mail).toHaveBeenCalledTimes(payers.length)
    await native.expectDelivery(failedInvoice(sub, 1, { ...invoice, id: 'in_next' }))
    for (const current of f.finalInvoices) current.status = 'paid'
    await native.expectDelivery([paidInvoice(sub), failed])
    expect(ledger(owner).billingBlocked).toBe(false)
    expect(f.mail).toHaveBeenCalledTimes(2 * payers.length)
  }
)

it.each(['paid', 'customer', 'subscription', 'locale'])(
  'rechecks the first notice after the block commits (%s)',
  async (change) => {
    const { native, sub } = await paidContract()
    f.mail.mockClear()
    const failed = failedInvoice(sub, 1, { hosted_invoice_url: 'https://invoice.stripe.test/pay' })
    f.afterCommit.mockImplementationOnce(() => {
      if (change === 'paid') f.finalInvoices[0].status = 'paid'
      if (change === 'customer') contract().stripeCustomerId = 'cus_other'
      if (change === 'subscription') contract().stripeSubscriptionId = 'sub_other'
      if (change === 'locale') f.failure = 'locale'
    })
    await native.expectDelivery(failed)
    expect(ledger('organization').billingBlocked).toBe(true)
    expect(f.mail).not.toHaveBeenCalled()
    expect(contract().metadata.paymentFailureNotices).toBeUndefined()
  }
)

it.each(owners)('ignores another Customer’s invoice for the %s subscription', async (owner) => {
  const { native, sub } = await paidContract(owner === 'user' ? 'user' : 'pooled')
  f.mail.mockClear()
  const invoice = {
    id: 'foreign',
    customer: 'cus_wrong',
    parent: null,
    metadata: { type: 'overage_threshold_billing', subscriptionId: sub.id },
    hosted_invoice_url: 'https://invoice.stripe.test/other',
    amount_due: 1000,
  }
  await native.expectDelivery(failedInvoice(sub, 1, invoice))
  expect(ledger(owner).billingBlocked).toBeFalsy()
  expect(f.mail).not.toHaveBeenCalled()
  await native.expectDelivery(failedInvoice(sub, 2))
  expect(ledger(owner).billingBlocked).toBe(true)
  await native.expectDelivery(stripeEvent('invoice.payment_succeeded', invoice))
  expect(ledger(owner).billingBlocked).toBe(true)
  f.finalInvoices = []
  await native.expectDelivery(paidInvoice(sub))
  expect(ledger(owner).billingBlocked).toBe(false)
})

it.each(owners)('ignores late failures for a paid %s invoice', async (owner) => {
  const { native, sub } = await paidContract(owner === 'user' ? 'user' : 'pooled')
  f.mail.mockClear()
  const first = failedInvoice(sub, 1, { id: 'in_late' })
  const later = failedInvoice(sub, 2, { id: 'in_late' })
  await native.expectDelivery([payInvoice('in_late'), first, later])
  expect(ledger(owner).billingBlocked).toBeFalsy()
  await native.expectDelivery([failedInvoice(sub, 2, { id: 'another' }), first])
  expect(ledger(owner).billingBlocked).toBe(true)
  expect(f.mail).not.toHaveBeenCalled()
})

it.each(owners)('reconciles %s payment and active recovery in either order', async (owner) => {
  const { native, sub, value } = await paidContract(owner === 'user' ? 'user' : 'pooled')
  const paid = paidInvoice(sub)
  const update = updateEvent(value)
  f.mail.mockClear()
  for (const paymentFirst of [false, true]) {
    await native.expectDelivery(failedInvoice(sub, 2))
    sub.status = 'unpaid'
    await native.expectDelivery(update)
    if (paymentFirst) await native.expectDelivery(payInvoice(unpaidInvoice(sub).id))
    expect(ledger(owner).billingBlocked).toBe(true)
    sub.status = 'active'
    await native.expectDelivery(update)
    expect(ledger(owner).billingBlocked).toBe(!paymentFirst)
    if (!paymentFirst) {
      await native.expectDelivery(paid)
      expect(ledger(owner).billingBlocked).toBe(true)
    }
    f.finalInvoices = []
    await native.expectDelivery(paid)
    expect(ledger(owner).billingBlocked).toBe(false)
  }
  const replacement = structuredClone(value)
  const next = stripeObject(replacement)
  next.id = 'sub_new'
  next.metadata = {}
  next.items.data[0].current_period_end++
  await native.expectDelivery(replacement)
  f.mail.mockClear()
  await native.expectDelivery(failedInvoice(sub, 2))
  expect(ledger(owner).billingBlocked).toBe(false)
  await native.expectDelivery(failedInvoice(next, 2))
  expect(ledger(owner).billingBlocked).toBe(true)
  await native.expectDelivery([update, paid])
  expect(ledger(owner).billingBlocked).toBe(true)
  expect(f.mail).not.toHaveBeenCalled()
})

const unpaidModes = ['PAYG', 'paid', 'replacement', 'update first']
it.each(unpaidModes)('retains usage after unpaid %s', async (mode) => {
  const payg = mode === 'PAYG'
  const { native, created, completed, sub } = await checkoutFixture('user', payg)
  await native.expectDelivery(completed)
  Object.assign(ledger('user'), { currentPeriodCost: '4', billedOverageThisPeriod: '1' })
  const failed = failedInvoice(sub, 2)
  sub.status = 'unpaid'
  await native.expectDelivery([failed, updateEvent(created)])
  const userId = 'user_123'
  await expectDefaultLimit(7)
  const replacing = mode === 'replacement' || mode === 'update first'
  if (!replacing) await native.expectDelivery([failed, paidInvoice(sub)])
  expect(ledger('user').billingBlocked).toBe(false)
  const billingContext = await personalContext()
  expect(billingContext.subscription?.stripeSubscriptionId).toBeNull()
  const charge = { userId, billingContext, cost: 2, reason: 'default work' }
  await accrueUserUsageCost(charge)
  if (replacing) {
    f.stripeSubscriptions = [sub]
    expect((await native.upgrade('user', 1)).status).toBe(200)
    const replacement = structuredClone(created)
    Object.assign(stripeObject(replacement), { id: 'sub_new', status: 'active' })
    const checkout = completion(stripeObject(replacement))
    if (mode === 'update first') await native.expectDelivery(updateEvent(replacement))
    await native.expectDelivery([checkout, checkout])
    expectNativeSubscription('user', stripeObject(replacement))
    expectPersonalBalance('0', '5')
    expect(Object.values(contract().metadata.usageSettlements)).toContainEqual(
      expect.objectContaining({ currentPeriodCost: 4, billedOverage: 1, settled: false })
    )
    expect(f.mail).toHaveBeenCalledTimes(2)
    return
  }
  sub.status = 'active'
  await native.expectDelivery([updateEvent(created), updateEvent(created)])
  expect((await personalContext()).subscription?.stripeSubscriptionId).toBe(sub.id)
  expectPersonalBalance('4', '5')
  expect(ledger('user').billedOverageThisPeriod).toBe('1')
  await accrueUserUsageCost(charge)
  expectPersonalBalance('4', 3)
  const key = usagePeriodKey(billingContext.subscription!)
  expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe(4)
  expect(f.mail).toHaveBeenCalledOnce()
})

it.each([null, 'cus_replacement'])(
  'settles the canceled personal contract after the portal clears its Customer (now %s)',
  async (replacement) => {
    const { native, created, completed } = await checkoutFixture('user', false)
    await native.expectDelivery(completed)
    const key = usagePeriodKey(contract().metadata.usageSubscription)
    ledger('user').currentPeriodCost = replacement ? '14' : '0'
    f.customerRetrieve.mockResolvedValueOnce({ deleted: true })
    expect((await openPortal()).status).toBe(404)
    expect(f.tables.user[0].stripeCustomerId).toBeNull()
    if (replacement) f.tables.user[0].stripeCustomerId = replacement

    const cancel = deletionEvent(created)
    await native.expectDelivery(cancel)
    expect(contract()).toMatchObject({ billingTierId: 'tier_default', stripeSubscriptionId: null })
    expect(contract().metadata.usageSettlements[key]).toMatchObject({
      settled: true,
      subscription: { stripeCustomerId: 'cus_personal' },
    })
    await native.expectDelivery(cancel)
    expect(f.tables.user[0].stripeCustomerId).toBe(replacement)
    expect(f.finalInvoices.map((invoice) => invoice.customer)).toEqual(
      replacement ? ['cus_personal'] : []
    )
    if (replacement) {
      f.mail.mockClear()
      const sub = stripeObject(created)
      const invoice = {
        id: 'final_0',
        amount_due: 400,
        hosted_invoice_url: 'https://invoice.stripe.test/final',
        parent: null,
        metadata: f.finalInvoices[0].metadata,
      }
      await native.expectDelivery(failedInvoice(sub, 1, { ...invoice, customer: replacement }))
      expect(f.mail).not.toHaveBeenCalled()
      updateInvoice('final_0', { status: 'open', attempt_count: 1, amount_remaining: 400 })
      const failed = failedInvoice(sub, 1, invoice)
      await native.expectDelivery([failed, failed])
      expect(recipients()).toEqual(['personal@example.test'])
      expect(ledger('user').billingBlocked).toBe(false)
    }
    expect(invoiced()).toEqual(replacement ? [400] : [])
  }
)

it.each(['existing default', 'open', 'paid'])(
  'preserves usage on a delayed cancellation retry (%s)',
  async (retry) => {
    const existing = retry === 'existing default'
    const first = personalPurchase(false)
    if (!existing) f.tables.subscription = []
    const grant = existing ? '7' : '10'
    f.tables.user[0].stripeCustomerId = 'cus_personal'
    const userId = 'user_123'
    const native = await nativeFixture(userId)
    const second = structuredClone(first)
    second.id = 'event_second'
    stripeObject(second).id = 'sub_second'
    for (const created of [first, second]) {
      await native.expectDelivery(created)
      const fail = !existing && created === first
      if (fail) f.pay.mockRejectedValueOnce(new Error('declined'))
      Object.assign(ledger('user'), {
        currentPeriodCost: fail ? '14' : '4',
        currentPeriodCopilotCost: '2',
        customUsageLimit: '50',
      })
      await native.expectDelivery(failedInvoice(stripeObject(created), 2))
      expect(ledger('user').billingBlocked).toBe(true)
      f.finalInvoices = f.finalInvoices.filter(
        (row) => row.id !== unpaidInvoice(stripeObject(created)).id
      )
      await native.expectDelivery(deletionEvent(created), fail ? 400 : 200)
      await expectDefaultLimit(Number(grant))
      if (fail) {
        expect(f.finalInvoices).toMatchObject([{ status: 'open', auto_advance: true }])
        updateInvoice('final_0', { status: retry, auto_advance: false })
      }
      expect(ledger('user')).toMatchObject({
        currentPeriodCost: '0',
        customUsageLimit: grant,
        lastPeriodCost: fail ? '14' : '4',
        lastPeriodCopilotCost: '2',
      })
    }
    const billingContext = await personalContext()
    await accrueUserUsageCost({ userId, billingContext, cost: 2, reason: 'restored default' })
    expect(Number(ledger('user').currentPeriodCost)).toBe(2)
    await native.expectDelivery(deletionEvent(first))
    expect(Number(ledger('user').currentPeriodCost)).toBe(2)
    expect(ledger('user').grantedOnboardingAllowanceUsd).toBe(grant)
    expect(f.finalInvoices.map((invoice) => invoice.status)).toEqual(existing ? [] : ['paid'])
    expect(f.pay).toHaveBeenCalledTimes(existing ? 0 : retry === 'open' ? 2 : 1)
    expect(f.finalItems).toHaveLength(existing ? 0 : 1)
  }
)

function renew(item: Stripe.SubscriptionItem) {
  item.current_period_start = item.current_period_end
  item.current_period_end += 2_592_000
}
const teamReport = () =>
  getBilling(new NextRequest('http://localhost/api/billing?context=organization&id=org_123'))
const invoiced = (id?: string) =>
  f.finalItems.filter((i) => !id || i.metadata.subscriptionId === id).map((i) => i.amount)

async function paidContract(scope: 'user' | 'pooled' | 'individual' = 'pooled') {
  const team = scope !== 'user'
  const owner = team ? 'organization' : 'user'
  const purchase = await creation(owner)
  if (team) firstTier().usageScope = scope
  await purchase.native.expectDelivery(purchase.value)
  if (team) setupTeamWorkspace()
  const userId = team ? 'member-C' : 'user_123'
  const admit = (actorUserId = userId) =>
    resolveWorkspaceBillingContext({ actorUserId, workspaceId: team ? 'ws' : null })
  type Context = Awaited<ReturnType<typeof admit>>
  const charge = (billingContext: Context, cost: number, isCopilotCharge = false) => {
    const userId = billingContext.billingUserId
    return accrueUserUsageCost({ userId, billingContext, cost, isCopilotCharge, reason: 'usage' })
  }
  const takeover = async (id: string, offset = 1) => {
    const other = stripeEvent(purchase.value.type, { ...structuredClone(purchase.sub), id })
    stripeObject(other).items.data[0].current_period_end += offset
    await purchase.native.expectDelivery([other, updateEvent(other)])
    expect((await admit()).subscription?.stripeSubscriptionId).toBe(id)
    return other
  }
  const balances = () => [
    ledger(owner),
    ...(scope === 'individual' ? f.tables.organization_member_billing_ledger : []),
  ]
  const costs = (field = 'currentPeriodCost') => balances().map((row) => Number(row[field]))
  const limits = (billingContext: Context) => checkServerSideUsageLimits({ userId, billingContext })
  return { ...purchase, userId, admit, balances, charge, takeover, costs, limits }
}

it('initializes a new team before purchase and keeps one ledger on activation', async () => {
  const { native, value } = await creation('organization')
  f.tables.organization_billing_ledger = []
  f.tables.organization_member_billing_ledger = []
  const report = await teamReport()
  expect((await report.json()).data).toMatchObject({ totalCurrentUsage: 0, subscriptionTier: null })
  expect(ledger('organization').currentPeriodCost).toBe('0')
  await native.expectDelivery(value)
  expect(f.tables.organization_billing_ledger).toHaveLength(1)
})

it.each(['active', 'past_due'] as const)(
  'never recreates a missing team ledger after cancellation from %s',
  async (status) => {
    const { native, value, sub } = await creation('organization')
    sub.status = status
    await native.expectDelivery(value)
    const key = usagePeriodKey(contract().metadata.usageSubscription)
    ledger('organization').currentPeriodCost = '58'
    const cancel = deletionEvent(value)
    await native.expectDelivery(cancel)
    expect(contract().metadata.usageSubscription).toBeUndefined()
    expect(contract().metadata.usageSettlements[key]).toMatchObject({
      currentPeriodCost: 58,
      billedOverage: 8,
      settled: true,
    })

    const rows = f.tables.organization_billing_ledger
    f.tables.organization_billing_ledger = []
    const before = structuredClone(f.tables)
    expect((await teamReport()).status).toBe(500)
    expect(f.tables).toEqual(before)
    const replacement = event('cus_team', 'sub_replacement')
    f.mail.mockClear()
    await native.expectDelivery(replacement, 500)
    expect(f.tables).toEqual(before)
    expect(f.mail).not.toHaveBeenCalled()

    f.tables.organization_billing_ledger = rows
    await native.expectDelivery(replacement)
    ledger('organization').currentPeriodCost = '3'
    await native.expectDelivery([replacement, cancel])
    expect(ledger('organization').currentPeriodCost).toBe('3')
    expect(invoiced()).toEqual([800])
    expect(f.pay).toHaveBeenCalledOnce()
  }
)

it.each(['user', 'pooled', 'individual'] as const)(
  'rejects a missing %s payer ledger and settles the restored balance once',
  async (scope) => {
    const { native, value, sub, userId, admit, balances } = await paidContract(scope)
    const billingContext = await admit()
    if (scope === 'user') addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
    if (scope === 'individual') {
      // An unpaid contract still owns the period until cancellation.
      sub.status = 'unpaid'
      await native.expectDelivery(updateEvent(value))
    }
    const cost = scope === 'pooled' ? 58 : 18
    for (const row of balances()) row.currentPeriodCost = String(cost)
    const table = ledgerTable(scope === 'user' ? 'user' : 'organization')
    const rows = f.tables[table]
    f.tables[table] = []
    const before = structuredClone(f.tables)
    const cancel = deletionEvent(value)
    await native.expectDelivery(cancel, 400)
    expect(f.tables).toEqual(before)
    expect(f.finalInvoices).toEqual([])
    expect(await checkServerSideUsageLimits({ userId, billingContext })).toMatchObject({
      isExceeded: true,
      limit: 0,
    })
    if (scope === 'user') {
      await expect(getPersonalBillingSnapshot(userId)).rejects.toThrow('billing ledger is missing')
      await expect(getUserUsageData(userId)).rejects.toThrow('billing ledger is missing')
    } else {
      expect((await teamReport()).status).toBe(500)
    }
    expect(f.tables[table]).toEqual([])
    f.tables[table] = rows
    await native.expectDelivery([cancel, cancel])
    expect(invoiced()).toEqual([800])
    expect(f.pay).toHaveBeenCalledOnce()
  }
)

it.each([0, 2])(
  'keeps pooled debt plus $%i late usage distinct from individual usage at the same anchor',
  async (late) => {
    const { native, value, sub, charge, admit } = await paidContract()
    f.threshold = 20
    const original = await admit()
    await charge(original, 60)
    addTier('individual', 'price_individual', { usageScope: 'individual' })
    sub.items.data[0].price.id = 'price_individual'
    await native.expectDelivery([updateEvent(value), updateEvent(value)])
    await charge(await admit(), 13)
    if (late) await charge(original, late)
    expect(Number(ledger('organization').currentPeriodCost)).toBe(13)
    await native.expectDelivery([deletionEvent(value), deletionEvent(value)])
    expect(invoiced()).toEqual([(10 + late) * 100, 300])
  }
)

it.each(['pooled', 'individual'] as const)(
  'resumes the same %s allowance and invoice when switching back within the period',
  async (scope) => {
    const { native, value, sub, limits, charge, admit, costs } = await paidContract(scope)
    const pooled = scope === 'pooled'
    const cost = pooled ? 60 : 20
    f.threshold = pooled ? 20 : 10
    await charge(await admit(), cost, true)
    if (!pooled) await charge(await admit('owner-B'), 3)
    addTier('other', 'price_other', { usageScope: pooled ? 'individual' : 'pooled' })
    const changePrice = async (price: string) => {
      sub.items.data[0].price.id = price
      await native.expectDelivery([updateEvent(value), updateEvent(value)])
    }
    await changePrice('price_other')
    await charge(await admit(), 4)
    await changePrice('price_monthly')
    const billingContext = await admit()
    expect(await limits(billingContext)).toMatchObject({ currentUsage: cost, isExceeded: true })
    expect(costs()).toEqual(pooled ? [60] : [23, 20, 3])
    expect(costs('currentPeriodCopilotCost')).toEqual(pooled ? [60] : [20, 20, 0])
    expect(Number(ledger('organization').billedOverageThisPeriod)).toBe(pooled ? 0 : 10)
    await charge(billingContext, 2)
    await native.expectDelivery([deletionEvent(value), deletionEvent(value)])
    expect(invoiced()).toEqual(pooled ? [1200] : [1000, 200])
  }
)

it.each([
  [5, 0, 0, 10, 500, false],
  [5, 3, 0, 3, 100, false],
  [20, 10, 2, 3, 300, false],
  [5, 3, 4, 1, 300, true],
] as const)(
  'restores individual usage after pooled billing (initial %i, shared %i, late %i, add %i, cents %i, same row %s)',
  async (initial, shared, late, resumed, cents, same) => {
    const { native, value, admit, costs, charge, takeover, limits } =
      await paidContract('individual')
    const original = await admit()
    const second = late && !same && (await admit('owner-B'))
    await charge(original, initial, true)
    addTier('pool', 'price_pool', { usageScope: 'pooled' })
    const other = shared ? await takeover('sub_pool') : event('cus_team', 'sub_pool')
    if (shared) await charge(await admit(), shared, true)
    const item = stripeObject(other).items.data[0]
    item.price.id = 'price_pool'
    await native.expectDelivery(shared ? updateEvent(other) : other)
    await charge(await admit(), 52, true)
    if (late) await charge(original, late, true)
    if (second) await charge(second, 1, true)
    if (same) item.price.id = 'price_monthly'
    const resume = same ? updateEvent(other) : deletionEvent(other)
    await native.expectDelivery([resume, resume])
    const restored = await admit()
    const id = same ? 'sub_pool' : 'sub_stripe'
    expect(restored.subscription?.stripeSubscriptionId).toBe(id)
    const used = initial + shared + late
    const expected = second ? [used + 1, used, 1] : [used, used]
    for (const field of ['currentPeriodCost', 'currentPeriodCopilotCost'])
      expect(costs(field)).toEqual(expected)
    expect(Number(ledger('organization').billedOverageThisPeriod)).toBe(second ? 22 : 0)
    expect(await limits(restored)).toMatchObject({
      currentUsage: used,
      limit: 10,
      isExceeded: used >= 10,
    })
    await charge(restored, resumed, true)
    expect(await limits(restored)).toMatchObject({ currentUsage: used + resumed, isExceeded: true })
    await native.expectDelivery([deletionEvent(value), deletionEvent(value)])
    if (same) await native.expectDelivery([deletionEvent(other), deletionEvent(other)])
    expect(invoiced('sub_stripe')).toEqual(second ? [1000, 200, cents] : same ? [] : [cents])
    expect(invoiced('sub_pool')).toEqual(second ? [1000, 200] : same ? [200, cents] : [200])
  }
)

it.each(['user', 'pooled', 'individual'] as const)(
  'settles both periods of A after %s handovers A → B → renewed A → C',
  async (scope) => {
    const { native, value, sub, userId, admit, takeover, charge, costs } = await paidContract(scope)
    const personal = scope === 'user'
    const first = await admit()
    await charge(first, scope === 'pooled' ? 45 : 5)
    const b = await takeover('sub_b')
    const middle = await admit()
    await charge(middle, personal ? 1 : 2)
    renew(sub.items.data[0])
    await native.expectDelivery(updateEvent(value))
    await charge(await admit(), 3)
    const c = await takeover('sub_c')
    await charge(await admit(), 3)
    if (personal) {
      // Bypass the mock transaction queue. Only the payer row can serialize these two writers.
      const done = createBarrier()
      const late = (billingContext: typeof first, cost: number) => {
        const lock = vi.fn().mockImplementationOnce(async (id) => {
          expect(id).toBe(userId)
          if (billingContext === middle) await done.promise
        })
        const tx = store(() => f.tables, 'late', lock) as unknown as UsageTransaction
        return accrueUserUsageCost(
          { userId, billingContext, cost, isCopilotCharge: true, reason: 'late' },
          tx
        )
      }
      await Promise.all([late(first, 6).finally(done.release), late(middle, 1)])
    } else await charge(first, 6, true)
    expect(costs()).toEqual(scope === 'pooled' ? [59] : personal ? [19] : [19, 19])
    expect(costs('currentPeriodCopilotCost')).toEqual(
      personal ? [7] : scope === 'pooled' ? [6] : [6, 6]
    )
    if (personal) addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
    for (const created of [value, b, c])
      await native.expectDelivery([deletionEvent(created), deletionEvent(created)])
    expect(invoiced(sub.id)).toEqual([100, 300])
    expect(invoiced('sub_b')).toEqual([200])
    expect(invoiced('sub_c')).toEqual([300])
  }
)

it.each([
  ['pooled', 'forward'],
  ['individual', 'forward'],
  ['pooled', 'reverse'],
  ['individual', 'return'],
] as const)(
  'settles shared late charges across three ranked %s contracts (%s)',
  async (scope, order) => {
    const { native, value, admit, takeover, charge, limits, costs } = await paidContract(scope)
    const original = await admit()
    const initial = scope === 'pooled' ? 48 : 8
    await charge(original, initial)
    const b = await takeover('sub_b')
    const middle = await admit()
    await charge(middle, 3)
    const c = await takeover('sub_c', 2)
    await charge(await admit(), 3)
    if (order === 'return') {
      stripeObject(b).items.data[0].current_period_end += 2
      await native.expectDelivery(updateEvent(b))
    }
    const current = await admit()
    expect(current.subscription?.stripeSubscriptionId).toBe(order === 'return' ? 'sub_b' : 'sub_c')
    const reverse = order === 'reverse'
    for (const context of reverse ? [middle, original] : [original, middle])
      await charge(context, 4, true)
    const currentUsage = initial + 14
    expect(await limits(current)).toMatchObject({ currentUsage, isExceeded: true })
    expect(costs()).toEqual(scope === 'pooled' ? [62] : [22, 22])
    expect(costs('currentPeriodCopilotCost')).toEqual(scope === 'pooled' ? [8] : [8, 8])
    for (const created of [value, b, c])
      await native.expectDelivery([deletionEvent(created), deletionEvent(created)])
    expect(invoiced('sub_stripe')).toEqual([200])
    expect(invoiced('sub_b')).toEqual(reverse ? [500, 200] : [700])
    expect(invoiced('sub_c')).toEqual([300])
  }
)

it.each([
  ['pooled', 60, 2, false, null, [1200], 300],
  ['pooled', 60, 2, false, 12, [1200, 1000], 300],
  ['individual', 20, 2, false, 12, [1000, 200, 1000], 300],
  ['individual', 2, 4, false, 0, [900], 0],
  ['pooled', 48, 4, true, null, [200], 300],
  ['pooled', 48, 4, false, null, [200], 300],
  ['individual', 8, 4, true, null, [200], 300],
  ['individual', 8, 4, false, null, [200], 300],
  ['individual', 8, 4, false, 2, [200, 1000], 300],
  ['individual', 5, 4, false, null, [], 200],
] as const)(
  'shares ranked %s usage (initial %i, extra %i, early %s, billed on return %s)',
  async (scope, cost, extra, early, billedOnReturn, invoices, nextCents) => {
    const { native, value, sub, charge, admit, takeover, costs } = await paidContract(scope)
    f.threshold = scope === 'pooled' ? 20 : 10
    const original = await admit()
    await charge(original, cost)
    if (early) await charge(original, extra, true)
    const other = await takeover('sub_next')
    await charge(await admit(), 3)
    if (!early) await charge(original, extra, true)
    const checkBalances = () => {
      const expected = (n: number) => (scope === 'pooled' ? [n] : [n, n])
      expect(costs()).toEqual(expected(cost + 3 + extra))
      expect(costs('currentPeriodCopilotCost')).toEqual(expected(extra))
    }
    checkBalances()
    if (billedOnReturn !== null) {
      sub.items.data[0].current_period_end += 2
      await native.expectDelivery([updateEvent(value), updateEvent(value)])
      const resumed = await admit()
      expect(resumed.subscription?.stripeSubscriptionId).toBe(sub.id)
      checkBalances()
      expect(Number(ledger('organization').billedOverageThisPeriod)).toBe(billedOnReturn)
      await charge(resumed, 10)
      expect(Number(ledger('organization').currentPeriodCost)).toBe(cost + 13 + extra)
    }
    await native.expectDelivery([deletionEvent(value), deletionEvent(value), deletionEvent(other)])
    expect(f.finalItems.map(({ amount, metadata }) => [metadata.subscriptionId, amount])).toEqual([
      ...invoices.map((amount) => [sub.id, amount]),
      ...(nextCents ? [['sub_next', nextCents]] : []),
    ])
  }
)

it.each([
  ['pooled', 10, [1700], null],
  ['individual', 10, [1700], null],
  ['pooled', 16, [], null],
  ['individual', 30, [], null],
  ['pooled', 8, [2700], null],
  ['individual', 5, [2200], null],
  ['pooled', 16, [1000], 'paid'],
  ['pooled', 16, [1000], 'lost'],
] as const)(
  'keeps continuing %s usage at $%i per seat after a ranked return (invoices %j, acknowledgement %s)',
  async (scope, allowance, invoices, issued) => {
    const { native, value, sub, charge, admit, takeover, costs } = await paidContract(scope)
    f.threshold = issued ? 10 : 20
    if (issued === 'lost')
      f.afterCommit.mockImplementationOnce(() => {
        f.failCommit = true
      })
    const original = await admit()
    await charge(original, scope === 'pooled' ? 60 : 20, true)
    f.failCommit = false
    expect(invoiced(sub.id)).toEqual(issued ? [1000] : [])
    expect(Number(ledger('organization').billedOverageThisPeriod)).toBe(issued === 'paid' ? 10 : 0)
    const other = await takeover('sub_next')
    await charge(await admit(), 3, true)
    await native.expectDelivery([deletionEvent(other), deletionEvent(other)])
    expect((await admit()).subscription?.stripeSubscriptionId).toBe(sub.id)
    firstTier().includedUsageLimitUsd = String(allowance)
    for (const field of ['currentPeriodCost', 'currentPeriodCopilotCost'])
      expect(costs(field)).toEqual(scope === 'pooled' ? [63] : [23, 23])
    await charge(await admit(), 7, true)
    await native.expectDelivery([deletionEvent(value), deletionEvent(value)])
    expect(invoiced('sub_next')).toEqual([300])
    expect(invoiced(sub.id)).toEqual(invoices)
    const receipt = contract().metadata.usageSettlements[usagePeriodKey(original.subscription!)]
    expect(receipt).toMatchObject({ settled: true, billedOverage: (invoices[0] ?? 0) / 100 })
  }
)

it.each(['pooled', 'individual'] as const)(
  'BR1 ranks %s vs pooled consistently for reads, seats, usage and payment',
  async (scope) => {
    const { native, value, sub } = await creation('organization')
    setupTeamWorkspace()
    Object.assign(firstTier(), { seatMaximum: 10, usageScope: scope, canConfigureSso: true })
    addTier('pool', 'price_pool', { usageScope: 'pooled' })
    const other = event('cus_team', 'sub_earlier')
    const second = stripeObject(other)
    second.metadata = {}
    second.status = 'incomplete'
    sub.items.data[0].quantity = 2
    second.items.data[0].quantity = 10
    second.items.data[0].price.id = 'price_pool'
    sub.status = 'incomplete'
    f.tables.organization_billing_ledger = []
    await native.expectDelivery([value, other])
    const [a, b] = f.tables.subscription
    a.id = 'A'
    b.id = 'B'
    sub.status = second.status = 'active'
    const tie = scope === 'pooled'
    if (!tie) second.items.data[0].current_period_end--
    await native.expectDelivery([updateEvent(value), updateEvent(other)])
    const [winner, loser] = tie ? [sub, second] : [second, sub]
    const userId = 'member-C'
    const admit = () => resolveWorkspaceBillingContext({ actorUserId: userId, workspaceId: 'ws' })
    const limits = async () => checkServerSideUsageLimits({ userId, billingContext: await admit() })
    await requireOrganizationSsoEnabled('org_123')
    for (const count of [1, 2]) {
      f.tables.subscription.reverse()
      await native.expectDelivery([updateEvent(value), updateEvent(other)])
      expect(
        f.tables.subscription.filter((row) => row.metadata.usageSubscription).map((row) => row.id)
      ).toEqual([tie ? 'A' : 'B'])
      expect(await validateSeatAvailability('org_123')).toMatchObject({
        canInvite: !tie,
        maxSeats: tie ? 2 : 10,
      })
      const billingContext = await admit()
      expect(billingContext.subscription?.stripeSubscriptionId).toBe(winner.id)
      await accrueUserUsageCost({ userId, billingContext, cost: 1, reason: 'execution' })
      await native.expectDelivery(failedInvoice(loser, 2))
      expect(await limits()).toMatchObject({ currentUsage: count, isExceeded: false })
      await native.expectDelivery(failedInvoice(winner, 2))
      await native.expectDelivery([paidInvoice(loser), updateEvent(tie ? other : value)])
      expect((await limits()).isExceeded).toBe(true)
      f.finalInvoices = [unpaidInvoice(winner), unpaidInvoice(winner, 'uncollectible')]
      await native.expectDelivery(paidInvoice(winner))
      f.finalInvoices.shift()
      await native.expectDelivery(updateEvent(tie ? value : other))
      expect((await limits()).isExceeded).toBe(true)
      f.finalInvoices = []
      await native.expectDelivery(paidInvoice(winner))
      expect((await limits()).isExceeded).toBe(false)
    }
    if (tie) {
      second.items.data[0].current_period_start++
      await native.expectDelivery(updateEvent(other))
      expect((await admit()).subscription?.id).toBe('B')
      expect(await limits()).toMatchObject({ currentUsage: 2 })
      expect(
        Object.values(
          f.tables.subscription.find((row) => row.id === 'A')!.metadata.usageSettlements
        )
      ).toMatchObject([{ currentPeriodCost: 2 }])
    }
  }
)

function cycleInvoice(sub: Stripe.Subscription, start: number) {
  const item = sub.items.data[0]
  const line = {
    pricing: { price_details: { price: item.price.id } },
    parent: { subscription_item_details: { subscription: sub.id, proration: false } },
    period: { start, end: item.current_period_end },
  }
  return stripeEvent('invoice.finalized', {
    customer: sub.customer,
    billing_reason: 'subscription_cycle',
    parent: { subscription_details: { subscription: sub.id } },
    lines: {
      data: [
        {
          ...line,
          pricing: { price_details: { price: 'price_addon' } },
          period: { start: start - 1 },
        },
        line,
      ],
    },
  })
}

it.each(['invoice', 'update'])(
  'bills the outgoing overage on a scheduled plan change with %s first',
  async (first) => {
    const { native, sub, value } = await paidContract()
    const key = usagePeriodKey(contract().metadata.usageSubscription)
    ledger('organization').currentPeriodCost = '58'
    addTier('next', 'price_next', { includedUsageLimitUsd: '100' })
    const item = sub.items.data[0]
    item.price.id = 'price_next'
    renew(item)
    const invoice = cycleInvoice(sub, item.current_period_start)
    const update = updateEvent(value)
    if (first === 'update') await native.expectDelivery(update)
    else f.currentSubscriptions.set(sub.id, structuredClone(sub))
    await native.expectDelivery(invoice)
    expect(contract().billingTierId).toBe('next')
    expect(ledger('organization').currentPeriodCost).toBe('0')
    expect(contract().metadata.usageSettlements[key]).toMatchObject({
      settled: true,
      billedOverage: 8,
    })
    ledger('organization').currentPeriodCost = '3'
    await native.expectDelivery([update, invoice])
    expect(invoiced()).toEqual([800])
    expect(ledger('organization').currentPeriodCost).toBe('3')
  }
)

it.each(['extended', 'renewed'])(
  'rechecks a concurrently %s period under the renewal lock',
  async (kind) => {
    const { native, sub, value, admit, userId } = await paidContract()
    ledger('organization').currentPeriodCost = '58'
    const billingContext = await admit()
    const item = sub.items.data[0]
    const boundary = item.current_period_end
    if (kind === 'renewed') item.current_period_start = boundary
    item.current_period_end += 2_592_000
    const invoice = cycleInvoice(sub, boundary)
    const { promise, release } = createBarrier()
    f.afterLock.mockClear().mockReturnValueOnce(promise)
    const update = native.expectDelivery(updateEvent(value))
    await vi.waitFor(() => expect(f.afterLock).toHaveBeenCalled())
    f.queries = []
    const delivery = native.expectDelivery(invoice)
    await vi
      .waitFor(() => expect(f.queries.some((q) => q.sql.includes(' @? '))).toBe(true))
      .finally(release)
    await Promise.all([update, delivery])
    await native.expectDelivery(invoice)
    if (kind === 'renewed') {
      expect(invoiced()).toEqual([800])
      expect(ledger('organization').currentPeriodCost).toBe('0')
    } else {
      await accrueUserUsageCost({ userId, billingContext, cost: 1, reason: 'still live' })
      expect(ledger('organization').currentPeriodCost).toBe(59)
      expect(contract().metadata.usageSettlements).toBeUndefined()
      expect(f.finalInvoices).toHaveLength(0)
    }
  }
)

it.each([
  ['user', 13],
  ['individual', 13],
  ['individual', 8],
  ['pooled', 48],
] as const)(
  'rotates %s usage of $%i once per renewal in either webhook order',
  async (scope, cost) => {
    const { native, value, sub, userId, admit, balances } = await paidContract(scope)
    const owner = scope === 'user' ? 'user' : 'organization'
    for (const row of balances())
      Object.assign(row, usageCosts(String(cost), '2'), { totalCost: String(cost) })
    if (cost === 13) ledger(owner).billedOverageThisPeriod = '1'
    const billingContext = await admit()
    const item = sub.items.data[0]
    for (const invoiceFirst of [true, false]) {
      renew(item)
      const invoice = cycleInvoice(sub, item.current_period_start)
      const updated = updateEvent(value)
      if (invoiceFirst) {
        const before = structuredClone(f.tables)
        await native.expectDelivery(
          stripeEvent('invoice.finalized', { ...invoice.data.object, customer: 'cus_other' })
        )
        // A signed invoice alone cannot advance an unconfirmed subscription.
        await native.expectDelivery(invoice, 400)
        expect(f.tables).toEqual(before)
        f.currentSubscriptions.set(sub.id, structuredClone(sub))
        f.failCommit = true
        await native.expectDelivery(invoice, 400)
        f.failCommit = false
        expect(f.tables).toEqual(before)
        expect(f.finalItems).toHaveLength(0)
        await native.expectDelivery(invoice)
        const fresh = { userId, billingContext: await admit() }
        expect(await checkServerSideUsageLimits(fresh)).toMatchObject({
          currentUsage: 0,
          isExceeded: false,
          limit: scope === 'pooled' ? 50 : 10,
        })
        await accrueUserUsageCost({ ...fresh, cost: 3, isCopilotCharge: true, reason: 'new work' })
        expect(invoiced()).toEqual(cost === 13 ? [200] : [])
        expect(Number(ledger(owner).currentPeriodCost)).toBe(3)
        expect(fresh.billingContext.subscription).toMatchObject({
          periodStart: new Date(item.current_period_start * 1000),
          periodEnd: new Date(item.current_period_end * 1000),
        })
        await accrueUserUsageCost({ userId, billingContext, cost: 1, reason: 'late work' })
      }
      const events = invoiceFirst ? [invoice, updated] : [updated, invoice]
      await native.expectDelivery([...events, ...events])
      for (const row of balances())
        expect(row).toMatchObject({
          totalCost: cost + 4,
          lastPeriodCost: invoiceFirst ? String(cost) : 3,
          lastPeriodCopilotCost: invoiceFirst ? '2' : 3,
          currentPeriodCost: invoiceFirst ? 3 : '0',
          currentPeriodCopilotCost: invoiceFirst ? 3 : '0',
        })
      expect(ledger(owner).billedOverageThisPeriod).toBe('0')
      expect(invoiced()).toEqual(cost === 13 ? [200, 100] : [])
    }
  }
)

it.each(owners)(
  'settles a shortened %s period once, even with reordered invoices',
  async (owner) => {
    const { native, created, completed } = await checkoutFixture(owner)
    await native.expectDelivery(completed)
    const previous = contract().metadata.usageSubscription
    const item = stripeObject(created).items.data[0]
    if (owner === 'user') {
      addTier('paid', 'price_paid', {
        isDefault: false,
        monthlyPriceUsd: '49',
        includedUsageLimitUsd: '10',
      })
      item.price.id = 'price_paid'
    } else {
      item.price.id = 'price_yearly'
      item.price.recurring!.interval = 'year'
    }
    item.current_period_start += 86400
    item.current_period_end = item.current_period_start + (owner === 'user' ? 2592000 : 31536000)
    ledger(owner).currentPeriodCost = String(getSubscriptionUsageAllowanceUsd(previous) + 8)
    const updated = updateEvent(created)
    const invoice = stripeEvent('invoice.finalized', {
      customer: previous.stripeCustomerId,
      billing_reason: 'subscription_update',
      parent: { subscription_details: { subscription: previous.stripeSubscriptionId } },
      lines: { data: [] },
    })
    await native.expectDelivery(invoice)
    expect(f.finalItems).toHaveLength(0)
    f.failCommit = true
    await native.expectDelivery(updated, 500)
    expect(f.finalInvoices).toHaveLength(0)
    f.failCommit = false
    await native.expectDelivery(updated)
    expect(invoiced()).toEqual([800])
    expect(ledger(owner).currentPeriodCost).toBe('0')
    ledger(owner).currentPeriodCost = '3'
    await native.expectDelivery([updated, invoice])
    expect(ledger(owner).currentPeriodCost).toBe('3')
    expect(f.finalInvoices.map((invoice) => invoice.status)).toEqual(['paid'])
    expect(contract().metadata.usageSettlements[usagePeriodKey(previous)].settled).toBe(true)
  }
)

it('shares the remaining onboarding grant across retained workflow and restored usage', async () => {
  const userId = 'user_123'
  const { native, created, completed } = await checkoutFixture()
  const billingContext = await personalContext()
  const check = () => checkServerSideUsageLimits({ userId, billingContext })
  const key = usagePeriodKey(billingContext.subscription!)
  await native.expectDelivery(completed)
  ledger('user').currentPeriodCost = '9'
  expect(await check()).toMatchObject({ isExceeded: false, currentUsage: 3, limit: 10 })
  await native.expectDelivery(deletionEvent(created))
  const live = { userId, billingContext: await personalContext(), reason: 'restored default' }
  await accrueUserUsageCost({ ...live, cost: 5 })
  expect(await check()).toMatchObject({ isExceeded: false, currentUsage: 3, limit: 5 })
  await accrueUserUsageCost({ ...live, cost: 2 })
  expect(await check()).toMatchObject({ isExceeded: true, currentUsage: 3 })
  await accrueUserUsageCost({ userId, billingContext, cost: 1, reason: 'late workflow charge' })
  expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe(4)
  expect(ledger('user').currentPeriodCost).toBe(7)
  expect((await check()).isExceeded).toBe(true)
  expect((await checkServerSideUsageLimits(live)).isExceeded).toBe(true)
})

it('reports the repaired grant and ledger in the first read of a canceled native default row', async () => {
  const { native, created, completed } = await checkoutFixture()
  const subscription = contract().metadata.usageSubscription
  const admitted = { subscription, currentUsage: 3, onboardingAllowanceUsd: 10 }
  await native.expectDelivery(completed)
  Object.assign(ledger('user'), { currentPeriodCost: '4', customUsageLimit: '50' })
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  let firstRead
  f.afterCommit.mockImplementation(async () => {
    if (!contract().metadata.usageSettlements?.[key]?.settled) return
    f.afterCommit.mockReset()
    firstRead = await getPersonalBillingSnapshot('user_123')
  })
  await native.expectDelivery(deletionEvent(created))
  expect(firstRead).toMatchObject({
    subscription: { stripeSubscriptionId: null },
    currentPeriodCost: 0,
    limit: 7,
    isExceeded: false,
  })
  expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('7')
  expect(await getUserUsageData('user_123', admitted)).toMatchObject({
    currentUsage: 3,
    limit: 10,
    billingPeriodStart: admitted.subscription.periodStart,
  })
})
it.each([
  { read: getUserUsageData, expected: expect.objectContaining({ currentUsage: 0, limit: 7 }) },
  {
    read: getUserUsageLimitInfo,
    expected: expect.objectContaining({ currentLimit: 7, minimumLimit: 7 }),
  },
])('reads post-restoration stats in $read.name', async ({ read, expected }) => {
  const { native, completed, created } = await checkoutFixture()
  await native.expectDelivery(completed)
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  contract().status = 'canceled'
  Object.assign(ledger('user'), {
    currentPeriodCost: '4',
    currentPeriodCopilotCost: '2',
    customUsageLimit: '50',
  })
  expect(await read('user_123')).toEqual(expected)
  expect(contract().metadata.usageSettlements[key].ledgerReset).toBe(true)
  ledger('user').currentPeriodCost = '1'
  await native.expectDelivery(deletionEvent(created))
  expect(ledger('user')).toMatchObject({
    currentPeriodCost: '1',
    lastPeriodCost: '4',
    lastPeriodCopilotCost: '2',
  })
})

it('waits for cancellation on the paid row before locking the inactive default', async () => {
  const { native, value, userId } = await paidContract('user')
  const paid = contract().id
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  const tier = addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
  const id = `sub_default_${userId}`
  f.tables.subscription.push({
    id,
    referenceType: 'user',
    referenceId: userId,
    billingTierId: tier.id,
    status: 'canceled',
  })
  Object.assign(ledger('user'), usageCosts('14', '2'))

  const waiting = createBarrier()
  const committed = createBarrier()
  const locks: string[] = []
  let read: ReturnType<typeof getActiveSubscriptionForReference> | undefined
  f.afterCommit.mockImplementation(async () => {
    if (!contract().metadata.usageSettlements?.[key]?.settled) return
    f.afterCommit.mockReset().mockImplementationOnce(committed.release)
    f.afterLock.mockImplementationOnce(async (locked) => {
      expect.soft(locked).toBe(paid)
      // Run the reader outside the fixture's transaction queue while the finalizer holds paid.
      const reader = store(
        () => f.tables,
        'reader',
        async (requested) => {
          locks.push(requested)
          if (requested === paid) {
            waiting.release()
            await committed.promise
          }
        }
      )
      read = getActiveSubscriptionForReference(
        { referenceType: 'user', referenceId: userId },
        reader as unknown as typeof db
      )
      await Promise.race([waiting.promise, read])
      expect.soft(locks).toEqual([userId, paid])
    })
  })
  await native.expectDelivery(deletionEvent(value))
  await expect(read).resolves.toMatchObject({ id, status: 'active' })
  expect(locks).toEqual([userId, paid, id])
  expect(ledger('user')).toMatchObject({
    currentPeriodCost: '0',
    lastPeriodCost: '14',
    lastPeriodCopilotCost: '2',
  })
  expect(invoiced()).toEqual([400])
})

it('restores a default before cancellation delivery for a separate paid row', async () => {
  const { userId, native, value } = await paidContract('user')
  addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
  contract().status = 'canceled'
  Object.assign(ledger('user'), usageCosts('4', '2'))
  expect(await getUserUsageData(userId)).toMatchObject({ currentUsage: 0, lastPeriodCost: 4 })
  ledger('user').currentPeriodCost = '1'
  await native.expectDelivery(deletionEvent(value))
  expect(ledger('user')).toMatchObject({
    currentPeriodCost: '1',
    lastPeriodCost: '4',
    lastPeriodCopilotCost: '2',
  })
})

it.each(owners)('writes only finite %s limits', async (owner) => {
  const personal = owner === 'user'
  await paidContract(personal ? 'user' : 'pooled')
  firstTier().canEditUsageLimit = true
  const edit = (limit: number) =>
    personal
      ? updateUserUsageLimit('user_123', limit)
      : updateOrganizationUsageLimit('org_123', limit)
  f.writes.mockClear()
  expect((await edit(Number.POSITIVE_INFINITY)).success).toBe(false)
  if (!personal) expect((await edit(Number.MAX_VALUE)).success).toBe(false)
  expect(f.writes).not.toHaveBeenCalled()
  expect((await edit(100)).success).toBe(true)
})

it('keeps cumulative sub-cent usage without reporting a phantom threshold invoice', async () => {
  const { charge, admit } = await paidContract('user')
  const billingContext = await admit()
  f.threshold = 0
  await charge(billingContext, 10.004)
  expect(Number(ledger('user').billedOverageThisPeriod)).toBeCloseTo(0.004, 6)
  expect(f.finalInvoices).toHaveLength(0)
  await charge(billingContext, 0.006)
  expect(invoiced()).toEqual([1])
})
it.each(['user', 'pooled', 'individual'] as const)(
  'applies an allowance edit to the current %s balance without a new period',
  async (scope) => {
    const { limits, charge, admit, balances, value, native } = await paidContract(scope)
    const billingContext = await admit()
    for (const row of balances()) Object.assign(row, usageCosts('19', '3'))
    balances()[0].billedOverageThisPeriod = '1'
    if (scope === 'user') addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
    firstTier().includedUsageLimitUsd = '20'
    expect(await limits(billingContext)).toMatchObject({
      currentUsage: 19,
      limit: scope === 'pooled' ? 100 : 20,
      isExceeded: false,
    })
    await charge(billingContext, 2)
    await native.expectDelivery([updateEvent(value), updateEvent(value)])
    for (const row of balances())
      expect(row).toMatchObject({ currentPeriodCost: 21, currentPeriodCopilotCost: '3' })
    expect(balances()[0].billedOverageThisPeriod).toBe('1')
    expect(contract().metadata.usageSettlements).toBeUndefined()
    expect(f.finalInvoices).toHaveLength(0)
    await native.expectDelivery(deletionEvent(value))
    expect(f.finalInvoices).toHaveLength(0)
  }
)

it.each([
  ['seats', 39],
  ['seats', 79],
  ['allowance', 79],
  ['individual', 79],
  ['custom', 79],
  ['retained', 79],
  ['personal downgrade', 79],
  ['personal upgrade', 79],
  ['personal custom', 79],
  ['personal custom retained', 79],
] as const)(
  'checks workflow warnings against the period limit (%s, $%i)',
  async (change, before) => {
    const individual = change === 'individual'
    const personal = change.startsWith('personal')
    firstTier().seatMaximum = 10
    const { userId, admit, balances, native, sub, value } = await paidContract(
      personal ? 'user' : individual ? 'individual' : 'pooled'
    )
    const context = await admit()
    for (const row of balances()) row.currentPeriodCost = String(before)
    if (personal) {
      firstTier().displayName = 'Original'
      if (change.includes('custom')) ledger('user').customUsageLimit = '100'
      else firstTier().includedUsageLimitUsd = change === 'personal downgrade' ? '1000' : '100'
    } else if (change === 'seats') contract().seats = 10
    else if (change === 'custom') f.tables.organization[0].orgUsageLimit = '100'
    else firstTier().includedUsageLimitUsd = individual ? '100' : '20'
    const retained = change === 'retained' || (personal && change !== 'personal custom')
    if (retained) {
      const item = sub.items.data[0]
      renew(item)
      if (!personal) item.quantity = 6
      await native.expectDelivery(updateEvent(value))
      firstTier().displayName = 'Next'
      firstTier().includedUsageLimitUsd = change === 'personal downgrade' ? '100' : '1000'
      if (personal) ledger('user').customUsageLimit = '0'
    }
    f.mail.mockClear()
    f.render.mockClear()
    const usage = await db.transaction((tx) =>
      accrueUserUsageCost(
        { userId, billingContext: context, cost: 2, reason: 'workflow_execution' },
        tx
      )
    )
    expect(usage).toEqual({ currentUsageBefore: before, currentUsageAfter: before + 2, retained })
    await executionLogger.notifyWorkflowUsage({
      context,
      workflowId: 'workflow',
      accrued: { ...usage!, costDelta: 2 },
    })
    if (before === 39 || change === 'personal downgrade')
      return expect(f.mail).not.toHaveBeenCalled()
    expect(recipients()).toEqual([
      personal ? 'personal@example.test' : individual ? 'c@example.test' : 'b@example.test',
    ])
    expect(f.render).toHaveBeenCalledWith(
      expect.objectContaining({
        currentUsage: 81,
        limit: 100,
        percentUsed: 81,
        planName: personal ? 'Original' : 'Studio team',
      })
    )
  }
)

it.each([
  [6, true],
  [4, true],
  [6, false],
] as const)(
  'keeps one pooled balance when five seats change to %i (webhook %s)',
  async (seats, delivered) => {
    const { native, value, sub, admit, charge, limits } = await paidContract()
    const original = await admit()
    const billed = seats === 6 ? 0 : 5
    Object.assign(ledger('organization'), {
      currentPeriodCost: '40',
      billedOverageThisPeriod: String(billed),
    })
    const response = await updateSeats(
      new NextRequest('http://localhost/api/organizations/org_123/seats', {
        method: 'PUT',
        body: JSON.stringify({ seats }),
      }),
      { params: Promise.resolve({ id: 'org_123' }) }
    )
    expect(response.status).toBe(200)
    const changed = stripeEvent(value.type, f.currentSubscriptions.get(sub.id)!)
    const billingContext = await admit()
    expect(billingContext.subscription?.seats).toBe(seats)
    await charge(billingContext, 5)
    if (delivered) {
      firstTier().seatMaximum = seats - 1
      await native.expectDelivery([updateEvent(changed), updateEvent(changed)])
    }
    expect(contract().metadata.usageSettlements).toBeUndefined()
    expect(Number(ledger('organization').billedOverageThisPeriod)).toBe(billed)
    expect(await limits(original)).toMatchObject({ currentUsage: 45, limit: seats * 10 })
    await charge(original, 55)
    const overage = 100 - seats * 10
    expect(Number(ledger('organization').currentPeriodCost)).toBe(100)
    expect(Number(ledger('organization').billedOverageThisPeriod)).toBe(overage)
    await native.expectDelivery(deletionEvent(changed))
    expect(invoiced()).toEqual([(overage - billed) * 100])
  }
)

it.each([
  ['personal', 2],
  ['fixed', 4],
  ['minimum', 1],
  ['maximum', 9],
  ['fractional', 2.5],
] as const)('validates %s seats on initialized updates', async (rule, quantity) => {
  const owner = rule === 'personal' ? 'user' : 'organization'
  const { native, value, sub } = await activation('created', owner)
  if (rule === 'fixed') Object.assign(firstTier(), { seatMode: 'fixed', seatCount: 5 })
  await native.expectDelivery(value)
  ledger(owner).currentPeriodCost = '3'
  f.mail.mockClear()
  const before = structuredClone(f.tables)
  const item = sub.items.data[0]
  item.quantity = quantity
  item.current_period_end += 100
  await native.expectDelivery(updateEvent(value), 500)
  expect(f.tables).toEqual(before)
  item.quantity = before.subscription[0].seats
  if (rule === 'maximum') firstTier().seatMaximum = 4
  await native.expectDelivery(updateEvent(value))
  expect(contract().periodEnd).toEqual(new Date(item.current_period_end * 1000))
  expect(ledger(owner).currentPeriodCost).toBe('3')
  expect(f.mail).not.toHaveBeenCalled()
})

it.each(['card', 'before cancellation', 'after cancellation'])(
  'reconciles confirmed team payments once (%s)',
  async (when) => {
    const { native, value, sub, charge, admit } = await paidContract()
    if (when !== 'card') {
      sub.collection_method = 'send_invoice'
      sub.days_until_due = 14
      await native.expectDelivery(updateEvent(value))
    }
    await charge(await admit(), 61)
    expect(f.finalInvoices).toMatchObject([{ status: when === 'card' ? 'paid' : 'open' }])
    if (when === 'before cancellation') await native.expectDelivery(payInvoice('final_0'))
    if (when === 'after cancellation') ledger('organization').currentPeriodCost = '64'
    await native.expectDelivery(deletionEvent(value))
    if (when === 'after cancellation') {
      const last = payInvoice('final_1')
      const open = f.finalInvoices[0]
      await native.expectDelivery([
        last,
        last,
        stripeEvent('invoice.payment_succeeded', open),
        stripeEvent('invoice.payment_succeeded', { ...open, status: 'paid', customer: 'other' }),
      ])
      await native.expectDelivery(payInvoice('final_0'))
    }
    expect(invoiced()).toEqual(when === 'after cancellation' ? [1100, 300] : [1100])
  }
)

it('keeps pooled usage consistent for spending, both reports and threshold billing', async () => {
  const { native, value, sub, userId, admit, charge, limits } = await paidContract()
  f.tables.organization[0].orgUsageLimit = '100'
  await charge(await admit(), 55)
  const billingContext = await admit()
  await charge(await admit(), 1)
  expect(ledger('organization').currentPeriodCost).toBe(56)
  expect(await limits(billingContext)).toMatchObject({
    currentUsage: 56,
    limit: 100,
    isExceeded: false,
  })
  const billing = await teamReport()
  const usage = await getUsage(
    new NextRequest('http://localhost/api/usage?context=organization&organizationId=org_123')
  )
  for (const response of [billing, usage])
    expect((await response.json()).data).toMatchObject({
      totalCurrentUsage: 56,
      totalUsageLimit: 100,
    })
  expect(f.finalInvoices).toEqual([])
  await charge(await admit(), 4)
  expect(f.finalItems).toMatchObject([
    {
      amount: 1000,
      metadata: {
        subscriptionId: sub.id,
        type: 'overage_threshold_billing',
        currentPeriodCost: '60.00',
        usageAllowance: '50.00',
        currentOverage: '10.00',
      },
    },
  ])
  await checkAndBillOverageThreshold({ userId, billingContext })
  expect(ledger('organization')).toMatchObject({
    currentPeriodCost: 60,
    billedOverageThisPeriod: 10,
  })
  await native.expectDelivery(deletionEvent(value))
  expect(f.finalInvoices).toHaveLength(1)
  expect(f.pay).toHaveBeenCalledOnce()
})

it.each([20, 60])('BR5 hands over $%i atomically before final settlement', async (cost) => {
  const { native, value, sub, charge, limits, admit } = await paidContract()
  const extra = event('cus_team', 'sub_extra')
  stripeObject(extra).items.data[0].current_period_end--
  await native.expectDelivery(extra)
  ledger('organization').currentPeriodCost = String(cost)
  const cancel = deletionEvent(value)
  const before = structuredClone(f.tables)
  f.failure = 'usage'
  await native.expectDelivery(cancel, 400)
  expect(f.tables).toEqual(before)
  f.failure = ''
  const { promise, release } = createBarrier()
  f.afterLock.mockClear().mockReturnValueOnce(promise)
  f.afterCommit.mockImplementationOnce(async () => {
    const billingContext = await admit()
    expect(billingContext.subscription?.stripeSubscriptionId).toBe('sub_extra')
    expect(await limits(billingContext)).toMatchObject({
      currentUsage: 0,
      limit: 50,
      isExceeded: false,
    })
    await charge(billingContext, 3)
  })
  if (cost > 50) f.pay.mockRejectedValueOnce(new Error('declined'))
  const delivery = native.deliver(cancel)
  await vi.waitFor(() => expect(f.afterLock).toHaveBeenCalledOnce())
  const original = await admit().finally(release)
  expect(original.subscription?.stripeSubscriptionId).toBe(sub.id)
  expect((await delivery).status).toBe(cost > 50 ? 400 : 200)
  if (cost > 50) expect(f.finalInvoices).toMatchObject([{ status: 'open' }])
  expect(await limits(original)).toMatchObject({
    currentUsage: cost,
    limit: 50,
    isExceeded: cost >= 50,
  })
  if (cost < 50) await charge(original, 1)
  await native.expectDelivery(cancel)
  const retained = contract().metadata.usageSettlements[usagePeriodKey(original.subscription!)]
  expect(retained).toMatchObject({ currentPeriodCost: cost < 50 ? 21 : 60, settled: true })
  expect(f.finalInvoices.map((i) => i.status)).toEqual(cost > 50 ? ['paid'] : [])
  expect(ledger('organization').currentPeriodCost).toBe(3)
  expect(invoiced()).toEqual(cost > 50 ? [1000] : [])
})

it.each(owners.flatMap((owner) => [true, false].map((first) => ({ owner, first }))))(
  'BR1 charges overlapping $owner contracts once (original canceled first: $first)',
  async ({ owner, first }) => {
    const personal = owner === 'user'
    const { native, value, charge, admit } = await paidContract(personal ? 'user' : 'pooled')
    if (personal) addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
    const extra = structuredClone(value)
    Object.assign(stripeObject(extra), { id: 'sub_extra', metadata: {} })
    const cost = personal ? 20 : 60
    f.threshold = 20
    const original = await admit()
    await charge(original, cost)
    stripeObject(extra).items.data[0].current_period_end--
    await native.expectDelivery([extra, extra, updateEvent(extra)])
    expect(f.tables.subscription).toHaveLength(2)
    expect(f.tables.subscription[1].metadata.usageSubscription).toBeUndefined()
    const cancel = deletionEvent(first ? value : extra)
    await native.expectDelivery([cancel, cancel])
    if (first) {
      const billingContext = await admit()
      expect(billingContext.subscription?.stripeSubscriptionId).toBe('sub_extra')
      await charge(billingContext, 3)
      await native.expectDelivery([
        cancel,
        stripeEvent('invoice.payment_succeeded', f.finalInvoices[0]),
      ])
      expect(Number(ledger(owner).currentPeriodCost)).toBe(3)
    } else expect(Number(ledger(owner).currentPeriodCost)).toBe(cost)
    await native.expectDelivery([deletionEvent(extra), deletionEvent(value)])
    expect(f.finalItems).toMatchObject([
      { amount: 1000, metadata: { subscriptionId: stripeObject(value).id } },
    ])
    expect(ledger(owner).currentPeriodCost).toBe('0')
  }
)

async function lateCharge(kind: 'embedding' | 'Function' | 'custom tool', rollback = false) {
  const multiplier =
    kind === 'embedding' ? 'workflowModelCostMultiplier' : 'functionExecutionMultiplier'
  firstTier()[multiplier] = '2'
  const { native, value, sub, userId, admit } = await paidContract()
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  const receipt = () => contract().metadata.usageSettlements[key]
  const cancel = deletionEvent(value)
  cancel.id = 'evt_cancel'
  const error = new Error(rollback ? 'Commit failed' : 'Stripe lookup failed')
  const debtAtLookup: number[] = []
  const failLookup = async () => {
    // The usage transaction has committed even though settlement will fail.
    debtAtLookup.push(getSettlementAmounts(receipt()).currentOverage - receipt().billedOverage)
    throw error
  }
  let beforeAccrual: Tables | undefined
  const replace = async () => {
    await native.expectDelivery(cancel)
    expect(receipt()).toMatchObject({ currentPeriodCost: 0, settled: true })
    f.tables.organization[0].stripeCustomerId = 'cus_next'
    firstTier()[multiplier] = '3'
    await native.expectDelivery(event('cus_next', 'sub_next'))
    expect((await admit()).subscription?.stripeSubscriptionId).toBe('sub_next')
    ledger('organization').currentPeriodCost = '3'
    f.retrieve.mockClear()
    if (rollback) {
      beforeAccrual = structuredClone(f.tables)
      f.failCommit = true
    } else f.retrieve.mockImplementationOnce(failLookup)
  }
  const recover = async () => {
    if (rollback) {
      expect(f.tables).toEqual(beforeAccrual)
      expect(f.events.at(-1)).toBe('rollback')
      expect(f.retrieve).not.toHaveBeenCalled()
      await native.expectDelivery([cancel, cancel])
      expect(receipt()).toMatchObject({ currentPeriodCost: 0, billedOverage: 0, settled: true })
      expect(ledger('organization').currentPeriodCost).toBe('3')
      expect(f.finalInvoices).toEqual([])
      return
    }
    expect(f.retrieve).toHaveBeenCalledExactlyOnceWith(sub.id)
    expect(f.finalInvoices).toEqual([])
    const debt = {
      subscription: {
        referenceId: 'org_123',
        stripeCustomerId: sub.customer,
        stripeSubscriptionId: sub.id,
      },
      currentPeriodCost: 58,
      billedOverage: 0,
      settled: false,
    }
    expect(receipt()).toMatchObject(debt)
    expect(debtAtLookup).toEqual([8])
    if (kind === 'embedding') {
      f.retrieve.mockImplementationOnce(failLookup)
      await native.expectDelivery(cancel, 400)
      expect(receipt()).toMatchObject(debt)
      expect(f.retrieve).toHaveBeenNthCalledWith(2, sub.id)
      expect(debtAtLookup).toEqual([8, 8])
      expect(f.finalInvoices).toEqual([])
    }
    await native.expectDelivery(cancel)
    expect(receipt()).toMatchObject({ ...debt, billedOverage: 8, settled: true })
    expect(f.pay).toHaveBeenCalledOnce()
    await native.expectDelivery(cancel)
    expect(f.finalInvoices).toMatchObject([
      {
        customer: sub.customer,
        status: 'paid',
        metadata: { subscriptionId: sub.id, billingPeriod: key },
      },
    ])
    expect(invoiced()).toEqual([800])
    expect(f.pay).toHaveBeenCalledOnce()
    expect((await admit()).subscription).toMatchObject({
      stripeCustomerId: 'cus_next',
      stripeSubscriptionId: 'sub_next',
    })
    expect(ledger('organization')).toMatchObject({ totalCost: 58, currentPeriodCost: '3' })
    expect(
      writesTo('organization_billing_ledger').filter(([, , patch]) => patch.totalCost)
    ).toHaveLength(1)
  }
  return { userId, error, replace, recover }
}

it('settles late embedding debt on signed cancellation resend without retrying the document', async () => {
  const { userId, error, replace, recover } = await lateCharge('embedding')
  f.tables.knowledge_base = [
    {
      id: 'kb',
      workspaceId: 'ws',
      deletedAt: null,
      embeddingModel: 'openai/text-embedding-3-small',
    },
  ]
  f.tables.document = [{ id: 'doc', knowledgeBaseId: 'kb', processingStatus: 'pending' }]
  f.tables.embedding = []
  await enqueueDocumentProcessingJobs(
    [
      {
        documentId: 'doc',
        requestId: 'req',
        knowledgeBaseId: 'kb',
        docData: {
          filename: 'a.txt',
          fileUrl: 'data:text/plain,hello',
          fileSize: 5,
          mimeType: 'text/plain',
        },
        processingOptions: { chunkSize: 512, minCharactersPerChunk: 1, chunkOverlap: 0 },
      },
    ],
    'req',
    userId
  )
  const [, job] = f.trigger.mock.lastCall!
  f.embed.mockImplementationOnce(async () => {
    await replace()
    return { embeddings: [[1, 2]], usage: { tokens: 3 } }
  })
  await expect(executePendingExecution(job)).rejects.toThrow(error.message)
  const failed = structuredClone(f.tables.document)
  expect(failed).toMatchObject([{ processingStatus: 'failed', processingError: error.message }])
  expect(f.tables.pending_execution).toEqual([])
  await recover()
  expect(f.embed).toHaveBeenCalledOnce()
  expect(ledger('organization').totalTokensUsed).toBe(3)
  expect(f.tables.document).toEqual(failed)
  expect(f.tables.pending_execution).toEqual([])
})

it.each([
  ['Function', true, false],
  ['Function', false, false],
  ['custom tool', true, false],
  ['custom tool', false, false],
  ['Function', true, true],
  ['Function', false, true],
  ['custom tool', true, true],
  ['custom tool', false, true],
] as const)(
  'preserves late %s results through signed cancellation resend (success %s, rollback %s)',
  async (kind, success, rollback) => {
    const { userId, error, replace, recover } = await lateCharge(kind, rollback)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.mocked(fetch).mockImplementationOnce(async () => {
      await replace()
      vi.setSystemTime(Date.now() + 29_000)
      return new Response()
    })
    try {
      const code =
        'await fetch("https://example.com/"); console.log("ran"); ' +
        (success ? 'return 42' : 'throw new Error("runtime failure")')
      const { body, statusCode } = await executeFunctionRequest({
        userId,
        workspaceId: 'ws',
        code,
        isCustomTool: kind === 'custom tool',
      })
      expect(statusCode).toBe(success ? 200 : 500)
      expect(body.success).toBe(success)
      expect(body.output).toMatchObject({
        result: success ? 42 : null,
        stdout: expect.stringContaining('ran'),
        executionTime: 29_000,
      })
      if (!success) expect(body.error).toContain('runtime failure')
      expect(f.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to record function execution billing'),
        expect.objectContaining({ error, runtimeSuccess: success })
      )
    } finally {
      vi.useRealTimers()
      f.failCommit = false
    }
    await recover()
    expect(fetch).toHaveBeenCalledOnce()
  }
)

it('isolates a $0 team replacement before its predecessor settles', async () => {
  const { native, value } = await paidContract()
  const old = contract().metadata.usageSubscription
  ledger('organization').currentPeriodCost = String(getSubscriptionUsageAllowanceUsd(old) + 8)
  f.afterCommit.mockImplementationOnce(async () => {
    Object.assign(firstTier(), { monthlyPriceUsd: '0', yearlyPriceUsd: '0' })
    await native.expectDelivery(event('cus_team', 'sub_replacement'))
    expect(ledger('organization').currentPeriodCost).toBe('0')
    ledger('organization').currentPeriodCost = '3'
  })
  await native.expectDelivery(deletionEvent(value))
  expect(invoiced()).toEqual([800])
  expect(ledger('organization').currentPeriodCost).toBe('3')
})

it('isolates a past_due replacement after cancellation payment fails', async () => {
  const { native, value, charge, admit } = await paidContract()
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  ledger('organization').currentPeriodCost = '58'
  f.pay.mockRejectedValueOnce(new Error('declined'))
  await native.expectDelivery(deletionEvent(value), 400)
  f.mail.mockClear()
  const replacement = event('cus_team', 'sub_replacement')
  stripeObject(replacement).status = 'past_due'
  await native.expectDelivery(replacement)
  expect(ledger('organization').currentPeriodCost).toBe('0')
  expect(contract().metadata.usageSettlements[key]).toMatchObject({
    currentPeriodCost: 58,
    settled: false,
    ledgerReset: true,
  })
  expect(f.mail).not.toHaveBeenCalled()
  await charge(await admit(), 3)
  stripeObject(replacement).status = 'active'
  await native.expectDelivery([updateEvent(replacement), updateEvent(replacement)])
  await native.expectDelivery(deletionEvent(value))
  expect(f.mail).toHaveBeenCalledTimes(2)
  expect(ledger('organization')).toMatchObject({ currentPeriodCost: 3, lastPeriodCost: '58' })
  await native.expectDelivery(deletionEvent(replacement))
  expect(f.finalInvoices).toMatchObject([{ status: 'paid' }])
  expect(invoiced()).toEqual([800])
})

describe('Checkout native validation before reconciliation', () => {
  it.each(['checkout.session.completed', 'customer.subscription.updated'] as const)(
    'O1 stale PAYG %s cannot replace an initialized paid native subscription',
    async (type) => {
      const { native, created, completed, sub: payg } = await checkoutFixture()
      const paid = structuredClone(payg)
      paid.id = 'sub_paid'
      paid.items.data[0].price.id = 'price_paid'
      addTier('tier_paid', 'price_paid', { isDefault: false, monthlyPriceUsd: '49' })
      const paidCompletion = completion(paid)
      await native.expectDelivery(paidCompletion)
      ledger('user').currentPeriodCost = '17'
      const before = structuredClone(f.tables)
      f.writes.mockClear()
      f.mail.mockClear()
      const stale = type === 'checkout.session.completed' ? completed : { ...created, type }
      await native.expectDelivery(stale as Stripe.Event, 500)
      expectUnchanged(before)
      await native.expectDelivery(paidCompletion)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it.each(['open settings', 'direct POST'])(
    'rejects PAYG activation while billing is disabled (%s)',
    async (source) => {
      personal()
      Object.assign(firstTier(), { isDefault: true, monthlyPriceUsd: '0', yearlyPriceUsd: '0' })
      if (source === 'open settings') {
        f.tables.user[0].stripeCustomerId = 'cus_personal'
        await getPersonalBillingSnapshot('user_123')
        expect(contract().stripeSubscriptionId).toBeNull()
      }
      const { upgrade } = await nativeFixture('user_123')
      f.billingEnabled = false
      vi.clearAllMocks()
      const before = structuredClone(f.tables)
      const response = await upgrade('user')
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({ error: 'Disabled' })
      expectUnchanged(before)
      for (const call of [
        f.customerRetrieve,
        f.customerSearch,
        f.customerCreate,
        f.customerUpdate,
        ...Object.values(f.sessions),
        f.pay,
        f.portal,
      ])
        expect(call).not.toHaveBeenCalled()

      f.billingEnabled = true
      expect((await upgrade('user')).status).toBe(200)
      expect(f.sessions.create).toHaveBeenCalledOnce()
    }
  )

  it.each([false, true])('only accepts a single personal seat (PAYG=%s)', async (payg) => {
    personalPurchase(payg)
    const { upgrade } = await nativeFixture('user_123')
    expect((await upgrade('user', 2)).status).toBe(400)
    expect(f.sessions.create).not.toHaveBeenCalled()
    expect(f.customerCreate).not.toHaveBeenCalled()
    expect((await upgrade('user')).status).toBe(200)
    expect(f.sessions.create.mock.lastCall![0].line_items).toEqual([
      { price: 'price_monthly', quantity: 1 },
    ])
  })

  const tags = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`tag${i}`, i]))

  it.each(owners)('bounds native %s Customer metadata only on creation', async (owner) => {
    const team = owner === 'organization'
    if (!team) personal()
    f.tables.user[0].emailVerified = true
    const { upgrade } = await nativeFixture(team ? 'owner-B' : 'user_123')
    const common = { ...tags(47), userId: 'client' }
    const metadata = team ? common : { ...common, subscriptionId: 'client' }
    const overflow = { ...common, referenceId: 'client', subscriptionId: 'client' }
    const buy = (data: Row) =>
      upgrade(owner, team ? 5 : 1, { metadata: data, customerType: team ? 'user' : 'organization' })
    const found = (metadata: Row) =>
      f.customerSearch.mockResolvedValueOnce({ data: [{ id: 'cus_found', metadata }] })
    if (!team) found({ userId: 'other' })
    expect((await buy({ ...metadata, referenceId: 'client' })).status).toBe(400)
    f.tables[owner][0].stripeCustomerId = 'cus_old'
    f.customerRetrieve.mockResolvedValueOnce({ deleted: true })
    expect((await buy(overflow)).status).toBe(400)
    expect(f.tables[owner][0].stripeCustomerId).toBeNull()
    expect(f.customerCreate).toHaveBeenCalledTimes(2)
    expect(f.sessions.create).not.toHaveBeenCalled()
    expect((await buy(metadata)).status).toBe(200)
    const customer = f.customerCreate.mock.lastCall![0].metadata
    expect(Object.keys(customer)).toHaveLength(50)
    expect(customer.customerType).toBe(owner)
    const open = openSession()
    f.sessions.list.mockReturnValueOnce([open])
    f.sessions.expire.mockResolvedValueOnce({ ...open, status: 'expired' })
    expect((await buy(overflow)).status).toBe(200)
    expect(Object.keys(f.sessions.create.mock.lastCall![0].metadata)).toHaveLength(50)
    expect(f.sessions.expire).toHaveBeenCalledExactlyOnceWith(open.id)
    f.tables[owner][0].stripeCustomerId = null
    found(customer)
    expect((await buy(overflow)).status).toBe(200)
    expect(f.tables[owner][0].stripeCustomerId).toBe('cus_found')
    expect(f.sessions.create.mock.lastCall![0].customer).toBe('cus_found')
    expect(f.customerCreate).toHaveBeenCalledTimes(3)
  })

  const rejected: Array<{
    name: string
    headers?: Record<string, string>
    body?: Row
    raw?: string
    status: number
  }> = [
    { name: 'cookie Origin', headers: { origin: 'https://untrusted.example' }, status: 403 },
    ...['successUrl', 'cancelUrl', 'returnUrl'].flatMap((field) => [
      { name: field, body: { [field]: 'https://untrusted.example/return' }, status: 403 },
      { name: `unencodable ${field}`, body: { [field]: '/workspace/\ud800' }, status: 400 },
    ]),
    { name: 'annual string', body: { annual: 'true' }, status: 400 },
    { name: 'unsupported locale', body: { locale: 'xx-YY' }, status: 400 },
    ...Object.entries({
      'bracketed key': { 'tag[key]': 'value' },
      'long key': { ['x'.repeat(41)]: 'value' },
      'long value': { tag: 'x'.repeat(501) },
      'nested value': { tag: { nested: true } },
      'too many keys': tags(48),
    }).map(([name, metadata]) => ({
      name: `invalid metadata ${name}`,
      body: { metadata },
      status: 400,
    })),
    { name: 'redirect boolean', body: { disableRedirect: 'true' }, status: 400 },
    { name: 'redirect body type', body: { cancelUrl: {} }, status: 400 },
    { name: 'text media', headers: { 'content-type': 'text/plain' }, status: 415 },
    { name: 'malformed JSON', raw: '{"plan":', status: 400 },
  ]
  it.each(
    rejected.flatMap((input) => [false, true].map((replacement) => ({ ...input, replacement })))
  )('P1 rejects $name before Checkout changes (replacement=$replacement)', async (input) => {
    personal()
    const body = upgradeBody('user', 1)
    const { request } = await nativeFixture('user_123')
    expect((await request({ plan: body.plan, referenceId: body.referenceId })).status).toBe(200)
    const open = openSession()
    expect(open.cancel_url).toBe('http://localhost:3000/')
    expect(new URL(open.success_url).searchParams.get('callbackURL')).toBe('/')
    f.sessions.list.mockReturnValue([open])
    f.sessions.expire.mockResolvedValue({ ...open, status: 'expired' })
    f.sessions.create.mockRejectedValue(new Error('Invalid Checkout options'))
    const before = structuredClone(f.tables)
    vi.clearAllMocks()
    const retry = { ...body, annual: input.replacement || undefined, ...input.body }
    const response = await request(retry, input.headers, input.raw)
    expect(response.status).toBe(input.status)
    for (const call of [...Object.values(f.sessions), f.customerCreate])
      expect(call).not.toHaveBeenCalled()
    expectUnchanged(before)
  })

  it.each(['personal', 'PAYG', 'team'])(
    'replaces only the matching canceled %s Checkout after confirmed expiry',
    async (kind) => {
      const owner = kind === 'team' ? 'organization' : 'user'
      f.tables.user[0].emailVerified = true
      const { native, sub } = await checkoutFixture(owner, kind === 'PAYG')
      const customer = sub.customer
      f.tables.subscription.push({ id: 'other', referenceId: 'other' })
      for (const annual of [false, true]) {
        const open = openSession()
        const { metadata } = open
        if (annual) recoverCustomer(owner, customer)
        f.sessions.list.mockReturnValueOnce([
          { ...open, customer: 'cus_other' },
          { ...open, mode: 'payment' },
          { ...open, metadata: { ...metadata, referenceId: 'other' } },
          { ...open, metadata: { ...metadata, subscriptionId: 'other' } },
          open,
        ])
        f.sessions.expire.mockResolvedValueOnce({ ...open, status: 'expired' })
        f.stripeSubscriptions = [
          { ...sub, status: 'canceled' },
          { ...sub, status: 'incomplete_expired' },
          { ...sub, metadata: { ...metadata, subscriptionId: 'other' } },
        ]
        const url = `https://checkout.stripe.test/retry-${annual}`
        f.sessions.create.mockResolvedValueOnce({ id: 'cs_new', url })
        vi.clearAllMocks()
        const seats = owner === 'user' ? 1 : annual ? 3 : 5
        const options = annual
          ? { locale: 'es-419', metadata: { ...tags(46), ['x'.repeat(40)]: 'x'.repeat(500) } }
          : {}
        const successUrl = '/workspace/🚀'
        const response = await native.upgrade(owner, seats, {
          ...options,
          successUrl,
          annual,
          disableRedirect: owner === 'organization',
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ url, redirect: owner === 'user' })
        expect(f.sessions.expire).toHaveBeenCalledExactlyOnceWith(open.id)
        expect(f.price).toHaveBeenCalledExactlyOnceWith(annual ? 'price_yearly' : 'price_monthly')
        expect(f.price).toHaveBeenCalledBefore(f.sessions.expire)
        expect(f.sessions.expire).toHaveBeenCalledBefore(f.listSubscriptions)
        expect(f.listSubscriptions).toHaveBeenCalledBefore(f.sessions.create)
        expect(f.sessions.create).toHaveBeenCalledOnce()
        expect(f.sessions.create.mock.lastCall![0]).toMatchObject({
          customer,
          success_url: expect.stringContaining(encodeURIComponent(successUrl)),
          ...options,
          metadata: { ...options.metadata, subscriptionId: metadata.subscriptionId },
          subscription_data: {
            metadata: { ...options.metadata, subscriptionId: metadata.subscriptionId },
          },
          line_items: [{ price: annual ? 'price_yearly' : 'price_monthly', quantity: seats }],
        })
        expect(f.customerCreate).not.toHaveBeenCalled()
        expect(f.mail).not.toHaveBeenCalled()
      }
    }
  )

  const outcomes = ['complete', 'open', 'error', 'active', 'incomplete'] as const
  it.each(outcomes.flatMap((outcome) => [false, true].map((recover) => ({ outcome, recover }))))(
    'stops replacement when Checkout expiry encounters $outcome (recovery=$recover)',
    async ({ outcome, recover }) => {
      const { native, sub } = await checkoutFixture('organization')
      if (recover) recoverCustomer('organization', sub.customer)
      const open = openSession()
      f.sessions.list.mockReturnValueOnce([open])
      f.sessions.expire.mockImplementationOnce(async () => {
        if (outcome === 'error') throw new Error('Expiry unconfirmed')
        if (outcome === 'active' || outcome === 'incomplete') {
          f.stripeSubscriptions.push({ ...sub, status: outcome })
          return { ...open, status: 'expired' }
        }
        return { ...open, status: outcome }
      })
      expect((await native.upgrade('organization', 3)).status).toBe(outcome === 'error' ? 503 : 409)
      expect(f.sessions.expire).toHaveBeenCalledExactlyOnceWith(open.id)
      expect(f.sessions.create).toHaveBeenCalledOnce()
    }
  )

  it('keeps Checkout untouched for invalid seats, missing Price and lost ownership', async () => {
    const { native } = await checkoutFixture('organization')
    f.sessions.list.mockReturnValue([openSession()])
    firstTier().stripeYearlyPriceId = null
    expect((await native.upgrade('organization', 1)).status).toBe(409)
    f.price.mockResolvedValueOnce({ active: false, recurring: {} })
    expect((await native.upgrade('organization', 3)).status).toBe(409)
    expect((await native.upgrade('organization', 3, { annual: true })).status).toBe(400)
    f.tables.member[0].role = 'admin'
    expect((await native.upgrade('organization', 3)).status).toBe(403)
    expect(f.sessions.expire).not.toHaveBeenCalled()
    expect(f.sessions.create).toHaveBeenCalledOnce()
  })
})
