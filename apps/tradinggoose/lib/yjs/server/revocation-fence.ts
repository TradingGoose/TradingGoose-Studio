import { db } from '@tradinggoose/db'
import { workspace } from '@tradinggoose/db/schema'
import { eq, sql } from 'drizzle-orm'
import { getWorkspacePermission } from '@/lib/permissions/utils'
import { getRealtimeMutationTransactionTimeout } from './mutation-idempotency'

const YJS_REVOCATION_LOCK_NAMESPACE = 1_904_202_619
const YJS_REVOCATION_COMMIT_FENCE_MS = 60_000

export type YjsRevocationTarget = {
  sessionIds?: readonly string[]
  workspaceIds?: readonly string[]
}

export type NormalizedYjsRevocationTarget = {
  sessionIds: string[]
  workspaceIds: string[]
}

export type YjsRevocationTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type YjsRevocationLockStore = Pick<typeof db, 'execute'>

export class YjsSessionAdmissionError extends Error {
  readonly status = 425

  constructor(target: string) {
    super(`Yjs session ${target} is not accepting connections`)
    this.name = 'YjsSessionAdmissionError'
  }
}

function normalizeIds(ids: readonly string[] | undefined, label: string): string[] {
  const normalized = [...new Set((ids ?? []).map((id) => id.trim()))].sort()
  if (normalized.some((id) => !id)) {
    throw new Error(`Yjs revocation ${label} must contain only non-empty IDs`)
  }
  return normalized
}

export function normalizeYjsRevocationTarget(
  target: YjsRevocationTarget
): NormalizedYjsRevocationTarget {
  const sessionIds = normalizeIds(target.sessionIds, 'sessionIds')
  const workspaceIds = normalizeIds(target.workspaceIds, 'workspaceIds')
  if (sessionIds.length + workspaceIds.length === 0) {
    throw new Error('At least one non-empty Yjs revocation target is required')
  }
  return { sessionIds, workspaceIds }
}

const workspaceKey = (id: string) => `workspace:${id}`

function revocationKeys(target: NormalizedYjsRevocationTarget): string[] {
  return [
    ...target.sessionIds.map((id) => `session:${id}`),
    ...target.workspaceIds.map(workspaceKey),
  ].sort()
}

async function acquireExclusiveLocks(
  tx: YjsRevocationLockStore,
  keys: readonly string[]
): Promise<void> {
  for (const key of keys) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${YJS_REVOCATION_LOCK_NAMESPACE}, hashtext(${key}))`
    )
  }
}

async function tryAcquireSharedLock(tx: YjsRevocationLockStore, key: string): Promise<void> {
  const rows = await tx.execute<{ acquired: boolean }>(
    sql`select pg_try_advisory_xact_lock_shared(${YJS_REVOCATION_LOCK_NAMESPACE}, hashtext(${key})) as acquired`
  )
  if (rows[0]?.acquired !== true) throw new YjsSessionAdmissionError(key)
}

// In-flight writes wait for the drain before reading permissions. Grant edits take NO KEY UPDATE.
export async function lockWorkspaceWriteAccess(
  tx: YjsRevocationTransaction,
  { workspaceId, userId }: { workspaceId: string; userId: string }
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(${YJS_REVOCATION_LOCK_NAMESPACE}, hashtext(${workspaceKey(workspaceId)}))`
  )
  const [parent] = await tx
    .select()
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .for('share', { of: workspace })
  const permission = parent && (await getWorkspacePermission(parent, userId, tx))
  return permission === 'write' || permission === 'admin'
}

export async function runYjsRevocationTransaction<T>(
  target: YjsRevocationTarget,
  drain: (target: NormalizedYjsRevocationTarget) => Promise<void>,
  mutate: (tx: YjsRevocationTransaction) => Promise<T>,
  options?: { tx?: YjsRevocationTransaction; deadlineAt?: number }
): Promise<T> {
  const normalized = normalizeYjsRevocationTarget(target)
  const revoke = async (store: YjsRevocationTransaction) => {
    const timeout = String(
      options?.deadlineAt === undefined
        ? YJS_REVOCATION_COMMIT_FENCE_MS
        : getRealtimeMutationTransactionTimeout(options.deadlineAt, YJS_REVOCATION_COMMIT_FENCE_MS)
    )
    await store.execute(sql`
      select
        set_config('statement_timeout', ${timeout}, true),
        set_config('idle_in_transaction_session_timeout', ${timeout}, true),
        set_config('transaction_timeout', ${timeout}, true)
    `)
    await acquireExclusiveLocks(store, revocationKeys(normalized))
    await drain(normalized)
    return mutate(store)
  }
  if (options?.tx) return revoke(options.tx)
  let operation: Promise<T> | undefined
  let closed = false
  try {
    return await db.transaction((store) => {
      if (closed) throw new Error('Yjs revocation connection closed before operation')
      operation = revoke(store)
      return operation
    })
  } finally {
    closed = true
    // Losing the transaction connection does not drain its asynchronous callback.
    await operation?.catch(() => undefined)
  }
}

export function withYjsAdmissionTransaction<T>(
  target: YjsRevocationTarget,
  use: (
    admitAdditionalTargets: (target: YjsRevocationTarget) => Promise<void>,
    readStore: Pick<YjsRevocationTransaction, 'select'>
  ) => Promise<T>
): Promise<T> {
  const initial = normalizeYjsRevocationTarget(target)
  return db.transaction(async (tx) => {
    const heldKeys = new Set<string>()
    const admitAdditionalTargets = async (additional: YjsRevocationTarget) => {
      for (const key of revocationKeys(normalizeYjsRevocationTarget(additional))) {
        if (heldKeys.has(key)) continue
        await tryAcquireSharedLock(tx, key)
        heldKeys.add(key)
      }
    }
    await admitAdditionalTargets(initial)
    return use(admitAdditionalTargets, tx)
  })
}
