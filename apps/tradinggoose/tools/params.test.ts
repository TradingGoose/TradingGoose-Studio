import { describe, expect, it, vi } from 'vitest'
import { LISTING_IDENTITY_VALUE_TYPE } from '@/lib/listing/identity'
import { evaluateSubBlockConditionValues } from '@/lib/workflows/sub-block-conditions'
import { GoogleDriveBlock } from '@/blocks/blocks/google_drive'
import { ImageGeneratorBlock } from '@/blocks/blocks/image_generator'
import { OneDriveBlock } from '@/blocks/blocks/onedrive'
import { PostHogBlock } from '@/blocks/blocks/posthog'
import { QdrantBlock } from '@/blocks/blocks/qdrant'
import type { BlockConfig } from '@/blocks/types'
import * as elasticsearchTools from '@/tools/elasticsearch'
import * as gitlabTools from '@/tools/gitlab'
import {
  createLLMToolSchema,
  filterSchemaForLLM,
  formatParameterLabel,
  getRenderableToolParameters,
  getToolParametersConfig,
  isPasswordParameter,
  type ToolParameterConfig,
  type ToolSchema,
} from '@/tools/params'
import { updateSurveyTool } from '@/tools/posthog/update_survey'
import * as qdrantTools from '@/tools/qdrant'
import { tools } from '@/tools/registry'
import type { HttpMethod, ParameterVisibility, ToolConfig } from '@/tools/types'
import { getTool } from '@/tools/utils'

const mockToolConfig: ToolConfig = {
  id: 'test_tool',
  name: 'Test Tool',
  description: 'A test tool for parameter handling',
  version: '1.0.0',
  params: {
    apiKey: {
      type: 'string',
      required: true,
      visibility: 'user-only' as ParameterVisibility,
      description: 'API key for authentication',
    },
    message: {
      type: 'string',
      required: true,
      visibility: 'user-or-llm' as ParameterVisibility,
      description: 'Message to send',
    },
    channel: {
      type: 'string',
      required: false,
      visibility: 'user-only' as ParameterVisibility,
      description: 'Channel to send message to',
    },
    timeout: {
      type: 'number',
      required: false,
      visibility: 'user-only' as ParameterVisibility,
      default: 5000,
      description: 'Request timeout in milliseconds',
    },
  },
  request: {
    url: 'https://api.example.com/test',
    method: 'POST' as HttpMethod,
    headers: () => ({}),
  },
}

vi.mock('@/tools/utils', () => ({
  getTool: vi.fn((toolId: string) => {
    if (toolId === 'test_tool') {
      return mockToolConfig
    }
    return tools[toolId] ?? null
  }),
}))

describe('Tool Parameters Utils', () => {
  it('keeps optional nullable survey inputs model-eligible with scalar editor types', () => {
    const schema = createLLMToolSchema(updateSurveyTool, {})
    const config = getToolParametersConfig(updateSurveyTool.id, PostHogBlock)!
    for (const key of ['startDate', 'endDate', 'linkedFlagId', 'responsesLimit']) {
      const type = key === 'responsesLimit' ? 'number' : 'string'
      expect(schema.properties[key].type).toEqual([type, 'null'])
      expect(schema.required).not.toContain(key)
      expect(config.allParameters.find((param) => param.id === key)).toMatchObject({
        type,
        required: false,
        visibility: 'user-or-llm',
      })
    }
    expect(schema.properties.description.type).toBe('string')
  })

  it('defaults omitted ownership independently of requiredness and password-like names', () => {
    const tool: ToolConfig = {
      ...mockToolConfig,
      params: {
        tokenId: { type: 'string' },
        keyword: { type: 'string', required: true },
        hidden: { type: 'string', visibility: 'hidden', required: true },
      },
    }
    vi.mocked(getTool).mockReturnValueOnce(tool)
    expect(getToolParametersConfig(tool.id)?.userInputParameters).toMatchObject([
      { id: 'tokenId', visibility: 'user-or-llm', required: false },
      { id: 'keyword', visibility: 'user-or-llm', required: true },
    ])
    expect(createLLMToolSchema(tool, {})).toMatchObject({
      properties: { tokenId: { type: 'string' }, keyword: { type: 'string' } },
      required: ['keyword'],
    })
    expect(createLLMToolSchema(tool, {}).properties).not.toHaveProperty('hidden')
  })

  it.each([undefined, null, '', ' ', 'fixed', false, 0, [], {}])(
    'uses the same saved-value semantics in both schema helpers: %j',
    (value) => {
      const configured = value !== undefined && value !== null && value !== ''
      const built = createLLMToolSchema(mockToolConfig, { message: value })
      const native = filterSchemaForLLM(createLLMToolSchema(mockToolConfig, {}), { message: value })
      expect(built).toEqual(native)
      expect(Object.hasOwn(built.properties, 'message')).toBe(!configured)
      expect(built.required.includes('message')).toBe(!configured)
    }
  )

  it('keeps all 44 explicit authentication declarations outside model schemas', () => {
    expect(Object.values(gitlabTools)).toHaveLength(19)
    expect(Object.values(elasticsearchTools)).toHaveLength(12)
    const cases: [ToolConfig, string[]][] = [
      ...Object.values(gitlabTools).map((tool): [ToolConfig, string[]] => [tool, ['accessToken']]),
      ...Object.values(elasticsearchTools).map((tool): [ToolConfig, string[]] => [
        tool,
        ['authMethod', 'username'],
      ]),
      [qdrantTools.qdrantUpsertTool, ['apiKey']],
    ]
    expect(cases.flatMap(([, keys]) => keys)).toHaveLength(44)
    for (const [tool, keys] of cases) {
      vi.mocked(getTool).mockReturnValueOnce(tool)
      const config = getToolParametersConfig(tool.id)!
      for (const key of keys) {
        expect(tool.params[key].visibility).toBe('user-only')
        expect(tool.params[key].required).toBe(key === 'accessToken' || key === 'authMethod')
        expect(config.userInputParameters.find((param) => param.id === key)?.visibility).toBe(
          'user-only'
        )
        expect(createLLMToolSchema(tool, {}).properties).not.toHaveProperty(key)
      }
      if (keys.includes('accessToken')) {
        expect(tool.request.headers({ accessToken: 'configured' })).toHaveProperty(
          'PRIVATE-TOKEN',
          'configured'
        )
      }
    }
  })

  it.each(Object.values(elasticsearchTools))(
    'keeps $id destinations user-owned even when unset',
    (tool) => {
      vi.mocked(getTool).mockReturnValueOnce(tool)
      const config = getToolParametersConfig(tool.id)!
      for (const key of ['host', 'cloudId']) {
        expect(tool.params[key]).toMatchObject({ visibility: 'user-only', required: false })
        expect(config.userInputParameters.find((param) => param.id === key)).toMatchObject({
          visibility: 'user-only',
          required: false,
        })
        for (const value of [undefined, null, '', 'configured']) {
          expect(createLLMToolSchema(tool, { [key]: value }).properties).not.toHaveProperty(key)
        }
      }
    }
  )

  it.each(Object.values(qdrantTools))(
    'keeps $id API-key setup optional and headers unchanged',
    (tool) => {
      const key = getToolParametersConfig(tool.id, QdrantBlock)!.allParameters.find(
        (param) => param.id === 'apiKey'
      )!
      expect(key).toMatchObject({
        required: false,
        visibility: 'user-only',
        uiComponent: { password: true, required: false },
      })
      for (const params of [{}, { apiKey: undefined }, { apiKey: null }, { apiKey: '' }]) {
        expect(tool.request.headers(params as never)).not.toHaveProperty('api-key')
      }
      expect(tool.request.headers({ apiKey: 'configured' } as never)).toHaveProperty(
        'api-key',
        'configured'
      )
    }
  )

  describe('getToolParametersConfig', () => {
    it.concurrent('should return tool parameters configuration', () => {
      const result = getToolParametersConfig('test_tool')

      expect(result).toBeDefined()
      expect(result?.toolConfig).toEqual(mockToolConfig)
      expect(result?.allParameters).toHaveLength(4)
      expect(result?.userInputParameters).toHaveLength(4) // apiKey, message, channel, timeout (all have visibility)
      expect(result?.requiredParameters).toHaveLength(2) // apiKey, message (both required: true)
      expect(result?.optionalParameters).toHaveLength(2) // channel, timeout (both user-only + required: false)
    })

    it.concurrent('should return null for non-existent tool', () => {
      const result = getToolParametersConfig('non_existent_tool')
      expect(result).toBeNull()
    })

    it.concurrent('selects Image Generator size options when the model changes', () => {
      for (const model of ['dall-e-3', 'gpt-image-1', 'dall-e-3']) {
        const size = getToolParametersConfig('openai_image', ImageGeneratorBlock, {
          model,
        })?.allParameters.find((param) => param.id === 'size')?.uiComponent

        expect(size?.condition).toEqual({ field: 'model', value: model })
        expect(size?.options?.map((option) => option.id)).toEqual(
          model === 'gpt-image-1'
            ? ['auto', '1024x1024', '1536x1024', '1024x1536']
            : ['1024x1024', '1024x1792', '1792x1024']
        )
      }
    })

    it.each([
      ['Google Drive', GoogleDriveBlock, 'google_drive_upload', 'fileUpload'],
      ['OneDrive', OneDriveBlock, 'onedrive_upload', 'file'],
    ] as const)(
      'preserves selected operations sharing the %s upload tool',
      (_, block, toolId, fileId) => {
        for (const operation of ['create_file', 'upload', 'create_file']) {
          const context = { operation, mimeType: 'text/plain' }
          const params = getToolParametersConfig(toolId, block, context)!.allParameters
          for (const [paramId, subBlockId, type, activeOperation] of [
            ['file', fileId, 'file-upload', 'upload'],
            ['content', 'content', 'long-input', 'create_file'],
          ]) {
            const ui = params.find((param) => param.id === paramId)!.uiComponent

            expect(ui).toMatchObject({
              subBlockId,
              type,
              condition: { field: 'operation', value: activeOperation },
            })
            expect(evaluateSubBlockConditionValues(ui?.condition, context)).toBe(
              operation === activeOperation
            )
          }
        }
      }
    )

    it.concurrent('selects active canonical variants while retaining inactive metadata', () => {
      const block: BlockConfig = {
        ...ImageGeneratorBlock,
        tools: {
          access: ['test_tool'],
          config: { tool: ({ operation }) => (operation === 'send' ? 'test_tool' : 'other_tool') },
        },
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
            options: [
              { id: 'send', label: 'Send' },
              { id: 'other', label: 'Other' },
            ],
          },
          {
            id: 'otherMessage',
            canonicalParamId: 'message',
            type: 'short-input',
            placeholder: 'Other operation',
            condition: { field: 'operation', value: 'other' },
          },
          {
            id: 'firstMessage',
            canonicalParamId: 'message',
            type: 'short-input',
            placeholder: 'First provider',
            mode: 'basic',
            condition: {
              field: 'operation',
              value: 'send',
              and: { field: 'provider', value: 'first' },
            },
          },
          {
            id: 'secondMessage',
            canonicalParamId: 'message',
            type: 'long-input',
            placeholder: 'Other provider',
            mode: 'advanced',
            condition: () => ({
              field: 'operation',
              value: 'send',
              and: {
                field: 'provider',
                value: 'first',
                not: true,
                and: { field: 'enabled', value: true },
              },
            }),
          },
        ],
      }
      for (const [context, subBlockId] of [
        [{ provider: 'first', enabled: true }, 'firstMessage'],
        [{ provider: 'second', enabled: true, operation: 'other' }, 'secondMessage'],
        [{ provider: 'second', enabled: false }, 'firstMessage'],
        [undefined, 'firstMessage'],
      ] as const) {
        const config = getToolParametersConfig('test_tool', block, context)
        const message = config?.allParameters.find((param) => param.id === 'message')?.uiComponent
        const expected = block.subBlocks.find((subBlock) => subBlock.id === subBlockId)!

        expect(message).toMatchObject({
          subBlockId,
          type: expected.type,
          placeholder: expected.placeholder,
          mode: expected.mode,
          condition:
            typeof expected.condition === 'function' ? expected.condition() : expected.condition,
        })
        expect(config?.allParameters.find((param) => param.id === 'apiKey')).toMatchObject({
          id: 'apiKey',
          description: 'API key for authentication',
        })
      }
    })

    it.concurrent('keeps checkbox-list-backed booleans as one renderable control', () => {
      const params: ToolParameterConfig[] = [
        { id: 'url', type: 'string' },
        {
          id: 'useReaderLMv2',
          type: 'boolean',
          uiComponent: { type: 'checkbox-list', subBlockId: 'options' },
        },
        {
          id: 'gatherLinks',
          type: 'boolean',
          uiComponent: { type: 'checkbox-list', subBlockId: 'options' },
        },
        {
          id: 'jsonResponse',
          type: 'boolean',
          uiComponent: { type: 'checkbox-list', subBlockId: 'options' },
        },
      ]

      expect(getRenderableToolParameters(params).map((param) => param.id)).toEqual([
        'url',
        'useReaderLMv2',
      ])
    })
  })

  describe('createLLMToolSchema', () => {
    it.concurrent('should create schema excluding user-provided parameters', () => {
      const userProvidedParams = {
        apiKey: 'user-provided-key',
        channel: '#general',
      }

      const schema = createLLMToolSchema(mockToolConfig, userProvidedParams)

      expect(schema.properties).not.toHaveProperty('apiKey') // user-only, excluded
      expect(schema.properties).not.toHaveProperty('channel') // user-provided, excluded
      expect(schema.properties).toHaveProperty('message') // user-or-llm, included
      expect(schema.properties).not.toHaveProperty('timeout') // user-only, excluded
      expect(schema.required).toContain('message') // user-or-llm + required: true
      expect(schema.required).not.toContain('apiKey') // user-only, never required for LLM
    })

    it.concurrent('should include all parameters when none are user-provided', () => {
      const schema = createLLMToolSchema(mockToolConfig, {})

      expect(schema.properties).not.toHaveProperty('apiKey') // user-only, never shown to LLM
      expect(schema.properties).toHaveProperty('message') // user-or-llm, shown to LLM
      expect(schema.properties).not.toHaveProperty('channel') // user-only, never shown to LLM
      expect(schema.properties).not.toHaveProperty('timeout') // user-only, never shown to LLM
      expect(schema.required).not.toContain('apiKey') // user-only, never required for LLM
      expect(schema.required).toContain('message') // user-or-llm + required: true
    })

    it.concurrent('maps listingIdentity parameters to JSON object schema', () => {
      const toolConfig = {
        ...mockToolConfig,
        params: {
          listing: {
            type: LISTING_IDENTITY_VALUE_TYPE,
            required: true,
            visibility: 'user-or-llm' as ParameterVisibility,
            description: 'Listing identity',
          },
        },
      }
      const listingSchema = createLLMToolSchema(toolConfig, {}).properties.listing

      expect(listingSchema.type).toBe('object')
      expect(listingSchema.required).toEqual(['listing_id', 'base_id', 'quote_id', 'listing_type'])
      expect(listingSchema.properties?.listing_type.enum).toEqual(['default', 'crypto', 'currency'])
    })
  })

  describe('filterSchemaForLLM', () => {
    it.concurrent('should filter out user-provided parameters from schema', () => {
      const originalSchema: ToolSchema = {
        type: 'object' as const,
        properties: {
          apiKey: { type: 'string', description: 'API key' },
          message: { type: 'string', description: 'Message' },
          channel: { type: 'string', description: 'Channel' },
        },
        required: ['apiKey', 'message'],
      }

      const userProvidedParams = {
        apiKey: 'user-key',
        channel: '#general',
      }

      const filtered = filterSchemaForLLM(originalSchema, userProvidedParams)

      expect(filtered.properties).not.toHaveProperty('apiKey')
      expect(filtered.properties).not.toHaveProperty('channel')
      expect(filtered.properties).toHaveProperty('message')
      expect(filtered.required).not.toContain('apiKey')
      expect(filtered.required).toContain('message')
    })
  })

  describe('formatParameterLabel', () => {
    it.concurrent('should format parameter labels correctly', () => {
      expect(formatParameterLabel('apiKey')).toBe('API Key')
      expect(formatParameterLabel('apiVersion')).toBe('API Version')
      expect(formatParameterLabel('userName')).toBe('User Name')
      expect(formatParameterLabel('user_name')).toBe('User Name')
      expect(formatParameterLabel('user-name')).toBe('User Name')
      expect(formatParameterLabel('message')).toBe('Message')
      expect(formatParameterLabel('a')).toBe('A')
    })
  })

  describe('isPasswordParameter', () => {
    it.concurrent('should identify password parameters correctly', () => {
      expect(isPasswordParameter('password')).toBe(true)
      expect(isPasswordParameter('apiKey')).toBe(true)
      expect(isPasswordParameter('token')).toBe(true)
      expect(isPasswordParameter('secret')).toBe(true)
      expect(isPasswordParameter('accessToken')).toBe(true)
      expect(isPasswordParameter('message')).toBe(false)
      expect(isPasswordParameter('channel')).toBe(false)
      expect(isPasswordParameter('timeout')).toBe(false)
    })
  })

  describe('Type Interface Validation', () => {
    it.concurrent('should have properly typed ToolSchema', () => {
      const schema: ToolSchema = createLLMToolSchema(mockToolConfig, {})

      expect(schema.type).toBe('object')
      expect(typeof schema.properties).toBe('object')
      expect(Array.isArray(schema.required)).toBe(true)

      // Verify properties have correct structure
      Object.values(schema.properties).forEach((prop) => {
        expect(prop).toHaveProperty('type')
        expect(prop).toHaveProperty('description')
        expect(typeof prop.type).toBe('string')
        expect(typeof prop.description).toBe('string')
      })
    })

    it.concurrent('should have properly typed ToolParameterConfig', () => {
      const config = getToolParametersConfig('test_tool')
      expect(config).toBeDefined()

      if (config) {
        config.allParameters.forEach((param: ToolParameterConfig) => {
          expect(typeof param.id).toBe('string')
          expect(typeof param.type).toBe('string')
          expect(typeof param.required).toBe('boolean')
          expect(
            ['user-or-llm', 'user-only', 'llm-only', 'hidden'].includes(param.visibility!)
          ).toBe(true)
          if (param.description) expect(typeof param.description).toBe('string')
          if (param.uiComponent) {
            expect(typeof param.uiComponent.type).toBe('string')
          }
        })
      }
    })
  })
})
