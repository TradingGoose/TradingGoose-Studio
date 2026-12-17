/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute, mockLogger } from '@/app/api/__test-utils__/utils'
import { POST } from './route'

const f = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  workflow: vi.fn(),
  context: vi.fn(),
  usage: vi.fn(),
  accrue: vi.fn(),
  threshold: vi.fn(),
  notify: vi.fn(),
  service: vi.fn(),
  local: vi.fn(),
  sandbox: vi.fn(),
}))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => mockLogger }))
vi.mock('@tradinggoose/db', () => ({ db: {} }))
vi.mock('@/lib/auth/hybrid', () => ({ checkInternalAuth: f.auth }))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: f.access }))
vi.mock('@/lib/workflows/utils', () => ({ readWorkflowById: f.workflow }))
vi.mock('@/lib/billing', () => ({ checkServerSideUsageLimits: f.usage }))
vi.mock('@/lib/billing/workspace-billing', () => ({ resolveExecutionBillingContext: f.context }))
vi.mock('@/lib/billing/usage-accrual', () => ({ accrueUserUsageCost: f.accrue }))
vi.mock('@/lib/billing/threshold-billing', () => ({ checkAndBillOverageThreshold: f.threshold }))
vi.mock('@/lib/logs/execution/logger', () => ({
  executionLogger: { notifyWorkflowUsage: f.notify },
}))
vi.mock('@/lib/indicators/custom/operations', () => ({
  listCustomIndicatorRuntimeEntries: () => [],
}))
vi.mock('@/lib/system-services/runtime', () => ({
  resolveE2BServiceConfig: f.service,
  resolveLocalExecutionServiceConfig: f.local,
}))
vi.mock('@e2b/code-interpreter', () => ({ Sandbox: { create: f.sandbox } }))

describe('Function Execute API Route', () => {
  const request = jsonRoute({ POST }, {})
  const workflow = { workflowId: 'workflow-1' }
  const workspace = { workspaceId: 'workspace-1' }
  beforeEach(() => {
    vi.resetAllMocks()
    f.auth.mockResolvedValue({ success: true, userId: 'actor' })
    f.access.mockResolvedValue({ canWrite: true })
    f.workflow.mockResolvedValue(workspace)
    f.usage.mockResolvedValue({ isExceeded: false })
    f.service.mockResolvedValue({ enabled: false })
    f.local.mockResolvedValue({ maxConcurrentExecutions: 1 })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each([
    ['standalone', workspace, undefined, 2, null],
    ['workflow', workflow, workflow.workflowId, 2, null],
    ['custom', workflow, 'different-workflow', 2, null],
    ['free', workspace, undefined, 0, null],
    ['standalone', workspace, undefined, 2, 'accrue'],
    ['workflow', workflow, workflow.workflowId, 2, 'notify'],
    ['custom', workflow, 'different-workflow', 2, 'threshold'],
  ] as const)(
    'keeps the %s result and attempts billing once (failure=$4)',
    async (kind, scope, parentWorkflowId, rate, failure) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const admitted = {
        actorUserId: 'actor',
        billingOwner: { type: 'organization', organizationId: 'team' },
        rates: { functionExecutionChargeUsd: rate },
        tier: { functionExecutionMultiplier: '3' },
      }
      if (parentWorkflowId)
        f.auth.mockResolvedValue({
          success: true,
          userId: 'actor',
          internalWorkflowExecution: { parentWorkflowId, parentExecutionId: 'signed' },
        })
      f.context.mockResolvedValue(admitted)
      f.accrue.mockResolvedValue({ currentUsageBefore: 0, currentUsageAfter: 3 })
      const error = new Error('Billing failed')
      if (failure) f[failure].mockRejectedValueOnce(error)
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
      if (isCustomTool) {
        f.service.mockResolvedValue({ enabled: true, apiKey: 'mock', keepWarmTargetMs: 0 })
        f.sandbox.mockResolvedValue({
          runCode: async () => ({ text: `__TG_RESULT__=${await execute()}` }),
          kill: vi.fn(),
        })
      }
      const response = await request('POST', 200, {
        ...scope,
        isCustomTool,
        code: 'return await fetch("https://example.com/")',
        executionId: 'unsigned',
        userId: 'forged',
      })
      expect(response).toEqual({
        success: true,
        output: { result: 42, stdout: '', executionTime: 500 },
      })
      expect(execute).toHaveBeenCalledOnce()
      expect(f.sandbox).toHaveBeenCalledTimes(isCustomTool ? 1 : 0)
      expect(f.access).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, 'actor')
      const signed = parentWorkflowId === workflow.workflowId
      expect(f.context).toHaveBeenCalledExactlyOnceWith({
        ...workspace,
        workflowId: 'workflowId' in scope ? scope.workflowId : undefined,
        executionId: signed ? 'signed' : undefined,
        actorUserId: 'actor',
      })
      expect(f.accrue).toHaveBeenCalledTimes(rate ? 1 : 0)
      if (rate)
        expect(f.accrue.mock.calls[0][0]).toMatchObject({
          userId: 'actor',
          billingContext: admitted,
          cost: 3,
          reason: 'function_execution',
        })
      expect(f.notify).toHaveBeenCalledTimes(signed ? 1 : 0)
      expect(f.threshold).toHaveBeenCalledTimes(rate && !signed && failure !== 'accrue' ? 1 : 0)
      if (failure)
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('Failed to record function execution billing'),
          expect.objectContaining({ error, executionTime: 500, runtimeSuccess: true })
        )
    }
  )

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

  it('keeps spend and local capacity rejections unbilled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    f.context.mockResolvedValue({ rates: { functionExecutionChargeUsd: 2 } })
    const call = { ...workspace, code: 'return 42' }
    f.usage.mockResolvedValueOnce({ isExceeded: true, message: 'Usage limit exceeded' })
    expect(await request('POST', 402, call)).toMatchObject({ error: 'Usage limit exceeded' })
    f.local.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 500)
      return { maxConcurrentExecutions: 0 }
    })
    expect(await request('POST', 503, call)).toMatchObject({
      error: expect.stringContaining('at capacity'),
    })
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
  })
})
