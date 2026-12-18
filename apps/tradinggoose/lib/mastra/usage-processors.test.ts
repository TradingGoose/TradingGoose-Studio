/** @vitest-environment node */
import './__test-utils__/managed-services'
import { Agent } from '@mastra/core/agent'
import { ModelRouterLanguageModel } from '@mastra/core/llm'
import { Mastra } from '@mastra/core/mastra'
import type { OutputProcessor } from '@mastra/core/processors'
import { InMemoryStore } from '@mastra/core/storage'
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock'
import { createTool } from '@mastra/core/tools'
import { Memory } from '@mastra/memory'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { projectNativeMessage } from './messages'
import { prepareNativeModelRequest } from './native-request'
import { createModelUsageAccounting } from './request'
import { assertNativeCompletion } from './result'
import { usageProcessors } from './usage-processors'

const billing = vi.hoisted(() => ({
  admit: vi.fn(),
  begin: vi.fn(),
  record: vi.fn(),
  contact: vi.fn(),
}))
vi.mock('@/lib/billing/model-usage', () => ({
  assertModelUsageAllowed: billing.admit,
  beginWorkflowModelUsage: billing.begin,
  recordModelUsage: billing.record,
}))
const scope = {
  actorUserId: 'actor',
  funding: 'account' as const,
  runId: 'run',
  purpose: 'copilot',
  model: 'openai/gpt-4.1',
}
const workflow = {
  ...scope,
  purpose: 'workflow',
  workspaceId: 'ws',
  workflowId: 'wf',
  executionId: 'exec',
}
const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 }
type NativeStreamPart = Awaited<
  ReturnType<MastraLanguageModelV2Mock['doStream']>
>['stream'] extends ReadableStream<infer Part>
  ? Part
  : never

beforeEach(() => {
  vi.clearAllMocks()
  billing.admit.mockResolvedValue(undefined)
  billing.begin.mockResolvedValue(false)
  billing.record.mockImplementation(async (_scope, _usage, cost) => cost)
})
afterEach(() => vi.unstubAllGlobals())

async function generate(
  finishReason: 'stop' | 'content-filter' | 'error' = 'stop',
  reportedUsage = usage
) {
  const model = new MastraLanguageModelV2Mock({
    doGenerate: async () => {
      billing.contact()
      return {
        content: [{ type: 'text', text: 'answer' }],
        usage: reportedUsage,
        finishReason,
        warnings: [],
      }
    },
  })
  const request = await prepareNativeModelRequest(scope, {
    model: { providerId: 'openai', modelId: 'gpt-4.1', apiKey: 'fixture' },
    accounting: createModelUsageAccounting(scope),
  })
  const agent = new Agent({
    id: 'usage-test',
    name: 'Usage test',
    instructions: '',
    model,
  })
  const [outcome] = await Promise.allSettled([agent.generate('hello', request.options)])
  return { ...request.usage, outcome }
}

it('admits and bills each native attempt once', async () => {
  const accounting = await generate()
  await accounting.verifyComplete()
  expect(billing.admit).toHaveBeenCalledExactlyOnceWith(scope)
  expect(billing.begin).toHaveBeenCalledExactlyOnceWith(
    scope,
    expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/)
  )
  expect(billing.record).toHaveBeenCalledExactlyOnceWith(
    scope,
    usage,
    accounting.getCost(),
    expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/)
  )
  expect(billing.admit.mock.invocationCallOrder[0]).toBeLessThan(
    billing.contact.mock.invocationCallOrder[0]
  )
  expect(accounting.getUsage()).toEqual(usage)
  expect(accounting.getCost().total).toBeCloseTo(0.000028)
  expect(billing.record.mock.calls[0][3]).toBe(billing.begin.mock.calls[0][1])
})

it('awaits durable attempt ownership before native contact and completes the same occurrence', async () => {
  let admit!: (owned: boolean) => void
  billing.begin.mockReturnValue(
    new Promise<boolean>((resolve) => {
      admit = resolve
    })
  )
  const generating = generate()
  await vi.waitFor(() => expect(billing.begin).toHaveBeenCalledOnce())
  expect(billing.contact).not.toHaveBeenCalled()
  expect(billing.record).not.toHaveBeenCalled()
  admit(true)
  const accounting = await generating
  await accounting.verifyComplete()
  expect(billing.contact).toHaveBeenCalledOnce()
  expect(billing.record.mock.calls[0][3]).toBe(billing.begin.mock.calls[0][1])
})

it('separates provider invocations that reuse the same run label', async () => {
  const first = await generate()
  const second = await generate()
  await first.verifyComplete()
  await second.verifyComplete()
  const ids = billing.begin.mock.calls.map((call) => call[1])
  expect(ids).toEqual([
    expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/),
    expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/),
  ])
  expect(new Set(ids).size).toBe(2)
  expect(billing.record.mock.calls.map((call) => call[3])).toEqual(ids)
  expect(billing.begin.mock.calls.every(([selected]) => selected.runId === scope.runId)).toBe(true)
  expect(billing.record.mock.calls.every(([selected]) => selected.runId === scope.runId)).toBe(true)
})

it.each([
  ['account', 1, true],
  ['byok', 1, true],
  ['account', 0, false],
] as const)(
  'retains recovered usage and closes only owned attempts (%s, %i cached reads, owned=%s)',
  async (funding, cachedInputTokens, owned) => {
    billing.begin.mockResolvedValue(owned)
    const request = { ...(owned ? workflow : scope), funding }
    const accounting = await usageProcessors(request, createModelUsageAccounting(request))
    const storage = new InMemoryStore()
    const memory = new Memory({ storage })
    const threadId = `native-recovery:${funding}`
    const recoveredUsage = { ...usage, cachedInputTokens }
    const availableTotal = cachedInputTokens ? 0.0000265 : 0.000028
    const transient = Object.assign(new Error('Transient provider stream failure'), {
      isRetryable: true,
      statusCode: 503,
    })
    const agent = new Agent({
      id: 'native-recovery',
      name: 'Native recovery',
      instructions: '',
      memory,
      model: new MastraLanguageModelV2Mock({
        doStream: async () => {
          billing.contact()
          return {
            stream: simulateReadableStream<NativeStreamPart>({
              chunks:
                billing.contact.mock.calls.length === 1
                  ? [
                      { type: 'stream-start', warnings: [] },
                      { type: 'text-start', id: 'failed-answer' },
                      { type: 'text-delta', id: 'failed-answer', delta: 'Wrong partial. ' },
                      { type: 'error', error: transient },
                    ]
                  : [
                      { type: 'stream-start', warnings: [] },
                      { type: 'text-start', id: 'answer' },
                      { type: 'text-delta', id: 'answer', delta: 'Recovered answer' },
                      { type: 'text-end', id: 'answer' },
                      { type: 'finish', usage: recoveredUsage, finishReason: 'stop' },
                    ],
            }),
          }
        },
      }),
      inputProcessors: accounting.inputProcessors,
      outputProcessors: accounting.outputProcessors.map(
        (processor): OutputProcessor => ({
          ...processor,
          async processOutputStep(args) {
            await processor.processOutputStep!(args)
            return processor.processOutputStep!(args)
          },
        })
      ),
    })
    const streamed = await agent.stream('hello', {
      runId: scope.runId,
      memory: { thread: threadId, resource: scope.actorUserId },
    })
    const result = await streamed.getFullOutput()
    expect(result.text).toBe('Recovered answer')
    await accounting.verifyComplete()
    expect(billing.contact).toHaveBeenCalledTimes(2)
    expect(billing.begin.mock.calls.map((call) => call[1])).toEqual([
      expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/),
      expect.stringMatching(/^run:[0-9a-f-]{36}:0:1$/),
    ])
    expect(accounting.getUsage()).toEqual(recoveredUsage)
    expect(accounting.getCost()).toMatchObject({
      status: 'partial',
      currency: 'USD',
      availableTotal,
      ...(funding === 'byok' ? { accountCost: null } : {}),
    })
    const [first, retry] = billing.begin.mock.calls.map((call) => call[1])
    expect(billing.record.mock.calls.map((call) => call[3])).toEqual(
      owned ? [first, retry] : [retry]
    )
    if (owned)
      expect(billing.record).toHaveBeenCalledWith(request, {}, { status: 'unavailable' }, first)
    expect(billing.record.mock.calls.at(-1)?.[0]).toMatchObject({ funding })
    const persisted = await (await storage.getStore('memory'))!.listMessages({
      threadId,
      resourceId: scope.actorUserId,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    })
    const assistant = persisted.messages.filter((message) => message.role === 'assistant').at(-1)!
    const reloaded = projectNativeMessage(assistant)
    expect(reloaded.runId).toBe(scope.runId)
    expect(reloaded.usage).toStrictEqual({
      ...recoveredUsage,
      ...(cachedInputTokens ? { cacheStatus: 'hit' } : {}),
    })
    expect(assistant.content.metadata?.cost).toEqual({
      status: 'partial',
      currency: 'USD',
      availableTotal,
    })
    expect(reloaded.cost).toEqual(assistant.content.metadata?.cost)
  }
)

it.each(['admit', 'begin'] as const)('stops model contact when %s fails', async (operation) => {
  const failure = new Error('Usage admission failed')
  billing[operation].mockRejectedValue(failure)
  const accounting = await generate()
  await expect(accounting.verifyComplete()).rejects.toBe(failure)
  expect(billing.contact).not.toHaveBeenCalled()
  expect(billing.record).not.toHaveBeenCalled()
})

it.each(['complete', 'suspend', 'abort'] as const)(
  'persists native response run identity through %s',
  async (outcome) => {
    const storage = new InMemoryStore()
    const memory = new Memory({ storage })
    const abort = new AbortController()
    const accounting = await usageProcessors(scope, createModelUsageAccounting(scope))
    const step = vi.fn(accounting.outputProcessors[0].processOutputStep!)
    const execute = vi.fn(async () => ({ success: true }))
    const agent = new Agent({
      id: 'run-identity',
      name: 'Run identity',
      instructions: '',
      memory,
      model: new MastraLanguageModelV2Mock({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'commentary' },
              { type: 'text-delta', id: 'commentary', delta: 'Looking up' },
              { type: 'text-end', id: 'commentary' },
              {
                type: 'tool-call',
                toolCallId: 'functions.lookup:0',
                toolName: 'lookup',
                input: '{}',
              },
              { type: 'finish', usage, finishReason: 'tool-calls' },
            ],
          }),
        }),
      }),
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Lookup',
          inputSchema: z.object({}),
          requireApproval: outcome === 'suspend',
          execute,
        }),
      },
      inputProcessors: accounting.inputProcessors,
      outputProcessors: [{ ...accounting.outputProcessors[0], processOutputStep: step }],
    })
    new Mastra({
      agents: { agent },
      storage,
      recovery: { workflows: 'off', durableAgents: 'off' },
    })
    const options = {
      memory: { thread: 'run-identity', resource: scope.actorUserId },
      savePerStep: true,
      maxSteps: 1,
      abortSignal: abort.signal,
    }
    await (
      await agent.stream('Look up', {
        ...options,
        runId: scope.runId,
        onChunk: async (chunk) => {
          if (outcome === 'abort' && chunk.type === 'tool-call') abort.abort()
        },
      })
    ).getFullOutput()
    const readResponses = async () =>
      (
        await (await storage.getStore('memory'))!.listMessages({
          threadId: 'run-identity',
          resourceId: scope.actorUserId,
          perPage: false,
          orderBy: { field: 'createdAt', direction: 'ASC' },
        })
      ).messages.filter((message) => message.role === 'assistant')
    const response = (await readResponses())[0]
    expect(response).toBeDefined()
    expect(projectNativeMessage(response).runId).toBe(scope.runId)
    if (outcome !== 'abort')
      expect(response.content.parts).toContainEqual(
        expect.objectContaining({ type: 'tool-invocation' })
      )
    expect(step).toHaveBeenCalledTimes(outcome === 'abort' ? 0 : 1)
    expect(execute).toHaveBeenCalledTimes(outcome === 'complete' ? 1 : 0)
    if (outcome === 'complete') {
      const runId = `${scope.runId}-next`
      const next = await usageProcessors(
        { ...scope, runId },
        createModelUsageAccounting({ ...scope, runId })
      )
      await (
        await agent.stream('Look up again', {
          ...options,
          runId,
          inputProcessors: next.inputProcessors,
          outputProcessors: next.outputProcessors,
        })
      ).getFullOutput()
      const calls = (await readResponses()).filter((message) =>
        message.content.parts.some((part) => part.type === 'tool-invocation')
      )
      expect(calls.map((message) => projectNativeMessage(message).runId)).toEqual([
        scope.runId,
        runId,
      ])
    }
  }
)

it.each([
  { model: 'openai/gpt-4.1', isByok: false, audio: 0, total: 0.0028 },
  { model: 'openai/gpt-4.1', isByok: true, audio: 0, total: 0.0028 },
  { model: 'openai/gpt-audio', isByok: false, audio: 900, total: 0.03005 },
])(
  'bills and persists native standard usage for $model (BYOK=$isByok)',
  async ({ model, isByok, audio, total }) => {
    const nativeScope = { ...scope, model: `openrouter/${model}` }
    const accounting = await usageProcessors(nativeScope, createModelUsageAccounting(nativeScope))
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            `data: ${JSON.stringify({
              id: 'usage-response',
              choices: [{ index: 0, delta: { content: 'Answer' }, finish_reason: 'stop' }],
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 100,
                total_tokens: 1100,
                prompt_tokens_details: { cached_tokens: 0, audio_tokens: audio },
                cost: 99,
                is_byok: isByok,
                cost_details: { upstream_inference_cost: 25 },
              },
            })}\n\ndata: [DONE]\n\n`,
            { headers: { 'content-type': 'text/event-stream' } }
          )
      )
    )
    const agent = new Agent({
      id: 'standard-cost-test',
      name: 'Standard cost test',
      instructions: '',
      model: new ModelRouterLanguageModel({
        providerId: 'openrouter',
        modelId: model,
        apiKey: 'test-key',
      }),
      inputProcessors: accounting.inputProcessors,
      outputProcessors: accounting.outputProcessors,
    })
    const result = await (
      await agent.stream('Answer', { runId: nativeScope.runId, maxSteps: 1 })
    ).getFullOutput()
    await accounting.verifyComplete()
    expect(fetch).toHaveBeenCalledOnce()
    expect(result.providerMetadata).toMatchObject({
      openrouter: { usage: { cost: 99, costDetails: { upstreamInferenceCost: 25 } } },
    })
    expect(result.usage).toMatchObject({ raw: { raw: { is_byok: isByok } } })
    const cost = accounting.getCost()
    expect(cost.currency).toBe('USD')
    expect(cost.total).toBeCloseTo(total)
    const assistant = result.messages.find((message) => message.role === 'assistant')!
    expect(assistant.content.metadata?.cost).toEqual({
      input: cost.input,
      output: cost.output,
      total: cost.total,
      currency: 'USD',
    })
    expect(projectNativeMessage(assistant).cost).toEqual(assistant.content.metadata?.cost)
    expect(billing.admit).toHaveBeenCalledExactlyOnceWith(nativeScope)
    expect(billing.record).toHaveBeenCalledExactlyOnceWith(
      nativeScope,
      expect.objectContaining({ inputTokens: 1000, outputTokens: 100, totalTokens: 1100 }),
      cost,
      expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/)
    )
  }
)

it.each(['generate', 'stream'] as const)(
  'blocks tool execution after failed billing in %s',
  async (mode) => {
    const failure = new Error('Usage write failed')
    billing.record.mockRejectedValue(failure)
    const accounting = await usageProcessors(scope, createModelUsageAccounting(scope))
    const execute = vi.fn(async () => ({ success: true }))
    const agent = new Agent({
      id: 'usage-tool-test',
      name: 'Usage tool test',
      instructions: '',
      model: new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
          content: [{ type: 'tool-call', toolCallId: 'effect', toolName: 'effect', input: '{}' }],
          usage,
          finishReason: 'tool-calls',
          warnings: [],
        }),
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: 'effect', toolName: 'effect', input: '{}' },
              { type: 'finish', usage, finishReason: 'tool-calls' },
            ],
          }),
        }),
      }),
      tools: {
        effect: createTool({
          id: 'effect',
          description: 'Effect',
          inputSchema: z.object({}),
          execute,
        }),
      },
    })
    const options = {
      runId: scope.runId,
      maxSteps: 2,
      inputProcessors: accounting.inputProcessors,
      outputProcessors: accounting.outputProcessors,
    }
    try {
      if (mode === 'generate') await agent.generate('Run the effect', options)
      else await (await agent.stream('Run the effect', options)).getFullOutput()
    } catch {
      // Either native failure representation must stop execution before tool dispatch.
    }
    await expect(accounting.verifyComplete()).rejects.toBe(failure)
    expect(accounting.getUsage()).toEqual(usage)
    expect(billing.record).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()

    // The same valid tool call runs when its centralized accounting succeeds.
    billing.record.mockImplementation(async (_scope, _usage, cost) => cost)
    const allowed = await usageProcessors(
      { ...scope, runId: `${scope.runId}-allowed` },
      createModelUsageAccounting({ ...scope, runId: `${scope.runId}-allowed` })
    )
    const allowedOptions = {
      ...options,
      runId: `${scope.runId}-allowed`,
      inputProcessors: allowed.inputProcessors,
      outputProcessors: allowed.outputProcessors,
    }
    if (mode === 'generate') await agent.generate('Run the effect', allowedOptions)
    else await (await agent.stream('Run the effect', allowedOptions)).getFullOutput()
    await allowed.verifyComplete()
    expect(execute).toHaveBeenCalled()
  }
)

it.each([
  [800, 'hit', 0.0016],
  [0, 'miss', 0.0028],
] as const)(
  'persists %i cache reads as %s and prices them once',
  async (reads, cacheStatus, cost) => {
    const reported = {
      inputTokens: 1000,
      outputTokens: 100,
      totalTokens: 1100,
      cachedInputTokens: reads,
    }
    const accounting = await generate('stop', reported)
    await accounting.verifyComplete()
    expect(accounting.getUsage()).toEqual(reported)
    if (accounting.outcome.status === 'rejected') throw accounting.outcome.reason
    const reply = accounting.outcome.value.messages.find((message) => message.role === 'assistant')!
    expect(projectNativeMessage(reply).usage).toEqual({ ...reported, cacheStatus })
    expect(accounting.getCost().total).toBeCloseTo(cost)
    expect(billing.record).toHaveBeenCalledExactlyOnceWith(
      scope,
      reported,
      accounting.getCost(),
      expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/)
    )
  }
)

it.each([
  { reads: [0, undefined], observed: 0, status: undefined },
  { reads: [undefined, 0], observed: 0, status: undefined },
  { reads: [1, undefined], observed: 1, status: 'hit' },
  { reads: [undefined, 1], observed: 1, status: 'hit' },
  { reads: [0, 0], observed: 0, status: 'miss' },
  { reads: [undefined, undefined], observed: undefined, status: undefined },
  { reads: [0, undefined, 0], observed: 0, status: undefined },
])(
  'combines cache reads $reads on one saved assistant message',
  async ({ reads, observed, status }) => {
    const storage = new InMemoryStore()
    const nativeScope = { ...scope, model: 'openai/gpt-6.1-sol' }
    const accounting = await usageProcessors(nativeScope, createModelUsageAccounting(nativeScope))
    const reports = reads.map((count) => ({
      inputTokens: 100,
      outputTokens: 2,
      totalTokens: 102,
      cacheCreationInputTokens: 10,
      ...(count !== undefined && { cachedInputTokens: count }),
    }))
    let step = 0
    const lookup = vi.fn(async () => 'Result')
    const agent = new Agent({
      id: 'cache-steps',
      name: 'Cache steps',
      instructions: '',
      memory: new Memory({ storage }),
      model: new MastraLanguageModelV2Mock({
        doStream: async () => {
          const index = step++
          const last = index === reports.length - 1
          const id = String(index)
          const toolCall: NativeStreamPart = {
            type: 'tool-call',
            toolCallId: id,
            toolName: 'lookup',
            input: '{}',
          }
          return {
            stream: simulateReadableStream<NativeStreamPart>({
              chunks: [
                { type: 'text-start', id },
                { type: 'text-delta', id, delta: last ? 'Answer' : 'Looking up' },
                { type: 'text-end', id },
                ...(last ? [] : [toolCall]),
                {
                  type: 'finish',
                  finishReason: last ? 'stop' : 'tool-calls',
                  usage: reports[index],
                },
              ],
            }),
          }
        },
      }),
      tools: {
        lookup: createTool({
          id: 'lookup',
          description: 'Lookup',
          inputSchema: z.object({}),
          execute: lookup,
        }),
      },
      inputProcessors: accounting.inputProcessors,
      outputProcessors: accounting.outputProcessors,
    })
    const thread = 'cache-steps'
    const result = await (
      await agent.stream('Look up', {
        runId: scope.runId,
        savePerStep: true,
        maxSteps: reads.length,
        memory: { thread, resource: scope.actorUserId },
      })
    ).getFullOutput()
    await accounting.verifyComplete()
    expect(lookup).toHaveBeenCalledTimes(reads.length - 1)
    const expectedUsage = {
      inputTokens: 100 * reads.length,
      outputTokens: 2 * reads.length,
      totalTokens: 102 * reads.length,
      cacheCreationInputTokens: 10 * reads.length,
      ...(observed !== undefined && { cachedInputTokens: observed }),
    }
    const live = result.messages
      .filter((message) => message.role === 'assistant')
      .map(projectNativeMessage)
    expect(live).toHaveLength(1)
    const { messages } = await (await storage.getStore('memory'))!.listMessages({
      threadId: thread,
      resourceId: scope.actorUserId,
      perPage: false,
    })
    expect(
      messages.filter((message) => message.role === 'assistant').map(projectNativeMessage)
    ).toEqual(live)
    expect(accounting.getUsage()).toEqual(expectedUsage)
    expect(billing.record.mock.calls.map(([, usage]) => usage)).toEqual(reports)
    const attempts = billing.record.mock.calls.map(([, , , attemptId]) => attemptId)
    expect(new Set(attempts).size).toBe(reads.length)
    expect(attempts).toEqual(billing.begin.mock.calls.map(([, attemptId]) => attemptId))
    const ledgerTotal = billing.record.mock.calls.reduce(
      (total, [, , cost]) => total + cost.total,
      0
    )
    // Each report prices 90 ordinary inputs, 10 writes and 2 outputs. A read replaces a $2/M input at $0.10/M.
    expect(ledgerTotal).toBeCloseTo((225 * reads.length - 1.9 * (observed ?? 0)) / 1_000_000, 12)
    expect(live[0].cost?.total).toBeCloseTo(ledgerTotal, 12)
    expect(live[0].usage).toStrictEqual({
      ...expectedUsage,
      ...(status && { cacheStatus: status }),
    })
  }
)

it.each(['content-filter', 'error'] as const)(
  'accounts for reported usage without replacing a native %s outcome',
  async (finishReason) => {
    const reported = { inputTokens: 12, outputTokens: 3, totalTokens: 15 }
    const { outcome, ...accounting } = await generate(finishReason, reported)
    await accounting.verifyComplete()
    expect(outcome.status).toBe(finishReason === 'error' ? 'rejected' : 'fulfilled')
    if (outcome.status === 'rejected')
      expect(outcome.reason).toMatchObject({ id: 'AGENT_STREAM_ERROR' })
    else {
      expect(outcome.value).toMatchObject({ finishReason })
      expect(() => assertNativeCompletion(outcome.value)).toThrow('did not complete successfully')
    }
    expect(accounting.getUsage()).toEqual(reported)
    expect(billing.record).toHaveBeenCalledExactlyOnceWith(
      scope,
      reported,
      accounting.getCost(),
      expect.stringMatching(/^run:[0-9a-f-]{36}:0:0$/)
    )
    expect(accounting.getCost().total).toBeCloseTo(0.000048)
    expect(billing.contact).toHaveBeenCalledOnce()
  }
)

it.each(
  (['generate', 'stream'] as const).flatMap((mode) =>
    (
      [
        'abort',
        'timeout',
        'error',
        'before-contact',
        'admission-refused',
        'after-accounted',
        'pre-abort',
      ] as const
    ).map((outcome) => ({ mode, outcome }))
  )
)('tracks contacted unfinished costs in $mode ($outcome)', async ({ mode, outcome }) => {
  const abort = new AbortController()
  const failure = new DOMException(
    'Provider interrupted',
    outcome === 'timeout' ? 'TimeoutError' : 'AbortError'
  )
  const reported = { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 }
  billing.begin.mockResolvedValue(true)
  if (outcome === 'before-contact')
    billing.admit.mockImplementation(async () => {
      if (billing.contact.mock.calls.length) {
        abort.abort(failure)
        throw failure
      }
    })
  if (outcome === 'admission-refused')
    billing.begin.mockImplementation(async () => {
      if (billing.contact.mock.calls.length)
        throw new Error('Workflow execution is not accepting model requests')
      return true
    })
  if (outcome === 'after-accounted')
    billing.record.mockImplementation(async (_scope, _usage, cost) => {
      abort.abort(failure)
      return cost
    })
  if (outcome === 'pre-abort') abort.abort(failure)
  const request = outcome === 'timeout' ? workflow : { ...workflow, signal: abort.signal }
  const accounting = await usageProcessors(request, createModelUsageAccounting(request))
  const contact = () => {
    billing.contact()
    if (billing.contact.mock.calls.length > 1) {
      if (outcome === 'error') throw new Error('Provider failed')
      abort.abort(failure)
      throw failure
    }
  }
  const agent = new Agent({
    id: 'interrupted-usage',
    name: 'Interrupted usage',
    instructions: '',
    model: new MastraLanguageModelV2Mock({
      doGenerate: async () => {
        contact()
        return {
          content: [{ type: 'tool-call', toolCallId: 'lookup', toolName: 'lookup', input: '{}' }],
          usage: reported,
          finishReason: 'tool-calls',
          warnings: [],
        }
      },
      doStream: async () => {
        contact()
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: 'lookup', toolName: 'lookup', input: '{}' },
              { type: 'finish', usage: reported, finishReason: 'tool-calls' },
            ],
          }),
        }
      },
    }),
    tools: {
      lookup: createTool({
        id: 'lookup',
        description: 'Lookup',
        inputSchema: z.object({}),
        execute: async () => ({ success: true }),
      }),
    },
  })
  const options = {
    runId: scope.runId,
    maxSteps: 2,
    abortSignal: abort.signal,
    inputProcessors: accounting.inputProcessors,
    outputProcessors: accounting.outputProcessors,
  }
  let nativeError: unknown
  try {
    if (mode === 'generate') await agent.generate('Look up', options)
    else await (await agent.stream('Look up', options)).getFullOutput()
  } catch (error) {
    nativeError = error
  }
  if (outcome === 'error') {
    expect(nativeError).toMatchObject({ message: 'Provider failed' })
    await accounting.verifyComplete()
  } else
    await expect(accounting.verifyComplete()).rejects.toThrow(
      outcome === 'timeout' ? 'unfinished provider request' : undefined
    )
  const incomplete = ['abort', 'timeout', 'error'].includes(outcome)
  expect(billing.contact).toHaveBeenCalledTimes(outcome === 'pre-abort' ? 0 : incomplete ? 2 : 1)
  expect(accounting.getUsage()).toEqual(outcome === 'pre-abort' ? {} : reported)
  expect(billing.record).toHaveBeenCalledTimes(billing.contact.mock.calls.length)
  if (incomplete)
    expect(billing.record).toHaveBeenLastCalledWith(
      request,
      expect.any(Object),
      { status: 'unavailable' },
      billing.begin.mock.calls[1][1]
    )
  if (outcome === 'pre-abort') expect(accounting.getCost()).toEqual({ status: 'unavailable' })
  else if (incomplete) {
    expect(accounting.getCost()).toMatchObject({ status: 'partial', currency: 'USD' })
    expect(accounting.getCost().availableTotal).toBeCloseTo(0.0028)
    expect(accounting.getCost()).not.toHaveProperty('total')
  } else {
    expect(accounting.getCost()).toMatchObject({ currency: 'USD' })
    expect(accounting.getCost().total).toBeCloseTo(0.0028)
  }
})
