import { setTimeout as delay } from 'node:timers/promises'
import { aborted } from 'node:util'
import { db } from '@tradinggoose/db'
import { pendingExecution, workflowExecutionLogs, workspace } from '@tradinggoose/db/schema'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import { authorizeWorkflowScope } from '@/lib/auth/workflow-scope'
import {
  isPendingExecutionPayload,
  PENDING_EXECUTION_CANCELLATION_ERROR,
  PENDING_EXECUTION_LOCK_NAMESPACE,
  type PendingExecutionType,
  pendingExecutionCancellationUpdate,
  reconcileStoppedWorkflowOwner,
  settlePendingExecutionOwner,
} from '@/lib/execution/pending-execution'
import { readQueuedExecutionMetadata } from '@/lib/execution/workflow-execution-events'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
import type { WorkflowCheckpointLogData } from '@/lib/workflows/human-in-the-loop/types'

type WorkflowCancellation = { status: 'cancelling' | 'finished'; pendingExecutionId?: string }
type PendingExecutionCancellationResult = { status: 'not_found' } | WorkflowCancellation

type WorkflowCancellationTarget = {
  pendingExecutionId: string
  userId: string
  workspaceId?: string
  workflowId?: string
  /** Trusted cleanup after an authorized mutation; never supplied by API input. */
  descendantCancellation?: boolean
}

function workflowOwnerScope(target: WorkflowCancellationTarget) {
  return and(
    eq(pendingExecution.userId, target.userId),
    target.descendantCancellation
      ? or(
          inArray(pendingExecution.executionType, ['workflow', 'schedule', 'webhook']),
          and(
            eq(pendingExecution.executionType, 'monitor'),
            eq(pendingExecution.source, 'monitor:portfolio')
          )
        )
      : eq(pendingExecution.executionType, 'workflow'),
    target.workflowId
      ? target.descendantCancellation
        ? eq(
            sql<string>`coalesce(${pendingExecution.workflowId}, ${pendingExecution.payload}->>'workflowId')`,
            target.workflowId
          )
        : eq(pendingExecution.workflowId, target.workflowId)
      : undefined,
    target.workspaceId ? eq(pendingExecution.workspaceId, target.workspaceId) : undefined
  )
}

type WorkflowCancellationRequest = WorkflowCancellationTarget & {
  wake?: boolean
}

function isCancelledChild(log: typeof workflowExecutionLogs.$inferSelect) {
  const data = log.executionData as WorkflowCheckpointLogData
  return (
    log.level === 'error' &&
    data.errorMessage === PENDING_EXECUTION_CANCELLATION_ERROR &&
    readQueuedExecutionMetadata(data)?.source === 'workflow_block'
  )
}

export async function cancelPendingWorkflowExecution(
  params: WorkflowCancellationRequest
): Promise<PendingExecutionCancellationResult> {
  let [row] = await db
    .select({
      id: pendingExecution.id,
      billingScopeId: pendingExecution.billingScopeId,
      status: pendingExecution.status,
      payload: pendingExecution.payload,
      workflowId: pendingExecution.workflowId,
      workspaceId: pendingExecution.workspaceId,
    })
    .from(pendingExecution)
    .where(workflowExecutionOwnerScope(params))
    .limit(1)

  const executionId =
    isPendingExecutionPayload(row?.payload) && typeof row.payload.resumeExecutionId === 'string'
      ? row.payload.resumeExecutionId
      : params.pendingExecutionId
  const executionLogScope = and(
    eq(workflowExecutionLogs.executionId, executionId),
    sql`${workflowExecutionLogs.executionData}->'environment'->>'userId' = ${params.userId}`,
    params.workflowId
      ? eq(
          sql<string>`coalesce(${workflowExecutionLogs.workflowId}, ${workflowExecutionLogs.workflowSummary}->>'id')`,
          params.workflowId
        )
      : undefined,
    ...(params.workspaceId ? [eq(workflowExecutionLogs.workspaceId, params.workspaceId)] : [])
  )
  const cancelDescendants = async () => {
    if (params.descendantCancellation) return
    const { cancelPendingExecutionDescendants } = await import(
      '@/background/pending-execution-worker'
    )
    await cancelPendingExecutionDescendants(executionId)
  }
  const cancellation = pendingExecutionCancellationUpdate()
  let cancellationOwnerId: string | undefined
  const checkRowAccess = row?.status === 'processing' || Boolean(params.workflowId)
  if (row?.workflowId && checkRowAccess && !params.descendantCancellation) {
    const access = await authorizeWorkflowScope(
      { success: true, userId: params.userId },
      row.workflowId,
      'write'
    )
    if (!access.ok || access.workspaceId !== row.workspaceId) return { status: 'not_found' }
  }
  if (row?.status === 'processing' && row.workflowId) {
    const cancellingRows = await db
      .update(pendingExecution)
      .set(cancellation)
      .where(and(eq(pendingExecution.id, row.id), eq(pendingExecution.status, 'processing')))
      .returning({ id: pendingExecution.id })
    cancellationOwnerId = cancellingRows[0]?.id
  }

  if (
    !row ||
    !row.workflowId ||
    row.status === 'processing' ||
    (isPendingExecutionPayload(row.payload) && row.payload.resumeExecutionId)
  ) {
    const [log] = await db.select().from(workflowExecutionLogs).where(executionLogScope).limit(1)
    const logWorkflowId =
      log?.workflowId ??
      (params.descendantCancellation
        ? (log?.workflowSummary as { id?: string } | undefined)?.id
        : undefined)
    if (
      log &&
      logWorkflowId &&
      (row?.status === 'processing' ||
        (log.endedAt
          ? !row && isCancelledChild(log)
          : (log.executionData as WorkflowCheckpointLogData).checkpoint))
    ) {
      if (
        !params.descendantCancellation &&
        !(
          checkRowAccess &&
          row?.workflowId === log.workflowId &&
          row.workspaceId === log.workspaceId
        )
      ) {
        const access = await authorizeWorkflowScope(
          { success: true, userId: params.userId },
          logWorkflowId,
          'write'
        )
        if (!access.ok || access.workspaceId !== log.workspaceId) return { status: 'not_found' }
      }
      const decision = await db.transaction(async (tx) => {
        await tx
          .select({ id: workspace.id })
          .from(workspace)
          .where(eq(workspace.id, log.workspaceId))
          .for('key share')
        const [current] = await tx
          .select()
          .from(workflowExecutionLogs)
          .where(eq(workflowExecutionLogs.id, log.id))
          .for('update')
          .limit(1)
        if (!current) return 'not_found' as const
        if (current.endedAt) return { finished: current }
        const data = current.executionData as WorkflowCheckpointLogData
        const checkpoint = data.checkpoint
        const activeJobId = checkpoint?.activeJobId
        if (activeJobId) {
          if (activeJobId === cancellationOwnerId)
            return { active: true, pendingExecutionId: activeJobId }
          const [active] = await tx
            .update(pendingExecution)
            .set(cancellation)
            .where(eq(pendingExecution.id, activeJobId))
            .returning()
          if (active)
            return {
              active: true,
              pendingExecutionId: activeJobId,
              queued: active.status === 'pending' ? active : undefined,
            }
        }
        if (!checkpoint)
          return cancellationOwnerId
            ? { active: true, pendingExecutionId: cancellationOwnerId }
            : ('not_found' as const)
        const { pause: _pause, ...cancelledData } = data
        await tx
          .update(workflowExecutionLogs)
          .set({
            executionData: { ...cancelledData, checkpoint: { ...checkpoint, activeJobId: null } },
          })
          .where(eq(workflowExecutionLogs.id, current.id))
        return { active: false, pendingExecutionId: cancellationOwnerId }
      })
      if (decision === 'not_found') return { status: 'not_found' }
      if (decision.finished) {
        // A paused child has no queue owner to retry settlement and parent notification.
        if (!row && isCancelledChild(decision.finished)) {
          const { settleCompletedWorkflowExecution } = await import(
            '@/background/pending-execution-worker'
          )
          await settleCompletedWorkflowExecution(executionId, decision.finished)
          await cancelDescendants()
        }
        return { status: 'finished', pendingExecutionId: cancellationOwnerId }
      }
      if (decision.queued) {
        row = { ...decision.queued, workflowId: logWorkflowId }
        cancellationOwnerId = decision.pendingExecutionId
      } else {
        if (!decision.active) {
          const { terminalizeWorkflowExecution } = await import(
            '@/background/pending-execution-worker'
          )
          await terminalizeWorkflowExecution(
            {
              id: log.executionId,
              executionType: 'workflow',
              source: 'human_in_the_loop',
              workflowId: logWorkflowId,
              workspaceId: log.workspaceId,
              userId: params.userId,
              payload: { resumeExecutionId: log.executionId },
            },
            0,
            PENDING_EXECUTION_CANCELLATION_ERROR
          )
        }
        await cancelDescendants()
        return { status: 'cancelling', pendingExecutionId: decision.pendingExecutionId }
      }
    }
  }

  if (row?.workflowId && row.status === 'pending') {
    const claimed = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(${PENDING_EXECUTION_LOCK_NAMESPACE}, hashtext(${row.billingScopeId}))`
      )
      const [claimedRow] = await tx
        .update(pendingExecution)
        .set({
          ...cancellation,
          status: 'processing',
          processingStartedAt: new Date(),
        })
        .where(and(eq(pendingExecution.id, row.id), eq(pendingExecution.status, 'pending')))
        .returning({
          id: pendingExecution.id,
          userId: pendingExecution.userId,
          workflowId: pendingExecution.workflowId,
          workspaceId: pendingExecution.workspaceId,
          source: pendingExecution.source,
          executionType: pendingExecution.executionType,
          payload: pendingExecution.payload,
        })
      return claimedRow
    })

    if (claimed) {
      claimed.workflowId ??= row.workflowId
      if (!claimed.workflowId || !claimed.workspaceId) {
        throw new Error(`Queued workflow execution ${claimed.id} is missing workflow scope`)
      }
      try {
        const { terminalizeWorkflowExecution } = await import(
          '@/background/pending-execution-worker'
        )
        if (!isPendingExecutionPayload(claimed.payload)) {
          throw new Error(`Queued workflow execution ${claimed.id} has an invalid payload`)
        }
        await terminalizeWorkflowExecution(
          {
            ...claimed,
            executionType: claimed.executionType as PendingExecutionType,
            payload: claimed.payload,
          },
          0,
          PENDING_EXECUTION_CANCELLATION_ERROR,
          typeof claimed.payload.resumeExecutionId === 'string'
        )
      } catch (error) {
        await db
          .update(pendingExecution)
          .set({ ...cancellation, status: 'pending', processingStartedAt: null })
          .where(
            and(eq(pendingExecution.id, claimed.id), eq(pendingExecution.status, 'processing'))
          )
        throw error
      }

      if (cancellationOwnerId) await cancelDescendants()
      await settlePendingExecutionOwner(claimed, { wake: params.wake })
      return { status: 'cancelling' }
    }
  }

  if (cancellationOwnerId) {
    await cancelDescendants()
    return { status: 'cancelling', pendingExecutionId: cancellationOwnerId }
  }

  const [log] = await db
    .select({
      endedAt: workflowExecutionLogs.endedAt,
      workspaceId: workflowExecutionLogs.workspaceId,
    })
    .from(workflowExecutionLogs)
    .where(executionLogScope)
    .limit(1)
  if (!log?.endedAt) return { status: 'not_found' }
  if (
    params.workflowId &&
    (!log.workspaceId || !(await checkWorkspaceAccess(log.workspaceId, params.userId)).hasAccess)
  )
    return { status: 'not_found' }
  return { status: 'finished' }
}

export function workflowExecutionOwnerScope(target: WorkflowCancellationTarget) {
  return and(
    workflowOwnerScope(target),
    or(
      eq(pendingExecution.id, target.pendingExecutionId),
      and(
        eq(pendingExecution.source, 'human_in_the_loop'),
        eq(
          sql<string>`${pendingExecution.payload}->>'resumeExecutionId'`,
          target.pendingExecutionId
        )
      )
    )
  )
}

async function waitForWorkflowOwners(
  target: WorkflowCancellationRequest,
  result: WorkflowCancellation | undefined,
  signal: AbortSignal,
  authorizeChildWork?: () => Promise<void>
) {
  const owners = workflowExecutionOwnerScope(target)
  const signalled = new Set<string>()
  const recordCancellation = async (outcome: WorkflowCancellation) => {
    if (!outcome.pendingExecutionId) return
    signalled.add(outcome.pendingExecutionId)
    if (outcome.status === 'finished') {
      // The log may have ended before the authorized owner or its children finished.
      const { cancelPendingExecutionDescendants } = await import(
        '@/background/pending-execution-worker'
      )
      await cancelPendingExecutionDescendants(target.pendingExecutionId)
    }
  }
  signal.throwIfAborted()
  if (result) await recordCancellation(result)
  for (;;) {
    signal.throwIfAborted()
    const remaining = await db
      .select({
        id: pendingExecution.id,
        billingScopeType: pendingExecution.billingScopeType,
        cancelling: sql<boolean>`${pendingExecution.status} = 'processing' and ${pendingExecution.payload}->>'cancelRequestedAt' is not null`,
      })
      .from(pendingExecution)
      .where(owners)
    if (!remaining.length) return
    await authorizeChildWork?.()
    for (const { id, cancelling, billingScopeType } of remaining) {
      if (signalled.has(id) || (target.descendantCancellation && cancelling)) {
        if (cancelling && billingScopeType !== 'local') {
          const recovery = reconcileStoppedWorkflowOwner(id, signal)
          await Promise.race([
            recovery,
            aborted(signal, recovery).then(() => signal.throwIfAborted()),
          ])
        }
        continue
      }
      signal.throwIfAborted()
      const outcome = await cancelPendingWorkflowExecution({ ...target, pendingExecutionId: id })
      if (outcome.status === 'not_found')
        throw new Error('Workflow cancellation could not be verified')
      signalled.add(id)
      await recordCancellation(outcome)
    }
    await delay(500, undefined, { signal })
  }
}

export async function waitForPendingWorkflowExecutionDrain(
  target: WorkflowCancellationTarget & { workflowId: string },
  result: WorkflowCancellation,
  signal: AbortSignal
) {
  const { readWorkflowCheckpointChildren } = await import(
    '@/lib/workflows/human-in-the-loop/service'
  )
  const visited = new Set([target.pendingExecutionId])
  // A finished log alone proves read access. Cascading Stop requires write access to its parent.
  let parentWriteVerified =
    target.descendantCancellation === true ||
    result.status === 'cancelling' ||
    !!result.pendingExecutionId
  const authorizeChildWork = async () => {
    if (parentWriteVerified) return
    const access = await authorizeWorkflowScope(
      { success: true, userId: target.userId },
      target.workflowId,
      'write'
    )
    if (!access.ok || (target.workspaceId && access.workspaceId !== target.workspaceId)) {
      throw new Error('Workflow cancellation could not be verified')
    }
    signal.throwIfAborted()
    parentWriteVerified = true
    const { cancelPendingExecutionDescendants } = await import(
      '@/background/pending-execution-worker'
    )
    await cancelPendingExecutionDescendants(target.pendingExecutionId)
  }
  const executions: Array<{ target: WorkflowCancellationRequest; result?: WorkflowCancellation }> =
    [{ target, result }]
  for (const execution of executions) {
    await waitForWorkflowOwners(
      execution.target,
      execution.result,
      signal,
      execution.target.descendantCancellation ? authorizeChildWork : undefined
    )
    signal.throwIfAborted()
    // After owner retirement, its child links are final. A finished child may still own a continuation.
    const children = await readWorkflowCheckpointChildren(execution.target.pendingExecutionId, true)
    for (const child of children) {
      if (visited.has(child.id)) continue
      visited.add(child.id)
      const childTarget = {
        pendingExecutionId: child.id,
        userId: child.userId,
        workflowId: child.workflowId,
        workspaceId: child.workspaceId,
        descendantCancellation: true,
        wake: false,
      }
      signal.throwIfAborted()
      if (!child.endedAt) await authorizeChildWork()
      const outcome = child.endedAt ? undefined : await cancelPendingWorkflowExecution(childTarget)
      if (outcome?.status === 'not_found')
        throw new Error('Workflow cancellation could not be verified')
      executions.push({ target: childTarget, result: outcome })
    }
  }
  signal.throwIfAborted()
}
