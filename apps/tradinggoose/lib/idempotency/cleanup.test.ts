import type { RemoteCallback } from 'drizzle-orm/pg-proxy'
import { beforeEach, expect, it, vi } from 'vitest'
import { cleanupExpiredIdempotencyKeys } from './cleanup'

const { query, settle } = vi.hoisted(() => ({
  query: vi.fn<RemoteCallback>(),
  settle: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => ({
  db: (await import('drizzle-orm/pg-proxy')).drizzle(query),
}))
vi.mock('@/lib/function/execution', () => ({ settleFunctionUsage: settle }))

beforeEach(() => {
  vi.resetAllMocks()
})

it('retries pending measurements once and guards both expiry queries for a mixed batch', async () => {
  const rows = [
    ['request-1', 'function-execution'],
    ['poll-1', 'polling'],
  ]
  query
    .mockResolvedValueOnce({ rows: [['pending', 'function-execution']] })
    .mockResolvedValueOnce({ rows })
    .mockResolvedValueOnce({ rows: rows.map(([key]) => [key]) })

  await expect(cleanupExpiredIdempotencyKeys({ batchSize: 3 })).resolves.toBe(2)
  expect(settle).toHaveBeenCalledExactlyOnceWith('pending')
  const [pending, selection, deletion] = query.mock.calls
  expect(pending[0]).toContain(
    `"namespace" = $1 and "idempotency_key"."result"::jsonb @> '{"accounted":false}'::jsonb`
  )
  expect(pending[1]).toEqual(['function-execution', 'usage-overage', 'workspace-file-delete'])
  for (const [sql, params] of [selection, deletion]) {
    expect(sql).toContain(
      `"created_at" < $1 and "idempotency_key"."namespace" <> $2 and "idempotency_key"."namespace" <> $3 and ("idempotency_key"."namespace" <> $4 or "idempotency_key"."result"::jsonb @> '{"accounted":true}'::jsonb)`
    )
    expect(params.slice(1, 4)).toEqual([
      'usage-overage',
      'workspace-file-delete',
      'function-execution',
    ])
  }
  expect(selection[1][4]).toBe(3)
  expect(deletion[0]).toContain(
    '("idempotency_key"."key" = $5 and "idempotency_key"."namespace" = $6) or ("idempotency_key"."key" = $7 and "idempotency_key"."namespace" = $8)'
  )
  expect(deletion[1]).toEqual([...selection[1].slice(0, 4), ...rows.flat()])
})

it.each(['polling', 'function-execution'])('limits expiry and retries to %s', async (namespace) => {
  const functions = namespace === 'function-execution'
  if (functions) query.mockResolvedValueOnce({ rows: [['pending', 'function-execution']] })
  query
    .mockResolvedValueOnce({ rows: [['expired', namespace]] })
    .mockResolvedValueOnce({ rows: [['expired']] })
  await expect(cleanupExpiredIdempotencyKeys({ namespace })).resolves.toBe(1)
  expect(settle.mock.calls).toEqual(functions ? [['pending']] : [])
  expect(query).toHaveBeenCalledTimes(functions ? 3 : 2)
  for (const [sql, params] of query.mock.calls.slice(-2)) {
    expect(sql).toContain('"created_at" < $1 and "idempotency_key"."namespace" = $2')
    expect(params[1]).toBe(namespace)
  }
})
