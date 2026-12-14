import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  executeCopilotJob: vi.fn(),
  finalizeCopilotJob: vi.fn(),
  executeDocumentProcessingJob: vi.fn(),
  executeMonitorJob: vi.fn(),
  executePendingExecutionRun: vi.fn(),
  requestCancelledWorkflowSettlement: vi.fn(),
  withPendingWorkflowExecution: vi.fn((_id: string, run: () => Promise<unknown>) => run()),
  executeScheduleJob: vi.fn(),
  executeWebhookJob: vi.fn(),
  executeWorkflowJob: vi.fn(),
  isScheduleExecutionPayload: vi.fn(),
  isWebhookExecutionPayload: vi.fn(),
  isWorkflowExecutionPayload: vi.fn(),
}))

vi.mock('@trigger.dev/sdk', () => ({ task: (config: unknown) => config }))
vi.mock('@/lib/copilot/agent/worker', () => ({
  executeCopilotJob: mocks.executeCopilotJob,
  finalizeCopilotExecution: mocks.finalizeCopilotJob,
}))

vi.mock('./knowledge-processing', () => ({
  executeDocumentProcessingJob: mocks.executeDocumentProcessingJob,
}))

vi.mock('./monitor-execution', () => ({
  executeMonitorJob: mocks.executeMonitorJob,
}))
vi.mock('./pending-execution-worker', () => ({
  executePendingExecutionRun: mocks.executePendingExecutionRun,
}))
vi.mock('@/lib/execution/pending-execution', async (original) => ({
  ...(await original<typeof import('@/lib/execution/pending-execution')>()),
  requestCancelledWorkflowSettlement: mocks.requestCancelledWorkflowSettlement,
  withPendingWorkflowExecution: mocks.withPendingWorkflowExecution,
}))

vi.mock('./schedule-execution', () => ({
  executeScheduleJob: mocks.executeScheduleJob,
  isScheduleExecutionPayload: mocks.isScheduleExecutionPayload,
}))

vi.mock('./webhook-execution', () => ({
  executeWebhookJob: mocks.executeWebhookJob,
  isWebhookExecutionPayload: mocks.isWebhookExecutionPayload,
}))

vi.mock('./workflow-execution', () => ({
  executeWorkflowJob: mocks.executeWorkflowJob,
  isWorkflowExecutionPayload: mocks.isWorkflowExecutionPayload,
}))

import { createBackgroundExecutionTask, executeBackgroundExecution } from './execution-job'
import { copilotExecutionTask } from './tasks/copilot-execution'

// Resolve the shared classification graph outside test deadlines.
await import('@/lib/execution/pending-execution')

const documentJob = {
  id: 'document-job-1',
  executionType: 'document' as const,
  userId: 'user-1',
  payload: {
    knowledgeBaseId: 'knowledge-base-1',
    documentId: 'document-1',
    userId: 'user-1',
    workspaceId: 'workspace-1',
    docData: {
      filename: 'document.pdf',
      fileUrl: 'https://example.com/document.pdf',
      fileSize: 100,
      mimeType: 'application/pdf',
    },
    processingOptions: {
      chunkSize: 512,
      minCharactersPerChunk: 24,
      chunkOverlap: 100,
    },
    requestId: 'request-1',
  },
}

describe('background execution job', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.executeDocumentProcessingJob.mockResolvedValue(undefined)
    mocks.executeWebhookJob.mockResolvedValue(undefined)
    mocks.isWebhookExecutionPayload.mockReturnValue(false)
    mocks.isWorkflowExecutionPayload.mockReturnValue(false)
  })

  it('passes native cancellation through the task and document dispatch', async () => {
    const signal = new AbortController().signal
    const task = createBackgroundExecutionTask('document') as any
    const payload = { pendingExecutionId: 'document-job-1', executionType: 'document' }
    await task.run({ pendingExecutionId: payload.pendingExecutionId }, { signal })
    expect(mocks.executePendingExecutionRun).toHaveBeenCalledWith(payload, signal)
    await executeBackgroundExecution(documentJob, signal)

    expect(mocks.executeDocumentProcessingJob).toHaveBeenCalledWith(documentJob, signal, undefined)
  })

  it('runs Copilot directly with its cancellation signal', async () => {
    const payload = { runId: 'run-1' }
    const signal = new AbortController().signal
    await (copilotExecutionTask as any).run(
      { id: 'copilot-job', executionType: 'copilot', payload },
      { signal }
    )
    expect(mocks.executeCopilotJob).toHaveBeenCalledWith(payload, signal)
  })

  it.each(['workflow', 'schedule', 'webhook', 'monitor'] as const)(
    'O2 acknowledges Trigger cancellation only after the %s workload drains',
    async (executionType) => {
      const task = createBackgroundExecutionTask(executionType) as any
      const payload = {
        pendingExecutionId: 'stopped',
        source: executionType === 'monitor' ? 'monitor:portfolio' : executionType,
        billingScopeType: 'user',
        billingScopeId: 'scope',
      }
      let terminate!: (error: Error) => void
      mocks.executePendingExecutionRun.mockReturnValueOnce(
        new Promise<void>((_, reject) => {
          terminate = reject
        })
      )
      const controller = new AbortController()
      const runPromise = task.run(payload, { signal: controller.signal })
      await vi.waitFor(() => expect(mocks.executePendingExecutionRun).toHaveBeenCalledOnce())
      const ctx = { run: { id: 'workflow-run' }, attempt: { startedAt: new Date() } }
      controller.abort()
      const cancellation = task.onCancel({ payload, ctx, runPromise })
      await Promise.resolve()
      expect(mocks.requestCancelledWorkflowSettlement).not.toHaveBeenCalled()
      terminate(new Error('aborted'))
      await expect(runPromise).rejects.toThrow('aborted')
      await cancellation
      expect(mocks.withPendingWorkflowExecution).toHaveBeenCalledExactlyOnceWith(
        'stopped',
        expect.any(Function)
      )
      expect(mocks.requestCancelledWorkflowSettlement).toHaveBeenCalledExactlyOnceWith(
        'stopped',
        payload,
        expect.any(Number),
        ctx.run.id
      )
    }
  )

  it.each(['document', 'monitor'] as const)(
    'O2 leaves %s non-workflow cancellation on its existing path',
    async (executionType) => {
      const task = createBackgroundExecutionTask(executionType) as any
      const payload = {
        pendingExecutionId: 'other',
        source: 'monitor:indicator:calculation',
        billingScopeId: 'scope',
        billingScopeType: 'user',
      }
      const runPromise = task.run(payload, { signal: new AbortController().signal })
      await runPromise
      if (executionType === 'document') expect(task.onCancel).toBeUndefined()
      await task.onCancel?.({
        payload,
        runPromise,
        ctx: { run: { id: 'other-run' }, attempt: { startedAt: new Date() } },
      })
      expect(mocks.withPendingWorkflowExecution).not.toHaveBeenCalled()
      expect(mocks.requestCancelledWorkflowSettlement).not.toHaveBeenCalled()
    }
  )

  it('finalizes Copilot task failure and waits for cancellation drainage', async () => {
    const payload = { id: 'copilot-job', executionType: 'copilot', payload: { runId: 'run' } }
    const task = copilotExecutionTask as any
    await task.onFailure({ payload, error: new Error('MAX_DURATION_EXCEEDED') })
    expect(mocks.finalizeCopilotJob).toHaveBeenCalledWith(payload.payload, 'MAX_DURATION_EXCEEDED')
    mocks.finalizeCopilotJob.mockClear()
    let drain!: () => void
    const runPromise = new Promise<void>((resolve) => {
      drain = resolve
    })
    const cancellation = task.onCancel({ payload, runPromise })
    expect(mocks.finalizeCopilotJob).not.toHaveBeenCalled()
    drain()
    await cancellation
    expect(mocks.finalizeCopilotJob).toHaveBeenCalledWith(
      payload.payload,
      'Copilot execution was cancelled'
    )
    expect(task).not.toHaveProperty('maxDuration')
  })

  it('propagates direct document failures to the local caller', async () => {
    const error = new Error('Document parsing failed')
    mocks.executeDocumentProcessingJob.mockRejectedValueOnce(error)

    await expect(executeBackgroundExecution(documentJob)).rejects.toThrow(error.message)
  })

  it('rejects a schedule without an admitted actor even when the payload names a user', async () => {
    mocks.isScheduleExecutionPayload.mockReturnValue(true)
    await expect(
      executeBackgroundExecution({
        id: 'queued-job',
        executionType: 'schedule',
        userId: '',
        payload: { userId: 'other' },
      })
    ).rejects.toThrow('Invalid schedule pending payload')
    expect(mocks.executeScheduleJob).not.toHaveBeenCalled()
  })

  it.each(['workflow', 'webhook', 'schedule', 'monitor'] as const)(
    'passes native cancellation and execution identity to %s',
    async (executionType) => {
      const payload = { workflowId: 'workflow-1' }
      const signal = new AbortController().signal
      mocks.isWorkflowExecutionPayload.mockReturnValue(true)
      mocks.isWebhookExecutionPayload.mockReturnValue(true)
      mocks.isScheduleExecutionPayload.mockReturnValue(true)
      await executeBackgroundExecution(
        { id: 'queued-job', userId: 'actor', executionType, payload },
        signal
      )
      const runner = {
        workflow: mocks.executeWorkflowJob,
        webhook: mocks.executeWebhookJob,
        schedule: mocks.executeScheduleJob,
        monitor: mocks.executeMonitorJob,
      }[executionType]
      expect(runner).toHaveBeenCalledWith(
        { ...payload, executionId: 'queued-job' },
        ...(executionType === 'schedule' ? ['actor'] : []),
        signal
      )
    }
  )
})
