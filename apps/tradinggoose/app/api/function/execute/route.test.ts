/** @vitest-environment node */
import { Sandbox, SandboxNotFoundError } from '@e2b/code-interpreter'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute, mockLogger } from '@/app/api/__test-utils__/utils'
import { POST } from './route'

const f = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  workflow: vi.fn(),
  context: vi.fn(),
  subscription: vi.fn(),
  usage: vi.fn(),
  accrue: vi.fn(),
  service: vi.fn(),
  local: vi.fn(),
  active: vi.fn(),
  reserve: vi.fn(),
  bind: vi.fn(),
  release: vi.fn(),
  triggerState: vi.fn(),
  handoff: vi.fn(),
  sandbox: vi.fn(),
}))
vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => mockLogger }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    transaction: (run: (tx: unknown) => unknown) =>
      run({
        execute: vi.fn(),
        select: () => ({ from: () => ({ where: () => ({ execute: f.active }) }) }),
        insert: () => ({ values: f.reserve }),
      }),
    update: () => ({
      set: (patch: unknown) => ({ where: () => ({ returning: () => f.bind(patch) }) }),
    }),
    delete: () => ({ where: () => ({ returning: f.release }) }),
  },
}))
vi.mock('@/lib/auth/hybrid', () => ({ checkInternalAuth: f.auth }))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: f.access }))
vi.mock('@/lib/workflows/utils', () => ({ readWorkflowById: f.workflow }))
vi.mock('@/lib/billing', () => ({ checkServerSideUsageLimits: f.usage }))
vi.mock('@/lib/billing/workspace-billing', () => ({ resolveExecutionBillingContext: f.context }))
vi.mock('@/lib/billing/usage-accrual', () => ({ accrueUserUsageCost: f.accrue }))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: () => true }))
vi.mock('@/lib/trigger/settings', () => ({ getTriggerExecutionState: f.triggerState }))
vi.mock('@trigger.dev/sdk', async (original) => ({
  ...(await original<typeof import('@trigger.dev/sdk')>()),
  TriggerClient: class {
    tasks = { trigger: f.handoff }
  },
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  readEffectiveSubscription: f.subscription,
  MissingBillingSubscriptionError: class extends Error {},
}))
vi.mock('@/lib/environment', async (original) => ({
  ...(await original<object>()),
  isProd: true,
}))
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
    f.active.mockResolvedValue([])
    f.subscription.mockResolvedValue({
      tier: { concurrencyLimit: 1, workflowExecutionTimeLimitSeconds: 30 },
    })
    f.bind.mockResolvedValue([{ id: 'slot' }])
    f.release.mockResolvedValue([])
    f.triggerState.mockResolvedValue({ mode: 'local' })
    f.service.mockResolvedValue({ enabled: false })
    f.local.mockResolvedValue({ maxConcurrentExecutions: 1 })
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
            parentPendingExecutionId: 'resume',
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
      if (useE2B && signed) {
        f.active.mockResolvedValue([
          { id: 'resume', source: 'human_in_the_loop', payload: { resumeExecutionId: 'signed' } },
        ])
      }
      if (kind === 'E2B') {
        f.release.mockRejectedValueOnce(new Error('delete acknowledgement lost'))
        f.triggerState.mockRejectedValueOnce(new Error('wake failed'))
        f.handoff.mockRejectedValueOnce(new Error('handoff failed'))
      }
      if (useE2B) {
        f.service.mockResolvedValue({ enabled: true, apiKey: 'mock', keepWarmTargetMs: 0 })
        f.sandbox.mockResolvedValue({ sandboxId: 'sbx', runCode, kill: vi.fn() })
      }
      const response = await request('POST', 200, {
        ...scope,
        isCustomTool,
        code: 'return await fetch("https://example.com/")',
        executionId: 'unsigned',
        pendingExecutionId: 'unsigned',
        userId: 'forged',
      })
      expect(response).toEqual({
        success: true,
        output: { result: 42, stdout: '', executionTime: 500 },
      })
      expect(execute).toHaveBeenCalledOnce()
      expect(f.sandbox).toHaveBeenCalledTimes(useE2B ? 1 : 0)
      expect(f.access).toHaveBeenCalledTimes(useE2B ? 2 : 1)
      expect(f.access).toHaveBeenLastCalledWith(workspace.workspaceId, 'actor')
      expect(f.reserve).toHaveBeenCalledTimes(useE2B ? 1 : 0)
      expect(f.release).toHaveBeenCalledTimes(kind === 'E2B' ? 2 : useE2B ? 1 : 0)
      expect(f.handoff).toHaveBeenCalledTimes(kind === 'E2B' ? 1 : 0)
      if (useE2B) {
        expect(f.reserve.mock.calls[0][0]).toMatchObject({
          userId: 'actor',
          billingScopeId: 'team',
          status: 'processing',
        })
        expect(f.reserve.mock.calls[0][0].payload.metadata?.parentPendingExecutionId).toBe(
          signed ? 'resume' : undefined
        )
        expect(f.bind.mock.calls[0][0].payload.sandboxId).toBe('sbx')
        expect(f.bind).toHaveBeenCalledBefore(runCode)
        expect(runCode).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ timeoutMs: 30_000 })
        )
      }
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
      if (failure)
        expect(mockLogger.error).toHaveBeenCalledWith(
          expect.stringContaining('Failed to record function execution billing'),
          expect.objectContaining({ error, executionTime: 500, runtimeSuccess: true })
        )
    }
  )

  it.each([
    ['cold', false],
    ['warm', false],
    ['failed renewal', false],
    ['cold', true],
    ['warm', true],
    ['failed renewal', true],
  ] as const)(
    'excludes E2B maintenance (%s, custom tool %s) from billing',
    async (mode, isCustomTool) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      const keepWarmTargetMs = mode === 'cold' ? 0 : 1000
      f.context.mockResolvedValueOnce(teamContext).mockResolvedValue(null)
      f.service.mockResolvedValue({ enabled: true, apiKey: 'mock', keepWarmTargetMs })
      const maintenance = vi.fn(async () => {
        vi.setSystemTime(Date.now() + 1000)
        if (mode === 'failed renewal') throw new Error('keep warm failed')
      })
      const kill = mode === 'cold' ? maintenance : vi.fn()
      f.sandbox.mockResolvedValue({
        sandboxId: 'sbx',
        jupyterUrl: 'https://mock.invalid',
        connectionConfig: {},
        runCode: Sandbox.prototype.runCode,
        setTimeout: vi
          .fn()
          .mockImplementationOnce(async () => {
            vi.setSystemTime(Date.now() + 2000)
          })
          .mockImplementationOnce(maintenance),
        kill,
      })
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          vi.setSystemTime(Date.now() + 500)
          return new Response(JSON.stringify({ type: 'stdout', text: '__TG_RESULT__=42' }))
        })
      )
      const response = await request('POST', 200, { ...workspace, isCustomTool, code: 'return 42' })
      await vi.advanceTimersByTimeAsync(keepWarmTargetMs)
      expect(response.output).toEqual({
        result: 42,
        stdout: '',
        executionTime: mode === 'cold' ? 1500 : 3500,
      })
      expect(fetch).toHaveBeenCalledOnce()
      expect(maintenance).toHaveBeenCalledOnce()
      expect(kill).toHaveBeenCalledOnce()
      expect(f.release).toHaveBeenCalledOnce()
      expect(f.accrue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          billingContext: teamContext,
          reason: 'function_execution',
          cost: 3,
        })
      )
    }
  )

  it.each([
    ['execution', 0, false],
    ['execution', 1000, false],
    ['execution', 0, true],
    ['execution', 1000, true],
    ['disconnect', 0, false],
    ['disconnect', 1000, false],
    ['disconnect', 0, true],
    ['disconnect', 1000, true],
    ['stderr', 0, false],
    ['result', 1000, false],
    ['error', 0, false],
    ['free', 1000, true],
    ['silent', 0, true],
    ['silent', 1000, true],
    ['request', 0, false],
    ['request', 1000, false],
    ['request', 0, true],
    ['request', 1000, true],
    ['gateway', 1000, true],
    ['unavailable', 0, false],
    ['unavailable', 1000, false],
    ['unavailable', 0, true],
    ['unavailable', 1000, true],
    ['missing', 0, true],
    ['missing', 1000, true],
  ] as const)('E2B %s (warm %i, kill fails %s)', async (stage, keepWarmTargetMs, killFails) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    f.context.mockResolvedValue(
      stage === 'free' ? { ...teamContext, rates: { functionExecutionChargeUsd: 0 } } : teamContext
    )
    f.service.mockResolvedValue({ enabled: true, apiKey: 'mock', keepWarmTargetMs })
    const runCode = vi.fn(Sandbox.prototype.runCode)
    const kill = vi.fn(async () => {
      vi.setSystemTime(Date.now() + 1000)
      if (killFails) throw new Error('termination unconfirmed')
    })
    f.sandbox.mockResolvedValue({
      sandboxId: 'sbx',
      jupyterUrl: 'https://mock.invalid',
      connectionConfig: { requestTimeoutMs: stage === 'request' ? 5000 : 0 },
      setTimeout: vi.fn(async () => {
        vi.setSystemTime(Date.now() + 2000)
      }),
      runCode,
      kill,
    })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (stage === 'request') {
        expect(url).toBe('https://mock.invalid/execute')
        expect(init.method).toBe('POST')
        vi.advanceTimersByTime(5000)
        init.signal?.throwIfAborted()
      }
      vi.setSystemTime(Date.now() + 30_000)
      const abort = new DOMException('Aborted', 'AbortError')
      if (stage === 'gateway') return new Response('Execution timed out', { status: 502 })
      if (stage === 'unavailable') return new Response('Service unavailable', { status: 503 })
      if (stage === 'missing') return new Response('missing sandbox', { status: 404 })
      if (stage === 'execution')
        return new Response(new ReadableStream({ start: (controller) => controller.error(abort) }))
      const type = stage === 'disconnect' || stage === 'free' ? 'stdout' : stage
      const output = { type, text: 'partial', name: 'Error', value: 'partial' }
      return new Response(
        new ReadableStream({
          start(controller) {
            if (stage !== 'silent')
              controller.enqueue(new TextEncoder().encode(`${JSON.stringify(output)}\n`))
          },
          pull: (controller) => controller.error(new TypeError('stream disconnected')),
        })
      )
    })
    const response = await request('POST', 500, {
      ...workspace,
      timeout: 180_000,
      code: 'return 42',
    })
    expect(response.success).toBe(false)
    const attempts = stage === 'missing' && keepWarmTargetMs ? 2 : 1
    expect(runCode).toHaveBeenCalledTimes(attempts)
    expect(runCode).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ timeoutMs: 30_000 })
    )
    expect(kill).toHaveBeenCalledTimes(attempts)
    const retained = killFails && stage !== 'missing'
    expect(f.release).toHaveBeenCalledTimes(retained ? 0 : 1)
    const noStream =
      stage === 'request' || stage === 'gateway' || stage === 'missing' || stage === 'unavailable'
    const billed = !noStream && stage !== 'free' && stage !== 'silent'
    if (noStream) {
      expect(response.error).toContain(
        {
          request: 'Request timed out',
          gateway: 'sandbox timeout',
          unavailable: '503',
          missing: 'missing sandbox',
        }[stage]
      )
    } else if (stage === 'execution') expect(response.error).toContain('Execution timed out')
    else {
      expect(response.error).toContain('stream disconnected')
      if (stage !== 'silent') expect(response.output.stdout).toContain('partial')
    }
    if (billed) {
      expect(f.accrue).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          billingContext: teamContext,
          reason: 'function_execution',
          cost: 180,
        })
      )
      expect(response.output.executionTime).toBe(30_000)
    } else expect(f.accrue).not.toHaveBeenCalled()
    if (!retained) return

    expect(f.triggerState).not.toHaveBeenCalled()
    expect(f.bind).toHaveBeenCalledOnce()
    const slot = { ...f.reserve.mock.calls[0][0], ...f.bind.mock.calls[0][0] }
    expect(slot.payload).toEqual({ sandboxId: 'sbx' })
    f.active.mockResolvedValue([slot])
    const info = vi
      .fn()
      .mockResolvedValueOnce({ state: 'running' })
      .mockRejectedValueOnce(new Error('unknown'))
      .mockRejectedValueOnce(new SandboxNotFoundError('gone'))
    vi.spyOn(Sandbox, 'getInfo').mockImplementation(info)
    const next = { ...workspace, code: 'return 7' }
    await request('POST', 429, next)
    vi.setSystemTime(Date.now() + 90_000)
    await request('POST', 429, next)
    await request('POST', 429, next)
    expect(info).toHaveBeenCalledTimes(2)
    expect(f.release).not.toHaveBeenCalled()
    expect(f.reserve).toHaveBeenCalledOnce()

    f.release.mockImplementationOnce(async () => {
      f.active.mockResolvedValue([])
      return [slot]
    })
    const setTimeout = vi.fn()
    f.sandbox.mockResolvedValue({
      sandboxId: 'new',
      runCode: async () => {
        setTimeout.mockRejectedValue(new Error('keep warm failed'))
        return { text: '__TG_RESULT__=7' }
      },
      setTimeout,
      kill: vi.fn().mockRejectedValue(new Error('cleanup failed after completion')),
    })
    expect((await request('POST', 200, next)).output.result).toBe(7)
    expect(info).toHaveBeenLastCalledWith('sbx', { apiKey: 'mock' })
    expect(f.release).toHaveBeenCalledTimes(2)
    expect(runCode).toHaveBeenCalledOnce()
    expect(f.accrue).toHaveBeenCalledTimes(billed ? 1 : 0)
  })

  it.each(['reuse', 'expired', 'unavailable'])(
    'renews the warm E2B lifetime before a longer call (%s)',
    async (status) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      f.context.mockResolvedValue(teamContext)
      f.service.mockResolvedValue({
        enabled: true,
        apiKey: 'mock',
        keepWarmTargetMs: 600_000,
        keepWarmCapMs: 300_000,
      })
      const tier = (seconds: number) =>
        f.subscription.mockResolvedValue({
          tier: { concurrencyLimit: 1, workflowExecutionTimeLimitSeconds: seconds },
        })
      let deadline = Date.now() + 300_000
      const setTimeout = vi.fn(async (ms: number) => {
        deadline = Date.now() + ms
      })
      const runCode = vi.fn(async (_code: string, { timeoutMs }: { timeoutMs: number }) => {
        if (Date.now() + timeoutMs > deadline) throw new Error('sandbox lifetime too short')
        vi.setSystemTime(Date.now() + 500)
        return { text: '__TG_RESULT__=42' }
      })
      const kill = vi.fn()
      f.sandbox
        .mockResolvedValueOnce({ sandboxId: 'first', setTimeout, runCode, kill })
        .mockResolvedValueOnce({ sandboxId: 'second', setTimeout, runCode, kill })
      const call = { ...workspace, code: 'return 42', timeout: 180_000 }
      tier(10)
      await request('POST', 200, call)
      await vi.advanceTimersByTimeAsync(299_000)
      expect(deadline - Date.now()).toBe(1000)
      tier(180)
      if (status === 'expired')
        setTimeout.mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 2000)
          throw new SandboxNotFoundError('expired')
        })
      if (status === 'unavailable') setTimeout.mockRejectedValueOnce(new Error('renewal failed'))
      const rejected = status === 'unavailable'
      try {
        const response = await request('POST', rejected ? 500 : 200, call)
        if (rejected) expect(response.error).toContain('renewal failed')
        else expect(response.output.result).toBe(42)
        expect(f.sandbox).toHaveBeenCalledTimes(status === 'expired' ? 2 : 1)
        expect(runCode).toHaveBeenCalledTimes(rejected ? 1 : 2)
        expect(f.accrue).toHaveBeenCalledTimes(rejected ? 1 : 2)
        expect(f.accrue).toHaveBeenLastCalledWith(expect.objectContaining({ cost: 3 }))
        expect(f.release).toHaveBeenCalledTimes(2)
      } finally {
        await vi.advanceTimersByTimeAsync(300_000)
      }
      expect(kill).toHaveBeenCalledTimes(status === 'expired' ? 2 : 1)
    }
  )

  it.each([
    ['cancellation', 402, null],
    ['write loss', 403, null],
    ['lower limit', 200, 5_000],
    ['higher limit', 200, 45_000],
  ] as const)(
    'rechecks %s after a same-actor warm sandbox wait',
    async (change, status, timeoutMs) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
      f.context.mockResolvedValue(teamContext)
      f.subscription.mockResolvedValue({
        tier: { concurrencyLimit: 2, workflowExecutionTimeLimitSeconds: 30 },
      })
      f.service.mockResolvedValue({
        enabled: true,
        apiKey: 'mock',
        maxConcurrentWarmSandboxes: 1,
        keepWarmTargetMs: 10,
      })
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const runCode = vi.fn(async () => {
        await held
        clock.mockReturnValue(Date.now() + 500)
        return { text: '__TG_RESULT__=42' }
      })
      const kill = vi.fn()
      f.sandbox.mockResolvedValue({ sandboxId: 'shared', runCode, kill, setTimeout: vi.fn() })
      const first = request('POST', 200, { ...workspace, code: 'return 42' })
      await vi.waitFor(() => expect(runCode).toHaveBeenCalledOnce())
      const second = request('POST', status, {
        ...workflow,
        isCustomTool: true,
        timeout: 45_000,
        code: 'return 42',
      })
      await vi.waitFor(() => expect(f.service).toHaveBeenCalledTimes(4))
      expect(f.reserve).toHaveBeenCalledTimes(2)
      expect(runCode).toHaveBeenCalledOnce()
      if (change === 'write loss') f.access.mockResolvedValue({ canWrite: false })
      f.subscription.mockResolvedValue(
        change === 'cancellation'
          ? null
          : {
              tier: {
                concurrencyLimit: 1,
                workflowExecutionTimeLimitSeconds: change === 'lower limit' ? 5 : 60,
                functionExecutionMultiplier: '99',
              },
            }
      )
      release()
      const [, result] = await Promise.all([first, second]).finally(() =>
        vi.waitFor(() => expect(kill).toHaveBeenCalledOnce())
      )
      expect(result.success).toBe(status === 200)
      expect(f.sandbox).toHaveBeenCalledOnce()
      expect(f.release).toHaveBeenCalledTimes(2)
      expect(runCode).toHaveBeenCalledTimes(timeoutMs ? 2 : 1)
      expect(f.accrue).toHaveBeenCalledTimes(timeoutMs ? 2 : 1)
      if (timeoutMs) {
        expect(runCode).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ timeoutMs })
        )
        expect(f.accrue).toHaveBeenLastCalledWith(
          expect.objectContaining({ billingContext: teamContext, cost: 6 })
        )
      }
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

  it('keeps spend, local and provider capacity rejections unbilled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    f.context.mockResolvedValue({ rates: { functionExecutionChargeUsd: 2 } })
    const call = { ...workspace, code: 'return 42', pendingExecutionId: 'running' }
    f.usage.mockResolvedValueOnce({ isExceeded: true, message: 'Usage limit exceeded' })
    expect(await request('POST', 402, call)).toMatchObject({ error: 'Usage limit exceeded' })
    f.local.mockImplementationOnce(() => {
      vi.setSystemTime(Date.now() + 500)
      return { maxConcurrentExecutions: 0 }
    })
    expect(await request('POST', 503, call)).toMatchObject({
      error: expect.stringContaining('at capacity'),
    })
    f.service.mockResolvedValue({ enabled: true, apiKey: 'mock' })
    f.active.mockResolvedValue([{ id: 'running' }])
    expect(await request('POST', 429, call)).toMatchObject({
      error: 'Execution concurrency limit reached',
    })
    expect(f.reserve).not.toHaveBeenCalled()
    expect(f.sandbox).not.toHaveBeenCalled()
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
