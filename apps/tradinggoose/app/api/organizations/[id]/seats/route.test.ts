import { setImmediate } from 'node:timers/promises'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { expect, it, vi } from 'vitest'
import { POST as invite } from '../members/route'
import { PUT } from './route'

const { transaction, subscriptions, quantities } = vi.hoisted(() => ({
  transaction: vi.fn(),
  subscriptions: { retrieve: vi.fn(), update: vi.fn() },
  quantities: new Map<string, number>(),
}))
vi.mock('@tradinggoose/db', () => ({
  organizationAdmissionDb: { transaction, $client: { options: { max: 10 } } },
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => [{ role: 'owner' }] }) }) }) },
}))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'owner' } }) }))
vi.mock('@/lib/billing/settings', () => ({ getBillingGateState: () => ({ billingEnabled: true }) }))
vi.mock('@/lib/billing/stripe-client', () => ({ requireStripeClient: () => ({ subscriptions }) }))
vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: (id: string) => ({
    id,
    stripeSubscriptionId: id,
    seats: quantities.get(id) ?? 3,
    tier: { ownerType: 'organization', seatMode: 'adjustable', seatCount: 1, seatMaximum: 5 },
  }),
}))
vi.mock('@/lib/billing/core/organization', () => ({}))
vi.mock('@/lib/billing/core/usage', () => ({}))
vi.mock('@/lib/email/locale', () => ({ resolveEmailLocale: () => 'en' }))
vi.mock('@/lib/urls/utils', () => ({ getBaseUrl: () => 'http://localhost' }))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: () => ({ success: true }) }))
vi.mock('@/components/emails/render-email', () => ({
  getEmailSubject: vi.fn(),
  renderInvitationEmail: vi.fn(),
}))

it.each(['retrieve', 'update'] as const)(
  'admits an unrelated invite while two teams wait on ten slow seat requests at Stripe %s',
  async (phase) => {
    vi.clearAllMocks()
    quantities.clear()
    const open = new Set<Promise<void>>()
    const locks = new Map<string, Promise<void>>()
    const insert = vi.fn()
    transaction.mockImplementation(async (run) => {
      while (open.size === 10) await Promise.race(open)
      let release!: () => void
      const done = new Promise<void>((resolve) => {
        release = resolve
      })
      open.add(done)
      let id = ''
      try {
        return await run({
          execute: (statement: SQL) => {
            const { sql, params } = new PgDialect().sqlToQuery(statement)
            expect(sql).toContain('pg_try_advisory_xact_lock')
            id = String(params[1])
            if (locks.has(id)) return [{ acquired: false }]
            locks.set(id, done)
            return [{ acquired: true }]
          },
          select: (fields?: { count?: unknown }) => {
            const query = {
              from: () => query,
              innerJoin: () => query,
              where: () =>
                fields?.count ? [{ count: 1 }] : fields ? [] : { limit: () => [{ role: 'owner' }] },
            }
            return query
          },
          update: () => ({
            set: ({ seats }: { seats: number }) => ({ where: () => quantities.set(id, seats) }),
          }),
          insert: () => ({ values: insert }),
        })
      } finally {
        if (locks.get(id) === done) locks.delete(id)
        open.delete(done)
        release()
      }
    })
    let resume!: () => void
    const stripe = new Promise<void>((resolve) => {
      resume = resolve
    })
    const waitForStripe = async (id: string) => {
      await stripe
      if (id === '1') throw Object.assign(new Error('Rejected'), { type: 'StripeError' })
    }
    subscriptions.retrieve.mockImplementation(async (id: string) => {
      if (phase === 'retrieve') await waitForStripe(id)
      return { status: 'active', items: { data: [{ id: 'item' }] } }
    })
    subscriptions.update.mockImplementation(async (id: string) => {
      if (phase === 'update') await waitForStripe(id)
      return { id, status: 'active' }
    })
    const resize = (id: string, seats = 2) =>
      PUT(
        new NextRequest('http://localhost/seats', {
          method: 'PUT',
          body: JSON.stringify({ seats }),
        }),
        { params: Promise.resolve({ id }) }
      )
    const send = (id: string) =>
      invite(
        new NextRequest('http://localhost/members', {
          method: 'POST',
          body: JSON.stringify({ email: 'guest@example.com' }),
        }),
        { params: Promise.resolve({ id }) }
      )
    const changes = Array.from({ length: 10 }, (_, i) => resize(String(i)))
    await setImmediate()
    const same = [send('0'), send('2')]
    await setImmediate()
    try {
      expect(open.size).toBe(8)
      expect(insert).not.toHaveBeenCalled()
      expect(await Promise.race([send('other'), setImmediate()])).toMatchObject({ status: 200 })
      expect(insert).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ organizationId: 'other' }),
      ])
      expect(quantities.size).toBe(0)
      expect(subscriptions[phase]).toHaveBeenCalledTimes(8)
    } finally {
      resume()
    }
    expect((await Promise.all(same)).map((response) => response.status)).toEqual([400, 400])
    const results = await Promise.all(changes)
    expect(results.filter((r) => !r.ok)).toMatchObject([{ status: 400 }])
    expect(quantities.size).toBe(9)
    expect(quantities.has('1')).toBe(false)
    const belowOccupancy = await resize('1', 1)
    expect(belowOccupancy.status).toBe(400)
    expect(await belowOccupancy.json()).toMatchObject({ occupiedSeats: 2 })
    expect(subscriptions.retrieve).toHaveBeenCalledTimes(10)
    expect(open.size).toBe(0)
    expect(locks.size).toBe(0)
  }
)
