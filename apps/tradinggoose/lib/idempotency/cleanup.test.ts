import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { expect, it, vi } from 'vitest'
import { cleanupExpiredIdempotencyKeys } from './cleanup'

const f = vi.hoisted(() => ({
  rows: [] as any[],
  conditions: [] as SQL[],
  recover: vi.fn(),
  beforeDelete: vi.fn(),
}))
vi.mock('@/lib/copilot/agent/receipts', () => ({ settleCopilotUsage: f.recover }))
vi.mock('@/lib/function/execution', () => ({ settleFunctionUsage: f.recover }))
const expired = (row: any, condition: SQL) => {
  const { sql, params } = new PgDialect().sqlToQuery(condition)
  expect(sql).toContain('"idempotency_key"."namespace" not in ($2, $3)')
  expect(params.slice(1, 3)).toEqual(['function-execution', 'copilot-usage'])
  expect(sql).toContain(`"idempotency_key"."result"->>'settled' = 'true' and not exists`)
  expect(sql).toContain('not (case when "idempotency_key"."namespace" = \'function-admission\'')
  if (row.namespace === 'function-admission') {
    const expiry = params.indexOf(90_000)
    return (
      !params.slice(0, expiry).includes(row.key) &&
      row.createdAt.getTime() + Number(params[expiry]) <= Date.now()
    )
  }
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
            limit: (n: number) => {
              const batch = f.rows
                .filter((row) => expired(row, condition))
                .slice(0, n)
                .map(({ key, namespace }) => ({ key, namespace }))
              f.beforeDelete()
              return batch
            },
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
  const removed = [
    row('same', 'yjs-mutation'),
    row('same', 'polling'),
    row('accounted', 'function-execution', true),
    { ...row('expired', 'copilot-usage'), result: { settled: true } },
  ]
  const retained = [
    {
      ...row('running', 'function-admission'),
      createdAt: new Date(Date.now() - 80_000),
    },
    row('unaccounted', 'function-execution'),
    { ...row('payment', 'function-execution'), result: { accounted: true, settled: false } },
    row('pending', 'copilot-usage'),
    { ...row('active', 'copilot-usage'), result: { settled: true, admissionId: 'active' } },
    row('recent', 'polling', false, new Date()),
  ]
  f.conditions = []
  f.recover.mockClear()
  f.rows = [...removed, ...retained]
  await expect(cleanupExpiredIdempotencyKeys({ batchSize: 5, maxAgeSeconds: 60 })).resolves.toBe(4)
  expect(f.recover.mock.calls.flat()).toEqual(['unaccounted', 'payment', 'pending'])
  expect(f.rows).toEqual(retained)
  const deletion = new PgDialect().sqlToQuery(f.conditions[1])
  expect(deletion.sql).toContain(
    '("idempotency_key"."key" = $6 and "idempotency_key"."namespace" = $7) or ("idempotency_key"."key" = $8 and "idempotency_key"."namespace" = $9)'
  )
  expect(deletion.params.slice(5)).toEqual(
    removed.flatMap(({ key, namespace }) => [key, namespace])
  )
})

it('rechecks renewed and reclaimed admissions and pending receipts before removing the batch', async () => {
  const { activeFunctions } = await import('@/lib/execution/pending-execution')
  f.rows = ['renewed', 'local', 'finished', 'abandoned'].map((key) => ({
    namespace: 'function-admission',
    key,
    createdAt: new Date(0),
    result: {},
  }))
  const [renewed, local, finished] = f.rows
  f.beforeDelete.mockImplementationOnce(() => {
    renewed.createdAt = new Date()
    activeFunctions.set(local.key, 'team')
    finished.namespace = 'function-execution'
    finished.result = { settled: false }
  })
  try {
    await expect(cleanupExpiredIdempotencyKeys()).resolves.toBe(1)
    expect(f.rows).toEqual([renewed, local, finished])
  } finally {
    activeFunctions.delete(local.key)
  }
})
