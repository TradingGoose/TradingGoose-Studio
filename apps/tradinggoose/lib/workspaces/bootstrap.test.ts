/** @vitest-environment node */
import { PgDialect } from 'drizzle-orm/pg-core'
import { expect, it, vi } from 'vitest'
import { createDefaultWorkspaceForUser } from './service'

const state = vi.hoisted(() => ({
  rows: [
    {
      id: 'retained-team',
      ownerId: 'A',
      billingOwnerType: 'organization',
      billingOwnerOrganizationId: 'team',
    },
  ] as any[],
  tail: Promise.resolve(),
  provision: vi.fn(),
}))
vi.mock('@/lib/dashboard-layouts/operations', () => ({
  provisionDashboardLayoutForWorkspaceUserInTx: state.provision,
}))
vi.mock('@/lib/workspaces/billing-owner', () => ({ toWorkspaceApiRecord: (row: unknown) => row }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    transaction: async (write: any) => {
      let release!: () => void
      const previous = state.tail
      state.tail = new Promise<void>((resolve) => {
        release = resolve
      })
      await previous
      const tx = {
        execute: async (condition: any) => {
          expect(new PgDialect().sqlToQuery(condition).params).toEqual([1904202615, 'A'])
        },
        select: () => ({
          from: () => ({
            where: (condition: any) => {
              const query = new PgDialect().sqlToQuery(condition)
              expect(query.sql).toContain('"workspace"."billing_owner_type" = $2')
              expect(query.params).toEqual(['A', 'user'])
              return {
                orderBy: () => ({
                  limit: async () =>
                    state.rows.filter(
                      (row) => row.ownerId === 'A' && row.billingOwnerType === 'user'
                    ),
                }),
              }
            },
          }),
        }),
        insert: () => ({
          values: async (row: unknown) => {
            state.rows.push(row)
          },
        }),
      }
      try {
        return await write(tx)
      } finally {
        release()
      }
    },
  },
}))
it('A7 concurrent bootstrap ignores an inaccessible retained-owner team row and creates one personal workspace', async () => {
  const [first, second] = await Promise.all([
    createDefaultWorkspaceForUser('A', 'Ada'),
    createDefaultWorkspaceForUser('A', 'Ada'),
  ])
  expect(first.id).toBe(second.id)
  expect(first.id).not.toBe('retained-team')
  expect(first).toMatchObject({
    billingOwnerType: 'user',
    billingOwnerUserId: 'A',
    permissions: 'admin',
  })
  expect(state.rows).toHaveLength(2)
  expect(state.provision).toHaveBeenCalledOnce()
})
