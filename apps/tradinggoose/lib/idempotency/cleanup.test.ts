import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { expect, it, vi } from 'vitest'
import { cleanupExpiredIdempotencyKeys } from './cleanup'

const f = vi.hoisted(() => ({ rows: [] as any[], conditions: [] as SQL[], recover: vi.fn() }))
vi.mock('@/lib/copilot/agent/receipts', () => ({ settleCopilotUsage: f.recover }))
vi.mock('@/lib/function/execution', () => ({ settleFunctionUsage: f.recover }))
const expired = (row: any, condition: SQL) => {
  const { sql, params } = new PgDialect().sqlToQuery(condition)
  expect(sql).toContain('"idempotency_key"."namespace" not in ($2, $3)')
  expect(params.slice(1, 3)).toEqual(['function-execution', 'copilot-usage'])
  expect(sql).toContain(`"idempotency_key"."result"->>'settled' = 'true' and not exists`)
  return (
    row.createdAt < new Date(params[0] as string) &&
    (!params.slice(1, 3).includes(row.namespace) || (row.result.settled && !row.result.admissionId))
  )
}
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: (table: any) => ({
        where: (condition: SQL) => {
          expect(getTableName(table)).toBe('idempotency_key')
          const { sql, params } = new PgDialect().sqlToQuery(condition)
          if (sql.includes("->>'settled' = 'false'"))
            return f.rows.filter((row) => row.namespace === params[0] && !row.result.settled)
          f.conditions.push(condition)
          return {
            limit: (n: number) => f.rows.filter((row) => expired(row, condition)).slice(0, n),
          }
        },
      }),
    }),
    delete: () => ({
      where: (condition: SQL) => ({
        returning: async () => {
          f.conditions.push(condition)
          const removed = f.rows.filter((row) => expired(row, condition))
          f.rows = f.rows.filter((row) => !removed.includes(row))
          return removed
        },
      }),
    }),
  },
}))

it('expires a mixed composite-key batch while retaining unaccounted measurements and replayable Copilot results', async () => {
  const row = (key: string, namespace: string, accounted = false, createdAt = new Date(0)) => ({
    key,
    namespace,
    result: { accounted, settled: accounted },
    createdAt,
  })
  f.rows = [
    row('same', 'yjs-mutation'),
    row('same', 'polling'),
    row('accounted', 'function-execution', true),
    row('unaccounted', 'function-execution'),
    { ...row('payment', 'function-execution'), result: { accounted: true, settled: false } },
    row('pending', 'copilot-usage'),
    { ...row('active', 'copilot-usage'), result: { settled: true, admissionId: 'active' } },
    { ...row('expired', 'copilot-usage'), result: { settled: true } },
    row('recent', 'polling', false, new Date()),
  ]
  await expect(cleanupExpiredIdempotencyKeys({ batchSize: 5 })).resolves.toBe(4)
  expect(f.recover.mock.calls.flat()).toEqual(['unaccounted', 'payment', 'pending'])
  expect(f.rows.map((row) => row.key)).toEqual([
    'unaccounted',
    'payment',
    'pending',
    'active',
    'recent',
  ])
  const deletion = new PgDialect().sqlToQuery(f.conditions[1])
  expect(deletion.sql).toContain(
    '("idempotency_key"."key" = $4 and "idempotency_key"."namespace" = $5) or ("idempotency_key"."key" = $6 and "idempotency_key"."namespace" = $7)'
  )
  expect(deletion.params.slice(3)).toEqual([
    'same',
    'yjs-mutation',
    'same',
    'polling',
    'accounted',
    'function-execution',
    'expired',
    'copilot-usage',
  ])
})
