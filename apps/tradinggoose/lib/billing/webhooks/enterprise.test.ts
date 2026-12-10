/** @vitest-environment node */
import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type Stripe from 'stripe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAuthRequest } from '@/app/api/auth/[...all]/route'
import { POST as portalRoute } from '@/app/api/billing/portal/route'
import { handleManualEnterpriseSubscription } from './enterprise'

const f = vi.hoisted(() => ({
  team: null as Record<string, any> | null,
  contracts: [] as Record<string, any>[],
  tail: Promise.resolve(),
  held: false,
  failCommit: false,
  pauseInsert: Promise.resolve(),
  pauseCheckout: Promise.resolve(),
  events: [] as string[],
  queries: [] as { sql: string; params: unknown[] }[],
  writes: vi.fn(),
  portal: vi.fn(),
  mail: vi.fn(),
  info: vi.fn(),
  native: vi.fn(),
  tier: vi.fn(),
}))
function select(read: () => { team: typeof f.team }) {
  let table = ''
  const rows = () =>
    table === 'organization'
      ? read().team
        ? [read().team]
        : []
      : [{ id: 'owner-B', name: 'Current owner', email: 'b@example.test' }]
  const query = {
    from: (value: Parameters<typeof getTableName>[0]) => {
      table = getTableName(value)
      return query
    },
    innerJoin: () => query,
    where: (condition: SQL) => {
      const sql = new PgDialect().sqlToQuery(condition)
      f.queries.push(sql)
      expect(sql.params[0]).toBe('org_123')
      return query
    },
    limit: () => query,
    for: async (mode: string) => {
      expect(mode).toBe('update')
      expect(f.held).toBe(true)
      f.events.push('read-canonical')
      return rows()
    },
    then: (resolve: any, reject: any) => Promise.resolve(rows()).then(resolve, reject),
  }
  return query
}
function update(read: () => { team: typeof f.team }, scope: string) {
  return (table: Parameters<typeof getTableName>[0]) => ({
    set: (values: Record<string, unknown>) => ({
      where: async (condition: SQL) => {
        expect(getTableName(table)).toBe('organization')
        expect(new PgDialect().sqlToQuery(condition).params).toEqual(['org_123'])
        f.writes(scope, values)
        if (read().team) Object.assign(read().team!, values)
      },
    }),
  })
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: {
    select: () => select(() => f),
    update: update(() => f, 'global'),
    insert: () => {
      throw new Error('Enterprise persistence must use admission transaction')
    },
  },
  organizationAdmissionDb: {
    transaction: async (write: (tx: any) => Promise<unknown>) => {
      let release!: () => void
      let draft: { team: typeof f.team; contracts: typeof f.contracts } | undefined
      const state = () => (draft ??= structuredClone({ team: f.team, contracts: f.contracts }))
      try {
        const result = await write({
          execute: async (statement: SQL) => {
            const query = new PgDialect().sqlToQuery(statement)
            expect(query.sql).toBe('select pg_advisory_xact_lock($1, hashtext($2))')
            expect(query.params).toEqual([1910620202, 'org_123'])
            const previous = f.tail
            f.tail = new Promise<void>((done) => {
              release = done
            })
            f.events.push('wait')
            await previous
            f.held = true
            f.events.push('lock')
          },
          select: () => select(state),
          update: update(state, 'transaction'),
          insert: (table: Parameters<typeof getTableName>[0]) => ({
            values: (row: Record<string, any>) => ({
              onConflictDoUpdate: ({ target, set }: { target: { name: string }; set: object }) => ({
                returning: async () => {
                  expect(getTableName(table)).toBe('subscription')
                  expect(target.name).toBe('stripe_subscription_id')
                  expect(f.held).toBe(true)
                  f.events.push('upsert')
                  await f.pauseInsert
                  const found = state().contracts.find(
                    (item) => item.stripeSubscriptionId === row.stripeSubscriptionId
                  )
                  f.writes('transaction', row)
                  if (found) Object.assign(found, set)
                  else state().contracts.push(row)
                  return [{ id: found?.id ?? row.id }]
                },
              }),
            }),
          }),
        })
        if (f.failCommit) throw new Error('Commit failed')
        if (draft) {
          f.team = draft.team
          f.contracts = draft.contracts
        }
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
vi.mock('@/lib/auth', () => ({
  getSession: async () => ({ user: { id: 'owner-B' } }),
  auth: { handler: f.native },
  createOAuthAuth: vi.fn(),
  createOrganizationWithAuth: vi.fn(),
}))
vi.mock('@/lib/billing/authorization', () => ({ authorizeSubscriptionReference: async () => true }))
vi.mock('@/lib/billing/tiers', () => ({
  getTierIncludedUsageLimit: () => 100,
  isOrganizationBillingTier: () => true,
  requireBillingTierById: f.tier,
  getBillingTierById: f.tier,
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: async () => null,
}))
vi.mock('@/lib/billing/validation/seat-management', () => ({ getOccupiedSeatCount: async () => 1 }))
vi.mock('@/components/emails/render-email', () => ({
  getEmailSubject: vi.fn(),
  renderEnterpriseSubscriptionEmail: vi.fn(),
}))
vi.mock('@/lib/email/locale', () => ({ resolveEmailLocale: vi.fn() }))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: f.mail }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: f.info, warn: vi.fn() }),
}))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async () => ({ billingEnabled: true }),
  BILLING_DISABLED_ERROR: 'Disabled',
}))
vi.mock('@/lib/billing/stripe-client', () => ({ requireStripeClient: () => ({}) }))
vi.mock('@/lib/billing/stripe-customers', () => ({ ensureStripeUserCustomer: vi.fn() }))
vi.mock('@/lib/billing/stripe-portal', () => ({ createBillingManagementPortalSession: f.portal }))

const event = (customer = 'cus_enterprise', id = 'sub_stripe_enterprise') =>
  ({
    data: {
      object: {
        id,
        customer,
        status: 'active',
        metadata: {
          referenceType: 'organization',
          referenceId: ' org_123 ',
          billingTierId: ' tier_enterprise ',
          monthlyPrice: '100',
          seats: '5',
        },
        items: { data: [] },
      },
    },
  }) as unknown as Stripe.Event
const checkout = () =>
  handleAuthRequest(
    new Request('http://localhost/api/auth/subscription/upgrade', {
      method: 'POST',
      body: JSON.stringify({ plan: 'tier_enterprise', referenceId: 'org_123', seats: 5 }),
    })
  )
const portal = async (customer: string) => {
  expect(
    (
      await portalRoute(
        new Request('http://localhost/api/billing/portal', {
          method: 'POST',
          body: JSON.stringify({ organizationId: 'org_123' }),
        })
      )
    ).status
  ).toBe(200)
  expect(f.portal).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ customer })
  )
  expect(f.team?.stripeCustomerId).toBe(customer)
  expect(f.contracts.every((row) => row.stripeCustomerId === customer)).toBe(true)
}
function hold() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  vi.clearAllMocks()
  f.team = { id: 'org_123', name: 'Team', stripeCustomerId: null, orgUsageLimit: '20.00' }
  f.contracts = []
  f.tail = Promise.resolve()
  f.held = false
  f.failCommit = false
  f.pauseInsert = Promise.resolve()
  f.pauseCheckout = Promise.resolve()
  f.events = []
  f.queries = []
  f.portal.mockResolvedValue({ url: 'https://billing.example/portal' })
  f.tier.mockResolvedValue({
    id: 'tier_enterprise',
    displayName: 'Enterprise',
    ownerType: 'organization',
    usageScope: 'pooled',
    status: 'active',
    isPublic: true,
    seatMode: 'adjustable',
    seatCount: 1,
    seatMaximum: null,
  })
  f.mail.mockImplementation(async () => {
    expect(f.held).toBe(false)
    return { success: true }
  })
  f.native.mockImplementation(async (request: Request) => {
    expect(await request.json()).toMatchObject({
      referenceId: 'org_123',
      customerType: 'organization',
    })
    expect(f.held).toBe(true)
    await f.pauseCheckout
    f.team!.stripeCustomerId ??= 'cus_checkout'
    return Response.json({ customer: f.team!.stripeCustomerId })
  })
})
afterEach(() => vi.unstubAllEnvs())

describe('canonical manual enterprise provisioning', () => {
  it.each([null, 'cus_enterprise'])(
    'F2 fresh/matching %s events and retries persist the same canonical contract/portal Customer',
    async (customer) => {
      f.team!.stripeCustomerId = customer
      await handleManualEnterpriseSubscription(event())
      const id = f.contracts[0].id
      await handleManualEnterpriseSubscription(event())
      expect(f.contracts).toHaveLength(1)
      expect(f.contracts[0]).toMatchObject({
        id,
        stripeCustomerId: 'cus_enterprise',
        referenceId: 'org_123',
        billingTierId: 'tier_enterprise',
        seats: 5,
      })
      expect(f.team?.orgUsageLimit).toBe('100.00')
      expect(
        f.writes.mock.calls.filter(([, row]) => 'stripeCustomerId' in row && !('plan' in row))
      ).toHaveLength(customer ? 0 : 1)
      await portal('cus_enterprise')
      expect(f.events.slice(0, 6)).toEqual([
        'wait',
        'lock',
        'read-canonical',
        'upsert',
        'commit',
        'unlock',
      ])
    }
  )
  it.each(['conflict', 'existing-contract', 'missing'])(
    'F2 %s organization rejects before provisioning mutations or success effects',
    async (scenario) => {
      if (scenario === 'missing') f.team = null
      else f.team!.stripeCustomerId = 'cus_established'
      if (scenario === 'existing-contract')
        f.contracts = [
          {
            id: 'local',
            stripeSubscriptionId: 'sub_stripe_enterprise',
            stripeCustomerId: 'cus_established',
          },
        ]
      const before = structuredClone(f.team)
      const contracts = structuredClone(f.contracts)
      await expect(handleManualEnterpriseSubscription(event())).rejects.toThrow(
        scenario === 'missing' ? 'Organization not found' : 'does not match'
      )
      expect(f.team).toEqual(before)
      expect(f.contracts).toEqual(contracts)
      expect(f.writes).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.info).not.toHaveBeenCalled()
    }
  )
  it('F2 failed commit rolls back fresh canonical association and contract without success effects', async () => {
    f.failCommit = true
    await expect(handleManualEnterpriseSubscription(event())).rejects.toThrow('Commit failed')
    expect(f.team?.stripeCustomerId).toBeNull()
    expect(f.team?.orgUsageLimit).toBe('20.00')
    expect(f.contracts).toEqual([])
    expect(f.mail).not.toHaveBeenCalled()
    expect(f.info).not.toHaveBeenCalled()
  })
  it('A3 preserves normalized identifiers and current-owner notifications by team reference', async () => {
    f.tier.mockResolvedValueOnce({
      id: 'tier_enterprise',
      displayName: 'Enterprise',
      ownerType: 'organization',
      usageScope: 'individual',
    })
    await handleManualEnterpriseSubscription(event())
    expect(f.team?.orgUsageLimit).toBe('20.00')
    expect(f.tier).toHaveBeenCalledWith('tier_enterprise')
    expect(f.contracts[0].metadata).toMatchObject({
      referenceId: 'org_123',
      billingTierId: 'tier_enterprise',
    })
    expect(
      f.queries.some(
        ({ sql, params }) =>
          sql.includes('"member"."organization_id"') &&
          params[0] === 'org_123' &&
          params[1] === 'owner'
      )
    ).toBe(true)
    expect(f.mail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: 'b@example.test' })
    )
  })
  it('F2 concurrent different-Customer provisioning serializes before accepting a contract', async () => {
    const pending = hold()
    f.pauseInsert = pending.promise
    const first = handleManualEnterpriseSubscription(event('cus_first', 'sub_first'))
    await vi.waitFor(() => expect(f.events).toContain('upsert'))
    const second = handleManualEnterpriseSubscription(event('cus_second', 'sub_second'))
    const rejected = expect(second).rejects.toThrow('does not match')
    await vi.waitFor(() => expect(f.events.filter((e) => e === 'wait')).toHaveLength(2))
    expect(f.events.filter((e) => e === 'read-canonical')).toHaveLength(1)
    pending.release()
    await first
    await rejected
    expect(f.contracts).toHaveLength(1)
    expect(f.contracts[0].stripeSubscriptionId).toBe('sub_first')
    expect(f.mail).toHaveBeenCalledOnce()
    expect(f.writes.mock.calls).toHaveLength(3)
    await portal('cus_first')
  })
  it.each(['cus_checkout', 'cus_conflict'])(
    'F2 checkout-first admission checks persisted native Customer against %s',
    async (customer) => {
      const pending = hold()
      f.pauseCheckout = pending.promise
      const first = checkout()
      await vi.waitFor(() => expect(f.native).toHaveBeenCalledOnce())
      const provision = handleManualEnterpriseSubscription(event(customer))
      const result =
        customer === 'cus_conflict'
          ? expect(provision).rejects.toThrow('does not match')
          : provision
      await vi.waitFor(() => expect(f.events.filter((e) => e === 'wait')).toHaveLength(2))
      expect(f.events).not.toContain('read-canonical')
      expect(f.writes).not.toHaveBeenCalled()
      pending.release()
      expect((await first).status).toBe(200)
      await result
      if (customer === 'cus_conflict') {
        expect(f.contracts).toEqual([])
        expect(f.writes).not.toHaveBeenCalled()
        expect(f.mail).not.toHaveBeenCalled()
        expect(
          f.info.mock.calls.some(([message]) => String(message).includes('Upserted enterprise'))
        ).toBe(false)
      } else expect(f.contracts).toHaveLength(1)
      await portal('cus_checkout')
    }
  )
  it('F2 provisioning-first admission lets checkout reuse the committed canonical contract Customer', async () => {
    const pending = hold()
    f.pauseInsert = pending.promise
    const first = handleManualEnterpriseSubscription(event())
    await vi.waitFor(() => expect(f.events).toContain('upsert'))
    const next = checkout()
    await vi.waitFor(() => expect(f.events.filter((e) => e === 'wait')).toHaveLength(2))
    expect(f.native).not.toHaveBeenCalled()
    pending.release()
    await first
    expect(await (await next).json()).toEqual({ customer: 'cus_enterprise' })
    await portal('cus_enterprise')
  })
})
