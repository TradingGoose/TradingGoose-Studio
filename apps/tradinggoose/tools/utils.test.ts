import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getToolAsync } from '@/tools'
import { transformTable } from '@/tools/http/utils'
import { mem0GetMemoriesTool } from '@/tools/mem0/get_memories'
import type { ToolConfig } from '@/tools/types'
import {
  createCustomToolRequestBody,
  createParamSchema,
  formatRequestParams,
  validateRequiredParametersAfterMerge,
} from '@/tools/utils'

const readSavedEntityFieldsForExecutionMock = vi.hoisted(() => vi.fn())
const readEntityListMembersFromDbMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: vi.fn().mockReturnValue({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('@/lib/yjs/server/bootstrap-review-target', () => ({
  readSavedEntityFieldsForExecution: readSavedEntityFieldsForExecutionMock,
}))

vi.mock('@/lib/yjs/server/entity-loaders', () => ({
  readEntityListMembersFromDb: readEntityListMembersFromDbMock,
}))

beforeEach(() => {
  readSavedEntityFieldsForExecutionMock.mockRejectedValue(new Error('not found'))
  readEntityListMembersFromDbMock.mockResolvedValue([])
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('transformTable', () => {
  it.concurrent('should return empty object for null input', () => {
    const result = transformTable(null)
    expect(result).toEqual({})
  })

  it.concurrent('should transform table rows to key-value pairs', () => {
    const table = [
      { id: '1', cells: { Key: 'name', Value: 'John Doe' } },
      { id: '2', cells: { Key: 'age', Value: 30 } },
      { id: '3', cells: { Key: 'isActive', Value: true } },
      { id: '4', cells: { Key: 'data', Value: { foo: 'bar' } } },
    ]

    const result = transformTable(table)

    expect(result).toEqual({
      name: 'John Doe',
      age: 30,
      isActive: true,
      data: { foo: 'bar' },
    })
  })

  it.concurrent('should skip rows without Key or Value properties', () => {
    const table: any = [
      { id: '1', cells: { Key: 'name', Value: 'John Doe' } },
      { id: '2', cells: { Key: 'age' } }, // Missing Value
      { id: '3', cells: { Value: true } }, // Missing Key
      { id: '4', cells: {} }, // Empty cells
    ]

    const result = transformTable(table)

    expect(result).toEqual({
      name: 'John Doe',
    })
  })

  it.concurrent('should handle Value=0 and Value=false correctly', () => {
    const table = [
      { id: '1', cells: { Key: 'count', Value: 0 } },
      { id: '2', cells: { Key: 'enabled', Value: false } },
    ]

    const result = transformTable(table)

    expect(result).toEqual({
      count: 0,
      enabled: false,
    })
  })
})

describe('formatRequestParams', async () => {
  let mockTool: ToolConfig

  beforeEach(() => {
    mockTool = {
      id: 'test-tool',
      name: 'Test Tool',
      description: 'A test tool',
      version: '1.0.0',
      params: {},
      request: {
        url: 'https://api.example.com',
        method: 'GET',
        headers: vi.fn().mockReturnValue({
          'Content-Type': 'application/json',
        }),
        body: vi.fn().mockReturnValue({ data: 'test-data' }),
      },
    }
  })

  it('should format request with static URL', async () => {
    const params = { foo: 'bar' }
    const result = await formatRequestParams(mockTool, params)

    expect(result).toEqual({
      url: 'https://api.example.com',
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: undefined, // No body for GET
      timeout: undefined,
    })

    expect(mockTool.request.headers).toHaveBeenCalledWith(params)
  })

  it('should format request with dynamic URL function', async () => {
    mockTool.request.url = (params) => `https://api.example.com/${params.id}`
    const params = { id: '123' }

    const result = await formatRequestParams(mockTool, params)

    expect(result).toEqual({
      url: 'https://api.example.com/123',
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: undefined,
      timeout: undefined,
    })
  })

  it('keeps a static request method authoritative over business parameters', async () => {
    const params = { method: 'DELETE' }
    const result = await formatRequestParams(mockTool, params)

    expect(result.method).toBe('GET')
    expect(result.body).toBeUndefined()
    expect(mockTool.request.body).toHaveBeenCalledWith(params)
  })

  it('uses an explicitly configured dynamic request method', async () => {
    const params = { method: 'POST' }
    const result = await formatRequestParams(
      { ...mockTool, request: { ...mockTool.request, method: (input) => input.method } },
      params
    )
    expect(result.method).toBe('POST')
    expect(result.body).toBe(JSON.stringify({ data: 'test-data' }))
  })

  it.each([
    ['memory-id', 'https://api.mem0.ai/v1/memories/memory-id/', 'GET'],
    [undefined, 'https://api.mem0.ai/v2/memories/', 'POST'],
  ] as const)(
    'formats Mem0 retrieval for %s through its configured method',
    async (memoryId, url, method) => {
      const params = {
        memoryId,
        userId: 'user-id',
        apiKey: 'mem0-key',
        limit: 3,
        startDate: '2026-01-01',
      }
      const result = await formatRequestParams(mem0GetMemoriesTool, params)
      expect(result).toMatchObject({ url, method, headers: { Authorization: 'Token mem0-key' } })
      expect(result.body).toBe(
        memoryId
          ? undefined
          : JSON.stringify({
              page_size: 3,
              filters: { AND: [{ user_id: 'user-id' }, { created_at: { gte: '2026-01-01' } }] },
            })
      )
      expect(params).not.toHaveProperty('method')
    }
  )

  it('should handle preformatted content types', async () => {
    // Set Content-Type to a preformatted type
    mockTool.request.headers = vi.fn().mockReturnValue({
      'Content-Type': 'application/x-www-form-urlencoded',
    })

    // Return a preformatted body
    mockTool.request.body = vi.fn().mockReturnValue('key1=value1&key2=value2')

    const params = { method: 'POST' }
    const result = await formatRequestParams(
      { ...mockTool, request: { ...mockTool.request, method: 'POST' } },
      params
    )

    expect(result.body).toBe('key1=value1&key2=value2')
  })

  it('should handle NDJSON content type', async () => {
    // Set Content-Type to NDJSON
    mockTool.request.headers = vi.fn().mockReturnValue({
      'Content-Type': 'application/x-ndjson',
    })

    // Return a preformatted body for NDJSON
    mockTool.request.body = vi.fn().mockReturnValue('{"prompt": "Hello"}\n{"prompt": "World"}')

    const params = { method: 'POST' }
    const result = await formatRequestParams(
      { ...mockTool, request: { ...mockTool.request, method: 'POST' } },
      params
    )

    expect(result.body).toBe('{"prompt": "Hello"}\n{"prompt": "World"}')
  })
})

describe('validateRequiredParametersAfterMerge', () => {
  let mockTool: ToolConfig

  beforeEach(() => {
    mockTool = {
      id: 'test-tool',
      name: 'Test Tool',
      description: 'A test tool',
      version: '1.0.0',
      params: {
        required1: {
          type: 'string',
          required: true,
          visibility: 'user-or-llm',
        },
        required2: {
          type: 'number',
          required: true,
          visibility: 'user-or-llm',
        },
        optional: {
          type: 'boolean',
        },
      },
      request: {
        url: 'https://api.example.com',
        method: 'GET',
        headers: () => ({}),
      },
    }
  })

  it.concurrent('should throw error for missing tool', () => {
    expect(() => {
      validateRequiredParametersAfterMerge('missing-tool', undefined, {})
    }).toThrow('Tool not found: missing-tool')
  })

  it.concurrent('should throw error for missing required parameters', () => {
    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', mockTool, {
        required1: 'value',
        // required2 is missing
      })
    }).toThrow('"Required2" is required for Test Tool')
  })

  it.concurrent('should not throw error when all required parameters are provided', () => {
    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', mockTool, {
        required1: 'value',
        required2: 42,
      })
    }).not.toThrow()
  })

  it.concurrent('should not require optional parameters', () => {
    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', mockTool, {
        required1: 'value',
        required2: 42,
        // optional parameter not provided
      })
    }).not.toThrow()
  })

  it.concurrent('should handle null and empty string values as missing', () => {
    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', mockTool, {
        required1: null,
        required2: '',
      })
    }).toThrow('"Required1" is required for Test Tool')
  })

  it.concurrent('should reject missing required user-only parameters at execution', () => {
    const toolWithUserOnlyParam = {
      ...mockTool,
      params: {
        ...mockTool.params,
        apiKey: {
          type: 'string' as const,
          required: true,
          visibility: 'user-only' as const,
        },
      },
    }

    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', toolWithUserOnlyParam, {
        required1: 'value',
        required2: 42,
      })
    }).toThrow('"Api Key" is required for Test Tool')
  })

  it('allows optional null values and leaves hidden credentials for OAuth injection', () => {
    const tool: ToolConfig = {
      ...mockTool,
      params: {
        accessToken: { type: 'string', required: true, visibility: 'hidden' },
        optionalKey: { type: 'string', required: false, visibility: 'user-only' },
        limit: { type: ['number', 'null'], required: false, visibility: 'user-or-llm' },
      },
    }
    expect(() => validateRequiredParametersAfterMerge(tool.id, tool, { limit: null })).not.toThrow()
  })

  it('accepts false and zero as configured required user-owned values', () => {
    const tool: ToolConfig = {
      ...mockTool,
      params: {
        enabled: { type: 'boolean', required: true, visibility: 'user-only' },
        count: { type: 'number', required: true, visibility: 'user-only' },
      },
    }
    expect(() =>
      validateRequiredParametersAfterMerge(tool.id, tool, { enabled: false, count: 0 })
    ).not.toThrow()
  })

  it.concurrent('should validate mixed user-or-llm and user-only parameters correctly', () => {
    const toolWithMixedParams = {
      ...mockTool,
      params: {
        userOrLlmParam: {
          type: 'string' as const,
          required: true,
          visibility: 'user-or-llm' as const, // Should be validated
        },
        userOnlyParam: {
          type: 'string' as const,
          required: true,
          visibility: 'user-only' as const,
        },
        optionalParam: {
          type: 'string' as const,
          required: false,
          visibility: 'user-or-llm' as const,
        },
      },
    }

    // Report the first missing required value in declaration order.
    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', toolWithMixedParams, {
        // userOrLlmParam missing - should cause error
        // userOnlyParam is also missing
      })
    }).toThrow('"User Or Llm Param" is required for')
  })

  it.concurrent('should use parameter description in error messages when available', () => {
    const toolWithDescriptions = {
      ...mockTool,
      params: {
        subreddit: {
          type: 'string' as const,
          required: true,
          visibility: 'user-or-llm' as const,
          description: 'Subreddit name (without r/ prefix)',
        },
      },
    }

    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', toolWithDescriptions, {})
    }).toThrow('"Subreddit" is required for Test Tool')
  })

  it.concurrent('should fall back to parameter name when no description available', () => {
    const toolWithoutDescription = {
      ...mockTool,
      params: {
        subreddit: {
          type: 'string' as const,
          required: true,
          visibility: 'user-or-llm' as const,
          // No description provided
        },
      },
    }

    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', toolWithoutDescription, {})
    }).toThrow('"Subreddit" is required for Test Tool')
  })

  it.concurrent('should handle undefined values as missing', () => {
    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', mockTool, {
        required1: 'value',
        required2: undefined, // Explicitly undefined
      })
    }).toThrow('"Required2" is required for Test Tool')
  })

  it.concurrent('should validate all missing parameters at once', () => {
    const toolWithMultipleRequired = {
      ...mockTool,
      params: {
        param1: {
          type: 'string' as const,
          required: true,
          visibility: 'user-or-llm' as const,
          description: 'First parameter',
        },
        param2: {
          type: 'string' as const,
          required: true,
          visibility: 'user-or-llm' as const,
          description: 'Second parameter',
        },
      },
    }

    // Should throw for the first missing parameter it encounters
    expect(() => {
      validateRequiredParametersAfterMerge('test-tool', toolWithMultipleRequired, {})
    }).toThrow('"Param1" is required for Test Tool')
  })
})

describe('createParamSchema', () => {
  it.concurrent('should create parameter schema from custom tool schema', () => {
    const customTool = {
      id: 'test-tool',
      title: 'Test Tool',
      schema: {
        function: {
          name: 'testFunc',
          description: 'A test function',
          parameters: {
            type: 'object',
            properties: {
              required1: { type: 'string', description: 'Required param' },
              optional1: { type: 'number', description: 'Optional param' },
            },
            required: ['required1'],
          },
        },
      },
    }

    const result = createParamSchema(customTool)

    expect(result).toEqual({
      required1: {
        type: 'string',
        required: true,
        visibility: 'user-or-llm',
        description: 'Required param',
      },
      optional1: {
        type: 'number',
        required: false,
        visibility: 'user-or-llm',
        description: 'Optional param',
      },
    })
  })

  it.concurrent('should handle empty or missing schema gracefully', () => {
    const emptyTool = {
      id: 'empty-tool',
      title: 'Empty Tool',
      schema: {},
    }

    const result = createParamSchema(emptyTool)

    expect(result).toEqual({})

    const missingPropsTool = {
      id: 'missing-props',
      title: 'Missing Props',
      schema: { function: { parameters: {} } },
    }

    const result2 = createParamSchema(missingPropsTool)
    expect(result2).toEqual({})
  })
})

describe('createCustomToolRequestBody', () => {
  it.concurrent('should create request body function for server-side execution', () => {
    const customTool = {
      code: 'return a + b',
      schema: {
        function: {
          parameters: { type: 'object', properties: {} },
        },
      },
    }

    const workflowId = 'test-workflow-123'
    const bodyFn = createCustomToolRequestBody(customTool)
    const params = { a: 5, b: 3, _context: { workflowId } }
    const result = bodyFn(params)

    expect(result).toEqual({
      code: 'return a + b',
      params,
      schema: { type: 'object', properties: {} },
      envVars: {},
      workflowId: 'test-workflow-123',
      userId: undefined,
      workflowVariables: {},
      blockData: {},
      blockNameMapping: {},
      isCustomTool: true,
    })
  })

  it.concurrent('passes full execution provenance into custom tool request bodies', () => {
    const customTool = {
      code: 'return params',
      schema: {
        function: {
          parameters: { type: 'object', properties: {} },
        },
      },
    }

    const bodyFn = createCustomToolRequestBody(customTool)
    const result = bodyFn({
      envVars: { API_KEY: 'explicit-environment' },
      _context: {
        submissionSource: 'copilot',
        userId: 'user-1',
        workflowId: 'workflow-1',
        workflowLogId: 'log-1',
        workspaceId: 'workspace-1',
      },
    })

    expect(result).toEqual(
      expect.objectContaining({
        envVars: { API_KEY: 'explicit-environment' },
        submissionSource: 'copilot',
        userId: 'user-1',
        workflowId: 'workflow-1',
        workflowLogId: 'log-1',
      })
    )
    expect(result).not.toHaveProperty('workspaceId')
  })

  it('does not use the custom-tools API for server-side custom tool lookup', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    readSavedEntityFieldsForExecutionMock.mockResolvedValueOnce({
      codeText: 'return params',
      schemaText: JSON.stringify({
        type: 'function',
        function: {
          description: 'Get weather information',
          parameters: { type: 'object', properties: {} },
        },
      }),
    })
    readEntityListMembersFromDbMock.mockResolvedValueOnce([
      { id: 'custom-tool-123', name: 'Custom Weather Tool' },
    ])

    try {
      await expect(
        getToolAsync('custom_custom-tool-123', undefined, 'workspace-456')
      ).resolves.toBeDefined()

      expect(fetchSpy).not.toHaveBeenCalled()
      expect(readSavedEntityFieldsForExecutionMock).toHaveBeenCalledWith(
        'custom_tool',
        'custom-tool-123',
        'workspace-456',
        true
      )
      expect(readEntityListMembersFromDbMock).toHaveBeenCalledWith('custom_tool', 'workspace-456')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('uses workspaceId for server-side custom tool lookup when workflowId is also present', async () => {
    readSavedEntityFieldsForExecutionMock.mockResolvedValueOnce({
      codeText: 'return params',
      schemaText: JSON.stringify({
        type: 'function',
        function: {
          description: 'Get weather information',
          parameters: { type: 'object', properties: {} },
        },
      }),
    })
    readEntityListMembersFromDbMock.mockResolvedValueOnce([
      { id: 'custom-tool-123', name: 'Custom Weather Tool' },
    ])

    await expect(
      getToolAsync('custom_custom-tool-123', 'workflow-123', 'workspace-456')
    ).resolves.toBeDefined()

    expect(readSavedEntityFieldsForExecutionMock).toHaveBeenCalledWith(
      'custom_tool',
      'custom-tool-123',
      'workspace-456',
      true
    )
    expect(readEntityListMembersFromDbMock).toHaveBeenCalledWith('custom_tool', 'workspace-456')
  })

  it('surfaces execution-read failures instead of masking them as undefined', async () => {
    readSavedEntityFieldsForExecutionMock.mockRejectedValueOnce(
      new Error('Saved custom_tool Custom Weather Tool was not found')
    )

    await expect(
      getToolAsync('custom_Custom Weather Tool', undefined, 'workspace-456')
    ).rejects.toThrow('was not found')
  })
})
