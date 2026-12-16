import { db } from '@tradinggoose/db'
import {
  idempotencyKey,
  subscription,
  verification,
  workflowExecutionLogs,
} from '@tradinggoose/db/schema'
import { and, eq, isNull, lt, notInArray, or, sql } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('IdempotencyCleanup')
const measured = ['function-execution', 'copilot-usage']

export type CleanupOptions = {
  maxAgeSeconds?: number
  batchSize?: number
  namespace?: string
}

export async function cleanupExpiredIdempotencyKeys(options: CleanupOptions = {}): Promise<number> {
  for (const namespace of measured) {
    if (options.namespace && options.namespace !== namespace) continue
    const pending = await db
      .select({ key: idempotencyKey.key })
      .from(idempotencyKey)
      .where(
        and(
          eq(idempotencyKey.namespace, namespace),
          sql`${idempotencyKey.result}->>'settled' = 'false'`
        )
      )
    if (!pending.length) continue
    const settle =
      namespace === 'copilot-usage'
        ? (await import('@/lib/copilot/agent/receipts')).settleCopilotUsage
        : (await import('@/lib/function/execution')).settleFunctionUsage
    for (const { key } of pending) {
      try {
        await settle(key)
      } catch (error) {
        logger.error('Failed to settle measured attempt', { namespace, key, error })
      }
    }
  }
  if (!options.namespace) {
    // Workflow DELETE clears the FK. A paused run then has no resume owner to settle it.
    const paused = await db
      .select({ executionId: workflowExecutionLogs.executionId })
      .from(workflowExecutionLogs)
      .where(
        and(
          isNull(workflowExecutionLogs.workflowId),
          isNull(workflowExecutionLogs.endedAt),
          sql`${workflowExecutionLogs.executionData} ?& array['pause','checkpoint']`
        )
      )
    if (paused.length) {
      const { cancelDeletedWorkflowPause } = await import(
        '@/lib/workflows/human-in-the-loop/service'
      )
      for (const { executionId } of paused) {
        try {
          await cancelDeletedWorkflowPause(executionId)
        } catch (error) {
          logger.error('Failed to settle deleted workflow', { executionId, error })
        }
      }
    }
    const pending = await db
      .select({ metadata: subscription.metadata })
      .from(subscription)
      .where(
        sql`(${subscription.metadata}->'usageSettlements')::jsonb @? '$.* ? (@.settled == false)'`
      )
    if (pending.length) {
      const { retryRetainedUsage } = await import('@/lib/billing/webhooks/subscription')
      for (const row of pending) await retryRetainedUsage(row.metadata)
    }
  }
  const maxAgeSeconds = options.maxAgeSeconds ?? 7 * 24 * 60 * 60
  const batchSize = options.batchSize ?? 1_000
  const cutoff = new Date(Date.now() - maxAgeSeconds * 1_000)
  let deleted = 0

  logger.info('Starting idempotency key cleanup', {
    cutoffDate: cutoff.toISOString(),
    namespace: options.namespace || 'all',
    batchSize,
  })

  const { liveFunctionAdmission } = await import('@/lib/execution/pending-execution')
  const expired = () =>
    and(
      lt(idempotencyKey.createdAt, cutoff),
      or(
        notInArray(idempotencyKey.namespace, measured),
        sql`${idempotencyKey.result}->>'settled' = 'true' and not exists (select 1 from ${verification} where ${verification.id} = ${idempotencyKey.result}->>'admissionId')`
      ),
      sql`not (${liveFunctionAdmission()})`,
      options.namespace ? eq(idempotencyKey.namespace, options.namespace) : undefined
    )
  while (true) {
    const rows = await db
      .select({ key: idempotencyKey.key, namespace: idempotencyKey.namespace })
      .from(idempotencyKey)
      .where(expired())
      .limit(batchSize)
    if (rows.length === 0) break

    const removed = await db
      .delete(idempotencyKey)
      .where(
        and(
          expired(),
          or(
            ...rows.map(({ key, namespace }) =>
              and(eq(idempotencyKey.key, key), eq(idempotencyKey.namespace, namespace))
            )
          )
        )
      )
      .returning({ key: idempotencyKey.key })
    deleted += removed.length
    if (removed.length < batchSize) break
  }

  logger.info('Idempotency key cleanup completed', { deleted })
  return deleted
}
