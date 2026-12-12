/** @vitest-environment node */
import { member, permissions } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { changeOrganizationMember } from './membership'

const state = vi.hoisted(() => ({
  members: [] as Array<{ id: string; userId: string; role: string; organizationId: string }>,
  grants: ['A', 'B'],
  ledger: { A: 10, B: 0 },
  events: [] as string[],
  tail: Promise.resolve(),
  fence: vi.fn(),
  revoke: vi.fn(),
  drain: vi.fn(),
}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: (...args: unknown[]) => state.fence(...args),
}))
vi.mock('@/lib/workspaces/access-revocation', () => ({
  revokeWorkspaceExecutions: (...args: unknown[]) => state.revoke(...args),
  drainRevokedExecutions: (...args: unknown[]) => state.drain(...args),
}))
vi.mock('@tradinggoose/db', () => ({
  organizationAdmissionDb: {
    transaction: async (write: any) => {
      let release!: () => void
      let snapshot: any
      const tx = {
        execute: async (sql: any) => {
          const params = new PgDialect().sqlToQuery(sql).params
          expect(params).toEqual([1910620202, 'team'])
          const previous = state.tail
          state.tail = new Promise<void>((resolve) => {
            release = resolve
          })
          await previous
          snapshot = structuredClone({ members: state.members, grants: state.grants })
          state.events.push('organization-lock')
        },
        select: () => {
          let table: unknown
          const q: any = {
            from: (t: unknown) => {
              table = t
              return q
            },
            where: () => q,
            orderBy: () => q,
            for: () => {
              state.events.push('workspace-lock')
              return q
            },
            then: (resolve: any) =>
              Promise.resolve(
                table === member ? state.members.map((row) => ({ ...row })) : [{ id: 'ws' }]
              ).then(resolve),
          }
          return q
        },
        update: () => ({
          set: (values: any) => ({
            where: async (sql: any) => {
              const id = new PgDialect().sqlToQuery(sql).params[0]
              Object.assign(state.members.find((row) => row.id === id)!, values)
            },
          }),
        }),
        delete: (table: unknown) => ({
          where: async (sql: any) => {
            const id = new PgDialect().sqlToQuery(sql).params[0]
            if (table === member) state.members = state.members.filter((row) => row.id !== id)
            if (table === permissions) state.grants = state.grants.filter((user) => user !== id)
          },
        }),
      }
      try {
        return await write(tx)
      } catch (error) {
        Object.assign(state, snapshot)
        throw error
      } finally {
        release()
      }
    },
  },
}))
beforeEach(() => {
  state.members = ['A', 'B'].map((userId) => ({
    id: `member-${userId}`,
    userId,
    role: 'owner',
    organizationId: 'team',
  }))
  state.grants = ['A', 'B']
  state.ledger = { A: 10, B: 0 }
  state.events = []
  state.tail = Promise.resolve()
  state.fence.mockReset().mockImplementation(async (_target, mutate, tx) => {
    state.events.push('fence-drain')
    return mutate(tx)
  })
  state.revoke.mockReset().mockImplementation(async (_tx, ids, users) => {
    expect(ids).toEqual(['ws'])
    state.events.push(`revoke:${users[0]}`)
    return [{ pendingExecutionId: 'job-A' }]
  })
  state.drain.mockReset().mockImplementation(async () => {
    state.events.push('execution-drain')
  })
})
const change = (actorUserId: string, userId: string, role: 'owner' | 'admin' | 'member' | null) =>
  changeOrganizationMember({ organizationId: 'team', actorUserId, userId, role })
it('A12 serializes two owner departures and rechecks the last owner inside the same lock', async () => {
  const results = await Promise.allSettled([change('A', 'A', null), change('B', 'B', null)])
  expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
  expect(state.members).toEqual([expect.objectContaining({ userId: 'B', role: 'owner' })])
  expect(state.grants).toEqual(['B'])
  expect(state.ledger).toEqual({ A: 10, B: 0 })
})
it('A12 serializes demotion against owner removal and retains one owner', async () => {
  const results = await Promise.allSettled([change('A', 'A', 'member'), change('B', 'B', null)])
  expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
  expect(state.members.filter((row) => row.role === 'owner')).toHaveLength(1)
})
it('A12 only an owner can appoint, demote or remove an owner', async () => {
  state.members[1].role = 'admin'
  await expect(change('B', 'B', 'owner')).rejects.toMatchObject({ status: 403 })
  await expect(change('B', 'A', null)).rejects.toMatchObject({ status: 403 })
  await change('A', 'B', 'owner')
  await change('B', 'A', 'member')
  expect(state.members).toMatchObject([
    { userId: 'A', role: 'member' },
    { userId: 'B', role: 'owner' },
  ])
})
it('A19 drains the Yjs fence before changing membership, then retires executions after commit', async () => {
  let release!: () => void
  state.fence.mockImplementation(async (_target, write, tx) => {
    state.events.push('fence-drain')
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return write(tx)
  })
  const leaving = change('A', 'A', null)
  await vi.waitFor(() => expect(state.fence).toHaveBeenCalledOnce())
  expect(state.members).toHaveLength(2)
  expect(state.revoke).not.toHaveBeenCalled()
  release()
  await leaving
  expect(state.events).toEqual([
    'organization-lock',
    'fence-drain',
    'workspace-lock',
    'revoke:A',
    'execution-drain',
  ])
})
it('A19 a failed fence leaves membership, grants and ledgers unchanged', async () => {
  state.fence.mockRejectedValue(new Error('drain failed'))
  await expect(change('A', 'A', null)).rejects.toThrow('drain failed')
  expect(state.members).toHaveLength(2)
  expect(state.grants).toEqual(['A', 'B'])
  expect(state.ledger.A).toBe(10)
  expect(state.revoke).not.toHaveBeenCalled()
  expect(state.drain).not.toHaveBeenCalled()
})
