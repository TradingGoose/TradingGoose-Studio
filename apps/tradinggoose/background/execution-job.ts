import { type TaskOptions, task } from '@trigger.dev/sdk'
import type { WorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { backgroundTaskIds } from '@/lib/execution/background-execution'
import type { PendingExecutionClaim, PendingExecutionType } from '@/lib/execution/pending-execution'
import type { PendingExecutionTaskPayload } from './pending-execution-worker'

export function createBackgroundExecutionTask(
  executionType: PendingExecutionType,
  options: Pick<TaskOptions<string>, 'machine'> = {}
) {
  return task({
    id: backgroundTaskIds[executionType],
    ...options,
    run: async (
      payload: Pick<
        PendingExecutionTaskPayload,
        'pendingExecutionId' | 'billingScopeId' | 'billingScopeType' | 'source' | 'billingContext'
      >,
      { signal }
    ) => {
      if (!payload?.pendingExecutionId || typeof payload.pendingExecutionId !== 'string')
        throw new Error('Missing pending execution ID')
      const { executePendingExecutionRun } = await import('./pending-execution-worker')
      const execute = () =>
        executePendingExecutionRun(
          {
            pendingExecutionId: payload.pendingExecutionId,
            executionType,
            billingContext: payload.billingContext,
          },
          signal
        )
      const { withPendingWorkflowExecution, isWorkflowPendingExecution } = await import(
        '@/lib/execution/pending-execution'
      )
      return isWorkflowPendingExecution({ executionType, source: payload.source })
        ? withPendingWorkflowExecution(payload.pendingExecutionId, execute)
        : execute()
    },
    onCancel:
      executionType === 'document'
        ? undefined
        : async ({ payload, ctx, runPromise }) => {
            const { isWorkflowPendingExecution, requestCancelledWorkflowSettlement } = await import(
              '@/lib/execution/pending-execution'
            )
            if (!isWorkflowPendingExecution({ executionType, source: payload.source })) return
            await runPromise.catch(() => undefined)
            await requestCancelledWorkflowSettlement(
              payload.pendingExecutionId,
              payload,
              Math.max(0, Date.now() - ctx.attempt.startedAt.getTime()),
              ctx.run.id
            )
          },
  })
}

type BackgroundJob = Pick<PendingExecutionClaim, 'id' | 'executionType' | 'userId' | 'payload'>

export async function executeBackgroundExecution(
  job: BackgroundJob,
  signal?: AbortSignal,
  localDocumentNonce?: string
) {
  signal?.throwIfAborted()
  const context = job.payload.billingContext as WorkspaceBillingContext | null | undefined
  if (job.executionType === 'document' || context === undefined)
    return dispatch(job, signal, localDocumentNonce)
  const { admittedWorkflow } = await import('@/lib/billing/workspace-billing')
  return admittedWorkflow.run({ id: job.id, userId: job.userId, context }, dispatch, job, signal)
}

async function dispatch(job: BackgroundJob, signal?: AbortSignal, localDocumentNonce?: string) {
  const payload = { ...job.payload, executionId: job.id }
  switch (job.executionType) {
    case 'workflow': {
      const { executeWorkflowJob, isWorkflowExecutionPayload } = await import(
        './workflow-execution'
      )
      if (!isWorkflowExecutionPayload(payload)) throw new Error('Invalid workflow pending payload')
      const result = await executeWorkflowJob(payload, signal)
      if (result && 'skipped' in result) return result.skipped
      break
    }
    case 'webhook': {
      const { executeWebhookJob, isWebhookExecutionPayload } = await import('./webhook-execution')
      if (!isWebhookExecutionPayload(payload)) throw new Error('Invalid webhook pending payload')
      await executeWebhookJob(payload, signal)
      break
    }
    case 'schedule': {
      const { executeScheduleJob, isScheduleExecutionPayload } = await import(
        './schedule-execution'
      )
      if (!job.userId || !isScheduleExecutionPayload(payload))
        throw new Error('Invalid schedule pending payload')
      await executeScheduleJob(payload, job.userId, signal)
      break
    }
    case 'monitor': {
      const { executeMonitorJob } = await import('./monitor-execution')
      await executeMonitorJob(payload, signal)
      break
    }
    case 'document': {
      const { executeDocumentProcessingJob } = await import('./knowledge-processing')
      return executeDocumentProcessingJob(job, signal, localDocumentNonce)
    }
    default:
      throw new Error(`Unsupported background execution type: ${job.executionType}`)
  }
}
