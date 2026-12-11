/** @vitest-environment node */
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { organization, testUtils } from 'better-auth/plugins'
import { getTableName, SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import type Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSubscriptionUsageAllowanceUsd } from '@/lib/billing/tiers'
import {
  reserveOrganizationInvitations,
  validateSeatAvailability,
} from '@/lib/billing/validation/seat-management'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import { handleAuthRequest } from '@/app/api/auth/[...all]/route'
import { POST as portalRoute } from '@/app/api/billing/portal/route'
import { DELETE as deleteTeam, PUT as profileRoute } from '@/app/api/organizations/[id]/route'
import { handleSubscriptionCreated } from './subscription'

type Row = Record<string, any>
type Tables = Record<string, Row[]>
const f = vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  return {
    tables: {} as Tables,
    sessionUserId: 'owner-B',
    billingEnabled: true,
    stripeSubscriptions: [] as Stripe.Subscription[],
    providerSubscriptionsList: vi.fn(),
    tail: Promise.resolve(),
    held: false,
    lifecycleHeld: false,
    failCommit: false,
    failure: '' as '' | 'usage' | 'recipients' | 'locale',
    transactionOptions: [] as unknown[],
    webhook: vi.fn(),
    render: vi.fn(),
    events: [] as string[],
    queries: [] as { sql: string; params: unknown[] }[],
    writes: vi.fn(),
    portal: vi.fn(),
    mail: vi.fn(),
    info: vi.fn(),
    native: vi.fn(),
    verify: vi.fn(),
    retrieve: vi.fn(),
    customerCreate: vi.fn(),
    customerSearch: vi.fn(),
    customerRetrieve: vi.fn(),
    customerUpdate: vi.fn(),
    profile: vi.fn(),
    checkoutCreate: vi.fn(),
    checkoutList: vi.fn(),
    checkoutExpire: vi.fn(),
    deletes: vi.fn(),
    deletionHold: Promise.resolve(),
    reads: [] as { scope: string; table: string }[],
  }
})
const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase())
const compile = (condition: SQL) => new PgDialect().sqlToQuery(condition)
function matching(table: string, condition: SQL | undefined, tables: Tables) {
  const rows = tables[table] ?? []
  if (!condition) return rows
  const query = compile(condition)
  f.queries.push(query)
  const matches = (row: Row, expression: string): boolean => {
    // Evaluate the emitted boolean groups, including the default-tier OR native-ID predicate.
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
    const term = expression.match(/^"\w+"\."(\w+)" (=|<>|in|is not null)(.*)$/)
    if (!term) throw new Error(`Unsupported mock predicate: ${expression}`)
    const [, column, operator, parameters] = term
    const value =
      table === 'subscription' && column === 'is_default'
        ? tables.system_billing_tier.find((tier) => tier.id === row.billingTierId)?.isDefault
        : row[camel(column)]
    if (operator === 'is not null') return value !== null && value !== undefined
    const values = [...parameters.matchAll(/\$(\d+)/g)].map(([, n]) => query.params[Number(n) - 1])
    return operator === '<>' ? value !== values[0] : values.includes(value)
  }
  return rows.filter((row) => matches(row, query.sql))
}
function store(read: () => Tables, scope: string) {
  return {
    select: (fields?: Record<string, any>) => {
      let table = ''
      let condition: SQL | undefined
      let joined = false
      let limit: number | undefined
      const rows = () => {
        f.reads.push({ scope, table })
        if (f.lifecycleHeld && scope === 'global')
          throw new Error('Global DB read while transaction held')
        if (f.failure === 'recipients' && table === 'member' && fields?.email) {
          throw new Error('Recipient query failed')
        }
        if (f.failure === 'locale' && table === 'settings') throw new Error('Locale query failed')
        let result = matching(table, condition, read())
        if (joined) {
          result = result.map((row) => ({
            ...row,
            ...read().user.find((u) => u.id === row.userId),
          }))
        }
        if (fields?.count instanceof SQL) return [{ count: result.length }]
        if (fields)
          result = result.map((row) =>
            Object.fromEntries(
              Object.entries(fields).map(([key, col]) => [key, row[camel(col.name)]])
            )
          )
        return limit === undefined ? result : result.slice(0, limit)
      }
      const query = {
        from: (value: Parameters<typeof getTableName>[0]) => {
          table = getTableName(value)
          return query
        },
        orderBy: () => query,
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
        for: async (mode: string) => {
          expect(mode).toBe('update')
          expect(f.held).toBe(true)
          f.events.push(table === 'subscription' ? 'read-subscription' : 'read-canonical')
          return rows()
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
              for (const [key, value] of Object.entries(values)) {
                row[key] =
                  value instanceof SQL
                    ? row[camel([...compile(value).sql.matchAll(/"(\w+)"/g)].at(-1)![1])]
                    : value
              }
            }
            return rows
          }
          return {
            returning: async () => write(),
            then: (resolve: any, reject: any) =>
              Promise.resolve().then(write).then(resolve, reject),
          }
        },
      }),
    }),
    insert: (table: Parameters<typeof getTableName>[0]) => {
      if (getTableName(table) !== 'invitation')
        throw new Error('Only the native adapter may create subscriptions')
      return { values: async (rows: Row[]) => read().invitation.push(...rows) }
    },
    delete: (value: Parameters<typeof getTableName>[0]) => ({
      where: (condition: SQL) => ({
        returning: async () => {
          const table = getTableName(value)
          f.deletes(scope, table)
          await f.deletionHold
          const tables = read()
          const removed = matching(table, condition, tables)
          tables[table] = tables[table].filter((row) => !removed.includes(row))
          // Model the organization FK cascades used by the actual DELETE route.
          if (table === 'organization')
            for (const dependent of [
              'member',
              'invitation',
              'organization_billing_ledger',
              'organization_member_billing_ledger',
            ])
              tables[dependent] = tables[dependent].filter(
                (row) => !removed.some((team) => team.id === row.organizationId)
              )
          return removed
        },
      }),
    }),
  }
}
async function lifecycleTransaction(write: (tx: any) => Promise<unknown>, options?: unknown) {
  f.transactionOptions.push(options)
  let release!: () => void
  const previous = f.tail
  f.tail = new Promise<void>((done) => {
    release = done
  })
  await previous
  f.held = true
  f.lifecycleHeld = true
  const draft = structuredClone(f.tables)
  try {
    const result = await write({ ...store(() => draft, 'transaction'), tables: draft })
    if (f.failCommit) throw new Error('Commit failed')
    Object.assign(f.tables, draft)
    f.events.push('commit')
    return result
  } catch (error) {
    f.events.push('rollback')
    throw error
  } finally {
    f.held = false
    f.lifecycleHeld = false
    release()
  }
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: { ...store(() => f.tables, 'global'), transaction: lifecycleTransaction },
  organizationAdmissionDb: {
    transaction: async (write: (tx: any) => Promise<unknown>) => {
      let release!: () => void
      let draft: Tables | undefined
      const read = () => (draft ??= structuredClone(f.tables))
      try {
        const result = await write({
          ...store(read, 'transaction'),
          execute: async (statement: SQL) => {
            const query = compile(statement)
            expect(query.sql).toBe('select pg_advisory_xact_lock($1, hashtext($2))')
            expect([1910620201, 1910620202]).toContain(query.params[0])
            expect(['user_123', 'org_123']).toContain(query.params[1])
            const previous = f.tail
            f.tail = new Promise<void>((done) => {
              release = done
            })
            f.events.push('wait')
            await previous
            f.held = true
            f.events.push('lock')
          },
        })
        if (f.failCommit) throw new Error('Commit failed')
        if (draft) Object.assign(f.tables, draft)
        f.events.push('commit')
        return result
      } finally {
        f.held = false
        f.events.push('unlock')
        release()
      }
    },
  },
}))
vi.mock('@/lib/auth/database', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory')
  return {
    authDatabase: (options: Parameters<ReturnType<typeof memoryAdapter>>[0]) =>
      memoryAdapter(f.tables)(options),
    nativeAuthDatabase: (tx: { tables: Tables }) => memoryAdapter(tx.tables),
  }
})
vi.mock('@/lib/auth', () => ({
  getSession: async () => ({ user: { id: f.sessionUserId } }),
  auth: { handler: f.native, api: { updateOrganization: f.profile } },
  createOAuthAuth: vi.fn(),
  createOrganizationWithAuth: vi.fn(),
  handleStripeWebhookWithAuth: (request: Request) => f.webhook(request),
}))
vi.mock('@/components/emails/render-email', () => ({
  getPlanWelcomeSubject: (name: string) => `${name} activated`,
  renderPlanWelcomeEmail: f.render,
}))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: f.mail }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: f.info, warn: vi.fn(), debug: vi.fn() }),
}))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: f.billingEnabled }),
  isBillingEnabledForRuntime: async () => f.billingEnabled,
  BILLING_DISABLED_ERROR: 'Disabled',
}))
vi.mock('@/lib/system-services/stripe-runtime', () => ({
  createStripeClientProxy: () => ({
    webhooks: { constructEventAsync: f.verify },
    subscriptions: { retrieve: f.retrieve, list: async () => ({ data: f.stripeSubscriptions }) },
    billingPortal: { sessions: { create: f.portal } },
    customers: {
      create: f.customerCreate,
      search: f.customerSearch,
      retrieve: f.customerRetrieve,
      update: f.customerUpdate,
    },
    checkout: {
      sessions: { create: f.checkoutCreate, list: f.checkoutList, expire: f.checkoutExpire },
    },
  }),
  hasStripeSecretKey: () => true,
  getStripeServiceConfig: () => ({ webhookSecret: 'whsec_mock' }),
}))
vi.mock('@/lib/billing/stripe-client', () => ({
  requireStripeClient: () => ({
    subscriptions: { retrieve: f.retrieve, list: f.providerSubscriptionsList },
    checkout: { sessions: { list: f.checkoutList, expire: f.checkoutExpire } },
  }),
}))
vi.mock('@/lib/billing/stripe-portal', () => ({
  createBillingManagementPortalSession: f.portal,
  ensurePlanChangePortalConfiguration: vi.fn(),
}))
vi.mock('@/lib/env', async (original) => ({
  ...(await original<typeof import('@/lib/env')>()),
  env: process.env,
}))

// Import the actual configured native hook graph outside individual test deadlines.
const { auth: configuredAuth, handleStripeWebhookWithAuth: actualWebhook } =
  await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth')
const event = (customer = 'cus_team', id = 'sub_stripe') =>
  ({
    id: `event_${id}`,
    type: 'customer.subscription.created',
    data: {
      object: {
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
      },
    },
  }) as unknown as Stripe.Event
const stripeObject = (value: Stripe.Event) => value.data.object as Stripe.Subscription
async function portal(customer: string) {
  const response = await portalRoute(
    new Request('http://localhost/api/billing/portal', {
      method: 'POST',
      body: JSON.stringify({ organizationId: 'org_123' }),
    })
  )
  expect(response.status).toBe(200)
  expect(f.portal).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ customer })
  )
  expect(f.tables.organization[0].stripeCustomerId).toBe(customer)
  expect(f.tables.subscription.every((row) => row.stripeCustomerId === customer)).toBe(true)
}
function personal() {
  Object.assign(f.tables.system_billing_tier[0], {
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
async function nativeFixture(userId = 'owner-B', enforceOriginChecks = false) {
  f.sessionUserId = userId
  const auth = betterAuth({
    ...configuredAuth.options,
    ...(enforceOriginChecks
      ? {
          advanced: {
            ...configuredAuth.options.advanced,
            disableOriginCheck: false,
            disableCSRFCheck: false,
          },
        }
      : {}),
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
  const context = await auth.$context
  const { headers } = await context.test.login({ userId })
  f.native.mockImplementation((request: Request) => auth.handler(request))
  return {
    auth,
    headers,
    upgrade: (
      referenceId: string,
      customerType: 'user' | 'organization',
      seats?: number,
      annual?: boolean,
      plan = f.tables.system_billing_tier[0].id
    ) =>
      handleAuthRequest(
        new Request('http://localhost:3000/api/auth/subscription/upgrade', {
          method: 'POST',
          headers: { ...Object.fromEntries(headers), 'content-type': 'application/json' },
          body: JSON.stringify({
            plan,
            referenceId,
            customerType,
            ...(seats !== undefined ? { seats } : {}),
            ...(annual ? { annual } : {}),
            successUrl: '/workspace',
            cancelUrl: '/workspace',
            disableRedirect: true,
          }),
        })
      ),
    deliver: async (value: Stripe.Event) => {
      f.verify.mockResolvedValue(value)
      return handleAuthRequest(
        new Request('http://localhost:3000/api/auth/stripe/webhook', {
          method: 'POST',
          headers: { 'stripe-signature': 'mock-signature', 'content-type': 'application/json' },
          body: JSON.stringify(value),
        })
      )
    },
  }
}
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  vi.clearAllMocks()
  for (const name of Object.keys(f.tables)) delete f.tables[name]
  Object.assign(f.tables, {
    organization: [{ id: 'org_123', name: 'Team', stripeCustomerId: null, orgUsageLimit: null }],
    user: [
      {
        id: 'user_123',
        name: 'Personal owner',
        email: 'personal@example.test',
        stripeCustomerId: null,
      },
      { id: 'owner-B', name: 'Current owner', email: 'b@example.test', stripeCustomerId: null },
      { id: 'member-C', name: 'Current member', email: 'c@example.test', stripeCustomerId: null },
      { id: 'departed-A', name: 'Departed owner', email: 'a@example.test', stripeCustomerId: null },
    ],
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
    organization_billing_ledger: [
      { organizationId: 'org_123', currentPeriodCost: '12', currentPeriodCopilotCost: '2' },
    ],
    organization_member_billing_ledger: [
      {
        organizationId: 'org_123',
        userId: 'member-C',
        currentPeriodCost: '7',
        currentPeriodCopilotCost: '1',
      },
    ],
    user_stats: [
      {
        userId: 'user_123',
        currentPeriodCost: '3',
        currentPeriodCopilotCost: '1',
        grantedOnboardingAllowanceUsd: '10',
      },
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
        includedUsageLimitUsd: '10',
      },
    ],
  })
  f.tail = Promise.resolve()
  f.held = false
  f.lifecycleHeld = false
  f.failCommit = false
  f.sessionUserId = 'owner-B'
  f.billingEnabled = true
  f.stripeSubscriptions = []
  f.providerSubscriptionsList.mockReset().mockImplementation(() => ({
    async *[Symbol.asyncIterator]() {
      yield* f.stripeSubscriptions
    },
  }))
  f.failure = ''
  f.deletionHold = Promise.resolve()
  f.reads = []
  f.retrieve.mockReset()
  f.verify.mockReset()
  f.transactionOptions = []
  f.webhook.mockImplementation(actualWebhook)
  f.profile.mockImplementation(configuredAuth.api.updateOrganization)
  f.render.mockReset().mockImplementation(async ({ planName }) => planName)
  f.events = []
  f.queries = []
  f.portal.mockResolvedValue({ url: 'https://billing.example/portal' })
  f.mail.mockImplementation(async () => {
    f.events.push('send')
    expect(f.tables.subscription.some((row) => row.metadata?.initializedStripeSubscriptionId)).toBe(
      true
    )
    return { success: true }
  })
  f.customerSearch.mockResolvedValue({ data: [] })
  f.customerCreate.mockImplementation(async (data: Row) => ({
    id: data.metadata?.customerType === 'organization' ? 'cus_team' : 'cus_personal',
    ...data,
  }))
  f.customerRetrieve.mockImplementation(async (id: string) => ({ id, deleted: false }))
  f.customerUpdate.mockResolvedValue({ id: 'cus_team' })
  f.checkoutList.mockReset().mockImplementation(() => ({ async *[Symbol.asyncIterator]() {} }))
  f.checkoutExpire.mockReset().mockResolvedValue({ status: 'expired' })
  f.checkoutCreate.mockReset().mockResolvedValue({
    id: 'checkout_native',
    url: 'https://checkout.stripe.test/session',
  })
})

afterEach(() => vi.unstubAllEnvs())

function nativeRecord(value: Stripe.Event, id = 'native_row') {
  const sub = stripeObject(value)
  const item = sub.items.data[0]
  const row = {
    id,
    referenceId: sub.metadata.referenceId?.trim(),
    referenceType: 'user',
    billingTierId: null,
    plan: f.tables.system_billing_tier[0].id,
    stripeCustomerId: sub.customer,
    stripeSubscriptionId: sub.id,
    status: sub.status,
    seats: item.quantity,
    periodStart: new Date(item.current_period_start * 1000),
    periodEnd: new Date(item.current_period_end * 1000),
    billingInterval: item.price.recurring?.interval,
  }
  f.tables.subscription.push(row)
  return { subscription: { id }, stripeSubscription: sub }
}

describe('native subscription lifecycle', () => {
  it.each([null, 'cus_team'])(
    'N1 native team Checkout owns first Customer creation/reuse: %s',
    async (customerId) => {
      f.tables.organization[0].stripeCustomerId = customerId
      const native = await nativeFixture()
      const response = await native.upgrade('org_123', 'organization', 5)
      expect(response.status).toBe(200)
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
      expect(f.customerCreate).toHaveBeenCalledTimes(customerId ? 0 : 1)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        referenceId: 'org_123',
        stripeCustomerId: 'cus_team',
        seats: 5,
      })
      expect(f.checkoutCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_team',
          payment_method_collection: 'always',
          line_items: [{ price: 'price_monthly', quantity: 5 }],
        }),
        undefined
      )
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
      await portal('cus_team')
    }
  )

  it.each(
    ['fixed', 'adjustable'].flatMap((mode) =>
      ['month', 'year'].flatMap((interval) =>
        ['pooled', 'individual'].map((scope) => [mode, interval, scope])
      )
    )
  )(
    'N2 native %s %s %s team creation uses configured tier and initializes only once',
    async (mode, interval, scope) => {
      Object.assign(f.tables.system_billing_tier[0], {
        seatMode: mode,
        seatCount: mode === 'fixed' ? 5 : 2,
        usageScope: scope,
        status: 'archived',
        includedUsageLimitUsd: '0',
      })
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      const value = event()
      const sub = stripeObject(value)
      sub.metadata = {
        referenceId: 'unrelated',
        referenceType: 'user',
        billingTierId: 'ignored',
        monthlyPrice: '9999',
        seats: '999',
      }
      sub.items.data[0].price.id = interval === 'month' ? 'price_monthly' : 'price_yearly'
      sub.items.data[0].price.recurring!.interval = interval as 'month' | 'year'
      const native = await nativeFixture()
      expect((await native.deliver(value)).status).toBe(200)
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        referenceType: 'organization',
        referenceId: 'org_123',
        billingTierId: 'tier_team',
        seats: 5,
        billingInterval: interval,
      })
      expect(
        getSubscriptionUsageAllowanceUsd({
          ...f.tables.subscription[0],
          tier: f.tables.system_billing_tier[0],
        } as never)
      ).toBe(0)
      expect(f.tables.organization[0].orgUsageLimit).toBeNull()
      expect(f.tables.organization_billing_ledger[0]).toMatchObject({
        currentPeriodCost: '0',
        lastPeriodCost: '12',
      })
      expect(f.tables.organization_member_billing_ledger[0].currentPeriodCost).toBe(
        scope === 'individual' ? '0' : '7'
      )
      expect(f.mail.mock.calls.map(([message]) => message.to)).toEqual([
        'b@example.test',
        'c@example.test',
      ])
      expect(
        f.writes.mock.calls.filter(([, table]) => table === 'organization_billing_ledger')
      ).toHaveLength(1)
      expect(
        f.writes.mock.calls.some(([, table]) => table === 'organization' || table === 'user')
      ).toBe(false)
    }
  )
  it.each(['price_monthly', 'price_yearly'])(
    'N3 native personal %s creation ignores enterprise metadata',
    async (priceId) => {
      const value = personal()
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      stripeObject(value).metadata = {}
      stripeObject(value).items.data[0].price.id = priceId
      const native = await nativeFixture('user_123')
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        referenceType: 'user',
        referenceId: 'user_123',
        seats: 1,
      })
      expect(f.tables.user_stats[0]).toMatchObject({
        grantedOnboardingAllowanceUsd: '7',
        currentPeriodCost: '0',
      })
      expect(f.mail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: 'personal@example.test', subject: 'Personal activated' })
      )
    }
  )
  it.each([false, true])(
    'N3 native personal creation beside a default row settles onboarding only without another paid subscription=%s',
    async (hasOtherPaidSubscription) => {
      const value = personal()
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      f.tables.system_billing_tier.push({
        ...f.tables.system_billing_tier[0],
        id: 'tier_default',
        isDefault: true,
        stripeMonthlyPriceId: null,
        stripeYearlyPriceId: null,
      })
      const defaultRow = {
        id: 'local_default',
        referenceId: 'user_123',
        referenceType: 'user',
        billingTierId: 'tier_default',
        status: 'active',
      }
      f.tables.subscription.push(defaultRow)
      if (hasOtherPaidSubscription) {
        f.tables.subscription.push({
          ...defaultRow,
          id: 'other_paid',
          billingTierId: 'tier_personal',
          stripeSubscriptionId: 'sub_prior',
        })
      }
      const native = await nativeFixture('user_123')
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(hasOtherPaidSubscription ? 3 : 2)
      expect(f.tables.subscription.find((row) => row.id === defaultRow.id)).toEqual(defaultRow)
      expect(f.tables.user_stats[0]).toMatchObject({
        grantedOnboardingAllowanceUsd: hasOtherPaidSubscription ? '10' : '7',
        currentPeriodCost: hasOtherPaidSubscription ? '3' : '0',
      })
      expect(f.mail).toHaveBeenCalledOnce()
    }
  )
  it.each([false, true])(
    'N4 PAYG native zero-price Checkout with saved method=%s reuses the default row and initializes through its webhook once',
    async (savedMethod) => {
      const value = personal()
      Object.assign(f.tables.system_billing_tier[0], {
        isDefault: true,
        monthlyPriceUsd: '0',
        includedUsageLimitUsd: '0',
      })
      f.tables.user[0].stripeCustomerId = savedMethod ? 'cus_personal' : null
      f.customerRetrieve.mockResolvedValue({
        id: 'cus_personal',
        deleted: false,
        invoice_settings: { default_payment_method: savedMethod ? 'pm_saved' : null },
      })
      f.tables.subscription = [
        {
          id: 'default_personal',
          referenceId: 'user_123',
          referenceType: 'user',
          billingTierId: 'tier_personal',
          plan: 'tier_personal',
          status: 'active',
          stripeCustomerId: null,
          stripeSubscriptionId: null,
          metadata: { source: 'default-tier' },
        },
      ]
      const before = structuredClone(f.tables.subscription)
      const native = await nativeFixture('user_123')
      expect((await native.upgrade('user_123', 'user')).status).toBe(200)
      expect(f.tables.subscription).toEqual(before)
      expect(f.tables.user_stats[0].grantedOnboardingAllowanceUsd).toBe('10')
      expect(f.customerCreate).toHaveBeenCalledTimes(savedMethod ? 0 : 1)
      expect(f.checkoutCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          customer: 'cus_personal',
          mode: 'subscription',
          payment_method_collection: 'always',
          line_items: [{ price: 'price_monthly', quantity: 1 }],
          subscription_data: expect.objectContaining({
            metadata: expect.objectContaining({
              subscriptionId: 'default_personal',
              referenceId: 'user_123',
            }),
          }),
        }),
        undefined
      )
      // Returning via cancel URL has no activation/ledger effects; completion must reach the webhook.
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.writes).not.toHaveBeenCalled()
      const sub = stripeObject(value)
      sub.metadata = { subscriptionId: 'default_personal', referenceId: 'user_123' }
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.writes).not.toHaveBeenCalled()
      f.retrieve.mockResolvedValue(sub)
      const completed = {
        ...value,
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'subscription',
            subscription: sub.id,
            client_reference_id: 'user_123',
            metadata: sub.metadata,
          },
        },
      } as unknown as Stripe.Event
      expect((await native.deliver(completed)).status).toBe(200)
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        id: 'default_personal',
        stripeCustomerId: 'cus_personal',
        stripeSubscriptionId: sub.id,
        billingTierId: 'tier_personal',
      })
      expect(f.tables.user_stats[0]).toMatchObject({
        grantedOnboardingAllowanceUsd: '7',
        currentPeriodCost: '0',
      })
      expect(f.writes.mock.calls.filter(([, table]) => table === 'user_stats')).toHaveLength(1)
      expect(f.mail).toHaveBeenCalledOnce()
      f.tables.user_stats[0].currentPeriodCost = '4'
      expect(
        (await native.deliver({ ...value, type: 'customer.subscription.updated' } as Stripe.Event))
          .status
      ).toBe(200)
      expect(f.tables.user_stats[0].currentPeriodCost).toBe('4')
      expect(f.mail).toHaveBeenCalledOnce()
    }
  )
  it('N5 unmapped Customer metadata cannot create a Studio subscription or association', async () => {
    const native = await nativeFixture()
    const value = event('cus_unmapped')
    Object.assign(stripeObject(value).metadata, {
      referenceType: 'organization',
      billingTierId: 'tier_team',
      seats: '5',
      monthlyPrice: '49',
    })
    expect((await native.deliver(value)).status).toBe(200)
    expect(f.tables.subscription).toEqual([])
    expect(f.tables.organization[0].stripeCustomerId).toBeNull()
    expect(f.writes).not.toHaveBeenCalled()
    expect(f.mail).not.toHaveBeenCalled()
  })
  it('N5 callback cannot create a missing native record', async () => {
    await expect(
      handleSubscriptionCreated({
        subscription: { id: 'missing' },
        stripeSubscription: stripeObject(event()),
      })
    ).rejects.toThrow('does not exist')
    expect(f.writes).not.toHaveBeenCalled()
    expect(f.tables.subscription).toEqual([])
  })
  it.each(['unmapped', 'conflict', 'missing-subject', 'wrong-owner'])(
    'N6 %s fails without Customer mutation or lifecycle initialization',
    async (scenario) => {
      const value = event()
      if (scenario === 'wrong-owner') stripeObject(value).metadata.referenceId = 'user_123'
      const input = nativeRecord(value)
      if (scenario === 'conflict') f.tables.organization[0].stripeCustomerId = 'cus_other'
      if (scenario === 'missing-subject') f.tables.organization = []
      const before = structuredClone(f.tables)
      await expect(handleSubscriptionCreated(input)).rejects.toThrow(/does not (match|reference)/)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )
  it.each([1, 9, 2.5])(
    'N6 native quantity %s must fit configured team min/max',
    async (quantity) => {
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      const value = event()
      stripeObject(value).items.data[0].quantity = quantity
      const input = nativeRecord(value)
      const before = structuredClone(f.tables)
      await expect(handleSubscriptionCreated(input)).rejects.toThrow('configured tier seats')
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )
  it.each(['fixed-team', 'occupied-team', 'personal'])(
    'N6 %s quantity must satisfy configured capacity',
    async (scenario) => {
      const value = scenario === 'personal' ? personal() : event()
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      const tier = f.tables.system_billing_tier[0]
      if (scenario === 'fixed-team') Object.assign(tier, { seatMode: 'fixed', seatCount: 5 })
      if (scenario === 'occupied-team') tier.seatCount = 1
      stripeObject(value).items.data[0].quantity =
        scenario === 'fixed-team' ? 4 : scenario === 'occupied-team' ? 1 : 2
      const input = nativeRecord(value)
      const before = structuredClone(f.tables)
      await expect(handleSubscriptionCreated(input)).rejects.toThrow(
        scenario === 'occupied-team' ? 'fewer seats than occupied' : 'configured tier seats'
      )
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )
  it('N7 callback commit failure rolls back tier/usage/marker without any native Customer write', async () => {
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const input = nativeRecord(event())
    const before = structuredClone(f.tables)
    f.failCommit = true
    await expect(handleSubscriptionCreated(input)).rejects.toThrow('Commit failed')
    expect(f.tables).toEqual(before)
    expect(f.mail).not.toHaveBeenCalled()
  })
  it('N7 concurrent callback delivery serializes the native row and initializes usage once', async () => {
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const input = nativeRecord(event())
    await Promise.all([handleSubscriptionCreated(input), handleSubscriptionCreated(input)])
    expect(
      f.writes.mock.calls.filter(([, table]) => table === 'organization_billing_ledger')
    ).toHaveLength(1)
    expect(f.mail).toHaveBeenCalledTimes(2)
    expect(f.tables.subscription).toHaveLength(1)
  })
})

describe('G1–G2 actual native webhook failure and redelivery', () => {
  it.each(
    ['organization', 'user'].flatMap((owner) =>
      ['usage', 'commit'].map((failure) => [owner, failure])
    )
  )(
    'G1.1 outside-Checkout %s %s failure rolls back native and Studio writes before ordinary redelivery',
    async (owner, failure) => {
      const value = owner === 'user' ? personal() : event()
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      const native = await nativeFixture(owner === 'user' ? 'user_123' : 'owner-B')
      const before = structuredClone(f.tables)
      if (failure === 'commit') f.failCommit = true
      else f.failure = 'usage'
      const failed = await native.deliver(value)
      expect(failed.status).toBe(500)
      expect(await failed.json()).toEqual({ error: 'Subscription initialization failed' })
      expect(f.tables).toEqual(before)
      expect(f.tables.subscription).toEqual([])
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.info).not.toHaveBeenCalledWith(
        'Initialized native subscription billing',
        expect.anything()
      )
      expect(f.events.at(-1)).toBe('rollback')
      f.failure = ''
      f.failCommit = false
      f.writes.mockClear()
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        referenceType: owner,
        referenceId: owner === 'user' ? 'user_123' : 'org_123',
        billingTierId: owner === 'user' ? 'tier_personal' : 'tier_team',
        stripeCustomerId: stripeObject(value).customer,
        stripeSubscriptionId: stripeObject(value).id,
        metadata: { initializedStripeSubscriptionId: stripeObject(value).id },
      })
      const committed = structuredClone(f.tables)
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables).toEqual(committed)
      expect(f.tables.user[0].stripeCustomerId).toBe('cus_personal')
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
      expect(
        f.writes.mock.calls.filter(
          ([, table]) => table === (owner === 'user' ? 'user_stats' : 'organization_billing_ledger')
        )
      ).toHaveLength(1)
      if (owner === 'user') {
        expect(f.tables.user_stats[0]).toMatchObject({
          grantedOnboardingAllowanceUsd: '7',
          currentPeriodCost: '0',
        })
      } else {
        expect(f.tables.organization_billing_ledger[0]).toMatchObject({
          lastPeriodCost: '12',
          currentPeriodCost: '0',
        })
      }
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(f.events.indexOf('send')).toBeGreaterThan(f.events.indexOf('commit'))
      expect(f.transactionOptions).toEqual(Array(3).fill({ isolationLevel: 'serializable' }))
      expect(f.verify).toHaveBeenCalledTimes(3)
      expect(f.customerCreate).not.toHaveBeenCalled()
    }
  )

  it.each(['usage', 'commit'])(
    'G1.2 Checkout %s failure preserves the default row and onboarding until redelivery',
    async (failure) => {
      const value = personal()
      Object.assign(f.tables.system_billing_tier[0], {
        isDefault: true,
        monthlyPriceUsd: '0',
        includedUsageLimitUsd: '0',
      })
      f.tables.subscription = [
        {
          id: 'default_personal',
          referenceId: 'user_123',
          referenceType: 'user',
          billingTierId: 'tier_personal',
          plan: 'tier_personal',
          status: 'active',
          stripeCustomerId: null,
          stripeSubscriptionId: null,
          metadata: { source: 'default-tier' },
        },
      ]
      const native = await nativeFixture('user_123')
      expect((await native.upgrade('user_123', 'user')).status).toBe(200)
      const sub = stripeObject(value)
      sub.metadata = { subscriptionId: 'default_personal', referenceId: 'user_123' }
      f.retrieve.mockResolvedValue(sub)
      const completed = {
        ...value,
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'subscription',
            subscription: sub.id,
            client_reference_id: 'user_123',
            metadata: sub.metadata,
          },
        },
      } as unknown as Stripe.Event
      const before = structuredClone(f.tables)
      if (failure === 'commit') f.failCommit = true
      else f.failure = 'usage'
      expect((await native.deliver(completed)).status).toBe(500)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
      f.failCommit = false
      f.failure = ''
      f.writes.mockClear()
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        id: 'default_personal',
        stripeCustomerId: 'cus_personal',
        stripeSubscriptionId: sub.id,
        billingTierId: 'tier_personal',
        metadata: { source: 'default-tier', initializedStripeSubscriptionId: sub.id },
      })
      expect(f.tables.user_stats[0]).toMatchObject({
        grantedOnboardingAllowanceUsd: '7',
        currentPeriodCost: '0',
      })
      f.tables.user_stats[0].currentPeriodCost = '4'
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.user_stats[0]).toMatchObject({
        grantedOnboardingAllowanceUsd: '7',
        currentPeriodCost: '4',
      })
      expect(f.writes.mock.calls.filter(([, table]) => table === 'user_stats')).toHaveLength(1)
      expect(f.mail).toHaveBeenCalledOnce()
      expect(f.customerCreate).toHaveBeenCalledOnce()
      expect(f.tables.user[0].stripeCustomerId).toBe('cus_personal')
    }
  )

  it.each(['recipients', 'locale', 'second-recipient-template'] as const)(
    'G2.1 %s preparation failure leaves no initialized marker or partial send; native redelivery prepares current recipients once',
    async (failure) => {
      const value = event()
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      const native = await nativeFixture()
      const before = structuredClone(f.tables)
      if (failure === 'second-recipient-template') {
        f.render
          .mockResolvedValueOnce('owner template')
          .mockRejectedValueOnce(new Error('Template preparation failed'))
      } else f.failure = failure
      expect((await native.deliver(value)).status).toBe(500)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
      if (failure === 'second-recipient-template') expect(f.render).toHaveBeenCalledTimes(2)
      f.failure = ''
      f.writes.mockClear()
      f.tables.member[1].userId = 'user_123'
      expect((await native.deliver(value)).status).toBe(200)
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.mail.mock.calls.map(([message]) => message.to)).toEqual([
        'b@example.test',
        'personal@example.test',
      ])
      expect(f.mail.mock.calls.every(([message]) => message.emailType === 'updates')).toBe(true)
      expect(f.tables.subscription[0].metadata.initializedStripeSubscriptionId).toBe('sub_stripe')
      expect(
        f.writes.mock.calls.filter(([, table]) => table === 'organization_billing_ledger')
      ).toHaveLength(1)
      expect(f.events.indexOf('send')).toBeGreaterThan(f.events.indexOf('commit'))
    }
  )

  it('G2.2 personal locale preparation retries before once-only onboarding settlement and post-commit transport', async () => {
    const value = personal()
    f.tables.user[0].stripeCustomerId = 'cus_personal'
    const native = await nativeFixture('user_123')
    f.failure = 'locale'
    expect((await native.deliver(value)).status).toBe(500)
    expect(f.tables.subscription).toEqual([])
    expect(f.tables.user_stats[0]).toMatchObject({
      grantedOnboardingAllowanceUsd: '10',
      currentPeriodCost: '3',
    })
    expect(f.mail).not.toHaveBeenCalled()
    f.failure = ''
    f.mail.mockImplementation(async () => {
      expect(f.lifecycleHeld).toBe(false)
      expect(f.tables.subscription[0].metadata.initializedStripeSubscriptionId).toBe('sub_stripe')
      expect(f.tables.user_stats[0].grantedOnboardingAllowanceUsd).toBe('7')
      return { success: false, message: 'Existing best-effort transport policy' }
    })
    expect((await native.deliver(value)).status).toBe(200)
    expect((await native.deliver(value)).status).toBe(200)
    expect(f.mail).toHaveBeenCalledOnce()
    expect(f.tables.user_stats[0]).toMatchObject({
      grantedOnboardingAllowanceUsd: '7',
      currentPeriodCost: '0',
    })
  })

  it('G1.3 invalid native signature preserves its rejection and performs no initialization', async () => {
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const native = await nativeFixture()
    const before = structuredClone(f.tables)
    f.verify.mockRejectedValueOnce(new Error('Invalid signature'))
    expect((await native.deliver(event())).status).toBe(400)
    expect(f.tables).toEqual(before)
    expect(f.writes).not.toHaveBeenCalled()
    expect(f.mail).not.toHaveBeenCalled()
    expect(f.events.at(-1)).toBe('rollback')
  })

  it('G1.4 concurrent native creation requests use isolated serializable transactions with one committed initialization', async () => {
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const native = await nativeFixture()
    const responses = await Promise.all([native.deliver(event()), native.deliver(event())])
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(f.tables.subscription).toHaveLength(1)
    expect(
      f.writes.mock.calls.filter(([, table]) => table === 'organization_billing_ledger')
    ).toHaveLength(1)
    expect(f.mail.mock.calls.map(([message]) => message.to)).toEqual([
      'b@example.test',
      'c@example.test',
    ])
    expect(f.transactionOptions).toEqual(Array(2).fill({ isolationLevel: 'serializable' }))
  })
})

async function checkoutFixture(owner: 'user' | 'organization' = 'user') {
  const created = owner === 'user' ? personal() : event()
  if (owner === 'user') {
    Object.assign(f.tables.system_billing_tier[0], {
      isDefault: true,
      monthlyPriceUsd: '0',
      includedUsageLimitUsd: '0',
    })
    f.tables.subscription = [
      {
        id: 'default_personal',
        referenceId: 'user_123',
        referenceType: 'user',
        billingTierId: 'tier_personal',
        plan: 'tier_personal',
        status: 'active',
        stripeCustomerId: null,
        stripeSubscriptionId: null,
        metadata: { source: 'default-tier' },
      },
    ]
  }
  const native = await nativeFixture(owner === 'user' ? 'user_123' : 'owner-B')
  expect(
    (
      await native.upgrade(
        owner === 'user' ? 'user_123' : 'org_123',
        owner,
        owner === 'user' ? 1 : 5
      )
    ).status
  ).toBe(200)
  const params = f.checkoutCreate.mock.lastCall![0]
  const sub = stripeObject(created)
  sub.metadata = params.subscription_data.metadata
  f.retrieve.mockResolvedValue(sub)
  const completed = {
    ...created,
    type: 'checkout.session.completed',
    data: {
      object: {
        mode: 'subscription',
        subscription: sub.id,
        client_reference_id: params.client_reference_id,
        metadata: { ...params.metadata },
      },
    },
  } as unknown as Stripe.Event
  return { native, created, completed, session: completed.data.object as Stripe.Checkout.Session }
}

describe('H1–H2 actual native handler isolation and completion acknowledgment', () => {
  it('H1 repeated unsigned webhooks leave global hooks and actual profile Stripe effects at one call', async () => {
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const context = await configuredAuth.$context
    const loginAuth = betterAuth({
      ...configuredAuth.options,
      database: memoryAdapter(f.tables),
      secret: context.secret,
      plugins: [testUtils()],
    })
    const { headers } = await (await loginAuth.$context).test.login({ userId: 'owner-B' })
    const orgPlugin = configuredAuth.options.plugins.find(
      (plugin) => plugin.id === 'organization'
    ) as ReturnType<typeof organization>
    const hooks = orgPlugin.options.organizationHooks
    const profile = (name: string) =>
      profileRoute(
        new NextRequest('http://localhost:3000/api/organizations/org_123', {
          method: 'PUT',
          headers,
          body: JSON.stringify({ name }),
        }),
        { params: Promise.resolve({ id: 'org_123' }) }
      )
    expect((await profile('Before rejected webhooks')).status).toBe(200)
    expect(f.customerRetrieve).toHaveBeenCalledExactlyOnceWith('cus_team')
    expect(f.customerUpdate).toHaveBeenCalledExactlyOnceWith('cus_team', {
      name: 'Before rejected webhooks',
    })
    f.customerRetrieve.mockClear()
    f.customerUpdate.mockClear()
    const queriesBefore = f.queries.length
    for (const type of [
      'customer.subscription.created',
      'checkout.session.completed',
      'customer.subscription.updated',
      'customer.subscription.created',
    ]) {
      const response = await handleAuthRequest(
        new Request('http://localhost:3000/api/auth/stripe/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type }),
        })
      )
      expect(response.status).toBe(400)
      expect(orgPlugin.options.organizationHooks).toBe(hooks)
    }
    expect(f.queries).toHaveLength(queriesBefore)
    expect(f.verify).not.toHaveBeenCalled()
    expect(f.retrieve).not.toHaveBeenCalled()
    expect(f.writes).not.toHaveBeenCalled()
    expect(f.mail).not.toHaveBeenCalled()
    expect((await profile('After rejected webhooks')).status).toBe(200)
    expect(f.customerRetrieve).toHaveBeenCalledExactlyOnceWith('cus_team')
    expect(f.customerUpdate).toHaveBeenCalledExactlyOnceWith('cus_team', {
      name: 'After rejected webhooks',
    })
    expect(f.tables.organization[0]).toMatchObject({
      name: 'After rejected webhooks',
      stripeCustomerId: 'cus_team',
    })
  })

  it.each(
    (['user', 'organization'] as const).flatMap((owner) =>
      ['client-reference', 'metadata-reference', 'client-reference-precedence'].map(
        (reference) => ({ owner, reference })
      )
    )
  )(
    'H2.1 $owner $reference retrieval failure returns 500; ordinary native redelivery initializes the correlated row once',
    async ({ owner, reference }) => {
      const { native, created, completed, session } = await checkoutFixture(owner)
      if (reference === 'metadata-reference') session.client_reference_id = null
      if (reference === 'client-reference-precedence')
        session.metadata!.referenceId = 'unrelated-reference'
      expect((await native.deliver(created)).status).toBe(200)
      const before = structuredClone(f.tables)
      const customerCalls = f.customerCreate.mock.calls.length
      f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
      const response = await native.deliver(completed)
      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ error: 'Subscription initialization failed' })
      expect(f.tables).toEqual(before)
      expect(f.events.at(-1)).toBe('rollback')
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.render).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.retrieve).toHaveBeenCalledExactlyOnceWith('sub_stripe')
      expect(
        f.queries.some(
          (query) =>
            query.sql.includes('"subscription"."id" =') &&
            query.params.includes(session.metadata!.subscriptionId)
        )
      ).toBe(true)
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        id: session.metadata!.subscriptionId,
        referenceId: owner === 'user' ? 'user_123' : 'org_123',
        referenceType: owner,
        stripeSubscriptionId: 'sub_stripe',
        stripeCustomerId: owner === 'user' ? 'cus_personal' : 'cus_team',
        billingTierId: owner === 'user' ? 'tier_personal' : 'tier_team',
        seats: owner === 'user' ? 1 : 5,
        metadata: { initializedStripeSubscriptionId: 'sub_stripe' },
      })
      const usage =
        owner === 'user' ? f.tables.user_stats[0] : f.tables.organization_billing_ledger[0]
      expect(usage.currentPeriodCost).toBe('0')
      if (owner === 'user') expect(usage.grantedOnboardingAllowanceUsd).toBe('7')
      else expect(usage.lastPeriodCost).toBe('12')
      usage.currentPeriodCost = '4'
      expect((await native.deliver(completed)).status).toBe(200)
      expect(
        (owner === 'user' ? f.tables.user_stats[0] : f.tables.organization_billing_ledger[0])
          .currentPeriodCost
      ).toBe('4')
      expect(
        f.writes.mock.calls.filter(
          ([, table]) => table === (owner === 'user' ? 'user_stats' : 'organization_billing_ledger')
        )
      ).toHaveLength(1)
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(f.customerCreate).toHaveBeenCalledTimes(customerCalls)
      expect(f.tables.user[0].stripeCustomerId).toBe(owner === 'user' ? 'cus_personal' : null)
      expect(f.tables.organization[0].stripeCustomerId).toBe(
        owner === 'organization' ? 'cus_team' : null
      )
      expect(f.retrieve).toHaveBeenCalledTimes(3)
    }
  )

  it.each([
    'payment',
    'setup',
    'unmapped-price',
    'missing-subscription-correlation',
    'missing-reference-correlation',
    'unrelated-event',
  ])(
    'H2.2 legitimate native %s completion/no-op keeps HTTP 200 without lifecycle work',
    async (scenario) => {
      const { native, created, completed, session } = await checkoutFixture()
      if (scenario === 'payment' || scenario === 'setup') session.mode = scenario
      if (scenario === 'unmapped-price')
        stripeObject(created).items.data[0].price.id = 'price_unmapped'
      if (scenario === 'missing-subscription-correlation')
        session.metadata = { referenceId: session.metadata!.referenceId }
      if (scenario === 'missing-reference-correlation') {
        session.client_reference_id = null
        session.metadata = { subscriptionId: session.metadata!.subscriptionId }
      }
      const value =
        scenario === 'unrelated-event'
          ? ({ ...completed, type: 'customer.created' } as Stripe.Event)
          : completed
      const before = structuredClone(f.tables)
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables).toEqual(before)
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.render).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.retrieve).toHaveBeenCalledTimes(
        ['payment', 'setup', 'unrelated-event'].includes(scenario) ? 0 : 1
      )
    }
  )

  it.each(['missing-row', 'different-reference', 'missing-reference', 'missing-subscription-id'])(
    'H2.3 native retrieval failure for %s is not converted into a generic rejection gate',
    async (scenario) => {
      const { native, completed, session } = await checkoutFixture()
      if (scenario === 'missing-row') session.metadata!.subscriptionId = 'not-a-local-subscription'
      if (scenario === 'different-reference') session.client_reference_id = 'not-the-local-owner'
      if (scenario === 'missing-reference') {
        session.client_reference_id = null
        session.metadata = { subscriptionId: session.metadata!.subscriptionId }
      }
      if (scenario === 'missing-subscription-id')
        session.metadata = { referenceId: session.metadata!.referenceId }
      const before = structuredClone(f.tables)
      f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables).toEqual(before)
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it('H2.4 already initialized duplicate acknowledges native retrieval failure with no repeated settlement or email', async () => {
    const { native, completed } = await checkoutFixture()
    expect((await native.deliver(completed)).status).toBe(200)
    f.tables.user_stats[0].currentPeriodCost = '4'
    const before = structuredClone(f.tables)
    f.writes.mockClear()
    f.mail.mockClear()
    f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
    expect((await native.deliver(completed)).status).toBe(200)
    expect(f.tables).toEqual(before)
    expect(f.writes).not.toHaveBeenCalled()
    expect(f.mail).not.toHaveBeenCalled()
    expect(f.tables.user_stats[0]).toMatchObject({
      grantedOnboardingAllowanceUsd: '7',
      currentPeriodCost: '4',
    })
  })

  it('H2.5 signed unmapped created events and a later valid request do not inherit another request failure', async () => {
    const { native, completed } = await checkoutFixture()
    f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
    expect((await native.deliver(completed)).status).toBe(500)
    const before = structuredClone(f.tables)
    const unmappedCustomer = event('cus_unmapped', 'sub_unmapped')
    expect((await native.deliver(unmappedCustomer)).status).toBe(200)
    const unmappedPrice = personal()
    stripeObject(unmappedPrice).id = 'sub_unmapped_price'
    stripeObject(unmappedPrice).items.data[0].price.id = 'price_unmapped'
    expect((await native.deliver(unmappedPrice)).status).toBe(200)
    expect(f.tables).toEqual(before)
    expect(f.writes).not.toHaveBeenCalled()
    expect(f.mail).not.toHaveBeenCalled()
    expect((await native.deliver(completed)).status).toBe(200)
    expect(f.tables.user_stats[0].grantedOnboardingAllowanceUsd).toBe('7')
    expect(f.mail).toHaveBeenCalledOnce()
  })

  it('H2.6 correlated completion signature rejection stays 400 before retrieval or local correlation reads', async () => {
    const { native, completed } = await checkoutFixture()
    const before = structuredClone(f.tables)
    f.queries = []
    f.verify.mockRejectedValueOnce(new Error('Invalid signature'))
    expect((await native.deliver(completed)).status).toBe(400)
    expect(f.tables).toEqual(before)
    expect(f.queries).toEqual([])
    expect(f.retrieve).not.toHaveBeenCalled()
    expect(f.writes).not.toHaveBeenCalled()
    expect(f.mail).not.toHaveBeenCalled()
  })
})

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
      f.tables.system_billing_tier.push({
        ...f.tables.system_billing_tier[0],
        id: 'tier_existing',
        isDefault,
        stripeMonthlyPriceId: 'price_existing',
        stripeYearlyPriceId: null,
        monthlyPriceUsd: isDefault ? '0' : '49',
        includedUsageLimitUsd: isDefault ? '0' : '10',
      })
      const existing = {
        id: 'existing_subscription',
        referenceId: 'user_123',
        referenceType: 'user',
        billingTierId: 'tier_existing',
        plan: 'tier_existing',
        stripeCustomerId: 'cus_personal',
        stripeSubscriptionId: activated ? 'sub_existing' : null,
        status,
      }
      f.tables.subscription.push(existing)
      const native = await nativeFixture('user_123')
      expect((await native.deliver(value)).status).toBe(200)
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(2)
      expect(f.tables.subscription.find((row) => row.id === existing.id)).toEqual(existing)
      expect(f.tables.user_stats[0]).toMatchObject({
        currentPeriodCost: preserves ? '3' : '0',
        currentPeriodCopilotCost: preserves ? '1' : '0',
        grantedOnboardingAllowanceUsd: preserves ? '10' : '7',
      })
      expect(f.writes.mock.calls.filter(([, table]) => table === 'user_stats')).toHaveLength(
        preserves ? 0 : 1
      )
      expect(f.mail).toHaveBeenCalledOnce()
      expect(f.customerCreate).not.toHaveBeenCalled()
    }
  )

  async function deferred(owner: 'user' | 'organization') {
    const value = owner === 'user' ? personal() : event()
    f.tables.user[0].stripeCustomerId = 'cus_personal'
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const sub = stripeObject(value)
    sub.status = 'incomplete'
    const native = await nativeFixture(owner === 'user' ? 'user_123' : 'owner-B')
    const accounting = structuredClone({
      user_stats: f.tables.user_stats,
      organization_billing_ledger: f.tables.organization_billing_ledger,
      organization_member_billing_ledger: f.tables.organization_member_billing_ledger,
    })
    expect((await native.deliver(value)).status).toBe(200)
    expect((await native.deliver(value)).status).toBe(200)
    expect(f.tables.subscription).toHaveLength(1)
    expect(f.tables.subscription[0]).toMatchObject({
      referenceType: owner,
      referenceId: owner === 'user' ? 'user_123' : 'org_123',
      billingTierId: owner === 'user' ? 'tier_personal' : 'tier_team',
      stripeCustomerId: sub.customer,
      stripeSubscriptionId: sub.id,
      status: 'incomplete',
      seats: owner === 'user' ? 1 : 5,
    })
    expect(f.tables.subscription[0].metadata?.initializedStripeSubscriptionId).toBeUndefined()
    expect(f.tables).toMatchObject(accounting)
    expect(f.render).not.toHaveBeenCalled()
    expect(f.mail).not.toHaveBeenCalled()
    return {
      native,
      sub,
      accounting,
      updated: { ...value, type: 'customer.subscription.updated' } as Stripe.Event,
    }
  }

  it.each(
    (['user', 'organization'] as const).flatMap((owner) =>
      (['active', 'trialing'] as const).map((status) => ({ owner, status }))
    )
  )('I2.1 incomplete $owner activates on $status update only once', async ({ owner, status }) => {
    const { native, sub, updated } = await deferred(owner)
    sub.status = status
    sub.items.data[0].current_period_end += 100
    if (owner === 'organization') sub.items.data[0].quantity = 6
    expect((await native.deliver(updated)).status).toBe(200)
    expect(f.tables.subscription[0]).toMatchObject({
      status,
      seats: owner === 'user' ? 1 : 6,
      periodEnd: new Date(sub.items.data[0].current_period_end * 1000),
      metadata: { initializedStripeSubscriptionId: sub.id },
    })
    const ledger =
      owner === 'user' ? f.tables.user_stats[0] : f.tables.organization_billing_ledger[0]
    expect(ledger).toMatchObject({
      currentPeriodCost: '0',
      lastPeriodCost: owner === 'user' ? '3' : '12',
      ...(owner === 'user' ? { grantedOnboardingAllowanceUsd: '7' } : {}),
    })
    ledger.currentPeriodCost = '4'
    expect((await native.deliver(updated)).status).toBe(200)
    sub.status = 'active'
    expect((await native.deliver(updated)).status).toBe(200)
    expect(f.tables.subscription[0].status).toBe('active')
    expect(
      (owner === 'user' ? f.tables.user_stats[0] : f.tables.organization_billing_ledger[0])
        .currentPeriodCost
    ).toBe('4')
    expect(
      f.writes.mock.calls.filter(
        ([, table]) => table === (owner === 'user' ? 'user_stats' : 'organization_billing_ledger')
      )
    ).toHaveLength(1)
    expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
    expect(f.tables.user[0].stripeCustomerId).toBe('cus_personal')
    expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
    expect(f.customerCreate).not.toHaveBeenCalled()
    expect(f.transactionOptions).toEqual(Array(5).fill({ isolationLevel: 'serializable' }))
  })

  it.each(
    (['user', 'organization'] as const).flatMap((owner) =>
      (['incomplete_expired', 'past_due'] as const).map((status) => ({ owner, status }))
    )
  )(
    'I2.2 incomplete $owner to $status preserves accounting without activation',
    async ({ owner, status }) => {
      const { native, sub, updated, accounting } = await deferred(owner)
      sub.status = status
      expect((await native.deliver(updated)).status).toBe(200)
      expect((await native.deliver(updated)).status).toBe(200)
      expect(f.tables.subscription[0].status).toBe(status)
      expect(f.tables.subscription[0].metadata?.initializedStripeSubscriptionId).toBeUndefined()
      expect(f.tables).toMatchObject(accounting)
      expect(f.render).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.writes.mock.calls.every(([, table]) => table === 'subscription')).toBe(true)
    }
  )

  it.each([
    { owner: 'user', failure: 'usage' },
    { owner: 'user', failure: 'locale' },
    { owner: 'user', failure: 'commit' },
    { owner: 'organization', failure: 'usage' },
    { owner: 'organization', failure: 'recipients' },
    { owner: 'organization', failure: 'second-recipient-template' },
    { owner: 'organization', failure: 'commit' },
  ] as const)(
    'I2.3 actual $owner update $failure failure rolls back native and Studio state until redelivery',
    async ({ owner, failure }) => {
      const { native, sub, updated } = await deferred(owner)
      const before = structuredClone(f.tables)
      sub.status = 'active'
      sub.items.data[0].current_period_end += 100
      if (owner === 'organization') sub.items.data[0].quantity = 6
      if (failure === 'commit') f.failCommit = true
      else if (failure === 'second-recipient-template') {
        f.render
          .mockResolvedValueOnce('owner template')
          .mockRejectedValueOnce(new Error('Template failed'))
      } else f.failure = failure
      f.events = []
      const failed = await native.deliver(updated)
      expect(failed.status).toBe(500)
      expect(await failed.json()).toEqual({ error: 'Subscription initialization failed' })
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.events.at(-1)).toBe('rollback')
      f.failCommit = false
      f.failure = ''
      f.writes.mockClear()
      expect((await native.deliver(updated)).status).toBe(200)
      expect((await native.deliver(updated)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        id: before.subscription[0].id,
        status: 'active',
        seats: owner === 'user' ? 1 : 6,
        periodEnd: new Date(sub.items.data[0].current_period_end * 1000),
        stripeCustomerId: sub.customer,
        stripeSubscriptionId: sub.id,
        metadata: { initializedStripeSubscriptionId: sub.id },
      })
      expect(
        f.writes.mock.calls.filter(
          ([, table]) => table === (owner === 'user' ? 'user_stats' : 'organization_billing_ledger')
        )
      ).toHaveLength(1)
      expect(f.tables.user_stats[0].grantedOnboardingAllowanceUsd).toBe(
        owner === 'user' ? '7' : '10'
      )
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(f.events.indexOf('send')).toBeGreaterThan(f.events.indexOf('commit'))
      expect(f.transactionOptions).toEqual(Array(5).fill({ isolationLevel: 'serializable' }))
    }
  )

  it('I2.4 native update preparation commits before best-effort transport and does not retry sends', async () => {
    const { native, sub, updated } = await deferred('user')
    sub.status = 'active'
    f.mail.mockImplementation(async () => {
      expect(f.lifecycleHeld).toBe(false)
      expect(f.tables.subscription[0].metadata.initializedStripeSubscriptionId).toBe(sub.id)
      expect(f.tables.user_stats[0].grantedOnboardingAllowanceUsd).toBe('7')
      return { success: false, message: 'Existing best-effort transport policy' }
    })
    expect((await native.deliver(updated)).status).toBe(200)
    expect((await native.deliver(updated)).status).toBe(200)
    expect(f.mail).toHaveBeenCalledOnce()
  })

  it.each(['user', 'organization'] as const)(
    'I2.5 native %s Checkout completion defers incomplete activation to the eligible update',
    async (owner) => {
      const { native, created, completed } = await checkoutFixture(owner)
      const sub = stripeObject(created)
      sub.status = 'incomplete'
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.subscription[0].status).toBe('incomplete')
      expect(f.tables.subscription[0].metadata?.initializedStripeSubscriptionId).toBeUndefined()
      expect(f.tables.user_stats[0].grantedOnboardingAllowanceUsd).toBe('10')
      expect(f.tables.user_stats[0].currentPeriodCost).toBe('3')
      expect(f.tables.organization_billing_ledger[0].currentPeriodCost).toBe('12')
      expect(f.mail).not.toHaveBeenCalled()
      sub.status = 'active'
      const updated = { ...created, type: 'customer.subscription.updated' } as Stripe.Event
      expect((await native.deliver(updated)).status).toBe(200)
      expect((await native.deliver(updated)).status).toBe(200)
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0].metadata.initializedStripeSubscriptionId).toBe(sub.id)
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(
        f.writes.mock.calls.filter(
          ([, table]) => table === (owner === 'user' ? 'user_stats' : 'organization_billing_ledger')
        )
      ).toHaveLength(1)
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
      if (kind === 'invalid-signature')
        f.verify.mockRejectedValueOnce(new Error('Invalid signature'))
      const before = structuredClone(f.tables)
      f.writes.mockClear()
      const response = await native.deliver(updated)
      expect(response.status).toBe(
        kind === 'invalid-signature' ? 400 : kind === 'unmapped-single-item' ? 500 : 200
      )
      expect(f.tables).toEqual(before)
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
    }
  )
})

describe('J2 authoritative initialized native updates', () => {
  it.each(['fixed', 'adjustable'])(
    'J2.1 native %s confirmation synchronizes after an invitation consumes the old capacity',
    async (seatMode) => {
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      const created = event()
      const sub = stripeObject(created)
      const native = await nativeFixture()
      expect((await native.deliver(created)).status).toBe(200)
      const initialized = structuredClone(f.tables.subscription[0])
      f.tables.organization_billing_ledger[0].currentPeriodCost = '4'
      f.mail.mockClear()
      f.render.mockClear()
      f.writes.mockClear()
      f.stripeSubscriptions = [sub]
      f.tables.system_billing_tier.unshift({
        ...f.tables.system_billing_tier[0],
        id: 'tier_two_seats',
        displayName: 'Two seat team',
        stripeMonthlyPriceId: 'price_two',
        stripeYearlyPriceId: 'price_two_yearly',
        seatMode,
        seatCount: 2,
        seatMaximum: seatMode === 'fixed' ? 2 : 8,
      })
      expect((await native.upgrade('org_123', 'organization', 2)).status).toBe(200)
      expect(f.portal).toHaveBeenLastCalledWith(
        expect.objectContaining({
          customer: 'cus_team',
          flow_data: expect.objectContaining({
            type: 'subscription_update_confirm',
            subscription_update_confirm: expect.objectContaining({
              subscription: sub.id,
              items: [expect.objectContaining({ price: 'price_two', quantity: 2 })],
            }),
          }),
        })
      )
      const reserve = (email: string) =>
        withOrganizationAdmission({ organizationId: 'org_123' }, (tx) =>
          reserveOrganizationInvitations(tx, {
            organizationId: 'org_123',
            inviterId: 'owner-B',
            emails: [email],
            role: 'member',
          })
        )
      expect(await validateSeatAvailability('org_123')).toMatchObject({
        canInvite: true,
        currentSeats: 2,
        maxSeats: 5,
      })
      expect((await reserve('third@example.com')).invitations).toHaveLength(1)
      expect(f.tables.invitation).toHaveLength(1)
      sub.items.data[0].quantity = 2
      sub.items.data[0].price.id = 'price_two'
      sub.items.data[0].current_period_end += 500
      const updated = { ...created, type: 'customer.subscription.updated' } as Stripe.Event
      expect((await native.deliver(updated)).status).toBe(200)
      expect((await native.deliver(updated)).status).toBe(200)
      expect(f.tables.subscription[0]).toMatchObject({
        id: initialized.id,
        billingTierId: 'tier_two_seats',
        plan: 'tier_two_seats',
        seats: 2,
        stripeCustomerId: 'cus_team',
        stripeSubscriptionId: sub.id,
        periodEnd: new Date(sub.items.data[0].current_period_end * 1000),
        metadata: initialized.metadata,
      })
      sub.items.data[0].current_period_end += 500
      sub.cancel_at_period_end = true
      expect((await native.deliver(updated)).status).toBe(200)
      expect(f.tables.subscription[0]).toMatchObject({
        cancelAtPeriodEnd: true,
        periodEnd: new Date(sub.items.data[0].current_period_end * 1000),
      })
      expect(await validateSeatAvailability('org_123')).toMatchObject({
        canInvite: false,
        currentSeats: 3,
        maxSeats: 2,
        availableSeats: 0,
      })
      expect((await reserve('fourth@example.com')).invitations).toEqual([])
      expect(f.tables.invitation).toHaveLength(1)
      expect(f.tables.member).toHaveLength(2)
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
      expect(f.tables.organization_billing_ledger[0].currentPeriodCost).toBe('4')
      expect(f.writes.mock.calls.every(([, table]) => table === 'subscription')).toBe(true)
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.render).not.toHaveBeenCalled()
    }
  )

  it.each(
    ['created', 'updated'].flatMap((delivery) =>
      ['configured-quantity', 'occupied-seats'].map((violation) => ({ delivery, violation }))
    )
  )(
    'J2.2 first initialization through $delivery still rejects $violation and recovers on redelivery',
    async ({ delivery, violation }) => {
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      const created = event()
      const sub = stripeObject(created)
      const native = await nativeFixture()
      if (delivery === 'updated') {
        sub.status = 'incomplete'
        expect((await native.deliver(created)).status).toBe(200)
      }
      if (violation === 'occupied-seats')
        f.tables.invitation.push({ id: 'pending', organizationId: 'org_123', status: 'pending' })
      sub.status = 'active'
      sub.items.data[0].quantity = violation === 'configured-quantity' ? 9 : 2
      const value = { ...created, type: `customer.subscription.${delivery}` } as Stripe.Event
      const before = structuredClone(f.tables)
      expect((await native.deliver(value)).status).toBe(500)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.render).not.toHaveBeenCalled()
      f.tables.invitation = []
      sub.items.data[0].quantity = 2
      f.writes.mockClear()
      expect((await native.deliver(value)).status).toBe(200)
      expect((await native.deliver(value)).status).toBe(200)
      expect(f.tables.subscription).toHaveLength(1)
      expect(f.tables.subscription[0]).toMatchObject({
        seats: 2,
        metadata: { initializedStripeSubscriptionId: sub.id },
      })
      expect(f.tables.organization_billing_ledger[0].currentPeriodCost).toBe('0')
      expect(
        f.writes.mock.calls.filter(([, table]) => table === 'organization_billing_ledger')
      ).toHaveLength(1)
      expect(f.mail).toHaveBeenCalledTimes(2)
    }
  )

  it.each(['customer', 'price'])(
    'J2.3 an initialized marker does not bypass canonical %s validation',
    async (invalid) => {
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      const created = event()
      const sub = stripeObject(created)
      const native = await nativeFixture()
      expect((await native.deliver(created)).status).toBe(200)
      const before = structuredClone(f.tables)
      f.mail.mockClear()
      if (invalid === 'customer') sub.customer = 'cus_other'
      else sub.items.data[0].price.id = 'price_unmapped'
      expect(
        (
          await native.deliver({
            ...created,
            type: 'customer.subscription.updated',
          } as Stripe.Event)
        ).status
      ).toBe(500)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )
})

describe('K1 personal quantity before native charging', () => {
  function personalPurchase(payg: boolean) {
    const created = personal()
    Object.assign(f.tables.system_billing_tier[0], {
      isDefault: payg,
      monthlyPriceUsd: payg ? '0' : '49',
      yearlyPriceUsd: payg ? '0' : '490',
      includedUsageLimitUsd: payg ? '0' : '10',
    })
    if (!payg)
      f.tables.system_billing_tier.push({
        ...f.tables.system_billing_tier[0],
        id: 'tier_default',
        isDefault: true,
        monthlyPriceUsd: '0',
        yearlyPriceUsd: '0',
        includedUsageLimitUsd: '0',
        stripeMonthlyPriceId: null,
        stripeYearlyPriceId: null,
      })
    f.tables.subscription.push({
      id: 'local_default',
      referenceId: 'user_123',
      referenceType: 'user',
      billingTierId: payg ? 'tier_personal' : 'tier_default',
      plan: payg ? 'tier_personal' : 'tier_default',
      status: 'active',
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      metadata: { source: 'default-tier' },
    })
    return created
  }
  const purchases = [false, true].flatMap((payg) =>
    [false, true].map((annual) => ({ payg, annual }))
  )

  it.each(purchases.flatMap((purchase) => [undefined, 1].map((seats) => ({ ...purchase, seats }))))(
    'K1.1 native personal PAYG=$payg annual=$annual seats=$seats charges one and initializes once',
    async ({ payg, annual, seats }) => {
      const created = personalPurchase(payg)
      const native = await nativeFixture('user_123')
      expect((await native.upgrade('user_123', 'user', seats, annual)).status).toBe(200)
      expect(f.checkoutCreate).toHaveBeenCalledOnce()
      const params = f.checkoutCreate.mock.calls[0][0]
      const price = annual ? 'price_yearly' : 'price_monthly'
      expect(params.line_items).toEqual([{ price, quantity: 1 }])
      expect(params.customer).toBe('cus_personal')
      const sub = stripeObject(created)
      sub.items.data[0].quantity = params.line_items[0].quantity
      sub.items.data[0].price.id = price
      sub.items.data[0].price.recurring!.interval = annual ? 'year' : 'month'
      sub.metadata = params.subscription_data.metadata
      f.retrieve.mockResolvedValue(sub)
      const completed = {
        ...created,
        type: 'checkout.session.completed',
        data: {
          object: {
            mode: 'subscription',
            subscription: sub.id,
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
          },
        },
      } as unknown as Stripe.Event
      expect((await native.deliver(completed)).status).toBe(200)
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.subscription.filter((row) => row.stripeSubscriptionId === sub.id)).toEqual([
        expect.objectContaining({
          referenceType: 'user',
          referenceId: 'user_123',
          billingTierId: 'tier_personal',
          stripeCustomerId: 'cus_personal',
          seats: 1,
          billingInterval: annual ? 'year' : 'month',
          metadata: expect.objectContaining({ initializedStripeSubscriptionId: sub.id }),
        }),
      ])
      expect(f.tables.user[0].stripeCustomerId).toBe('cus_personal')
      expect(f.tables.user_stats[0]).toMatchObject({
        currentPeriodCost: '0',
        grantedOnboardingAllowanceUsd: '7',
      })
      expect(f.writes.mock.calls.filter(([, table]) => table === 'user_stats')).toHaveLength(1)
      expect(f.mail).toHaveBeenCalledOnce()
    }
  )

  it.each(purchases)(
    'K1.2 native personal PAYG=$payg annual=$annual rejects two before any native purchase effects',
    async ({ payg, annual }) => {
      personalPurchase(payg)
      const native = await nativeFixture('user_123')
      const before = structuredClone(f.tables)
      const response = await native.upgrade('user_123', 'user', 2, annual)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: 'Personal subscriptions require exactly one seat',
      })
      expect(f.native).toHaveBeenCalledOnce()
      expect(f.checkoutList).not.toHaveBeenCalled()
      expect(f.checkoutCreate).not.toHaveBeenCalled()
      expect(f.portal).not.toHaveBeenCalled()
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.tables).toEqual(before)
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it.each([undefined, 1])(
    'K1.3 native personal plan change with seats=%s keeps one unit and canonical Customer',
    async (seats) => {
      const created = personal()
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      const sub = stripeObject(created)
      const native = await nativeFixture('user_123')
      expect((await native.deliver(created)).status).toBe(200)
      const initialized = structuredClone(f.tables.subscription[0])
      f.tables.user_stats[0].currentPeriodCost = '4'
      f.mail.mockClear()
      f.writes.mockClear()
      f.stripeSubscriptions = [sub]
      f.tables.system_billing_tier.unshift({
        ...f.tables.system_billing_tier[0],
        id: 'tier_next',
        stripeMonthlyPriceId: 'price_next',
        stripeYearlyPriceId: 'price_next_yearly',
      })
      expect((await native.upgrade('user_123', 'user', 2)).status).toBe(400)
      expect(f.portal).not.toHaveBeenCalled()
      const annual = seats === 1
      const price = annual ? 'price_next_yearly' : 'price_next'
      expect((await native.upgrade('user_123', 'user', seats, annual)).status).toBe(200)
      expect(f.portal).toHaveBeenLastCalledWith(
        expect.objectContaining({
          customer: 'cus_personal',
          flow_data: expect.objectContaining({
            type: 'subscription_update_confirm',
            subscription_update_confirm: expect.objectContaining({
              subscription: sub.id,
              items: [expect.objectContaining({ price, quantity: 1 })],
            }),
          }),
        })
      )
      expect(f.checkoutCreate).not.toHaveBeenCalled()
      sub.items.data[0].price.id = price
      sub.items.data[0].price.recurring!.interval = annual ? 'year' : 'month'
      expect(
        (
          await native.deliver({
            ...created,
            type: 'customer.subscription.updated',
          } as Stripe.Event)
        ).status
      ).toBe(200)
      expect(f.tables.subscription[0]).toMatchObject({
        id: initialized.id,
        billingTierId: 'tier_next',
        stripeCustomerId: 'cus_personal',
        stripeSubscriptionId: sub.id,
        seats: 1,
        metadata: initialized.metadata,
      })
      expect(f.tables.user_stats[0]).toMatchObject({
        currentPeriodCost: '4',
        grantedOnboardingAllowanceUsd: '7',
      })
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.writes.mock.calls.every(([, table]) => table === 'subscription')).toBe(true)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )
})

describe('O1 canonical native Checkout retries and stale deliveries', () => {
  it.each(['checkout.session.completed', 'customer.subscription.updated'] as const)(
    'O1 stale PAYG %s cannot replace an initialized paid native subscription',
    async (type) => {
      const { native, created, completed } = await checkoutFixture()
      const payg = stripeObject(created)
      const paid = structuredClone(payg)
      paid.id = 'sub_paid'
      paid.items.data[0].price.id = 'price_paid'
      f.tables.system_billing_tier.push({
        ...f.tables.system_billing_tier[0],
        id: 'tier_paid',
        isDefault: false,
        monthlyPriceUsd: '49',
        stripeMonthlyPriceId: 'price_paid',
        stripeYearlyPriceId: null,
      })
      const paidCompletion = structuredClone(completed)
      ;(paidCompletion.data.object as Stripe.Checkout.Session).subscription = paid.id
      f.retrieve.mockImplementation(async (id: string) => (id === paid.id ? paid : payg))
      expect((await native.deliver(paidCompletion)).status).toBe(200)
      f.tables.user_stats[0].currentPeriodCost = '17'
      const before = structuredClone(f.tables)
      f.writes.mockClear()
      f.mail.mockClear()
      const stale = type === 'checkout.session.completed' ? completed : { ...created, type }
      expect((await native.deliver(stale as Stripe.Event)).status).toBe(500)
      expect(f.tables).toEqual(before)
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
      expect((await native.deliver(paidCompletion)).status).toBe(200)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it('O1 allows native reactivation after the established initialized contract is canceled', async () => {
    const { native, created, completed } = await checkoutFixture()
    const previous = stripeObject(created)
    expect((await native.deliver(completed)).status).toBe(200)
    previous.status = 'canceled'
    f.tables.subscription[0].status = 'canceled'
    const replacement = structuredClone(previous)
    replacement.id = 'sub_reactivated'
    replacement.status = 'active'
    const completion = structuredClone(completed)
    ;(completion.data.object as Stripe.Checkout.Session).subscription = replacement.id
    f.retrieve.mockImplementation(async (id: string) =>
      id === previous.id ? previous : replacement
    )
    f.mail.mockClear()
    expect((await native.deliver(completion)).status).toBe(200)
    expect(f.tables.subscription[0]).toMatchObject({
      stripeSubscriptionId: replacement.id,
      metadata: { initializedStripeSubscriptionId: replacement.id },
    })
    expect((await native.deliver(completion)).status).toBe(200)
    expect(f.mail).toHaveBeenCalledOnce()
  })

  it('O1 expires native PAYG Checkout before a paid replacement reuses its default subscription row', async () => {
    const { native } = await checkoutFixture()
    const params = f.checkoutCreate.mock.lastCall![0]
    f.checkoutList.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          ...params,
          id: 'cs_payg',
          status: 'open',
          url: 'https://checkout.stripe.test/payg',
          line_items: { data: [{ price: { id: 'price_monthly' }, quantity: 1 }] },
        }
      },
    }))
    f.tables.system_billing_tier.push({
      ...f.tables.system_billing_tier[0],
      id: 'tier_paid',
      isDefault: false,
      monthlyPriceUsd: '49',
      stripeMonthlyPriceId: 'price_paid',
    })
    const before = structuredClone(f.tables.subscription)
    expect((await native.upgrade('user_123', 'user', 1, false, 'tier_paid')).status).toBe(200)
    expect(f.checkoutExpire).toHaveBeenCalledExactlyOnceWith('cs_payg')
    expect(f.checkoutExpire.mock.invocationCallOrder[0]).toBeLessThan(
      f.checkoutCreate.mock.invocationCallOrder[1]
    )
    expect(f.checkoutCreate.mock.lastCall![0]).toMatchObject({
      line_items: [{ price: 'price_paid', quantity: 1 }],
      metadata: { subscriptionId: 'default_personal', referenceId: 'user_123' },
    })
    expect(f.tables.subscription).toEqual(before)
    expect(f.tables.user_stats[0].grantedOnboardingAllowanceUsd).toBe('10')
    expect(f.mail).not.toHaveBeenCalled()
  })

  it.each(['user', 'organization'] as const)(
    'O1 serializes %s retries, reuses matching native Checkout and expires a superseded price',
    async (owner) => {
      if (owner === 'user') personal()
      const native = await nativeFixture(owner === 'user' ? 'user_123' : 'owner-B')
      const sessions: any[] = []
      f.checkoutCreate.mockImplementation(async (params: any) => {
        expect(f.held).toBe(true)
        const session = {
          ...params,
          id: `cs_${sessions.length}`,
          status: 'open',
          url: `https://checkout.stripe.test/${sessions.length}`,
          line_items: {
            data: params.line_items.map((item: any) => ({
              price: { id: item.price },
              quantity: item.quantity,
            })),
          },
        }
        sessions.push(session)
        return session
      })
      f.checkoutList.mockImplementation((query: any) => ({
        async *[Symbol.asyncIterator]() {
          expect(f.held).toBe(true)
          expect(query).toMatchObject({
            customer: owner === 'user' ? 'cus_personal' : 'cus_team',
            status: 'open',
            expand: ['data.line_items'],
          })
          // Other Stripe flows on this Customer are not native attempts for this subject.
          for (const fields of [
            { mode: 'payment' },
            { metadata: { referenceId: reference, subscriptionId: 'unmapped' } },
            {
              metadata: {
                referenceId: 'another-subject',
                subscriptionId: sessions[0]?.metadata.subscriptionId,
              },
            },
          ])
            yield { ...sessions[0], ...fields, id: 'unrelated-session' }
          yield* sessions.filter((session) => session.status === 'open')
        },
      }))
      f.checkoutExpire.mockImplementation(async (id: string) => {
        expect(f.held).toBe(true)
        const session = sessions.find((session) => session.id === id)
        session.status = 'expired'
        return session
      })
      const reference = owner === 'user' ? 'user_123' : 'org_123'
      const seats = owner === 'user' ? 1 : 5
      const responses = await Promise.all([
        native.upgrade(reference, owner, seats),
        native.upgrade(reference, owner, seats),
      ])
      expect(responses.map((response) => response.status)).toEqual([200, 200])
      expect(await responses[0].json()).toEqual(await responses[1].json())
      expect(f.checkoutCreate).toHaveBeenCalledOnce()
      expect(f.customerCreate).toHaveBeenCalledOnce()
      const changed = await native.upgrade(reference, owner, seats, true)
      expect(changed.status).toBe(200)
      expect(f.checkoutExpire).toHaveBeenCalledExactlyOnceWith('cs_0')
      expect(sessions.map((session) => session.status)).toEqual(['expired', 'open'])
      expect(f.checkoutCreate).toHaveBeenCalledTimes(2)
      // A racing completion/failed expiry must not open yet another Checkout.
      f.checkoutExpire.mockRejectedValueOnce(new Error('Session is no longer open'))
      expect((await native.upgrade(reference, owner, seats)).status).toBe(503)
      expect(f.checkoutCreate).toHaveBeenCalledTimes(2)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )
})

describe('Q1 team deletion and payable native Checkout', () => {
  const remove = () =>
    deleteTeam(
      new NextRequest('http://localhost:3000/api/organizations/org_123', { method: 'DELETE' }),
      {
        params: Promise.resolve({ id: 'org_123' }),
      }
    )
  function listCheckout(
    status: string | null,
    subscription: string | { id: string } | null = null
  ) {
    const session = { ...f.checkoutCreate.mock.lastCall![0], id: 'cs_team', status, subscription }
    f.checkoutList.mockImplementation((query: any) => ({
      async *[Symbol.asyncIterator]() {
        expect(query.customer).toBe('cus_team')
        if (!query.status || query.status === session.status) yield session
      },
    }))
    return session
  }
  function hold() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    return { promise, release }
  }
  const expectRetained = (before: Tables) => {
    expect(f.tables).toEqual(before)
    expect(f.deletes).not.toHaveBeenCalled()
    expect(f.checkoutExpire).not.toHaveBeenCalled()
    expect(f.reads.length).toBeGreaterThan(0)
    expect(f.reads.every(({ scope }) => scope === 'transaction')).toBe(true)
  }

  it.each([false, true])(
    'Q1 provider creation retains billing access before its first webhook, canceled history=%s',
    async (history) => {
      let native: Awaited<ReturnType<typeof nativeFixture>>
      if (history) {
        const previous = await checkoutFixture('organization')
        native = previous.native
        expect((await native.deliver(previous.completed)).status).toBe(200)
        const old = stripeObject(previous.created)
        old.status = 'canceled'
        expect(
          (
            await native.deliver({
              ...previous.created,
              type: 'customer.subscription.updated',
              data: { object: old },
            })
          ).status
        ).toBe(200)
        listCheckout('complete', old.id)
        f.stripeSubscriptions.push(old)
      } else {
        f.tables.organization[0].stripeCustomerId = 'cus_team'
        native = await nativeFixture()
      }
      const created = event('cus_team', 'sub_dashboard')
      const remote = stripeObject(created)
      remote.metadata = {}
      f.stripeSubscriptions.push(remote)
      expect(f.tables.subscription.every((row) => row.stripeSubscriptionId !== remote.id)).toBe(
        true
      )
      f.tables.organization_billing_ledger[0].currentPeriodCost = '12'
      f.reads = []
      f.mail.mockClear()
      f.customerCreate.mockClear()
      f.checkoutCreate.mockClear()
      const before = structuredClone(f.tables)
      expect((await remove()).status).toBe(409)
      expectRetained(before)
      expect(f.providerSubscriptionsList).toHaveBeenCalledExactlyOnceWith({
        customer: 'cus_team',
        status: 'all',
        limit: 100,
      })
      await portal('cus_team')
      expect((await native.deliver(created)).status).toBe(200)
      expect((await native.deliver(created)).status).toBe(200)
      expect(f.tables.subscription.filter((row) => row.stripeSubscriptionId === remote.id)).toEqual(
        [
          expect.objectContaining({
            referenceType: 'organization',
            referenceId: 'org_123',
            stripeCustomerId: 'cus_team',
            billingTierId: 'tier_team',
            status: 'active',
          }),
        ]
      )
      expect(f.tables.organization_billing_ledger[0].currentPeriodCost).toBe('0')
      expect(f.mail).toHaveBeenCalledTimes(2)
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.checkoutCreate).not.toHaveBeenCalled()
      await portal('cus_team')
    }
  )

  it.each([
    'active',
    'trialing',
    'incomplete',
    'past_due',
    'unpaid',
    'paused',
    'canceled',
    'incomplete_expired',
  ] as const)(
    'Q1 provider-only %s subscription preserves terminal-only admin deletion',
    async (status) => {
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      f.tables.member[0].role = 'admin'
      const remote = stripeObject(event())
      remote.status = status
      f.stripeSubscriptions = [remote]
      const before = structuredClone(f.tables)
      const terminal = status === 'canceled' || status === 'incomplete_expired'
      expect((await remove()).status).toBe(terminal ? 200 : 409)
      if (terminal) {
        expect(f.tables.organization).toEqual([])
        expect(f.tables.member).toEqual([])
      } else expectRetained(before)
      expect(f.providerSubscriptionsList).toHaveBeenCalledExactlyOnceWith({
        customer: 'cus_team',
        status: 'all',
        limit: 100,
      })
      expect(f.retrieve).not.toHaveBeenCalled()
      expect(f.checkoutExpire).not.toHaveBeenCalled()
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it.each(['live second page', 'list failure', 'second page failure'])(
    'Q1 provider listing retains access for %s',
    async (reason) => {
      f.tables.organization[0].stripeCustomerId = 'cus_team'
      const pages = vi.fn()
      f.providerSubscriptionsList.mockImplementation(() => ({
        async *[Symbol.asyncIterator]() {
          expect(f.held).toBe(true)
          if (reason === 'list failure') throw new Error('Provider listing failed')
          for (let i = 0; i < 100; i++)
            yield { ...stripeObject(event()), id: `old_${i}`, status: 'canceled' }
          pages('second')
          if (reason === 'second page failure') throw new Error('Provider listing failed')
          yield stripeObject(event())
        },
      }))
      const before = structuredClone(f.tables)
      expect((await remove()).status).toBe(409)
      expectRetained(before)
      expect(pages).toHaveBeenCalledTimes(reason === 'list failure' ? 0 : 1)
      expect(f.providerSubscriptionsList).toHaveBeenCalledExactlyOnceWith({
        customer: 'cus_team',
        status: 'all',
        limit: 100,
      })
    }
  )

  it.each(['open', 'complete'])(
    'Q1 retains the native Customer and access for %s Checkout, then initializes completion once',
    async (status) => {
      const { native, created, completed } = await checkoutFixture('organization')
      const checkout = listCheckout(status, status === 'complete' ? stripeObject(created).id : null)
      expect(f.tables.subscription[0]).toMatchObject({ status: 'incomplete' })
      expect(f.tables.subscription[0].referenceType).not.toBe('organization')
      const before = structuredClone(f.tables)
      f.reads = []
      const response = await remove()
      expect(response.status).toBe(409)
      expect(await response.json()).toEqual({
        error: 'Cannot delete an organization while Checkout or subscription payment is unresolved',
      })
      expectRetained(before)
      expect(f.checkoutList).toHaveBeenLastCalledWith({ customer: 'cus_team', limit: 100 })
      checkout.status = 'complete'
      checkout.subscription = stripeObject(created).id
      expect((await native.deliver(completed)).status).toBe(200)
      expect((await native.deliver(completed)).status).toBe(200)
      expect(f.tables.subscription[0]).toMatchObject({
        referenceType: 'organization',
        status: 'active',
        stripeCustomerId: 'cus_team',
      })
      expect(f.tables.organization_billing_ledger[0].currentPeriodCost).toBe('0')
      expect(f.mail).toHaveBeenCalledTimes(2)
      await portal('cus_team')
    }
  )

  it.each(['expired', 'canceled', 'incomplete_expired'])(
    'Q1 permits ordinary admin deletion after verified %s abandonment',
    async (status) => {
      const { created } = await checkoutFixture('organization')
      f.tables.member[0].role = 'admin'
      listCheckout(
        status === 'expired' ? 'expired' : 'complete',
        status === 'expired' ? null : { id: stripeObject(created).id }
      )
      if (status !== 'expired') stripeObject(created).status = status as Stripe.Subscription.Status
      f.retrieve.mockClear()
      f.reads = []
      expect((await remove()).status).toBe(200)
      expect(f.tables.organization).toEqual([])
      expect(f.tables.member).toEqual([])
      expect(f.deletes).toHaveBeenCalledExactlyOnceWith('transaction', 'organization')
      expect(f.reads.every(({ scope }) => scope === 'transaction')).toBe(true)
      expect(f.retrieve).toHaveBeenCalledTimes(status === 'expired' ? 0 : 1)
      expect(f.checkoutExpire).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it.each([
    'active',
    'trialing',
    'incomplete',
    'past_due',
    'unpaid',
    'paused',
    'canceled',
    'incomplete_expired',
  ] as const)(
    'Q1 checks a native %s subscription ID even without an open Checkout or normalized reference type',
    async (status) => {
      const { created } = await checkoutFixture('organization')
      const remote = stripeObject(created)
      remote.status = status
      // A native update can persist the Stripe ID before Studio initialization.
      f.tables.subscription[0].stripeSubscriptionId = remote.id
      f.reads = []
      const terminal = status === 'canceled' || status === 'incomplete_expired'
      expect((await remove()).status).toBe(terminal ? 200 : 409)
      expect(f.tables.organization).toHaveLength(terminal ? 0 : 1)
      expect(f.retrieve).toHaveBeenLastCalledWith(remote.id)
      expect(f.checkoutExpire).not.toHaveBeenCalled()
    }
  )

  it.each([
    'missing subscription',
    'unknown status',
    'wrong customer',
    'list failure',
    'retrieve failure',
  ])('Q1 retains the team and memberships when billing is unresolved: %s', async (reason) => {
    const { created } = await checkoutFixture('organization')
    listCheckout(
      reason === 'unknown status' ? null : 'complete',
      reason === 'missing subscription' ? null : stripeObject(created).id
    )
    if (reason === 'wrong customer') stripeObject(created).customer = 'cus_other'
    if (reason === 'list failure')
      f.checkoutList.mockImplementation(() => {
        throw new Error('Stripe lookup failed')
      })
    if (reason === 'retrieve failure')
      f.retrieve.mockRejectedValue(new Error('Stripe lookup failed'))
    const before = structuredClone(f.tables)
    f.reads = []
    expect((await remove()).status).toBe(409)
    expectRetained(before)
  })

  it('Q1 ignores unrelated sessions on the canonical Customer', async () => {
    await checkoutFixture('organization')
    const session = listCheckout('expired')
    f.checkoutList.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { ...session, status: 'open', mode: 'payment' }
        yield {
          ...session,
          status: 'open',
          metadata: { referenceId: 'other', subscriptionId: session.metadata.subscriptionId },
        }
        yield {
          ...session,
          status: 'open',
          metadata: { referenceId: 'org_123', subscriptionId: 'unmapped' },
        }
        yield session
      },
    }))
    expect((await remove()).status).toBe(200)
    expect(f.retrieve).not.toHaveBeenCalled()
    expect(f.checkoutExpire).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'Q1 deletes a no-Customer team without Stripe reads, billing enabled=%s',
    async (enabled) => {
      f.billingEnabled = enabled
      expect((await remove()).status).toBe(200)
      expect(f.tables.organization).toEqual([])
      expect(f.checkoutList).not.toHaveBeenCalled()
      expect(f.providerSubscriptionsList).not.toHaveBeenCalled()
      expect(f.retrieve).not.toHaveBeenCalled()
      expect(f.checkoutExpire).not.toHaveBeenCalled()
    }
  )

  it('Q1 checkout-first holds deletion until the payable native session exists', async () => {
    const native = await nativeFixture()
    const gate = hold()
    f.checkoutCreate.mockImplementation(async (params: Row) => {
      await gate.promise
      return { ...params, id: 'cs_team', status: 'open', url: 'https://checkout.stripe.test/team' }
    })
    const purchase = native.upgrade('org_123', 'organization', 5)
    await vi.waitFor(() => expect(f.checkoutCreate).toHaveBeenCalledOnce())
    const deletion = remove()
    try {
      await vi.waitFor(() => expect(f.events.filter((event) => event === 'wait')).toHaveLength(2))
      expect(f.deletes).not.toHaveBeenCalled()
      listCheckout('open')
    } finally {
      gate.release()
    }
    expect((await purchase).status).toBe(200)
    expect((await deletion).status).toBe(409)
    expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
    expect(f.tables.member).toHaveLength(2)
    expect(f.customerCreate).toHaveBeenCalledOnce()
    expect(f.checkoutExpire).not.toHaveBeenCalled()
  })

  it('Q1 delete-first holds Checkout through commit, which then rejects without creating a Customer', async () => {
    const native = await nativeFixture()
    const gate = hold()
    f.deletionHold = gate.promise
    const deletion = remove()
    await vi.waitFor(() => expect(f.deletes).toHaveBeenCalledOnce())
    const purchase = native.upgrade('org_123', 'organization', 5)
    try {
      await vi.waitFor(() => expect(f.events.filter((event) => event === 'wait')).toHaveLength(2))
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.checkoutCreate).not.toHaveBeenCalled()
    } finally {
      gate.release()
    }
    expect((await deletion).status).toBe(200)
    expect((await purchase).status).toBe(403)
    expect(f.tables.organization).toEqual([])
    expect(f.tables.member).toEqual([])
    expect(f.customerCreate).not.toHaveBeenCalled()
    expect(f.checkoutCreate).not.toHaveBeenCalled()
  })

  it('Q1 rechecks deletion authority after waiting behind an organization mutation', async () => {
    const gate = hold()
    const mutation = withOrganizationAdmission({ organizationId: 'org_123' }, async () => {
      await gate.promise
      f.tables.member[0].role = 'member'
    })
    await vi.waitFor(() => expect(f.events).toContain('lock'))
    const deletion = remove()
    try {
      await vi.waitFor(() => expect(f.events.filter((event) => event === 'wait')).toHaveLength(2))
    } finally {
      gate.release()
    }
    await mutation
    expect((await deletion).status).toBe(403)
    expect(f.deletes).not.toHaveBeenCalled()
    expect(f.checkoutList).not.toHaveBeenCalled()
    expect(f.tables.organization).toHaveLength(1)
  })

  it.each(['signed out', 'departed', 'member'])(
    'Q1 rejects %s deletion before reading or mutating Stripe',
    async (actor) => {
      f.sessionUserId =
        actor === 'signed out' ? '' : actor === 'departed' ? 'departed-A' : 'member-C'
      expect((await remove()).status).toBe(actor === 'signed out' ? 401 : 403)
      expect(f.checkoutList).not.toHaveBeenCalled()
      expect(f.retrieve).not.toHaveBeenCalled()
      expect(f.deletes).not.toHaveBeenCalled()
    }
  )

  it.each(['workspace', 'active', 'trialing', 'scheduled cancellation'])(
    'Q1 preserves the existing %s deletion guard inside admission',
    async (blocker) => {
      if (blocker === 'workspace')
        f.tables.workspace = [
          { id: 'ws', billingOwnerType: 'organization', billingOwnerOrganizationId: 'org_123' },
        ]
      else
        f.tables.subscription.push({
          id: 'blocking',
          referenceType: 'organization',
          referenceId: 'org_123',
          status: blocker,
          cancelAtPeriodEnd: blocker === 'scheduled cancellation',
        })
      expect((await remove()).status).toBe(409)
      expect(f.reads.every(({ scope }) => scope === 'transaction')).toBe(true)
      expect(f.deletes).not.toHaveBeenCalled()
      expect(f.checkoutList).not.toHaveBeenCalled()
    }
  )

  it('Q1 a failed deletion commit preserves the canonical Customer and membership', async () => {
    await checkoutFixture('organization')
    listCheckout('expired')
    const before = structuredClone(f.tables)
    f.failCommit = true
    expect((await remove()).status).toBe(500)
    expect(f.tables).toEqual(before)
    expect(f.checkoutExpire).not.toHaveBeenCalled()
  })
})

describe('Checkout native validation before reconciliation', () => {
  it('P1 preserves native server API upgrades without HTTP Checkout reconciliation', async () => {
    personal()
    const native = await nativeFixture('user_123')
    await expect(
      native.auth.api.upgradeSubscription({
        headers: native.headers,
        body: {
          plan: 'tier_personal',
          referenceId: 'user_123',
          customerType: 'user',
          seats: 1,
          disableRedirect: true,
        },
      })
    ).resolves.toMatchObject({ url: 'https://checkout.stripe.test/session', redirect: false })
    expect(f.checkoutCreate).toHaveBeenCalledOnce()
    expect(f.checkoutList).not.toHaveBeenCalled()
    expect(f.checkoutExpire).not.toHaveBeenCalled()
  })

  const rejected: Array<{
    name: string
    headers?: Record<string, string>
    body?: Record<string, unknown>
    raw?: string
    status: number
  }> = [
    { name: 'cookie Origin', headers: { origin: 'https://untrusted.example' }, status: 403 },
    ...['successUrl', 'cancelUrl', 'returnUrl'].map((field) => ({
      name: field,
      body: { [field]: 'https://untrusted.example/return' },
      status: 403,
    })),
    { name: 'annual string', body: { annual: 'true' }, status: 400 },
    { name: 'redirect boolean', body: { disableRedirect: 'true' }, status: 400 },
    { name: 'redirect body type', body: { cancelUrl: {} }, status: 400 },
    { name: 'text media', headers: { 'content-type': 'text/plain' }, status: 415 },
    { name: 'malformed JSON', raw: '{"plan":', status: 400 },
  ]
  it.each(
    rejected.flatMap((input) => [false, true].map((replacement) => ({ ...input, replacement })))
  )('P1 rejects $name before Checkout changes (replacement=$replacement)', async (input) => {
    personal()
    const native = await nativeFixture('user_123', true)
    const body = {
      plan: 'tier_personal',
      referenceId: 'user_123',
      customerType: 'user',
      seats: 1,
      successUrl: '/workspace',
      cancelUrl: '/workspace',
      disableRedirect: true,
    }
    const request = (value: any, headers: Record<string, string> = {}, raw?: string) =>
      handleAuthRequest(
        new Request('http://localhost:3000/api/auth/subscription/upgrade', {
          method: 'POST',
          headers: {
            ...Object.fromEntries(native.headers),
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
            ...headers,
          },
          body: raw ?? JSON.stringify(value),
        })
      )
    expect((await request(body)).status).toBe(200)
    const params = f.checkoutCreate.mock.lastCall![0]
    const open = {
      ...params,
      id: 'cs_open',
      status: 'open',
      url: 'https://checkout.stripe.test/open',
      line_items: { data: [{ price: { id: 'price_monthly' }, quantity: 1 }] },
    }
    f.checkoutList.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield open
      },
    }))
    const before = structuredClone(f.tables)
    f.checkoutList.mockClear()
    f.checkoutCreate.mockClear()
    f.checkoutExpire.mockClear()
    f.customerCreate.mockClear()
    const response = await request(
      {
        ...body,
        ...(input.replacement ? { annual: true } : {}),
        ...('body' in input ? input.body : {}),
      },
      'headers' in input ? input.headers : {},
      'raw' in input ? input.raw : undefined
    )
    expect(response.status).toBe(input.status)
    expect(f.checkoutList).not.toHaveBeenCalled()
    expect(f.checkoutExpire).not.toHaveBeenCalled()
    expect(f.checkoutCreate).not.toHaveBeenCalled()
    expect(f.customerCreate).not.toHaveBeenCalled()
    expect(f.tables).toEqual(before)
    expect(f.mail).not.toHaveBeenCalled()
  })

  it('P1 native defaults permit valid provisioning, reuse and replacement through the authenticated HTTP handler', async () => {
    personal()
    const native = await nativeFixture('user_123', true)
    const body = { plan: 'tier_personal', referenceId: 'user_123' }
    const request = (value: any) =>
      handleAuthRequest(
        new Request('http://localhost:3000/api/auth/subscription/upgrade', {
          method: 'POST',
          headers: {
            ...Object.fromEntries(native.headers),
            origin: 'http://localhost:3000',
            'content-type': 'application/json',
          },
          body: JSON.stringify(value),
        })
      )
    expect((await request(body)).status).toBe(200)
    const params = f.checkoutCreate.mock.lastCall![0]
    expect(params).toMatchObject({
      cancel_url: 'http://localhost:3000/',
      line_items: [{ price: 'price_monthly', quantity: 1 }],
    })
    expect(new URL(params.success_url).searchParams.get('callbackURL')).toBe('/')
    const open = {
      ...params,
      id: 'cs_default',
      status: 'open',
      url: 'https://checkout.stripe.test/default',
      line_items: { data: [{ price: { id: 'price_monthly' }, quantity: 1 }] },
    }
    f.checkoutList.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield open
      },
    }))
    const reuse = await request(body)
    expect(reuse.status).toBe(200)
    expect(await reuse.json()).toMatchObject({ url: open.url, redirect: true })
    expect(f.checkoutCreate).toHaveBeenCalledOnce()
    expect(f.checkoutExpire).not.toHaveBeenCalled()
    expect((await request({ ...body, annual: true })).status).toBe(200)
    expect(f.checkoutExpire).toHaveBeenCalledExactlyOnceWith(open.id)
    expect(f.checkoutCreate).toHaveBeenCalledTimes(2)
    expect(f.customerCreate).toHaveBeenCalledOnce()
    expect(f.mail).not.toHaveBeenCalled()
  })
})
