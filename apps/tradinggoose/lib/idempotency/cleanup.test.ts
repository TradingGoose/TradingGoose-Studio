import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { expect, it, vi } from 'vitest'
import { cleanupExpiredIdempotencyKeys } from './cleanup'

const f = vi.hoisted(() => ({
  rows: [] as any[],
  verified: new Set(['active']),
  conditions: [] as SQL[],
  recover: vi.fn(),
}))
vi.mock('@/lib/copilot/agent/receipts', () => ({ settleCopilotUsage: f.recover }))
const dialect = new PgDialect()
const expired = (condition: SQL) => {
  const { sql, params } = dialect.sqlToQuery(condition)
  expect(sql).toContain('"idempotency_key"."created_at" < $1')
  expect(sql).toContain('"idempotency_key"."namespace" <> $2')
  expect(params[1]).toBe('copilot-usage')
  expect(sql).toContain(`"idempotency_key"."result"->>'settled' = 'true' and not exists`)
  expect(sql).toContain(`"verification"."id" = "idempotency_key"."result"->>'admissionId'`)
  const keys = params.slice(2)
  return ({ createdAt, namespace, key, result }: any) => {
    if (createdAt >= new Date(params[0] as string)) return false
    if (keys.length && !keys.some((k, i) => i % 2 === 0 && k === key && keys[i + 1] === namespace))
      return false
    return namespace !== params[1] || (result.settled && !f.verified.has(result.admissionId))
  }
}
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: (table: any) => ({
        where: (condition: SQL) => {
          const { sql, params } = dialect.sqlToQuery(condition)
          if (getTableName(table) === 'subscription') {
            expect(sql).toContain('@.settled == false')
            return []
          }
          expect(getTableName(table)).toBe('idempotency_key')
          if (sql.includes("->>'settled' = 'false'"))
            return f.rows.filter(
              (row) => row.namespace === params[0] && row.result.settled === false
            )
          f.conditions.push(condition)
          return {
            limit: (n: number) => {
              return f.rows
                .filter(expired(condition))
                .slice(0, n)
                .map(({ key, namespace }) => ({ key, namespace }))
            },
          }
        },
      }),
    }),
    delete: () => ({
      where: (condition: SQL) => ({
        returning: async () => {
          f.conditions.push(condition)
          const removed = f.rows.filter(expired(condition))
          f.rows = f.rows.filter((row) => !removed.includes(row))
          return removed
        },
      }),
    }),
  },
}))

it('expires a mixed batch while retaining pending and replayable Copilot results', async () => {
  const row = (key: string, namespace: string, createdAt = new Date(0)) => ({
    key,
    namespace,
    createdAt,
    result: { settled: false },
  })
  const removed = [
    row('same', 'yjs-mutation'),
    row('same', 'polling'),
    { ...row('expired', 'copilot-usage'), result: { settled: true, admissionId: 'gone' } },
  ]
  const retained = [
    row('pending', 'copilot-usage'),
    { ...row('active', 'copilot-usage'), result: { settled: true, admissionId: 'active' } },
    row('recent', 'polling', new Date()),
  ]
  f.rows = [...removed, ...retained]
  await expect(cleanupExpiredIdempotencyKeys({ batchSize: 5, maxAgeSeconds: 60 })).resolves.toBe(3)
  expect(f.recover).toHaveBeenCalledExactlyOnceWith('pending')
  expect(f.rows).toEqual(retained)
  const deletion = dialect.sqlToQuery(f.conditions[1])
  expect(deletion.sql).toContain(
    '("idempotency_key"."key" = $3 and "idempotency_key"."namespace" = $4) or ("idempotency_key"."key" = $5 and "idempotency_key"."namespace" = $6)'
  )
  expect(deletion.params.slice(2)).toEqual(
    removed.flatMap(({ key, namespace }) => [key, namespace])
  )
})
