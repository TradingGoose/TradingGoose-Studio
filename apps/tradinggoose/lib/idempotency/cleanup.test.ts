import { expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const rows = [
    { key: 'request-1', namespace: 'yjs-mutation' },
    { key: 'poll-1', namespace: 'polling' },
  ]
  const query: Record<string, any> = {}
  const where = vi.fn((_condition: unknown) => query)
  Object.assign(query, {
    from: () => query,
    where,
    limit: async () => rows,
    returning: async () => rows,
  })
  return {
    db: {
      select: () => query,
      delete: () => query,
    },
    where,
  }
})

vi.mock('@tradinggoose/db', () => ({ db: mocks.db }))
vi.mock('@tradinggoose/db/schema', () => ({
  idempotencyKey: { key: 'key', namespace: 'namespace', createdAt: 'createdAt', result: 'result' },
}))
vi.mock('drizzle-orm', () => ({
  and: (...conditions: unknown[]) => ({ operator: 'and', conditions }),
  eq: (field: unknown, value: unknown) => ({ operator: 'eq', field, value }),
  lt: (field: unknown, value: unknown) => ({ operator: 'lt', field, value }),
  ne: (field: unknown, value: unknown) => ({ operator: 'ne', field, value }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
    operator: 'sql',
    text: strings.join('?'),
    values,
  }),
  or: (...conditions: unknown[]) => ({ operator: 'or', conditions }),
}))

import { cleanupExpiredIdempotencyKeys } from './cleanup'

it('deletes a mixed idempotency batch by either composite key', async () => {
  await expect(cleanupExpiredIdempotencyKeys({ batchSize: 3 })).resolves.toBe(2)

  const deletion = mocks.where.mock.lastCall![0] as any
  const selection = mocks.where.mock.calls[0]![0]
  expect(selection).toMatchObject({
    operator: 'and',
    conditions: expect.arrayContaining([
      {
        operator: 'or',
        conditions: [
          { operator: 'ne', field: 'namespace', value: 'yjs-mutation' },
          { operator: 'sql', text: "?->>'completed' = 'true'", values: ['result'] },
        ],
      },
    ]),
  })
  expect(deletion).toMatchObject({ operator: 'and' })
  expect(deletion.conditions[0]).toBe(selection)
  const keys = deletion.conditions[1]
  expect(keys).toMatchObject({ operator: 'or' })
  expect(keys.conditions.map(({ operator }: { operator: string }) => operator)).toEqual([
    'and',
    'and',
  ])
})
