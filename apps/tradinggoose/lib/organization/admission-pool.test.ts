/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { type SQL, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import { handleAuthRequest } from '@/app/api/auth/[...all]/route'
import { withOrganizationAdmission } from './admission'

const state = vi.hoisted(() => {
  vi.stubEnv('DATABASE_URL', 'postgres://mock-only/no-network')
  return {
    pools: [] as Array<{ max: number; active: number; waiting: Array<() => void> }>,
    locks: new Map<string, Promise<void>>(),
    customers: new Map<string, string>(),
    events: [] as string[],
    stripe: Promise.resolve(),
    persistence: Promise.resolve(),
  }
})
vi.mock('@tradinggoose/db', (original) => original())
vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: (client: unknown) => client }))
vi.mock('postgres', () => ({
  default: (_url: string, { max }: { max: number }) => {
    const pool = { max, active: 0, waiting: [] as Array<() => void> }
    state.pools.push(pool)
    const run = async (work: () => Promise<unknown>) => {
      if (pool.active === max) await new Promise<void>((resolve) => pool.waiting.push(resolve))
      else pool.active++
      try {
        return await work()
      } finally {
        const next = pool.waiting.shift()
        if (next) next()
        else pool.active--
      }
    }
    return {
      select: () => ({ from: () => ({ where: () => ({ limit: () => run(async () => []) }) }) }),
      execute: (statement: SQL) =>
        run(async () => {
          const query = new PgDialect().sqlToQuery(statement)
          if (query.sql.startsWith('persist')) {
            state.events.push(`persist-start:${query.params[0]}`)
            await state.persistence
            state.customers.set(query.params[0] as string, `cus_${query.params[0]}`)
            state.events.push(`persist-end:${query.params[0]}`)
          }
          return []
        }),
      transaction: (write: (tx: unknown) => Promise<unknown>) =>
        run(async () => {
          const releases: Array<() => void> = []
          try {
            return await write({
              execute: async (statement: SQL) => {
                const { params } = new PgDialect().sqlToQuery(statement)
                expect([1910620201, 1910620202]).toContain(params[0])
                const key = params.join(':')
                const previous = state.locks.get(key)
                let release!: () => void
                state.locks.set(
                  key,
                  new Promise<void>((resolve) => {
                    release = resolve
                  })
                )
                await previous
                state.events.push(`lock:${key}`)
                releases.push(() => {
                  state.events.push(`unlock:${key}`)
                  release()
                })
              },
            })
          } finally {
            for (const release of releases.reverse()) release()
          }
        }),
    }
  },
}))
vi.mock('@/lib/auth', () => ({
  getSession: async () => ({ user: { id: 'owner' } }),
  createOAuthAuth: vi.fn(),
  createOrganizationWithAuth: vi.fn(),
  auth: {
    handler: async (request: Request) => {
      const { prepareSubscriptionUpgrade } = await import('@/lib/billing/checkout')
      const prepared = await prepareSubscriptionUpgrade(request, await request.json(), 'owner')
      if (prepared instanceof Response) return prepared
      const { referenceId, customerType } = prepared
      expect(customerType).toBe('organization')
      state.events.push(`native:${referenceId}`)
      // Model the native adapter's global-pool reads/writes; A1/A5 exercise the pinned native plugin.
      await db.execute(sql`lookup ${referenceId}`)
      if (!state.customers.has(String(referenceId))) {
        state.events.push(`create:${referenceId}`)
        await state.stripe
        await db.execute(sql`persist ${referenceId}`)
      }
      return Response.json({ customer: state.customers.get(String(referenceId)) })
    },
  },
}))
vi.mock('@/lib/billing/tiers', () => ({
  getBillingTierById: async () => ({
    id: 'team',
    ownerType: 'organization',
    status: 'active',
    isPublic: true,
    seatMode: 'adjustable',
    seatCount: 1,
    seatMaximum: null,
  }),
}))
vi.mock('@/lib/billing/authorization', () => ({ authorizeSubscriptionReference: async () => true }))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: async () => null,
}))
vi.mock('@/lib/billing/validation/seat-management', () => ({
  getOccupiedSeatCount: async () => {
    await db.execute(sql`occupancy`)
    return 1
  },
}))

function hold() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
beforeEach(() => {
  state.events = []
  state.customers.clear()
  state.locks.clear()
  expect(state.pools.map((pool) => pool.active)).toEqual([0, 0])
})
afterAll(() => vi.unstubAllEnvs())

it.each(['same-team', 'different-team'])(
  'R1 saturated %s checkout and admission bursts leave global queries available through persistence',
  async (mode) => {
    const stripe = hold()
    const persistence = hold()
    state.stripe = stripe.promise
    state.persistence = persistence.promise
    expect(state.pools.map((pool) => pool.max)).toEqual([20, 10])
    const teams = Array.from({ length: 30 }, (_, i) =>
      mode === 'same-team' ? 'team' : `team-${i}`
    )
    const requests = teams.map((referenceId) =>
      handleAuthRequest(
        new Request('http://localhost/api/auth/subscription/upgrade', {
          method: 'POST',
          body: JSON.stringify({ plan: 'team', referenceId, seats: 1, customerType: 'user' }),
        })
      )
    )
    const nativeCount = mode === 'same-team' ? 1 : 10
    try {
      await vi.waitFor(() => expect(state.pools[1].waiting).toHaveLength(20))
      await vi.waitFor(() =>
        expect(state.events.filter((e) => e.startsWith('create:'))).toHaveLength(nativeCount)
      )
      expect(state.pools[0].active).toBe(0)
      await expect(db.execute(sql`unrelated traffic`)).resolves.toEqual([])
      const memberWriter = withOrganizationAdmission({ organizationId: teams[0] }, async () => {
        expect(state.customers.get(teams[0])).toBe(`cus_${teams[0]}`)
        await db.execute(sql`membership global read`)
      })
      stripe.release()
      await vi.waitFor(() =>
        expect(state.events.filter((e) => e.startsWith('persist-start:'))).toHaveLength(nativeCount)
      )
      expect(state.events.some((e) => e.startsWith('unlock:'))).toBe(false)
      expect(state.events.filter((e) => e.startsWith('native:'))).toHaveLength(nativeCount)
      await expect(db.execute(sql`unrelated during persistence`)).resolves.toEqual([])
      persistence.release()
      const responses = await Promise.all(requests)
      await memberWriter
      expect(responses.every((response) => response.status === 200)).toBe(true)
      expect(await Promise.all(responses.map((r) => r.json()))).toEqual(
        teams.map((team) => ({ customer: `cus_${team}` }))
      )
      expect(state.customers.size).toBe(new Set(teams).size)
      expect(state.events.filter((e) => e.startsWith('create:'))).toHaveLength(new Set(teams).size)
      for (const team of new Set(teams)) {
        expect(state.events.indexOf(`persist-end:${team}`)).toBeLessThan(
          state.events.indexOf(`unlock:1910620202:${team}`)
        )
      }
      expect(state.pools.map((pool) => pool.active)).toEqual([0, 0])
    } finally {
      stripe.release()
      persistence.release()
      await Promise.allSettled(requests)
    }
  }
)

it('R1 releases the admission connection and organization lock when the callback rejects', async () => {
  await expect(
    withOrganizationAdmission({ organizationId: 'team' }, async () => {
      throw new Error('mock rejection')
    })
  ).rejects.toThrow('mock rejection')
  await expect(
    withOrganizationAdmission({ organizationId: 'team' }, async () => 'retry')
  ).resolves.toBe('retry')
  expect(state.pools.map((pool) => pool.active)).toEqual([0, 0])
})
