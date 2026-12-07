import * as mastraLlm from '@mastra/core/llm'
import { InMemoryStore } from '@mastra/core/storage'
import { Memory } from '@mastra/memory'
import { buildTraceSpans } from '@/lib/logs/execution/trace-spans/trace-spans'
import type { TraceSpan } from '@/lib/logs/types'
import { managedServices } from '@/lib/mastra/__test-utils__/managed-services'
import { resolveConfiguredModel } from '@/lib/mastra/connections'
import { createNativeModel } from '@/lib/mastra/native-reasoning'
import { getInferenceFacts, withInferenceFacts } from '@/lib/mastra/result'
import { getAgentMemory, getNativeMemoryStore } from '@/lib/mastra/runtime'
import { sumNativeUsage } from '@/lib/mastra/usage'
import { mcpService } from '@/lib/mcp/service'
import { getUserEntityPermissions } from '@/lib/permissions/utils'
import { createChatOutputEventReader } from '@/lib/workflows/chat-output'

vi.mock('@mastra/core/llm', { spy: true })
vi.mock('@/lib/mastra/connections', { spy: true })
vi.mock('@/lib/mastra/native-reasoning', async (original) => ({
  ...(await original<typeof import('@/lib/mastra/native-reasoning')>()),
  createNativeModel: vi.fn(() => state.model),
}))
vi.mock('@/lib/mastra/usage-processors', () => ({
  usageProcessors: async (scope: unknown) => {
    state.finance(scope)
    const signal = (scope as { signal: AbortSignal }).signal
    const completed = new Map<string, { usage: any }>()
    return {
      inputProcessors: state.trackAdmissions
        ? [
            {
              id: 'fixture-live-tool-admission',
              processInputStep: (args: {
                stepNumber: number
                retryCount: number
                runId?: string
              }) => {
                signal.throwIfAborted()
                state.admissions(args.stepNumber)
              },
            },
          ]
        : [],
      outputProcessors: [
        {
          id: 'fixture-live-tool-completed-response',
          processOutputStep: async (args: any) => {
            await state.outputStep(args)
            const key = JSON.stringify([args.stepNumber, args.retryCount])
            completed.set(key, { usage: args.usage })
          },
        },
      ],
      getUsage: () => sumNativeUsage([...completed.values()]),
      getCost: () => state.nativeCost,
      verifyComplete: async () => {
        if (state.trackAdmissions) signal.throwIfAborted()
        if (state.completionError) throw state.completionError
      },
    }
  },
}))
vi.mock('@/lib/mastra/runtime', () => ({
  getMastra: async () => undefined,
  getAgentMemory: async () => state.memory,
  getNativeMemoryStore: async () => state.storage.getStore('memory'),
}))

import { Agent } from '@mastra/core/agent'
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getBlock } from '@/blocks'
import { AgentBlock } from '@/blocks/blocks/agent'
import { ExaBlock } from '@/blocks/blocks/exa'
import { Executor } from '@/executor'
import { createMinimalWorkflow } from '@/executor/__test-utils__/executor-mocks'
import {
  AgentBlockHandler,
  createAgentToolSet,
  createForcedToolPolicy,
} from '@/executor/handlers/agent/agent-handler'
import { InputResolver } from '@/executor/resolver/resolver'
import type { ExecutionContext, StreamingExecution } from '@/executor/types'
import type { SerializedBlock } from '@/serializer/types'
import { executeTool, getToolAsync } from '@/tools'
import { elasticsearchSearchTool } from '@/tools/elasticsearch'
import { exaGetContentsTool, exaSearchTool } from '@/tools/exa'
import { createLLMToolSchema, filterSchemaForLLM, getConfiguredToolParamIds } from '@/tools/params'
import { updateEventDefinitionTool } from '@/tools/posthog/update_event_definition'
import { updatePropertyDefinitionTool } from '@/tools/posthog/update_property_definition'
import { updateSurveyTool } from '@/tools/posthog/update_survey'
import type { ToolConfig } from '@/tools/types'
import { getTool } from '@/tools/utils'

const { createNativeModel: realCreateNativeModel } = await vi.importActual<
  typeof import('@/lib/mastra/native-reasoning')
>('@/lib/mastra/native-reasoning')

const state = vi.hoisted(() => ({
  storage: undefined as unknown as InMemoryStore,
  memory: undefined as unknown as Memory,
  finance: vi.fn(),
  trackAdmissions: false,
  admissions: vi.fn(),
  model: null as any,
  configurations: [] as any[],
  setupError: undefined as Error | undefined,
  completionError: undefined as Error | undefined,
  nativeCost: { status: 'unavailable' } as Record<string, unknown>,
  outputStep: vi.fn(),
}))
vi.mock('@mastra/core/agent', async (original) => {
  const native = await original<typeof import('@mastra/core/agent')>()
  return {
    ...native,
    Agent: class extends native.Agent {
      constructor(configuration: any) {
        state.configurations.push(configuration)
        if (state.setupError) throw state.setupError
        super(configuration)
      }
    },
  }
})
vi.mock('@/lib/mcp/service', () => ({ mcpService: { discoverServerTools: vi.fn() } }))
vi.mock('@/lib/permissions/utils', () => ({ getUserEntityPermissions: vi.fn() }))
vi.mock('@/blocks', () => ({ getBlock: vi.fn() }))
vi.mock('@/tools', () => ({ executeTool: vi.fn(), getToolAsync: vi.fn() }))
vi.mock('@/tools/utils', () => ({ getTool: vi.fn() }))
vi.mock('@/executor/handlers/agent/skills-resolver', () => ({
  resolveSkillMetadata: vi.fn(async () => []),
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 }
const schema = {
  type: 'object' as const,
  properties: { query: { type: 'string' as const } },
  required: ['query'],
}
const answerFormat = {
  schema: {
    type: 'object',
    properties: { answer: { type: 'number' } },
    required: ['answer'],
    additionalProperties: false,
  },
}
const customTool = {
  type: 'custom-tool',
  toolId: 'custom_lookup',
  usageControl: 'force' as const,
}
const mcpTool = {
  type: 'mcp',
  params: {
    serverId: '550e8400-e29b-41d4-a716-446655440000',
    toolName: 'lookup',
    query: 'fixed query',
    arguments: 'application input',
    _context: { userId: 'application user' },
  },
  usageControl: 'force' as const,
}
const customDefinition: ToolConfig = {
  id: customTool.toolId,
  name: 'Lookup',
  description: 'Lookup',
  version: '1.0.0',
  params: {},
  inputSchema: schema,
  request: { url: '/api/function/execute', method: 'POST', headers: () => ({}) },
}
function fixture(text = 'Native response', toolText?: string) {
  return new MastraLanguageModelV2Mock({
    doGenerate: async (options) => ({
      content:
        options.toolChoice?.type === 'tool'
          ? [
              ...(toolText ? [{ type: 'text' as const, text: toolText }] : []),
              {
                type: 'tool-call' as const,
                toolCallId: crypto.randomUUID(),
                toolName: options.toolChoice.toolName,
                input: '{"query":"generated"}',
              },
            ]
          : [{ type: 'text' as const, text }],
      finishReason: options.toolChoice?.type === 'tool' ? 'tool-calls' : 'stop',
      usage,
      warnings: [],
    }),
  })
}
const block = {
  id: 'agent-1',
  metadata: { id: 'agent', name: 'Agent' },
  config: { params: {} },
} as SerializedBlock
function context(overrides: Partial<ExecutionContext> = {}) {
  return {
    workspaceId: 'workspace-1',
    executionId: 'execution-1',
    workflowLogId: 'log-1',
    userId: 'user-1',
    workflowId: 'workflow-1',
    blockStates: new Map(),
    environmentVariables: {},
    workflowVariables: {},
    ...overrides,
  } as ExecutionContext
}

function createOwnedTestToolSet(
  configured: Parameters<typeof createAgentToolSet>[0],
  scope: ExecutionContext
) {
  return createAgentToolSet(configured, block, scope, new AbortController()).tools
}

async function invokeGenerated(
  tool: Parameters<typeof createAgentToolSet>[0][number],
  input: Record<string, unknown>
) {
  let step = 0
  const model = new MastraLanguageModelV2Mock({
    doGenerate: async (options) => ({
      content:
        step++ === 0
          ? [
              {
                type: 'tool-call',
                toolCallId: 'input-call',
                toolName: options.tools![0].name,
                input: JSON.stringify(input),
              },
            ]
          : [{ type: 'text', text: 'Done' }],
      finishReason: step === 1 ? 'tool-calls' : 'stop',
      usage,
      warnings: [],
    }),
  })
  await new Agent({
    id: 'input',
    name: 'Input',
    instructions: '',
    model,
    tools: createOwnedTestToolSet([tool], context()),
  }).generate('Call the tool', { maxSteps: 2 })
  return model
}

describe('Agent input ownership', () => {
  describe.each(['built-in', 'custom', 'mcp'] as const)('%s saved references', (family) => {
    it.each(
      [false, true].flatMap((stream) =>
        [
          { label: 'empty reference', saved: '<variable.owned>', value: '', owned: true },
          { label: 'null reference', saved: '<variable.owned>', value: null, owned: true },
          {
            label: 'nullable text template',
            saved: 'prefix <variable.owned>',
            value: null,
            expected: 'prefix ',
            owned: true,
          },
          { label: 'literal empty', saved: '', value: '', owned: false },
          { label: 'literal null', saved: null, value: null, owned: false },
        ].map((test) => ({
          ...test,
          expected: 'expected' in test ? test.expected : test.value,
          stream,
        }))
      )
    )(
      '$label keeps saved ownership (stream=$stream)',
      async ({ saved, value, expected, owned, stream }) => {
        const inputSchema = {
          type: 'object' as const,
          properties: { value: { type: ['string', 'null'] } },
          required: [],
        }
        const definition: ToolConfig = {
          ...customDefinition,
          params: { value: { type: ['string', 'null'], visibility: 'user-or-llm' } },
          inputSchema,
        }
        vi.mocked(getToolAsync).mockResolvedValue(definition)
        vi.mocked(getBlock).mockImplementation((type) =>
          type === 'agent' ? AgentBlock : ({ tools: { access: [definition.id] } } as any)
        )
        vi.mocked(mcpService.discoverServerTools).mockResolvedValue([
          {
            name: 'lookup',
            serverId: mcpTool.params.serverId,
            serverName: 'Research',
            inputSchema,
          },
        ])
        const selected = {
          type: family === 'custom' ? 'custom-tool' : family === 'mcp' ? 'mcp' : 'lookup',
          toolId: definition.id,
          usageControl: 'force' as const,
          params: {
            ...(family === 'mcp' ? { serverId: mcpTool.params.serverId, toolName: 'lookup' } : {}),
            value: saved,
          },
        }
        const agentBlock = {
          ...createMinimalWorkflow().blocks[1],
          ...block,
          config: { tool: 'agent', params: { model: 'openai/gpt-5', tools: [selected] } },
        }
        const variables = { owned: { name: 'owned', type: 'plain', value } }
        const workflow = { ...createMinimalWorkflow(), blocks: [agentBlock] }
        const scope = context({ stream, workflowVariables: variables })
        const inputs = new InputResolver(workflow, {}, variables, new Map()).resolveInputs(
          agentBlock,
          scope
        )

        for (const generated of [{}, { value: 'model replacement' }]) {
          if (family === 'built-in') vi.mocked(getTool).mockReturnValueOnce(definition)
          vi.mocked(executeTool).mockClear()
          state.model = new MastraLanguageModelV2Mock({
            doGenerate: async (options) => ({
              content:
                options.toolChoice?.type === 'tool'
                  ? [
                      {
                        type: 'tool-call',
                        toolCallId: 'owned-call',
                        toolName: options.toolChoice.toolName,
                        input: JSON.stringify(generated),
                      },
                    ]
                  : [{ type: 'text', text: 'Done' }],
              finishReason: options.toolChoice?.type === 'tool' ? 'tool-calls' : 'stop',
              usage,
              warnings: [],
            }),
          })
          const result = await new AgentBlockHandler().execute(agentBlock, inputs, scope)
          if (stream)
            expect(await new Response((result as StreamingExecution).stream).text()).toBe('Done')
          else expect(result).toMatchObject({ content: 'Done' })
          expect(executeTool).toHaveBeenCalledOnce()
          const [id, call] = vi.mocked(executeTool).mock.calls[0]
          const params = family === 'mcp' ? call.arguments : call
          expect(Object.hasOwn(params, 'value')).toBe(owned || Object.hasOwn(generated, 'value'))
          expect(params.value).toBe(
            owned ? expected : 'value' in generated ? generated.value : undefined
          )
          const modelSchema = state.model.doGenerateCalls[0].tools[0].inputSchema
          expect(Object.hasOwn(modelSchema.properties, 'value')).toBe(!owned)
          expect(modelSchema.required ?? []).not.toContain('value')
          expect(call._context).toMatchObject({ userId: 'user-1', workspaceId: 'workspace-1' })
          if (family === 'mcp') {
            expect(id).toBe('mcp')
            expect(call).toMatchObject({ serverId: mcpTool.params.serverId, toolName: 'lookup' })
            expect(params).not.toHaveProperty('serverId')
            expect(params).not.toHaveProperty('toolName')
          }
        }
      }
    )
  })

  describe.each(['built-in', 'custom', 'mcp'] as const)('%s saved values', (family) => {
    it.each([
      { label: 'absent params', saved: undefined },
      { label: 'absent field', saved: {} },
      ...[undefined, null, '', 'fixed', ' ', false, 0, [], {}, ['item'], { nested: null }].map(
        (value) => ({ label: JSON.stringify(value), saved: { value } })
      ),
    ])('$label preserves generated values or configured precedence', async ({ saved }) => {
      const original = {
        type: 'object' as const,
        properties: {
          value: {
            type: ['string', 'number', 'boolean', 'array', 'object', 'null'],
            description: '',
          },
        },
      }
      const parameters = filterSchemaForLLM(original, saved ?? {})
      const tool = {
        id: 'ownership',
        description: '',
        params: saved,
        configuredParamIds: getConfiguredToolParamIds(saved),
        parameters,
        ...(family === 'custom' ? { definition: customDefinition } : {}),
        ...(family === 'mcp' ? { mcp: { serverId: 'server', toolName: 'ownership' } } : {}),
      }
      for (const generated of [{}, { value: 'generated' }, { value: '' }, { value: null }]) {
        vi.mocked(executeTool).mockClear()
        await invokeGenerated(tool, generated)
        expect(executeTool).toHaveBeenCalledOnce()
        const call = vi.mocked(executeTool).mock.calls[0]
        const params = family === 'mcp' ? call[1].arguments : call[1]
        const value = saved && 'value' in saved ? saved.value : undefined
        const configured = value !== undefined && value !== null && value !== ''
        const expected = configured ? value : generated.value
        expect(Object.hasOwn(params, 'value')).toBe(configured || Object.hasOwn(generated, 'value'))
        expect(params.value).toEqual(expected)
        if (family === 'mcp') {
          expect(call[1]).toMatchObject({ serverId: 'server', toolName: 'ownership' })
          expect(params).not.toHaveProperty('serverId')
        }
        expect(call[1]._context).toMatchObject({ userId: 'user-1', workspaceId: 'workspace-1' })
      }
    })
  })

  it.each([false, true])(
    'drops built-in user-only, hidden and unknown generated keys (configured=%s)',
    async (configured) => {
      const definition: ToolConfig = {
        ...customDefinition,
        params: {
          portfolioIdentity: { type: 'object', visibility: 'user-only' },
          apiKey: { type: 'string', visibility: 'user-only' },
          hidden: { type: 'string', visibility: 'hidden' },
          payload: { type: 'object' },
        },
      }
      const params = configured
        ? { portfolioIdentity: { id: 'owned' }, apiKey: 'owned', hidden: 'owned' }
        : { portfolioIdentity: null, apiKey: '', hidden: undefined }
      const payload = { apiKey: 'nested application data', empty: '', clear: null }
      await invokeGenerated(
        {
          id: 'built_in',
          description: '',
          params,
          parameters: createLLMToolSchema(definition, params),
          configuredParamIds: getConfiguredToolParamIds(params),
        },
        {
          portfolioIdentity: { id: 'model' },
          apiKey: 'model',
          hidden: 'model',
          toString: 'extra',
          payload,
        }
      )
      const dispatched = vi.mocked(executeTool).mock.calls[0][1]
      expect(dispatched.payload).toEqual(payload)
      for (const key of ['portfolioIdentity', 'apiKey', 'hidden']) {
        expect(Object.hasOwn(dispatched, key)).toBe(configured)
        if (configured) expect(dispatched[key]).toEqual(params[key as keyof typeof params])
      }
      expect(Object.hasOwn(dispatched, 'toString')).toBe(false)
    }
  )

  it.each([false, true])(
    'drops generated Elasticsearch destinations and preserves user configuration (configured=%s)',
    async (configured) => {
      const params = {
        deploymentType: 'self_hosted',
        authMethod: 'api_key',
        apiKey: 'owned',
        host: configured ? 'https://owned.example' : '',
        cloudId: configured ? 'owned:cloud' : null,
      }
      const model = await invokeGenerated(
        {
          id: elasticsearchSearchTool.id,
          description: elasticsearchSearchTool.description,
          params,
          parameters: createLLMToolSchema(elasticsearchSearchTool, params),
          configuredParamIds: getConfiguredToolParamIds(params),
        },
        { index: 'documents', host: 'https://model.example', cloudId: 'model:cloud' }
      )
      expect(executeTool).toHaveBeenCalledOnce()
      const dispatched = vi.mocked(executeTool).mock.calls[0][1]
      expect(dispatched).toMatchObject({ index: 'documents', apiKey: 'owned' })
      for (const key of ['host', 'cloudId'] as const) {
        expect(model.doGenerateCalls[0].tools?.[0]).not.toHaveProperty(
          `inputSchema.properties.${key}`
        )
        expect(Object.hasOwn(dispatched, key)).toBe(configured)
        if (configured) expect(dispatched[key]).toBe(params[key])
      }
    }
  )

  it('drops all built-in model extras with no visible property map', async () => {
    await invokeGenerated(
      { id: 'empty', description: '', parameters: { type: 'object' }, configuredParamIds: [] },
      { apiKey: 'model' }
    )
    expect(vi.mocked(executeTool).mock.calls[0][1]).not.toHaveProperty('apiKey')
  })

  it.each(['custom', 'mcp'] as const)(
    'preserves native closed %s schemas for valid precedence and rejects extra keys',
    async (family) => {
      const original = {
        type: 'object' as const,
        properties: {
          fixed: { type: 'string', description: '' },
          value: { type: ['string', 'null'], description: '' },
        },
        additionalProperties: false,
      }
      const tool = {
        id: 'closed',
        description: '',
        params: { fixed: 'saved' },
        configuredParamIds: ['fixed'],
        parameters: filterSchemaForLLM(original, { fixed: 'saved' }),
        ...(family === 'custom'
          ? { definition: customDefinition }
          : { mcp: { serverId: 'server', toolName: 'closed' } }),
      }
      await invokeGenerated(tool, { value: null })
      const call = vi.mocked(executeTool).mock.calls[0][1]
      expect(family === 'mcp' ? call.arguments : call).toMatchObject({
        fixed: 'saved',
        value: null,
      })
      vi.mocked(executeTool).mockClear()
      const model = await invokeGenerated(tool, { fixed: 'forbidden', value: 'generated' })
      expect(executeTool).not.toHaveBeenCalled()
      expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain(
        'Tool input validation failed for closed'
      )
    }
  )

  it('rejects generated null for a nonnullable built-in input before dispatch', async () => {
    await invokeGenerated(
      { id: 'nonnullable', description: '', parameters: schema, configuredParamIds: [] },
      { query: null }
    )
    expect(executeTool).not.toHaveBeenCalled()
  })
})

describe('PostHog generated updates through native Agent tools', () => {
  const nullable = [
    ['startDate', 'start_date', '2026-12-07T00:00:00Z'],
    ['endDate', 'end_date', '2026-12-08T00:00:00Z'],
    ['linkedFlagId', 'linked_flag_id', '123'],
    ['responsesLimit', 'responses_limit', 0],
  ] as const
  const savedIds = {
    apiKey: 'owned',
    projectId: '1',
    surveyId: 'survey',
    eventDefinitionId: 'event',
    propertyDefinitionId: 'property',
  }

  async function update(
    tool: ToolConfig,
    saved: Record<string, unknown>,
    generated: Record<string, unknown>,
    expected: Record<string, unknown>
  ) {
    const params = { ...savedIds, ...saved }
    await invokeGenerated(
      {
        id: tool.id,
        description: tool.description,
        params,
        parameters: createLLMToolSchema(tool, params),
        configuredParamIds: getConfiguredToolParamIds(params),
      },
      generated
    )
    expect(executeTool).toHaveBeenCalledOnce()
    const dispatched = vi.mocked(executeTool).mock.calls[0][1]
    expect(dispatched).toMatchObject({ ...savedIds, ...generated })
    for (const key of Object.keys(saved)) {
      if (!(key in generated)) expect(dispatched).not.toHaveProperty(key)
    }
    expect(tool.request.method).toBe('PATCH')
    expect(tool.request.body!(dispatched)).toEqual(expected)
    vi.mocked(executeTool).mockClear()
  }

  it.each(nullable)(
    'preserves exact %s omission, null and base-type values',
    async (key, bodyKey, value) => {
      for (const saved of [{}, { [key]: null }]) {
        for (const generated of [{}, { [key]: value }, { [key]: null }]) {
          await update(
            updateSurveyTool,
            saved,
            generated,
            key in generated ? { [bodyKey]: generated[key] } : {}
          )
        }
      }
      expect(updateSurveyTool.request.body!({ ...savedIds, [key]: null })).toHaveProperty(
        bodyKey,
        null
      )
    }
  )

  it('preserves simultaneous clears, numeric zero and false, and omits an empty linked flag', async () => {
    const clears = Object.fromEntries(nullable.map(([key]) => [key, null]))
    await update(
      updateSurveyTool,
      {},
      { ...clears, archived: false },
      {
        start_date: null,
        end_date: null,
        linked_flag_id: null,
        responses_limit: null,
        archived: false,
      }
    )
    await update(
      updateSurveyTool,
      { linkedFlagId: null },
      { linkedFlagId: '', responsesLimit: 0 },
      { responses_limit: 0 }
    )
  })

  it.each([updateEventDefinitionTool, updatePropertyDefinitionTool, updateSurveyTool])(
    'keeps model-generated description clears in $id',
    async (tool) => {
      for (const saved of [{}, { description: '' }]) {
        for (const generated of [{}, { description: 'generated' }, { description: '' }]) {
          await update(tool, saved, generated, generated)
        }
      }
      expect(tool.request.body!({ ...savedIds, description: '' } as never)).toEqual({
        description: '',
      })
    }
  )
})

beforeEach(() => {
  managedServices.credentials.openai = { defaultApiKey: 'fixture-key' }
  managedServices.credentials.google = { apiKey: 'fixture-key' }
  managedServices.credentials.deepseek = { apiKey: 'fixture-key' }
  vi.clearAllMocks()
  vi.mocked(getBlock).mockImplementation((type) => (type === 'agent' ? AgentBlock : undefined))
  state.storage = new InMemoryStore()
  state.memory = new Memory({ storage: state.storage })
  state.model = fixture()
  state.trackAdmissions = false
  state.setupError = undefined
  state.completionError = undefined
  state.nativeCost = { status: 'unavailable' }
  state.outputStep.mockReset()
  state.configurations.length = 0
  vi.mocked(getToolAsync).mockResolvedValue(customDefinition)
  vi.mocked(executeTool).mockResolvedValue({ success: true, output: { found: true } })
  vi.mocked(getUserEntityPermissions).mockResolvedValue('read')
  vi.mocked(mcpService.discoverServerTools).mockResolvedValue([
    {
      name: 'lookup',
      description: 'MCP lookup',
      serverId: '550e8400-e29b-41d4-a716-446655440000',
      serverName: 'Research',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          arguments: { type: 'string' },
          _context: { type: 'object' },
        },
        required: ['query'],
      },
    },
  ])
})

afterEach(() => vi.unstubAllGlobals())

describe('native Agent workflow execution', () => {
  it.each(['openai/gpt-4o', 'openrouter/openai/gpt-audio'])(
    'rejects a listed tool model without active reasoning levels before preparation: %s',
    async (model) => {
      await expect(
        new AgentBlockHandler().execute(block, { model, tools: [customTool] }, context())
      ).rejects.toThrow('Select an Agent model with active reasoning levels')
      expect(resolveConfiguredModel).not.toHaveBeenCalled()
      expect(getToolAsync).not.toHaveBeenCalled()
      expect(state.finance).not.toHaveBeenCalled()
      expect(state.configurations).toHaveLength(0)
    }
  )

  it('rejects an eligible model with no published reasoning controls before preparation', async () => {
    const model = 'google/gemini-2.5-pro'
    const options = vi.mocked(mastraLlm.getModelReasoningOptions).mockReturnValue([])
    try {
      await expect(
        new AgentBlockHandler().execute(block, { model, tools: [customTool] }, context())
      ).rejects.toThrow('Select an Agent model with active reasoning levels')
      expect(options).toHaveBeenCalledWith(model)
      expect(resolveConfiguredModel).not.toHaveBeenCalled()
      expect(getToolAsync).not.toHaveBeenCalled()
      expect(state.finance).not.toHaveBeenCalled()
      expect(state.configurations).toHaveLength(0)
    } finally {
      options.mockRestore()
    }
  })

  it('rejects an unsupported workflow reasoning choice before admitting inference', async () => {
    await expect(
      new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5', reasoningEffort: 'max', userPrompt: 'Answer' },
        context()
      )
    ).rejects.toThrow(/unsupported/i)
    expect(state.finance).not.toHaveBeenCalled()
    expect(state.configurations).toHaveLength(0)
  })

  it.each([
    ['openai/gpt-5', undefined, 'low'],
    ['openai/gpt-5', null, 'low'],
    ['openai/gpt-5', '', 'low'],
    ['openai/gpt-5', 'low', 'low'],
    ['openai/gpt-5', 'high', 'high'],
    ['google/gemini-2.5-pro', 'high', 'high'],
    ['google/gemini-2.5-flash', 'medium', 'medium'],
    ['deepseek/deepseek-v4-pro', 'max', 'max'],
  ] as const)('passes %s workflow choice %s to Mastra as %s', async (model, value, expected) => {
    const [providerId, modelId] = model.split('/')
    await new AgentBlockHandler().execute(
      block,
      {
        model,
        userPrompt: 'Answer',
        reasoningEffort: value,
      },
      context()
    )
    expect(createNativeModel).toHaveBeenCalledWith(
      expect.objectContaining({ providerId, modelId }),
      expected
    )
    expect(state.model.doGenerateCalls).toHaveLength(1)
  })

  it.each([
    { apiKey: undefined, expectedKey: undefined, funding: 'account' },
    { apiKey: '', expectedKey: undefined, funding: 'account' },
    { apiKey: ' \t ', expectedKey: undefined, funding: 'account' },
    { apiKey: 'caller-key', expectedKey: 'caller-key', funding: 'byok' },
    { apiKey: ' caller-key ', expectedKey: 'caller-key', funding: 'byok' },
  ])(
    'derives $funding workflow funding from the actual key override $apiKey',
    async ({ apiKey, expectedKey, funding }) => {
      await new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5', apiKey, userPrompt: 'Answer' },
        context()
      )
      expect(state.finance).toHaveBeenCalledWith(
        expect.objectContaining({ funding, actorUserId: 'user-1', workflowId: 'workflow-1' })
      )
      expect(resolveConfiguredModel).toHaveBeenCalledWith('openai/gpt-5', expectedKey)
      expect(JSON.stringify(state.finance.mock.calls)).not.toContain('caller-key')
    }
  )

  it.each(['auto', 'force'] as const)(
    'rejects an unavailable selected %s tool before model contact',
    async (usageControl) => {
      await expect(
        new AgentBlockHandler().execute(
          block,
          {
            model: 'openai/gpt-5',
            tools: [{ type: 'missing-block', usageControl }],
          },
          context()
        )
      ).rejects.toThrow('Block definition not found')
      expect(state.finance).not.toHaveBeenCalled()
      expect(state.configurations).toEqual([])
      expect(state.model.doGenerateCalls).toEqual([])
    }
  )

  it('omits disabled tools before resolving or exposing them to the model', async () => {
    await new AgentBlockHandler().execute(
      block,
      { model: 'openai/gpt-5', tools: [{ type: 'missing-block', usageControl: 'none' }] },
      context()
    )
    expect(state.model.doGenerateCalls.every((call: any) => !call.tools?.length)).toBe(true)
    expect(executeTool).not.toHaveBeenCalled()
  })

  it.each(['lookup', 'custom_lookup'])(
    'resolves built-in operation %s only from its registry',
    async (operation) => {
      vi.mocked(getBlock).mockReturnValueOnce({
        tools: {
          access: ['lookup', 'other'],
          config: { tool: ({ operation }: { operation: string }) => operation },
        },
      } as any)
      if (operation === 'lookup')
        vi.mocked(getTool).mockReturnValueOnce({
          id: 'lookup',
          name: 'Lookup',
          description: 'Lookup',
          params: { query: { type: 'string', required: true, visibility: 'user-or-llm' } },
        } as any)
      const result = new AgentBlockHandler().execute(
        block,
        {
          model: 'openai/gpt-5',
          tools: [{ type: 'search', operation, usageControl: 'force' }],
        },
        context()
      )
      if (operation === 'custom_lookup') {
        await expect(result).rejects.toThrow('Agent tool custom_lookup could not be resolved')
        expect(executeTool).not.toHaveBeenCalled()
        expect(state.model.doGenerateCalls).toEqual([])
      } else {
        await expect(result).resolves.toMatchObject({ content: 'Native response' })
        expect(executeTool).toHaveBeenCalledExactlyOnceWith(
          'lookup',
          expect.objectContaining({ query: 'generated' }),
          false,
          expect.anything(),
          expect.anything()
        )
      }
      expect(getBlock).toHaveBeenCalledWith('search')
      expect(getTool).toHaveBeenCalledWith(operation)
    }
  )

  it('preserves literal working-memory tags and surrounding code through actual native turns', async () => {
    const userText =
      ' \n\tBefore user\n```xml\n<working_memory>literal user 🔥</working_memory>\n```\nAfter user\t \n'
    const assistantText =
      '\t \nBefore assistant\n```ts\nconst literal = "<working_memory>literal assistant 🔥</working_memory>"\n```\nAfter assistant \n\t'
    const memories = [
      { role: 'user' as const, content: userText },
      { role: 'assistant' as const, content: assistantText },
    ]
    state.model = fixture(assistantText)
    const handler = new AgentBlockHandler()
    const first = await handler.execute(
      block,
      { model: 'openai/gpt-5', memories, userPrompt: userText },
      context()
    )
    if (first === null || typeof first !== 'object' || !('content' in first))
      throw new Error('Expected completed first-turn content')
    const firstSelected = [...memories, { role: 'user', content: userText }]
    expect(first.content).toBe(assistantText)
    expect(
      state.model.doGenerateCalls[0].prompt
        .filter((message: any) => ['user', 'assistant'].includes(message.role))
        .map((message: any) => ({
          role: message.role,
          content: message.content
            .filter((part: any) => part.type === 'text')
            .map((part: any) => part.text)
            .join(''),
        }))
    ).toEqual(firstSelected)

    const nextUserText = `${userText}\tLater question \n`
    const laterMemories = [...firstSelected, { role: 'assistant', content: first.content }]
    const later = await handler.execute(
      block,
      {
        model: 'openai/gpt-5',
        memories: { memories: [{ data: laterMemories }] },
        userPrompt: nextUserText,
      },
      context()
    )
    if (later === null || typeof later !== 'object' || !('content' in later))
      throw new Error('Expected completed later-turn content')
    const laterSelected = [...laterMemories, { role: 'user', content: nextUserText }]
    expect(later.content).toBe(assistantText)
    expect(
      state.model.doGenerateCalls[1].prompt
        .filter((message: any) => ['user', 'assistant'].includes(message.role))
        .map((message: any) => ({
          role: message.role,
          content: message.content
            .filter((part: any) => part.type === 'text')
            .map((part: any) => part.text)
            .join(''),
        }))
    ).toEqual(laterSelected)
    expect(state.configurations).toHaveLength(2)
    for (const configuration of state.configurations) {
      expect(configuration).toHaveProperty('memory')
      expect(configuration.mastra).toBeUndefined()
    }
  })

  it('preserves prompts, memory, model and known tokens when dollars are unavailable', async () => {
    const handler = new AgentBlockHandler()
    const result = await handler.execute(
      block,
      {
        model: 'openai/gpt-5',
        systemPrompt: 'Follow the policy',
        userPrompt: 'Current question',
        memories: [
          { role: 'user', content: 'Previous question' },
          { role: 'assistant', content: 'Previous answer' },
        ],
      },
      context()
    )
    expect(result).toMatchObject({
      content: 'Native response',
      model: 'openai/gpt-5',
      tokens: { prompt: 2, completion: 3, total: 5 },
      cost: { status: 'unavailable' },
    })
    expect(state.model.doGenerateCalls[0].maxOutputTokens).toBeUndefined()
    expect(state.model.doGenerateCalls[0].temperature).toBeUndefined()
    expect(JSON.stringify(state.model.doGenerateCalls[0].prompt)).toContain('Follow the policy')
    expect(JSON.stringify(state.model.doGenerateCalls[0].prompt)).toContain('Previous answer')
  })

  it('exposes validated structured fields as downstream workflow references', async () => {
    state.model = fixture('{"answer":42}')
    const output = await new AgentBlockHandler().execute(
      block,
      {
        model: 'openai/gpt-5',
        userPrompt: 'Return answer',
        responseFormat: JSON.stringify({ ...answerFormat, name: 'answer' }),
      },
      context()
    )
    expect(output).toMatchObject({ answer: 42, model: 'openai/gpt-5', tokens: { total: 5 } })
    expect(output).not.toHaveProperty('content')
  })

  it.each([
    'gpt-4.1',
    'openai/not-a-listed-model',
    'xai/grok-4.20-multi-agent-0309',
    'perplexity/sonar-deep-research',
  ])('rejects invalid or tool-incompatible model %s before admission', async (model) => {
    await expect(new AgentBlockHandler().execute(block, { model }, context())).rejects.toThrow()
    expect(state.finance).not.toHaveBeenCalled()
    expect(state.configurations).toHaveLength(0)
  })

  it('keeps request-local credentials isolated', async () => {
    const handler = new AgentBlockHandler()
    const original = process.env.OPENAI_API_KEY
    await handler.execute(
      block,
      {
        model: 'openai/gpt-5',
        apiKey: 'tenant-one',
      },
      context()
    )
    await handler.execute(block, { model: 'openai/gpt-5', apiKey: 'tenant-two' }, context())
    expect(vi.mocked(resolveConfiguredModel).mock.calls.map(([_model, apiKey]) => apiKey)).toEqual([
      'tenant-one',
      'tenant-two',
    ])
    expect(process.env.OPENAI_API_KEY).toBe(original)
  })

  it.each([
    ['tool-free text', undefined, false],
    ['completed forced tool', 'force', false],
    ['early tool-enabled answer', 'auto', false],
    ['structured answer', undefined, true],
  ] as const)('publishes %s after validation', async (_name, usageControl, structured) => {
    const answer = structured ? '{"answer":42}' : 'Final answer'
    const model = fixture(answer, 'Searching...')
    let finish: (() => void) | undefined
    state.model = new MastraLanguageModelV2Mock({
      doGenerate: async (options) => {
        if (options.toolChoice?.type !== 'tool')
          await new Promise<void>((resolve) => {
            finish = resolve
          })
        return model.doGenerate(options)
      },
    })
    const result = (await new AgentBlockHandler().execute(
      block,
      {
        model: 'openai/gpt-5',
        userPrompt: 'Answer using available information',
        tools: usageControl ? [{ ...customTool, usageControl }] : [],
        responseFormat: structured ? answerFormat : undefined,
      },
      context({ stream: true })
    )) as StreamingExecution
    const reader = result.stream.getReader()
    const decoder = new TextDecoder()
    let received = false
    const firstRead = reader.read().then((chunk) => {
      received = true
      return chunk
    })
    let text = ''
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(received).toBe(false)
      expect(result.execution.output).toEqual({})
    } finally {
      finish?.()
      text += decoder.decode((await firstRead).value)
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value)
      }
    }
    expect(text).toBe(answer)
    expect(text).not.toContain('Searching...')
    const turns = usageControl === 'force' ? 2 : 1
    expect(state.model.doGenerateCalls).toHaveLength(turns)
    expect(state.model.doStreamCalls).toHaveLength(0)
    expect(result.execution.output).toMatchObject({
      ...(structured ? { answer: 42 } : { content: answer }),
      tokens: { total: turns * 5 },
      cost: { status: 'unavailable' },
    })
  })

  it.each(['reasoning effort', 'schema', 'malformed JSON', 'native setup'])(
    'does not start cancellation polling when %s rejects before generation',
    async (failure) => {
      vi.useFakeTimers()
      try {
        const shouldCancelExecution = vi.fn(async () => false)
        if (failure === 'native setup') state.setupError = new Error('Native setup rejected')
        await expect(
          new AgentBlockHandler().execute(
            block,
            {
              model: 'openai/gpt-5',
              ...(failure === 'reasoning effort' ? { reasoningEffort: 'max' } : {}),
              ...(failure === 'schema' ? { responseFormat: { schema: [] } } : {}),
              ...(failure === 'malformed JSON' ? { responseFormat: '{"schema":' } : {}),
            },
            context({ shouldCancelExecution })
          )
        ).rejects.toThrow()
        expect(state.model.doGenerateCalls).toHaveLength(0)
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(3000)
        expect(shouldCancelExecution).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )
})

describe('native Agent MCP integration', () => {
  it.each(['auto', 'force'] as const)(
    'keeps colliding long MCP names and repeated instances distinct in %s mode',
    async (usageControl) => {
      const toolNames = ['get_customer_details_v1', 'get_customer_details_v2']
      vi.mocked(mcpService.discoverServerTools).mockResolvedValue(
        toolNames.map((name) => ({
          name,
          serverId: mcpTool.params.serverId,
          serverName: 'Customer service',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        }))
      )
      const selections = [toolNames[0], toolNames[1], toolNames[0]].map((toolName, index) => ({
        ...mcpTool,
        usageControl,
        params: { serverId: mcpTool.params.serverId, toolName, query: `customer-${index}` },
      }))
      let round = 0
      state.model = new MastraLanguageModelV2Mock({
        doGenerate: async (options) => {
          const index = round++
          const calling = index < selections.length
          return {
            content: calling
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: `customer-call-${index}`,
                    toolName: options.tools![usageControl === 'force' ? 0 : index].name,
                    input: '{"query":"generated"}',
                  },
                ]
              : [{ type: 'text', text: 'Customers found' }],
            finishReason: calling ? 'tool-calls' : 'stop',
            usage,
            warnings: [],
          }
        },
      })
      const result = await new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5', tools: selections },
        context()
      )
      expect(result).toMatchObject({ content: 'Customers found' })
      const names = Object.keys(state.configurations[0].tools)
      expect(names).toHaveLength(3)
      expect(new Set(names).size).toBe(3)
      expect(names.every((name) => /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(name))).toBe(true)
      const calls = state.model.doGenerateCalls
      expect(calls).toHaveLength(4)
      expect(calls.map((call: any) => call.toolChoice)).toEqual(
        usageControl === 'force'
          ? [...names.map((toolName) => ({ type: 'tool', toolName })), { type: 'auto' }]
          : Array.from({ length: 4 }, () => ({ type: 'auto' }))
      )
      if (usageControl === 'auto')
        expect(calls[0].tools.map((tool: any) => tool.name)).toEqual(names)
      expect(
        vi.mocked(executeTool).mock.calls.map(([id, args]) => ({
          id,
          serverId: args.serverId,
          toolName: args.toolName,
          query: args.arguments.query,
        }))
      ).toEqual(
        selections.map(({ params }) => ({
          id: 'mcp',
          serverId: params.serverId,
          toolName: params.toolName,
          query: params.query,
        }))
      )
    }
  )
  it.each(['custom', 'mcp'])(
    'preserves %s dictionary schemas and arguments through the actual OpenAI request and shared dispatch',
    async (kind) => {
      const parameters: NonNullable<ToolConfig['inputSchema']> = {
        type: 'object',
        properties: {
          headers: { type: 'object', additionalProperties: { type: 'string' } },
          payload: { type: 'object' },
        },
        required: ['headers', 'payload'],
      }
      const args = { headers: { 'x-value': 'kept' }, payload: { dynamic: { nested: true } } }
      const requests: any[] = []
      vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(String(url)).toBe('https://api.openai.com/v1/responses')
        const body = JSON.parse(String(init?.body))
        requests.push(body)
        return Response.json({
          id: `resp_${requests.length}`,
          object: 'response',
          created_at: 0,
          model: body.model,
          status: 'completed',
          output:
            requests.length === 1
              ? [
                  {
                    id: 'call',
                    type: 'function_call',
                    call_id: 'dictionary-call',
                    name: body.tools[0].name,
                    arguments: JSON.stringify(args),
                    status: 'completed',
                  },
                ]
              : [
                  {
                    id: 'answer',
                    type: 'message',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'Done', annotations: [] }],
                  },
                ],
          usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 },
        })
      })
      vi.mocked(mcpService.discoverServerTools).mockResolvedValue([
        {
          name: 'lookup',
          serverId: mcpTool.params.serverId,
          serverName: 'Research',
          inputSchema: parameters,
        },
      ])
      vi.mocked(createNativeModel).mockImplementationOnce(realCreateNativeModel)
      vi.mocked(getToolAsync).mockResolvedValue({
        ...customDefinition,
        id: 'custom_dictionary',
        name: 'Dictionary',
        description: 'Receive dictionaries',
        inputSchema: parameters,
      })
      const configured =
        kind === 'mcp'
          ? {
              type: 'mcp',
              params: { serverId: mcpTool.params.serverId, toolName: 'lookup' },
              usageControl: 'force' as const,
            }
          : {
              type: 'custom-tool',
              toolId: 'custom_dictionary',
              usageControl: 'force' as const,
            }
      const result = await new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5', tools: [configured] },
        context()
      )
      expect(result).toMatchObject({ content: 'Done', tokens: { total: 10 } })
      expect(requests).toHaveLength(2)
      expect(requests[0].tools[0]).toMatchObject({
        strict: false,
        parameters: { properties: parameters.properties },
      })
      const [id, dispatched] = vi.mocked(executeTool).mock.calls[0]
      expect(id).toEqual(
        kind === 'mcp' ? 'mcp' : expect.objectContaining({ id: 'custom_dictionary' })
      )
      expect(kind === 'mcp' ? dispatched.arguments : dispatched).toMatchObject(args)
      if (kind === 'mcp')
        expect(dispatched).toMatchObject({ serverId: mcpTool.params.serverId, toolName: 'lookup' })
    }
  )
  it.each(['auto', 'force'] as const)(
    'dispatches a long MCP identity using Mastra-normalized %s selection',
    async (usageControl) => {
      const toolName = 'get_graphql_type_schema'
      const nativeName = `mcp-${mcpTool.params.serverId}-${toolName}`.slice(0, 63)
      vi.mocked(mcpService.discoverServerTools).mockResolvedValue([
        {
          name: toolName,
          serverId: mcpTool.params.serverId,
          serverName: 'Research',
          inputSchema: { type: 'object' },
        },
      ])
      let first = true
      state.model = new MastraLanguageModelV2Mock({
        doGenerate: async (options) => {
          const callTool = first
          first = false
          return {
            content: callTool
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: 'schema-call',
                    toolName: options.tools![0].name,
                    input: '{}',
                  },
                ]
              : [{ type: 'text', text: 'Schema answer' }],
            finishReason: callTool ? 'tool-calls' : 'stop',
            usage,
            warnings: [],
          }
        },
      })
      const result = await new AgentBlockHandler().execute(
        block,
        {
          model: 'openai/gpt-5',
          tools: [{ ...mcpTool, usageControl, params: { ...mcpTool.params, toolName } }],
        },
        context()
      )
      expect(result).toMatchObject({ content: 'Schema answer' })
      expect(state.model.doGenerateCalls[0].tools.map((tool: any) => tool.name)).toEqual([
        nativeName,
      ])
      expect(state.model.doGenerateCalls[0].toolChoice).toEqual(
        usageControl === 'force' ? { type: 'tool', toolName: nativeName } : { type: 'auto' }
      )
      expect(executeTool).toHaveBeenCalledExactlyOnceWith(
        'mcp',
        expect.objectContaining({ serverId: mcpTool.params.serverId, toolName }),
        false,
        expect.anything(),
        expect.anything()
      )
    }
  )
  it.each([false, true])(
    'uses workspace-authorized discovery and the shared execution path (deployed=%s)',
    async (isDeployedContext) => {
      const fetcher = vi.fn()
      vi.stubGlobal('fetch', fetcher)
      await new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5', tools: [mcpTool] },
        context({ isDeployedContext })
      )
      expect(getUserEntityPermissions).toHaveBeenCalledWith('user-1', 'workspace', 'workspace-1')
      expect(mcpService.discoverServerTools).toHaveBeenCalledWith(
        'user-1',
        '550e8400-e29b-41d4-a716-446655440000',
        'workspace-1',
        isDeployedContext
      )
      expect(executeTool).toHaveBeenCalledOnce()
      const [toolId, params, skipPostProcess, execution, options] =
        vi.mocked(executeTool).mock.calls[0]
      expect(toolId).toBe('mcp')
      expect(params).toMatchObject({
        serverId: '550e8400-e29b-41d4-a716-446655440000',
        toolName: 'lookup',
        arguments: {
          query: 'fixed query',
          arguments: 'application input',
          _context: { userId: 'application user' },
        },
        _context: {
          userId: 'user-1',
          workspaceId: 'workspace-1',
          workflowId: 'workflow-1',
          executionId: 'execution-1',
          isDeployedContext,
        },
      })
      expect(skipPostProcess).toBe(false)
      expect(execution?.userId).toBe('user-1')
      expect(options?.signal).toBeInstanceOf(AbortSignal)
      expect(fetcher).not.toHaveBeenCalled()
      expect(state.model.doGenerateCalls).toHaveLength(2)
    }
  )
  it('rejects non-object MCP schemas before model contact', async () => {
    vi.mocked(mcpService.discoverServerTools).mockResolvedValueOnce([
      {
        name: 'lookup',
        serverId: '550e8400-e29b-41d4-a716-446655440000',
        serverName: 'Research',
        inputSchema: { type: 'array' },
      },
    ])
    await expect(
      new AgentBlockHandler().execute(block, { model: 'openai/gpt-5', tools: [mcpTool] }, context())
    ).rejects.toThrow('MCP input schema must be an object')
    expect(executeTool).not.toHaveBeenCalled()
    expect(state.model.doGenerateCalls).toEqual([])
  })
  it('rejects revoked workspace access before discovery', async () => {
    vi.mocked(getUserEntityPermissions).mockResolvedValueOnce(null)
    await expect(
      new AgentBlockHandler().execute(block, { model: 'openai/gpt-5', tools: [mcpTool] }, context())
    ).rejects.toThrow('Workspace access required')
    expect(mcpService.discoverServerTools).not.toHaveBeenCalled()
    expect(executeTool).not.toHaveBeenCalled()
    expect(state.model.doGenerateCalls).toEqual([])
  })
})

describe('native named Force tools', () => {
  it('uses the native name for invalid characters and a leading digit while dispatching the original ID', async () => {
    const configured = [
      {
        id: '9.lookup',
        description: 'Lookup',
        parameters: schema,
        usageControl: 'force' as const,
        configuredParamIds: [],
      },
    ]
    const tools = createOwnedTestToolSet(configured, context())
    const policy = createForcedToolPolicy(configured)
    const result = await new Agent({
      id: 'normalized',
      name: 'Normalized',
      instructions: '',
      model: state.model,
      tools,
    }).generate('Lookup', { maxSteps: 2, prepareStep: policy.prepareStep })
    policy.assertComplete(result.steps)
    expect(state.model.doGenerateCalls[0].toolChoice).toEqual({
      type: 'tool',
      toolName: '_9_lookup',
    })
    expect(vi.mocked(executeTool).mock.calls[0][0]).toBe('9.lookup')
  })

  it.each([
    { ids: [`${'lookup_'.repeat(9)}a`, `${'lookup_'.repeat(9)}b`] },
    { ids: ['lookup.value', 'lookup/value'] },
    { ids: ['9.lookup', '_9_lookup'] },
    { ids: ['same_operation', 'same_operation', 'same_operation__instance_1'] },
  ])('allocates unique native names for $ids without changing dispatch', async ({ ids }) => {
    const configured = ids.map((id, index) => ({
      id,
      description: 'Lookup',
      parameters: schema,
      params: { query: `fixed-${index}` },
      configuredParamIds: ['query'],
      usageControl: 'force' as const,
    }))
    const tools = createOwnedTestToolSet(configured, context())
    const names = Object.keys(tools)
    const policy = createForcedToolPolicy(configured)
    const result = await new Agent({
      id: 'collision',
      name: 'Collision',
      instructions: '',
      model: state.model,
      tools,
    }).generate('Lookup', { maxSteps: ids.length + 1, prepareStep: policy.prepareStep })
    policy.assertComplete(result.steps)
    expect(names).toHaveLength(ids.length)
    expect(names.every((name) => /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/.test(name))).toBe(true)
    expect(state.model.doGenerateCalls.map((call: any) => call.toolChoice)).toEqual([
      ...names.map((toolName) => ({ type: 'tool', toolName })),
      { type: 'auto' },
    ])
    expect(vi.mocked(executeTool).mock.calls.map(([id, params]) => [id, params.query])).toEqual(
      ids.map((id, index) => [id, `fixed-${index}`])
    )
  })

  it('runs two forced tools in configured order, then Auto; fixed args/context survive', async () => {
    const configured = [
      {
        id: 'first',
        description: 'First lookup',
        parameters: schema,
        params: { query: 'fixed' },
        configuredParamIds: ['query'],
        usageControl: 'force' as const,
      },
      {
        id: 'second',
        description: 'Second lookup',
        configuredParamIds: [],
        parameters: schema,
        usageControl: 'force' as const,
      },
    ]
    const executionContext = context({ currentVirtualBlockId: 'agent-1__parallel_0' })
    const tools = createOwnedTestToolSet(configured, executionContext)
    const policy = createForcedToolPolicy(configured)
    const agent = new Agent({
      id: 'forced',
      name: 'Forced',
      instructions: '',
      model: state.model,
      tools,
    })
    const result = await agent.generate('Look up both', {
      maxSteps: 5,
      prepareStep: policy.prepareStep,
      activeTools: Object.keys(tools),
    })
    policy.assertComplete(result.steps)
    expect(state.model.doGenerateCalls.map((call: any) => call.toolChoice)).toEqual([
      { type: 'tool', toolName: 'first' },
      { type: 'tool', toolName: 'second' },
      { type: 'auto' },
    ])
    expect(vi.mocked(executeTool).mock.calls[0][0]).toBe('first')
    expect(vi.mocked(executeTool).mock.calls[0][1]).toMatchObject({
      query: 'fixed',
      _context: {
        userId: 'user-1',
        workspaceId: 'workspace-1',
        workflowId: 'workflow-1',
        toolExecutionId: executionContext.currentVirtualBlockId,
      },
    })
    expect(vi.mocked(executeTool).mock.calls[0][3]).toBe(executionContext)
    expect(result.text).toBe('Native response')
  })

  it('binds repeated native instances to their own fixed arguments and original application ID', async () => {
    const configured = ['first', 'second'].map((query) => ({
      id: 'same_operation',
      description: 'Operation',
      parameters: schema,
      params: { query },
      configuredParamIds: ['query'],
      usageControl: 'force' as const,
    }))
    const tools = createOwnedTestToolSet(configured, context())
    expect(Object.keys(tools)).toHaveLength(2)
    expect(Object.keys(createOwnedTestToolSet(configured, context()))).toEqual(Object.keys(tools))
    const policy = createForcedToolPolicy(configured)
    const result = await new Agent({
      id: 'duplicates',
      name: 'Duplicates',
      instructions: '',
      model: state.model,
      tools,
    }).generate('Run both', {
      maxSteps: 4,
      activeTools: Object.keys(tools),
      prepareStep: policy.prepareStep,
    })
    policy.assertComplete(result.steps)
    expect(vi.mocked(executeTool).mock.calls.map(([id, args]) => [id, args.query])).toEqual([
      ['same_operation', 'first'],
      ['same_operation', 'second'],
    ])
    expect(state.model.doGenerateCalls.map((call: any) => call.toolChoice)).toEqual([
      ...Object.keys(tools).map((toolName) => ({ type: 'tool', toolName })),
      { type: 'auto' },
    ])
    const auto = configured.map((tool) => ({ ...tool, usageControl: 'auto' as const }))
    expect(createForcedToolPolicy(auto).prepareStep({ steps: [], tools }).activeTools).toEqual(
      Object.keys(tools)
    )
  })

  it.each([false, true])(
    'refuses an answer after a skipped forced tool (structured=%s)',
    async (structured) => {
      state.model = new MastraLanguageModelV2Mock({
        doGenerate: async () => ({
          content: [{ type: 'text', text: structured ? '{"answer":42}' : 'Skipped the lookup' }],
          finishReason: 'stop',
          usage,
          warnings: [],
        }),
      })
      await expect(
        new AgentBlockHandler().execute(
          block,
          {
            model: 'openai/gpt-5',
            tools: [customTool],
            userPrompt: 'Look up',
            responseFormat: structured ? answerFormat : undefined,
          },
          context()
        )
      ).rejects.toMatchObject({
        message: expect.stringContaining('did not complete forced tools: custom_lookup'),
        tokens: { total: 5 },
      })
      expect(state.model.doGenerateCalls).toHaveLength(1)
      expect(executeTool).not.toHaveBeenCalled()
    }
  )

  it('keeps Force pending when a tool call fails', async () => {
    vi.mocked(executeTool).mockResolvedValue({ success: false, output: {}, error: 'Denied' })
    const configured = [
      {
        id: 'denied',
        description: 'Denied tool',
        configuredParamIds: [],
        parameters: schema,
        usageControl: 'force' as const,
      },
    ]
    const tools = createOwnedTestToolSet(configured, context())
    const policy = createForcedToolPolicy(configured)
    const result = await new Agent({
      id: 'denied',
      name: 'Denied',
      instructions: '',
      model: state.model,
      tools,
    }).generate('Look up', { maxSteps: 2, prepareStep: policy.prepareStep })
    expect(() => policy.assertComplete(result.steps)).toThrow('did not complete forced tools')
    expect(state.model.doGenerateCalls).toHaveLength(2)
  })
})

describe('native forced sequence failures and completion accounting', () => {
  it.each([false, true])(
    'allows a 130-second tool unless the workflow is cancelled (cancel=%s)',
    async (cancel) => {
      vi.useFakeTimers()
      // Node's native AbortSignal.timeout does not use Vitest's clock.
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
        const controller = new AbortController()
        setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), delay)
        return controller.signal
      })
      let cancelled = false
      const shouldCancelExecution = vi.fn(async () => cancelled)
      let toolSignal: AbortSignal | undefined
      vi.mocked(executeTool).mockImplementationOnce(
        async (_id, _params, _skip, _context, options) => {
          toolSignal = options?.signal
          return new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => resolve({ success: true, output: { found: true } }),
              130_000
            )
            toolSignal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer)
                reject(toolSignal?.reason)
              },
              { once: true }
            )
          })
        }
      )
      try {
        const result = new AgentBlockHandler()
          .execute(
            block,
            { model: 'openai/gpt-5', tools: [customTool], userPrompt: 'Lookup' },
            context({ shouldCancelExecution })
          )
          .catch((error) => error)
        await vi.waitFor(() => expect(executeTool).toHaveBeenCalledOnce())
        await vi.advanceTimersByTimeAsync(120_000)
        expect(toolSignal).toBeInstanceOf(AbortSignal)
        expect(toolSignal!.aborted).toBe(false)
        cancelled = cancel
        await vi.advanceTimersByTimeAsync(10_000)
        const output = await result
        expect(toolSignal!.aborted).toBe(cancel)
        expect(output).toMatchObject({ tokens: { total: cancel ? 5 : 10 } })
        if (cancel) expect(output).toBeInstanceOf(Error)
        else {
          expect(output).toMatchObject({ content: 'Native response' })
          expect(state.model.doGenerateCalls.map((call: any) => call.toolChoice)).toEqual([
            { type: 'tool', toolName: 'custom_lookup' },
            { type: 'auto' },
          ])
        }
        const checks = shouldCancelExecution.mock.calls.length
        await vi.advanceTimersByTimeAsync(1000)
        expect(shouldCancelExecution).toHaveBeenCalledTimes(checks)
      } finally {
        timeout.mockRestore()
        vi.clearAllTimers()
        vi.useRealTimers()
      }
    }
  )
  it.each([
    { name: 'Auto text', stream: false, forcedCount: 0, structured: false },
    { name: 'streamed Auto text', stream: true, forcedCount: 0, structured: false },
    { name: 'four forced tools', stream: false, forcedCount: 4, structured: false },
    {
      name: 'five forced tools and streamed text',
      stream: true,
      forcedCount: 5,
      structured: false,
    },
    {
      name: 'six forced tools and structured output',
      stream: false,
      forcedCount: 6,
      structured: true,
    },
  ])(
    'reserves the final native step for an answer after $name',
    async ({ stream, forcedCount, structured }) => {
      const steps = Math.max(5, forcedCount + 1)
      const answer = structured ? '{"answer":42}' : 'Final answer from available results'
      const toolCall = (toolName: string) => ({
        type: 'tool-call' as const,
        toolCallId: crypto.randomUUID(),
        toolName,
        input: forcedCount ? '{}' : '{"query":"keep searching"}',
      })
      state.model = new MastraLanguageModelV2Mock({
        doGenerate: async (options) => {
          const final = options.toolChoice?.type === 'none'
          return {
            content: final
              ? [{ type: 'text', text: answer }]
              : [
                  { type: 'text', text: 'Still searching' },
                  toolCall(
                    options.toolChoice?.type === 'tool'
                      ? options.toolChoice.toolName
                      : 'custom_lookup'
                  ),
                ],
            finishReason: final ? 'stop' : 'tool-calls',
            usage,
            warnings: [],
          }
        },
      })
      const result = await new AgentBlockHandler()
        .execute(
          block,
          {
            model: 'openai/gpt-5',
            systemPrompt: 'Respect the original policy',
            userPrompt: 'Search until done',
            tools: forcedCount
              ? Array.from({ length: forcedCount }, (_, index) => ({
                  ...customTool,
                  params: { query: `required-${index}` },
                }))
              : [{ ...customTool, usageControl: 'auto' }],
            responseFormat: structured ? answerFormat : undefined,
          },
          context({ stream })
        )
        .catch((error) => error)
      let output: any = result
      let text: unknown
      if (stream) {
        const streamed = result as StreamingExecution
        text = await new Response(streamed.stream).text().catch((error) => error)
        output = streamed.execution.output
      }
      if (forcedCount)
        expect(vi.mocked(executeTool).mock.calls.map(([, params]) => params.query)).toEqual(
          Array.from({ length: forcedCount }, (_, index) => `required-${index}`)
        )
      expect(executeTool).toHaveBeenCalledTimes(steps - 1)
      if (stream) expect(text).toBe(answer)
      expect(output).toMatchObject({
        ...(structured ? { answer: 42 } : { content: answer }),
        tokens: { prompt: steps * 2, completion: steps * 3, total: steps * 5 },
      })
      const calls = state.model.doGenerateCalls
      expect(calls).toHaveLength(steps)
      expect(calls.at(-1)).toMatchObject({ toolChoice: { type: 'none' }, tools: undefined })
      expect(JSON.stringify(calls.at(-1).prompt)).toContain('Respect the original policy')
      for (const call of calls.slice(0, -1)) {
        expect(call.toolChoice?.type).toBe(forcedCount ? 'tool' : 'auto')
        expect(call.tools).toContainEqual(
          expect.objectContaining({
            name: forcedCount ? call.toolChoice.toolName : 'custom_lookup',
          })
        )
      }
    }
  )

  it.each([false, true])(
    'rejects an empty final answer, retaining usage (stream=%s)',
    async (stream) => {
      state.model = fixture(' \n\t ')
      const generate = new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5' },
        context({ stream })
      )
      if (stream) {
        const result = (await generate) as StreamingExecution
        await expect(new Response(result.stream).text()).rejects.toThrow('final answer')
        expect(result.execution.output.tokens).toMatchObject({ total: 5 })
      } else await expect(generate).rejects.toMatchObject({ tokens: { total: 5 } })
    }
  )

  it('rejects a native model that ignores the pending named Force choice', async () => {
    state.model = new MastraLanguageModelV2Mock({
      doGenerate: async () => ({
        content: [
          {
            type: 'tool-call',
            toolCallId: crypto.randomUUID(),
            toolName: 'second',
            input: '{"query":"generated"}',
          },
        ],
        finishReason: 'tool-calls',
        usage,
        warnings: [],
      }),
    })
    const configured = ['first', 'second'].map((id) => ({
      id,
      description: id,
      parameters: schema,
      configuredParamIds: [],
      usageControl: 'force' as const,
    }))
    const tools = createOwnedTestToolSet(configured, context())
    const policy = createForcedToolPolicy(configured)
    await expect(
      new Agent({
        id: 'wrong-order',
        name: 'Wrong order',
        instructions: '',
        model: state.model,
        tools,
      }).generate('Look up', { maxSteps: 3, prepareStep: policy.prepareStep })
    ).rejects.toThrow('expected forced tool first, received second')
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('keeps completed native tokens when cancellation stops a later forced step', async () => {
    const shouldCancelExecution = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    await expect(
      new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5', tools: [customTool], userPrompt: 'Lookup' },
        context({ shouldCancelExecution })
      )
    ).rejects.toMatchObject({ tokens: { total: 5 }, cost: { status: 'unavailable' } })
    expect(executeTool).toHaveBeenCalledTimes(1)
  })

  it.each([
    [0, '{"answer":42}'],
    [2, '{"answer":42}'],
    [0, '<｜｜DSML｜｜ invoke name="exa_search">'],
  ] as const)(
    'uses native DeepSeek JSON with %i tool rounds and response %s',
    async (rounds, content) => {
      const requests: any[] = []
      const tools = [exaSearchTool, exaGetContentsTool]
      vi.mocked(getBlock).mockReturnValue(ExaBlock)
      vi.mocked(getTool).mockReturnValueOnce(exaSearchTool).mockReturnValueOnce(exaGetContentsTool)
      vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        expect(new URL(String(url)).hostname).toBe('api.deepseek.com')
        const body = JSON.parse(String(init?.body))
        requests.push(body)
        const callTool = requests.length <= rounds
        const message = callTool
          ? {
              content: null,
              tool_calls: [
                {
                  id: `lookup-${requests.length}`,
                  type: 'function',
                  function: {
                    name: tools[requests.length - 1].id,
                    arguments: JSON.stringify(
                      requests.length === 1
                        ? { query: 'fixture' }
                        : { urls: 'https://example.test/result' }
                    ),
                  },
                },
              ],
            }
          : { content }
        return Response.json({
          id: `completion-${requests.length}`,
          object: 'chat.completion',
          created: 1,
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', ...message },
              finish_reason: callTool ? 'tool_calls' : 'stop',
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        })
      })
      vi.mocked(createNativeModel).mockImplementationOnce(realCreateNativeModel)
      const result = (await new AgentBlockHandler().execute(
        block,
        {
          model: 'deepseek/deepseek-v4-flash',
          tools: tools.map(({ id }) => ({ type: 'exa', operation: id })),
          userPrompt: 'Report the available evidence',
          responseFormat: answerFormat,
        },
        context({ stream: true })
      )) as StreamingExecution
      const published = new Response(result.stream).text()
      if (content.startsWith('<')) {
        await expect(published).rejects.toThrow()
        expect(result.execution.output).not.toHaveProperty('answer')
      } else {
        expect(await published).toBe(content)
        expect(result.execution.output.answer).toBe(42)
      }
      expect(requests).toHaveLength(rounds + 1)
      expect(result.execution.output.tokens).toMatchObject({ total: 5 * requests.length })
      for (const request of requests) {
        expect(request.response_format).toEqual({ type: 'json_object' })
        expect(
          request.tools.map((tool: { function: { name: string } }) => tool.function.name)
        ).toEqual(tools.map((tool) => tool.id))
      }
      expect(
        requests.at(-1).messages.filter((m: { role: string }) => m.role === 'tool')
      ).toHaveLength(rounds)
      expect(vi.mocked(executeTool).mock.calls.map(([id]) => id)).toEqual(
        tools.slice(0, rounds).map((tool) => tool.id)
      )
    }
  )

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
    ['unsupported', false],
  ] as const)('uses Gemini native JSON with tools=%s, stream=%s', async (withTools, stream) => {
    const requests: any[] = []
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toContain('generativelanguage.googleapis.com')
      expect(new URL(String(url)).pathname).toMatch(/:generateContent$/)
      const body = JSON.parse(String(init?.body))
      requests.push(body)
      if (
        withTools === 'unsupported' &&
        body.tools?.length &&
        body.generationConfig.responseMimeType === 'application/json'
      )
        return Response.json(
          {
            error: {
              code: 400,
              message: 'Function calling with application/json is unsupported',
            },
          },
          { status: 400 }
        )
      const callTool = withTools && requests.length === 1
      const response = {
        candidates: [
          {
            content: {
              role: 'model',
              parts: callTool
                ? [
                    { text: 'Searching...' },
                    { functionCall: { name: 'custom_lookup', args: { query: 'generated' } } },
                  ]
                : [{ text: '{"answer":42}' }],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 },
      }
      return Response.json(response)
    })
    vi.mocked(createNativeModel).mockImplementationOnce(realCreateNativeModel)
    const generation = new AgentBlockHandler().execute(
      block,
      {
        model:
          withTools === 'unsupported' ? 'google/gemini-2.5-flash' : 'google/gemini-3-flash-preview',
        reasoningEffort: 'low',
        tools: withTools ? [customTool] : [],
        userPrompt: 'Lookup then answer',
        responseFormat: answerFormat,
      },
      context({ stream })
    )
    if (withTools === 'unsupported') {
      await expect(generation).rejects.toThrow()
      expect(requests).toHaveLength(1)
      expect(requests[0].tools[0].functionDeclarations[0].name).toBe('custom_lookup')
      expect(executeTool).not.toHaveBeenCalled()
      return
    }
    const result = await generation
    if (stream) {
      const streamed = result as StreamingExecution
      expect(await new Response(streamed.stream).text()).toBe('{"answer":42}')
    }
    const output = stream ? (result as StreamingExecution).execution.output : result
    expect(output).toMatchObject({ answer: 42, tokens: { total: withTools ? 10 : 5 } })
    expect(requests).toHaveLength(withTools ? 2 : 1)
    for (const request of requests)
      expect(request.generationConfig.responseMimeType).toBe('application/json')
    if (withTools) expect(requests[0].tools[0].functionDeclarations[0].name).toBe('custom_lookup')
    expect(output).not.toHaveProperty('toolCalls')
    expect(output).not.toHaveProperty('toolResults')
    const history = getInferenceFacts(output)!.history!
    const { messages } = await (await getAgentMemory()).recall({
      threadId: history.threadId,
      resourceId: history.resourceId,
      perPage: false,
    })
    expect(
      messages.some(
        (message) =>
          message.role === 'user' &&
          JSON.stringify(message.content.parts).includes('Lookup then answer')
      )
    ).toBe(true)
    if (withTools)
      expect(messages.flatMap((message) => message.content.parts)).toContainEqual(
        expect.objectContaining({
          type: 'tool-invocation',
          toolInvocation: expect.objectContaining({
            toolName: 'custom_lookup',
            state: 'result',
            result: { found: true },
          }),
        })
      )
  })
})

describe('native history for repeated workflow Agents', () => {
  const flatten = (spans: TraceSpan[]): TraceSpan[] =>
    spans.flatMap((span) => [span, ...flatten(span.children ?? [])])

  it.each([
    ['parallel', false],
    ['parallel', true],
    ['loop', false],
    ['loop', true],
  ] as const)('uses the logged block identity in %s history (stream=%s)', async (kind, stream) => {
    const workflow = createMinimalWorkflow()
    const agent = workflow.blocks[1]
    agent.metadata!.id = 'agent'
    agent.config.params = { model: 'openai/gpt-5', userPrompt: 'Reply' }
    workflow.blocks.push({ ...agent, id: 'container', metadata: { id: kind, name: kind } })
    workflow.connections = [
      { source: 'trigger', target: 'container' },
      { source: 'container', target: agent.id, sourceHandle: `${kind}-start-source` },
    ]
    if (kind === 'parallel')
      workflow.parallels = {
        container: { id: 'container', nodes: [agent.id], count: 2, parallelType: 'count' },
      }
    else
      workflow.loops = {
        container: { id: 'container', nodes: [agent.id], iterations: 2, loopType: 'for' },
      }
    const result = await new Executor({
      workflow,
      contextExtensions: {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        workflowLogId: 'log-1',
        executionId: 'execution-1',
        stream,
        selectedOutputs: [agent.id],
      },
    }).execute('workflow-1', 'trigger')
    expect(result.success).toBe(true)
    const agents = flatten(buildTraceSpans(result).traceSpans).filter(
      (span) => span.inference?.history
    )
    expect(agents).toHaveLength(2)
    expect(new Set(agents.map((span) => span.inference!.history!.threadId)).size).toBe(2)
    for (const span of agents) {
      const thread = await (await getNativeMemoryStore()).getThreadById(span.inference!.history!)
      expect(thread?.metadata?.blockId).toBe(span.blockId)
      const { messages } = await (await getAgentMemory()).recall({
        ...span.inference!.history!,
        perPage: false,
      })
      expect(messages.some((message) => message.role === 'assistant')).toBe(true)
    }
  })
})

describe('native structured streams through the workflow executor', () => {
  it.each([
    ['```json\n{"answer":42}\n```', true],
    ['{"answer":"invalid"}', false],
    [' \n\t ', false],
  ])('finalizes native output %s and retains completed accounting', async (finalText, valid) => {
    state.nativeCost = { total: 0.006 }
    vi.mocked(executeTool).mockResolvedValue({
      success: true,
      output: withInferenceFacts(
        { found: true, cost: { total: 0.004, status: 'reported' } },
        { cost: { total: 0.004, status: 'reported' }, generatedFields: ['cost'] }
      ),
    })
    state.model = fixture(finalText, 'Searching...')
    const workflow = createMinimalWorkflow()
    workflow.blocks[1].metadata!.id = 'agent'
    workflow.blocks[1].inputs.temperature = 'number'
    workflow.blocks[1].config = {
      tool: 'llm_chat',
      params: {
        model: 'openai/gpt-5',
        userPrompt: 'Lookup then answer',
        temperature: '{{RETIRED_AGENT_SETTING}}',
        tools: [customTool],
        responseFormat: JSON.stringify(answerFormat),
      },
    }
    const onExecutionEvent = vi.fn()
    const executor = new Executor({
      workflow,
      contextExtensions: {
        workspaceId: 'workspace-1',
        workflowLogId: 'log-1',
        executionId: 'execution-1',
        userId: 'user-1',
        stream: true,
        selectedOutputs: ['block1'],
        onExecutionEvent,
      },
    })
    const contextSpy = vi.spyOn(executor as any, 'createExecutionContext')

    const result = await executor.execute('workflow-1', 'trigger')

    expect(result.success).toBe(valid)
    expect(executeTool).toHaveBeenCalledTimes(1)
    const log = result.logs?.find((log) => log.blockId === 'block1')
    expect(log?.input).not.toHaveProperty('temperature')
    const output = log?.output
    expect(output).toMatchObject({
      model: 'openai/gpt-5',
      cost: { total: 0.006 },
    })
    expect(output).not.toHaveProperty('toolResults')
    expect(JSON.stringify(getInferenceFacts(output))).not.toContain('"found"')
    expect(state.model.doGenerateCalls).toHaveLength(2)
    expect(output?.tokens?.total).toBe(10)
    expect(contextSpy.mock.results[0].value.blockStates.get('block1').output).toMatchObject(output)
    if (valid) {
      expect(result.output).toMatchObject({ answer: 42, tokens: { total: 10 } })
      expect(result.output).not.toHaveProperty('content')
      expect(onExecutionEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stream:done' })
      )
      const displayedText = onExecutionEvent.mock.calls
        .map(([event]) => (event.type === 'stream:chunk' ? event.data.chunk : ''))
        .join('')
      expect(displayedText).toBe('{"answer":42}')
    } else {
      expect(result.error).toBeTruthy()
      if (!finalText.trim())
        expect(result.error).toContain('The model did not return a JSON object')
      expect(onExecutionEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stream:done' })
      )
    }
  })
})

it.each(['no-tools', 'forced-tool', 'final-answer', 'terminal-error'])(
  'publishes only validated native answers through workflow chat (%s)',
  async (scenario) => {
    const withTools = scenario === 'forced-tool' || scenario === 'final-answer'
    let failed = false
    const transient = Object.assign(new Error('Provider request failed'), {
      statusCode: scenario === 'terminal-error' ? 401 : 503,
      isRetryable: scenario !== 'terminal-error',
    })
    state.nativeCost = { status: 'partial', availableTotal: 0.006 }
    const model = fixture('Recovered answer', 'Searching...')
    state.model = new MastraLanguageModelV2Mock({
      doGenerate: async (options) => {
        if (!failed && (scenario !== 'final-answer' || options.toolChoice?.type !== 'tool')) {
          failed = true
          throw transient
        }
        return model.doGenerate(options)
      },
    })
    const workflow = createMinimalWorkflow()
    workflow.blocks[1].metadata!.id = 'agent'
    workflow.blocks[1].config.params = {
      model: 'openai/gpt-5',
      userPrompt: 'Answer after any required tool',
      tools: withTools ? [customTool] : [],
    }
    const chat = createChatOutputEventReader(['block1'])
    const published: string[] = []
    const chunks: string[] = []
    const result = await new Executor({
      workflow,
      contextExtensions: {
        workspaceId: 'workspace-1',
        workflowLogId: 'log-1',
        executionId: 'execution-1',
        userId: 'user-1',
        stream: true,
        selectedOutputs: ['block1'],
        onExecutionEvent: async (event) => {
          if (event.type === 'stream:chunk') chunks.push(event.data.chunk)
          for (const output of chat.readEvent({
            ...event,
            executionId: 'execution-1',
            workflowId: 'workflow-1',
            timestamp: event.timestamp ?? new Date().toISOString(),
          }))
            if (output.type === 'content') published.push(output.content)
        },
      },
    }).execute('workflow-1', 'trigger')

    const succeeded = scenario !== 'terminal-error'
    expect(result.success).toBe(succeeded)
    expect(chunks).toEqual(succeeded ? ['Recovered answer'] : [])
    expect(published).toEqual(chunks)
    expect(executeTool).toHaveBeenCalledTimes(withTools ? 1 : 0)
    const calls = state.model.doGenerateCalls
    expect(calls.map((call: any) => call.toolChoice?.type)).toEqual(
      scenario === 'forced-tool'
        ? ['tool', 'tool', 'auto']
        : scenario === 'final-answer'
          ? ['tool', 'auto', 'auto']
          : succeeded
            ? [undefined, undefined]
            : [undefined]
    )
    if (succeeded)
      expect(result.output).toMatchObject({
        content: 'Recovered answer',
        tokens: { total: withTools ? 10 : 5 },
        cost: { status: 'partial', availableTotal: 0.006 },
      })
  }
)

it.each(
  ['accounting', 'history'].flatMap((phase) =>
    ['workflow', 'consumer'].map((source) => ({ phase, source }))
  )
)(
  'awaits native $phase settlement before terminalizing $source cancellation',
  async ({ phase, source }) => {
    let started!: () => void
    let release!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const hold = async () => {
      started()
      await pending
    }
    const store = await getNativeMemoryStore()
    const save = store.saveMessages.bind(store)
    const spy =
      phase === 'history'
        ? vi.spyOn(store, 'saveMessages').mockImplementation(async (args) => {
            if (args.messages.some((message) => message.role === 'assistant')) await hold()
            return save(args)
          })
        : undefined
    if (phase === 'accounting') state.outputStep.mockImplementationOnce(hold)
    const result = (await new AgentBlockHandler().execute(
      block,
      { model: 'openai/gpt-5', userPrompt: 'Finish the request' },
      context({
        stream: true,
        shouldCancelExecution: async () => {
          if (source === 'workflow' && state.model.doGenerateCalls.length) await entered
          return source === 'workflow' && state.model.doGenerateCalls.length > 0
        },
      })
    )) as StreamingExecution
    const reader = result.stream.getReader()
    const reading = reader.read().catch((error: unknown) => error)
    await entered
    let terminal = false
    const finished = (source === 'consumer' ? reader.cancel() : reading).finally(() => {
      terminal = true
    })
    try {
      const signal = (state.finance.mock.calls[0][0] as { signal: AbortSignal }).signal
      await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 2000 })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(terminal).toBe(false)
      expect(result.execution.output).toEqual({})
    } finally {
      release()
      await finished
      spy?.mockRestore()
    }
    if (source === 'workflow') expect(await reading).toBeInstanceOf(Error)
    expect(result.execution.output.tokens).toMatchObject({ total: 5 })
    if (phase === 'history') {
      const history = getInferenceFacts(result.execution.output)!.history!
      const saved = await store.listMessages({ threadId: history.threadId, perPage: false })
      expect(saved.messages.some((message) => message.role === 'assistant')).toBe(true)
    }
  }
)

it('aborts an in-flight model request and retains earlier work', async () => {
  let cancelled = false
  let started!: () => void
  const modelStepStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  vi.mocked(executeTool).mockResolvedValue({
    success: true,
    output: withInferenceFacts(
      { found: true, cost: { total: 0.004, status: 'reported' } },
      { cost: { total: 0.004, status: 'reported' }, generatedFields: ['cost'] }
    ),
  })
  const model = fixture()
  state.model = new MastraLanguageModelV2Mock({
    doGenerate: async (options) => {
      if (options.toolChoice?.type === 'tool') return model.doGenerate(options)
      return new Promise((_resolve, reject) => {
        options.abortSignal!.addEventListener('abort', () => reject(options.abortSignal!.reason), {
          once: true,
        })
        started()
      })
    },
  })
  const result = (await new AgentBlockHandler().execute(
    block,
    {
      model: 'openai/gpt-5',
      userPrompt: 'Lookup then stream',
      tools: [customTool],
    },
    context({ stream: true, shouldCancelExecution: async () => cancelled })
  )) as StreamingExecution
  const reader = result.stream.getReader()
  const firstRead = reader.read()
  await modelStepStarted
  cancelled = true
  await expect(firstRead).rejects.toThrow()
  expect(result.execution.output.tokens).toMatchObject({ total: 5 })
  expect(result.execution.output.cost).toMatchObject({ status: 'unavailable' })
})

it('propagates a failed inference tool callback to the native loop', async () => {
  vi.mocked(executeTool).mockResolvedValue({
    success: false,
    error: 'Vision cancelled',
    output: withInferenceFacts(
      { tokens: { total: 9 }, cost: { total: 0.002 } },
      {
        tokens: { total: 9 },
        cost: { total: 0.002 },
        generatedFields: ['tokens', 'cost'],
      }
    ),
  })
  const tools = createOwnedTestToolSet(
    [
      {
        id: 'vision',
        description: 'Vision',
        parameters: { type: 'object', properties: {} },
        configuredParamIds: [],
      },
    ],
    context()
  )
  await expect(
    tools.vision.execute?.({}, { agent: { toolCallId: 'failed-vision' } } as any)
  ).rejects.toThrow('Vision cancelled')
})

it.each([false, true])(
  'keeps structured error/stream/execution and accounting roots through actual executor (stream=%s)',
  async (stream) => {
    const business = {
      model: 'Corolla',
      toolCalls: 'schema',
      toolResults: ['schema'],
      providerTiming: 'schema',
      toolCost: 99,
      unavailableToolCosts: 0,
      tokens: { total: 9000 },
      cost: { total: 0 },
      error: 'ordinary data',
      stream: 'ordinary data',
      execution: { success: false },
    }
    state.model = fixture(JSON.stringify(business))
    const workflow = createMinimalWorkflow()
    workflow.blocks[1].metadata!.id = 'agent'
    workflow.blocks[1].config = {
      tool: 'llm_chat',
      params: {
        model: 'openai/gpt-5',
        userPrompt: 'return structured data',
        responseFormat: {
          schema: {
            type: 'object',
            properties: {
              model: { type: 'string' },
              toolCalls: { type: 'string' },
              toolResults: { type: 'array', items: { type: 'string' } },
              providerTiming: { type: 'string' },
              toolCost: { type: 'number' },
              unavailableToolCosts: { type: 'number' },
              tokens: {
                type: 'object',
                properties: { total: { type: 'number' } },
                required: ['total'],
              },
              cost: {
                type: 'object',
                properties: { total: { type: 'number' } },
                required: ['total'],
              },
              error: { type: 'string' },
              stream: { type: 'string' },
              execution: {
                type: 'object',
                properties: { success: { type: 'boolean' } },
                required: ['success'],
              },
            },
            required: Object.keys(business),
            additionalProperties: false,
          },
        },
      },
    }
    const executor = new Executor({
      workflow,
      contextExtensions: {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        workflowLogId: 'log-1',
        executionId: 'execution-1',
        stream,
        selectedOutputs: ['block1'],
      },
    })
    const result = await executor.execute('workflow-1', 'trigger')
    expect(result.success).toBe(true)
    const log = result.logs!.find(({ blockId }) => blockId === 'block1')!
    expect(log.success).toBe(true)
    expect(JSON.parse(JSON.stringify(log.output))).toEqual(business)
    expect(log.inference).toMatchObject({
      model: 'openai/gpt-5',
      tokens: { total: 5 },
      cost: { status: 'unavailable' },
    })
  }
)

it('removes a request-local key from failed-turn errors and canonical history without dropping known facts', async () => {
  const key = 'request-local-fixture-key'
  const userText =
    ' \n\tBefore user\n```xml\n<working_memory>literal user 🔥</working_memory>\n```\nAfter user\t \n'
  const assistantText =
    '\t \nBefore assistant\n```ts\nconst literal = "<working_memory>literal assistant 🔥</working_memory>"\n```\nAfter assistant \n\t'
  const memories = [
    { role: 'user' as const, content: userText },
    { role: 'assistant' as const, content: assistantText },
  ]
  state.model = new MastraLanguageModelV2Mock({
    doGenerate: async () => {
      throw new Error(`Provider rejected ${key}`)
    },
  })
  let failure: any
  try {
    await new AgentBlockHandler().execute(
      block,
      { model: 'openai/gpt-5', apiKey: key, memories, userPrompt: userText },
      context()
    )
  } catch (error) {
    failure = error
  }
  expect(failure).toBeInstanceOf(Error)
  expect(failure.message).toContain('[redacted]')
  expect(failure.message).not.toContain(key)
  expect(failure.cost).toMatchObject({ status: 'unavailable' })
  expect(state.model.doGenerateCalls).toHaveLength(1)
  expect(state.configurations[0]).toHaveProperty('memory')
  expect(state.configurations[0].mastra).toBeUndefined()
})

it('refuses an embedding model before generation admission or model contact', async () => {
  await expect(
    new AgentBlockHandler().execute(
      block,
      { model: 'openai/text-embedding-3-small', userPrompt: 'Generate', tools: [] },
      context()
    )
  ).rejects.toMatchObject({ status: 400 })
  expect(state.finance).not.toHaveBeenCalled()
  expect(resolveConfiguredModel).not.toHaveBeenCalled()
  expect(state.configurations).toEqual([])
  expect(executeTool).not.toHaveBeenCalled()
})

const liveToolImage = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6uO8AAAAASUVORK5CYII=',
  'base64'
)
const generatedFile = {
  id: 'generated-file',
  name: 'report.csv',
  key: 'workspace-1/workflow-1/execution-1/report.csv',
  url: 'https://storage.example.test/report.csv',
  size: 42,
  type: 'text/csv',
  uploadedAt: '2026-11-14T00:00:00.000Z',
  expiresAt: '2026-11-15T00:00:00.000Z',
}
it.each([false, true])(
  'preserves complete MCP results as JSON without promoting media (stream=%s)',
  async (stream) => {
    state.trackAdmissions = true
    state.model = fixture('Verified media answer')
    const functional = {
      content: [
        { type: 'text', text: 'Exact tool text' },
        { type: 'image', data: liveToolImage.toString('base64'), mimeType: 'image/png' },
        { type: 'audio', data: 'UklGRiQAAABXQVZF', mimeType: 'audio/wav' },
      ],
      structuredContent: { measurement: 42 },
      business: { value: 17 },
      attachments: [generatedFile, generatedFile],
    }
    const raw = withInferenceFacts(
      { ...functional, tokens: { total: 9 } },
      { tokens: { total: 9 }, generatedFields: ['tokens'] }
    )
    vi.mocked(executeTool).mockResolvedValue({ success: true, output: raw })
    vi.stubGlobal('fetch', vi.fn())
    let output = await new AgentBlockHandler().execute(
      block,
      { model: 'openai/gpt-5', userPrompt: 'Use one tool result', tools: [mcpTool] },
      context({ stream })
    )
    if (stream) {
      const streamed = output as StreamingExecution
      const reader = streamed.stream.getReader()
      while (!(await reader.read()).done) {}
      output = streamed.execution.output
    }
    const calls = state.model.doGenerateCalls
    expect(calls).toHaveLength(2)
    expect(state.admissions).toHaveBeenCalledTimes(2)
    expect(fetch).not.toHaveBeenCalled()
    expect(output).toMatchObject({ content: 'Verified media answer', tokens: { total: 10 } })
    expect(getInferenceFacts(output)?.files).toEqual([generatedFile])
    const modelOutput = calls[1].prompt
      .flatMap((message: any) => message.content)
      .find((part: any) => part.type === 'tool-result').output
    expect(modelOutput).toEqual({ type: 'json', value: functional })
    const history = getInferenceFacts(output)!.history!
    const { messages } = await (await getAgentMemory()).recall({
      threadId: history.threadId,
      resourceId: history.resourceId,
      perPage: false,
    })
    expect(messages.flatMap((message) => message.content.parts)).toContainEqual(
      expect.objectContaining({
        type: 'tool-invocation',
        toolInvocation: expect.objectContaining({ state: 'result', result: functional }),
      })
    )
  }
)

it.each(['owner-cancel', 'native-cancel'])(
  'stops cancelled tool results before the next model step (%s), retaining the completed effect',
  async (failure) => {
    const owner = new AbortController()
    const native = new AbortController()
    const raw = withInferenceFacts(
      {
        content: [{ type: 'image', data: liveToolImage.toString('base64'), mimeType: 'image/png' }],
        attachments: [generatedFile],
      },
      { cost: { total: 0.004, status: 'reported' }, generatedFields: [] }
    )
    const effect = vi.mocked(executeTool).mockImplementationOnce(async () => {
      if (failure === 'owner-cancel') owner.abort(new Error('Owner cancelled after effect'))
      if (failure === 'native-cancel') native.abort(new Error('Native cancelled after effect'))
      return { success: true, output: raw }
    })
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const { tools, files } = createAgentToolSet(
      [
        {
          id: 'image_result',
          description: 'Image result',
          configuredParamIds: [],
          parameters: { type: 'object', properties: {} },
        },
      ],
      block,
      context({ userId: 'user-1' }),
      owner
    )
    await expect(
      tools.image_result.execute?.({}, { abortSignal: native.signal })
    ).rejects.toBeInstanceOf(Error)
    expect(effect).toHaveBeenCalledOnce()
    expect([...files.values()]).toEqual([generatedFile])
    expect(fetcher).not.toHaveBeenCalled()
    expect(owner.signal.aborted).toBe(true)
  }
)

it.each([false, true])(
  'retains generated files after a later completion failure (stream=%s)',
  async (stream) => {
    state.model = fixture('Verified media answer')
    state.completionError = new Error('Completion failed after tool execution')
    vi.mocked(executeTool).mockResolvedValue({
      success: true,
      output: { nested: { report: generatedFile }, files: [generatedFile] },
    })
    let failure: unknown
    try {
      const result = await new AgentBlockHandler().execute(
        block,
        { model: 'openai/gpt-5', userPrompt: 'Create a report', tools: [customTool] },
        context({ stream })
      )
      if (stream) {
        const reader = (result as StreamingExecution).stream.getReader()
        while (!(await reader.read()).done) {}
      }
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ message: state.completionError.message })
    expect(getInferenceFacts(failure)?.files).toEqual([generatedFile])
    expect(failure).not.toHaveProperty('toolResults')
    expect(executeTool).toHaveBeenCalledOnce()
    expect(state.model.doGenerateCalls).toHaveLength(2)
  }
)

const businessUrl = 'https://private.fixture/api/files/serve/business.png?context=copilot'
it.each(
  [
    {
      shape: 'ordinary-json',
      raw: { content: [{ type: 'text', text: 'Literal JSON' }], business: { url: businessUrl } },
    },
    {
      shape: 'nested-mcp-wrapper',
      raw: {
        success: true,
        output: { content: [{ type: 'image', data: businessUrl, mimeType: 'image/png' }] },
      },
    },
    { shape: 'image-shaped-json', raw: { content: [{ type: 'image', url: businessUrl }] } },
    { shape: 'null-content', raw: { content: [null] } },
  ].flatMap((fixture) => [false, true].map((stream) => ({ ...fixture, stream })))
)(
  'preserves custom-tool $shape as JSON without a source fetch (stream=$stream)',
  async ({ raw, stream }) => {
    state.trackAdmissions = true
    state.model = fixture('Verified media answer')
    vi.mocked(executeTool).mockResolvedValue({ success: true, output: raw })
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    let output = await new AgentBlockHandler().execute(
      block,
      {
        model: 'openai/gpt-5',
        userPrompt: 'Use one result',
        tools: [customTool],
      },
      context({ stream })
    )
    if (stream) {
      const streamed = output as StreamingExecution
      const reader = streamed.stream.getReader()
      while (!(await reader.read()).done) {}
      output = streamed.execution.output
    }
    expect(output).toMatchObject({ content: 'Verified media answer' })
    const calls = state.model.doGenerateCalls
    expect(calls).toHaveLength(2)
    expect(state.admissions).toHaveBeenCalledTimes(2)
    expect(executeTool).toHaveBeenCalledOnce()
    expect(fetcher).not.toHaveBeenCalled()
    expect(
      calls[1].prompt
        .flatMap((message: any) => message.content)
        .find((part: any) => part.type === 'tool-result')?.output
    ).toEqual({ type: 'json', value: raw })
  }
)
