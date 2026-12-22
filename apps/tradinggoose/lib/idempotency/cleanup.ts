import { db } from '@tradinggoose/db'
import { idempotencyKey } from '@tradinggoose/db/schema'
import { and, eq, lt, ne, or, sql } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('IdempotencyCleanup')
const functionNamespace = 'function-execution'
const fileDeleteNamespace = 'workspace-file-delete'
export const overageNamespace = 'usage-overage'

export async function stageWorkspaceFileDeletions(
  tx: Pick<typeof db, 'insert' | 'select'>,
  workspaceId: string,
  files: { id: string; key: string }[],
  target: 'workspace' | { fileId: string }
) {
  const prefix = `${encodeURIComponent(workspaceId)}/`
  const pending = files.map(({ id, key }) => ({
    namespace: fileDeleteNamespace,
    key: prefix + id,
    result: key,
  }))
  for (let i = 0; i < pending.length; i += 1000) {
    await tx.insert(idempotencyKey).values(pending.slice(i, i + 1000))
  }
  if (target !== 'workspace') return () => finishWorkspaceFileDeletions([prefix + target.fileId])
  // Include earlier refunded files that still need removing from storage.
  const { key, namespace } = idempotencyKey
  const receipts = await tx
    .select({ key })
    .from(idempotencyKey)
    .where(and(eq(namespace, fileDeleteNamespace), sql`starts_with(${key}, ${prefix})`))
  return () => finishWorkspaceFileDeletions(receipts.map((row) => row.key))
}

async function finishWorkspaceFileDeletion(id: string) {
  const { key, namespace, result } = idempotencyKey
  // Claim only the committed receipt. A failed delete rolls back the claim for the next retry.
  await db.transaction(async (tx) => {
    const [pending] = await tx
      .delete(idempotencyKey)
      .where(and(eq(namespace, fileDeleteNamespace), eq(key, id)))
      .returning({ key: result })
    if (!pending) return
    if (typeof pending.key !== 'string' || !pending.key)
      throw new Error('Missing workspace file key')
    const { deleteFile } = await import('@/lib/uploads/core/storage-service')
    await deleteFile({ key: pending.key, context: 'workspace' })
  })
}

async function finishWorkspaceFileDeletions(ids: string[]) {
  let failed = false
  for (const id of ids) {
    try {
      await finishWorkspaceFileDeletion(id)
    } catch (error) {
      failed = true
      logger.error('Failed to remove workspace file', { id, error })
    }
  }
  if (failed) throw new Error('File deletion could not be confirmed')
}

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
  const files: string[] = []
  const durable = [fileDeleteNamespace, overageNamespace]
  if (!options.namespace || [functionNamespace, ...durable].includes(options.namespace)) {
    const measured = and(
      eq(namespace, functionNamespace),
      sql`${result}::jsonb @> '{"accounted":false}'::jsonb`
    )
    const pending = await db
      .select({ key, namespace, result })
      .from(idempotencyKey)
      .where(and(scope, or(measured, ...durable.map((name) => eq(namespace, name)))))
    for (const row of pending) {
      if (row.namespace === fileDeleteNamespace) {
        files.push(row.key)
        continue
      }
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
    ...durable.map((name) => ne(namespace, name)),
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

  await finishWorkspaceFileDeletions(files)
  return deleted
}
