import { createHash } from 'node:crypto'
import { db } from '@tradinggoose/db'
import { idempotencyKey, verification } from '@tradinggoose/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { type ModelUsageScope, recordModelUsage } from '@/lib/billing/model-usage'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import type { SubscriptionWithTier } from '@/lib/billing/tiers'
import { matchesSubscriptionPeriod, usagePeriodKey } from '@/lib/billing/usage-accrual'
import {
  restoreBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import type { CopilotRequest } from '@/lib/copilot/native/contract'
import { CopilotRunCancelled, NativeTargetError } from '@/lib/copilot/native/errors'
import { nativeAdmissionId } from '@/lib/copilot/native/identity'
import { stableStringifyJsonValue } from '@/lib/json/stable'
import { getNativeWorkflowsStore } from '@/lib/mastra/runtime'
import type { NativeCost, NativeUsage } from '@/lib/mastra/usage'
import { assertCopilotAcceptingWork } from './lifecycle'
import { type CopilotRun, copilotThreadOwnerId, readCopilotJob } from './ownership'

// Durable admission, cancellation and effect receipts prevent replay after interruption.
const receiptId = (kind: string, key: unknown) =>
  `copilot:${kind}:${createHash('sha256').update(stableStringifyJsonValue(key)).digest('hex')}`
const expiresAt = new Date('9999-12-31T00:00:00.000Z')

async function insertReceipt(
  id: string,
  identifier: string,
  value = 'true',
  store: Pick<typeof db, 'insert'> = db
) {
  const now = new Date()
  const rows = await store
    .insert(verification)
    .values({
      id,
      identifier,
      value,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: verification.id })
    .returning({ id: verification.id })
  return rows.length === 1
}

type ScopedRun = Pick<CopilotRun, 'runId' | 'threadId' | 'scope'>
type EffectPhase = 'execute' | 'review' | 'browser'

const runOwner = (run: ScopedRun) => copilotThreadOwnerId(run.scope, run.threadId)
const effectReceiptId = (run: ScopedRun, toolCallId: string, phase: EffectPhase) =>
  receiptId('effect', [run.runId, toolCallId, phase])

export async function readCopilotAdmission(
  run: ScopedRun,
  request: CopilotRequest & { requestId: string }
) {
  const [receipt] = await db
    .select({ identifier: verification.identifier, value: verification.value })
    .from(verification)
    .where(
      eq(verification.id, receiptId('admission', nativeAdmissionId(run.scope, request.requestId)))
    )
    .limit(1)
  if (!receipt) return false
  if (
    receipt.identifier !== runOwner(run) ||
    JSON.parse(receipt.value).request !== receiptId('request', request)
  )
    throw new NativeTargetError('This Copilot request ID already belongs to another command', 409)
  return true
}

export async function claimCopilotAdmission(
  run: ScopedRun,
  request: CopilotRequest & { requestId: string },
  billingContext: WorkspaceBillingContext | null
) {
  if (
    !(await insertReceipt(
      receiptId('admission', nativeAdmissionId(run.scope, request.requestId)),
      runOwner(run),
      JSON.stringify({
        request: receiptId('request', request),
        ...(request.command === 'message' ? { model: request.model, billingContext } : {}),
      })
    ))
  )
    throw new NativeTargetError('This Copilot request was already admitted', 409)
}

/** Permanent admissions only hold their payer while the matching turn owns the thread. */
export async function hasLiveCopilotUsage(
  target: string | SubscriptionWithTier,
  tx: Pick<typeof db, 'select'>
) {
  const context = sql`(case when ${verification.id} like 'copilot:admission:%' then ${verification.value}::json->'billingContext' end)`
  const captured = sql<SubscriptionWithTier>`${context}->'subscription'`
  const team = typeof target === 'string'
  const admissions = await tx
    .select({
      id: verification.id,
      identifier: verification.identifier,
      captured: team ? sql<null>`null` : captured,
    })
    .from(verification)
    .where(
      team
        ? sql`${context}->'billingOwner'->>'organizationId' = ${target}`
        : matchesSubscriptionPeriod(captured, target)
    )
  const threads = new Map<string, string>()
  for (const row of admissions)
    if (team || (row.captured && usagePeriodKey(row.captured) === usagePeriodKey(target)))
      threads.set(row.id, row.identifier)
  if (!threads.size) return false
  const workflows = await getNativeWorkflowsStore()
  for (const runId of new Set(threads.values())) {
    const owner = await workflows.getRunOwnership({ runId })
    if (owner?.live && threads.get(receiptId('admission', owner.ownerId)) === runId) return true
  }
  return false
}

/** Admission survives native snapshot cleanup and a successor conversation turn. */
export async function readCopilotBillingContext(run: ScopedRun & { model: string }) {
  const [receipt] = await db
    .select({ identifier: verification.identifier, value: verification.value })
    .from(verification)
    .where(eq(verification.id, receiptId('admission', run.runId)))
    .limit(1)
  if (!receipt || receipt.identifier !== runOwner(run))
    throw new NativeTargetError('Copilot billing admission is unavailable', 403)
  const admitted = JSON.parse(receipt.value) as {
    model: string
    billingContext: WorkspaceBillingContext | null
  }
  if (admitted.model !== run.model || admitted.billingContext === undefined)
    throw new NativeTargetError('Copilot billing admission does not match this run', 403)
  return restoreBillingContext(admitted.billingContext)
}

type CopilotMeasurement = ModelUsageScope & {
  billingContext: WorkspaceBillingContext | null
  usage: NativeUsage
  cost: NativeCost
  accounted: boolean
  settled: false
}

/** The authenticated attempt ID starts with the admitted run ID. First measurement wins. */
export async function recordCopilotUsage(
  scope: ModelUsageScope,
  usage: NativeUsage,
  cost: NativeCost,
  key: string
) {
  await db
    .insert(idempotencyKey)
    .values({
      namespace: 'copilot-usage',
      key,
      result: { ...scope, usage, cost, accounted: false, settled: false },
    })
    .onConflictDoNothing()
  return settleCopilotUsage(key)
}

export async function settleCopilotUsage(key: string) {
  const where = and(eq(idempotencyKey.namespace, 'copilot-usage'), eq(idempotencyKey.key, key))
  const receipt = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(idempotencyKey).where(where).limit(1).for('update')
    const measurement = row.result as CopilotMeasurement | { cost: NativeCost; settled: true }
    if (measurement.settled) return measurement
    measurement.billingContext = restoreBillingContext(measurement.billingContext)
    if (measurement.accounted) return measurement
    const { usage, cost, accounted, settled, ...scope } = measurement
    const charged = await recordModelUsage(scope, usage, cost, key, tx)
    const result = { ...measurement, cost: charged, accounted: true }
    await tx.update(idempotencyKey).set({ result }).where(where)
    return result
  })
  if (receipt.settled) return receipt.cost
  const { cost, actorUserId, workspaceId, billingContext } = receipt
  if (
    billingContext &&
    cost.total !== undefined &&
    cost.status !== 'partial' &&
    cost.status !== 'unavailable' &&
    (cost.currency === undefined || cost.currency === 'USD')
  )
    await checkAndBillOverageThreshold({
      userId: actorUserId,
      workspaceId,
      billingContext,
      strict: true,
    })
  // Keep only the replay result for as long as the original admission can authorize it.
  const result = {
    cost,
    accounted: true,
    settled: true,
    admissionId: receiptId('admission', receipt.runId),
  }
  await db.update(idempotencyKey).set({ result }).where(where)
  return cost
}

export async function cancelCopilotRun(
  run: ScopedRun,
  store: Pick<typeof db, 'insert'> = db,
  value: 'true' | 'draining' = 'true'
) {
  await insertReceipt(receiptId('cancel', run.runId), runOwner(run), value, store)
}

export async function assertCopilotRunActive(runId: string, store: Pick<typeof db, 'select'> = db) {
  if (await isCopilotRunCancelled(runId, store)) throw new CopilotRunCancelled()
}

export async function readCopilotCancellation(
  runId: string,
  store: Pick<typeof db, 'select'> = db
) {
  const [row] = await store
    .select({ value: verification.value })
    .from(verification)
    .where(eq(verification.id, receiptId('cancel', runId)))
    .limit(1)
  if (!row) return
  return row.value === 'draining' ? 'draining' : 'settled'
}

export async function isCopilotRunCancelled(runId: string, store: Pick<typeof db, 'select'> = db) {
  return Boolean(await readCopilotCancellation(runId, store))
}

export async function finishCopilotWorkflowCancellation(run: ScopedRun) {
  await db
    .update(verification)
    .set({ value: 'true', updatedAt: new Date() })
    .where(
      and(
        eq(verification.id, receiptId('cancel', run.runId)),
        eq(verification.identifier, runOwner(run)),
        eq(verification.value, 'draining')
      )
    )
}

/** Mastra stores outcomes. This claim prevents repeating an effect after an uncertain interruption. */
export async function claimCopilotEffect(
  run: ScopedRun,
  toolCallId: string,
  phase: EffectPhase,
  store: Pick<typeof db, 'insert' | 'select'> = db,
  value = 'true'
) {
  assertCopilotAcceptingWork()
  if (!(await insertReceipt(effectReceiptId(run, toolCallId, phase), runOwner(run), value, store)))
    throw new NativeTargetError(
      'This Copilot action was already dispatched; verify its result before continuing',
      409
    )
  await assertCopilotRunActive(run.runId, store)
}

const WORKFLOW_ADMISSION_LOCK_NAMESPACE = 29_404
function lockWorkflowAdmissions(runId: string, tx: Pick<typeof db, 'execute'>) {
  return tx.execute(
    sql`select pg_advisory_xact_lock(${WORKFLOW_ADMISSION_LOCK_NAMESPACE}, hashtext(${runId}))`
  )
}

export async function claimCopilotWorkflowAdmission(
  run: ScopedRun,
  toolCallId: string,
  tx: Pick<typeof db, 'execute' | 'insert' | 'select'>
) {
  await lockWorkflowAdmissions(run.runId, tx)
  await claimCopilotEffect(run, toolCallId, 'browser', tx, run.runId)
}

/** Check native suspensions outside the queue transaction, then fence any newly admitted calls. */
export async function cancelCopilotRunAfterWorkflows(
  run: ScopedRun,
  signalWorkflows: (isAdmitted: (toolCallId: string) => boolean) => Promise<boolean | undefined>
) {
  const checked = new Set<string>()
  let draining = false
  for (;;) {
    const remaining = await db.transaction(async (tx) => {
      await lockWorkflowAdmissions(run.runId, tx)
      const receipts = await tx
        .select({ id: verification.id })
        .from(verification)
        .where(and(eq(verification.identifier, runOwner(run)), eq(verification.value, run.runId)))
      const ids = new Set(receipts.map(({ id }) => id).filter((id) => !checked.has(id)))
      if (!ids.size) {
        const job = await readCopilotJob(run.scope, run.threadId)
        const studioActive = job?.runId === run.runId && job.studioGeneration != null
        await cancelCopilotRun(run, tx, draining || studioActive ? 'draining' : 'true')
      }
      return ids
    })
    if (!remaining.size) return checked.size > 0
    if (await signalWorkflows((callId) => remaining.has(effectReceiptId(run, callId, 'browser'))))
      draining = true
    for (const id of remaining) checked.add(id)
  }
}
