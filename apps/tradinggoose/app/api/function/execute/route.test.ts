/** @vitest-environment node */
import { Sandbox } from '@e2b/code-interpreter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute, mockLogger } from '@/app/api/__test-utils__/utils'
import { POST } from './route'

const f = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  workflow: vi.fn(),
  context: vi.fn(),
  usage: vi.fn(),
  insert: vi.fn(),
  mark: vi.fn(),
  accrue: vi.fn(),
  service: vi.fn(),
  local: vi.fn(),
  transaction: vi.fn(),
  sandbox: vi.fn(),
}))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => mockLogger }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    insert: () => ({
      values: (row: unknown) => ({ onConflictDoNothing: async () => f.insert(row) }),
    }),
    transaction: f.transaction,
  },
}))
vi.mock('@/lib/auth/hybrid', () => ({ checkInternalAuth: f.auth }))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: f.access }))
vi.mock('@/lib/workflows/utils', () => ({ readWorkflowById: f.workflow }))
vi.mock('@/lib/billing', () => ({ checkServerSideUsageLimits: f.usage }))
vi.mock('@/lib/billing/workspace-billing', () => ({
  resolveExecutionBillingContext: f.context,
  restoreBillingContext: (context: unknown) => context,
}))
vi.mock('@/lib/billing/usage-accrual', () => ({ accrueUserUsageCost: f.accrue }))
vi.mock('@/lib/indicators/custom/operations', () => ({
  listCustomIndicatorRuntimeEntries: () => [],
}))
vi.mock('@/lib/system-services/runtime', () => ({
  resolveE2BServiceConfig: f.service,
  resolveLocalExecutionServiceConfig: f.local,
}))

describe('Function Execute API Route', () => {
  const request = jsonRoute({ POST }, {})
  const workflow = { workflowId: 'workflow-1' }
  const workspace = { workspaceId: 'workspace-1' }
  const teamContext = {
    scopeId: 'team',
    scopeType: 'organization',
    rates: { functionExecutionChargeUsd: 2 },
    tier: { functionExecutionMultiplier: '3' },
  }
  beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(Sandbox, 'create').mockImplementation(f.sandbox)
    f.auth.mockResolvedValue({ success: true, userId: 'actor' })
    f.access.mockResolvedValue({ canWrite: true })
    f.workflow.mockResolvedValue(workspace)
    f.usage.mockResolvedValue({ isExceeded: false })
    f.service.mockResolvedValue({ enabled: false })
    f.local.mockResolvedValue({ maxConcurrentExecutions: 1 })
    f.transaction.mockImplementation((write) =>
      write({
        select: () => ({
          from: () => ({
            where: () => ({ for: async () => [structuredClone(f.insert.mock.lastCall![0])] }),
          }),
        }),
        update: () => ({ set: (data: unknown) => ({ where: () => f.mark(data) }) }),
      })
    )
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each([
    ['standalone', workspace, undefined, 2, false],
    ['workflow', workflow, workflow.workflowId, 2, false],
    ['E2B', workflow, workflow.workflowId, 2, false],
    ['custom', workflow, workflow.workflowId, 2, false],
    ['custom', workflow, 'different-workflow', 2, false],
    ['free', workspace, undefined, 0, false],
    ['standalone', workspace, undefined, 2, true],
    ['workflow', workflow, workflow.workflowId, 2, true],
  ] as const)(
    'keeps the %s result and attempts billing once (failure=$4)',
    async (kind, scope, parentWorkflowId, rate, failure) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const admitted = {
        actorUserId: 'actor',
        ...teamContext,
        billingOwner: { type: 'organization', organizationId: 'team' },
        rates: { functionExecutionChargeUsd: rate },
      }
      if (parentWorkflowId)
        f.auth.mockResolvedValue({
          success: true,
          userId: 'actor',
          internalWorkflowExecution: {
            parentWorkflowId,
            parentExecutionId: 'signed',
          },
        })
      f.context.mockResolvedValue(admitted)
      f.accrue.mockResolvedValue({ currentUsageBefore: 0, currentUsageAfter: 3 })
      const error = new Error('Billing failed')
      if (failure) f.accrue.mockRejectedValueOnce(error)
      const execute = vi.fn(async () => {
        f.context.mockResolvedValue({
          billingOwner: { type: 'user' },
          rates: { functionExecutionChargeUsd: 99 },
        })
        vi.setSystemTime(Date.now() + 500)
        return 42
      })
      vi.stubGlobal('fetch', execute)
      const isCustomTool = kind === 'custom'
      const useE2B = kind === 'E2B' || isCustomTool
      const runCode = vi.fn(async () => ({ text: `__TG_RESULT__=${await execute()}` }))
      const signed = parentWorkflowId === workflow.workflowId
      if (useE2B) {
        f.service.mockResolvedValue({ enabled: true, apiKey: 'mock', keepWarmTargetMs: 0 })
        f.sandbox.mockResolvedValue({ sandboxId: 'sbx', runCode, kill: vi.fn() })
      }
      const call = {
        ...scope,
        isCustomTool,
        code: 'return await fetch("https://example.com/")',
        executionId: 'unsigned',
        timeout: isCustomTool ? 45_000 : undefined,
        userId: 'forged',
      }
      const response = await request('POST', 200, call)
      expect(response).toEqual({
        success: true,
        output: { result: 42, stdout: '', executionTime: 500 },
      })
      expect(execute).toHaveBeenCalledOnce()
      expect(f.sandbox).toHaveBeenCalledTimes(useE2B ? 1 : 0)
      expect(f.access).toHaveBeenCalledOnce()
      expect(f.access).toHaveBeenLastCalledWith(workspace.workspaceId, 'actor')
      expect(f.insert).toHaveBeenCalledTimes(rate ? 1 : 0)
      expect(f.transaction).toHaveBeenCalledTimes(rate ? 1 : 0)
      if (useE2B) {
        expect(runCode).toHaveBeenCalledWith(expect.any(String), {
          language: 'javascript',
          timeoutMs: isCustomTool ? 45_000 : 180_000,
        })
      }
      expect(f.context).toHaveBeenCalledExactlyOnceWith({
        ...workspace,
        workflowId: 'workflowId' in scope ? scope.workflowId : undefined,
        executionId: signed ? 'signed' : undefined,
        actorUserId: 'actor',
      })
      expect(f.accrue).toHaveBeenCalledTimes(rate ? 1 : 0)
      if (rate) {
        expect(f.insert).toHaveBeenCalledBefore(f.transaction)
        const receipt = f.insert.mock.calls[0][0]
        expect(receipt).toEqual({
          key: expect.stringMatching(
            /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
          ),
          namespace: 'function-execution',
          result: {
            ...workspace,
            workflowId: 'workflowId' in scope ? scope.workflowId : undefined,
            executionId: signed ? 'signed' : undefined,
            userId: 'actor',
            billingContext: admitted,
            executionTime: 500,
            rate,
            multiplier: 3,
            cost: 3,
            accounted: false,
          },
        })
        expect(f.accrue.mock.calls[0][0]).toMatchObject({
          userId: 'actor',
          billingContext: admitted,
          cost: 3,
          reason: 'function_execution',
        })
        if (failure) expect(f.mark).not.toHaveBeenCalled()
        else
          expect(f.mark).toHaveBeenCalledExactlyOnceWith({
            result: { ...receipt.result, accounted: true },
          })
        if (isCustomTool && signed) {
          f.context.mockResolvedValue(admitted)
          f.accrue.mockRejectedValueOnce(error)
          expect(await request('POST', 200, call)).toEqual(response)
          expect(f.insert.mock.calls[1][0].key).not.toBe(receipt.key)
          expect(f.accrue).toHaveBeenCalledTimes(2)
          expect(f.mark).toHaveBeenCalledOnce()
        }
      }
      if (failure)
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('Failed to record function execution billing'),
          expect.objectContaining({ error, executionTime: 500, runtimeSuccess: true })
        )
    }
  )

  it.each([false, true])(
    'retries the measurement without re-running the Function (persistent failure %s)',
    async (persistent) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      f.context.mockResolvedValue(teamContext)
      vi.stubGlobal(
        'fetch',
        vi.fn(() => vi.setSystemTime(Date.now() + 500))
      )
      const error = new Error('Insert failed')
      f.insert.mockRejectedValueOnce(error)
      if (persistent) f.insert.mockRejectedValue(error)
      f.accrue.mockResolvedValue({ currentUsageBefore: 0, currentUsageAfter: 3 })
      const response = await request('POST', 200, {
        ...workspace,
        code: 'await fetch("https://example.com/"); return 42',
      })
      expect(response.output.result).toBe(42)
      expect(fetch).toHaveBeenCalledOnce()
      expect(f.insert).toHaveBeenCalledTimes(2)
      expect(f.insert.mock.calls[1]).toEqual(f.insert.mock.calls[0])
      if (!persistent) {
        expect(f.accrue).toHaveBeenCalledOnce()
        expect(f.mark).toHaveBeenCalledOnce()
        return
      }
      expect(f.transaction).not.toHaveBeenCalled()
      expect(f.accrue).not.toHaveBeenCalled()
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to record function execution billing'),
        expect.objectContaining({ error: new Error('Insert failed') })
      )
    }
  )

  it('falls back locally for a different actor when the warm sandbox is busy', async () => {
    f.service.mockResolvedValue({
      enabled: true,
      apiKey: 'mock',
      maxConcurrentWarmSandboxes: 1,
      keepWarmTargetMs: 10,
    })
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    const runCode = vi.fn(async () => {
      await promise
      return { text: '__TG_RESULT__=42' }
    })
    const kill = vi.fn()
    f.sandbox.mockResolvedValue({ sandboxId: 'busy', runCode, kill, setTimeout: vi.fn() })
    const first = request('POST', 200, { ...workspace, code: 'return 42' })
    try {
      await vi.waitFor(() => expect(runCode).toHaveBeenCalledOnce())
      f.auth.mockResolvedValueOnce({ success: true, userId: 'other' })
      const second = await request('POST', 200, { ...workspace, code: 'return 7' })
      expect(second.output.result).toBe(7)
      expect(f.local).toHaveBeenCalledOnce()
      expect(f.sandbox).toHaveBeenCalledOnce()
      expect(f.transaction).not.toHaveBeenCalled()
    } finally {
      release()
      await first
      await vi.waitFor(() => expect(kill).toHaveBeenCalledOnce())
    }
  })

  it.each([
    [401, workflow, 'Unauthorized'],
    [
      400,
      { ...workflow, ...workspace },
      'Function execution accepts either workflow or workspace context, not both',
    ],
    [400, {}, 'Function execution requires workflow or workspace context'],
    [403, workflow, 'Access denied'],
    [403, workspace, 'Access denied'],
  ] as const)('rejects %i for %j before execution', async (status, body, error) => {
    if (status === 401) f.auth.mockResolvedValueOnce({ success: false })
    f.access.mockResolvedValueOnce({ hasAccess: body === workspace, canWrite: false })
    expect(await request('POST', status, body)).toMatchObject({ success: false, error })
    expect(f.context).not.toHaveBeenCalled()
  })

  it('reports full request time on saturation and leaves rejections unbilled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    f.context.mockResolvedValue(teamContext)
    const call = { ...workspace, code: 'return 42' }
    f.usage.mockResolvedValueOnce({ isExceeded: true, message: 'Usage limit exceeded' })
    expect(await request('POST', 402, call)).toMatchObject({ error: 'Usage limit exceeded' })
    f.usage.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 250)
      return { isExceeded: false }
    })
    f.local.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 500)
      return { maxConcurrentExecutions: 0 }
    })
    expect(await request('POST', 503, call)).toMatchObject({
      error: expect.stringContaining('at capacity'),
      output: { result: null, stdout: '', executionTime: 750 },
    })
    expect(f.sandbox).not.toHaveBeenCalled()
    expect(f.insert).not.toHaveBeenCalled()
    expect(f.accrue).not.toHaveBeenCalled()
  })

  it('keeps user code errors and stdout when billing the failed attempt also fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.stubGlobal('fetch', () => vi.setSystemTime(Date.now() + 500))
    f.context.mockResolvedValue({ rates: { functionExecutionChargeUsd: 2 } })
    f.accrue.mockRejectedValueOnce(new Error('Billing failed'))
    expect(
      await request('POST', 500, {
        ...workspace,
        code: 'await fetch("https://example.com/"); console.log("before"); throw new Error("Boom")',
      })
    ).toMatchObject({
      success: false,
      error: expect.stringContaining('Boom'),
      output: { stdout: expect.stringContaining('before'), executionTime: 500 },
    })
    expect(f.accrue).toHaveBeenCalledOnce()
    expect(f.insert.mock.calls[0][0].result).toMatchObject({
      executionTime: 500,
      cost: 1,
      accounted: false,
    })
    expect(f.mark).not.toHaveBeenCalled()
  })
})
