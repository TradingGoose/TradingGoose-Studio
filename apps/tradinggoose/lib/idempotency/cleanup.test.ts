import { getTableName, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { expect, it, vi } from 'vitest'
import { cleanupExpiredIdempotencyKeys } from './cleanup'

const f = vi.hoisted(() => ({
  rows: [] as any[],
  locks: new Set<string>(),
  verified: new Set(['active']),
  conditions: [] as SQL[],
  recover: vi.fn(),
  beforeDelete: vi.fn(),
}))
vi.mock('@/lib/copilot/agent/receipts', () => ({ settleCopilotUsage: f.recover }))
vi.mock('@/lib/function/execution', () => ({ settleFunctionUsage: f.recover }))
const dialect = new PgDialect()
const expired = (condition: SQL) => {
  const { sql, params } = dialect.sqlToQuery(condition)
  expect(sql).toContain('"idempotency_key"."created_at" < $1')
  expect(sql).toContain('"idempotency_key"."namespace" not in ($2, $3)')
  expect(params.slice(1, 3)).toEqual(['function-execution', 'copilot-usage'])
  expect(sql).toContain(`"idempotency_key"."result"->>'settled' = 'true' and not exists`)
  expect(sql).toContain(`"verification"."id" = "idempotency_key"."result"->>'admissionId'`)
  expect(sql).toContain(`not (case when "idempotency_key"."namespace" = 'function-admission'`)
  expect(sql).toContain('not pg_try_advisory_xact_lock')
  const expiry = params.indexOf(90_000)
  const keys = params.slice(expiry + 2)
  return ({ createdAt, namespace, key, result }: any) => {
    if (createdAt >= new Date(params[0] as string)) return false
    if (keys.length && !keys.some((k, i) => i % 2 === 0 && k === key && keys[i + 1] === namespace))
      return false
    if (namespace === 'function-admission')
      return (
        !params.slice(3, expiry).includes(key) &&
        !f.locks.has(result.ownerId) &&
        createdAt.getTime() + Number(params[expiry]) <= Date.now()
      )
    return (
      !params.slice(1, 3).includes(namespace) ||
      (result.settled && !f.verified.has(result.admissionId))
    )
  }
}
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: (table: any) => ({
        where: (condition: SQL) => {
          const { sql, params } = dialect.sqlToQuery(condition)
          if (getTableName(table) === 'workflow_execution_logs') {
            expect(sql).toContain('"workflow_id" is null')
            expect(sql).toContain('"ended_at" is null')
            expect(sql).toContain("?& array['pause','checkpoint']")
            expect(sql).toContain("child.execution_id = point->>'childExecutionId'")
            expect(sql).toContain('child.workflow_id is null')
            return {
              orderBy: (order: SQL) => {
                expect(dialect.sqlToQuery(order).sql).toContain('"workflow_id" nulls first')
                return []
              },
            }
          }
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
              const batch = f.rows
                .filter(expired(condition))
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
          const removed = f.rows.filter(expired(condition))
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
    { ...row('expired', 'copilot-usage'), result: { settled: true, admissionId: 'gone' } },
  ]
  const retained = [
    row('running', 'function-admission', false, new Date(Date.now() - 80_000)),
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
  const deletion = dialect.sqlToQuery(f.conditions[1])
  expect(deletion.sql).toContain(
    '("idempotency_key"."key" = $6 and "idempotency_key"."namespace" = $7) or ("idempotency_key"."key" = $8 and "idempotency_key"."namespace" = $9)'
  )
  expect(deletion.params.slice(5)).toEqual(
    removed.flatMap(({ key, namespace }) => [key, namespace])
  )
})

it('rechecks renewed and reclaimed admissions and pending receipts before removing the batch', async () => {
  const { activeFunctions } = await import('@/lib/execution/pending-execution')
  f.rows = ['renewed', 'local', 'remote', 'finished', 'young', 'abandoned'].map((key) => ({
    namespace: 'function-admission',
    key,
    createdAt: new Date(0),
    result: { ownerId: key },
  }))
  const [renewed, local, remote, finished, young] = f.rows
  young.createdAt = new Date(Date.now() - 120_000)
  f.beforeDelete.mockImplementationOnce(() => {
    renewed.createdAt = new Date()
    activeFunctions.set(local.key, 'team')
    f.locks.add(remote.result.ownerId)
    finished.namespace = 'function-execution'
    finished.result = { settled: false }
  })
  try {
    await expect(cleanupExpiredIdempotencyKeys()).resolves.toBe(1)
    expect(f.rows).toEqual([renewed, local, remote, finished, young])
  } finally {
    activeFunctions.delete(local.key)
    f.locks.clear()
  }
})
