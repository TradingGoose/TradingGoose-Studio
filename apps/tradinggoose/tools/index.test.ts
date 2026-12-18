/**
 * @vitest-environment jsdom
 *
 * Tools Registry and Executor Unit Tests
 *
 * This file contains unit tests for the tools registry and executeTool function,
 * which are the central pieces of infrastructure for executing tools.
 */

import { Agent } from '@mastra/core/agent'
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateInternalToken } from '@/lib/auth/internal-token'
import { createMcpToolId } from '@/lib/mcp/utils'
import { getBlock } from '@/blocks'
import { AgentBlock } from '@/blocks/blocks/agent'
import { PostHogBlock } from '@/blocks/blocks/posthog'
import type { BlockConfig } from '@/blocks/types'
import { createMinimalWorkflow } from '@/executor/__test-utils__/executor-mocks'
import { AgentBlockHandler, createAgentToolSet } from '@/executor/handlers/agent/agent-handler'
import { buildLoadSkillTool } from '@/executor/handlers/agent/skill-loader'
import type { ToolInput } from '@/executor/handlers/agent/types'
import { GenericBlockHandler } from '@/executor/handlers/generic/generic-handler'
import { InputResolver } from '@/executor/resolver/resolver'
import type { ExecutionContext } from '@/executor/types'
import { createMockFetch } from '@/tools/__test-utils__/test-tools'
import { gitlabCreateMergeRequestNoteTool } from '@/tools/gitlab/create_merge_request_note'
import { executeTool } from '@/tools/index'
import { mistralParserTool } from '@/tools/mistral/parser'
import { embeddingsTool } from '@/tools/openai/embeddings'
import { tools } from '@/tools/registry'
import { searchTool } from '@/tools/serper/search'
import type { ToolConfig } from '@/tools/types'
import { createToolConfig, getTool } from '@/tools/utils'

const orderBy = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => Object.assign(Promise.resolve([]), { orderBy, limit: async () => [] }),
      }),
    }),
  },
}))

vi.mock('@/lib/auth/internal-token', () => ({
  generateInternalToken: vi.fn().mockResolvedValue('mock-internal-token'),
}))

const yjsMocks = vi.hoisted(() => ({
  readSavedEntityFieldsForExecution: vi.fn(),
}))
const watchlistMocks = vi.hoisted(() => ({
  getWatchlist: vi.fn(),
  listWatchlists: vi.fn(),
}))

const permissionMocks = vi.hoisted(() => ({
  checkWorkspaceAccess: vi.fn(),
}))

vi.mock('@/lib/yjs/server/bootstrap-review-target', () => yjsMocks)
vi.mock('@/lib/watchlists/operations', () => watchlistMocks)
vi.mock(import('@/lib/permissions/utils'), async (importOriginal) => ({
  ...(await importOriginal()),
  checkWorkspaceAccess: permissionMocks.checkWorkspaceAccess,
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  permissionMocks.checkWorkspaceAccess.mockResolvedValue({ hasAccess: true, canWrite: true })
  vi.mocked(generateInternalToken).mockResolvedValue('mock-internal-token')
})

// Helper function to create mock ExecutionContext
const createMockExecutionContext = (overrides?: Partial<ExecutionContext>): ExecutionContext => ({
  workflowId: 'test-workflow',
  workspaceId: 'workspace-456',
  userId: 'user-123',
  blockStates: new Map(),
  blockLogs: [],
  metadata: { startTime: new Date().toISOString(), duration: 0 },
  environmentVariables: {},
  decisions: { router: new Map(), condition: new Map() },
  loopIterations: new Map(),
  loopItems: new Map(),
  completedLoops: new Set(),
  executedBlocks: new Set(),
  activeExecutionPath: new Set(),
  ...overrides,
})

async function invokeAgentTool(
  tools: ReturnType<typeof createAgentToolSet>['tools'],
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
                toolCallId: 'call',
                toolName: options.tools![0].name,
                input: JSON.stringify(input),
              },
            ]
          : [{ type: 'text', text: 'Done' }],
      finishReason: step === 1 ? 'tool-calls' : 'stop',
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      warnings: [],
    }),
  })
  const result = await new Agent({
    id: 'test',
    name: 'Test',
    instructions: '',
    model,
    tools,
  }).generate('Call', { maxSteps: 2 })
  expect(result.text).toBe('Done')
  return model
}

describe('Tools Registry', () => {
  it('should include all expected built-in tools', () => {
    expect(Object.keys(tools).length).toBeGreaterThan(10)

    // Check for existence of some core tools
    expect(tools.http_request).toBeDefined()
    expect(tools.function_execute).toBeDefined()

    // Check for some integrations
    expect(tools.gmail_read).toBeDefined()
    expect(tools.gmail_send).toBeDefined()
    expect(tools.google_drive_list).toBeDefined()
    expect(tools.serper_search).toBeDefined()
  })

  it('getTool should return the correct tool by ID', () => {
    const httpTool = getTool('http_request')
    expect(httpTool).toBeDefined()
    expect(httpTool?.id).toBe('http_request')
    expect(httpTool?.name).toBe('HTTP Request')

    const gmailTool = getTool('gmail_read')
    expect(gmailTool).toBeDefined()
    expect(gmailTool?.id).toBe('gmail_read')
    expect(gmailTool?.name).toBe('Gmail Read')
  })

  it('getTool should return undefined for non-existent tool', () => {
    const nonExistentTool = getTool('non_existent_tool')
    expect(nonExistentTool).toBeUndefined()
  })

  it('does not expose removed watchlist mutation tools', async () => {
    for (const toolId of ['watchlist_add_listing', 'watchlist_remove_listing']) {
      expect((tools as Record<string, unknown>)[toolId]).toBeUndefined()
      expect(getTool(toolId)).toBeUndefined()

      await expect(executeTool(toolId, {})).resolves.toMatchObject({
        success: false,
        error: `Tool not found: ${toolId}`,
      })
    }
  })

  it('forwards live watchlist execution mode', async () => {
    const watchlist = {
      id: 'watchlist-b',
      workspaceId: 'workspace-456',
      name: 'Second',
      settings: { showLogo: true, showTicker: true, showDescription: true },
      items: [],
      createdAt: '',
      updatedAt: '',
    }
    watchlistMocks.getWatchlist.mockResolvedValueOnce(watchlist)
    watchlistMocks.listWatchlists.mockResolvedValueOnce([watchlist])
    const context = {
      userId: 'user-123',
      workspaceId: 'workspace-456',
      isDeployedContext: false,
    }

    await executeTool('watchlist_read_list_items', {
      watchlistId: 'watchlist-b',
      _context: context,
    })
    expect(watchlistMocks.getWatchlist).toHaveBeenCalledWith(
      { workspaceId: 'workspace-456' },
      'watchlist-b',
      false
    )

    await executeTool('watchlist_read_lists', { _context: context })
    expect(watchlistMocks.listWatchlists).toHaveBeenCalledWith(
      { workspaceId: 'workspace-456' },
      false
    )
  })

  it('rejects direct watchlist reads when the authenticated user lacks workspace access', async () => {
    permissionMocks.checkWorkspaceAccess.mockResolvedValueOnce({
      hasAccess: false,
      canWrite: false,
    })

    await expect(
      executeTool('watchlist_read_lists', {
        _context: { userId: 'user-123', workspaceId: 'workspace-other' },
      })
    ).resolves.toMatchObject({
      success: false,
      error: 'watchlist_read_lists requires read access to the workspace',
    })
    expect(watchlistMocks.listWatchlists).not.toHaveBeenCalled()
  })
})

describe('executeTool Function', () => {
  async function prepareAgentTool(
    selected: ToolInput,
    context: ExecutionContext,
    definition?: BlockConfig
  ) {
    const workflow = createMinimalWorkflow()
    const block = {
      ...workflow.blocks[1],
      metadata: { id: 'agent' },
      config: { tool: 'agent', params: { tools: [selected] } },
    }
    vi.mocked(getBlock).mockReturnValueOnce(AgentBlock)
    const inputs = new InputResolver(
      workflow,
      {},
      context.workflowVariables ?? {},
      new Map()
    ).resolveInputs(block, context)
    if (definition) vi.mocked(getBlock).mockReturnValueOnce(definition)
    // biome-ignore lint/complexity/useLiteralKeys: Exercise the production factory after real resolution.
    const configured = await new AgentBlockHandler()['formatTools'](inputs.tools, context)
    return {
      configured,
      tools: createAgentToolSet(configured, block, context, new AbortController()).tools,
    }
  }

  beforeEach(() => {
    yjsMocks.readSavedEntityFieldsForExecution.mockRejectedValue(
      new Error('Saved entity was not found')
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ success: true, output: { result: 'Direct request successful' } })
      )
    )
  })

  it('should execute a tool successfully', async () => {
    const result = await executeTool('http_request', {
      url: 'https://api.example.com/data',
      method: 'GET',
    })

    expect(result.success).toBe(true)
    expect(result.output).toBeDefined()
    expect(result.timing).toBeDefined()
    expect(result.timing?.startTime).toBeDefined()
    expect(result.timing?.endTime).toBeDefined()
    expect(result.timing?.duration).toBeGreaterThanOrEqual(0)
  })

  it.each([
    {
      tool: gitlabCreateMergeRequestNoteTool,
      params: { projectId: 'project-1', mergeRequestIid: 1, body: 'Comment' },
      credential: 'accessToken',
      label: 'Access Token',
    },
    { tool: searchTool, params: { query: 'query' }, credential: 'apiKey', label: 'Api Key' },
    { tool: embeddingsTool, params: { input: 'text' }, credential: 'apiKey', label: 'Api Key' },
  ])(
    'rejects missing user-only credentials before requesting $tool.id',
    async ({ tool, params, credential, label }) => {
      for (const value of [undefined, null, '', ' \t\n ']) {
        const result = await executeTool(tool, { ...params, [credential]: value })
        expect(result).toMatchObject({
          success: false,
          error: `"${label}" is required for ${tool.name}`,
        })
        expect(fetch).not.toHaveBeenCalled()
      }
    }
  )

  it('sends a configured GitLab token through the existing request path', async () => {
    const result = await executeTool(gitlabCreateMergeRequestNoteTool, {
      accessToken: 'test-token',
      projectId: 'project-1',
      mergeRequestIid: 1,
      body: 'Comment',
    })
    expect(result.success).toBe(true)
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://gitlab.com/api/v4/projects/project-1/merge_requests/1/notes',
      expect.objectContaining({ method: 'POST' })
    )
    expect(new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers).get('PRIVATE-TOKEN')).toBe(
      'test-token'
    )
  })

  it('dispatches Mem0 memory-ID GET without a user filter', async () => {
    const memory = { id: 'memory-1', memory: 'Saved memory' }
    vi.mocked(fetch).mockResolvedValueOnce(Response.json(memory))
    const result = await executeTool('mem0_get_memories', {
      apiKey: 'owned-key',
      memoryId: memory.id,
    })
    expect(result).toMatchObject({
      success: true,
      output: { memories: [memory], ids: [memory.id] },
    })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      'https://api.mem0.ai/v1/memories/memory-1/',
      expect.objectContaining({ method: 'GET', body: undefined })
    )
    expect(new Headers(vi.mocked(fetch).mock.calls[0][1]?.headers).get('Authorization')).toBe(
      'Token owned-key'
    )
  })

  it.each([
    { filePath: 'https://example.com/document.pdf' },
    { fileUpload: { url: 'https://example.com/document.pdf' } },
  ])('accepts the configured Mistral document source: %j', async (source) => {
    const result = await executeTool(
      mistralParserTool,
      { apiKey: 'owned-key', ...source },
      false,
      createMockExecutionContext()
    )
    expect(result.success).toBe(true)
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toMatchObject({
      filePath: 'https://example.com/document.pdf',
    })
  })

  it('rejects Mistral requests without a URL or upload before fetching', async () => {
    const result = await executeTool(mistralParserTool, { apiKey: 'owned-key' })
    expect(result).toMatchObject({ success: false })
    expect(result.error).toContain('file path')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(
    [null, ''].flatMap((value) => [
      { value, saved: null },
      { value, saved: '<variable.clear>' },
    ])
  )(
    'preserves required custom rejection for $value with saved $saved',
    async ({ value, saved }) => {
      vi.stubGlobal('window', undefined)
      const schema = {
        type: 'function',
        function: {
          description: 'Required nullable value',
          parameters: {
            type: 'object',
            properties: { value: { type: ['string', 'null'] } },
            required: ['value'],
          },
        },
      }
      yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValue({
        codeText: 'return params.value',
        schemaText: JSON.stringify(schema),
      })
      orderBy.mockResolvedValue([{ id: 'required', name: 'Required value' }])
      const variables = { clear: { name: 'clear', type: 'plain', value } }
      const context = createMockExecutionContext({
        isDeployedContext: false,
        workflowVariables: variables,
      })
      const { configured, tools } = await prepareAgentTool(
        { type: 'custom-tool', toolId: 'custom_required', params: { value: saved } },
        context
      )
      const definition = configured[0].definition!
      const builder = vi.spyOn(definition.request, 'body')
      const error = '"Value" is required for Required value'
      const model = await invokeAgentTool(tools, { value: saved ? 'model replacement' : value })
      expect(model.doGenerateCalls[0].tools?.[0]).toMatchObject({
        inputSchema: saved
          ? { properties: {}, required: [] }
          : { properties: { value: { type: ['string', 'null'] } }, required: ['value'] },
      })
      expect(model.doGenerateCalls[1].prompt).toContainEqual(
        expect.objectContaining({
          role: 'tool',
          content: expect.arrayContaining([
            expect.objectContaining({
              output: { type: 'error-text', value: error },
            }),
          ]),
        })
      )
      expect(builder).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    }
  )

  it('preserves generated optional text unless a saved binding owns it', async () => {
    for (const saved of ['', '<variable.description>']) {
      const context = createMockExecutionContext({
        workflowVariables: { description: { name: 'description', type: 'plain', value: '' } },
      })
      const { configured, tools } = await prepareAgentTool(
        {
          type: 'posthog',
          operation: 'posthog_update_event_definition',
          params: {
            apiKey: 'owned',
            projectId: '1',
            region: 'us',
            eventDefinitionId: 'event',
            description: saved,
          },
        },
        context,
        PostHogBlock
      )
      expect(Object.hasOwn(configured[0].parameters.properties, 'description')).toBe(!saved)
      for (const generated of [{}, { description: 'generated' }, { description: '' }]) {
        vi.mocked(fetch).mockClear()
        await Object.values(tools)[0].execute!(generated, {})
        expect(fetch).toHaveBeenCalledOnce()
        const request = vi.mocked(fetch).mock.calls[0][1]
        expect(request?.method).toBe('PATCH')
        expect(JSON.parse(String(request?.body))).toEqual(saved ? { description: '' } : generated)
      }
    }
  })

  it.each([{ price: 123 }, false, 0])(
    'uses one current custom-tool definition for native arguments and execution: %j',
    async (value) => {
      const originalWindow = global.window
      const schema = {
        type: 'function' as const,
        function: {
          description: 'Look up a quote',
          parameters: {
            type: 'object',
            properties: {
              symbol: { type: 'string' },
              unit: { type: 'string' },
              code: { type: 'string' },
              method: { type: 'string' },
              market: { type: 'object', properties: { exchange: { enum: ['NASDAQ'] } } },
            },
            required: ['symbol', 'code', 'method'],
          },
        },
      }
      const savedCode = 'return params.symbol'
      const context = createMockExecutionContext({
        isDeployedContext: false,
        environmentVariables: { SECRET: 'host-value' },
        workflowVariables: { market: 'NASDAQ' },
      })
      yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValue({
        codeText: savedCode,
        schemaText: JSON.stringify(schema),
      })
      orderBy.mockResolvedValue([{ id: 'quote', name: 'Quote' }])
      global.fetch = createMockFetch({
        success: true,
        output: { result: value, stdout: 'private execution envelope' },
      }) as typeof fetch
      try {
        Object.defineProperty(global, 'window', {
          value: undefined,
          writable: true,
          configurable: true,
        })
        const selected = {
          type: 'custom-tool',
          toolId: 'custom_quote',
          title: 'Old quote',
          schema: {
            type: 'function' as const,
            function: {
              description: 'Old quote schema',
              parameters: {
                type: 'object',
                properties: { ticker: { type: 'string' } },
                required: ['ticker'],
              },
            },
          },
          code: 'throw new Error("cached code")',
          params: { unit: 'USD' },
        }
        // biome-ignore lint/complexity/useLiteralKeys: Exercise the production factory without exposing a test-only API.
        const configured = await new AgentBlockHandler()['formatTools']([selected], context)
        yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValue({
          codeText: 'throw new Error("changed during the run")',
          schemaText: JSON.stringify(selected.schema),
        })
        const { tools } = createAgentToolSet(
          configured,
          createMinimalWorkflow().blocks[1],
          context,
          new AbortController()
        )
        const model = await invokeAgentTool(tools, {
          symbol: 'AAPL',
          code: 'business input',
          method: 'DELETE',
        })
        expect(configured[0].name).toBe('Quote')
        expect(model.doGenerateCalls[0].tools?.[0]).toMatchObject({
          inputSchema: {
            required: schema.function.parameters.required,
            properties: {
              symbol: schema.function.parameters.properties.symbol,
              market: schema.function.parameters.properties.market,
            },
          },
        })
        expect(fetch).toHaveBeenCalledOnce()
        const [url, request] = vi.mocked(fetch).mock.calls[0]
        expect(String(url)).toContain('/api/function/execute')
        expect(request?.method).toBe('POST')
        expect(request?.signal).toBeInstanceOf(AbortSignal)
        expect(JSON.parse(request!.body as string)).toMatchObject({
          code: savedCode,
          schema: schema.function.parameters,
          params: { symbol: 'AAPL', unit: 'USD', code: 'business input', method: 'DELETE' },
          envVars: context.environmentVariables,
          workflowVariables: context.workflowVariables,
          workflowId: context.workflowId,
          userId: context.userId,
          isDeployedContext: false,
          isCustomTool: true,
        })
        expect(yjsMocks.readSavedEntityFieldsForExecution).toHaveBeenCalledExactlyOnceWith(
          'custom_tool',
          'quote',
          context.workspaceId,
          false
        )
        expect(model.doGenerateCalls[1].prompt).toContainEqual(
          expect.objectContaining({
            role: 'tool',
            content: expect.arrayContaining([
              expect.objectContaining({ output: { type: 'json', value } }),
            ]),
          })
        )
      } finally {
        Object.defineProperty(global, 'window', {
          value: originalWindow,
          writable: true,
          configurable: true,
        })
      }
    }
  )

  it('overwrites untrusted Memory context with the actual workflow execution scope', async () => {
    await executeTool(
      'memory_add',
      {
        id: 'chat',
        role: 'user',
        content: 'Hello',
        workflowId: 'untrusted',
        type: 'raw',
        _context: { workflowId: 'untrusted', workspaceId: 'untrusted', userId: 'untrusted' },
      },
      false,
      createMockExecutionContext()
    )
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('/api/memory'))
    expect(call).toBeDefined()
    expect(JSON.parse(call![1]!.body as string)).toEqual({
      key: 'chat',
      type: 'agent',
      workflowId: 'test-workflow',
      data: { role: 'user', content: 'Hello' },
    })
    expect(permissionMocks.checkWorkspaceAccess).toHaveBeenCalledWith('workspace-456', 'user-123')
  })

  it('rejects Memory writes without workspace write access before making a request', async () => {
    permissionMocks.checkWorkspaceAccess.mockResolvedValueOnce({ hasAccess: true, canWrite: false })
    const result = await executeTool(
      'memory_add',
      { id: 'chat', role: 'user', content: 'Hello' },
      false,
      createMockExecutionContext()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain('requires write access to the workspace')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('should call internal routes directly', async () => {
    // Mock transformResponse for function_execute tool
    const originalFunctionTool = { ...tools.function_execute }
    tools.function_execute = {
      ...tools.function_execute,
      transformResponse: vi.fn().mockResolvedValue({
        success: true,
        output: { result: 'Function executed successfully' },
      }),
    }

    await executeTool('function_execute', {
      code: 'return { result: "hello world" }',
      language: 'javascript',
    })

    // Restore original tool
    tools.function_execute = originalFunctionTool

    // Expect transform response to have been called
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/function/execute'),
      expect.anything()
    )
  })

  it.each([false, true])(
    'signs internal Function requests before dispatch (signing failure: %s)',
    async (fail) => {
      vi.stubGlobal('window', undefined)
      if (fail) vi.mocked(generateInternalToken).mockRejectedValueOnce(new Error('token boom'))
      const result = await executeTool(
        'function_execute',
        {
          code: 'return { result: "hello world" }',
          _context: { toolExecutionId: 'block', pendingExecutionId: 'unsigned' },
        },
        false,
        createMockExecutionContext({
          executionId: 'receipt',
          pendingExecutionId: fail ? undefined : 'resume',
        })
      )
      expect(generateInternalToken).toHaveBeenCalledWith('user-123', {
        workflowExecution: {
          source: 'workflow_block',
          parentWorkflowId: 'test-workflow',
          parentExecutionId: 'receipt',
          parentPendingExecutionId: fail ? undefined : 'resume',
          parentBlockId: 'block',
        },
      })
      if (fail) {
        expect(result).toMatchObject({ success: false, error: 'token boom' })
        expect(global.fetch).not.toHaveBeenCalled()
      } else expect(global.fetch).toHaveBeenCalledOnce()
    }
  )

  it.each([false, true])('hydrates post-processing provenance (direct: %s)', async (direct) => {
    const originalTool = (tools as any).test_context_tool
    const postProcess = vi.fn((result) => result)
    const respond = vi.fn().mockResolvedValue({ success: true, output: { result: 'ok' } })
    ;(tools as any).test_context_tool = {
      id: 'test_context_tool',
      name: 'Test Context Tool',
      description: 'Captures execution context',
      version: '1.0.0',
      params: {},
      request: {
        url: 'https://api.example.com/context',
        method: 'GET',
      },
      ...(direct ? { directExecution: respond } : { transformResponse: respond }),
      postProcess,
    }

    try {
      await executeTool(
        'test_context_tool',
        {},
        false,
        createMockExecutionContext({
          submissionSource: 'workflow',
          userId: 'user-123',
          workflowLogId: 'log-1',
        })
      )
    } finally {
      if (originalTool) {
        ;(tools as any).test_context_tool = originalTool
      } else {
        ;(tools as any).test_context_tool = undefined
      }
    }

    expect(postProcess).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      expect.objectContaining({
        _context: expect.objectContaining({
          submissionSource: 'workflow',
          userId: 'user-123',
          workflowId: 'test-workflow',
          workflowLogId: 'log-1',
          workspaceId: 'workspace-456',
        }),
      }),
      expect.any(Function)
    )
  })

  it('fails credential token lookup before fetch when internal auth cannot be generated', async () => {
    const mockContext = createMockExecutionContext({ userId: 'user-123' })
    const originalTool = (tools as any).test_credential_tool
    vi.mocked(generateInternalToken).mockRejectedValueOnce(new Error('token boom'))
    ;(tools as any).test_credential_tool = {
      id: 'test_credential_tool',
      name: 'Test Credential Tool',
      description: 'A test tool that needs an OAuth credential token',
      version: '1.0.0',
      params: {},
      request: {
        url: '/api/tools/gmail/send',
        method: 'GET',
        headers: () => ({ 'Content-Type': 'application/json' }),
      },
    }

    vi.stubGlobal('window', undefined)

    try {
      const result = await executeTool(
        'test_credential_tool',
        { credential: 'credential-1' },
        false,
        mockContext
      )

      expect(result.success).toBe(false)
      expect(result.error).toContain('Failed to obtain credential for tool test_credential_tool')
      expect(result.error).toContain('token boom')
      expect(global.fetch).not.toHaveBeenCalled()
    } finally {
      if (originalTool) {
        ;(tools as any).test_credential_tool = originalTool
      } else {
        Reflect.deleteProperty(tools as any, 'test_credential_tool')
      }
    }
  })

  it('injects a required hidden OAuth token using workflow-scoped auth without user context', async () => {
    const mockContext = createMockExecutionContext({ userId: undefined })
    const originalTool = (tools as any).test_credential_tool
    const headers = vi.fn(() => ({ 'Content-Type': 'application/json' }))
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ accessToken: 'oauth-token' }))
    ;(tools as any).test_credential_tool = {
      id: 'test_credential_tool',
      name: 'Test Credential Tool',
      description: 'A test tool that needs an OAuth credential token',
      version: '1.0.0',
      params: { accessToken: { type: 'string', required: true, visibility: 'hidden' } },
      request: {
        url: '/api/tools/gmail/send',
        method: 'GET',
        headers,
      },
    }

    vi.stubGlobal('window', undefined)

    try {
      const result = await executeTool(
        'test_credential_tool',
        { credential: 'credential-1', _context: { toolExecutionId: 'agent-1' } },
        false,
        mockContext
      )

      expect(result.success).toBe(true)
      expect(headers).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'oauth-token' }))
      const workflowExecution = {
        source: 'workflow_block',
        parentWorkflowId: 'test-workflow',
        parentBlockId: 'agent-1',
      }
      expect(vi.mocked(generateInternalToken)).toHaveBeenNthCalledWith(1, undefined, {
        workflowExecution,
      })
      expect(vi.mocked(generateInternalToken)).toHaveBeenNthCalledWith(2, undefined, {
        workflowExecution,
      })
      expect(global.fetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/auth/oauth/token',
        expect.objectContaining({
          body: JSON.stringify({
            credentialId: 'credential-1',
            workflowId: 'test-workflow',
            workspaceId: 'workspace-456',
          }),
        })
      )
    } finally {
      if (originalTool) {
        ;(tools as any).test_credential_tool = originalTool
      } else {
        Reflect.deleteProperty(tools as any, 'test_credential_tool')
      }
    }
  })

  it('should load skill content from workspace storage', async () => {
    const skillLoaderTool = buildLoadSkillTool('tradinggoose_internal_load_skill', [
      {
        id: 'skill-1',
        name: 'market-research',
        description: 'Research the market before acting',
      },
    ])
    yjsMocks.readSavedEntityFieldsForExecution.mockResolvedValueOnce({
      id: 'skill-1',
      name: 'market-research',
      description: 'Research the market before acting',
      content: 'Investigate the market and summarize the setup.',
    })

    global.fetch = Object.assign(
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            success: true,
            output: { result: 'Direct request successful' },
          }),
        headers: {
          get: () => 'application/json',
          forEach: () => {},
        },
        clone: function () {
          return { ...this }
        },
      }),
      { preconnect: vi.fn() }
    ) as typeof fetch

    const result = await executeTool(
      skillLoaderTool.id,
      {
        ...skillLoaderTool.params,
        skill_id: 'skill-1',
      },
      false,
      createMockExecutionContext()
    )

    expect(result.success).toBe(true)
    expect(result.output).toEqual({
      content: 'Investigate the market and summarize the setup.',
    })
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('should return a scoped error when selected skill content is missing', async () => {
    const skillLoaderTool = buildLoadSkillTool('tradinggoose_internal_load_skill', [
      {
        id: 'deleted-skill',
        name: 'deleted',
        description: 'Deleted skill',
      },
    ])

    const result = await executeTool(
      skillLoaderTool.id,
      {
        ...skillLoaderTool.params,
        skill_id: 'deleted-skill',
      },
      false,
      createMockExecutionContext()
    )

    expect(result.success).toBe(false)
    expect(result.error).toContain('was not found')
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('should handle non-existent tool', async () => {
    // Create the mock with a matching implementation
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const result = await executeTool('non_existent_tool', {})

    // Expect failure
    expect(result.success).toBe(false)
    expect(result.error).toContain('Tool not found')

    vi.restoreAllMocks()
  })

  it('should handle errors from tools', async () => {
    // Mock a failed response
    global.fetch = Object.assign(
      vi.fn().mockImplementation(async () => {
        return {
          ok: false,
          status: 400,
          json: () =>
            Promise.resolve({
              error: 'Bad request',
            }),
        }
      }),
      { preconnect: vi.fn() }
    ) as typeof fetch

    const result = await executeTool('http_request', {
      url: 'https://api.example.com/data',
      method: 'GET',
    })

    expect(result.success).toBe(false)
    expect(result.error).toBeDefined()
    expect(result.timing).toBeDefined()
  })

  it.each([
    ['application/json', 200, 'Stop'],
    ['text/plain', 200, 'Stop'],
    ['application/json', 503, 'Stop'],
    ['text/plain', 200, 'timeout'],
  ] as const)(
    'keeps cancellation connected through the %s body (HTTP %i, %s)',
    async (type, status, cause) => {
      const source = new AbortController()
      const remove = vi.spyOn(source.signal, 'removeEventListener')
      let reading!: () => void
      const bodyRead = new Promise<void>((resolve) => {
        reading = resolve
      })
      vi.mocked(fetch).mockImplementationOnce(async (_url, options) => {
        const signal = options!.signal!
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              reading()
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              })
            },
          },
          { highWaterMark: 0 }
        )
        return new Response(body, { status, headers: { 'content-type': type } })
      })
      const pending = executeTool(
        'http_request',
        { url: 'https://api.example.com/held', timeout: cause === 'timeout' ? 40 : 5000 },
        false,
        undefined,
        { signal: source.signal }
      )
      await bodyRead
      expect(remove).not.toHaveBeenCalled()
      if (cause === 'Stop') source.abort(new Error('Stopped during body'))
      await expect(pending).resolves.toMatchObject({
        success: false,
        error: cause === 'timeout' ? 'Request timed out after 40ms' : 'Aborted',
      })
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    }
  )

  it('waits for an already running HTTP transformation and suppresses its late output', async () => {
    const source = new AbortController()
    const remove = vi.spyOn(source.signal, 'removeEventListener')
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const transform = vi
      .spyOn(tools.http_request, 'transformResponse')
      .mockImplementationOnce(async () => {
        await held
        return { success: true, output: { data: 'late', status: 200, headers: {} } }
      })
    const settled = vi.fn()
    try {
      const pending = executeTool(
        'http_request',
        { url: 'https://api.example.com/held', timeout: 5000 },
        false,
        undefined,
        { signal: source.signal }
      ).then((result) => {
        settled(result)
        return result
      })
      await vi.waitFor(() => expect(transform).toHaveBeenCalledOnce())
      source.abort(new Error('Stopped during transform'))
      await Promise.resolve()
      expect(settled).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
      release()
      const result = await pending
      expect(result).toMatchObject({ success: false, error: 'Aborted' })
      expect(result.output).toEqual({})
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    } finally {
      release()
      transform.mockRestore()
    }
  })

  it('should add timing information to results', async () => {
    const result = await executeTool('http_request', {
      url: 'https://api.example.com/data',
    })

    expect(result.timing).toBeDefined()
    expect(result.timing?.startTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(result.timing?.endTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    expect(result.timing?.duration).toBeGreaterThanOrEqual(0)
  })
})

describe('Automatic Internal Route Detection', () => {
  it.each<{
    name: string
    url: ToolConfig['request']['url']
    method: 'GET' | 'POST'
    params: ToolConfig['params']
    input: Record<string, any>
    expectedUrl: string
  }>([
    {
      name: 'static internal',
      url: '/api/test/endpoint',
      method: 'POST',
      params: {},
      input: {},
      expectedUrl: 'http://localhost:3000/api/test/endpoint',
    },
    {
      name: 'static external',
      url: 'https://api.example.com/endpoint',
      method: 'GET',
      params: {},
      input: {},
      expectedUrl: 'https://api.example.com/endpoint',
    },
    {
      name: 'dynamic internal',
      url: (params: Record<string, any>) => `/api/resources/${params.resourceId}?filter=active`,
      method: 'GET',
      params: { resourceId: { type: 'string', required: true } },
      input: { resourceId: '123', _context: { workspaceId: 'workspace-1' } },
      expectedUrl: 'http://localhost:3000/api/resources/123?filter=active&workspaceId=workspace-1',
    },
    {
      name: 'dynamic external',
      url: (params: Record<string, any>) => `https://api.external.com/${params.endpoint}`,
      method: 'GET',
      params: { endpoint: { type: 'string', required: true } },
      input: { endpoint: 'users' },
      expectedUrl: 'https://api.external.com/users',
    },
  ])('dispatches $name routes directly', async ({ url, method, params, input, expectedUrl }) => {
    const internal = expectedUrl.startsWith('http://localhost:3000/')
    const output = { result: 'Route success' }
    const transformResponse = vi.fn().mockResolvedValue({ success: true, output })
    tools.test_route = {
      id: 'test_route',
      name: 'Test route',
      description: '',
      version: '1.0.0',
      params,
      request: { url, method, headers: () => ({ 'Content-Type': 'application/json' }) },
      ...(internal ? { transformResponse } : {}),
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(internal ? { success: true, data: 'test' } : { success: true, output })
      )
    )
    try {
      expect(await executeTool('test_route', input)).toMatchObject({ success: true, output })
      expect(fetch).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.anything())
      expect(transformResponse).toHaveBeenCalledTimes(internal ? 1 : 0)
    } finally {
      Reflect.deleteProperty(tools, 'test_route')
    }
  })
})

describe('Centralized Error Handling', () => {
  const complexError = { code: 500, type: 'ServerError', context: { requestId: '123' } }
  it.each([
    [{ errors: [{ message: 'Invalid query field' }] }, 'Invalid query field'],
    [{ errors: [{ detail: 'Rate limit exceeded' }] }, 'Rate limit exceeded'],
    [{ errors: [{ details: 'Invalid API key' }] }, 'Invalid API key'],
    [{ errors: ['Network timeout'] }, 'Network timeout'],
    [{ errors: [{ message: 'Validation failed' }] }, 'Validation failed'],
    [{ error_description: 'Invalid grant' }, 'Invalid grant'],
    [{ fault: { faultstring: 'Server unavailable' } }, 'Server unavailable'],
    [{ faultstring: 'Authentication failed' }, 'Authentication failed'],
    [{ message: 'Page not found' }, 'Page not found'],
    [{ error: { message: 'Invalid table ID' } }, 'Invalid table ID'],
    [{ error: 'Simple error message' }, 'Simple error message'],
    [
      { error: { code: 400, message: 'Complex validation error', details: 'Field X is invalid' } },
      'Complex validation error',
    ],
    [{ errors: [{ message: 'First error' }, { message: 'Second error' }] }, 'First error'],
    [{ error: complexError }, JSON.stringify(complexError)],
  ] as const)('extracts the error from %j', async (body, error) => {
    vi.stubGlobal('fetch', async () =>
      Response.json(body, { status: 400, statusText: 'Bad Request' })
    )
    expect(await executeTool('function_execute', { code: 'return 1' })).toMatchObject({
      success: false,
      error,
    })
  })

  it.each([413, 'transport'])('normalizes a size failure from %s', async (mode) => {
    vi.stubGlobal('fetch', async () => {
      if (mode === 413) return new Response(null, { status: 413 })
      throw new Error('payload too large')
    })
    const failure = await executeTool('function_execute', { code: 'return 1' })
    expect(failure.error).toContain('Request body size limit exceeded')
  })

  it.each(['function', 'custom'])(
    'runs a %s tool in its workflow scope and returns the result',
    async (kind) => {
      const code = 'return 1'
      const parameters = { type: 'object', properties: { code: { type: 'string' } } }
      const custom = { code, title: 'Custom', schema: { function: { parameters } } }
      const tool =
        kind === 'function' ? tools.function_execute : createToolConfig(custom, 'custom_fixture')
      const fetch = vi
        .fn()
        .mockResolvedValue(Response.json({ success: true, output: { result: 1, stdout: '' } }))
      vi.stubGlobal('fetch', fetch)
      const response = await executeTool(tool, {
        code,
        _context: { userId: 'actor', workspaceId: 'workspace', workflowId: 'workflow' },
      })
      expect(response.success).toBe(true)
      expect(response.output).toEqual(kind === 'function' ? { result: 1, stdout: '' } : 1)
      expect(fetch).toHaveBeenCalledOnce()
      const body = JSON.parse(fetch.mock.calls[0][1].body)
      expect(body).toMatchObject({ workflowId: 'workflow', isCustomTool: kind === 'custom' })
      expect(body).not.toHaveProperty('workspaceId')
    }
  )

  it('should fall back to HTTP status when JSON parsing fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('Invalid JSON response', {
            status: 500,
            statusText: 'Internal Server Error',
          })
      )
    )

    const result = await executeTool('function_execute', { code: 'return { result: "test" }' })

    expect(result.success).toBe(false)
    expect(result.error).toBe('Internal Server Error')
  })
})

describe('MCP Tool Execution', () => {
  const serverId = '550e8400-e29b-41d4-a716-446655440000'
  const output = { content: [{ type: 'text', text: 'MCP result' }] }

  beforeEach(() => {
    vi.stubGlobal('fetch', createMockFetch({ success: true, data: { success: true, output } }))
  })

  it('executes the canonical MCP response with authenticated workflow scope', async () => {
    vi.stubGlobal('window', undefined)
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'list_files', arguments: { path: '/test' } },
      false,
      createMockExecutionContext({ isDeployedContext: false })
    )
    expect(result).toMatchObject({
      success: true,
      output,
      timing: { duration: expect.any(Number) },
    })
    expect(generateInternalToken).toHaveBeenCalledWith('user-123')
    expect(fetch).toHaveBeenCalledWith(
      'http://localhost:3000/api/mcp/tools/execute',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer mock-internal-token',
        },
      })
    )
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({
      serverId,
      toolName: 'list_files',
      arguments: { path: '/test' },
      workspaceId: 'workspace-456',
      workflowId: 'test-workflow',
      isDeployedContext: false,
    })
  })

  it('preserves UUID server and hyphenated tool identities through native Agent dispatch', async () => {
    const target = {
      serverId: '550e8400-e29b-41d4-a716-446655440000',
      toolName: 'search-with-hyphens',
    }
    const args = {
      serverId: 'business-server',
      toolName: 'business-tool',
      arguments: 'business input',
      _context: { userId: 'business-user' },
    }
    const id = createMcpToolId(target.serverId, target.toolName)
    const context = createMockExecutionContext()
    const { tools } = createAgentToolSet(
      [
        {
          id,
          mcp: target,
          configuredParamIds: [],
          description: 'Search',
          parameters: {
            type: 'object',
            properties: {
              serverId: { type: 'string' },
              toolName: { type: 'string' },
              arguments: { type: 'string' },
              _context: { type: 'object' },
            },
          },
        },
      ],
      createMinimalWorkflow().blocks[1],
      context,
      new AbortController()
    )
    await invokeAgentTool(tools, args)
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      ...target,
      arguments: args,
      workspaceId: context.workspaceId,
      workflowId: context.workflowId,
    })
  })

  it('dispatches a direct MCP block with the same UUID target contract', async () => {
    const { McpBlock } = await import('@/blocks/blocks/mcp')
    vi.mocked(getBlock).mockReturnValueOnce(McpBlock)
    const inputs = { server: serverId, tool: 'search-with-hyphens', arguments: { query: 'Goose' } }
    const result = await new GenericBlockHandler().execute(
      {
        id: 'direct-mcp',
        position: { x: 0, y: 0 },
        config: { tool: McpBlock.tools!.config!.tool!(inputs), params: {} },
        metadata: { id: 'mcp', name: 'MCP', description: '', category: 'tools', color: '' },
        inputs: {},
        outputs: {},
        enabled: true,
      },
      inputs,
      createMockExecutionContext()
    )
    expect(result).toEqual(output)
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      serverId,
      toolName: inputs.tool,
      arguments: inputs.arguments,
    })
  })

  it('preserves hyphens in canonical MCP tool identities', async () => {
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'complex-tool-name', arguments: { param: 'value' } },
      false,
      createMockExecutionContext()
    )
    expect(result.success).toBe(true)
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
      serverId,
      toolName: 'complex-tool-name',
      arguments: { param: 'value' },
    })
  })

  it.each([false, true])(
    'keeps application arguments separate from Studio scope (JSON=%s)',
    async (json) => {
      const args = {
        query: 'search term',
        arguments: 'application input',
        _context: { userId: 'application user' },
        serverId: 'application server',
      }
      const result = await executeTool(
        'mcp',
        { serverId, toolName: 'search', arguments: json ? JSON.stringify(args) : args },
        false,
        createMockExecutionContext()
      )
      expect(result).toMatchObject({ success: true, output })
      expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toMatchObject({
        arguments: args,
        serverId,
        workspaceId: 'workspace-456',
        workflowId: 'test-workflow',
      })
    }
  )

  it('forwards native cancellation to the shared MCP request', async () => {
    const controller = new AbortController()
    let observedSignal: AbortSignal | undefined
    vi.mocked(fetch).mockImplementation(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          observedSignal = options!.signal as AbortSignal
          observedSignal.addEventListener('abort', () => reject(observedSignal!.reason), {
            once: true,
          })
          controller.abort(new Error('MCP cancelled'))
        })
    )
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext(),
      { signal: controller.signal }
    )
    expect(observedSignal).toBe(controller.signal)
    expect(result).toMatchObject({ success: false, error: 'MCP cancelled' })
  })

  it('rejects revoked workspace access before an MCP request', async () => {
    permissionMocks.checkWorkspaceAccess.mockResolvedValueOnce({
      hasAccess: false,
      canWrite: false,
    })
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext()
    )
    expect(result.error).toContain('requires read access')
    expect(result.success).toBe(false)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['{', '[]', 'null', '"scalar"'])(
    'rejects invalid MCP arguments %s before execution',
    async (args) => {
      const result = await executeTool(
        'mcp',
        { serverId, toolName: 'search', arguments: args },
        false,
        createMockExecutionContext()
      )
      expect(result.success).toBe(false)
      expect(fetch).not.toHaveBeenCalled()
    }
  )

  it.each([{ output }, { data: output }, { data: null }])(
    'rejects noncanonical successful response %j',
    async (response) => {
      vi.mocked(fetch).mockResolvedValue(Response.json({ success: true, ...response }))
      const result = await executeTool(
        'mcp',
        { serverId, toolName: 'search', arguments: {} },
        false,
        createMockExecutionContext()
      )
      expect(result).toMatchObject({ success: false, error: 'Invalid MCP execution response' })
    }
  )

  it('requires workspace execution context', async () => {
    const result = await executeTool('mcp', { serverId, toolName: 'test_tool', arguments: {} })
    expect(result.success).toBe(false)
    expect(result.error).toContain('requires workspace execution context')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fails before HTTP execution when internal authentication cannot be generated', async () => {
    vi.stubGlobal('window', undefined)
    vi.mocked(generateInternalToken).mockRejectedValueOnce(
      new Error('Internal authentication failed')
    )
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext()
    )
    expect(result).toMatchObject({ success: false, error: 'Internal authentication failed' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['http', 'network'])('returns the MCP %s error with timing', async (kind) => {
    if (kind === 'http')
      vi.mocked(fetch).mockResolvedValue(
        Response.json({ success: false, error: 'Tool not found on server' }, { status: 404 })
      )
    else vi.mocked(fetch).mockRejectedValue(new Error('Network error'))
    const result = await executeTool(
      'mcp',
      { serverId, toolName: 'search', arguments: {} },
      false,
      createMockExecutionContext()
    )
    expect(result).toMatchObject({
      success: false,
      error: kind === 'http' ? 'Tool not found on server' : 'Network error',
      timing: { duration: expect.any(Number) },
    })
  })

  it.each(['vision_tool', 'llm_chat', 'guardrails_validate', 'openai_embeddings'])(
    'preserves failed native accounting through HTTP execution for %s',
    async (toolId) => {
      const accounting = {
        model: 'openai/gpt-4o',
        tokens: { total: 20 },
        cost: { status: 'partial', availableTotal: 0.002 },
      }
      vi.mocked(fetch).mockResolvedValue(
        Response.json(
          { success: false, error: 'generation aborted', ...accounting },
          { status: 500 }
        )
      )
      const result = await executeTool(
        toolId,
        {
          model: 'openai/gpt-4o',
          context: 'hello',
          imageUrl: 'https://example.com/image.png',
          input: 'hello',
          validationType: 'hallucination',
          apiKey: 'request-key',
        },
        false,
        createMockExecutionContext()
      )
      expect(result.success).toBe(false)
      expect(result.output).toMatchObject(accounting)
      expect(result.error).toContain('generation aborted')
    }
  )
})
