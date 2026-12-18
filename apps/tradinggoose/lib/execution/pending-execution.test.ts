/**
 * @vitest-environment node
 */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BillingTierRecord } from '@/lib/billing/tiers'
import type { WorkspaceBillingContext } from '@/lib/billing/workspace-billing'

const transactionMock = vi.hoisted(() => vi.fn())
const billingEnabled = vi.hoisted(() => vi.fn())
const sandboxInfo = vi.hoisted(() => vi.fn())
vi.mock('@e2b/code-interpreter', () => ({
  Sandbox: { getInfo: sandboxInfo },
  SandboxNotFoundError: class SandboxNotFoundError extends Error {},
}))
vi.mock('@/lib/system-services/runtime', () => ({
  resolveE2BServiceConfig: () => ({ apiKey: 'mock' }),
}))
const environment = vi.hoisted(() => ({ isProd: true }))
const triggerMock = vi.hoisted(() => vi.fn())
const detachedTriggerMock = vi.hoisted(() => vi.fn())
const wakeDelayMock = vi.hoisted(() => vi.fn())
const runsListMock = vi.hoisted(() => vi.fn())
const runsRetrieveMock = vi.hoisted(() => vi.fn())
const runsCancelMock = vi.hoisted(() => vi.fn())
const idempotencyCreateMock = vi.hoisted(() => vi.fn())
const deleteWhereMock = vi.fn()
const failLockedDocumentMock = vi.hoisted(() => vi.fn())
const getTriggerExecutionStateMock = vi.hoisted(() => vi.fn())
const resolveServerExecutionBillingContextMock = vi.hoisted(() => vi.fn())
let configuredTier: Partial<BillingTierRecord> | null = null
const andMock = vi.hoisted(() => vi.fn((...args) => ({ args })))
const eqMock = vi.hoisted(() => vi.fn((field, value) => ({ field, value })))
const selectLimitMock = vi.fn()
const txExecuteMock = vi.fn()
const updateReturningMock = vi.fn()
const deleteReturningMock = vi.fn()
const finalizePendingExecutionFailureMock = vi.hoisted(() => vi.fn())
const terminalizeWorkflowExecutionMock = vi.hoisted(() => vi.fn())
const cancelPendingExecutionDescendantsMock = vi.hoisted(() => vi.fn())
const readWorkflowCheckpointChildrenMock = vi.hoisted(() => vi.fn())
const authorizeWorkflowScopeMock = vi.hoisted(() => vi.fn())
const checkWorkspaceAccessMock = vi.hoisted(() => vi.fn())
const sqlMock = vi.hoisted(() =>
  vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings: [...strings],
    values,
  }))
)

const txSelectLimitMock = vi.fn()
const txSelectRowsMock = vi.fn().mockResolvedValue([])
const txWorkspaceChain = {
  where: vi.fn().mockReturnThis(),
  for: vi.fn().mockResolvedValue([]),
}
const subscriptions = {
  where: vi.fn(({ args }) => ({
    orderBy: () => {
      const referenceType = configuredTier?.ownerType
      const id = referenceType === 'organization' ? 'organization-1' : 'scope-1'
      if (args[0].value !== referenceType || args[1].value !== id) return []
      return [{ referenceType, billingTierId: configuredTier?.id, status: 'active' }]
    },
  })),
}
const tables: Record<string, unknown> = {
  'workspace.id': txWorkspaceChain,
  'subscription.id': subscriptions,
  'tier.id': { where: () => [configuredTier] },
}
const txSelectChain = {
  from: vi.fn((table) => tables[table.id] ?? txSelectChain),
  where: vi.fn().mockReturnThis(),
  orderBy: vi.fn().mockReturnThis(),
  for: vi.fn().mockReturnThis(),
  limit: txSelectLimitMock,
  execute: txSelectRowsMock,
}

const txInsertValuesMock = vi.fn()
const txInsertReturningMock = vi.fn()
const txInsertChain = {
  values: txInsertValuesMock,
  onConflictDoNothing: vi.fn().mockReturnThis(),
  returning: txInsertReturningMock,
}

const selectChain = {
  from: vi.fn((table) => tables[table.id] ?? selectChain),
  where: vi.fn().mockReturnThis(),
  orderBy: vi.fn(),
  limit: selectLimitMock,
}

const updateChain = {
  set: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  returning: updateReturningMock,
}

const deleteChain = {
  where: deleteWhereMock,
  returning: deleteReturningMock,
}

vi.mock('@/lib/environment', async (original) => ({
  ...(await original<object>()),
  get isProd() {
    return environment.isProd
  },
}))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: billingEnabled }))
vi.mock('@/lib/knowledge/documents/local-heartbeat', () => ({
  armLocalDocument: vi.fn(async () => 'local-nonce'),
  disarmLocalDocument: vi.fn(),
}))

vi.mock('@/lib/knowledge/documents/claim', async (original) => ({
  ...(await original<typeof import('@/lib/knowledge/documents/claim')>()),
  failLockedDocument: failLockedDocumentMock,
}))

vi.mock('@tradinggoose/db', () => ({
  db: {
    transaction: transactionMock,
    select: vi.fn(() => selectChain),
    update: vi.fn(() => updateChain),
    delete: vi.fn(() => deleteChain),
  },
}))

vi.mock('@tradinggoose/db/schema', () => ({
  subscription: { id: 'subscription.id' },
  systemBillingTier: { id: 'tier.id' },
  workspace: { id: 'workspace.id' },
  pendingExecution: {
    id: 'pendingExecution.id',
    billingScopeId: 'pendingExecution.billingScopeId',
    billingScopeType: 'pendingExecution.billingScopeType',
    status: 'pendingExecution.status',
    nextAttemptAt: 'pendingExecution.nextAttemptAt',
    createdAt: 'pendingExecution.createdAt',
    executionType: 'pendingExecution.executionType',
    orderingKey: 'pendingExecution.orderingKey',
    source: 'pendingExecution.source',
    userId: 'pendingExecution.userId',
    workflowId: 'pendingExecution.workflowId',
    workspaceId: 'pendingExecution.workspaceId',
    payload: 'pendingExecution.payload',
    processingStartedAt: 'pendingExecution.processingStartedAt',
    updatedAt: 'pendingExecution.updatedAt',
  },
  workflowExecutionLogs: {
    id: 'workflowExecutionLogs.id',
    executionId: 'workflowExecutionLogs.executionId',
    workflowId: 'workflowExecutionLogs.workflowId',
    workflowSummary: 'workflowExecutionLogs.workflowSummary',
    workspaceId: 'workflowExecutionLogs.workspaceId',
    executionData: 'workflowExecutionLogs.executionData',
  },
}))

vi.mock('@trigger.dev/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@trigger.dev/sdk')>()),
  task: (config: unknown) => config,
  TriggerClient: class {
    tasks = { trigger: detachedTriggerMock }
  },
  wait: { for: wakeDelayMock },
  idempotencyKeys: { create: idempotencyCreateMock },
  tasks: { trigger: triggerMock },
  runs: { cancel: runsCancelMock, list: runsListMock, retrieve: runsRetrieveMock },
  timeout: { None: 2_147_483_647 },
}))

vi.mock('drizzle-orm', () => ({
  inArray: vi.fn((field, values) => ({ field, values, operator: 'in' })),
  and: andMock,
  or: andMock,
  asc: vi.fn(),
  eq: eqMock,
  lte: vi.fn(),
  ne: vi.fn((field, value) => ({ field, value, operator: 'ne' })),
  sql: sqlMock,
}))

vi.mock('@/lib/execution/execution-concurrency-limit', async (original) => ({
  ...(await original<typeof import('@/lib/execution/execution-concurrency-limit')>()),
  resolveServerExecutionBillingContext: resolveServerExecutionBillingContextMock,
}))

vi.mock('@/lib/trigger/settings', async (original) => ({
  ...(await original<typeof import('@/lib/trigger/settings')>()),
  getTriggerExecutionState: getTriggerExecutionStateMock,
}))

vi.mock('@/lib/execution/background-execution', { spy: true })

vi.mock('@/background/pending-execution-worker', () => ({
  executePendingExecutionRun: vi.fn(),
  finalizePendingExecutionFailure: finalizePendingExecutionFailureMock,
  terminalizeWorkflowExecution: terminalizeWorkflowExecutionMock,
  cancelPendingExecutionDescendants: cancelPendingExecutionDescendantsMock,
}))
vi.mock('@/lib/auth/workflow-scope', () => ({ authorizeWorkflowScope: authorizeWorkflowScopeMock }))
vi.mock('@/lib/workflows/human-in-the-loop/service', () => ({
  readWorkflowCheckpointChildren: readWorkflowCheckpointChildrenMock,
}))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: checkWorkspaceAccessMock }))

import { ApiError } from '@trigger.dev/sdk'
import {
  cancelPendingWorkflowExecution,
  waitForPendingWorkflowExecutionDrain,
} from '@/lib/workflows/queued-execution-cancellation'
import { executePendingExecutionRun } from '@/background/pending-execution-worker'
import { dispatchBackgroundExecution } from './background-execution'
import {
  claimNextPendingExecution,
  completePendingExecution,
  dispatchNextPendingExecution,
  enqueuePendingExecution,
  finalizeCancelledPendingWorkflow,
  isWorkflowPendingExecution,
  listChildPendingWorkflowExecutions,
  type PendingExecutionClaim,
  prepareWorkflowDispatch,
  reconcileStoppedWorkflowOwner,
  recoverTriggerDocumentOwner,
  recoverTriggerDocumentOwners,
  requestCancelledWorkflowSettlement,
  settlePendingExecutionOwner,
  wakePendingExecution,
  withE2BExecution,
  withPendingWorkflowExecution,
} from './pending-execution'

const { executePendingExecution } = await vi.importActual<
  typeof import('@/background/pending-execution-worker')
>('@/background/pending-execution-worker')
const TIMEOUT_NONE = 2_147_483_647
const triggerEnabledState = { mode: 'trigger' }
const directExecutionState = { mode: 'local' }

const starterTier = {
  id: 'starter',
  ownerType: 'user' as const,
  concurrencyLimit: 1,
  displayName: 'Starter',
  workflowExecutionTimeLimitSeconds: 45,
}
const defaultTier = { ...starterTier, id: 'default', isDefault: true }
const personal = { referenceId: 'scope-1', referenceType: 'user', stripeSubscriptionId: 'sub_paid' }
const running = { id: 'processing-1', source: 'workflow_api', payload: {} }
const userBillingScope = { billingScopeId: 'scope-1', billingScopeType: 'user' }

const createPendingRow = (
  overrides: Partial<PendingExecutionClaim> = {}
): PendingExecutionClaim => {
  return {
    id: 'pending-1',
    ...userBillingScope,
    executionType: 'workflow',
    source: 'workflow_api',
    userId: 'user-1',
    workflowId: 'workflow-1',
    workspaceId: 'workspace-1',
    status: 'pending',
    nextAttemptAt: new Date(),
    processingStartedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
    payload: {
      billingContext: configuredTier && { subscription: personal, tier: { ...configuredTier } },
      ...(overrides.payload ?? { workflowId: 'workflow-1' }),
    },
  }
}

const workflowScope = {
  args: [
    {
      field: 'pendingExecution.executionType',
      values: ['workflow', 'webhook', 'schedule'],
      operator: 'in',
    },
    {
      args: [
        { field: 'pendingExecution.executionType', value: 'monitor' },
        { field: 'pendingExecution.source', value: 'monitor:portfolio' },
      ],
    },
  ],
}

const createSupervisorPayload = (row: PendingExecutionClaim, executionMaxDuration: number) => ({
  pendingExecutionId: row.id,
  billingScopeId: row.billingScopeId,
  billingScopeType: row.billingScopeType,
  executionType: row.executionType,
  source: row.source,
  executionMaxDuration,
})

const createTriggerRun = (
  status: string,
  isCompleted: boolean,
  overrides: Partial<{
    durationMs: number
    startedAt: Date
  }> = {}
) => ({
  status,
  isCompleted,
  durationMs: 1_000,
  ...overrides,
})

function expectProcessingDelete(...ids: string[]) {
  const deleted = ids.map((value) => [
    {
      args: [
        { field: 'pendingExecution.id', value },
        { field: 'pendingExecution.status', value: 'processing' },
      ],
    },
  ])
  expect(deleteWhereMock.mock.calls).toEqual(deleted)
}

function mockClaimableRow(row: PendingExecutionClaim) {
  txSelectLimitMock.mockResolvedValueOnce([row])
  updateReturningMock.mockResolvedValueOnce([
    { ...row, status: 'processing', processingStartedAt: new Date() },
  ])
}

function mockRejectedDocumentAndSuccessor() {
  const rejected = createPendingRow({
    id: 'doc',
    executionType: 'document',
    source: 'document_processing',
  })
  const next = createPendingRow({ id: 'next' })
  const error = new ApiError(422, undefined, 'Invalid job', undefined)
  triggerMock.mockRejectedValueOnce(error)
  finalizePendingExecutionFailureMock.mockResolvedValueOnce('retired')
  mockClaimableRow(rejected)
  mockClaimableRow(next)
  return error
}

beforeEach(() => {
  vi.clearAllMocks()
  txSelectLimitMock.mockReset().mockResolvedValue([])
  txSelectRowsMock.mockReset().mockResolvedValue([])
  selectLimitMock.mockReset().mockResolvedValue([])
  selectChain.orderBy.mockReset().mockResolvedValue([])
  runsListMock.mockReset().mockResolvedValue({ data: [] })
  runsRetrieveMock.mockReset()
  runsCancelMock.mockReset().mockResolvedValue(undefined)
  finalizePendingExecutionFailureMock.mockReset()
  failLockedDocumentMock.mockReset().mockResolvedValue(undefined)
  getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
  resolveServerExecutionBillingContextMock.mockResolvedValue(null)
  configuredTier = null
  environment.isProd = true
  billingEnabled.mockReset().mockResolvedValue(false)
  subscriptions.where.mockReset()
  idempotencyCreateMock.mockResolvedValue('idempotency-key')
  triggerMock.mockResolvedValue(undefined)
  txExecuteMock.mockResolvedValue(undefined)
  updateReturningMock.mockReset().mockResolvedValue([])
  deleteWhereMock.mockReturnValue(deleteChain)
  deleteReturningMock.mockResolvedValue([])
  transactionMock.mockImplementation(async (callback) =>
    callback({
      execute: txExecuteMock,
      select: vi.fn(() => txSelectChain),
      insert: vi.fn(() => txInsertChain),
      update: vi.fn(() => updateChain),
      delete: vi.fn(() => deleteChain),
    })
  )
})

describe('E2B provider capacity', () => {
  const args = {
    userId: 'user-1',
    pendingExecutionId: 'local-parent',
    workspaceId: 'workspace-1',
    timeout: 180_000,
    billingContext: {
      scopeId: 'organization-1',
      scopeType: 'organization',
      tier: { ...starterTier, concurrencyLimit: 5 },
    } as WorkspaceBillingContext,
  }
  const dispatchSandbox = (beforeRun: (id: string) => Promise<number>) => {
    checkWorkspaceAccessMock.mockResolvedValueOnce({ canWrite: true })
    return beforeRun('sandbox')
  }

  it('protects a live E2B slot and recovers capacity after a failed delete', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = {
      ...starterTier,
      ownerType: 'organization',
      workflowExecutionTimeLimitSeconds: 30,
    }
    updateReturningMock.mockResolvedValue([{ id: 'slot' }])
    const run = vi.fn(dispatchSandbox)
    const result = await withE2BExecution(args, async (beforeRun) => {
      expect(await dispatchSandbox(beforeRun)).toBe(30_000)
      const [slot] = txInsertValuesMock.mock.calls[0]
      expect(slot).toMatchObject({ billingScopeId: 'organization-1', status: 'processing' })
      txSelectRowsMock.mockResolvedValue([slot])
      await expect(withE2BExecution(args, run)).rejects.toMatchObject({ statusCode: 429 })
      expect(run).not.toHaveBeenCalled()
      const { billingScopeId, billingScopeType } = slot
      const waiting = createPendingRow({ billingScopeId, billingScopeType })
      txSelectLimitMock.mockResolvedValueOnce([waiting]).mockResolvedValueOnce([waiting])
      selectChain.orderBy.mockResolvedValueOnce([slot])
      const dispatch = await dispatchNextPendingExecution({
        billingScopeId,
        triggerState: { mode: 'trigger' },
      })
      expect(dispatch.status).toBe('capacity_blocked')
      expect(deleteWhereMock).not.toHaveBeenCalled()
      deleteReturningMock
        .mockRejectedValueOnce(new Error('delete failed'))
        .mockImplementationOnce(async () => {
          txSelectRowsMock.mockResolvedValue([])
          return [slot]
        })
      return 'completed'
    })
    expect(result).toBe('completed')
    expect(getTriggerExecutionStateMock).toHaveBeenCalledOnce()
    await expect(withE2BExecution({ ...args, timeout: 1000 }, run)).resolves.toBe(1000)
    const [[first], [next]] = txInsertValuesMock.mock.calls
    expectProcessingDelete(first.id, first.id, next.id)
    expect(runsListMock).not.toHaveBeenCalled()
    expect(triggerMock).not.toHaveBeenCalled()
  })

  it('keeps at most one renewal in flight and stops renewing on release', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = { ...starterTier, ownerType: 'organization' }
    vi.useFakeTimers()
    try {
      await withE2BExecution(args, async () => {
        updateChain.where.mockResolvedValueOnce(undefined)
        vi.advanceTimersByTime(90_000)
        expect(updateChain.set).toHaveBeenCalledExactlyOnceWith({ updatedAt: expect.any(Date) })
      })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['E2B', 'Trigger'])(
    'reclaims abandoned markers for %s while retaining live sandboxes',
    async (entry) => {
      billingEnabled.mockResolvedValue(true)
      configuredTier = starterTier
      const { SandboxNotFoundError } = await import('@e2b/code-interpreter')
      const stale = {
        ...createPendingRow({ status: 'processing', source: 'e2b', updatedAt: new Date(0) }),
        id: 'slot',
        executionType: 'function',
        payload: { sandboxId: 'sandbox' },
      }
      const waiting = createPendingRow()
      const run = vi.fn(async () => 'done')
      const admit = async () => {
        if (entry === 'E2B')
          return withE2BExecution({ ...args, billingContext: null, userId: 'scope-1' }, run)
        const result = await dispatchNextPendingExecution(userBillingScope)
        return result.status
      }
      const active = [stale]
      txSelectRowsMock.mockImplementation(async () => active)
      selectChain.orderBy.mockImplementation(async () => active)
      if (entry === 'Trigger') txSelectLimitMock.mockResolvedValue([waiting])
      if (entry === 'E2B') sandboxInfo.mockResolvedValueOnce({ state: 'running' })
      else sandboxInfo.mockRejectedValueOnce(new Error('unverified'))
      sandboxInfo.mockRejectedValueOnce(new SandboxNotFoundError('gone'))
      if (entry === 'E2B') await expect(admit()).rejects.toMatchObject({ statusCode: 429 })
      else expect(await admit()).toBe('capacity_blocked')
      expect(deleteWhereMock).not.toHaveBeenCalled()
      expect(sandboxInfo).toHaveBeenCalledWith('sandbox', { apiKey: 'mock' })
      deleteReturningMock.mockImplementationOnce(async () => active.splice(0))
      updateReturningMock.mockResolvedValueOnce([{ ...waiting, status: 'processing' }])
      expect(await admit()).toBe(entry === 'E2B' ? 'done' : 'dispatched')
      expect(active).toEqual([])
      expect(runsListMock).not.toHaveBeenCalled()
      expect(triggerMock).toHaveBeenCalledTimes(entry === 'E2B' ? 0 : 1)
      expect(run).toHaveBeenCalledTimes(entry === 'E2B' ? 1 : 0)
    }
  )

  it('reclaims an abandoned startup and prevents the retired call from starting sandbox code', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = { ...starterTier, ownerType: 'organization' }
    const runCode = vi.fn()
    await withE2BExecution(args, async (startOriginal) => {
      const [original] = txInsertValuesMock.mock.calls[0]
      original.updatedAt = new Date(0)
      txSelectRowsMock.mockResolvedValueOnce([original])
      deleteReturningMock.mockResolvedValueOnce([original])

      await withE2BExecution(args, async (startReplacement) => {
        const [replacement] = txInsertValuesMock.mock.calls[1]
        const [filter] = deleteWhereMock.mock.calls[0]
        const [owner] = filter.args
        expect(owner.args).toContainEqual({ field: 'pendingExecution.id', value: original.id })
        expect(filter.args).toContainEqual({
          field: 'pendingExecution.updatedAt',
          value: original.updatedAt,
        })
        updateReturningMock.mockImplementation(async () =>
          updateChain.where.mock.lastCall![0].args[0].value === replacement.id ? [replacement] : []
        )
        await dispatchSandbox(startReplacement).then(runCode)
        await expect(startOriginal('retired').then(runCode)).rejects.toMatchObject({
          statusCode: 429,
        })
        expect(updateChain.where).toHaveBeenLastCalledWith(owner)
      })
    })
    expect(runCode).toHaveBeenCalledExactlyOnceWith(45_000)
    expect(sandboxInfo).not.toHaveBeenCalled()
  })

  it('retires a completed owner left by both failed deletes even with a reused warm sandbox', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = { ...starterTier, ownerType: 'organization' }
    getTriggerExecutionStateMock.mockResolvedValue(directExecutionState)
    deleteReturningMock
      .mockRejectedValueOnce(new Error('db'))
      .mockRejectedValueOnce(new Error('db'))
    const run = vi.fn(async () => 'done')
    await expect(withE2BExecution(args, run)).resolves.toBe('done')
    const [slot] = txInsertValuesMock.mock.calls[0]
    const [{ payload }] = updateChain.set.mock.calls[0]
    expect(payload.strings.join('')).toContain('ownerCompletedAt')
    slot.payload = { sandboxId: 'warm', ownerCompletedAt: payload.values[1] }
    txSelectRowsMock.mockResolvedValueOnce([slot])
    deleteReturningMock.mockResolvedValueOnce([slot])
    await expect(withE2BExecution(args, run)).resolves.toBe('done')
    expect(sandboxInfo).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('does not acknowledge a blocked dispatch when its wake owner is rejected', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = starterTier
    txSelectLimitMock.mockResolvedValue([createPendingRow()])
    txSelectRowsMock.mockResolvedValue([{ ...running, source: 'e2b' }])
    const outage = new ApiError(503, undefined, 'unavailable', undefined)
    detachedTriggerMock.mockRejectedValueOnce(outage)
    await expect(dispatchNextPendingExecution(userBillingScope)).rejects.toBe(outage)
    expect(triggerMock).not.toHaveBeenCalled()
  })

  it('keeps the accepted wake when release and its detached submission both fail', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = starterTier
    const waiting = createPendingRow({
      executionType: 'schedule',
      source: 'schedule',
      userId: 'scope-1',
    })
    const outage = new ApiError(503, undefined, 'unavailable', undefined)
    idempotencyCreateMock.mockImplementation(async (key) => key)
    let release!: () => void
    let owner!: Promise<unknown>
    const run = vi.fn(async () => {
      const [slot] = txInsertValuesMock.mock.calls[0]
      txSelectLimitMock
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([waiting])
        .mockResolvedValueOnce([waiting])
      txSelectRowsMock.mockResolvedValueOnce([slot]).mockResolvedValueOnce([slot])
      selectChain.orderBy.mockResolvedValueOnce([slot])
      await expect(
        enqueuePendingExecution({ ...waiting, pendingExecutionId: waiting.id })
      ).resolves.toMatchObject({ inserted: true })
      expect(detachedTriggerMock).toHaveBeenCalledOnce()
      const [, payload] = detachedTriggerMock.mock.calls[0]
      expect(payload).toEqual({ pendingExecutionId: slot.id, ...userBillingScope })
      expect(idempotencyCreateMock).toHaveBeenCalledWith(expect.stringMatching(/:wake$/), {
        scope: 'global',
      })
      selectLimitMock.mockResolvedValueOnce([slot])
      wakeDelayMock.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          })
      )
      owner = executePendingExecution(payload)
      await vi.waitFor(() => expect(wakeDelayMock).toHaveBeenCalledOnce())
      expect(triggerMock).not.toHaveBeenCalled()
      mockClaimableRow(waiting)
      selectLimitMock.mockResolvedValueOnce([{ ...waiting, status: 'processing' }])
      triggerMock.mockRejectedValueOnce(outage).mockRejectedValueOnce(outage)
      detachedTriggerMock.mockRejectedValueOnce(outage)
      return 'completed'
    })
    await expect(
      withE2BExecution({ ...args, billingContext: null, userId: 'scope-1' }, run)
    ).resolves.toBe('completed')
    expect(triggerMock).toHaveBeenCalledTimes(2)
    expect(detachedTriggerMock.mock.calls[1]).toEqual(detachedTriggerMock.mock.calls[0])
    selectChain.orderBy.mockResolvedValueOnce([{ ...waiting, status: 'processing' }])
    release()
    await expect(owner).resolves.toMatchObject({ success: true, skipped: 'not_processing' })
    expect(triggerMock).toHaveBeenCalledTimes(3)
    expect(triggerMock.mock.calls[2][1]).toEqual(createSupervisorPayload(waiting, 45))
    expect(triggerMock.mock.calls[2]).toEqual(triggerMock.mock.calls[0])
    expect(run).toHaveBeenCalledOnce()
  })

  it('hands temporary release failures to the normal retry worker without replaying the Function', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = starterTier
    const waiting = createPendingRow()
    const run = vi.fn(async () => {
      mockClaimableRow(waiting)
      selectLimitMock.mockResolvedValueOnce([{ ...waiting, status: 'processing' }])
      const outage = new ApiError(503, undefined, 'unavailable', undefined)
      triggerMock.mockRejectedValueOnce(outage).mockRejectedValueOnce(outage)
      return 'completed'
    })
    await expect(
      withE2BExecution({ ...args, billingContext: null, userId: 'scope-1' }, run)
    ).resolves.toBe('completed')
    expect(triggerMock).toHaveBeenCalledTimes(2)
    expect(detachedTriggerMock).toHaveBeenCalledOnce()
    const [task, payload] = detachedTriggerMock.mock.calls[0]
    expect(task).toBe('pending-execution')
    expect(payload).toEqual({
      pendingExecutionId: txInsertValuesMock.mock.calls[0][0].id,
      ...userBillingScope,
    })
    getTriggerExecutionStateMock.mockRejectedValueOnce(new Error('temporary'))
    selectChain.orderBy.mockResolvedValueOnce([{ ...waiting, status: 'processing' }])
    await executePendingExecution(payload)
    expect(wakeDelayMock).toHaveBeenCalledOnce()
    expect(triggerMock).toHaveBeenCalledTimes(3)
    expect(triggerMock.mock.calls[2]).toEqual(triggerMock.mock.calls[0])
    expect(run).toHaveBeenCalledOnce()
  })

  it('borrows a processing provider parent’s slot without letting zero disable the timeout', async () => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = { ...starterTier, ownerType: 'organization' }
    txSelectRowsMock.mockResolvedValue([running])
    updateReturningMock.mockResolvedValueOnce([{ id: 'slot' }])
    await expect(
      withE2BExecution({ ...args, pendingExecutionId: running.id, timeout: 0 }, dispatchSandbox)
    ).resolves.toBe(45_000)
  })

  it.each([false, true])(
    'requires write access even without a tier (billing enabled: %s)',
    async (enabled) => {
      billingEnabled.mockResolvedValue(enabled)
      environment.isProd = !enabled
      checkWorkspaceAccessMock.mockResolvedValueOnce({ canWrite: false })
      await expect(
        withE2BExecution(args, (beforeRun) => beforeRun('sandbox'))
      ).rejects.toMatchObject({ statusCode: 403 })
      expect(txInsertValuesMock).not.toHaveBeenCalled()
    }
  )

  it('keeps disabled billing uncapped and wakes queued work after a lost delete acknowledgement', async () => {
    await expect(withE2BExecution(args, dispatchSandbox)).resolves.toBe(180_000)
    expect(txInsertValuesMock).not.toHaveBeenCalled()
    billingEnabled.mockResolvedValue(true)
    configuredTier = { ...starterTier, ownerType: 'organization' }
    const next = createPendingRow({
      billingScopeId: 'organization-1',
      billingScopeType: 'organization',
    })
    mockClaimableRow(next)
    deleteReturningMock
      .mockRejectedValueOnce(new Error('acknowledgement lost'))
      .mockResolvedValueOnce([])
    await expect(
      withE2BExecution(args, async () => {
        throw new Error('provider')
      })
    ).rejects.toThrow('provider')
    const [slot] = txInsertValuesMock.mock.calls[0]
    expectProcessingDelete(slot.id, slot.id)
    expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
      'pending-execution',
      createSupervisorPayload(next, 45),
      expect.anything()
    )
  })
})

describe('dispatchNextPendingExecution', () => {
  beforeEach(() => {
    billingEnabled.mockResolvedValue(true)
  })
  it.each([
    { executionType: 'workflow', source: 'workflow_api', maxDuration: null },
    { executionType: 'workflow', source: 'workflow_api', maxDuration: 45 },
    { executionType: 'monitor', source: 'monitor:portfolio', maxDuration: 45 },
    { executionType: 'monitor', source: 'monitor:indicator:calculation', maxDuration: 45 },
    { executionType: 'document', source: 'document_processing', maxDuration: 45 },
  ] as const)(
    'applies the restored default duration ($maxDuration) for queued $source',
    async ({ maxDuration, ...overrides }) => {
      configuredTier = { ...starterTier, workflowExecutionTimeLimitSeconds: 120 }
      const row = createPendingRow(overrides)
      configuredTier = { ...defaultTier, workflowExecutionTimeLimitSeconds: maxDuration }
      expect(isWorkflowPendingExecution(row)).toBe(
        row.executionType === 'workflow' || row.source === 'monitor:portfolio'
      )
      mockClaimableRow(row)

      await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
        status: 'dispatched',
        pendingExecutionId: 'pending-1',
      })

      const triggerKey = idempotencyCreateMock.mock.calls[0]?.[0]
      expect(triggerKey).toMatch(/^pending-execution:[a-f0-9]{64}$/)
      expect(idempotencyCreateMock).toHaveBeenCalledWith(triggerKey, { scope: 'global' })
      expect(triggerMock).toHaveBeenCalledWith(
        'pending-execution',
        createSupervisorPayload(row, maxDuration ?? TIMEOUT_NONE),
        {
          idempotencyKey: 'idempotency-key',
          tags: [triggerKey],
        }
      )
    }
  )

  it.each([true, false])(
    'retries an ambiguous admission only without a tagged run (exists=%s)',
    async (exists) => {
      configuredTier = starterTier
      const row = createPendingRow()
      mockClaimableRow(row)
      selectLimitMock.mockResolvedValueOnce([{ ...row, status: 'processing' }])
      triggerMock.mockRejectedValueOnce(new Error('Trigger admission response was lost'))
      if (exists)
        runsListMock.mockResolvedValueOnce({ data: [createTriggerRun('EXECUTING', false)] })

      await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
        status: 'dispatched',
        pendingExecutionId: row.id,
      })
      expect(triggerMock).toHaveBeenCalledTimes(exists ? 1 : 2)
      if (!exists) expect(triggerMock.mock.calls[1]).toEqual(triggerMock.mock.calls[0])
      expect(runsListMock).toHaveBeenCalledWith({
        from: row.createdAt,
        tag: idempotencyCreateMock.mock.calls[0]?.[0],
        taskIdentifier: 'pending-execution',
        limit: 1,
      })
      expect(updateChain.set).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: 'pending' })
      )
    }
  )

  it.each([directExecutionState, triggerEnabledState])(
    'does not admit workers for an empty $mode scope',
    async (mode) => {
      getTriggerExecutionStateMock.mockResolvedValue(mode)
      await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
        status: 'empty',
      })
      expect(updateReturningMock).not.toHaveBeenCalled()
      expect(idempotencyCreateMock).not.toHaveBeenCalled()
      expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
      expect(triggerMock).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    'keeps a full scope blocked and retries only missing Trigger admissions (waiting=%s)',
    async (waiting) => {
      configuredTier = starterTier
      const pending = createPendingRow()
      const processing = createPendingRow({ id: 'processing-1', status: 'processing' })
      configuredTier = { ...starterTier, workflowExecutionTimeLimitSeconds: 30 }
      txSelectLimitMock.mockResolvedValue([pending])
      txSelectRowsMock.mockResolvedValue([processing])
      selectChain.orderBy.mockResolvedValueOnce([processing])
      if (waiting)
        runsListMock.mockResolvedValueOnce({ data: [createTriggerRun('WAITING', false)] })
      await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
        status: 'capacity_blocked',
        pendingExecutionId: pending.id,
      })
      expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
      expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
      expect(updateReturningMock).not.toHaveBeenCalled()
      expect(deleteReturningMock).not.toHaveBeenCalled()
      expect(runsListMock).toHaveBeenCalledOnce()
      expect(txExecuteMock).toHaveBeenCalledTimes(2)
      if (waiting) {
        expect(triggerMock).not.toHaveBeenCalled()
        expect(idempotencyCreateMock).not.toHaveBeenCalled()
      } else {
        expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
          'pending-execution',
          createSupervisorPayload(processing, 30),
          expect.not.objectContaining({ maxDuration: expect.anything() })
        )
      }
    }
  )

  const processingChild = (id: string, parentPendingExecutionId: string) =>
    createPendingRow({
      id,
      status: 'processing',
      source: 'workflow_block',
      payload: { metadata: { parentPendingExecutionId } },
    })

  it('releases terminal capacity and retries the blocked claim once', async () => {
    configuredTier = starterTier
    const pending = createPendingRow()
    const grandparent = createPendingRow({ id: 'grandparent-1', status: 'processing' })
    const parent = processingChild('parent-1', grandparent.id)
    const borrowedChild = processingChild('child-1', parent.id)
    const processing = createPendingRow({
      id: 'processing-1',
      status: 'processing',
      processingStartedAt: new Date('2026-08-18T12:00:00.000Z'),
    })
    const active = [grandparent, parent, borrowedChild, processing]
    txSelectLimitMock.mockResolvedValueOnce([pending])
    mockClaimableRow(pending)
    txSelectRowsMock.mockResolvedValueOnce(active)
    selectLimitMock.mockResolvedValueOnce([grandparent])
    selectChain.orderBy.mockResolvedValueOnce(active)
    for (const run of [
      createTriggerRun('WAITING', false),
      createTriggerRun('WAITING', false),
      createTriggerRun('EXPIRED', true, { durationMs: 10_000 }),
      createTriggerRun('SYSTEM_FAILURE', true, { durationMs: 45_000 }),
    ])
      runsListMock.mockResolvedValueOnce({ data: [run] })

    await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
      status: 'dispatched',
      pendingExecutionId: pending.id,
    })

    expect(finalizePendingExecutionFailureMock).toHaveBeenNthCalledWith(
      1,
      borrowedChild,
      'Workflow execution expired before it started',
      10_000
    )
    expect(finalizePendingExecutionFailureMock).toHaveBeenNthCalledWith(
      2,
      processing,
      'Workflow execution stopped before it could finish',
      45_000
    )
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.id', grandparent.id)
    expect(selectChain.where).toHaveBeenCalledWith({
      args: [
        { field: 'pendingExecution.billingScopeId', value: 'scope-1' },
        { field: 'pendingExecution.status', value: 'processing' },
      ],
    })
    expect(triggerMock).toHaveBeenCalledWith(
      'pending-execution',
      createSupervisorPayload(pending, 45),
      expect.anything()
    )
  })

  it.each([true, false])(
    'retries a completed parent claim only once its last child finishes (active=%s)',
    async (active) => {
      configuredTier = starterTier
      const pending = createPendingRow()
      const parent = createPendingRow({ id: 'processing-1', status: 'processing' })
      const completed = { ...parent, payload: { ownerCompletedAt: '2026-08-18T12:00:00.000Z' } }
      txSelectLimitMock.mockResolvedValueOnce([pending]).mockResolvedValueOnce([pending])
      const capacity = [{ id: parent.id, source: parent.source, payload: {} }]
      txSelectRowsMock.mockResolvedValueOnce(capacity).mockResolvedValueOnce(active ? capacity : [])
      selectLimitMock.mockResolvedValueOnce([completed])
      selectChain.orderBy.mockResolvedValueOnce([parent])
      runsListMock.mockResolvedValueOnce({ data: [createTriggerRun('COMPLETED', true)] })
      if (active) {
        const child = processingChild('child-1', parent.id)
        selectLimitMock.mockResolvedValueOnce([completed])
        selectChain.orderBy.mockResolvedValueOnce([child]).mockResolvedValueOnce([child])
      } else {
        selectChain.orderBy.mockResolvedValueOnce([])
        deleteReturningMock.mockResolvedValueOnce([
          { billingScopeId: parent.billingScopeId, parentPendingExecutionId: null },
        ])
        updateReturningMock.mockResolvedValueOnce([
          { ...pending, status: 'processing', processingStartedAt: new Date() },
        ])
      }

      await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
        status: active ? 'capacity_blocked' : 'dispatched',
        pendingExecutionId: pending.id,
      })
      expect(deleteReturningMock).toHaveBeenCalledTimes(active ? 0 : 1)
      if (active) {
        expect(updateChain.set).toHaveBeenCalledWith(
          expect.objectContaining({ updatedAt: expect.any(Date) })
        )
        expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
      } else {
        expect(triggerMock).toHaveBeenCalledWith(
          'pending-execution',
          createSupervisorPayload(pending, 45),
          expect.anything()
        )
      }
    }
  )
})

describe('wakePendingExecution', () => {
  beforeEach(() => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = { ...starterTier, concurrencyLimit: 2 }
  })

  it('fills every available concurrency slot before stopping at the tier gate', async () => {
    const first = createPendingRow({ id: 'pending-1' })
    const second = createPendingRow({ id: 'pending-2' })
    const blocked = createPendingRow({ id: 'pending-3' })
    mockClaimableRow(first)
    mockClaimableRow(second)
    txSelectLimitMock.mockResolvedValueOnce([blocked])
    txSelectRowsMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([first, second])

    await wakePendingExecution(userBillingScope)

    expect(triggerMock).toHaveBeenCalledTimes(2)
    expect(triggerMock.mock.calls.map((call) => call[1])).toEqual([
      createSupervisorPayload(first, 45),
      createSupervisorPayload(second, 45),
    ])
    expect(updateReturningMock).toHaveBeenCalledTimes(2)
    expect(getTriggerExecutionStateMock).toHaveBeenCalledOnce()
  })

  it('continues the bounded wake after permanent document rejection before reporting the error', async () => {
    const error = mockRejectedDocumentAndSuccessor()
    await expect(wakePendingExecution(userBillingScope)).rejects.toBe(error)
    expect(triggerMock.mock.calls.map((call) => call[1].pendingExecutionId)).toEqual([
      'doc',
      'next',
    ])
    expect(finalizePendingExecutionFailureMock.mock.invocationCallOrder[0]).toBeLessThan(
      triggerMock.mock.invocationCallOrder[1]
    )
  })

  it('returns a pre-admission claim to the queue and propagates the wake failure', async () => {
    const row = createPendingRow()
    const error = new Error('Trigger wake failed')
    mockClaimableRow(row)
    idempotencyCreateMock.mockRejectedValueOnce(error)

    await expect(wakePendingExecution(userBillingScope)).rejects.toThrow(error.message)

    expect(updateChain.set).toHaveBeenCalledWith({
      status: 'pending',
      processingStartedAt: null,
      updatedAt: expect.any(Date),
    })
  })
})

describe('processing-row reconciliation', () => {
  it.each([false, true])('heartbeat-forced cancellation (dispatch fails: %s)', async (fails) => {
    const { createBackgroundExecutionTask } = await import('@/background/execution-job')
    const task = createBackgroundExecutionTask('workflow') as any
    billingEnabled.mockResolvedValue(true)
    configuredTier = { ...starterTier, workflowExecutionTimeLimitSeconds: null }
    const row = createPendingRow({
      status: 'processing',
      payload: { cancelRequestedAt: new Date().toISOString() },
    })
    const active = mockDrainingOwner(row)
    const next = createPendingRow({ id: 'successor' })
    updateChain.set.mockImplementationOnce(({ payload }) => ({
      where: async (scope: ReturnType<typeof andMock>) => {
        expect(scope.args).toEqual([
          { field: 'pendingExecution.id', value: row.id },
          { field: 'pendingExecution.status', value: 'processing' },
          workflowScope,
          { field: 'pendingExecution.billingScopeId', value: row.billingScopeId },
          { field: 'pendingExecution.billingScopeType', value: row.billingScopeType },
        ])
        expect(payload.strings.join('')).toContain("'{drainedWorkflowRuns}'")
        const [, , runId, durationMs] = payload.values
        await Promise.resolve()
        row.payload.drainedWorkflowRuns = { [runId]: durationMs }
      },
    }))
    const dispatchError = new Error('Settlement dispatch failed')
    let receiptAtDispatch: unknown
    if (fails) {
      detachedTriggerMock.mockImplementationOnce(async () => {
        receiptAtDispatch = row.payload.drainedWorkflowRuns
        throw dispatchError
      })
    }
    // Trigger returns this closed root even when it finalized the cancellation on heartbeat expiry.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        if (url.pathname.endsWith('/result')) return Response.json(exitResult('TASK_RUN_CANCELLED'))
        if (url.pathname.endsWith('/trace'))
          return Response.json({ trace: { rootSpan: { id: 'root', runId: cancelledChild.id } } })
        expect(url.pathname).toBe(`/api/v1/runs/${cancelledChild.id}/events`)
        return Response.json({
          events: [
            { spanId: 'root', runId: cancelledChild.id, isPartial: false, isCancelled: true },
          ],
        })
      })
    )
    runsListMock.mockResolvedValue({ data: [startedSupervisor] })
    runsRetrieveMock.mockResolvedValue({
      relatedRuns: {
        children: [{ ...cancelledChild, startedAt: new Date(), finishedAt: new Date() }],
      },
    })
    let disconnect!: (error: Error) => void
    let release!: () => void
    const closed = new Promise<never>((_, reject) => {
      disconnect = reject
    })
    const effect = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const transaction = transactionMock.getMockImplementation()!
    transactionMock.mockImplementationOnce((callback) =>
      Promise.race([transaction(callback), closed])
    )
    const reported = vi.fn()
    const runPromise = withPendingWorkflowExecution(row.id, effect)
    const cancellation = task.onCancel({
      payload: {
        pendingExecutionId: row.id,
        ...userBillingScope,
      },
      ctx: { run: { id: cancelledChild.id }, attempt: { startedAt: new Date(Date.now() - 2000) } },
      runPromise,
    })
    const hook = fails ? expect(cancellation).rejects.toBe(dispatchError) : cancellation
    const run = runPromise.catch(reported)
    await vi.waitFor(() => expect(effect).toHaveBeenCalledOnce())
    const error = new Error('Lock connection closed')
    disconnect(error)
    txExecuteMock.mockResolvedValue([{ acquired: true }])
    const target = {
      pendingExecutionId: row.id,
      userId: row.userId,
      workflowId: row.workflowId!,
      workspaceId: row.workspaceId!,
    }
    const acknowledged = vi.fn()
    const stop = waitForPendingWorkflowExecutionDrain(
      target,
      { status: 'cancelling', pendingExecutionId: row.id },
      AbortSignal.timeout(4000)
    ).then(acknowledged)
    try {
      await vi.waitFor(() => expect(runsRetrieveMock).toHaveBeenCalled())
      expect(reported).not.toHaveBeenCalled()
      expect(updateChain.set).not.toHaveBeenCalled()
      expect(detachedTriggerMock).not.toHaveBeenCalled()
      expect(acknowledged).not.toHaveBeenCalled()
      expect(active).toEqual([row])
      txSelectLimitMock.mockResolvedValueOnce([next]).mockResolvedValueOnce([next])
      txSelectRowsMock.mockImplementation(async () => active)
      selectChain.orderBy.mockResolvedValueOnce([...active])
      await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
        status: 'capacity_blocked',
        pendingExecutionId: next.id,
      })
      expect(triggerMock).not.toHaveBeenCalled()
    } finally {
      mockClaimableRow(next)
      release()
      await Promise.all([run, hook, stop])
    }
    expect(reported).toHaveBeenCalledExactlyOnceWith(error)
    if (fails) {
      const [first, retry] = detachedTriggerMock.mock.calls
      expect(receiptAtDispatch).toEqual({
        [cancelledChild.id]: first[1].cancelledWorkflowDurationMs,
      })
      expect(retry).toEqual(first)
    }
    expect(detachedTriggerMock).toHaveBeenCalledTimes(fails ? 2 : 1)
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledOnce()
    expect(acknowledged).toHaveBeenCalledOnce()
    expect(active).toHaveLength(0)
    expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
      'pending-execution',
      createSupervisorPayload(next, TIMEOUT_NONE),
      expect.anything()
    )
  })

  const startedSupervisor = {
    ...createTriggerRun('CANCELED', true, { startedAt: new Date(), durationMs: 0 }),
    id: 'supervisor-for-stopped-job',
  }
  const cancelledChild = {
    ...createTriggerRun('CANCELED', true, { durationMs: 0 }),
    id: 'workload',
    taskIdentifier: 'workflow-execution',
    triggerFunction: 'triggerAndWait',
  }

  const exitedChild = { ...cancelledChild, status: 'SYSTEM_FAILURE', startedAt: new Date() }
  it('keeps an earlier possible submission fenced when a retry stops before dispatch', async () => {
    const row = createPendingRow({
      status: 'processing',
      payload: { firstWorkflowDispatchAttempt: 'supervisor:1' },
    })
    const owner = { pendingExecutionId: row.id, ...userBillingScope }
    updateReturningMock.mockResolvedValueOnce([row]).mockResolvedValueOnce([])
    await expect(prepareWorkflowDispatch(owner, 'supervisor:2')).resolves.toEqual(row)
    const { payload } = updateChain.set.mock.calls[0][0]
    expect(payload.strings.join('?')).toContain(
      "jsonb_build_object('firstWorkflowDispatchAttempt', ?::text) || ?"
    )
    expect(payload.values).toEqual(['supervisor:2', 'pendingExecution.payload'])
    await requestCancelledWorkflowSettlement(row.id, owner, 0, 'supervisor', 'supervisor:2')
    const [scope, guard] = updateChain.where.mock.lastCall![0].args
    expect(scope).toEqual(updateChain.where.mock.calls[0][0])
    expect(guard.strings.join('?')).toMatch(
      /firstWorkflowDispatchAttempt' is null\s+or .*firstWorkflowDispatchAttempt' = \?/
    )
    expect(guard.values).toEqual([
      'pendingExecution.payload',
      'pendingExecution.payload',
      'supervisor:2',
    ])
    expect(detachedTriggerMock).not.toHaveBeenCalled()
  })
  it('retries settlement for an acknowledged supervisor with an empty child list', async () => {
    const row = createPendingRow({
      status: 'processing',
      payload: { cancelRequestedAt: new Date().toISOString() },
    })
    const active = mockDrainingOwner(row)
    const next = createPendingRow({ id: 'successor' })
    updateChain.set.mockImplementationOnce(({ payload }) => ({
      where: () => ({
        returning: async () => {
          const [, , id, duration] = payload.values
          row.payload.drainedWorkflowRuns = { [id]: duration }
          return [{ id: row.id }]
        },
      }),
    }))
    detachedTriggerMock.mockRejectedValueOnce(new Error('Settlement dispatch failed'))
    await expect(
      requestCancelledWorkflowSettlement(
        row.id,
        row,
        17,
        startedSupervisor.id,
        `${startedSupervisor.id}:1`
      )
    ).rejects.toThrow('Settlement dispatch failed')
    expect(active).toHaveLength(1)
    txExecuteMock.mockResolvedValue([{ acquired: true }])
    runsListMock.mockResolvedValue({ data: [startedSupervisor] })
    runsRetrieveMock.mockResolvedValue({ relatedRuns: { children: [] } })
    mockClaimableRow(next)
    await waitForPendingWorkflowExecutionDrain(
      {
        pendingExecutionId: row.id,
        userId: row.userId,
        workflowId: row.workflowId!,
        workspaceId: row.workspaceId!,
      },
      { status: 'cancelling', pendingExecutionId: row.id },
      AbortSignal.timeout(4000)
    )
    expect(detachedTriggerMock).toHaveBeenCalledTimes(2)
    expect(detachedTriggerMock.mock.calls[1]).toEqual(detachedTriggerMock.mock.calls[0])
    expect(detachedTriggerMock).toHaveBeenLastCalledWith(
      'pending-execution',
      {
        pendingExecutionId: row.id,
        ...userBillingScope,
        cancelledWorkflowDurationMs: 17,
      },
      expect.anything()
    )
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledExactlyOnceWith(
      row,
      'Workflow execution was cancelled',
      17
    )
    expect(active).toHaveLength(0)
    expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
      'pending-execution',
      createSupervisorPayload(next, TIMEOUT_NONE),
      expect.anything()
    )
  })
  const workloadIdentity = { id: exitedChild.id, taskIdentifier: exitedChild.taskIdentifier }
  const returnedWorkload = {
    ...workloadIdentity,
    status: 'COMPLETED',
    output: { success: true, pendingExecutionId: 'pending-1' },
  }
  const exitResult = (code = 'TASK_PROCESS_SIGTERM', message?: string) => ({
    ...workloadIdentity,
    ok: false,
    error: { type: 'INTERNAL_ERROR', code, message },
  })
  const failedWorkload = {
    ...workloadIdentity,
    ok: false,
    error: { type: 'BUILT_IN_ERROR', name: 'Error', message: 'Workflow block failed' },
  }

  const nonzeroExit = exitResult(
    'TASK_PROCESS_EXITED_WITH_NON_ZERO_CODE',
    'Process exited with code 1 after signal null.'
  )
  const abortedExit = exitResult(
    'TASK_PROCESS_EXITED_WITH_NON_ZERO_CODE',
    'Process exited with code -1 after signal SIGABRT.'
  )

  function mockWorkloadResult(result: object | null = exitResult()) {
    const read = vi.fn(async (url: URL) => {
      expect(url.pathname).toBe(`/api/v1/runs/${exitedChild.id}/result`)
      return result ? Response.json(result) : new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', read)
    return read
  }

  function deliverSettlement() {
    detachedTriggerMock.mockImplementation(async (_task, payload) =>
      finalizeCancelledPendingWorkflow(
        payload.pendingExecutionId,
        payload.cancelledWorkflowDurationMs
      )
    )
  }

  function mockDrainingOwner(row: PendingExecutionClaim) {
    const active = [row]
    detachedTriggerMock.mockImplementation((_task, payload) => executePendingExecution(payload))
    selectLimitMock.mockImplementation(async () => active)
    selectChain.where.mockImplementation((filter) =>
      filter.args?.[1]?.args?.[0]?.field === 'pendingExecution.id'
        ? Promise.resolve(
            active.map(({ id, billingScopeType }) => ({ id, billingScopeType, cancelling: true }))
          )
        : selectChain
    )
    updateReturningMock.mockResolvedValueOnce([row])
    finalizePendingExecutionFailureMock.mockImplementationOnce((owner) =>
      settlePendingExecutionOwner(owner, { wake: false })
    )
    deleteReturningMock.mockImplementationOnce(async () => active.splice(0))
    readWorkflowCheckpointChildrenMock.mockResolvedValue([])
    return active
  }

  beforeEach(() => {
    detachedTriggerMock.mockReset().mockResolvedValue({ id: 'settlement' })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    selectChain.where.mockReturnThis()
  })

  it.each(
    (
      [
        ['worker returned', 'COMPLETED', returnedWorkload, true],
        [
          'worker threw a string',
          'FAILED',
          { ...failedWorkload, error: { type: 'STRING_ERROR', raw: 'failed' } },
          true,
        ],
        [
          'worker threw an object',
          'FAILED',
          { ...failedWorkload, error: { type: 'CUSTOM_ERROR', raw: '{}' } },
          true,
        ],
        ['crash without a confirmed exit', 'CRASHED', failedWorkload, false],
        [
          'completed without a worker acknowledgement',
          'COMPLETED',
          { ...returnedWorkload, output: undefined },
          false,
        ],
        [
          'worker returned for another owner',
          'COMPLETED',
          { ...returnedWorkload, output: { success: true, pendingExecutionId: 'another-owner' } },
          false,
        ],
        [
          'process exited after its grace period',
          'SYSTEM_FAILURE',
          exitResult('GRACEFUL_EXIT_TIMEOUT'),
          true,
        ],
        [
          'process exited with status 137',
          'CRASHED',
          exitResult('TASK_PROCESS_MAYBE_OOM_KILLED'),
          true,
        ],
        ['process exited with status 1', 'CRASHED', nonzeroExit, true],
        ['process aborted with SIGABRT', 'CRASHED', abortedExit, true],
        [
          'disconnected without an observed exit',
          'CRASHED',
          exitResult(
            'TASK_PROCESS_EXITED_WITH_NON_ZERO_CODE',
            'Process exited with code -1 after signal null.'
          ),
          false,
        ],
        [
          'unknown process status and signal',
          'CRASHED',
          exitResult(
            'TASK_PROCESS_EXITED_WITH_NON_ZERO_CODE',
            'Process exited with code -1 after signal undefined.'
          ),
          false,
        ],
        ['heartbeat classified as OOM', 'CRASHED', exitResult('TASK_PROCESS_OOM_KILLED'), false],
        [
          'disconnected process channel',
          'CRASHED',
          exitResult('TASK_PROCESS_EXITED_WITH_NON_ZERO_CODE'),
          false,
        ],
        ['missing result', 'SYSTEM_FAILURE', null, false],
        ['different workload', 'SYSTEM_FAILURE', { ...exitResult(), id: 'another-run' }, false],
        [
          'different task',
          'SYSTEM_FAILURE',
          { ...exitResult(), taskIdentifier: 'another-task' },
          false,
        ],
      ] as const
    ).flatMap(([label, status, result, settled]) =>
      ['workflow', 'schedule', 'webhook', 'monitor'].map(
        (executionType) => [label, status, result, settled, executionType] as const
      )
    )
  )(
    'O2 checks the started workload receipt for %s (%s, %j, settled=%s, task=%s)',
    async (_case, status, original, settled, kind) => {
      const executionType = kind as PendingExecutionClaim['executionType']
      const result = original && {
        ...original,
        taskIdentifier:
          original.taskIdentifier === 'workflow-execution'
            ? `${executionType}-execution`
            : original.taskIdentifier,
      }
      const row = createPendingRow({
        executionType,
        source: executionType === 'monitor' ? 'monitor:portfolio' : executionType,
        status: 'processing',
        payload: { cancelRequestedAt: new Date().toISOString() },
      })
      selectChain.orderBy.mockResolvedValueOnce([row])
      runsListMock.mockResolvedValueOnce({ data: [startedSupervisor] })
      runsRetrieveMock.mockResolvedValueOnce({
        relatedRuns: {
          children: [{ ...exitedChild, status, taskIdentifier: `${executionType}-execution` }],
        },
      })
      const read = mockWorkloadResult(result)
      if (status === 'COMPLETED') runsRetrieveMock.mockResolvedValueOnce(result)
      await dispatchNextPendingExecution(userBillingScope)
      if (status === 'COMPLETED') expect(runsRetrieveMock).toHaveBeenLastCalledWith(exitedChild.id)
      else expect(read).toHaveBeenCalledOnce()
      expect(detachedTriggerMock).toHaveBeenCalledTimes(settled ? 1 : 0)
      expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
      expect(deleteWhereMock).not.toHaveBeenCalled()
    }
  )

  const cancellation = {
    pendingExecutionId: 'retired',
    ...userBillingScope,
    cancelledWorkflowDurationMs: 17,
  }
  it('keeps the queue blocked until cancellation drains and deletes the owner', async () => {
    txExecuteMock.mockResolvedValueOnce([{ acquired: false }])
    await expect(executePendingExecution(cancellation)).rejects.toThrow('still draining')
    const owner = completedOwner(cancellation.pendingExecutionId)
    txExecuteMock.mockResolvedValueOnce([{ acquired: true }])
    updateReturningMock.mockResolvedValueOnce([owner])
    deleteReturningMock.mockRejectedValueOnce(new Error('delete failed'))
    selectLimitMock.mockResolvedValueOnce([owner])
    await expect(executePendingExecution(cancellation)).rejects.toThrow('delete failed')
    expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
  })

  it('retries the scope wake after marker retirement and dispatches the queued successor without another admission', async () => {
    const { createBackgroundExecutionTask } = await import('@/background/execution-job')
    const task = createBackgroundExecutionTask('workflow') as any
    const payload = { pendingExecutionId: 'retired', ...userBillingScope }
    txExecuteMock.mockResolvedValue([{ acquired: true }])
    await task.onCancel({
      payload,
      ctx: { run: { id: cancelledChild.id }, attempt: { startedAt: new Date() } },
      runPromise: Promise.reject(new Error('first wake failed after retirement')),
    })
    expect(detachedTriggerMock).toHaveBeenCalledOnce()
    const [taskId, settlement, options] = detachedTriggerMock.mock.calls[0]
    expect(taskId).toBe('pending-execution')
    expect(settlement).toEqual({
      ...payload,
      cancelledWorkflowDurationMs: expect.any(Number),
    })
    expect(options).toEqual({
      idempotencyKey: expect.stringMatching(/^pending-execution:[a-f0-9]{64}:cancel$/),
    })
    updateReturningMock.mockResolvedValueOnce([])
    const next = createPendingRow({ id: 'next' })
    mockClaimableRow(next)
    getTriggerExecutionStateMock.mockRejectedValueOnce(new Error('scope wake failed'))
    await executePendingExecution(settlement)
    expect(deleteWhereMock).not.toHaveBeenCalled()
    expect(wakeDelayMock).toHaveBeenCalledOnce()
    expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
      'pending-execution',
      createSupervisorPayload(next, TIMEOUT_NONE),
      expect.anything()
    )
    expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
  })

  const stages = [
    ['before supervisor startup', undefined, undefined],
    ['before child startup', cancelledChild, undefined],
    ['after forced child termination', exitedChild, undefined],
    ['after the child reported an error', { ...exitedChild, status: 'FAILED' }, undefined],
    ['after process exit status 1', { ...exitedChild, status: 'CRASHED' }, nonzeroExit],
    ['after process SIGABRT', { ...exitedChild, status: 'CRASHED' }, abortedExit],
  ] as const
  it.each(
    stages.flatMap((stage) =>
      (['workflow', 'schedule', 'webhook', 'monitor'] as const).map(
        (kind) => [...stage, kind] as const
      )
    )
  )(
    'O2 releases a stopped slot %s (%j, %j, task=%s)',
    async (_stage, originalChild, originalReceipt, executionType) => {
      const taskIdentifier = `${executionType}-execution`
      const child = originalChild && { ...originalChild, taskIdentifier }
      const receipt = originalReceipt && { ...originalReceipt, taskIdentifier }
      const stopped = createPendingRow({
        id: 'stopped',
        executionType,
        source: executionType === 'monitor' ? 'monitor:portfolio' : executionType,
        status: 'processing',
        processingStartedAt: new Date(),
        payload:
          child?.status === 'SYSTEM_FAILURE' ? {} : { cancelRequestedAt: new Date().toISOString() },
      })
      const active = [stopped]
      deliverSettlement()
      txExecuteMock.mockResolvedValue([{ acquired: true }])
      billingEnabled.mockResolvedValue(true)
      configuredTier = { ...starterTier, workflowExecutionTimeLimitSeconds: null }
      const next = createPendingRow()
      txSelectLimitMock.mockResolvedValue([next])
      txSelectRowsMock.mockImplementation(async () => active)
      selectChain.orderBy.mockResolvedValueOnce(active)
      runsListMock.mockResolvedValue({
        data: [child ? startedSupervisor : createTriggerRun('CANCELED', true, { durationMs: 0 })],
      })
      finalizePendingExecutionFailureMock.mockImplementationOnce((row) =>
        settlePendingExecutionOwner(row, { wake: false })
      )
      deleteReturningMock.mockImplementationOnce(async () => active.splice(0))

      if (child) {
        let workerAlive = true
        if (child.startedAt) {
          selectLimitMock.mockImplementation(async () => active)
          mockWorkloadResult(
            receipt ?? {
              ...(child.status === 'FAILED' ? failedWorkload : exitResult()),
              taskIdentifier,
            }
          )
          txExecuteMock.mockImplementation(async (query) => {
            if (query.strings.join('').includes('pg_try_advisory_xact_lock')) {
              expect(
                query.values.flatMap((value: { values?: unknown[] }) => value?.values ?? value)
              ).toContain(stopped.id)
              return [{ acquired: !workerAlive }]
            }
          })
        }
        runsRetrieveMock.mockResolvedValueOnce({
          relatedRuns: {
            children: [
              { ...child, status: child.startedAt ? 'EXECUTING' : 'QUEUED', isCompleted: false },
            ],
          },
        })
        await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
          status: 'capacity_blocked',
          pendingExecutionId: next.id,
        })
        expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
        expect(deleteWhereMock).not.toHaveBeenCalled()
        if (child.startedAt) {
          stopped.payload.cancelRequestedAt = new Date().toISOString()
        }
        workerAlive = false
        selectChain.orderBy.mockResolvedValueOnce(active)
        runsRetrieveMock.mockResolvedValueOnce({ relatedRuns: { children: [child] } })
      }
      updateReturningMock.mockResolvedValueOnce([stopped])
      mockClaimableRow(next)
      await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
        status: 'dispatched',
        pendingExecutionId: next.id,
      })
      expect(finalizePendingExecutionFailureMock).toHaveBeenCalledExactlyOnceWith(
        stopped,
        'Workflow execution was cancelled',
        0
      )
      expectProcessingDelete(stopped.id)
      expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
        'pending-execution',
        createSupervisorPayload(next, TIMEOUT_NONE),
        expect.anything()
      )
      expect(runsRetrieveMock.mock.calls).toEqual(
        child ? [[startedSupervisor.id], [startedSupervisor.id]] : []
      )
      selectChain.where.mockResolvedValueOnce(active)
      readWorkflowCheckpointChildrenMock.mockResolvedValueOnce([])
      await waitForPendingWorkflowExecutionDrain(
        {
          pendingExecutionId: stopped.id,
          userId: stopped.userId,
          descendantCancellation: executionType !== 'workflow',
          workspaceId: stopped.workspaceId!,
          workflowId: stopped.workflowId!,
        },
        { status: 'cancelling', pendingExecutionId: stopped.id },
        AbortSignal.timeout(2000)
      )
    }
  )

  it.each(['workflow', 'schedule', 'webhook', 'monitor'] as const)(
    'O2 recovers a terminated %s from an outstanding Stop without another admission',
    async (executionType) => {
      const row = createPendingRow({
        executionType,
        source: executionType === 'monitor' ? 'monitor:portfolio' : executionType,
        status: 'processing',
        payload: { cancelRequestedAt: new Date().toISOString() },
      })
      const active = mockDrainingOwner(row)
      let release!: () => void
      let terminate!: (error: Error) => void
      const held = new Promise<void>((resolve, reject) => {
        release = resolve
        terminate = reject
      })
      let workerKey: unknown
      let workerExited = false
      const taskIdentifier = `${executionType}-execution`
      const receipt = mockWorkloadResult({ ...exitResult(), taskIdentifier })
      const stoppedChild = { ...exitedChild, taskIdentifier }
      const tryLock = vi.fn((key) => {
        expect(key).toEqual(workerKey)
        return [{ acquired: workerExited }]
      })
      txExecuteMock.mockImplementation(async ({ strings, values }) => {
        const statement = strings.join('')
        if (statement.includes('pg_advisory_xact_lock_shared')) workerKey = values[0]
        if (statement.includes('pg_try_advisory_xact_lock')) return tryLock(values[0])
      })
      const workload = withPendingWorkflowExecution(row.id, () => held).finally(() => {
        workerExited = true
      })
      await vi.waitFor(() =>
        expect(workerKey).toMatchObject({ values: [expect.any(Number), row.id] })
      )
      runsListMock
        .mockResolvedValueOnce({ data: [] })
        .mockResolvedValue({ data: [startedSupervisor] })
      runsRetrieveMock.mockImplementation(async () => ({
        relatedRuns: {
          children: [
            workerExited
              ? stoppedChild
              : { ...stoppedChild, status: 'EXECUTING', isCompleted: false },
          ],
        },
      }))
      const acknowledged = vi.fn()
      const controller = new AbortController()
      let stop: Promise<unknown> | undefined
      try {
        stop = waitForPendingWorkflowExecutionDrain(
          {
            pendingExecutionId: row.id,
            userId: row.userId,
            descendantCancellation: executionType !== 'workflow',
            workspaceId: row.workspaceId!,
            workflowId: row.workflowId!,
          },
          { status: 'cancelling', pendingExecutionId: row.id },
          controller.signal
        ).then(acknowledged)
        void stop.catch(() => undefined)
        await vi.waitFor(() => expect(runsRetrieveMock).toHaveBeenCalled(), { timeout: 2000 })
        expect(receipt).not.toHaveBeenCalled()
        expect(tryLock).not.toHaveBeenCalled()
        expect(acknowledged).not.toHaveBeenCalled()
        expect(updateChain.set).not.toHaveBeenCalled()
        expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
        expect(triggerMock).not.toHaveBeenCalled()
        terminate(new Error('worker terminated'))
        await expect(workload).rejects.toThrow('worker terminated')
        await stop
        expect(receipt).toHaveBeenCalledOnce()
        expect(tryLock).toHaveBeenCalledOnce()
        expect(acknowledged).toHaveBeenCalledOnce()
        expect(updateChain.where).toHaveBeenCalledWith({
          args: [
            { field: 'pendingExecution.id', value: row.id },
            { field: 'pendingExecution.status', value: 'processing' },
            workflowScope,
            { field: 'pendingExecution.billingScopeType', value: 'local', operator: 'ne' },
          ],
        })
        expect(finalizePendingExecutionFailureMock).toHaveBeenCalledExactlyOnceWith(
          row,
          'Workflow execution was cancelled',
          0
        )
        expect(active).toHaveLength(0)
        expect(triggerMock).not.toHaveBeenCalled()
      } finally {
        controller.abort()
        release()
        await stop?.catch(() => undefined)
      }
    }
  )

  it('releases a completed parent when its stopped workflow-block child was forcibly terminated', async () => {
    mockWorkloadResult()
    deliverSettlement()
    const cancelled = { cancelRequestedAt: new Date().toISOString() }
    const parent = createPendingRow({
      status: 'processing',
      payload: { ...cancelled, ownerCompletedAt: new Date().toISOString() },
    })
    const child = createPendingRow({
      id: 'child',
      source: 'workflow_block',
      status: 'processing',
      payload: { ...cancelled, metadata: { parentPendingExecutionId: parent.id } },
    })
    selectLimitMock
      .mockResolvedValueOnce([parent])
      .mockResolvedValueOnce([child])
      .mockResolvedValueOnce([parent])
    selectChain.orderBy.mockResolvedValueOnce([child])
    runsListMock
      .mockResolvedValueOnce({ data: [createTriggerRun('COMPLETED', true)] })
      .mockResolvedValueOnce({ data: [startedSupervisor] })
    runsRetrieveMock.mockResolvedValueOnce({
      relatedRuns: { children: [exitedChild] },
    })
    txExecuteMock.mockResolvedValueOnce([{ acquired: true }])
    updateReturningMock.mockResolvedValueOnce([child])
    deleteReturningMock
      .mockResolvedValueOnce([{ parentPendingExecutionId: parent.id }])
      .mockResolvedValueOnce([])
    finalizePendingExecutionFailureMock.mockImplementationOnce((owner) =>
      settlePendingExecutionOwner(owner, { wake: false })
    )
    await reconcileStoppedWorkflowOwner(parent.id, AbortSignal.timeout(2000))
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledExactlyOnceWith(
      child,
      'Workflow execution was cancelled',
      0
    )
    expectProcessingDelete(child.id, parent.id)
    expect(triggerMock).not.toHaveBeenCalled()
  })

  it('keeps Stop retryable when Trigger discovery outlasts its deadline', async () => {
    const row = createPendingRow({
      status: 'processing',
      payload: { cancelRequestedAt: new Date().toISOString() },
    })
    selectChain.where.mockResolvedValueOnce([
      { id: row.id, billingScopeType: row.billingScopeType, cancelling: true },
    ])
    selectLimitMock.mockResolvedValueOnce([row])
    let finishDiscovery!: (page: { data: (typeof startedSupervisor)[] }) => void
    runsListMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finishDiscovery = resolve
      })
    )
    const controller = new AbortController()
    const stop = waitForPendingWorkflowExecutionDrain(
      {
        pendingExecutionId: row.id,
        userId: row.userId,
        workflowId: row.workflowId!,
        workspaceId: row.workspaceId!,
      },
      { status: 'cancelling', pendingExecutionId: row.id },
      controller.signal
    )
    await vi.waitFor(() => expect(runsListMock).toHaveBeenCalledOnce())
    controller.abort(new Error('Stop deadline'))
    await expect(stop).rejects.toThrow('Stop deadline')
    finishDiscovery({ data: [startedSupervisor] })
    await Promise.resolve()
    expect(runsRetrieveMock).not.toHaveBeenCalled()
    expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
    expect(updateChain.set).not.toHaveBeenCalled()
    expect(triggerMock).not.toHaveBeenCalled()
  })

  it.each([
    { state: 'executing', run: createTriggerRun('EXECUTING', false) },
    {
      state: 'awaiting worker acknowledgement',
      run: startedSupervisor,
      children: [
        { ...cancelledChild, startedAt: new Date() },
        { ...cancelledChild, id: 'started-workload', startedAt: new Date() },
      ],
    },
    { state: 'awaiting child discovery', run: startedSupervisor, children: [] },
    {
      state: 'only unrelated child runs are visible',
      run: startedSupervisor,
      children: [
        { ...cancelledChild, taskIdentifier: 'another-task' },
        { ...cancelledChild, triggerFunction: 'trigger' },
      ],
    },
    { state: 'awaiting admission', run: undefined },
  ])('retains a cancelling owner while $state', async ({ run, children }) => {
    const cancelled = createPendingRow({
      id: 'cancelled-1',
      status: 'processing',
      processingStartedAt: new Date(),
      payload: {
        cancelRequestedAt: '2026-08-23T12:00:00.000Z',
        drainedWorkflowRuns: { [cancelledChild.id]: 800 },
      },
    })
    selectChain.orderBy.mockResolvedValueOnce([cancelled])
    runsListMock.mockResolvedValueOnce({ data: run ? [run] : [] })
    if (children) runsRetrieveMock.mockResolvedValueOnce({ relatedRuns: { children } })

    await expect(dispatchNextPendingExecution(userBillingScope)).resolves.toEqual({
      status: 'empty',
    })

    expect(runsListMock).toHaveBeenCalledWith({
      from: cancelled.createdAt,
      tag: expect.stringMatching(/^pending-execution:[a-f0-9]{64}$/),
      taskIdentifier: 'pending-execution',
      limit: 1,
    })
    expect(runsCancelMock).not.toHaveBeenCalled()
    expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
    expect(deleteReturningMock).not.toHaveBeenCalled()
    if (run) expect(triggerMock).not.toHaveBeenCalled()
    else
      expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
        'pending-execution',
        createSupervisorPayload(cancelled, TIMEOUT_NONE),
        { idempotencyKey: 'idempotency-key', tags: [idempotencyCreateMock.mock.calls[0][0]] }
      )

    const completed = {
      ...cancelled,
      payload: { ...cancelled.payload, ownerCompletedAt: new Date().toISOString() },
    }
    selectChain.orderBy.mockResolvedValueOnce([completed])
    if (run?.status === 'CANCELED') {
      deliverSettlement()
      txExecuteMock.mockResolvedValue([{ acquired: true }])
      updateReturningMock.mockResolvedValueOnce([completed])
    }
    runsListMock.mockResolvedValueOnce({ data: run ? [run] : [] })
    await dispatchNextPendingExecution(userBillingScope)
    expectProcessingDelete(cancelled.id)
    expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
  })
})

describe('enqueuePendingExecution', () => {
  const workflowAdmission = {
    executionType: 'workflow' as const,
    pendingExecutionId: 'pending-local-1',
    workflowId: 'workflow-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
    source: 'workflow_api',
    payload: { executionId: 'pending-local-1' },
    afterInsert: vi.fn(),
  }
  const checkpointAdmission = {
    executionType: 'workflow' as const,
    pendingExecutionId: 'execution:resume:1',
    userId: 'original-user',
    source: 'human_in_the_loop',
    payload: {},
  }

  beforeEach(() => {
    getTriggerExecutionStateMock.mockResolvedValue(directExecutionState)
    txInsertValuesMock.mockReturnValue(txInsertChain)
    txInsertReturningMock.mockResolvedValue([{ id: 'inserted' }])
  })

  it('commits a checkpoint-only admission without inserting or dispatching work', async () => {
    const beforeEnqueue = vi.fn(async () => false)
    const result = await enqueuePendingExecution({
      ...checkpointAdmission,
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
      beforeEnqueue,
    })
    expect(result.inserted).toBe(false)
    expect(beforeEnqueue).toHaveBeenCalledOnce()
    expect(txWorkspaceChain.for).toHaveBeenCalledWith('key share', { of: { id: 'workspace.id' } })
    expect(txWorkspaceChain.for).toHaveBeenCalledBefore(beforeEnqueue)
    expect(beforeEnqueue).toHaveBeenCalledWith(expect.objectContaining({ execute: txExecuteMock }))
    expect(txInsertValuesMock).not.toHaveBeenCalled()
    expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
    expect(triggerMock).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'reserves backlog admission only for a trusted checkpoint continuation: %s',
    async (continuation) => {
      getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
      resolveServerExecutionBillingContextMock.mockResolvedValueOnce({
        scopeId: 'scope-1',
        scopeType: 'user',
        tier: { maxPendingAgeSeconds: null, maxPendingCount: 0 },
      })
      if (!continuation) {
        txSelectChain.where
          .mockReturnValueOnce(txSelectChain)
          .mockReturnValueOnce(txSelectChain)
          .mockResolvedValueOnce([{ count: 0 }])
      }
      const beforeEnqueue = vi.fn(async () => true)
      const admission = enqueuePendingExecution({
        ...checkpointAdmission,
        workflowId: 'workflow-1',
        userId: 'user-1',
        payload: { continuation: true },
        ...(continuation ? { continuation: true } : {}),
        beforeEnqueue,
      })
      if (continuation) {
        await expect(admission).resolves.toMatchObject({ inserted: true })
        expect(txInsertValuesMock).toHaveBeenCalled()
      } else {
        await expect(admission).rejects.toThrow('Pending execution backlog is full')
        expect(txInsertValuesMock).not.toHaveBeenCalled()
      }
      expect(beforeEnqueue).toHaveBeenCalledOnce()
      expect(transactionMock.mock.settledResults[0]).toMatchObject({
        type: continuation ? 'fulfilled' : 'rejected',
      })
      expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
    }
  )

  it.each(['absent', 'expired', 'failed'])(
    'prunes aged requests without dropping workflow continuations (document cleanup=%s)',
    async (cleanup) => {
      getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
      resolveServerExecutionBillingContextMock.mockResolvedValueOnce({
        scopeId: 'scope-1',
        scopeType: 'user',
        tier: { maxPendingAgeSeconds: 60, maxPendingCount: null },
      })
      const expired = createPendingRow({
        executionType: 'document',
        source: 'document_processing',
        createdAt: new Date(Date.now() - 120_000),
      })
      if (cleanup !== 'absent') txSelectRowsMock.mockResolvedValueOnce([expired])
      const error = new Error('Expired document cleanup failed')
      if (cleanup === 'failed') failLockedDocumentMock.mockRejectedValueOnce(error)
      const admission = enqueuePendingExecution({
        ...workflowAdmission,
        workspaceId: cleanup === 'absent' ? undefined : workflowAdmission.workspaceId,
      })
      if (cleanup === 'failed') {
        await expect(admission).rejects.toBe(error)
        expect(txInsertValuesMock).not.toHaveBeenCalled()
      } else {
        await expect(admission).resolves.toMatchObject({ inserted: true })
        expect(deleteWhereMock).toHaveBeenCalledWith(
          expect.objectContaining({
            args: expect.arrayContaining([
              { field: 'pendingExecution.billingScopeId', value: 'scope-1' },
              { field: 'pendingExecution.status', value: 'pending' },
              { field: 'pendingExecution.source', value: 'human_in_the_loop', operator: 'ne' },
              { field: 'pendingExecution.executionType', value: 'document', operator: 'ne' },
            ]),
          })
        )
        const { lte } = await import('drizzle-orm')
        expect(lte).toHaveBeenCalledWith('pendingExecution.createdAt', expect.any(Date))
        expect(txInsertValuesMock).toHaveBeenCalledWith(
          expect.objectContaining({ source: 'workflow_api' })
        )
      }
      if (cleanup === 'absent') return expect(failLockedDocumentMock).not.toHaveBeenCalled()
      expect(failLockedDocumentMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ execute: txExecuteMock }),
        expired,
        'Document processing expired before it started'
      )
      expect(txSelectChain.for).toHaveBeenCalledWith('update')
      expect(txWorkspaceChain.for).toHaveBeenCalledBefore(failLockedDocumentMock)
      if (cleanup === 'expired')
        expect(failLockedDocumentMock).toHaveBeenCalledBefore(txInsertValuesMock)
    }
  )

  it('does not enqueue when checkpoint validation fails inside admission', async () => {
    const beforeEnqueue = vi.fn(async () => {
      throw new Error('Stale checkpoint')
    })
    await expect(
      enqueuePendingExecution({
        ...checkpointAdmission,
        beforeEnqueue,
      })
    ).rejects.toThrow('Stale checkpoint')
    expect(txInsertValuesMock).not.toHaveBeenCalled()
    expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
  })

  it.each(['log', 'insert conflict'])(
    'validates a local checkpoint without relaunching existing work on %s',
    async (duplicate) => {
      if (duplicate === 'log') txSelectLimitMock.mockResolvedValueOnce([{ id: 'existing-log' }])
      else txInsertReturningMock.mockResolvedValueOnce([])
      const beforeEnqueue = vi.fn(async () => true)
      const result = await enqueuePendingExecution({
        ...checkpointAdmission,
        continuation: true,
        beforeEnqueue,
      })
      expect(result.inserted).toBe(false)
      expect(beforeEnqueue).toHaveBeenCalledBefore(txSelectLimitMock)
      expect(txSelectLimitMock).toHaveBeenCalledOnce()
      expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
    }
  )

  it.each([directExecutionState, triggerEnabledState])(
    'rolls back the $mode admission when its receipt fails after insertion',
    async (triggerState) => {
      getTriggerExecutionStateMock.mockResolvedValue(triggerState)
      const afterInsert = vi.fn(async () => {
        expect(txInsertValuesMock).toHaveBeenCalledOnce()
        throw new Error('Receipt rejected')
      })
      await expect(
        enqueuePendingExecution({
          executionType: 'workflow',
          pendingExecutionId: 'native-execution',
          userId: 'user-1',
          source: 'workflow_queue',
          payload: {},
          afterInsert,
        })
      ).rejects.toThrow('Receipt rejected')
      expect(afterInsert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ execute: txExecuteMock })
      )
      expect(transactionMock.mock.settledResults[0]?.type).toBe('rejected')
      expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
      expect(triggerMock).not.toHaveBeenCalled()
    }
  )

  describe.each([
    { ...workflowAdmission, payload: { ...workflowAdmission.payload, stream: true } },
    {
      executionType: 'document' as const,
      pendingExecutionId: 'document-local-1',
      workspaceId: 'workspace-1',
      userId: 'user-1',
      source: 'document_processing',
      payload: { documentId: 'document-1', knowledgeBaseId: 'knowledge-1' },
      afterInsert: vi.fn(),
    },
  ])('$executionType', (job) => {
    beforeEach(() => {
      billingEnabled.mockResolvedValue(true)
    })
    const { pendingExecutionId, executionType, userId } = job
    const tier = {
      ...starterTier,
      ownerType: 'organization' as const,
      concurrencyLimit: 4,
      workflowExecutionTimeLimitSeconds: 120,
      workflowExecutionMultiplier: '2',
    }
    const team = {
      scopeId: executionType === 'document' ? `organization-1:${userId}` : 'organization-1',
      scopeType: executionType === 'document' ? 'organization_member' : 'organization',
      billingOwner: { type: 'organization', organizationId: 'organization-1' },
      actorUserId: userId,
      subscription: {
        referenceType: 'organization',
        billingTierId: tier.id,
        referenceId: 'organization-1',
        stripeCustomerId: 'cus-1',
        stripeSubscriptionId: 'sub-1',
        periodStart: new Date('2026-01-01'),
        tier,
      },
      billingUserId: userId,
      rates: { workflowExecutionChargeUsd: 0.25, functionExecutionChargeUsd: 0.01 },
      tier,
    }

    it.each([true, false])('runs locally without tier limits (billing=%s)', async (enabled) => {
      const nonce = executionType === 'document' ? 'local-nonce' : undefined
      const billingContext = enabled
        ? { ...team, tier: { ...tier, maxPendingCount: 0, maxPendingAgeSeconds: 1 } }
        : null
      resolveServerExecutionBillingContextMock.mockResolvedValueOnce(billingContext)
      txSelectRowsMock.mockResolvedValue([running])
      expect(await enqueuePendingExecution(job)).toEqual({ pendingExecutionId, inserted: true })
      await vi.waitFor(() =>
        expect(executePendingExecutionRun).toHaveBeenCalledExactlyOnceWith(
          { pendingExecutionId, executionType },
          undefined,
          nonce
        )
      )
      expect(triggerMock).not.toHaveBeenCalled()
      expect(idempotencyCreateMock).not.toHaveBeenCalled()
      expect(txSelectRowsMock).not.toHaveBeenCalled()
      expect(subscriptions.where).not.toHaveBeenCalled()
      expect(txSelectChain.from).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pendingExecution.id' })
      )
      expect(transactionMock).toHaveBeenCalledOnce()
      expect(job.afterInsert).toHaveBeenCalledOnce()
      expect(txExecuteMock).toHaveBeenCalledOnce()
      expect(txInsertValuesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: pendingExecutionId,
          billingScopeId: 'workspace-1',
          billingScopeType: 'local',
          status: 'processing',
          processingStartedAt: expect.any(Date),
          payload: {
            ...job.payload,
            billingContext,
            ...(nonce && { localDocumentNonce: nonce }),
          },
        })
      )
      expect(resolveServerExecutionBillingContextMock).toHaveBeenCalledOnce()
    })

    it('uses the new team limits and original quote after a plan change', async () => {
      getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
      resolveServerExecutionBillingContextMock.mockResolvedValueOnce(team)
      expect(await enqueuePendingExecution(job)).toEqual({ pendingExecutionId, inserted: true })
      expect(job.afterInsert).toHaveBeenCalledOnce()
      expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
      const row = structuredClone(txInsertValuesMock.mock.calls[0][0])
      expect(row).toMatchObject({
        id: pendingExecutionId,
        billingScopeId: team.scopeId,
        billingScopeType: team.scopeType,
      })
      configuredTier = {
        ...tier,
        id: 'smaller',
        concurrencyLimit: 1,
        workflowExecutionTimeLimitSeconds: 30,
        workflowExecutionMultiplier: '3',
      }
      txSelectLimitMock.mockResolvedValueOnce([row])
      txSelectRowsMock.mockResolvedValue([running])
      expect(await claimNextPendingExecution(row.billingScopeId)).toEqual({
        status: 'capacity_blocked',
        pendingExecutionId,
      })
      expect(updateReturningMock).not.toHaveBeenCalled()
      expect(txSelectChain.from).toHaveBeenCalledWith({ id: 'subscription.id' })
      expect(selectChain.from).not.toHaveBeenCalledWith({ id: 'subscription.id' })

      configuredTier = { ...configuredTier, id: 'larger', concurrencyLimit: 2 }
      mockClaimableRow(row)
      await dispatchNextPendingExecution(row)
      expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
        'pending-execution',
        createSupervisorPayload(row, 30),
        expect.anything()
      )
      expect(resolveServerExecutionBillingContextMock).toHaveBeenCalledOnce()
      expect(row.payload.billingContext).toEqual(team)
    })

    const row = createPendingRow({
      id: pendingExecutionId,
      executionType,
      source: job.source,
      billingScopeId: team.scopeId,
      billingScopeType: team.scopeType,
      payload: { billingContext: team },
    })

    it.each(['unentitled', 'at capacity', 'after claim'])(
      'keeps the saved quote without tier limits when billing is disabled (%s)',
      async (state) => {
        getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
        if (state !== 'unentitled') configuredTier = { ...tier, concurrencyLimit: 1 }
        if (state === 'at capacity') txSelectRowsMock.mockResolvedValue([running])
        billingEnabled.mockResolvedValue(false)
        if (state === 'after claim') billingEnabled.mockResolvedValueOnce(true)
        mockClaimableRow(row)
        await dispatchNextPendingExecution(row)
        expect(triggerMock.mock.calls.map(([, payload]) => payload)).toEqual([
          createSupervisorPayload(row, TIMEOUT_NONE),
        ])
        expect(billingEnabled).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ execute: txExecuteMock })
        )
        expect(subscriptions.where).toHaveBeenCalledTimes(state === 'after claim' ? 1 : 0)
      }
    )

    if (executionType === 'workflow') {
      it.each([true, false])(
        'rejects a resume without current entitlement (billed at admission=%s)',
        async (billed) => {
          getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
          await expect(
            enqueuePendingExecution({
              ...checkpointAdmission,
              userId,
              continuation: true,
              billingContext: billed
                ? (row.payload.billingContext as WorkspaceBillingContext)
                : null,
            })
          ).rejects.toThrow('No active subscription')
          expect(txInsertValuesMock).not.toHaveBeenCalled()
        }
      )
    }

    it.each(['claim', 'dispatch'])('rejects missing team entitlement at %s', async (stage) => {
      getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
      if (stage === 'dispatch') {
        configuredTier = tier
        idempotencyCreateMock.mockImplementationOnce(() => {
          configuredTier = null
          return 'idempotency-key'
        })
        mockClaimableRow(row)
      } else txSelectLimitMock.mockResolvedValueOnce([row])
      await expect(dispatchNextPendingExecution(row)).rejects.toThrow('No active subscription')
      expect(triggerMock).not.toHaveBeenCalled()
    })
  })

  it.each([
    ['running', []],
    ['completed', [{ id: 'log-1' }]],
  ])('does not relaunch a %s local workflow', async (_state, existingLogs) => {
    txSelectLimitMock.mockResolvedValueOnce(existingLogs)
    if (!existingLogs.length) txInsertReturningMock.mockResolvedValueOnce([])

    const result = await enqueuePendingExecution(workflowAdmission)

    expect(result).toEqual({ pendingExecutionId: 'pending-local-1', inserted: false })
    expect(workflowAdmission.afterInsert).not.toHaveBeenCalled()
    expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
    expect(txInsertValuesMock).toHaveBeenCalledTimes(existingLogs.length ? 0 : 1)
    expect(resolveServerExecutionBillingContextMock).toHaveBeenCalledOnce()
  })

  it('reports a permanent document admission rejection after waking its successor', async () => {
    getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
    txSelectLimitMock.mockResolvedValueOnce([])
    const error = mockRejectedDocumentAndSuccessor()
    await expect(
      enqueuePendingExecution({
        pendingExecutionId: 'doc',
        executionType: 'document',
        source: 'document_processing',
        userId: 'user-1',
        payload: {},
      })
    ).rejects.toBe(error)
    expect(triggerMock.mock.calls.map((call) => call[1].pendingExecutionId)).toEqual([
      'doc',
      'next',
    ])
  })

  it.each([false, true])(
    'uses provider limits outside production only with a subscription (%s)',
    async (subscribed) => {
      environment.isProd = false
      billingEnabled.mockResolvedValue(true)
      getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
      configuredTier = subscribed ? starterTier : null
      await enqueuePendingExecution({
        ...checkpointAdmission,
        userId: 'scope-1',
        continuation: true,
        billingContext: null,
      })
      const row = txInsertValuesMock.mock.calls[0][0]
      mockClaimableRow(row)
      await wakePendingExecution(row)
      expect(triggerMock.mock.calls.map(([, payload]) => payload)).toEqual([
        createSupervisorPayload(row, subscribed ? 45 : TIMEOUT_NONE),
      ])
    }
  )

  it('applies current provider limits after a billing-disabled admission without rebilling', async () => {
    getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
    billingEnabled.mockResolvedValue(false)
    await enqueuePendingExecution({ ...workflowAdmission, userId: 'scope-1' })
    const row = txInsertValuesMock.mock.calls[0][0]
    expect(row).toMatchObject({ ...userBillingScope, payload: { billingContext: null } })
    expect(subscriptions.where).not.toHaveBeenCalled()

    billingEnabled.mockResolvedValue(true)
    mockClaimableRow(row)
    await expect(dispatchNextPendingExecution(row)).rejects.toThrow('No active subscription')
    configuredTier = starterTier
    txSelectLimitMock.mockResolvedValueOnce([row])
    txSelectRowsMock.mockResolvedValueOnce([running])
    expect(await claimNextPendingExecution('scope-1')).toMatchObject({ status: 'capacity_blocked' })

    txSelectLimitMock.mockResolvedValueOnce([row])
    idempotencyCreateMock.mockImplementationOnce(() => {
      configuredTier = { ...starterTier, workflowExecutionTimeLimitSeconds: 30 }
      return 'idempotency-key'
    })
    await wakePendingExecution(row)
    expect(triggerMock.mock.calls.map(([, payload]) => payload)).toEqual([
      createSupervisorPayload(row, 30),
    ])
    expect(row.payload.billingContext).toBeNull()
  })

  it('wakes a duplicate pending execution through the normal scope drain', async () => {
    getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
    const processing = createPendingRow({ id: 'pending-local-1', status: 'processing' })
    txSelectLimitMock.mockResolvedValueOnce([{ id: 'pending-local-1' }])
    selectLimitMock.mockResolvedValueOnce([processing])
    selectChain.orderBy.mockResolvedValueOnce([processing])

    const result = await enqueuePendingExecution({ ...workflowAdmission, userId: 'scope-1' })

    expect(result).toEqual({
      pendingExecutionId: 'pending-local-1',
      inserted: false,
    })
    expect(triggerMock).toHaveBeenCalledWith(
      'pending-execution',
      createSupervisorPayload(processing, TIMEOUT_NONE),
      expect.anything()
    )
    expect(workflowAdmission.afterInsert).not.toHaveBeenCalled()
  })

  it('returns duplicate workflow execution ids that already have a durable log', async () => {
    getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
    txSelectLimitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'log-1' }])

    const result = await enqueuePendingExecution({
      ...workflowAdmission,
      pendingExecutionId: 'execution-1',
      payload: { executionId: 'execution-1' },
    })

    expect(result).toEqual({
      pendingExecutionId: 'execution-1',
      inserted: false,
    })
    expect(txInsertValuesMock).not.toHaveBeenCalled()
    expect(workflowAdmission.afterInsert).not.toHaveBeenCalled()
    expect(triggerMock).not.toHaveBeenCalled()
  })

  it('dispatches the exact active ordering row when the same ordering key is enqueued', async () => {
    getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
    txSelectLimitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'pending-existing' }])
    const existing = createPendingRow({
      id: 'pending-existing',
      executionType: 'schedule',
      source: 'schedule',
      billingScopeId: 'user-1',
    })
    mockClaimableRow(existing)

    const result = await enqueuePendingExecution({
      executionType: 'schedule',
      pendingExecutionId: 'pending-schedule-1',
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
      userId: 'user-1',
      source: 'schedule',
      orderingKey: 'schedule:schedule-1',
      payload: {
        executionId: 'pending-schedule-1',
      },
    })

    expect(result).toEqual({
      pendingExecutionId: 'pending-schedule-1',
      inserted: false,
    })
    expect(txInsertValuesMock).not.toHaveBeenCalled()
    const triggerKey = idempotencyCreateMock.mock.calls[0]?.[0]
    expect(triggerMock).toHaveBeenCalledWith(
      'pending-execution',
      createSupervisorPayload(existing, TIMEOUT_NONE),
      {
        idempotencyKey: 'idempotency-key',
        tags: [triggerKey],
      }
    )
  })

  it.each([
    ['bad request', new ApiError(400, undefined, 'Bad request', undefined), 'permanent'],
    ['unauthorized', new ApiError(401, undefined, 'Unauthorized', undefined), 'permanent'],
    ['forbidden', new ApiError(403, undefined, 'Forbidden', undefined), 'permanent'],
    ['not found', new ApiError(404, undefined, 'Not found', undefined), 'permanent'],
    ['unprocessable', new ApiError(422, undefined, 'Unprocessable', undefined), 'permanent'],
    ['ambiguous', new Error('Trigger unavailable'), 'ambiguous'],
    ['timed out', new ApiError(408, undefined, 'Request timed out', undefined), 'retryable'],
    ['conflicted', new ApiError(409, undefined, 'Request conflicted', undefined), 'retryable'],
    ['rate-limited', new ApiError(429, undefined, 'Too many requests', undefined), 'reset'],
    ['server-failed', new ApiError(500, undefined, 'Server failed', undefined), 'retryable'],
  ])('applies the %s admission failure policy', async (_, error, policy) => {
    getTriggerExecutionStateMock.mockResolvedValue(triggerEnabledState)
    triggerMock.mockRejectedValue(error)
    if (error instanceof ApiError && error.status === 400)
      finalizePendingExecutionFailureMock.mockRejectedValueOnce(
        new Error('Failure finalization failed')
      )
    txSelectLimitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    const claimed = createPendingRow({ id: 'pending-a', billingScopeId: 'user-1' })
    mockClaimableRow(claimed)
    if (policy === 'ambiguous' || policy === 'retryable') {
      selectLimitMock.mockResolvedValueOnce([{ ...claimed, status: 'processing' }])
    }

    const beforeEnqueue = vi.fn(async () => true)
    const admission = enqueuePendingExecution({
      ...workflowAdmission,
      pendingExecutionId: 'pending-b',
      payload: { executionId: 'pending-b' },
      beforeEnqueue,
    })

    if (policy === 'permanent') {
      await expect(admission).rejects.toBe(error)
      expect(finalizePendingExecutionFailureMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: claimed.id, status: 'processing' }),
        error.message,
        expect.any(Number)
      )
    } else {
      await expect(admission).rejects.toMatchObject(
        error instanceof ApiError
          ? {
              name: 'TriggerExecutionUnavailableError',
              message: 'Trigger.dev rejected execution admission. Retry the request.',
            }
          : { message: error.message }
      )
      expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
    }

    expect(beforeEnqueue).toHaveBeenCalledOnce()
    // Dispatch errors follow a committed admission; its receipt must remain committed too.
    expect(transactionMock.mock.settledResults[0]).toMatchObject({ type: 'fulfilled' })
    expect(txInsertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ id: 'pending-b' }))
    expect(triggerMock).toHaveBeenCalledTimes(policy === 'permanent' || policy === 'reset' ? 1 : 2)
    if (policy === 'reset') {
      expect(updateChain.set).toHaveBeenCalledWith({
        status: 'pending',
        processingStartedAt: null,
        updatedAt: expect.any(Date),
      })
    } else {
      expect(updateChain.set).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: 'pending' })
      )
    }
  })
})

describe('claimNextPendingExecution', () => {
  const pendingRow = createPendingRow({
    payload: { billingContext: { subscription: personal, tier: starterTier } },
  })
  const orphan = {
    ...pendingRow,
    id: 'orphan-child',
    source: 'workflow_block',
    payload: { ...pendingRow.payload, metadata: { parentPendingExecutionId: 'missing-parent' } },
    createdAt: new Date(0),
  }
  beforeEach(() => {
    billingEnabled.mockResolvedValue(true)
    configuredTier = starterTier
  })

  it.each(['workflow', 'document'] as const)(
    'holds queued %s jobs at capacity until a plan upgrade',
    async (executionType) => {
      const row = createPendingRow({ executionType, source: executionType })
      txSelectRowsMock.mockResolvedValue([running])
      txSelectLimitMock.mockResolvedValueOnce([row])
      expect(await claimNextPendingExecution('scope-1')).toEqual({
        status: 'capacity_blocked',
        pendingExecutionId: row.id,
      })
      expect(updateReturningMock).not.toHaveBeenCalled()
      configuredTier = { ...starterTier, id: 'larger', concurrencyLimit: 2 }
      mockClaimableRow(row)
      expect(await claimNextPendingExecution('scope-1')).toMatchObject({
        status: 'claimed',
        row: { id: row.id, executionType, status: 'processing' },
      })
    }
  )

  it.each(['parent-1', 'parent-1:resume:2'])(
    'prioritizes and claims a child under capacity marker %s at concurrency one',
    async (parentPendingExecutionId) => {
      const childRow = {
        ...pendingRow,
        id: 'runnable-child',
        source: 'workflow_block',
        payload: {
          ...pendingRow.payload,
          metadata: { parentExecutionId: 'parent-1', parentPendingExecutionId },
        },
        createdAt: new Date(1),
      }
      let activeParentWasPrioritized = false
      txSelectChain.orderBy.mockImplementationOnce((priority: { strings?: string[] }) => {
        activeParentWasPrioritized =
          priority.strings?.join('').includes("->>'parentPendingExecutionId'") ?? false
        return txSelectChain
      })
      txSelectLimitMock.mockImplementationOnce(async () => [
        activeParentWasPrioritized ? childRow : orphan,
      ])
      txSelectRowsMock.mockResolvedValueOnce([
        { id: parentPendingExecutionId, source: 'workflow_api', payload: {} },
      ])
      updateReturningMock.mockResolvedValueOnce([
        { ...childRow, status: 'processing', processingStartedAt: new Date() },
      ])
      expect(await claimNextPendingExecution('scope-1')).toMatchObject({
        status: 'claimed',
        row: { id: childRow.id, source: childRow.source, status: 'processing' },
      })
      expect(
        sqlMock.mock.calls.some(([strings]) =>
          strings.join('').includes('parent_pending_execution')
        )
      ).toBe(true)
    }
  )

  it.each([{ parentPendingExecutionId: 'missing-parent' }, { parentExecutionId: 'processing-1' }])(
    'requires the same-scope active queue parent to borrow capacity: %j',
    async (metadata) => {
      txSelectLimitMock.mockResolvedValueOnce([
        { ...orphan, id: 'child-1', payload: { ...pendingRow.payload, metadata } },
      ])
      txSelectRowsMock.mockResolvedValueOnce([running])
      await expect(claimNextPendingExecution('scope-1')).resolves.toEqual({
        status: 'capacity_blocked',
        pendingExecutionId: 'child-1',
      })
      expect(updateReturningMock).not.toHaveBeenCalled()
      expect(sqlMock.mock.calls.some(([strings]) => strings.join('').includes('case when'))).toBe(
        true
      )
    }
  )

  it('counts an already-processing child whose parent row is absent', async () => {
    txSelectLimitMock.mockResolvedValueOnce([pendingRow])
    txSelectRowsMock.mockResolvedValueOnce([orphan])
    await expect(claimNextPendingExecution('scope-1')).resolves.toEqual({
      status: 'capacity_blocked',
      pendingExecutionId: 'pending-1',
    })
    expect(updateReturningMock).not.toHaveBeenCalled()
  })
})

describe('listChildPendingWorkflowExecutions', () => {
  it.each([
    [{ executionId: 'parent' }, 'parentExecutionId', 'parent'],
    [{ pendingExecutionId: 'parent:resume:2' }, 'parentPendingExecutionId', 'parent:resume:2'],
  ] as const)(
    'queries only the explicitly selected parent identity %j',
    async (parent, key, id) => {
      sqlMock.mockClear()
      selectChain.orderBy.mockResolvedValueOnce([])
      await expect(listChildPendingWorkflowExecutions(parent)).resolves.toEqual([])
      expect(sqlMock).toHaveBeenCalledWith(expect.anything(), 'pendingExecution.payload', key, id)
    }
  )
})

function completedOwner(id: string) {
  return createPendingRow({ id, status: 'processing', payload: { ownerCompletedAt: 'done' } })
}

describe('completePendingExecution', () => {
  beforeEach(() => {
    deleteReturningMock.mockResolvedValue([{ billingScopeId: 'scope-1' }])
  })

  it('releases the processing row without admitting work from an empty billing scope', async () => {
    await completePendingExecution({ pendingExecutionId: 'pending-1' })

    expect(deleteReturningMock).toHaveBeenCalledWith({
      billingScopeId: 'pendingExecution.billingScopeId',
      billingScopeType: 'pendingExecution.billingScopeType',
      parentPendingExecutionId: expect.anything(),
    })
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.billingScopeId', 'scope-1')
    expect(idempotencyCreateMock).not.toHaveBeenCalled()
    expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
    expect(triggerMock).not.toHaveBeenCalled()
  })

  it('can settle reconciliation without recursively waking the billing scope', async () => {
    await completePendingExecution({ pendingExecutionId: 'pending-1', wake: false })

    expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
    expect(transactionMock).not.toHaveBeenCalled()
  })

  it.each(['parent-1', 'parent-1:resume:2'])(
    'releases capacity owner %s and its ancestor after the last nested child is removed',
    async (parentPendingExecutionId) => {
      for (const id of [parentPendingExecutionId, 'grandparent-1', null]) {
        deleteReturningMock.mockResolvedValueOnce([
          { billingScopeId: 'scope-1', parentPendingExecutionId: id },
        ])
        if (id) selectLimitMock.mockResolvedValueOnce([completedOwner(id)])
      }
      await completePendingExecution({ pendingExecutionId: 'child-1', wake: false })

      expectProcessingDelete('child-1', parentPendingExecutionId, 'grandparent-1')
      expect(
        sqlMock.mock.calls.some(
          ([, ...values]) =>
            values.includes('parentPendingExecutionId') && values.includes(parentPendingExecutionId)
        )
      ).toBe(true)
      expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
    }
  )
})

describe('settlePendingExecutionOwner', () => {
  beforeEach(() => {
    getTriggerExecutionStateMock.mockResolvedValue(directExecutionState)
  })

  it('atomically marks an owner that still has a child', async () => {
    selectChain.orderBy.mockResolvedValueOnce([createPendingRow({ id: 'child-1' })])

    await settlePendingExecutionOwner(
      createPendingRow({
        status: 'processing',
        payload: { cancelRequestedAt: '2026-01-01T00:00:00.000Z' },
      }),
      {}
    )

    expect(sqlMock.mock.calls[1]?.[0].join('')).toContain("jsonb_build_object('ownerCompletedAt'")
    expect(sqlMock.mock.calls[1]?.[1]).toBe('pendingExecution.payload')
    expect(updateChain.set).toHaveBeenCalledWith(
      expect.objectContaining({ payload: sqlMock.mock.results[1]?.value })
    )
    expect(deleteReturningMock).not.toHaveBeenCalled()
  })

  it('completes an owner directly when it has no children', async () => {
    await settlePendingExecutionOwner(createPendingRow({ status: 'processing' }), {})

    expect(updateChain.set).not.toHaveBeenCalled()
    expect(deleteReturningMock).toHaveBeenCalledOnce()
  })

  it('removes the owner when its last child finished before the marker was written', async () => {
    selectChain.orderBy
      .mockResolvedValueOnce([createPendingRow({ id: 'child-1' })])
      .mockResolvedValueOnce([])
    selectLimitMock.mockResolvedValueOnce([completedOwner('parent-1')])
    deleteReturningMock.mockResolvedValueOnce([
      { billingScopeId: 'scope-1', parentPendingExecutionId: null },
    ])
    await settlePendingExecutionOwner(
      createPendingRow({ id: 'parent-1', status: 'processing' }),
      {}
    )
    expect(deleteReturningMock).toHaveBeenCalledOnce()
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.id', 'parent-1')
  })
})

describe('cancelPendingWorkflowExecution', () => {
  const pausedCancellation = { pendingExecutionId: 'paused-1', userId: 'user-1' }
  const scopedCancellation = { ...pausedCancellation, workflowId: 'workflow-1' }
  const resumeRow = (status: PendingExecutionClaim['status'] = 'pending') =>
    createPendingRow({
      id: 'paused-1:resume:1',
      source: 'human_in_the_loop',
      status,
      payload: { resumeExecutionId: 'paused-1' },
    })
  const processingOwner = (resumed: boolean) =>
    resumed
      ? resumeRow('processing')
      : createPendingRow({ id: 'paused-1', status: 'processing', payload: {} })
  it('holds parent Stop across a timeout and retry until the resumed child owner retires', async () => {
    const target = { ...scopedCancellation, workspaceId: 'workspace-1' }
    const child = {
      id: 'paused-child',
      userId: target.userId,
      workflowId: 'child-workflow',
      workspaceId: 'child-workspace',
    }
    const owner = createPendingRow({
      id: 'paused-child:resume:1',
      userId: child.userId,
      workflowId: child.workflowId,
      workspaceId: child.workspaceId,
      status: 'processing',
      source: 'human_in_the_loop',
      payload: { resumeExecutionId: child.id },
    })
    let retired = false
    let ended = false
    let childReads = 0
    const childLog = {
      id: 'child-log',
      executionId: child.id,
      workflowId: child.workflowId,
      workspaceId: child.workspaceId,
      endedAt: null,
      executionData: { checkpoint: { activeJobId: owner.id } },
    }
    const parentLog = checkpoint()
    selectLimitMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([parentLog])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([childLog])
    txSelectLimitMock.mockResolvedValueOnce([parentLog]).mockResolvedValueOnce([childLog])
    updateReturningMock.mockResolvedValueOnce([owner])
    readWorkflowCheckpointChildrenMock.mockImplementation(async (id, includeFinished) =>
      id === target.pendingExecutionId && (!ended || includeFinished)
        ? [{ ...child, endedAt: ended ? new Date() : null }]
        : []
    )
    const originalWhere = selectChain.where.getMockImplementation()!
    selectChain.where.mockImplementation((condition) => {
      const [scope, identity] = condition.args
      if (!scope.args || !identity?.args) return selectChain
      if (!scope.args?.some((term: { value: unknown }) => term?.value === child.workflowId))
        return { limit: selectLimitMock, then: (resolve: any) => Promise.resolve([]).then(resolve) }
      expect(scope.args).toContainEqual({ field: 'pendingExecution.userId', value: child.userId })
      expect(scope.args).toContainEqual({
        field: 'pendingExecution.workspaceId',
        value: child.workspaceId,
      })
      expect(identity.args).toContainEqual({ field: 'pendingExecution.id', value: child.id })
      expect(identity.args[1].args).toContainEqual(
        expect.objectContaining({
          field: expect.objectContaining({ strings: ['', "->>'resumeExecutionId'"] }),
          value: child.id,
        })
      )
      childReads++
      return {
        limit: selectLimitMock,
        then: (resolve: any) =>
          Promise.resolve(
            retired ? [] : [{ id: owner.id, cancelling: updateReturningMock.mock.calls.length > 0 }]
          ).then(resolve),
      }
    })
    const deadline = new AbortController()
    const acknowledged = vi.fn()
    try {
      const initial = { status: 'cancelling' } as const
      await expect(cancelPendingWorkflowExecution(target)).resolves.toEqual(initial)
      expect(cancelPendingExecutionDescendantsMock).toHaveBeenCalledExactlyOnceWith(
        target.pendingExecutionId
      )
      cancelPendingExecutionDescendantsMock.mockClear()
      const first = waitForPendingWorkflowExecutionDrain(target, initial, deadline.signal).then(
        acknowledged
      )
      await vi.waitFor(() => expect(childReads + acknowledged.mock.calls.length).toBeGreaterThan(0))
      expect(acknowledged).not.toHaveBeenCalled()
      expect(updateReturningMock).toHaveBeenCalledOnce()
      expect(txSelectChain.for).toHaveBeenCalledWith('update')
      expect(eqMock).toHaveBeenCalledWith('pendingExecution.id', owner.id)
      deadline.abort()
      await expect(first).rejects.toThrow()
      ended = true
      const completedLog = { ...parentLog, endedAt: new Date() }
      selectLimitMock
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([completedLog])
        .mockResolvedValueOnce([completedLog])
      checkWorkspaceAccessMock.mockResolvedValueOnce({ hasAccess: true })
      const terminal = { status: 'finished' } as const
      await expect(cancelPendingWorkflowExecution(target)).resolves.toEqual(terminal)
      authorizeWorkflowScopeMock.mockResolvedValueOnce({ ok: false })
      await expect(
        waitForPendingWorkflowExecutionDrain(target, terminal, AbortSignal.timeout(5000))
      ).rejects.toThrow('Workflow cancellation could not be verified')
      expect(cancelPendingExecutionDescendantsMock).not.toHaveBeenCalled()
      const readsBeforeRetry = childReads
      const retry = waitForPendingWorkflowExecutionDrain(
        target,
        terminal,
        AbortSignal.timeout(5000)
      ).then(acknowledged)
      await vi.waitFor(() => expect(childReads).toBeGreaterThan(readsBeforeRetry))
      expect(acknowledged).not.toHaveBeenCalled()
      retired = true
      await retry
      expect(acknowledged).toHaveBeenCalledOnce()
      expect(updateReturningMock).toHaveBeenCalledOnce()
      expect(cancelPendingExecutionDescendantsMock).toHaveBeenCalledExactlyOnceWith(
        target.pendingExecutionId
      )
    } finally {
      retired = true
      deadline.abort()
      selectChain.where.mockImplementation(originalWhere)
    }
  })
  it('waits for a finished checkpoint owner retained by its child to retire', async () => {
    const target = { ...scopedCancellation, workspaceId: 'workspace-1' }
    const owner = createPendingRow({
      id: 'paused-1:resume:1',
      status: 'processing',
      payload: {
        resumeExecutionId: target.pendingExecutionId,
        ownerCompletedAt: new Date().toISOString(),
      },
    })
    selectChain.where.mockResolvedValueOnce([owner]).mockResolvedValueOnce([])
    const settled = vi.fn()
    const draining = waitForPendingWorkflowExecutionDrain(
      target,
      { status: 'finished', pendingExecutionId: owner.id },
      AbortSignal.timeout(5_000)
    ).then(settled)
    await vi.waitFor(() => expect(selectChain.where).toHaveBeenCalledOnce())
    expect(cancelPendingExecutionDescendantsMock).toHaveBeenCalledExactlyOnceWith(
      target.pendingExecutionId
    )
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.userId', target.userId)
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.workflowId', target.workflowId)
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.workspaceId', target.workspaceId)
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.id', target.pendingExecutionId)
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.source', 'human_in_the_loop')
    expect(eqMock).toHaveBeenCalledWith(
      expect.objectContaining({
        strings: ['', "->>'resumeExecutionId'"],
        values: ['pendingExecution.payload'],
      }),
      target.pendingExecutionId
    )
    expect(settled).not.toHaveBeenCalled()
    await draining
    expect(selectChain.where).toHaveBeenCalledTimes(2)
  })
  beforeEach(() => {
    terminalizeWorkflowExecutionMock.mockResolvedValue(undefined)
    cancelPendingExecutionDescendantsMock.mockResolvedValue(undefined)
    readWorkflowCheckpointChildrenMock.mockReset().mockResolvedValue([])
    authorizeWorkflowScopeMock.mockResolvedValue({
      ok: true,
      workspaceId: 'workspace-1',
      userId: 'user-1',
    })
  })

  const checkpoint = (overrides: Record<string, unknown> = {}) => ({
    id: 'log-1',
    executionId: 'paused-1',
    workflowId: 'workflow-1',
    workspaceId: 'workspace-1',
    endedAt: null,
    executionData: {
      environment: { userId: 'user-1' },
      pause: { url: '/resume', revision: 1 },
      checkpoint: {
        revision: 1,
        activeJobId: null,
        encryptedSnapshot: 'encrypted',
        pausePoints: [],
        ...overrides,
      },
    },
  })

  it.each([false, true])(
    'serializes first-pause cancellation on the log lock (pause committed before lock: %s)',
    async (pauseCommitted) => {
      const running = { ...checkpoint(), executionData: { environment: { userId: 'user-1' } } }
      selectLimitMock
        .mockResolvedValueOnce([
          { id: 'paused-1', status: 'processing', workflowId: 'workflow-1', payload: {} },
        ])
        .mockResolvedValueOnce([running])
      txSelectLimitMock.mockResolvedValueOnce([pauseCommitted ? checkpoint() : running])
      updateReturningMock.mockResolvedValue([{ id: 'paused-1' }])

      await expect(
        cancelPendingWorkflowExecution({
          ...pausedCancellation,
          descendantCancellation: true,
        })
      ).resolves.toEqual({ status: 'cancelling', pendingExecutionId: 'paused-1' })

      expect(updateReturningMock).toHaveBeenCalledOnce()
      expect(updateReturningMock.mock.invocationCallOrder[0]).toBeLessThan(
        selectLimitMock.mock.invocationCallOrder[1]
      )
      expect(txSelectChain.for).toHaveBeenCalledWith('update')
      if (pauseCommitted) {
        expect(updateChain.set.mock.calls.at(-1)?.[0].executionData).not.toHaveProperty('pause')
        expect(terminalizeWorkflowExecutionMock).toHaveBeenCalledOnce()
      } else {
        expect(eqMock).toHaveBeenCalledWith('pendingExecution.id', 'paused-1')
        expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
      }
    }
  )

  it('finalizes the newer pause when a queued resume retires before Stop locks the log', async () => {
    const resume = resumeRow()
    selectLimitMock
      .mockResolvedValueOnce([resume])
      .mockResolvedValueOnce([checkpoint({ activeJobId: resume.id })])
    const paused = checkpoint({ revision: 2 })
    paused.executionData.pause.revision = 2
    txSelectLimitMock.mockResolvedValueOnce([paused])
    await expect(cancelPendingWorkflowExecution(scopedCancellation)).resolves.toEqual({
      status: 'cancelling',
    })
    expect(updateReturningMock).not.toHaveBeenCalled()
    expect(terminalizeWorkflowExecutionMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: paused.executionId }),
      0,
      'Workflow execution was cancelled'
    )
    expect(cancelPendingExecutionDescendantsMock).toHaveBeenCalledWith(paused.executionId)
  })

  it.each([false, true])(
    'finalizes a durable pause without a queue row (descendant cancellation: %s)',
    async (descendantCancellation) => {
      selectLimitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([checkpoint()])
      txSelectLimitMock.mockResolvedValueOnce([checkpoint()])
      await expect(
        cancelPendingWorkflowExecution({
          ...pausedCancellation,
          descendantCancellation,
        })
      ).resolves.toEqual({ status: 'cancelling' })
      expect(updateChain.set).toHaveBeenCalledWith(
        expect.objectContaining({
          executionData: expect.objectContaining({
            checkpoint: expect.objectContaining({
              activeJobId: null,
              encryptedSnapshot: 'encrypted',
            }),
          }),
        })
      )
      expect(updateChain.set.mock.calls.at(-1)?.[0].executionData).not.toHaveProperty('pause')
      expect(terminalizeWorkflowExecutionMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: 'paused-1',
          userId: 'user-1',
          payload: { resumeExecutionId: 'paused-1' },
        }),
        0,
        'Workflow execution was cancelled'
      )
      if (descendantCancellation) {
        expect(cancelPendingExecutionDescendantsMock).not.toHaveBeenCalled()
      } else {
        expect(cancelPendingExecutionDescendantsMock).toHaveBeenCalledExactlyOnceWith('paused-1')
        expect(terminalizeWorkflowExecutionMock.mock.invocationCallOrder[0]).toBeLessThan(
          cancelPendingExecutionDescendantsMock.mock.invocationCallOrder[0]
        )
      }
    }
  )

  it.each(['paused', 'pending', 'processing'] as const)(
    'rejects %s cancellation before writes when workflow access is revoked',
    async (status) => {
      selectLimitMock.mockResolvedValueOnce(status === 'paused' ? [] : [resumeRow(status)])
      selectLimitMock.mockResolvedValue([checkpoint()])
      authorizeWorkflowScopeMock.mockResolvedValueOnce({ ok: false, status: 403 })
      expect(await cancelPendingWorkflowExecution(pausedCancellation)).toEqual({
        status: 'not_found',
      })
      expect(transactionMock).not.toHaveBeenCalled()
      expect(updateChain.set).not.toHaveBeenCalled()
      expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    'requests cancellation of the active resume job once (direct attempt: %s)',
    async (directAttempt) => {
      const paused = checkpoint({ activeJobId: 'paused-1:resume:1' })
      selectLimitMock
        .mockResolvedValueOnce(directAttempt ? [resumeRow('processing')] : [])
        .mockResolvedValueOnce([checkpoint()])
      txSelectLimitMock.mockResolvedValueOnce([paused])
      updateReturningMock.mockResolvedValueOnce([{ id: 'paused-1:resume:1' }])
      await expect(
        cancelPendingWorkflowExecution({
          pendingExecutionId: directAttempt ? 'paused-1:resume:1' : 'paused-1',
          userId: 'user-1',
        })
      ).resolves.toEqual({ status: 'cancelling', pendingExecutionId: 'paused-1:resume:1' })
      expect(updateReturningMock).toHaveBeenCalledOnce()
      expect(authorizeWorkflowScopeMock).toHaveBeenCalledOnce()
      expect(eqMock).toHaveBeenCalledWith('pendingExecution.id', 'paused-1:resume:1')
      expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
      expect(updateChain.set).not.toHaveBeenCalledWith(
        expect.objectContaining({ executionData: expect.anything() })
      )
    }
  )

  it.each([false, true])(
    'returns the processing owner even when its log already finished (resumed: %s)',
    async (resumed) => {
      const owner = processingOwner(resumed)
      const pendingExecutionId = owner.id
      const finished = { ...checkpoint(), endedAt: new Date() }
      selectLimitMock.mockResolvedValueOnce([owner]).mockResolvedValueOnce([finished])
      txSelectLimitMock.mockResolvedValueOnce([finished])
      updateReturningMock.mockResolvedValueOnce([{ id: pendingExecutionId }])

      await expect(
        cancelPendingWorkflowExecution({ pendingExecutionId, userId: 'user-1' })
      ).resolves.toEqual({ status: 'finished', pendingExecutionId })
      expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    'cancels a committed pause even after activeJobId is cleared (resumed: %s)',
    async (resumed) => {
      const owner = processingOwner(resumed)
      const pendingExecutionId = owner.id
      selectLimitMock.mockResolvedValueOnce([owner]).mockResolvedValueOnce([checkpoint()])
      txSelectLimitMock.mockResolvedValueOnce([checkpoint()])
      updateReturningMock.mockResolvedValueOnce([{ id: pendingExecutionId }])
      await cancelPendingWorkflowExecution({ pendingExecutionId, userId: 'user-1' })
      expect(eqMock).toHaveBeenCalledWith('workflowExecutionLogs.executionId', 'paused-1')
      if (resumed)
        expect(eqMock).not.toHaveBeenCalledWith(
          'workflowExecutionLogs.executionId',
          pendingExecutionId
        )
      expect(sqlMock.mock.calls.some(([strings]) => strings.join('').includes('activeJobId'))).toBe(
        false
      )
      expect(terminalizeWorkflowExecutionMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'paused-1', payload: { resumeExecutionId: 'paused-1' } }),
        0,
        'Workflow execution was cancelled'
      )
      expect(updateChain.set.mock.calls.at(-1)?.[0].executionData).not.toHaveProperty('pause')
    }
  )

  it('binds pending rows and retained logs to the supplied actor, workspace and workflow', async () => {
    await cancelPendingWorkflowExecution({
      ...scopedCancellation,
      workspaceId: 'workspace-bound',
      workflowId: 'original-workflow',
    })
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.userId', 'user-1')
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.workspaceId', 'workspace-bound')
    expect(eqMock).toHaveBeenCalledWith('pendingExecution.workflowId', 'original-workflow')
    expect(eqMock).toHaveBeenCalledWith('workflowExecutionLogs.workspaceId', 'workspace-bound')
    expect(eqMock).toHaveBeenCalledWith(
      expect.objectContaining({
        values: ['workflowExecutionLogs.workflowId', 'workflowExecutionLogs.workflowSummary'],
      }),
      'original-workflow'
    )
  })

  it.each([{ ok: false }, { ok: true, workspaceId: 'moved' }])(
    'cannot cancel an attested pending workflow outside its writable scope (%j)',
    async (access) => {
      const row = createPendingRow()
      selectLimitMock.mockResolvedValueOnce([row])
      authorizeWorkflowScopeMock.mockResolvedValueOnce(access)
      const result = await cancelPendingWorkflowExecution({
        ...scopedCancellation,
        pendingExecutionId: row.id,
      })
      expect(result).toEqual({ status: 'not_found' })
      expect(authorizeWorkflowScopeMock).toHaveBeenCalledWith(
        { success: true, userId: 'user-1' },
        'workflow-1',
        'write'
      )
      expect(updateChain.set).not.toHaveBeenCalled()
      expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
    }
  )

  it.each([null, { ...checkpoint(), executionData: {} }])(
    'does not acknowledge an active execution whose checkpoint disappeared before locking',
    async (locked) => {
      selectLimitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([checkpoint()])
      txSelectLimitMock.mockResolvedValueOnce(locked ? [locked] : [])
      expect(await cancelPendingWorkflowExecution(scopedCancellation)).toEqual({
        status: 'not_found',
      })
      expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    'verifies the retained terminal scope after workflow deletion (access %s)',
    async (hasAccess) => {
      const log = { ...checkpoint(), workflowId: null, endedAt: new Date() }
      selectLimitMock
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([log])
        .mockResolvedValueOnce([log])
      checkWorkspaceAccessMock.mockResolvedValueOnce({ hasAccess })
      const result = await cancelPendingWorkflowExecution({
        ...scopedCancellation,
        pendingExecutionId: log.executionId,
      })
      expect(result).toEqual({ status: hasAccess ? 'finished' : 'not_found' })
      expect(checkWorkspaceAccessMock).toHaveBeenCalledWith(log.workspaceId, 'user-1')
      expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
    }
  )

  it.each([
    { resuming: false, direct: true, executionType: 'workflow' as const },
    { resuming: false, direct: true, executionType: 'schedule' as const },
    { resuming: false, direct: true, executionType: 'webhook' as const },
    { resuming: false, direct: true, executionType: 'monitor' as const },
    { resuming: true, direct: true, executionType: 'workflow' as const },
    { resuming: true, direct: false, executionType: 'workflow' as const },
  ])(
    'A17 cancels queued $executionType without execution capacity (resuming: $resuming, direct: $direct)',
    async ({ resuming, direct, executionType }) => {
      const payload = {
        billingContext: null,
        triggerType: 'manual',
        ...(resuming ? { resumeExecutionId: 'paused-1' } : {}),
      }
      const row = createPendingRow({
        executionType,
        source:
          executionType === 'monitor'
            ? 'monitor:portfolio'
            : resuming
              ? 'human_in_the_loop'
              : 'workflow_api',
        payload,
      })
      selectLimitMock.mockResolvedValueOnce(direct ? [row] : [])
      if (resuming) {
        const paused = checkpoint({ activeJobId: row.id })
        selectLimitMock.mockResolvedValueOnce([paused])
        txSelectLimitMock.mockResolvedValueOnce([paused])
        updateReturningMock.mockResolvedValueOnce([row])
      }
      updateReturningMock.mockResolvedValueOnce([row])
      deleteReturningMock.mockResolvedValueOnce([{ billingScopeId: 'scope-1' }])

      await expect(
        cancelPendingWorkflowExecution({
          pendingExecutionId: direct ? row.id : 'paused-1',
          userId: 'user-1',
          wake: false,
          descendantCancellation: executionType !== 'workflow',
        })
      ).resolves.toEqual({ status: 'cancelling' })
      expect(terminalizeWorkflowExecutionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'pending-1',
          executionType,
          userId: 'user-1',
          workspaceId: 'workspace-1',
          payload,
        }),
        0,
        'Workflow execution was cancelled',
        resuming
      )
      expect(terminalizeWorkflowExecutionMock.mock.invocationCallOrder[0]).toBeLessThan(
        deleteReturningMock.mock.invocationCallOrder[0]
      )
      expect(idempotencyCreateMock).not.toHaveBeenCalled()
      expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
      expect(dispatchBackgroundExecution).not.toHaveBeenCalled()
      expect(triggerMock).not.toHaveBeenCalled()
      if (resuming) {
        expect(authorizeWorkflowScopeMock).toHaveBeenCalledOnce()
        expect(txSelectChain.for).toHaveBeenCalledWith('update')
        expect(updateChain.set.mock.calls[0]?.[0]).toHaveProperty('payload')
        expect(cancelPendingExecutionDescendantsMock).toHaveBeenCalledExactlyOnceWith('paused-1')
        expect(terminalizeWorkflowExecutionMock.mock.invocationCallOrder[0]).toBeLessThan(
          cancelPendingExecutionDescendantsMock.mock.invocationCallOrder[0]
        )
        expect(cancelPendingExecutionDescendantsMock.mock.invocationCallOrder[0]).toBeLessThan(
          deleteReturningMock.mock.invocationCallOrder[0]
        )
      }
    }
  )

  it.each(['before flag', 'after flag'])(
    'retains asynchronous cancellation when a queued resume starts %s',
    async (started) => {
      const row = resumeRow()
      const paused = checkpoint({ activeJobId: row.id })
      selectLimitMock.mockResolvedValueOnce([row]).mockResolvedValueOnce([paused])
      txSelectLimitMock.mockResolvedValueOnce([paused])
      updateReturningMock.mockResolvedValueOnce([
        { ...row, status: started === 'before flag' ? 'processing' : 'pending' },
      ])
      if (started === 'after flag') updateReturningMock.mockResolvedValueOnce([])

      await expect(
        cancelPendingWorkflowExecution({ pendingExecutionId: row.id, userId: 'user-1' })
      ).resolves.toEqual({ status: 'cancelling', pendingExecutionId: row.id })
      expect(updateChain.set.mock.calls[0]?.[0]).toHaveProperty('payload')
      expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
      expect(deleteReturningMock).not.toHaveBeenCalled()
      expect(cancelPendingExecutionDescendantsMock).toHaveBeenCalledExactlyOnceWith('paused-1')
    }
  )

  it('keeps a cancelled pending resume retryable when its shared finalizer fails', async () => {
    const row = resumeRow()
    const paused = checkpoint({ activeJobId: row.id })
    selectLimitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([paused])
    txSelectLimitMock.mockResolvedValueOnce([paused])
    updateReturningMock.mockResolvedValueOnce([row]).mockResolvedValueOnce([row])
    terminalizeWorkflowExecutionMock.mockRejectedValueOnce(new Error('execution log unavailable'))
    const params = { pendingExecutionId: 'paused-1', userId: 'user-1', wake: false }

    await expect(cancelPendingWorkflowExecution(params)).rejects.toThrow(
      'execution log unavailable'
    )
    expect(updateChain.set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.anything(),
        status: 'pending',
        processingStartedAt: null,
      })
    )
    expect(deleteReturningMock).not.toHaveBeenCalled()
    expect(cancelPendingExecutionDescendantsMock).not.toHaveBeenCalled()

    selectLimitMock.mockResolvedValueOnce([]).mockResolvedValueOnce([paused])
    txSelectLimitMock.mockResolvedValueOnce([paused])
    updateReturningMock.mockResolvedValueOnce([row]).mockResolvedValueOnce([row])
    deleteReturningMock.mockResolvedValueOnce([{ billingScopeId: 'scope-1' }])
    await expect(cancelPendingWorkflowExecution(params)).resolves.toEqual({ status: 'cancelling' })
    expect(terminalizeWorkflowExecutionMock).toHaveBeenCalledTimes(2)
    expect(deleteReturningMock).toHaveBeenCalledOnce()
  })

  it('rejects malformed queued payloads instead of finalizing an invented empty payload', async () => {
    const row = { ...createPendingRow(), payload: [] }
    selectLimitMock.mockResolvedValueOnce([row])
    updateReturningMock.mockResolvedValueOnce([row])
    await expect(
      cancelPendingWorkflowExecution({ pendingExecutionId: row.id, userId: 'user-1' })
    ).rejects.toThrow('has an invalid payload')
    expect(terminalizeWorkflowExecutionMock).not.toHaveBeenCalled()
    expect(updateChain.set).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'pending', processingStartedAt: null })
    )
  })

  it('returns not_found when a worker race removes the pending row', async () => {
    selectLimitMock.mockResolvedValueOnce([createPendingRow()])
    updateReturningMock.mockResolvedValueOnce([])

    await expect(
      cancelPendingWorkflowExecution({
        pendingExecutionId: 'pending-1',
        userId: 'user-1',
      })
    ).resolves.toEqual({ status: 'not_found' })
  })

  it('commits the processing cancellation flag before checking for a not-yet-created execution log', async () => {
    selectLimitMock.mockResolvedValueOnce([
      createPendingRow({
        status: 'processing',
        payload: { ownerCompletedAt: '2026-01-01T00:00:00.000Z' },
      }),
    ])
    updateReturningMock.mockResolvedValueOnce([{ id: 'pending-1' }])

    await expect(
      cancelPendingWorkflowExecution({
        pendingExecutionId: 'pending-1',
        userId: 'user-1',
      })
    ).resolves.toEqual({ status: 'cancelling', pendingExecutionId: 'pending-1' })

    expect(updateReturningMock.mock.invocationCallOrder[0]).toBeLessThan(
      selectLimitMock.mock.invocationCallOrder[1]
    )
    const cancellation = sqlMock.mock.calls.findIndex(([strings]) =>
      strings.join('').includes("jsonb_build_object('cancelRequestedAt'")
    )
    expect(sqlMock.mock.calls[cancellation]?.[1]).toBe('pendingExecution.payload')
    expect(updateChain.set).toHaveBeenCalledWith(
      expect.objectContaining({ payload: sqlMock.mock.results[cancellation]?.value })
    )
  })
})

describe('terminal Trigger document recovery', () => {
  const row = createPendingRow({
    executionType: 'document',
    source: 'document_processing',
    status: 'processing',
  })
  const terminal = { ...createTriggerRun('CANCELED', true), id: 'original-supervisor' }
  const retry = {
    pendingExecutionId: row.id,
    billingScopeId: row.billingScopeId,
    billingScopeType: row.billingScopeType,
    documentRecoveryRunId: terminal.id,
  }
  const tag = `pending-execution:${createHash('sha256').update(row.id).digest('hex')}`
  beforeEach(() => {
    detachedTriggerMock.mockReset()
  })
  it.each([40, 51])('checks %i live documents in batches of fifty exact tags', async (count) => {
    const rows = Array.from({ length: count }, (_, i) => ({ ...row, id: `document-${i}` }))
    runsListMock.mockImplementation(async ({ tag }: { tag: string[] }) => ({
      data: tag.map((tag) => ({
        ...terminal,
        tags: [tag],
        isCompleted: false,
        taskIdentifier: 'pending-execution',
      })),
      hasNextPage: () => false,
    }))
    await expect(recoverTriggerDocumentOwners(rows)).resolves.toBe(0)
    expect(runsListMock).toHaveBeenCalledTimes(Math.ceil(count / 50))
    expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
  })

  it('refreshes a document when the independent recovery already retired its owner', async () => {
    runsListMock.mockResolvedValueOnce({
      data: [{ ...terminal, tags: [tag], taskIdentifier: 'pending-execution' }],
      hasNextPage: () => false,
    })
    finalizePendingExecutionFailureMock.mockResolvedValueOnce('not_owned')
    selectLimitMock.mockResolvedValueOnce([])
    await expect(recoverTriggerDocumentOwners([row])).resolves.toBe(1)
    expect(triggerMock).not.toHaveBeenCalled()
    expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
  })
  it('batches exact document tags and waits for pagination before retiring unique terminal owners', async () => {
    const rows = ['first', 'duplicate', 'live', 'wrong-task', 'absent'].map((id) => ({
      ...row,
      id,
    }))
    const tags = rows.map(
      ({ id }) => `pending-execution:${createHash('sha256').update(id).digest('hex')}`
    )
    let release!: () => void
    const nextPage = vi.fn(
      () =>
        new Promise<object>((resolve) => {
          release = () =>
            resolve({
              data: [
                {
                  ...terminal,
                  id: 'second-duplicate',
                  tags: [tags[1]],
                  taskIdentifier: 'pending-execution',
                },
              ],
              hasNextPage: () => false,
            })
        })
    )
    runsListMock.mockResolvedValueOnce({
      data: [
        { ...terminal, tags: [tags[0]], taskIdentifier: 'pending-execution' },
        { ...terminal, tags: [tags[1]], taskIdentifier: 'pending-execution' },
        { ...terminal, isCompleted: false, tags: [tags[2]], taskIdentifier: 'pending-execution' },
        { ...terminal, tags: [tags[3]], taskIdentifier: 'document-execution' },
      ],
      hasNextPage: () => true,
      getNextPage: nextPage,
    })
    finalizePendingExecutionFailureMock.mockResolvedValue('retired')
    getTriggerExecutionStateMock.mockResolvedValue(directExecutionState)
    const recovery = recoverTriggerDocumentOwners(rows)
    await vi.waitFor(() => expect(nextPage).toHaveBeenCalledOnce())
    expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
    release()
    await expect(recovery).resolves.toBe(1)
    expect(runsListMock).toHaveBeenCalledExactlyOnceWith({
      tag: tags,
      taskIdentifier: 'pending-execution',
      limit: 100,
      from: row.createdAt,
    })
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledExactlyOnceWith(
      rows[0],
      'Document processing was cancelled',
      1000
    )
  })

  it.each(['incomplete', 'lookup failed'])(
    'keeps every document owner when the batched result is %s',
    async (cause) => {
      const data = [{ ...terminal, tags: [tag], taskIdentifier: 'pending-execution' }]
      const nextPage = vi.fn()
      if (cause === 'lookup failed') nextPage.mockRejectedValueOnce(new Error('lookup failed'))
      else nextPage.mockResolvedValueOnce({ data, hasNextPage: () => true })
      runsListMock.mockResolvedValueOnce({ data, hasNextPage: () => true, getNextPage: nextPage })
      await expect(recoverTriggerDocumentOwners([row])).resolves.toBe(0)
      expect(nextPage).toHaveBeenCalledOnce()
      expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
      expect(detachedTriggerMock).not.toHaveBeenCalled()
    }
  )

  it('keeps an initial Trigger lookup failure nonfatal without starting cleanup', async () => {
    runsListMock.mockRejectedValueOnce(new Error('Trigger lookup failed'))
    await expect(recoverTriggerDocumentOwners([row])).resolves.toBe(0)
    expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
    expect(detachedTriggerMock).not.toHaveBeenCalled()
    expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
  })

  it.each([
    ['batch', 'handoff'],
    ['batch', 'cleanup'],
    ['batch', 'wake'],
    ['supervisor', 'handoff'],
    ['supervisor', 'cleanup'],
  ])('propagates a %s recovery %s failure after a terminal lookup', async (source, phase) => {
    const error = new Error(phase)
    runsListMock.mockResolvedValueOnce({
      data: [{ ...terminal, tags: [tag], taskIdentifier: 'pending-execution' }],
      hasNextPage: () => false,
    })
    if (phase === 'handoff') detachedTriggerMock.mockRejectedValueOnce(error)
    else if (phase === 'cleanup') finalizePendingExecutionFailureMock.mockRejectedValueOnce(error)
    else {
      finalizePendingExecutionFailureMock.mockResolvedValueOnce('retired')
      getTriggerExecutionStateMock.mockRejectedValueOnce(error)
    }
    const recovery =
      source === 'batch'
        ? recoverTriggerDocumentOwners([row])
        : recoverTriggerDocumentOwner(row, terminal.id)
    await expect(recovery).rejects.toBe(error)
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledTimes(phase === 'handoff' ? 0 : 1)
    expect(getTriggerExecutionStateMock).toHaveBeenCalledTimes(phase === 'wake' ? 1 : 0)
  })

  it.each([
    ['CANCELED', 'Document processing was cancelled'],
    ['FAILED', 'Document processing stopped before it could finish'],
    ['EXPIRED', 'Document processing expired before it started'],
    ['COMPLETED', 'Document processing stopped before it could finish'],
  ])('sends a %s supervisor to the document finalizer before its wake', async (status, message) => {
    runsListMock.mockResolvedValue({ data: [{ ...terminal, status, startedAt: new Date() }] })
    finalizePendingExecutionFailureMock.mockResolvedValue('retired')
    getTriggerExecutionStateMock.mockResolvedValue(directExecutionState)
    await recoverTriggerDocumentOwner(row, terminal.id)
    expect(runsListMock).toHaveBeenCalledWith({
      from: row.createdAt,
      tag,
      taskIdentifier: 'pending-execution',
      limit: 2,
    })
    expect(detachedTriggerMock).toHaveBeenCalledExactlyOnceWith('pending-execution', retry, {
      idempotencyKey: `${tag}:document-recovery`,
    })
    expect(detachedTriggerMock).toHaveBeenCalledBefore(finalizePendingExecutionFailureMock)
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledExactlyOnceWith(row, message, 1000)
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledBefore(getTriggerExecutionStateMock)
    expect(runsRetrieveMock).not.toHaveBeenCalled()
  })

  it.each(['missing', 'live', 'ambiguous', 'foreign run', 'lookup failed'])(
    'retains the exact owner on %s without re-admission or wake',
    async (evidence) => {
      const ended = terminal
      if (evidence === 'lookup failed')
        runsListMock.mockRejectedValue(new Error('Trigger unavailable'))
      else
        runsListMock.mockResolvedValue({
          data:
            evidence === 'missing'
              ? []
              : evidence === 'live'
                ? [createTriggerRun('EXECUTING', false)]
                : evidence === 'ambiguous'
                  ? [ended, ended]
                  : [ended],
        })
      await recoverTriggerDocumentOwner(row, evidence === 'foreign run' ? 'unrelated' : terminal.id)
      expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
      expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
      expect(triggerMock).not.toHaveBeenCalled()
      expect(detachedTriggerMock).not.toHaveBeenCalled()
    }
  )

  it('dispatches the next job from the saved scope after retirement and a failed wake', async () => {
    runsListMock.mockResolvedValue({ data: [terminal] })
    finalizePendingExecutionFailureMock.mockResolvedValueOnce('retired')
    getTriggerExecutionStateMock.mockRejectedValueOnce(new Error('scope wake failed'))
    await expect(recoverTriggerDocumentOwner(row, terminal.id)).rejects.toThrow('scope wake failed')
    const [, payload] = detachedTriggerMock.mock.calls[0]
    expect(payload).toEqual(retry)
    const next = createPendingRow({ id: 'queued-successor' })
    mockClaimableRow(next)
    const { executePendingExecution } = await vi.importActual<
      typeof import('@/background/pending-execution-worker')
    >('@/background/pending-execution-worker')
    await executePendingExecution(payload)
    expect(finalizePendingExecutionFailureMock).toHaveBeenCalledOnce()
    expect(runsListMock).toHaveBeenCalledOnce()
    expect(triggerMock).toHaveBeenCalledExactlyOnceWith(
      'pending-execution',
      createSupervisorPayload(next, TIMEOUT_NONE),
      expect.anything()
    )
    expect(detachedTriggerMock).toHaveBeenCalledOnce()
  })

  it.each(['original', 'foreign scope', 'different supervisor'])(
    'binds settlement to its saved document and eight-day-old supervisor (%s)',
    async (caseName) => {
      const day = 24 * 60 * 60 * 1000
      const now = Date.now()
      const saved = {
        ...row,
        createdAt: new Date(now - 9 * day),
        billingScopeId: caseName === 'foreign scope' ? 'other' : row.billingScopeId,
      }
      const run = {
        ...terminal,
        createdAt: new Date(now - 8 * day),
        id: caseName === 'different supervisor' ? 'another' : terminal.id,
      }
      selectLimitMock.mockResolvedValueOnce([saved])
      runsListMock.mockImplementation(({ from = new Date(now - 7 * day) }) => ({
        data: run.createdAt >= from ? [run] : [],
      }))
      finalizePendingExecutionFailureMock.mockResolvedValue('retired')
      getTriggerExecutionStateMock.mockResolvedValue(directExecutionState)
      if (caseName === 'original') {
        await expect(executePendingExecution(retry)).resolves.toMatchObject({ success: true })
        expect(finalizePendingExecutionFailureMock).toHaveBeenCalledExactlyOnceWith(
          saved,
          expect.stringContaining('cancelled'),
          terminal.durationMs
        )
        expect(finalizePendingExecutionFailureMock).toHaveBeenCalledBefore(
          getTriggerExecutionStateMock
        )
      } else {
        await expect(executePendingExecution(retry)).rejects.toThrow(
          /owner differs|could not be verified/
        )
        expect(finalizePendingExecutionFailureMock).not.toHaveBeenCalled()
        expect(getTriggerExecutionStateMock).not.toHaveBeenCalled()
      }
      expect(detachedTriggerMock).not.toHaveBeenCalled()
      expect(triggerMock).not.toHaveBeenCalled()
    }
  )
})
