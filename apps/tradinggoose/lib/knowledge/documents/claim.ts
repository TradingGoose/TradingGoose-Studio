import { db } from '@tradinggoose/db'
import {
  document,
  embedding,
  knowledgeBase,
  pendingExecution,
  workspace,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm'
import type { WorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import type {
  PendingExecutionClaim,
  PendingExecutionTransaction,
} from '@/lib/execution/pending-execution'
import { createLogger } from '@/lib/logs/console/logger'
import { lockWorkspaceWriteAccess } from '@/lib/yjs/server/revocation-fence'

const logger = createLogger('DocumentRecovery')
const READ_RECOVERY_INTERVAL_SECONDS = 30
const readRecoveries = new Map<string, Promise<number>>()

export type DocumentProcessingPayload = {
  billingContext?: WorkspaceBillingContext | null
  knowledgeBaseId: string
  documentId: string
  userId: string
  workspaceId: string
  docData: {
    filename: string
    fileUrl: string
    fileSize: number
    mimeType: string
  }
  processingOptions: {
    chunkSize: number
    minCharactersPerChunk: number
    chunkOverlap: number
  }
  requestId: string
}

export function isDocumentProcessingPayload(value: unknown): value is DocumentProcessingPayload {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  const docData = candidate.docData as Record<string, unknown> | null
  const processingOptions = candidate.processingOptions as Record<string, unknown> | null
  return (
    typeof candidate.knowledgeBaseId === 'string' &&
    typeof candidate.documentId === 'string' &&
    typeof candidate.userId === 'string' &&
    typeof candidate.workspaceId === 'string' &&
    typeof candidate.requestId === 'string' &&
    typeof docData?.filename === 'string' &&
    typeof docData.fileUrl === 'string' &&
    typeof docData.fileSize === 'number' &&
    typeof docData.mimeType === 'string' &&
    typeof processingOptions?.chunkSize === 'number' &&
    typeof processingOptions.minCharactersPerChunk === 'number' &&
    typeof processingOptions.chunkOverlap === 'number'
  )
}

export type DocumentAttempt = { id: string; localDocumentNonce?: string }

const utcNow = sql`(clock_timestamp() at time zone 'UTC')`
const cutoff = sql`${utcNow} - interval '90 seconds'`
const processingDocument = and(
  eq(pendingExecution.executionType, 'document'),
  eq(pendingExecution.status, 'processing'),
  eq(pendingExecution.source, 'document_processing')
)

function ownerPredicate(attempt: DocumentAttempt) {
  return and(
    processingDocument,
    eq(pendingExecution.id, attempt.id),
    attempt.localDocumentNonce === undefined
      ? ne(pendingExecution.billingScopeType, 'local')
      : and(
          eq(pendingExecution.billingScopeType, 'local'),
          sql`${pendingExecution.payload}->>'localDocumentNonce' = ${attempt.localDocumentNonce}`,
          sql`${pendingExecution.updatedAt} > ${cutoff}`
        )
  )
}

type Marker = typeof pendingExecution.$inferSelect

function boundPayload(row: Marker) {
  const p = row.payload
  return isDocumentProcessingPayload(p) &&
    row.id === `document_processing:${p.documentId}:${p.requestId}` &&
    row.userId === p.userId &&
    row.workspaceId === p.workspaceId
    ? p
    : null
}

async function lockDocument(tx: PendingExecutionTransaction, p: DocumentProcessingPayload) {
  const [doc] = await tx
    .select()
    .from(document)
    .where(
      and(
        eq(document.id, p.documentId),
        eq(document.knowledgeBaseId, p.knowledgeBaseId),
        sql`exists (select 1 from ${knowledgeBase} where ${knowledgeBase.id} = ${p.knowledgeBaseId}
        and ${knowledgeBase.workspaceId} = ${p.workspaceId})`
      )
    )
    .for('update')
  return doc
}

async function retireMarker(tx: PendingExecutionTransaction, id: string) {
  const [retired] = await tx
    .delete(pendingExecution)
    .where(eq(pendingExecution.id, id))
    .returning({ id: pendingExecution.id })
  if (!retired) throw new Error('Document attempt retirement failed')
}

export async function closeDocumentUsage(
  billingContext: WorkspaceBillingContext | null | undefined
) {
  if (!billingContext) return
  const { checkAndBillOverageThreshold } = await import('@/lib/billing/threshold-billing')
  await checkAndBillOverageThreshold({
    userId: billingContext.actorUserId ?? billingContext.billingUserId,
    billingContext,
  })
}

// Match authority changes and deletion: workspace, attempt, then document.
export async function writeDocumentAttempt(
  attempt: DocumentAttempt,
  payload: DocumentProcessingPayload,
  stage: 'prepare' | 'batch' | 'complete',
  write: (tx: PendingExecutionTransaction, doc: typeof document.$inferSelect) => Promise<void>
) {
  const retirement: { payload?: DocumentProcessingPayload } = {}
  const written = await db.transaction(async (tx) => {
    if (!(await lockWorkspaceWriteAccess(tx, payload)))
      throw new Error('Document processing requires current workspace write access')
    const [row] = await tx
      .select()
      .from(pendingExecution)
      .where(ownerPredicate(attempt))
      .for('update')
    const saved = row && boundPayload(row)
    if (
      !saved ||
      saved.documentId !== payload.documentId ||
      saved.knowledgeBaseId !== payload.knowledgeBaseId ||
      saved.workspaceId !== payload.workspaceId ||
      saved.userId !== payload.userId
    )
      throw new Error('Document processing attempt is no longer active')
    const doc = await lockDocument(tx, saved)
    if (!doc || doc.deletedAt) {
      if (doc?.deletedAt) await tx.delete(embedding).where(eq(embedding.documentId, doc.id))
      await retireMarker(tx, row.id)
      retirement.payload = saved
      return false
    }
    if (
      !(
        doc.processingStatus === 'processing' ||
        (stage === 'prepare' && doc.processingStatus === 'pending')
      )
    )
      throw new Error('Document is no longer pending processing')
    await write(tx, doc)
    if (stage === 'complete') {
      await retireMarker(tx, row.id)
      retirement.payload = saved
    } else if (attempt.localDocumentNonce)
      await tx
        .update(pendingExecution)
        .set({ updatedAt: utcNow })
        .where(eq(pendingExecution.id, row.id))
    return true
  })
  await closeDocumentUsage(retirement.payload?.billingContext)
  return written
}

export async function checkDocumentAttempt(attempt: DocumentAttempt) {
  const [owner] = await db
    .select({ id: pendingExecution.id })
    .from(pendingExecution)
    .where(ownerPredicate(attempt))
  if (!owner) throw new Error('Document processing attempt is no longer active')
}

// The caller holds the queue marker lock through this transaction's commit.
export async function failLockedDocument(
  tx: PendingExecutionTransaction,
  row: Marker,
  message: string
) {
  const p = boundPayload(row)
  if (p) {
    const doc = await lockDocument(tx, p)
    if (doc && (doc.deletedAt || doc.processingStatus !== 'completed')) {
      if (!doc.deletedAt && ['pending', 'processing'].includes(doc.processingStatus))
        await tx
          .update(document)
          .set({
            processingStatus: 'failed',
            processingStartedAt: null,
            processingCompletedAt: new Date(),
            processingError: message,
          })
          .where(eq(document.id, doc.id))
      await tx.delete(embedding).where(eq(embedding.documentId, doc.id))
    }
  }
  await retireMarker(tx, row.id)
  return p
}

export async function failDocumentAttempt(
  attempt: DocumentAttempt,
  message: string,
  expected?: PendingExecutionClaim,
  billingContext?: WorkspaceBillingContext | null
) {
  const retired = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(pendingExecution)
      .where(ownerPredicate(attempt))
      .for('update')
    if (!row) return null
    if (
      expected &&
      (row.billingScopeId !== expected.billingScopeId ||
        row.billingScopeType !== expected.billingScopeType ||
        row.workspaceId !== expected.workspaceId ||
        row.userId !== expected.userId ||
        (isDocumentProcessingPayload(expected.payload) &&
          (boundPayload(row)?.knowledgeBaseId !== expected.payload.knowledgeBaseId ||
            boundPayload(row)?.documentId !== expected.payload.documentId)))
    )
      return null
    await failLockedDocument(tx, row, message)
    return row
  })
  await closeDocumentUsage(
    retired
      ? boundPayload(retired)?.billingContext
      : (billingContext ??
          (expected && isDocumentProcessingPayload(expected.payload)
            ? expected.payload.billingContext
            : undefined))
  )
  return Boolean(retired)
}

function documentRecoveryScope(knowledgeBaseId?: string, documentId?: string) {
  return and(
    processingDocument,
    knowledgeBaseId !== undefined
      ? sql`${pendingExecution.payload}->>'knowledgeBaseId' = ${knowledgeBaseId}`
      : undefined,
    documentId !== undefined
      ? sql`${pendingExecution.payload}->>'documentId' = ${documentId}`
      : undefined
  )
}

async function recoverLocalDocuments(knowledgeBaseId?: string, documentId?: string) {
  const retired = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(pendingExecution)
      .where(
        and(
          documentRecoveryScope(knowledgeBaseId, documentId),
          eq(pendingExecution.billingScopeType, 'local'),
          sql`${pendingExecution.updatedAt} <= ${cutoff}`
        )
      )
      .orderBy(pendingExecution.id)
      .for('update', { skipLocked: true })
    for (const row of rows)
      await failLockedDocument(tx, row, 'Local document processing was interrupted.')
    return rows
  })
  let failure: { error: unknown } | undefined
  for (const row of retired)
    try {
      await closeDocumentUsage(boundPayload(row)?.billingContext)
    } catch (error) {
      failure ??= { error }
    }
  return { recovered: retired.length, failure }
}

async function recoverRemoteDocuments(knowledgeBaseId?: string, documentId?: string) {
  const remote = await db
    .select()
    .from(pendingExecution)
    .where(
      and(
        documentRecoveryScope(knowledgeBaseId, documentId),
        ne(pendingExecution.billingScopeType, 'local')
      )
    )
  if (!remote.length) return 0
  const { recoverTriggerDocumentOwners } = await import('@/lib/execution/pending-execution')
  return recoverTriggerDocumentOwners(remote)
}

export async function recoverInterruptedDocuments(knowledgeBaseId?: string, documentId?: string) {
  const { recovered, failure } = await recoverLocalDocuments(knowledgeBaseId, documentId)
  if (failure) throw failure.error
  return recovered + (await recoverRemoteDocuments(knowledgeBaseId, documentId))
}

export async function recoverInterruptedDocumentsOnRead(
  knowledgeBaseId: string,
  documentId?: string
) {
  const { recovered, failure } = await recoverLocalDocuments(knowledgeBaseId, documentId)
  if (failure)
    logger.warn('Retired document billing pending cleanup', { knowledgeBaseId, ...failure })
  const key = `knowledge:document-recovery:${knowledgeBaseId}`
  const pending = readRecoveries.get(key)
  if (pending) return recovered + (await pending)
  const recovery = (async () => {
    const { readServerJsonCache, writeServerJsonCache } = await import(
      '@/lib/cache/server-json-cache'
    )
    if (await readServerJsonCache(key)) return 0
    const { acquireLock } = await import('@/lib/redis')
    // Retain the shared lock for the cooldown, including when the remote request fails.
    if (
      !(await acquireLock(`${key}:lock`, 'poll', READ_RECOVERY_INTERVAL_SECONDS).catch(() => false))
    )
      return 0
    await writeServerJsonCache(key, true, READ_RECOVERY_INTERVAL_SECONDS)
    return recoverRemoteDocuments(knowledgeBaseId)
  })()
  readRecoveries.set(key, recovery)
  try {
    return recovered + (await recovery)
  } finally {
    readRecoveries.delete(key)
  }
}

export async function reserveDocumentRetry(
  tx: PendingExecutionTransaction,
  knowledgeBaseId: string,
  documentId: string
) {
  // Take the queue's parent FK lock before the document, compatible with other admissions.
  const [parent] = await tx
    .select({ id: workspace.id })
    .from(workspace)
    .innerJoin(knowledgeBase, eq(knowledgeBase.workspaceId, workspace.id))
    .where(and(eq(knowledgeBase.id, knowledgeBaseId), isNull(knowledgeBase.deletedAt)))
    .limit(1)
    .for('key share', { of: workspace })
  if (!parent) return false

  const [reserved] = await tx
    .update(document)
    .set({
      processingStatus: 'pending',
      processingError: null,
      processingStartedAt: null,
      processingCompletedAt: null,
    })
    .where(
      and(
        eq(document.id, documentId),
        eq(document.knowledgeBaseId, knowledgeBaseId),
        eq(document.processingStatus, 'failed'),
        sql`${document.deletedAt} is null`,
        sql`not exists (select 1 from ${pendingExecution} where ${pendingExecution.executionType} = 'document'
      and ${inArray(pendingExecution.status, ['pending', 'processing'])}
      and ${pendingExecution.payload}->>'knowledgeBaseId' = ${knowledgeBaseId}
      and ${pendingExecution.payload}->>'documentId' = ${documentId})`
      )
    )
    .returning({ id: document.id })
  return Boolean(reserved)
}
