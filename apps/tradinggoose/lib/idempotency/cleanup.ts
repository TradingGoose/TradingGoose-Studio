import { db } from '@tradinggoose/db'
import { idempotencyKey } from '@tradinggoose/db/schema'
import { and, eq, lt, ne, or, sql } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('IdempotencyCleanup')
const functionNamespace = 'function-execution'
export const overageNamespace = 'usage-overage'

export type CleanupOptions = {
  maxAgeSeconds?: number
  batchSize?: number
  namespace?: string
}

export async function cleanupExpiredIdempotencyKeys(options: CleanupOptions = {}): Promise<number> {
  const { maxAgeSeconds = 7 * 24 * 60 * 60, batchSize = 1_000 } = options
  const cutoff = new Date(Date.now() - maxAgeSeconds * 1_000)
  let deleted = 0

  const { key, namespace, result } = idempotencyKey
  const scope = options.namespace ? eq(namespace, options.namespace) : undefined
  if (!options.namespace || [functionNamespace, overageNamespace].includes(options.namespace)) {
    const measured = and(
      eq(namespace, functionNamespace),
      sql`${result}::jsonb @> '{"accounted":false}'::jsonb`
    )
    const pending = await db
      .select({ key, namespace, result })
      .from(idempotencyKey)
      .where(and(scope, or(measured, eq(namespace, overageNamespace))))
    for (const row of pending) {
      try {
        if (row.namespace === overageNamespace) {
          const { retryLateOverage } = await import('@/lib/billing/usage-accrual')
          await retryLateOverage(row)
        } else {
          const { settleFunctionUsage } = await import('@/lib/function/execution')
          await settleFunctionUsage(row.key)
        }
      } catch (error) {
        logger.error('Usage retry failed', { namespace: row.namespace, key: row.key, error })
      }
    }
  }

  const expired = and(
    lt(idempotencyKey.createdAt, cutoff),
    scope,
    ne(namespace, overageNamespace),
    or(ne(namespace, functionNamespace), sql`${result}::jsonb @> '{"accounted":true}'::jsonb`)
  )
  while (true) {
    const rows = await db
      .select({ key, namespace })
      .from(idempotencyKey)
      .where(expired)
      .limit(batchSize)
    if (rows.length === 0) break

    const removed = await db
      .delete(idempotencyKey)
      .where(
        and(expired, or(...rows.map((row) => and(eq(key, row.key), eq(namespace, row.namespace)))))
      )
      .returning({ key })
    deleted += removed.length
    if (removed.length < batchSize) break
  }

  return deleted
}
