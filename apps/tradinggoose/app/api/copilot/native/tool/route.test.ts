/** @vitest-environment node */
import { RunFenceConflictError } from '@mastra/core/storage'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { generateCopilotWorkerToken, generateInternalToken } from '@/lib/auth/internal-token'
import { drainCopilotWork } from '@/lib/copilot/agent/lifecycle'
import type { CopilotJob, CopilotWorkerPrepared } from '@/lib/copilot/agent/worker-contract'
import { CopilotRunCancelled, NativeTargetError } from '@/lib/copilot/native/errors'
import { readSseData } from '@/lib/events/stream'
import { POST } from './route'

const { handler, after } = vi.hoisted(() => ({ handler: vi.fn(), after: vi.fn() }))
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after,
}))
vi.mock('@/lib/copilot/agent/worker-server', () => ({ handleCopilotWorkerOperation: handler }))
const identity = {
  actorUserId: 'actor',
  workspaceId: 'workspace',
  jobId: 'job',
  threadId: 'thread',
  runId: 'run',
}
const fence = { runId: 'thread-owner', ownerId: identity.runId, generation: 1 }
const target = {
  threadId: identity.threadId,
  runId: identity.runId,
  resourceId: 'resource',
  toolName: 'list_workflows',
  toolCallId: 'selected-call',
}
const input = { stage: 'studio', fence, target }
const job: CopilotJob = {
  actorUserId: identity.actorUserId,
  jobId: identity.jobId,
  threadId: identity.threadId,
  runId: identity.runId,
  messageId: 'message',
  toolContexts: [],
  request: {
    command: 'message',
    requestId: '328ef60d-359d-4de0-99d4-5af8e5423c38',
    workspaceId: identity.workspaceId,
    model: 'openai/gpt-5',
  },
}
const prepared: CopilotWorkerPrepared = {
  run: {
    runId: identity.runId,
    threadId: identity.threadId,
    scope: { actorUserId: identity.actorUserId, workspaceId: identity.workspaceId },
    model: 'openai/gpt-5',
    accessLevel: 'limited',
  },
  contexts: [{ type: 'docs', tag: '@docs', content: '[]' }],
  model: { providerId: 'openai', modelId: 'gpt-5', apiKey: 'synthetic-turn-key' },
}
const preparation = { operation: 'prepare', input: { fence }, job }

beforeEach(() => {
  vi.stubGlobal('__TRADINGGOOSE_COPILOT__', undefined)
  vi.stubEnv('INTERNAL_API_SECRET', 'test-internal-signing-secret-123456')
  after.mockClear()
  handler.mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const envelope = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ identity, operation: 'active', input: { fence }, ...fields })

async function request(token?: string, body: Record<string, unknown> = {}, signal?: AbortSignal) {
  return POST(
    new Request('https://studio.example.test/api/copilot/native/tool', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: envelope(body),
      signal,
    })
  )
}

it.each(['missing', 'ordinary-internal', 'invalid'])(
  'rejects %s authentication before business operations',
  async (kind) => {
    const token =
      kind === 'ordinary-internal'
        ? await generateInternalToken(identity.actorUserId)
        : kind === 'invalid'
          ? 'invalid'
          : undefined
    expect((await request(token)).status).toBe(401)
    expect(handler).not.toHaveBeenCalled()
  }
)
it.each(['actorUserId', 'workspaceId', 'jobId', 'threadId', 'runId'])(
  'rejects a changed %s scope',
  async (field) => {
    const token = await generateCopilotWorkerToken(identity, envelope())
    expect((await request(token, { identity: { ...identity, [field]: 'another' } })).status).toBe(
      401
    )
    expect(handler).not.toHaveBeenCalled()
  }
)
it('admits an authenticated scope and disables caching', async () => {
  const token = await generateCopilotWorkerToken(identity, envelope())
  const response = await request(token)
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(handler).toHaveBeenCalledExactlyOnceWith(
    identity,
    'active',
    { fence },
    expect.any(AbortSignal)
  )
})
it('returns HTTP 409 for a stale worker ownership claim', async () => {
  handler.mockRejectedValueOnce(
    new Error('Ownership lost', { cause: new RunFenceConflictError(fence, 'active') })
  )
  const response = await request(await generateCopilotWorkerToken(identity, envelope()))
  expect(await response.json()).toMatchObject({
    status: 'refused',
    error: { code: 'STALE_TARGET' },
  })
  expect(response.status).toBe(409)
})
it('uses the signed model for completion accounting without requiring a current lease in its envelope', async () => {
  const input = { attemptId: 'run:attempt:1:0', usage: { inputTokens: 12, outputTokens: 3 } }
  const token = await generateCopilotWorkerToken(
    { ...identity, model: 'openai/model' },
    envelope({ operation: 'usage.record', input })
  )
  const cost = { total: 0.01 }
  handler.mockResolvedValueOnce(cost)
  const response = await request(token, { operation: 'usage.record', input })
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ result: cost })
  expect(handler).toHaveBeenCalledExactlyOnceWith(
    { ...identity, model: 'openai/model' },
    'usage.record',
    input,
    expect.any(AbortSignal)
  )
})

it('binds the operation, generation, and target to the signed request', async () => {
  const token = await generateCopilotWorkerToken(identity, envelope({ operation: 'tool', input }))
  for (const fields of [
    { operation: 'cancel', input: {} },
    { operation: 'tool', input: { ...input, target: { ...target, toolCallId: 'different' } } },
    { operation: 'tool', input: { ...input, fence: { ...fence, generation: 2 } } },
  ])
    expect((await request(token, fields)).status).toBe(401)
  const forged = { operation: 'tool', input: { ...input, originalArgs: {}, accessLevel: 'full' } }
  const signed = await generateCopilotWorkerToken(identity, envelope(forged))
  expect((await request(signed, forged)).status).toBe(422)
  expect(handler).not.toHaveBeenCalled()
})

it.each([{ operation: 'tool', input }, preparation])(
  'registers the held $operation for shutdown after its SSE observer disconnects',
  async (body) => {
    vi.useFakeTimers()
    let finish!: () => void
    handler.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    const response = await request(await generateCopilotWorkerToken(identity, envelope(body)), body)
    const reader = response.body!.getReader()
    await reader.read()
    await reader.cancel()
    expect(handler.mock.calls[0][3].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(after).toHaveBeenCalledOnce()
    const settled = vi.fn()
    const drain = drainCopilotWork().then(settled)
    const afterDrain = after.mock.calls[0][0]()
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    finish()
    await Promise.all([drain, afterDrain])
    expect(settled).toHaveBeenCalledOnce()
    expect(handler).toHaveBeenCalledOnce()
  }
)

it('holds a completed tool handback until Next finishes its HTTP response', async () => {
  const frame = { generation: 2, response: { result: 'finished' } }
  handler.mockResolvedValueOnce(frame)
  const body = { operation: 'tool', input }
  const response = await request(await generateCopilotWorkerToken(identity, envelope(body)), body)
  expect(await response.text()).toContain(`data: ${JSON.stringify(frame)}\n\n`)
  const settled = vi.fn()
  const drain = drainCopilotWork().then(settled)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(settled).not.toHaveBeenCalled()
  await after.mock.calls[0][0]()
  await drain
  expect(settled).toHaveBeenCalledOnce()
})

it('streams initial and periodic preparation heartbeats before exactly one result and cleans up', async () => {
  vi.useFakeTimers()
  let finish!: (value: CopilotWorkerPrepared) => void
  handler.mockReturnValueOnce(
    new Promise<CopilotWorkerPrepared>((resolve) => {
      finish = resolve
    })
  )
  const response = await request(
    await generateCopilotWorkerToken(identity, envelope(preparation)),
    preparation
  )
  expect(response.headers.get('content-type')).toBe('text/event-stream')
  expect(response.headers.get('cache-control')).toBe('no-store, no-transform')
  expect(response.headers.get('x-accel-buffering')).toBe('no')
  expect(handler).toHaveBeenCalledExactlyOnceWith(
    job,
    'prepare',
    { fence },
    expect.any(AbortSignal)
  )
  const signal = handler.mock.calls[0][3] as AbortSignal
  const removeListener = vi.spyOn(signal, 'removeEventListener')
  const reader = response.body!.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(': keepalive\n\n')
  for (let elapsed = 25_000; elapsed <= 75_000; elapsed += 25_000) {
    await vi.advanceTimersByTimeAsync(25_000)
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(': keepalive\n\n')
  }
  await vi.advanceTimersByTimeAsync(15_000)
  finish(prepared)
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(
    `data: ${JSON.stringify({ result: prepared })}`
  )
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('\n\n')
  expect((await reader.read()).done).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
})

it.each([
  [new NativeTargetError('Current job refused', 403), 'FORBIDDEN', 403],
  [new CopilotRunCancelled(), 'RUN_CANCELLED', 409],
  [new RunFenceConflictError(fence, 'prepare'), 'STALE_TARGET', 409],
  [new Error('Preparation failed'), 'GENERATION_FAILED', 503],
] as const)('streams preparation failure codes and status for %s', async (error, code, status) => {
  vi.useFakeTimers()
  handler.mockRejectedValueOnce(error)
  const response = await request(
    await generateCopilotWorkerToken(identity, envelope(preparation)),
    preparation
  )
  const frames = []
  for await (const event of readSseData(response.body!)) frames.push(JSON.parse(event))
  expect(frames).toEqual([{ failure: expect.any(String), code, status }])
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['before preparation', 'during preparation'] as const)(
  'stops heartbeats on abort %s and drains preparation',
  async (when) => {
    vi.useFakeTimers()
    let finish!: () => void
    handler.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    const abort = new AbortController()
    if (when === 'before preparation') abort.abort()
    const response = await request(
      await generateCopilotWorkerToken(identity, envelope(preparation)),
      preparation,
      abort.signal
    )
    const reader = response.body!.getReader()
    await reader.read()
    abort.abort()
    expect(vi.getTimerCount()).toBe(0)
    expect(handler.mock.calls[0][3].aborted).toBe(true)
    finish()
    await after.mock.calls[0][0]()
    expect((await reader.read()).done).toBe(true)
  }
)

it.each([
  [{ ...preparation, job: undefined }, 422],
  [{ ...preparation, job: { ...job, actorUserId: 'other-actor' } }, 403],
] as const)('rejects invalid preparation scope before streaming', async (body, status) => {
  const response = await request(await generateCopilotWorkerToken(identity, envelope(body)), body)
  expect(response.status).toBe(status)
  expect(response.headers.get('content-type')).toContain('application/json')
  expect(handler).not.toHaveBeenCalled()
  expect(after).not.toHaveBeenCalled()
})
