/**
 * @vitest-environment node
 */
import {
  createErrorTaskError,
  internalErrorFromUnexpectedExit,
  parseError,
  UnexpectedExitError,
} from '@trigger.dev/core/v3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { admittedWorkflow, resolveExecutionBillingContext } from '@/lib/billing/workspace-billing'
import type { PendingExecutionClaim } from '@/lib/execution/pending-execution'
import { LoggingSession } from '@/lib/logs/execution/logging-session'

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  cancelPendingWorkflowExecution: vi.fn(),
  executeBackgroundExecution: vi.fn(),
  blueprint: vi.fn(),
  webhookInput: vi.fn(),
  failDocumentAttempt: vi.fn(),
  getProcessingPendingExecution: vi.fn(),
  prepareWorkflowDispatch: vi.fn(),
  requestCancelledWorkflowSettlement: vi.fn(),
  isWorkflowPendingExecution: vi.fn(),
  listChildPendingWorkflowExecutions: vi.fn(),
  settlePendingExecutionOwner: vi.fn(),
  logLimit: vi.fn(),
  closeFailedWorkflowAttempts: vi.fn(),
  loggerError: vi.fn(),
  loggingComplete: vi.fn(),
  completeWorkflowExecution: vi.fn(),
  settleWorkflowExecutionUsage: vi.fn(),
  emit: vi.fn(),
  loggingStart: vi.fn(),
  cancelRun: vi.fn(),
  triggerAndWait: vi.fn(),
  waitFor: vi.fn(),
  wakePendingExecution: vi.fn(),
  task: vi.fn((config) => config),
  completeWorkflowCheckpointChild: vi.fn(),
  readWorkflowCheckpointChildren: vi.fn(),
  readWorkflowCheckpointSnapshot: vi.fn(),
  recoverWorkflowCheckpointSegment: vi.fn(),
  reconcileWorkflowCheckpointChildren: vi.fn(),
  scheduleWrite: vi.fn(),
}))

vi.mock('@trigger.dev/sdk', async (importOriginal) => ({
  retry: (await importOriginal<typeof import('@trigger.dev/sdk')>()).retry,
  AbortTaskRunError: class AbortTaskRunError extends Error {
    name = 'AbortTaskRunError'
  },
  task: mocks.task,
  runs: {
    list: vi.fn().mockResolvedValue({
      data: [{ id: 'supervisor', status: 'EXECUTING', isCompleted: false, durationMs: 1000 }],
    }),
    cancel: mocks.cancelRun,
  },
  tasks: { triggerAndWait: mocks.triggerAndWait },
  timeout: { None: 2_147_483_647 },
  wait: { for: mocks.waitFor },
}))

vi.mock('@tradinggoose/db', async () => {
  const { pendingExecution, workflowSchedule } = await import('@tradinggoose/db/schema')
  const store = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          for: vi.fn().mockReturnThis(),
          limit: table === pendingExecution ? async () => [] : mocks.logLimit,
        }),
      }),
    }),
    update: (table: unknown) => ({
      set: (values: unknown) => ({
        where: () => (table === workflowSchedule ? mocks.scheduleWrite(values) : undefined),
      }),
    }),
  }
  return {
    workflowSchedule,
    db: { ...store, transaction: (run: (tx: typeof store) => unknown) => run(store) },
  }
})
vi.mock('@/lib/auth/workflow-scope', () => ({ authorizeWorkflowScope: mocks.authorize }))
vi.mock('@/lib/permissions/utils', () => ({
  checkWorkspaceAccess: async () => ({ hasAccess: true }),
}))

vi.mock('@/lib/execution/pending-execution', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/execution/pending-execution')>()),
  getProcessingPendingExecution: mocks.getProcessingPendingExecution,
  closeFailedWorkflowAttempts: mocks.closeFailedWorkflowAttempts,
  prepareWorkflowDispatch: mocks.prepareWorkflowDispatch,
  requestCancelledWorkflowSettlement: mocks.requestCancelledWorkflowSettlement,
  isWorkflowPendingExecution: mocks.isWorkflowPendingExecution,
  listChildPendingWorkflowExecutions: mocks.listChildPendingWorkflowExecutions,
  settlePendingExecutionOwner: mocks.settlePendingExecutionOwner,
  wakePendingExecution: mocks.wakePendingExecution,
}))

vi.mock('@/lib/logs/events', () => ({ emitWorkflowExecutionCompleted: mocks.emit }))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: mocks.loggerError }),
}))
vi.mock('@/lib/workflows/execution-runner', () => ({
  loadWorkflowExecutionBlueprint: mocks.blueprint,
}))
vi.mock('@/lib/webhooks/utils', () => ({
  formatWebhookInput: mocks.webhookInput,
  AirtableStageIntegrityError: class extends Error {},
}))

vi.mock('@/lib/logs/execution/logging-session', () => ({
  LoggingSession: vi.fn().mockImplementation(function () {
    void new.target
    return {
      complete: mocks.loggingComplete,
      start: mocks.loggingStart,
    }
  }),
}))
vi.mock('@/lib/logs/execution/logger', () => ({
  executionLogger: {
    completeWorkflowExecution: mocks.completeWorkflowExecution,
    settleWorkflowExecutionUsage: mocks.settleWorkflowExecutionUsage,
  },
}))
vi.mock('@/lib/telemetry/tracer', () => ({ trackPlatformEvent: vi.fn() }))

vi.mock('@/lib/workflows/queued-execution-cancellation', () => ({
  cancelPendingWorkflowExecution: mocks.cancelPendingWorkflowExecution,
}))
vi.mock('@/lib/workflows/human-in-the-loop/service', () => ({
  completeWorkflowCheckpointChild: mocks.completeWorkflowCheckpointChild,
  readWorkflowCheckpointChildren: mocks.readWorkflowCheckpointChildren,
  readWorkflowCheckpointSnapshot: mocks.readWorkflowCheckpointSnapshot,
  recoverWorkflowCheckpointSegment: mocks.recoverWorkflowCheckpointSegment,
  reconcileWorkflowCheckpointChildren: mocks.reconcileWorkflowCheckpointChildren,
}))

vi.mock('@/lib/knowledge/documents/claim', () => ({
  failDocumentAttempt: mocks.failDocumentAttempt,
}))

vi.mock('./execution-job', () => ({
  executeBackgroundExecution: mocks.executeBackgroundExecution,
}))

import {
  cancelPendingExecutionDescendants,
  executePendingExecutionRun,
  finalizePendingExecutionFailure,
  terminalizeWorkflowExecution,
} from './pending-execution-worker'
import { pendingExecutionTask } from './tasks/pending-execution'

const processingRow = (overrides: Partial<PendingExecutionClaim> = {}): PendingExecutionClaim => ({
  id: 'pending-workflow-1',
  billingScopeId: 'scope-1',
  billingScopeType: 'user',
  executionType: 'workflow',
  source: 'workflow_api',
  userId: 'user-1',
  workflowId: 'workflow-1',
  workspaceId: 'workspace-1',
  payload: { workflowId: 'workflow-1', userId: 'user-1' },
  status: 'processing',
  nextAttemptAt: new Date('2026-08-13T16:00:00.000Z'),
  processingStartedAt: new Date('2026-08-13T16:00:00.000Z'),
  createdAt: new Date('2026-08-13T15:59:00.000Z'),
  updatedAt: new Date('2026-08-13T16:00:00.000Z'),
  ...overrides,
})

const terminalLog = (failed = false) => ({
  id: 'retained-log',
  level: failed ? 'error' : 'info',
  startedAt: new Date('2026-08-13T16:00:00.000Z'),
  endedAt: new Date('2026-08-13T16:00:01.000Z'),
  totalDurationMs: 1000,
  executionData: { finalOutput: { result: 42 } },
})

function queuedChildScenario(resumed = false) {
  const parent = processingRow()
  const childExecutionId = 'child-1'
  const child = processingRow({
    id: resumed ? `${childExecutionId}:resume:1` : childExecutionId,
    source: resumed ? 'human_in_the_loop' : 'workflow_block',
    payload: resumed ? { resumeExecutionId: childExecutionId } : {},
  })
  mocks.listChildPendingWorkflowExecutions.mockImplementation(async ({ executionId: id }) =>
    id === parent.id && !resumed ? [child] : []
  )
  mocks.readWorkflowCheckpointChildren.mockImplementation(async (id) =>
    id === parent.id ? [{ id: childExecutionId, userId: child.userId }] : []
  )
  mocks.cancelPendingWorkflowExecution.mockResolvedValue({
    status: 'cancelling',
    pendingExecutionId: child.id,
  })
  mocks.getProcessingPendingExecution.mockImplementation(async (id) =>
    id === child.id ? child : null
  )
  return { parent, child, childExecutionId }
}

const runExecution = (
  pendingExecutionId: string,
  executionType: PendingExecutionClaim['executionType'] = 'workflow'
) => executePendingExecutionRun({ pendingExecutionId, executionType })

const supervisor = pendingExecutionTask as any
const supervisorCtx = {
  run: { id: 'stopped-supervisor' },
  attempt: { number: 1, startedAt: new Date() },
}
const supervisorPayload = (row: PendingExecutionClaim, executionMaxDuration?: number) => ({
  pendingExecutionId: row.id,
  billingScopeId: row.billingScopeId,
  billingScopeType: row.billingScopeType,
  executionType: row.executionType,
  source: row.source,
  executionMaxDuration,
})
const runSupervisor = (row: PendingExecutionClaim, executionMaxDuration?: number) =>
  supervisor.run(supervisorPayload(row, executionMaxDuration), {
    ctx: supervisorCtx,
    signal: new AbortController().signal,
  })

describe('pending execution worker', () => {
  it.each(['workflow', 'schedule', 'webhook', 'monitor', 'failed read'] as const)(
    'O2 acknowledges a cancelled supervisor before child dispatch (%s)',
    async (scenario) => {
      const executionType = scenario === 'failed read' ? 'workflow' : scenario
      const row = processingRow({
        executionType,
        source: executionType === 'monitor' ? 'monitor:portfolio' : executionType,
      })
      const payload = supervisorPayload(row)
      const controller = new AbortController()
      let release!: (value: typeof row) => void
      let fail!: (error: Error) => void
      const held = new Promise<typeof row>((resolve, reject) => {
        release = resolve
        fail = reject
      })
      const read = vi.fn(() => held)
      mocks.prepareWorkflowDispatch.mockImplementationOnce(read)
      const runPromise = supervisor.run(payload, { ctx: supervisorCtx, signal: controller.signal })
      try {
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
        expect(mocks.requestCancelledWorkflowSettlement).not.toHaveBeenCalled()
        if (scenario === 'failed read') fail(new Error('Preparation connection lost'))
        controller.abort()
        const hook = supervisor.onCancel({ payload, ctx: supervisorCtx, runPromise })
        await vi.waitFor(() =>
          expect(mocks.requestCancelledWorkflowSettlement).toHaveBeenCalledExactlyOnceWith(
            row.id,
            payload,
            expect.any(Number),
            supervisorCtx.run.id,
            'stopped-supervisor:1'
          )
        )
        await hook
        await expect(runPromise).resolves.toEqual({
          success: true,
          skipped: 'cancelled_before_dispatch',
          attempt: 'stopped-supervisor:1',
        })
        expect(mocks.wakePendingExecution).not.toHaveBeenCalled()
      } finally {
        release(row)
        await runPromise
        expect(mocks.triggerAndWait).not.toHaveBeenCalled()
      }
    }
  )

  it('keeps an unconfirmed child admission out of the supervisor cancellation receipt', async () => {
    const row = processingRow()
    const payload = supervisorPayload(row)
    const controller = new AbortController()
    let rejectAdmission!: (error: Error) => void
    const admission = new Promise<never>((_, reject) => {
      rejectAdmission = reject
    })
    mocks.prepareWorkflowDispatch.mockResolvedValueOnce(row)
    mocks.triggerAndWait.mockReturnValueOnce(admission)
    const runPromise = supervisor.run(payload, { ctx: supervisorCtx, signal: controller.signal })
    const failure = expect(runPromise).rejects.toThrow('Admission response lost')
    await vi.waitFor(() => expect(mocks.triggerAndWait).toHaveBeenCalledOnce())
    controller.abort()
    const hook = supervisor.onCancel({ payload, ctx: supervisorCtx, runPromise })
    rejectAdmission(new Error('Admission response lost'))
    await Promise.all([hook, failure])
    expect(mocks.requestCancelledWorkflowSettlement).not.toHaveBeenCalled()
  })

  it('preserves an initial dispatch preparation failure for retry without cancellation', async () => {
    const row = processingRow()
    const error = new Error('Preparation connection lost')
    mocks.prepareWorkflowDispatch.mockRejectedValueOnce(error)
    await expect(runSupervisor(row)).rejects.toBe(error)
    expect(mocks.triggerAndWait).not.toHaveBeenCalled()
    expect(mocks.requestCancelledWorkflowSettlement).not.toHaveBeenCalled()
    expect(mocks.wakePendingExecution).not.toHaveBeenCalled()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.cancelPendingWorkflowExecution.mockResolvedValue({ status: 'cancelling' })
    mocks.executeBackgroundExecution.mockResolvedValue({ success: true })
    mocks.failDocumentAttempt.mockResolvedValue(true)
    mocks.getProcessingPendingExecution.mockResolvedValue(null)
    mocks.prepareWorkflowDispatch.mockImplementation(({ pendingExecutionId }) =>
      mocks.getProcessingPendingExecution(pendingExecutionId)
    )
    mocks.isWorkflowPendingExecution.mockImplementation(
      (row) => row.executionType !== 'document' && row.source !== 'monitor:indicator:calculation'
    )
    mocks.listChildPendingWorkflowExecutions.mockResolvedValue([])
    mocks.settlePendingExecutionOwner.mockResolvedValue(undefined)
    mocks.logLimit.mockResolvedValue([])
    mocks.loggingComplete.mockResolvedValue(undefined)
    mocks.settleWorkflowExecutionUsage.mockResolvedValue(undefined)
    mocks.emit.mockResolvedValue(undefined)
    mocks.loggingStart.mockResolvedValue('workflow-log-1')
    mocks.triggerAndWait.mockResolvedValue({
      ok: true,
      id: 'run-background-execution',
      taskIdentifier: 'workflow-execution',
      output: { success: true, pendingExecutionId: 'pending-workflow-1' },
    })
    mocks.waitFor.mockResolvedValue(undefined)
    mocks.wakePendingExecution.mockResolvedValue({ status: 'empty' })
    mocks.readWorkflowCheckpointChildren.mockResolvedValue([])
    mocks.readWorkflowCheckpointSnapshot.mockResolvedValue(null)
    mocks.recoverWorkflowCheckpointSegment.mockResolvedValue(false)
    mocks.reconcileWorkflowCheckpointChildren.mockResolvedValue(undefined)
  })

  it('executes exactly the claimed row and releases capacity', async () => {
    const row = processingRow()
    mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)

    await expect(runExecution(row.id)).resolves.toEqual({
      success: true,
      pendingExecutionId: row.id,
    })

    expect(mocks.executeBackgroundExecution).toHaveBeenCalledWith(row, undefined, undefined)
    expect(mocks.reconcileWorkflowCheckpointChildren).toHaveBeenCalledWith(row.id)
    expect(mocks.reconcileWorkflowCheckpointChildren.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.settlePendingExecutionOwner.mock.invocationCallOrder[0]
    )
    expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledWith(row, { wake: false })
    expect(mocks.wakePendingExecution).not.toHaveBeenCalled()
  })

  it.each([
    ['skipped', 'replacement'],
    ['failed', 'replacement'],
    ['skipped', null],
    ['failed', null],
  ])(
    'keeps the admitted payer on %s webhook logs after transfer/release to %s',
    async (branch, billingOwnerOrganizationId) => {
      const { executeBackgroundExecution } =
        await vi.importActual<typeof import('./execution-job')>('./execution-job')
      mocks.executeBackgroundExecution.mockImplementationOnce(executeBackgroundExecution)
      const billingContext = {
        actorUserId: 'user-1',
        billingOwner: { type: 'organization', organizationId: 'original' },
      }
      const row = processingRow({ executionType: 'webhook' })
      Object.assign(row.payload, {
        provider: 'airtable',
        webhookId: 'hook',
        blockId: 'block',
        billingContext,
      })
      mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
      mocks.blueprint.mockResolvedValueOnce({
        workflowContext: { workspaceId: row.workspaceId, billingOwnerOrganizationId },
        workflowData: { blocks: {} },
      })
      mocks.logLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'hook' }])
      if (branch === 'skipped') mocks.webhookInput.mockResolvedValueOnce({ input: null })
      else mocks.webhookInput.mockRejectedValueOnce(new Error('Unauthorized'))
      mocks.loggingStart.mockImplementationOnce(({ userId }) =>
        resolveExecutionBillingContext({
          actorUserId: userId,
          pendingExecutionId: vi.mocked(LoggingSession).mock.calls[0][1],
        })
      )
      await runExecution(row.id, 'webhook')
      expect(mocks.loggingStart).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ userId: row.userId, workspaceId: row.workspaceId })
      )
      await expect(mocks.loggingStart.mock.results[0].value).resolves.toEqual(billingContext)
      expect(mocks.loggingComplete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ success: branch === 'skipped' })
      )
      expect(admittedWorkflow.getStore()).toBeUndefined()
    }
  )

  it.each(['workflow', 'schedule', 'webhook', 'monitor'] as const)(
    'O2 retains an aborted %s for the cancellation hook to retire and wake its scope',
    async (executionType) => {
      const row = processingRow({
        executionType,
        source: executionType === 'monitor' ? 'monitor:portfolio' : executionType,
      })
      const controller = new AbortController()
      mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
      mocks.executeBackgroundExecution.mockImplementationOnce(async () => controller.abort())
      await executePendingExecutionRun(
        { pendingExecutionId: row.id, executionType },
        controller.signal
      )
      expect(mocks.reconcileWorkflowCheckpointChildren).toHaveBeenCalledWith(row.id)
      expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
      expect(mocks.wakePendingExecution).not.toHaveBeenCalled()
    }
  )

  it.each(['document', 'monitor'] as const)(
    'passes cancellation to %s without loading workflow checkpoint state',
    async (executionType) => {
      const row = processingRow({ executionType, source: 'monitor:indicator:calculation' })
      mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
      const signal = new AbortController().signal
      await executePendingExecutionRun({ pendingExecutionId: row.id, executionType }, signal)
      expect(mocks.executeBackgroundExecution).toHaveBeenCalledWith(row, signal, undefined)
      expect(mocks.reconcileWorkflowCheckpointChildren).not.toHaveBeenCalled()
      expect(mocks.recoverWorkflowCheckpointSegment).not.toHaveBeenCalled()
      expect(mocks.logLimit).not.toHaveBeenCalled()
      expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledTimes(
        executionType === 'document' ? 0 : 1
      )
    }
  )

  it.each(['workflow', 'webhook', 'schedule', 'monitor'] as const)(
    'retains the %s owner when resumed workflow checkpoint reconciliation fails',
    async (executionType) => {
      const row = processingRow({
        id: 'original:resume:1',
        executionType,
        source: executionType === 'monitor' ? 'monitor:portfolio' : 'human_in_the_loop',
        payload: { resumeExecutionId: 'original' },
      })
      mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
      mocks.reconcileWorkflowCheckpointChildren.mockRejectedValueOnce(new Error('Wake failed'))
      await expect(runExecution(row.id, executionType)).rejects.toThrow('Wake failed')
      expect(mocks.reconcileWorkflowCheckpointChildren).toHaveBeenCalledWith('original')
      expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
    }
  )

  it('rejects a queued row belonging to another task before execution or settlement', async () => {
    mocks.getProcessingPendingExecution.mockResolvedValueOnce(
      processingRow({ executionType: 'document' })
    )
    await expect(runExecution('pending-workflow-1')).rejects.toThrow('Execution task type differs')
    expect(mocks.executeBackgroundExecution).not.toHaveBeenCalled()
    expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
  })

  it('keeps retrying a post-completion wake without repeating the completed execution', async () => {
    const row = processingRow()
    mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
    for (let attempt = 0; attempt < 11; attempt += 1) {
      mocks.wakePendingExecution.mockRejectedValueOnce(new Error('Trigger wake failed'))
    }
    mocks.wakePendingExecution.mockResolvedValueOnce({ status: 'empty' })

    await expect(runSupervisor(row)).rejects.toThrow('Trigger wake failed')
    await expect(runSupervisor(row)).resolves.toMatchObject({ success: true })

    expect(mocks.triggerAndWait).toHaveBeenCalledOnce()
    expect(mocks.wakePendingExecution).toHaveBeenCalledTimes(12)
    expect(mocks.waitFor).toHaveBeenCalledTimes(10)
    expect(mocks.waitFor).toHaveBeenCalledWith({ seconds: 30 })
    expect(pendingExecutionTask).toMatchObject({ retry: { maxAttempts: 10 } })
  })

  it.each([undefined, 45])('retries the same child with duration %s', async (duration) => {
    const row = processingRow()
    mocks.getProcessingPendingExecution.mockResolvedValue(row)
    mocks.triggerAndWait.mockRejectedValueOnce(new Error('Trigger wait interrupted'))

    await expect(runSupervisor(row, duration)).rejects.toThrow('Trigger wait interrupted')
    await expect(runSupervisor(row, duration)).resolves.toEqual({
      success: true,
      pendingExecutionId: row.id,
    })

    expect(pendingExecutionTask).toMatchObject({ maxDuration: 2_147_483_647 })
    expect(mocks.triggerAndWait.mock.calls[1]).toEqual(mocks.triggerAndWait.mock.calls[0])
    expect(mocks.triggerAndWait).toHaveBeenCalledWith(
      'workflow-execution',
      {
        pendingExecutionId: row.id,
        billingScopeId: row.billingScopeId,
        billingScopeType: row.billingScopeType,
        source: row.source,
      },
      { idempotencyKey: `workflow-execution:${row.id}`, maxDuration: duration ?? 2_147_483_647 }
    )
    expect(mocks.wakePendingExecution).toHaveBeenCalledOnce()
  })

  it('honors a cancellation recorded before the workload starts', async () => {
    const row = processingRow({ payload: { cancelRequestedAt: new Date().toISOString() } })
    mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
    await expect(runExecution(row.id)).rejects.toThrow('Workflow execution was cancelled')
    expect(mocks.executeBackgroundExecution).not.toHaveBeenCalled()
    expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
  })

  it('wakes an owner-completed row without running its workflow again', async () => {
    const row = processingRow({
      payload: {
        ...processingRow().payload,
        ownerCompletedAt: '2026-08-23T12:00:00.000Z',
      },
    })
    mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)

    await expect(runSupervisor(row)).resolves.toMatchObject({
      success: true,
      skipped: 'owner_completed',
    })

    expect(mocks.triggerAndWait).not.toHaveBeenCalled()
    expect(mocks.wakePendingExecution).toHaveBeenCalledOnce()
    mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
    await expect(runExecution(row.id)).resolves.toMatchObject({ skipped: 'owner_completed' })
    expect(mocks.executeBackgroundExecution).not.toHaveBeenCalled()
  })

  it.each([
    ['workflow', true],
    ['workflow', false],
    ['monitor', true],
  ] as const)(
    'handles a %s maxDuration timeout (result available %s)',
    async (executionType, available) => {
      const row = processingRow({
        executionType,
        source: executionType === 'monitor' ? 'monitor:indicator:calculation' : 'workflow_api',
      })
      const timeoutError = new Error('Task exceeded its maxDuration')
      timeoutError.name = 'MAX_DURATION_EXCEEDED'
      mocks.getProcessingPendingExecution.mockResolvedValue(row)
      const child = {
        ok: false,
        id: 'run-background-execution',
        taskIdentifier: `${executionType}-execution`,
      }
      mocks.triggerAndWait.mockResolvedValueOnce({ ...child, error: timeoutError })
      const read = vi.fn(async (url: URL) => {
        expect(url.pathname).toBe(`/api/v1/runs/${child.id}/result`)
        return Response.json({
          id: child.id,
          taskIdentifier: available ? undefined : 'another-task',
          ok: false,
          error: { type: 'INTERNAL_ERROR', code: timeoutError.name },
        })
      })
      vi.stubGlobal('fetch', read)

      if (executionType === 'workflow') {
        const sdk = await vi.importActual<typeof import('@trigger.dev/sdk')>('@trigger.dev/sdk')
        vi.spyOn(sdk.wait, 'until').mockResolvedValue(undefined)
        read.mockResolvedValueOnce(new Response(null, { status: 404 }))
        read.mockResolvedValueOnce(Response.json({ ...child, id: 'different-run' }))
      }
      const result = expect(runSupervisor(row, 45)).rejects
      if (!available) {
        await result.toMatchObject({
          name: 'AbortTaskRunError',
          message: 'Trigger workload result unavailable',
        })
        expect(mocks.triggerAndWait).toHaveBeenCalledOnce()
        expect(mocks.closeFailedWorkflowAttempts).not.toHaveBeenCalled()
        expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
        expect(mocks.wakePendingExecution).not.toHaveBeenCalled()
        return
      }
      await result.toThrow('Workflow execution time limit exceeded')
      expect(mocks.triggerAndWait).toHaveBeenCalledOnce()
      expect(read).toHaveBeenCalledTimes(executionType === 'workflow' ? 3 : 0)
      if (executionType === 'workflow') {
        expect(mocks.closeFailedWorkflowAttempts).toHaveBeenCalledExactlyOnceWith(row.id, row.id)
        expect(mocks.loggingComplete).toHaveBeenCalledWith(
          expect.objectContaining({
            totalDurationMs: 45_000,
            success: false,
            failureReason: 'Workflow execution time limit exceeded',
          })
        )
        expect(mocks.loggingComplete.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.settlePendingExecutionOwner.mock.invocationCallOrder[0]
        )
      } else {
        expect(mocks.recoverWorkflowCheckpointSegment).not.toHaveBeenCalled()
        expect(mocks.loggingStart).not.toHaveBeenCalled()
        expect(mocks.loggingComplete).not.toHaveBeenCalled()
      }
      expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledWith(row, { wake: false })
      expect(mocks.wakePendingExecution).toHaveBeenCalledOnce()
    }
  )

  const oom = internalErrorFromUnexpectedExit(new UnexpectedExitError(137, null, ''))
  it.each([
    ['confirmed exit', oom, true],
    ['stall', { ...oom, message: 'Task stalled' }, false],
    ['application error', parseError(createErrorTaskError(oom)), false],
    ['custom object', parseError({ name: oom.code, message: oom.message }), false],
  ] as const)(
    'checks the raw OOM result before closing the exact resume attempt (%s)',
    async (_, raw, exited) => {
      const row = processingRow({
        id: 'original:resume:1',
        payload: { resumeExecutionId: 'original' },
      })
      mocks.getProcessingPendingExecution.mockResolvedValue(row)
      const child = { ok: false, id: 'run-child', taskIdentifier: 'workflow-execution' }
      mocks.triggerAndWait.mockResolvedValueOnce({ ...child, error: createErrorTaskError(oom) })
      const read = vi.fn(async () => Response.json({ ...child, error: raw }))
      vi.stubGlobal('fetch', read)
      await expect(runSupervisor(row)).rejects.toThrow(
        'Process exited with code 137 after signal null.'
      )
      expect(read).toHaveBeenCalledOnce()
      if (exited)
        expect(mocks.closeFailedWorkflowAttempts).toHaveBeenCalledExactlyOnceWith(
          'original',
          row.id
        )
      else expect(mocks.closeFailedWorkflowAttempts).not.toHaveBeenCalled()
    }
  )

  it.each([
    'TASK_PROCESS_OOM_KILLED',
    'TASK_PROCESS_EXITED_WITH_NON_ZERO_CODE',
    'TASK_PROCESS_SIGTERM',
  ])('leaves observations open without proof of exit (%s)', async (name) => {
    const row = processingRow()
    const error = Object.assign(new Error('Process exited with code -1 after signal null.'), {
      name,
    })
    mocks.getProcessingPendingExecution.mockResolvedValue(row)
    const child = { ok: false, id: 'run-child', taskIdentifier: 'workflow-execution' }
    mocks.triggerAndWait.mockResolvedValueOnce({ ...child, error })
    vi.stubGlobal('fetch', async () =>
      Response.json({ ...child, error: { type: 'INTERNAL_ERROR', code: 'MAX_DURATION_EXCEEDED' } })
    )
    await expect(runSupervisor(row)).rejects.toThrow(error.message)
    expect(mocks.closeFailedWorkflowAttempts).not.toHaveBeenCalled()
    expect(mocks.loggingComplete).toHaveBeenCalledOnce()
  })

  it('does not infer worker exit from local failure', async () => {
    await finalizePendingExecutionFailure(
      processingRow({ billingScopeType: 'local' }),
      'Failed',
      10,
      true
    )
    expect(mocks.closeFailedWorkflowAttempts).not.toHaveBeenCalled()
    expect(mocks.loggingComplete).toHaveBeenCalledOnce()
  })

  it('leaves bounded child failures for the supervisor to finalize', async () => {
    const row = processingRow()
    mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
    mocks.executeBackgroundExecution.mockRejectedValueOnce(
      new Error('Execution infrastructure failed')
    )

    await expect(runExecution(row.id)).rejects.toThrow('Execution infrastructure failed')

    expect(mocks.loggingComplete).not.toHaveBeenCalled()
    expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
  })

  it('terminalizes a failed Airtable continuation admission', async () => {
    const row = processingRow({
      executionType: 'webhook',
      source: 'webhook:airtable',
      payload: { provider: 'airtable', phase: 'initial' },
    })
    mocks.getProcessingPendingExecution.mockResolvedValue(row)
    mocks.triggerAndWait.mockResolvedValueOnce({
      ok: false,
      id: 'run-background-execution',
      taskIdentifier: 'workflow-execution',
      error: new Error('Continuation admission failed'),
    })

    await expect(runSupervisor(row)).rejects.toThrow('Continuation admission failed')

    expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledWith(row, { wake: false })
  })

  it.each([5, 900, 2147483647])(
    'applies %s seconds to a single document child',
    async (maxDuration) => {
      const row = processingRow({ executionType: 'document', source: 'document_processing' })
      mocks.getProcessingPendingExecution.mockResolvedValueOnce(row)
      await runSupervisor(row, maxDuration)
      expect(mocks.triggerAndWait).toHaveBeenCalledExactlyOnceWith(
        'knowledge-process-document',
        {
          pendingExecutionId: row.id,
          billingScopeId: row.billingScopeId,
          billingScopeType: row.billingScopeType,
          source: row.source,
        },
        { idempotencyKey: `knowledge-process-document:${row.id}`, maxDuration }
      )
    }
  )

  it('wakes capacity only after document failure cleanup commits', async () => {
    const row = processingRow({
      id: 'pending-document-1',
      executionType: 'document',
      workflowId: null,
      workspaceId: null,
      payload: { documentId: 'document-1' },
    })
    mocks.getProcessingPendingExecution.mockResolvedValue(row)
    mocks.triggerAndWait.mockResolvedValue({
      ok: false,
      error: new Error('Execution failed'),
    })
    mocks.failDocumentAttempt.mockRejectedValueOnce(new Error('Retirement failed'))
    await expect(runSupervisor(row)).rejects.toThrow('Retirement failed')
    expect(mocks.wakePendingExecution).not.toHaveBeenCalled()

    let commit!: () => void
    mocks.failDocumentAttempt.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        commit = () => resolve(true)
      })
    )
    const settled = expect(runSupervisor(row)).rejects.toThrow('Execution failed')
    await vi.waitFor(() => expect(mocks.failDocumentAttempt).toHaveBeenCalledTimes(2))
    expect(mocks.wakePendingExecution).not.toHaveBeenCalled()
    commit()
    await settled
    expect(mocks.wakePendingExecution).toHaveBeenCalledOnce()
    expect(mocks.failDocumentAttempt).toHaveBeenCalledWith({ id: row.id }, 'Execution failed', row)
    expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
    expect(mocks.recoverWorkflowCheckpointSegment).not.toHaveBeenCalled()
    expect(mocks.loggingStart).not.toHaveBeenCalled()
    expect(mocks.listChildPendingWorkflowExecutions).not.toHaveBeenCalled()
  })

  it.each(['workflow', 'webhook', 'monitor'] as const)(
    'preserves a newer %s checkpoint when old-segment maintenance fails',
    async (executionType) => {
      const row = processingRow({
        executionType,
        id: 'original:resume:1',
        payload: { resumeExecutionId: 'original', checkpointRevision: 1 },
      })
      mocks.recoverWorkflowCheckpointSegment.mockResolvedValueOnce(true)
      expect(await finalizePendingExecutionFailure(row, 'Wake failed', 500)).toBe(true)
      expect(mocks.recoverWorkflowCheckpointSegment).toHaveBeenCalledWith({
        executionId: 'original',
        userId: 'user-1',
        workflowId: 'workflow-1',
        checkpointRevision: 1,
      })
      expect(mocks.loggingComplete).not.toHaveBeenCalled()
      expect(mocks.cancelPendingWorkflowExecution).not.toHaveBeenCalled()
      expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledWith(row, { wake: false })
    }
  )

  it('retries schedule advancement after checkpoint recovery before releasing the occurrence', async () => {
    const row = processingRow({
      executionType: 'schedule',
      payload: {
        scheduleId: 'schedule-1',
        workflowId: 'workflow-1',
        executionId: 'pending-workflow-1',
        blockId: 'trigger-1',
        cronExpression: '*/2 * * * *',
        utcOffset: 0,
        now: '2026-09-16T12:00:00Z',
      },
    })
    mocks.getProcessingPendingExecution.mockResolvedValue(row)
    mocks.triggerAndWait.mockImplementation(async () => {
      try {
        return { ok: true, output: await runExecution(row.id, row.executionType) }
      } catch (error) {
        return { ok: false, error }
      }
    })
    mocks.recoverWorkflowCheckpointSegment.mockResolvedValue(true)
    mocks.scheduleWrite
      .mockRejectedValueOnce(new Error('Schedule write failed'))
      .mockRejectedValueOnce(new Error('Schedule still unavailable'))
      .mockResolvedValueOnce(undefined)

    await expect(runSupervisor(row)).rejects.toThrow('Schedule still unavailable')
    expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
    expect(mocks.wakePendingExecution).not.toHaveBeenCalled()

    await expect(runSupervisor(row)).resolves.toMatchObject({ success: true })
    expect(mocks.recoverWorkflowCheckpointSegment).toHaveBeenLastCalledWith(
      expect.objectContaining({ executionId: row.id, userId: row.userId })
    )
    expect(mocks.scheduleWrite).toHaveBeenCalledTimes(3)
    expect(mocks.scheduleWrite).toHaveBeenLastCalledWith(
      expect.objectContaining({ lastRanAt: new Date('2026-09-16T12:00:00Z'), failedCount: 0 })
    )
    expect(mocks.scheduleWrite.mock.invocationCallOrder[2]).toBeLessThan(
      mocks.settlePendingExecutionOwner.mock.invocationCallOrder[0]
    )
    expect(mocks.executeBackgroundExecution).not.toHaveBeenCalled()
    expect(mocks.loggingComplete).not.toHaveBeenCalled()
    expect(mocks.cancelPendingWorkflowExecution).not.toHaveBeenCalled()
  })

  it('retains the owner for supervisor retry while checkpoint reconciliation remains unavailable', async () => {
    mocks.recoverWorkflowCheckpointSegment.mockRejectedValueOnce(new Error('Database unavailable'))
    await expect(
      finalizePendingExecutionFailure(processingRow(), 'Wake failed', 500)
    ).rejects.toThrow('Database unavailable')
    expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
    expect(mocks.loggingComplete).not.toHaveBeenCalled()
  })

  it.each([
    ['Permission revoked', 500],
    ['Workflow execution was cancelled', 500],
    ['Workflow execution was cancelled', 0],
  ] as const)(
    'restores active duration and functional prior work once after multiple pauses: %s (%sms current attempt)',
    async (message, durationMs) => {
      const row = processingRow({
        id: 'original:resume:2',
        source: 'human_in_the_loop',
        payload: { resumeExecutionId: 'original' },
      })
      const { LoggingSession } = await vi.importActual<
        typeof import('@/lib/logs/execution/logging-session')
      >('@/lib/logs/execution/logging-session')
      mocks.loggingComplete.mockImplementationOnce((params) =>
        new LoggingSession('workflow-1', 'original', 'manual', undefined, 'original-log').complete(
          params
        )
      )
      mocks.logLimit.mockResolvedValueOnce([{ id: 'original-log', endedAt: null }])
      mocks.readWorkflowCheckpointSnapshot.mockResolvedValueOnce({
        triggerType: 'manual',
        executor: {
          context: {
            blockLogs: [
              {
                id: 'pending-execution-worker.test.ts:saved-occurrence:1',
                blockId: 'before-pause',
                blockType: 'agent',
                startedAt: '2026-09-01T00:00:00Z',
                endedAt: '2026-09-01T00:00:01Z',
                durationMs: 1000,
                success: true,
                output: {
                  model: 'test-model',
                  content: 'completed paid work',
                },
              },
              {
                id: 'pending-execution-worker.test.ts:saved-occurrence:2',
                blockId: 'between-pauses',
                blockType: 'function',
                startedAt: '2026-09-01T06:00:00Z',
                endedAt: '2026-09-01T06:00:04Z',
                durationMs: 4000,
                success: true,
                output: {},
              },
            ],
            metadata: { duration: 5000 },
          },
        },
      })
      await finalizePendingExecutionFailure(row, message, durationMs, true)
      expect(mocks.closeFailedWorkflowAttempts).toHaveBeenCalledWith('original', row.id)
      expect(
        (await import('@/lib/logs/execution/logging-session')).LoggingSession
      ).toHaveBeenCalledWith('workflow-1', 'original', 'manual', expect.any(String), 'original-log')
      expect(mocks.loggingStart).not.toHaveBeenCalled()
      expect(mocks.loggingComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          totalDurationMs: 5000 + durationMs,
          billable: true,
          traceSpans: [
            expect.objectContaining({
              startTime: '2026-09-01T00:00:00.000Z',
              endTime: '2026-09-01T06:00:04.000Z',
              duration: 21_604_000,
              children: [
                expect.objectContaining({
                  blockId: 'before-pause',
                  output: expect.objectContaining({ content: 'completed paid work' }),
                }),
                expect.objectContaining({ blockId: 'between-pauses', duration: 4000 }),
              ],
            }),
          ],
        })
      )
      expect(mocks.completeWorkflowCheckpointChild).toHaveBeenCalledWith(
        expect.objectContaining({
          childExecutionId: 'original',
          input: expect.objectContaining({ success: false, error: message }),
        })
      )
      expect(mocks.listChildPendingWorkflowExecutions).toHaveBeenCalledWith({
        executionId: 'original',
      })
      expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledWith(row, { wake: false })
      expect(mocks.completeWorkflowExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          executionId: 'original',
          workflowLogId: 'original-log',
          totalDurationMs: 5000 + durationMs,
          traceSpans: [
            expect.objectContaining({
              children: expect.arrayContaining([
                expect.objectContaining({
                  output: expect.objectContaining({ content: 'completed paid work' }),
                }),
              ]),
            }),
          ],
        })
      )
      mocks.logLimit.mockResolvedValueOnce([terminalLog()])
      await terminalizeWorkflowExecution(row, durationMs, message)
      expect(mocks.loggingComplete).toHaveBeenCalledOnce()
      expect(mocks.completeWorkflowExecution).toHaveBeenCalledOnce()
    }
  )

  it('records pre-start cancellation without billing through the same log finalizer', async () => {
    const billingContext = {
      actorUserId: 'user-1',
      billingOwner: { type: 'organization', organizationId: 'original' },
    }
    const row = processingRow({
      payload: {
        billingContext,
        triggerType: 'api-endpoint',
        executionTarget: 'live',
        workflowData: { blocks: {}, edges: [], loops: {}, parallels: {} },
        metadata: { parentExecutionId: 'parent', source: 'workflow_block' },
      },
    })
    mocks.loggingStart.mockImplementationOnce(({ userId }) =>
      resolveExecutionBillingContext({ actorUserId: userId, pendingExecutionId: row.id })
    )
    await terminalizeWorkflowExecution(row, 0, 'Workflow execution was cancelled', false)
    await expect(mocks.loggingStart.mock.results[0].value).resolves.toEqual(billingContext)
    expect(admittedWorkflow.getStore()).toBeUndefined()
    expect(mocks.loggingStart).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: row.userId,
        workspaceId: row.workspaceId,
        workflowState: row.payload.workflowData,
        triggerData: { queuedExecution: row.payload.metadata },
      })
    )
    expect(mocks.loggingComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        billable: false,
        success: false,
        failureReason: 'Workflow execution was cancelled',
      })
    )
    expect(mocks.completeWorkflowCheckpointChild).toHaveBeenCalledWith(
      expect.objectContaining({ childExecutionId: row.id })
    )
  })

  it.each(['completed', 'failed'])(
    'retries accounting and parent completion of a %s execution without republishing webhooks',
    async (status) => {
      const row = processingRow({
        id: 'original:resume:1',
        payload: { resumeExecutionId: 'original' },
      })
      mocks.logLimit.mockResolvedValue([terminalLog(status === 'failed')])
      const result = { success: status === 'completed', output: { result: 42 } }
      mocks.settleWorkflowExecutionUsage.mockRejectedValueOnce(new Error('Ledger unavailable'))
      await expect(finalizePendingExecutionFailure(row, 'Late failure', 50)).rejects.toThrow(
        'Ledger unavailable'
      )
      expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
      expect(mocks.emit).not.toHaveBeenCalled()
      expect(mocks.completeWorkflowCheckpointChild).not.toHaveBeenCalled()

      mocks.completeWorkflowCheckpointChild.mockRejectedValueOnce(
        new Error('Checkpoint unavailable')
      )
      await expect(finalizePendingExecutionFailure(row, 'Late failure', 50)).rejects.toThrow(
        'Checkpoint unavailable'
      )
      expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
      expect(mocks.emit).not.toHaveBeenCalled()

      await finalizePendingExecutionFailure(row, 'Late failure', 50)
      expect(mocks.settleWorkflowExecutionUsage).toHaveBeenCalledTimes(3)
      expect(mocks.settleWorkflowExecutionUsage).toHaveBeenLastCalledWith('original')
      expect(mocks.emit).not.toHaveBeenCalled()
      expect(mocks.loggingComplete).not.toHaveBeenCalled()
      expect(mocks.executeBackgroundExecution).not.toHaveBeenCalled()
      expect(mocks.completeWorkflowCheckpointChild).toHaveBeenCalledTimes(2)
      expect(mocks.completeWorkflowCheckpointChild).toHaveBeenLastCalledWith({
        childExecutionId: 'original',
        input: expect.objectContaining(result),
      })
      expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledExactlyOnceWith(row, {
        wake: false,
      })
    }
  )

  it('retries parent notification before Stop acknowledges an ownerless cancelled child', async () => {
    const { cancelPendingWorkflowExecution: stop } = await vi.importActual<
      typeof import('@/lib/workflows/queued-execution-cancellation')
    >('@/lib/workflows/queued-execution-cancellation')
    const target = { pendingExecutionId: 'child', userId: 'actor' }
    const scope = { executionId: 'child', workflowId: 'workflow', workspaceId: 'workspace' }
    const trigger = {
      data: { queuedExecution: { source: 'workflow_block', parentExecutionId: 'parent' } },
    }
    const error = 'Workflow execution was cancelled'
    mocks.authorize.mockResolvedValue({ ok: true, workspaceId: scope.workspaceId })
    mocks.logLimit.mockResolvedValue([
      {
        ...scope,
        id: 'retained-log',
        endedAt: null,
        executionData: { trigger, pause: {}, checkpoint: { activeJobId: null } },
      },
    ])
    mocks.loggingComplete.mockImplementationOnce(async () => {
      mocks.logLimit.mockResolvedValue([
        {
          ...scope,
          ...terminalLog(true),
          executionData: { trigger, errorMessage: error },
        },
      ])
    })
    const unavailable = new Error('Parent unavailable')
    mocks.completeWorkflowCheckpointChild
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
    await expect(stop(target)).rejects.toBe(unavailable)
    mocks.settleWorkflowExecutionUsage.mockRejectedValueOnce(new Error('Ledger unavailable'))
    await expect(stop(target)).rejects.toThrow('Ledger unavailable')
    expect(mocks.completeWorkflowCheckpointChild).toHaveBeenCalledOnce()
    await expect(stop(target)).rejects.toBe(unavailable)
    mocks.authorize.mockResolvedValueOnce({ ok: false })
    await expect(stop(target)).resolves.toEqual({ status: 'not_found' })
    expect(mocks.completeWorkflowCheckpointChild).toHaveBeenCalledTimes(2)
    await expect(stop({ ...target, workflowId: scope.workflowId })).resolves.toEqual({
      status: 'finished',
    })
    expect(mocks.settleWorkflowExecutionUsage).toHaveBeenLastCalledWith(scope.executionId)
    expect(mocks.completeWorkflowCheckpointChild).toHaveBeenCalledTimes(3)
    expect(mocks.completeWorkflowCheckpointChild).toHaveBeenLastCalledWith({
      childExecutionId: 'child',
      input: expect.objectContaining({
        success: false,
        error,
        metadata: expect.objectContaining({ queuedExecution: trigger.data.queuedExecution }),
      }),
    })
    expect(mocks.loggingComplete).toHaveBeenCalledOnce()
    expect(mocks.executeBackgroundExecution).not.toHaveBeenCalled()
    expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
  })

  it('cancels stored paused children that have no pending queue row', async () => {
    const row = processingRow()
    mocks.readWorkflowCheckpointChildren.mockImplementation(async (id) =>
      id === row.id ? [{ id: 'paused-child', userId: 'user-1', workspaceId: 'workspace-1' }] : []
    )
    await finalizePendingExecutionFailure(row, 'Parent failed', 50)
    expect(mocks.cancelPendingWorkflowExecution).toHaveBeenCalledWith({
      pendingExecutionId: 'paused-child',
      userId: 'user-1',
      wake: false,
      descendantCancellation: true,
    })
  })

  it.each(['queued', 'paused', 'resumed'] as const)(
    'freezes a %s child before cancelling descendants that can notify it',
    async (kind) => {
      const parent = processingRow()
      const child = processingRow({ id: 'child', source: 'workflow_block' })
      const resumedChild = processingRow({
        id: 'child:resume:1',
        source: 'human_in_the_loop',
        payload: { resumeExecutionId: child.id },
      })
      const grandchild = { id: 'grandchild', userId: 'user-1' }
      const cancelled: string[] = []
      mocks.listChildPendingWorkflowExecutions.mockImplementation(async ({ executionId: id }) =>
        kind === 'queued' && id === parent.id ? [child] : []
      )
      mocks.readWorkflowCheckpointChildren.mockImplementation(async (id) => {
        if (id === parent.id) return kind !== 'queued' ? [child] : []
        if (id === child.id) return [grandchild]
        return [{ id: parent.id, userId: 'user-1' }]
      })
      mocks.cancelPendingWorkflowExecution.mockImplementation(
        async ({ pendingExecutionId, descendantCancellation }) => {
          expect(descendantCancellation).toBe(true)
          if (pendingExecutionId === grandchild.id) expect(cancelled).toContain(child.id)
          cancelled.push(pendingExecutionId)
          return {
            status: 'cancelling',
            pendingExecutionId:
              kind === 'resumed' && pendingExecutionId === child.id ? resumedChild.id : undefined,
          }
        }
      )
      await finalizePendingExecutionFailure(parent, 'Parent failed', 50)
      expect(cancelled).toEqual([child.id, grandchild.id])
    }
  )

  describe.each([false, true])('child cancellation (resumed: %s)', (resumed) => {
    it('retains the child owner until its executing task settles', async () => {
      const { parent, child, childExecutionId } = queuedChildScenario(resumed)
      let finish!: () => void
      const held = new Promise<void>((resolve) => {
        finish = resolve
      })
      mocks.executeBackgroundExecution.mockReturnValueOnce(held)
      const executing = runExecution(child.id)
      try {
        await vi.waitFor(() => expect(mocks.executeBackgroundExecution).toHaveBeenCalledOnce())
        await cancelPendingExecutionDescendants(parent.id)
        expect(mocks.cancelPendingWorkflowExecution).toHaveBeenCalledExactlyOnceWith({
          pendingExecutionId: childExecutionId,
          userId: child.userId,
          wake: false,
          descendantCancellation: true,
        })
        expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
        expect(mocks.cancelRun).not.toHaveBeenCalled()
        expect(mocks.completeWorkflowCheckpointChild).not.toHaveBeenCalled()
        expect(mocks.loggingComplete).not.toHaveBeenCalled()
      } finally {
        finish()
        await executing
      }
      expect(mocks.reconcileWorkflowCheckpointChildren).toHaveBeenCalledExactlyOnceWith(
        childExecutionId
      )
      expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledExactlyOnceWith(child, {
        wake: false,
      })
    })

    it('preserves a finished child outcome until its owner settles', async () => {
      const { parent, child, childExecutionId } = queuedChildScenario(resumed)
      mocks.cancelPendingWorkflowExecution.mockResolvedValue({
        status: 'finished',
        pendingExecutionId: child.id,
      })
      mocks.logLimit.mockResolvedValue([terminalLog()])
      const result = { success: true, output: { result: 42 } }

      await cancelPendingExecutionDescendants(parent.id)
      expect(mocks.settlePendingExecutionOwner).not.toHaveBeenCalled()
      expect(mocks.completeWorkflowCheckpointChild).not.toHaveBeenCalled()
      await finalizePendingExecutionFailure(child, 'Workflow execution was cancelled', 1_000)
      expect(mocks.settleWorkflowExecutionUsage).toHaveBeenCalledExactlyOnceWith(childExecutionId)
      expect(mocks.loggingComplete).not.toHaveBeenCalled()
      expect(mocks.completeWorkflowCheckpointChild).toHaveBeenCalledExactlyOnceWith({
        childExecutionId,
        input: expect.objectContaining(result),
      })
      expect(mocks.settlePendingExecutionOwner).toHaveBeenCalledExactlyOnceWith(child, {
        wake: false,
      })
    })
  })
})
