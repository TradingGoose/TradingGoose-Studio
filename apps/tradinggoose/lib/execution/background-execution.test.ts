import { afterEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  trigger: vi.fn(),
  triggerAndWait: vi.fn(),
  failDocument: vi.fn(),
  disarm: vi.fn(),
  execute: vi.fn(),
  finalize: vi.fn(),
  copilot: vi.fn(),
  copilotFailure: vi.fn(),
}))
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: m.trigger, triggerAndWait: m.triggerAndWait },
}))
vi.mock('@/lib/knowledge/documents/claim', () => ({ failDocumentAttempt: m.failDocument }))
vi.mock('@/lib/knowledge/documents/local-heartbeat', () => ({ disarmLocalDocument: m.disarm }))
vi.mock('@/background/pending-execution-worker', () => ({
  executePendingExecutionRun: m.execute,
  finalizePendingExecutionRunFailure: m.finalize,
}))
vi.mock('@/lib/copilot/agent/worker', () => ({
  executeCopilotJob: m.copilot,
  finalizeCopilotExecution: m.copilotFailure,
}))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => ({ error: vi.fn() }) }))

import {
  type BackgroundExecutionTaskPayload,
  dispatchBackgroundExecution,
  waitForBackgroundExecution,
} from './background-execution'

afterEach(() => vi.clearAllMocks())

describe('shared background dispatch', () => {
  it.each([
    ['workflow', 'monitor:indicator', 'workflow-execution', undefined],
    ['webhook', 'webhook:generic', 'webhook-execution', undefined],
    ['schedule', 'schedule', 'schedule-execution', undefined],
    ['monitor', 'monitor:portfolio', 'monitor-execution', undefined],
    ['monitor', 'monitor:indicator:calculation', 'monitor-execution', 'small-1x'],
    ['document', 'document_processing', 'knowledge-process-document', undefined],
  ] as const)(
    'dispatches %s from %s with its admitted ID, tier duration and machine',
    (executionType, source, taskId, machine) => {
      const scope = { billingScopeId: 'scope', billingScopeType: 'user' }
      const billingContext = { scopeId: 'original' } as any
      waitForBackgroundExecution(
        { id: 'row', executionType, source, ...scope, payload: { billingContext } },
        1800
      )
      expect(m.triggerAndWait).toHaveBeenCalledWith(
        taskId,
        { pendingExecutionId: 'row', source, ...scope, billingContext },
        { idempotencyKey: `${taskId}:row`, maxDuration: 1800, machine }
      )
    }
  )
  it('dispatches Copilot directly to the dedicated Trigger task with its default duration', async () => {
    m.trigger.mockResolvedValueOnce({ id: 'trigger-run' })
    const job = {
      id: 'copilot-turn',
      executionType: 'copilot' as const,
      payload: { runId: 'native-run' },
    }
    await expect(dispatchBackgroundExecution(job, 'trigger')).resolves.toBe('trigger-run')
    expect(m.trigger).toHaveBeenCalledExactlyOnceWith('copilot-execution', job, {
      idempotencyKey: 'copilot-execution:copilot-turn',
    })
    expect(m.execute).not.toHaveBeenCalled()
  })

  it.each<BackgroundExecutionTaskPayload>([
    { id: 'local-copilot', executionType: 'copilot' as const, payload: {} },
    { pendingExecutionId: 'local-workflow', executionType: 'workflow' },
  ])('starts the shared local executor for $id$pendingExecutionId', async (job) => {
    let finish!: () => void
    const execute = job.executionType === 'copilot' ? m.copilot : m.execute
    execute.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    await dispatchBackgroundExecution(job, 'local')
    await vi.waitFor(() =>
      expect(execute).toHaveBeenCalledExactlyOnceWith(
        job.executionType === 'copilot' ? job.payload : job,
        undefined,
        job.executionType === 'copilot' ? 'local' : undefined
      )
    )
    finish()
    expect(m.trigger).not.toHaveBeenCalled()
    expect(m.finalize).not.toHaveBeenCalled()
  })

  it.each<BackgroundExecutionTaskPayload>([
    { id: 'failed-turn', executionType: 'copilot', payload: {} },
    { pendingExecutionId: 'failed-document', executionType: 'document' },
  ])('finalizes a failed local $executionType execution', async (job) => {
    const error = new Error('Failed before inference')
    const execute = job.executionType === 'copilot' ? m.copilot : m.execute
    execute.mockRejectedValueOnce(error)
    const nonce = job.executionType === 'document' ? 'admitted-local-attempt' : undefined
    await dispatchBackgroundExecution(job, 'local', nonce)
    await vi.waitFor(() => {
      if (job.executionType === 'copilot')
        expect(m.copilotFailure).toHaveBeenCalledWith(job.payload, error.message, 'local')
      else if ('pendingExecutionId' in job) {
        expect(m.failDocument).toHaveBeenCalledWith(
          { id: job.pendingExecutionId, localDocumentNonce: nonce },
          error.message,
          undefined,
          job.billingContext
        )
        expect(m.disarm).toHaveBeenCalledWith(job.pendingExecutionId, nonce)
      }
    })
  })
})
