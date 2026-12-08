import '@/lib/mastra/__test-utils__/managed-services'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BlockPathCalculator } from '@/lib/block-path-calculator'
import { LISTING_IDENTITY_VALUE_TYPE } from '@/lib/listing/identity'
import { getNativeModel } from '@/lib/mastra/registry'
import { evaluateSubBlockConditionValues } from '@/lib/workflows/sub-block-conditions'
import { AgentBlock } from '@/blocks/blocks/agent'
import { DatadogBlock } from '@/blocks/blocks/datadog'
import { GmailBlock } from '@/blocks/blocks/gmail'
import { HistoricalDataBlock } from '@/blocks/blocks/historical_data'
import { McpBlock } from '@/blocks/blocks/mcp'
import { ResponseBlock } from '@/blocks/blocks/response'
import { TradingActionBlock } from '@/blocks/blocks/trading_action'
import { getBlock } from '@/blocks/index'
import { BlockType } from '@/executor/consts'
import { ResponseBlockHandler } from '@/executor/handlers/response/response-handler'
import { InputResolver } from '@/executor/resolver/resolver'
import type { ExecutionContext } from '@/executor/types'
import { planMarketSeriesRequest } from '@/providers/market/series-planner'
import type { MarketSeriesRequest } from '@/providers/market/types'
import type { SerializedBlock, SerializedWorkflow } from '@/serializer/types'
import { useModelRegistry } from '@/stores/model-registry'
import { historicalDataTool, type MarketSeriesParams } from '@/tools/market_data/series'

const createInputResolver = (
  workflow: SerializedWorkflow,
  environmentVariables: Record<string, string> = {},
  workflowVariables: Record<string, any> = {}
) =>
  new InputResolver(
    workflow,
    environmentVariables,
    workflowVariables,
    BlockPathCalculator.calculateAccessibleBlocksForWorkflow(workflow)
  )

describe('InputResolver', () => {
  let sampleWorkflow: SerializedWorkflow
  let mockContext: any
  let mockEnvironmentVars: Record<string, string>
  let mockWorkflowVars: Record<string, any>
  let resolver: InputResolver

  beforeEach(() => {
    sampleWorkflow = {
      version: '1.0',
      blocks: [
        {
          id: 'trigger-block',
          metadata: { id: 'input_trigger', name: 'Start' },
          position: { x: 100, y: 100 },
          config: { tool: 'input_trigger', params: {} },
          inputs: {},
          outputs: {},
          enabled: true,
        },
        {
          id: 'function-block',
          metadata: { id: BlockType.FUNCTION, name: 'Function' },
          position: { x: 300, y: 100 },
          config: { tool: BlockType.FUNCTION, params: {} },
          inputs: {},
          outputs: {},
          enabled: true,
        },
        {
          id: 'condition-block',
          metadata: { id: BlockType.CONDITION, name: 'Condition' },
          position: { x: 500, y: 100 },
          config: { tool: BlockType.CONDITION, params: {} },
          inputs: {},
          outputs: {},
          enabled: true,
        },
        {
          id: 'api-block',
          metadata: { id: BlockType.API, name: 'API' },
          position: { x: 700, y: 100 },
          config: { tool: BlockType.API, params: {} },
          inputs: {},
          outputs: {},
          enabled: true,
        },
        {
          id: 'disabled-block',
          metadata: { id: 'generic', name: 'Disabled Block' },
          position: { x: 900, y: 100 },
          config: { tool: 'generic', params: {} },
          inputs: {},
          outputs: {},
          enabled: false,
        },
      ],
      connections: [
        { source: 'trigger-block', target: 'function-block' },
        { source: 'function-block', target: 'condition-block' },
        { source: 'condition-block', target: 'api-block' },
        { source: 'api-block', target: 'disabled-block' },
      ],
      loops: {},
    }

    mockContext = {
      workflowId: 'test-workflow',
      workflow: sampleWorkflow,
      triggerBlockId: 'trigger-block',
      blockStates: new Map([
        [
          'trigger-block',
          { output: { input: 'Hello World', type: 'text' }, executed: true, executionTime: 0 },
        ],
        ['function-block', { output: { result: '42' }, executed: true, executionTime: 0 }], // String value as it would be in real app
      ]),
      activeExecutionPath: new Set(['trigger-block', 'function-block']),
      blockLogs: [],
      metadata: { duration: 0 },
      environmentVariables: {},
      decisions: { router: new Map(), condition: new Map() },
      loopIterations: new Map(),
      loopItems: new Map(),
      completedLoops: new Set(),
      executedBlocks: new Set(['trigger-block', 'function-block']),
    }

    mockEnvironmentVars = {
      API_KEY: 'test-api-key',
      BASE_URL: 'https://api.example.com',
    }

    mockWorkflowVars = {
      stringVar: {
        id: 'var1',
        workflowId: 'test-workflow',
        name: 'stringVar',
        type: 'plain',
        value: 'Hello',
      },
      numberVar: {
        id: 'var2',
        workflowId: 'test-workflow',
        name: 'numberVar',
        type: 'number',
        value: '42',
      },
      boolVar: {
        id: 'var3',
        workflowId: 'test-workflow',
        name: 'boolVar',
        type: 'boolean',
        value: 'true',
      },
      objectVar: {
        id: 'var4',
        workflowId: 'test-workflow',
        name: 'objectVar',
        type: 'object',
        value: '{"name":"John","age":30}',
      },
      arrayVar: {
        id: 'var5',
        workflowId: 'test-workflow',
        name: 'arrayVar',
        type: 'array',
        value: '[1,2,3]',
      },
      plainVar: {
        id: 'var6',
        workflowId: 'test-workflow',
        name: 'plainVar',
        type: 'plain',
        value: 'Raw text without quotes',
      },
    }

    const accessibleBlocksMap = new Map<string, Set<string>>()
    const allBlockIds = sampleWorkflow.blocks.map((b) => b.id)
    const testBlockIds = ['test-block', 'test-block-2', 'generic-block']
    const allIds = [...allBlockIds, ...testBlockIds]

    sampleWorkflow.blocks.forEach((block) => {
      const accessibleBlocks = new Set(allIds)
      accessibleBlocksMap.set(block.id, accessibleBlocks)
    })

    testBlockIds.forEach((testId) => {
      const accessibleBlocks = new Set(allIds)
      accessibleBlocksMap.set(testId, accessibleBlocks)
    })

    resolver = new InputResolver(
      sampleWorkflow,
      mockEnvironmentVars,
      mockWorkflowVars,
      accessibleBlocksMap
    )
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('Variable Value Resolution', () => {
    it.each([{}, { params: undefined }, { params: null }])(
      'resolves missing Agent parameter objects as empty configuration: %j',
      (tool) => {
        const block = { ...sampleWorkflow.blocks[2], metadata: { id: 'agent' } }
        expect(resolver.resolveInputValue('tools', [tool], block, mockContext)).toEqual([
          { params: {}, configuredParamIds: [], referenceParamIds: [] },
        ])
      }
    )

    it.each([
      [null, 'plain', '', null],
      [undefined, 'plain', '', undefined],
      ['', 'plain', '', ''],
      [0, 'number', '0', 0],
      [false, 'boolean', 'false', false],
      ['{{API_KEY}}', 'plain', 'test-api-key', '{{API_KEY}}'],
      ['{{EMPTY_VALUE}}', 'plain', '', '{{EMPTY_VALUE}}'],
    ] as const)(
      'preserves templates and native Agent/Builder references for %j',
      (value, type, text, native) => {
        vi.mocked(getBlock).mockReturnValueOnce(AgentBlock)
        Object.assign(mockWorkflowVars.plainVar, { value, type })
        mockContext.blockStates.get('trigger-block').output.input = value
        mockContext.blockStates.get('function-block').output.result = value
        mockEnvironmentVars.EMPTY_VALUE = ''
        const params = {
          whole: '<variable.plainVar>',
          spaced: '  <variable.plainVar> \n',
          start: '<start.input>',
          named: '<function.result>',
          prefix: 'prefix <variable.plainVar>',
          suffix: '<variable.plainVar> suffix',
          repeated: '<variable.plainVar>/<variable.plainVar>',
          mixed: 'value <variable.plainVar> / <variable.numberVar> / {{API_KEY}}',
          literal: 'null',
        }
        const block: SerializedBlock = {
          ...sampleWorkflow.blocks[2],
          metadata: { id: 'agent' },
          config: { tool: 'agent', params: { tools: [{ type: 'custom-tool', params }] } },
        }

        expect(resolver.resolveInputs(block, mockContext).tools[0]).toMatchObject({
          configuredParamIds: Object.keys(params),
          params: {
            whole: native,
            spaced: native,
            start: native,
            named: native,
            prefix: `prefix ${text}`,
            suffix: `${text} suffix`,
            repeated: `${text}/${text}`,
            mixed: `value ${text} / 42 / test-api-key`,
            literal: 'null',
          },
        })
        for (const [reference, expected] of [
          [params.whole, native],
          [params.start, native],
          [params.named, native],
          ['{{API_KEY}}', 'test-api-key'],
        ] as const) {
          expect(
            resolver.resolveInputValue(
              'builderData',
              [{ type: 'string', value: reference }],
              { ...block, metadata: { id: 'response' } },
              mockContext
            )[0].value
          ).toBe(expected)
        }
      }
    )

    it('should resolve string variables correctly', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            directRef: '<variable.stringVar>',
            interpolated: 'Hello <variable.stringVar>!',
          },
        },
        inputs: {
          directRef: 'string',
          interpolated: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.directRef).toBe('Hello')
      expect(result.interpolated).toBe('Hello Hello!')
    })

    it('should resolve number variables correctly', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            directRef: '<variable.numberVar>',
            interpolated: 'The number is <variable.numberVar>',
          },
        },
        inputs: {
          directRef: 'number',
          interpolated: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.directRef).toBe(42)
      expect(result.interpolated).toBe('The number is 42')
    })

    it('should resolve boolean variables correctly', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            directRef: '<variable.boolVar>',
            interpolated: 'Is it true? <variable.boolVar>',
          },
        },
        inputs: {
          directRef: 'boolean',
          interpolated: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.directRef).toBe(true)
      expect(result.interpolated).toBe('Is it true? true')
    })

    it('should resolve object variables correctly', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            directRef: '<variable.objectVar>',
          },
        },
        inputs: {
          directRef: 'json',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.directRef).toEqual({ name: 'John', age: 30 })
    })

    it('should resolve plain text variables without quoting', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            directRef: '<variable.plainVar>',
            interpolated: 'Content: <variable.plainVar>',
          },
        },
        inputs: {
          directRef: 'string',
          interpolated: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.directRef).toBe('Raw text without quotes')
      expect(result.interpolated).toBe('Content: Raw text without quotes')
    })
  })

  describe('Block Reference Resolution', () => {
    it.each([
      ['custom', 'custom', 1704067200, 1704153600],
      ['<variable.stringVar>', 'custom', 1704067200000, 1704153600000],
      ['<variable.stringVar>', 'latest', 1704067200, 1704153600],
      ['latest', 'latest', 1704067200, 1704153600],
    ])('preserves historical mode %s selecting %s', (rangeMode, selected, start, end) => {
      mockContext.blockStates.get('function-block').output = { start, end }
      mockWorkflowVars.stringVar.value = selected
      vi.mocked(getBlock).mockReturnValueOnce(HistoricalDataBlock)
      const block: SerializedBlock = {
        ...sampleWorkflow.blocks[1],
        id: 'test-block',
        metadata: { id: 'historical_data' },
        inputs: { retired: 'string' },
        config: {
          tool: 'historical_data_fetch',
          params: {
            provider: 'alpaca',
            retired: '{{RETIRED_MARKET_SETTING}}',
            listing: { listing_id: 'AAPL', base_id: '', quote_id: '', listing_type: 'default' },
            rangeMode,
            rangePresetId: selected === 'custom' ? '<disabled-block.result>' : '1d',
            interval: '15m',
            start: selected === 'latest' ? '<disabled-block.result>' : '<function.start>',
            end: selected === 'latest' ? '<disabled-block.result>' : '<function.end>',
          },
        },
      }
      const inputs = resolver.resolveInputs(block, mockContext)
      expect(inputs).not.toHaveProperty('retired')
      if (selected === 'latest') {
        expect(inputs).not.toHaveProperty('start')
        expect(inputs).not.toHaveProperty('end')
      } else {
        expect(inputs).not.toHaveProperty('rangePresetId')
        expect([inputs.start, inputs.end]).toEqual([String(start), String(end)])
      }
      const params = HistoricalDataBlock.tools.config!.params!(inputs)
      const body = historicalDataTool.request.body!(params as MarketSeriesParams)
      const planned = planMarketSeriesRequest('alpaca', body as MarketSeriesRequest)

      expect(planned.request.interval).toBe('15m')
      expect(planned.request.windows).toEqual(
        selected === 'custom'
          ? [
              {
                mode: 'absolute',
                start: '2024-01-01T00:00:00.000Z',
                end: '2024-01-02T00:00:00.000Z',
              },
            ]
          : [{ mode: 'range', range: { value: 1, unit: 'day' } }]
      )
    })

    it('should resolve references to other blocks', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            triggerRef: '<trigger-block.input>',
            functionRef: '<function-block.result>',
            nameRef: '<Start.input>',
          },
        },
        inputs: {
          triggerRef: 'string',
          functionRef: 'string',
          nameRef: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.triggerRef).toBe('Hello World')
      expect(result.functionRef).toBe('42')
      expect(result.nameRef).toBe('Hello World') // Should resolve using block name
    })

    it('should resolve the runtime trigger block through <start.*>', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            startRef: '<start.input>',
            startType: '<start.type>',
          },
        },
        inputs: {
          startRef: 'string',
          startType: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.startRef).toBe('Hello World')
      expect(result.startType).toBe('text')
    })

    it.each(['start', 'trigger-block'])(
      'preserves literal bracketed output keys through <%s.*>',
      async (source) => {
        for (const sibling of [{}, { account: { USD: 'wrong' } }]) {
          mockContext.blockStates.get('trigger-block').output = {
            ...sibling,
            'account[USD]': 123,
            nested: { 'account[USD]': 0 },
            'balances[USD]': [456],
          }
          const block: SerializedBlock = {
            ...sampleWorkflow.blocks[1],
            metadata: { id: BlockType.RESPONSE },
            config: {
              tool: BlockType.RESPONSE,
              params: {
                dataMode: 'structured',
                builderData: ['account[USD]', 'nested.account[USD]', 'balances[USD][0]'].map(
                  (path) => ({ id: path, name: path, type: 'string', value: `<${source}.${path}>` })
                ),
              },
            },
          }
          expect(
            resolver.resolveBlockReferences(`<${source}.account[USD]>`, mockContext, block)
          ).toBe('123')
          expect(
            resolver.resolveBlockReferences(`<${source}.missing[USD]>`, mockContext, block)
          ).toBe('')
          vi.mocked(getBlock).mockReturnValueOnce(ResponseBlock)
          const inputs = resolver.resolveInputs(block, mockContext)
          const { response } = await new ResponseBlockHandler().execute(block, inputs)
          expect(response.status).toBe(200)
          expect(response.data).toStrictEqual({
            'account[USD]': 123,
            'nested.account[USD]': 0,
            'balances[USD][0]': 456,
          })
        }
      }
    )

    it.each(['start', 'trigger-block'])(
      'omits missing properties and array items through <%s.*> in nested inputs',
      (source) => {
        mockContext.blockStates.get('trigger-block').output.items = [{ value: 2 }]
        const consumer: SerializedBlock = {
          ...sampleWorkflow.blocks[1],
          metadata: { id: 'generic' },
          inputs: { payload: 'json' },
        }
        for (const path of ['missing', 'missing[0].value', 'items[0].missing', 'items[99][0]']) {
          const reference = `<${source}.${path}>`
          consumer.config = { tool: 'generic', params: { payload: [{ value: reference }] } }
          expect(resolver.resolveInputs(consumer, mockContext)).toEqual({
            payload: [{ value: '' }],
          })
          expect(
            resolver.resolveBlockReferences(`Value: ${reference}`, mockContext, consumer)
          ).toBe('Value: ')
        }
      }
    )

    it.each(['start', 'trigger-block'])(
      'preserves Function and Condition expressions for missing <%s.*> values',
      (source) => {
        const reference = `<${source}.missing[0].value>`
        for (const blockType of ['function', 'condition']) {
          const consumer = { ...sampleWorkflow.blocks[1], metadata: { id: blockType } }
          expect(
            resolver.resolveBlockReferences(`${reference} === undefined`, mockContext, consumer)
          ).toBe('undefined === undefined')
        }
      }
    )

    it.each(['start', 'trigger-block'])(
      'uses the shared missing-reference formatting without state through <%s.*>',
      (source) => {
        mockContext.blockStates.clear()
        for (const blockType of ['generic', 'function', 'condition']) {
          const consumer = { ...sampleWorkflow.blocks[1], metadata: { id: blockType } }
          expect(resolver.resolveBlockReferences(`<${source}.input>`, mockContext, consumer)).toBe(
            blockType === 'generic' ? '' : 'undefined'
          )
        }
      }
    )

    it('should throw an error for references to inactive blocks', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            inactiveRef: '<condition-block.result>',
          },
        },
        inputs: {
          inactiveRef: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)
      expect(result.inactiveRef).toBe('')
    })

    it('should throw an error for references to disabled blocks', () => {
      sampleWorkflow.connections.push({ source: 'disabled-block', target: 'test-block' })

      const disabledBlock = sampleWorkflow.blocks.find((b) => b.id === 'disabled-block')!
      disabledBlock.enabled = false
      mockContext.activeExecutionPath.add('disabled-block')

      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            disabledRef: '<disabled-block.result>',
          },
        },
        inputs: {
          disabledRef: 'string',
        },
        outputs: {},
        enabled: true,
      }

      expect(() => resolver.resolveInputs(block, mockContext)).toThrow(/Block ".+" is disabled/)
    })
  })

  describe('Environment Variable Resolution', () => {
    it.each(['<variable.plainVar>', '<start.input>', '<function.result>', '{{TOOL_VALUE}}'])(
      'preserves native data and validates authored environment input: %s',
      (value) => {
        mockWorkflowVars.plainVar.value = '{{TOOL_VALUE}}'
        mockContext.blockStates.get('trigger-block').output.input = '{{TOOL_VALUE}}'
        mockContext.blockStates.get('function-block').output.result = '{{TOOL_VALUE}}'
        for (const [key, input, blockId] of [
          ['tools', [{ params: { value } }], 'agent'],
          ['builderData', [{ type: 'string', value }], 'response'],
        ] as const) {
          const block = { ...sampleWorkflow.blocks[2], metadata: { id: blockId } }
          const resolve = () => resolver.resolveInputValue(key, input, block, mockContext)
          if (value.startsWith('<')) {
            const [resolved] = resolve()
            expect(key === 'tools' ? resolved.params.value : resolved.value).toBe('{{TOOL_VALUE}}')
          } else {
            expect(resolve).toThrow('Environment variable "TOOL_VALUE" was not found.')
          }
        }
      }
    )

    it('should resolve environment variables in API key contexts', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: BlockType.API, name: 'Test API Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'api',
          params: {
            apiKey: '{{API_KEY}}',
            url: 'https://example.com?key={{API_KEY}}',
            regularParam: 'Base URL is: {{BASE_URL}}',
          },
        },
        inputs: {
          apiKey: 'string',
          url: 'string',
          regularParam: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.apiKey).toBe('test-api-key')
      expect(result.url).toBe('https://example.com?key=test-api-key')
      expect(result.regularParam).toBe('Base URL is: https://api.example.com')
    })

    it('resolves explicit environment variables and interpolated numeric tool parameters', () => {
      mockEnvironmentVars.EPOCH_PREFIX = '1700000'
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            explicitEnv: '{{BASE_URL}}',
            from: '{{EPOCH_PREFIX}}000',
            to: '<variable.numberVar>000',
          },
        },
        inputs: {
          explicitEnv: 'string',
          from: 'string',
          to: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.explicitEnv).toBe('https://api.example.com')
      expect(result.from).toBe('1700000000')
      expect(result.to).toBe('42000')
      expect(
        DatadogBlock.tools.config!.params!({ operation: 'datadog_query_timeseries', ...result })
      ).toMatchObject({ from: 1700000000, to: 42000 })
    })

    it('should resolve environment variables in all contexts', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            regularParam: 'Value with {{API_KEY}} embedded',
          },
        },
        inputs: {
          regularParam: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.regularParam).toBe('Value with test-api-key embedded')
    })
  })

  describe('Table Cell Resolution', () => {
    it('should resolve variable references in table cells', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            tableParam: [
              {
                id: 'row1',
                cells: {
                  Key: 'stringKey',
                  Value: '<variable.stringVar>',
                },
              },
              {
                id: 'row2',
                cells: {
                  Key: 'numberKey',
                  Value: '<variable.numberVar>',
                },
              },
              {
                id: 'row3',
                cells: {
                  Key: 'plainKey',
                  Value: '<variable.plainVar>',
                },
              },
            ],
          },
        },
        inputs: {
          tableParam: 'json',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.tableParam[0].cells.Value).toBe('Hello')
      expect(result.tableParam[1].cells.Value).toBe(42)
      expect(result.tableParam[2].cells.Value).toBe('Raw text without quotes') // plain var
    })

    it('should resolve block references in table cells', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            tableParam: [
              {
                id: 'row1',
                cells: {
                  Key: 'inputKey',
                  Value: '<start.input>',
                },
              },
              {
                id: 'row2',
                cells: {
                  Key: 'resultKey',
                  Value: '<function-block.result>',
                },
              },
            ],
          },
        },
        inputs: {
          tableParam: 'json',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.tableParam[0].cells.Value).toBe('Hello World')
      expect(result.tableParam[1].cells.Value).toBe('42')
    })

    it('should handle interpolated variable references in table cells', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            tableParam: [
              {
                id: 'row1',
                cells: {
                  Key: 'greeting',
                  Value: 'Hello, <variable.stringVar>!',
                },
              },
            ],
          },
        },
        inputs: {
          tableParam: 'json',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.tableParam[0].cells.Value).toBe('Hello, Hello!')
    })
  })

  describe('Special Block Types', () => {
    it('should handle code input for function blocks', () => {
      const block: SerializedBlock = {
        id: 'code-block',
        metadata: { id: BlockType.FUNCTION, name: 'Code Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            code: 'const name = "<variable.stringVar>";\nconst num = <variable.numberVar>;\nreturn { name, num };',
          },
        },
        inputs: {
          code: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.code).toContain('const name = "Hello";')
      expect(result.code).toContain('const num = 42;')
    })

    it('should handle body input for API blocks', () => {
      const block: SerializedBlock = {
        id: 'api-block',
        metadata: { id: BlockType.API, name: 'API Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'api',
          params: {
            body: '{ "name": "<variable.stringVar>", "value": <variable.numberVar> }',
          },
        },
        inputs: {
          body: 'json',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.body).toEqual({
        name: 'Hello',
        value: 42,
      })
    })

    it('should handle conditions parameter for condition blocks', () => {
      const block: SerializedBlock = {
        id: 'condition-block',
        metadata: { id: BlockType.CONDITION, name: 'Condition Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'condition',
          params: {
            conditions: '<start.input> === "Hello World"',
          },
        },
        inputs: {
          conditions: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.conditions).toBe('<start.input> === "Hello World"')
    })
  })

  describe('findVariableByName Helper', () => {
    it('should find variables with exact name match', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            param1: '<variable.stringVar>',
            param2: '<variable.numberVar>',
          },
        },
        inputs: {
          param1: 'string',
          param2: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.param1).toBe('Hello')
      expect(result.param2).toBe(42)
    })
  })

  describe('direct loop references', () => {
    it('should resolve direct loop.currentItem reference without quotes', () => {
      const loopBlock: SerializedBlock = {
        id: 'loop-1',
        position: { x: 0, y: 0 },
        config: { tool: BlockType.LOOP, params: {} },
        inputs: {},
        outputs: {},
        metadata: { id: BlockType.LOOP, name: 'Test Loop' },
        enabled: true,
      }

      const functionBlock: SerializedBlock = {
        id: 'function-1',
        position: { x: 0, y: 0 },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            item: '<loop.currentItem>',
          },
        },
        inputs: { item: 'json' },
        outputs: {},
        metadata: { id: BlockType.FUNCTION, name: 'Process Item' },
        enabled: true,
      }

      const workflow: SerializedWorkflow = {
        version: '1.0',
        blocks: [loopBlock, functionBlock],
        connections: [],
        loops: {
          'loop-1': {
            id: 'loop-1',
            nodes: ['function-1'],
            iterations: 3,
            loopType: 'forEach',
            forEachItems: ['item1', 'item2', 'item3'],
          },
        },
      }

      const resolver = createInputResolver(workflow)
      const context: ExecutionContext = {
        workflowId: 'test',
        workspaceId: 'test-workspace-id',
        blockStates: new Map(),
        blockLogs: [],
        metadata: { duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map([['loop-1', 1]]),
        loopItems: new Map([['loop-1', ['item1']]]),
        completedLoops: new Set(),
        executedBlocks: new Set(),
        activeExecutionPath: new Set(['function-1']),
        workflow,
      }

      const resolvedInputs = resolver.resolveInputs(functionBlock, context)

      expect(resolvedInputs.item).toEqual(['item1']) // Current loop items
    })

    it('resolves child and nested-loop references in their evaluation scope', () => {
      const loopBlock: SerializedBlock = {
        id: 'loop-1',
        position: { x: 0, y: 0 },
        config: { tool: BlockType.LOOP, params: {} },
        inputs: { index: 'number', items: 'array' },
        outputs: {},
        metadata: { id: BlockType.LOOP, name: 'Test Loop' },
        enabled: true,
      }

      const functionBlock: SerializedBlock = {
        id: 'function-1',
        position: { x: 0, y: 0 },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            index: '<loop.index>',
          },
        },
        inputs: { index: 'number' },
        outputs: {},
        metadata: { id: BlockType.FUNCTION, name: 'Process Index' },
        enabled: true,
      }

      const workflow: SerializedWorkflow = {
        version: '1.0',
        blocks: [loopBlock, functionBlock],
        connections: [],
        loops: {
          'loop-1': {
            id: 'loop-1',
            nodes: ['function-1'],
            iterations: 5,
            loopType: 'for',
          },
        },
      }

      workflow.blocks.push({
        ...loopBlock,
        id: 'outer-loop',
        metadata: { id: BlockType.LOOP, name: 'Renamed Outer' },
      })
      workflow.loops['outer-loop'] = {
        id: 'outer-loop',
        nodes: [loopBlock.id],
        iterations: 10,
        loopType: 'forEach',
        forEachItems: [{ children: ['nested'] }],
      }

      const resolver = createInputResolver(workflow)
      const context: ExecutionContext = {
        workflowId: 'test',
        workspaceId: 'test-workspace-id',
        blockStates: new Map(),
        blockLogs: [],
        metadata: { duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map([
          ['loop-1', 3],
          ['outer-loop', 9],
        ]),
        loopItems: new Map([['outer-loop', { children: ['nested'] }]]),
        completedLoops: new Set(),
        executedBlocks: new Set(),
        activeExecutionPath: new Set(['function-1']),
        workflow,
      }

      const resolvedInputs = resolver.resolveInputs(functionBlock, context)

      expect(resolvedInputs.index).toBe(2) // Index 2 (adjusted from iteration 3)
      expect(resolver.getContainingLoopId(loopBlock.id)).toBe('outer-loop')
      loopBlock.config.params = { index: '<loop.index>' }
      expect(resolver.resolveInputs(loopBlock, context).index).toBe(8)
      for (const loopType of ['while', 'doWhile'] as const) {
        workflow.loops['loop-1'].loopType = loopType
        expect(resolver.resolveInputs(loopBlock, context).index).toBe(2)
        expect(resolver.resolveBlockReferences('<loop.index> < 3', context, loopBlock)).toBe(
          '2 < 3'
        )
      }
      workflow.loops['loop-1'].loopType = 'forEach'
      loopBlock.config.params = { items: '<loop.currentItem.children>' }
      expect(resolver.resolveInputs(loopBlock, context).items).toEqual(['nested'])
    })

    it('should resolve direct loop.items reference for forEach loops', () => {
      const loopBlock: SerializedBlock = {
        id: 'loop-1',
        position: { x: 0, y: 0 },
        config: { tool: BlockType.LOOP, params: {} },
        inputs: {},
        outputs: {},
        metadata: { id: BlockType.LOOP, name: 'Test Loop' },
        enabled: true,
      }

      const functionBlock: SerializedBlock = {
        id: 'function-1',
        position: { x: 0, y: 0 },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            allItems: '<loop.items>', // Direct reference to all items
          },
        },
        inputs: { allItems: 'array' },
        outputs: {},
        metadata: { id: BlockType.FUNCTION, name: 'Process All Items' },
        enabled: true,
      }

      const items = ['item1', 'item2', 'item3']
      const workflow: SerializedWorkflow = {
        version: '1.0',
        blocks: [loopBlock, functionBlock],
        connections: [],
        loops: {
          'loop-1': {
            id: 'loop-1',
            nodes: ['function-1'],
            iterations: 3,
            loopType: 'forEach',
            forEachItems: items,
          },
        },
      }

      const resolver = createInputResolver(workflow)
      const loopItemsMap = new Map<string, any>()
      loopItemsMap.set('loop-1', 'item1')
      loopItemsMap.set('loop-1_items', items)

      const context: ExecutionContext = {
        workflowId: 'test',
        workspaceId: 'test-workspace-id',
        blockStates: new Map(),
        blockLogs: [],
        metadata: { duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map([['loop-1', 1]]),
        loopItems: loopItemsMap,
        completedLoops: new Set(),
        executedBlocks: new Set(),
        activeExecutionPath: new Set(['function-1']),
        workflow,
      }

      const resolvedInputs = resolver.resolveInputs(functionBlock, context)

      expect(resolvedInputs.allItems).toEqual(items) // Direct array, not stringified
      context.loopItems.delete('loop-1_items')
      expect(() => resolver.resolveInputs(functionBlock, context)).toThrow(
        'Evaluated items not found for loop loop-1'
      )
    })
  })

  describe('parallel references', () => {
    it('should resolve parallel references when block is inside a parallel', () => {
      const workflow: SerializedWorkflow = {
        version: '1.0',
        blocks: [
          {
            id: 'parallel-1',
            position: { x: 0, y: 0 },
            config: { tool: BlockType.PARALLEL, params: {} },
            inputs: {},
            outputs: {},
            metadata: { id: BlockType.PARALLEL, name: 'Parallel 1' },
            enabled: true,
          },
          {
            id: 'function-1',
            position: { x: 0, y: 0 },
            config: {
              tool: BlockType.FUNCTION,
              params: { code: '<parallel.currentItem>', allItems: '<parallel.items>' },
            },
            inputs: { code: 'string', allItems: 'array' },
            outputs: {},
            metadata: { id: BlockType.FUNCTION, name: 'Function 1' },
            enabled: true,
          },
        ],
        connections: [],
        loops: {},
        parallels: {
          'parallel-1': {
            id: 'parallel-1',
            nodes: ['function-1'],
            parallelType: 'collection',
            distribution: ['item1', 'item2'],
          },
        },
      }

      const resolver = createInputResolver(workflow)
      const context: ExecutionContext = {
        workflowId: 'test',
        workspaceId: 'test-workspace-id',
        blockStates: new Map(),
        blockLogs: [],
        metadata: { duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map([['parallel-1', 0]]),
        loopItems: new Map([
          ['parallel-1_iteration_0', ['test-item']],
          ['parallel-1_items', ['test-item', 'other-item']],
        ]),
        completedLoops: new Set(),
        executedBlocks: new Set(),
        activeExecutionPath: new Set(['function-1']),
        workflow,
        currentVirtualBlockId: 'function-1_parallel_parallel-1_iteration_0',
        parallelBlockMapping: new Map([
          [
            'function-1_parallel_parallel-1_iteration_0',
            {
              originalBlockId: 'function-1',
              parallelId: 'parallel-1',
              iterationIndex: 0,
            },
          ],
        ]),
      }

      const block = workflow.blocks[1]
      const result = resolver.resolveInputs(block, context)

      expect(result.code).toEqual(['test-item'])
      expect(result.allItems).toEqual(['test-item', 'other-item'])
      context.loopItems.delete('parallel-1_items')
      expect(() => resolver.resolveInputs(block, context)).toThrow(
        'Evaluated items not found for parallel parallel-1'
      )
    })

    it('should resolve parallel references by block name when multiple parallels exist', () => {
      const workflow: SerializedWorkflow = {
        version: '1.0',
        blocks: [
          {
            id: 'parallel-1',
            position: { x: 0, y: 0 },
            config: { tool: BlockType.PARALLEL, params: {} },
            inputs: {},
            outputs: {},
            metadata: { id: BlockType.PARALLEL, name: 'Parallel 1' },
            enabled: true,
          },
          {
            id: 'parallel-2',
            position: { x: 0, y: 0 },
            config: { tool: BlockType.PARALLEL, params: {} },
            inputs: {},
            outputs: {},
            metadata: { id: BlockType.PARALLEL, name: 'Parallel 2' },
            enabled: true,
          },
          {
            id: 'function-1',
            position: { x: 0, y: 0 },
            config: { tool: BlockType.FUNCTION, params: { code: '<Parallel1.results>' } },
            inputs: {},
            outputs: {},
            metadata: { id: BlockType.FUNCTION, name: 'Function 1' },
            enabled: true,
          },
        ],
        connections: [],
        loops: {},
        parallels: {
          'parallel-1': {
            id: 'parallel-1',
            nodes: [],
          },
          'parallel-2': {
            id: 'parallel-2',
            nodes: [],
          },
        },
      }

      // Create accessibility map
      const accessibilityMap = new Map<string, Set<string>>()
      const allBlockIds = workflow.blocks.map((b) => b.id)
      const testBlockIds = ['test-block', 'function-1']
      const allIds = [...allBlockIds, ...testBlockIds]

      workflow.blocks.forEach((block) => {
        const accessibleBlocks = new Set(allIds)
        accessibilityMap.set(block.id, accessibleBlocks)
      })

      // Set up accessibility for test blocks
      testBlockIds.forEach((testId) => {
        const accessibleBlocks = new Set(allIds)
        accessibilityMap.set(testId, accessibleBlocks)
      })

      const resolver = new InputResolver(workflow, {}, {}, accessibilityMap)
      const context: ExecutionContext = {
        workflowId: 'test',
        workspaceId: 'test-workspace-id',
        blockStates: new Map([
          [
            'parallel-1',
            {
              output: { results: ['result1', 'result2'] },
              executed: true,
              executionTime: 0,
            },
          ],
          [
            'parallel-2',
            {
              output: { results: ['result3', 'result4'] },
              executed: true,
              executionTime: 0,
            },
          ],
        ]),
        blockLogs: [],
        metadata: { duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map(),
        loopItems: new Map(),
        completedLoops: new Set(),
        executedBlocks: new Set(),
        activeExecutionPath: new Set(['parallel-1', 'parallel-2', 'function-1']),
        workflow,
      }

      const block = workflow.blocks[2]
      const result = resolver.resolveInputs(block, context)

      // Should resolve to Parallel 1's results
      expect(result.code).toBe('["result1","result2"]')
    })

    it('should resolve parallel references by block ID when needed', () => {
      const workflow: SerializedWorkflow = {
        version: '1.0',
        blocks: [
          {
            id: 'parallel-1',
            position: { x: 0, y: 0 },
            config: { tool: BlockType.PARALLEL, params: {} },
            inputs: {},
            outputs: {},
            metadata: { id: BlockType.PARALLEL, name: 'Parallel 1' },
            enabled: true,
          },
          {
            id: 'function-1',
            position: { x: 0, y: 0 },
            config: { tool: BlockType.FUNCTION, params: { code: '<parallel-1.results>' } },
            inputs: {},
            outputs: {},
            metadata: { id: BlockType.FUNCTION, name: 'Function 1' },
            enabled: true,
          },
        ],
        connections: [],
        loops: {},
        parallels: {
          'parallel-1': {
            id: 'parallel-1',
            nodes: [],
          },
        },
      }

      // Create accessibility map for second test
      const accessibilityMap = new Map<string, Set<string>>()
      const allBlockIds = workflow.blocks.map((b) => b.id)
      const testBlockIds = ['test-block', 'function-1']
      const allIds = [...allBlockIds, ...testBlockIds]

      workflow.blocks.forEach((block) => {
        const accessibleBlocks = new Set(allIds)
        accessibilityMap.set(block.id, accessibleBlocks)
      })

      // Set up accessibility for test blocks
      testBlockIds.forEach((testId) => {
        const accessibleBlocks = new Set(allIds)
        accessibilityMap.set(testId, accessibleBlocks)
      })

      const resolver = new InputResolver(workflow, {}, {}, accessibilityMap)
      const context: ExecutionContext = {
        workflowId: 'test',
        workspaceId: 'test-workspace-id',
        blockStates: new Map([
          [
            'parallel-1',
            {
              output: { results: ['result1', 'result2'] },
              executed: true,
              executionTime: 0,
            },
          ],
        ]),
        blockLogs: [],
        metadata: { duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map(),
        loopItems: new Map(),
        completedLoops: new Set(),
        executedBlocks: new Set(),
        activeExecutionPath: new Set(['parallel-1', 'function-1']),
        workflow,
      }

      const block = workflow.blocks[1]
      const result = resolver.resolveInputs(block, context)

      // Should successfully resolve the reference using block ID
      expect(result.code).toBe('["result1","result2"]')
    })
  })

  describe('Connection-Based Reference Validation', () => {
    let workflowWithConnections: SerializedWorkflow
    let connectionResolver: InputResolver
    let contextWithConnections: ExecutionContext

    beforeEach(() => {
      // Create a workflow with specific connections: Agent -> Function -> Response
      workflowWithConnections = {
        version: '1.0',
        blocks: [
          {
            id: 'trigger-1',
            metadata: { id: 'input_trigger', name: 'Start' },
            position: { x: 0, y: 0 },
            config: { tool: 'input_trigger', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'agent-1',
            metadata: { id: BlockType.AGENT, name: 'Agent Block' },
            position: { x: 100, y: 100 },
            config: { tool: BlockType.AGENT, params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'function-1',
            metadata: { id: BlockType.FUNCTION, name: 'Function Block' },
            position: { x: 200, y: 200 },
            config: { tool: BlockType.FUNCTION, params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'isolated-block',
            metadata: { id: BlockType.AGENT, name: 'Isolated Block' },
            position: { x: 300, y: 300 },
            config: { tool: BlockType.AGENT, params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
        ],
        connections: [
          { source: 'trigger-1', target: 'agent-1' },
          { source: 'agent-1', target: 'function-1' },
          // Note: isolated-block has no connections
        ],
        loops: {},
      }

      // Create accessibility map based on connections
      const accessibleBlocksMap = new Map<string, Set<string>>()
      const testBlockIds = ['test-block', 'test-block-2', 'test-response-block', 'generic-block']

      workflowWithConnections.blocks.forEach((block) => {
        const accessibleBlocks = new Set<string>()
        // Add directly connected blocks (sources that connect to this block)
        workflowWithConnections.connections.forEach((conn) => {
          if (conn.target === block.id) {
            accessibleBlocks.add(conn.source)
          }
        })
        // Always allow trigger block access
        const triggerBlock = workflowWithConnections.blocks.find(
          (b) => b.metadata?.id === 'input_trigger'
        )
        if (triggerBlock) {
          accessibleBlocks.add(triggerBlock.id)
        }
        accessibleBlocksMap.set(block.id, accessibleBlocks)
      })

      // Set up accessibility for test blocks - they should only reference specific connected blocks
      // For "test-block" - it should have connection from function-1, so it can reference function-1 and start
      workflowWithConnections.connections.push({ source: 'function-1', target: 'test-block' })

      testBlockIds.forEach((testId) => {
        const accessibleBlocks = new Set<string>()
        // Add directly connected blocks (sources that connect to this test block)
        workflowWithConnections.connections.forEach((conn) => {
          if (conn.target === testId) {
            accessibleBlocks.add(conn.source)
          }
        })
        // Always allow trigger block access
        const triggerBlock = workflowWithConnections.blocks.find(
          (b) => b.metadata?.id === 'input_trigger'
        )
        if (triggerBlock) {
          accessibleBlocks.add(triggerBlock.id)
        }
        accessibleBlocksMap.set(testId, accessibleBlocks)
      })

      connectionResolver = new InputResolver(workflowWithConnections, {}, {}, accessibleBlocksMap)
      contextWithConnections = {
        workflowId: 'test-workflow',
        workspaceId: 'test-workspace-id',
        triggerBlockId: 'trigger-1',
        blockStates: new Map([
          ['trigger-1', { output: { input: 'Hello World' }, executed: true, executionTime: 0 }],
          ['agent-1', { output: { content: 'Agent response' }, executed: true, executionTime: 0 }],
          [
            'function-1',
            { output: { result: 'Function result' }, executed: true, executionTime: 0 },
          ],
          [
            'isolated-block',
            { output: { content: 'Isolated content' }, executed: true, executionTime: 0 },
          ],
        ]),
        blockLogs: [],
        metadata: { duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map(),
        loopItems: new Map(),
        completedLoops: new Set(),
        executedBlocks: new Set(),
        activeExecutionPath: new Set(['trigger-1', 'agent-1', 'function-1', 'isolated-block']),
        workflow: workflowWithConnections,
      }
    })

    it('should allow references to directly connected blocks', () => {
      const functionBlock = workflowWithConnections.blocks[2] // function-1
      const testBlock: SerializedBlock = {
        ...functionBlock,
        config: {
          tool: BlockType.FUNCTION,
          params: {
            code: 'return <agent-1.content>', // function-1 can reference agent-1 (connected)
          },
        },
      }

      const result = connectionResolver.resolveInputs(testBlock, contextWithConnections)
      expect(result.code).toBe('return "Agent response"')
    })

    it('should leave references to unconnected blocks as strings', () => {
      // Create a new block that is added to the workflow but not connected to isolated-block
      workflowWithConnections.blocks.push({
        id: 'test-block',
        metadata: { id: BlockType.FUNCTION, name: 'Test Block' },
        position: { x: 500, y: 500 },
        config: { tool: BlockType.FUNCTION, params: {} },
        inputs: {},
        outputs: {},
        enabled: true,
      })

      // Add a connection so test-block can reference agent-1 but not isolated-block
      workflowWithConnections.connections.push({ source: 'agent-1', target: 'test-block' })

      // Update the accessibility map for test-block to include the new connection
      const testBlockAccessible = new Set<string>()
      workflowWithConnections.connections.forEach((conn) => {
        if (conn.target === 'test-block') {
          testBlockAccessible.add(conn.source)
        }
      })
      // Always allow trigger block access
      const triggerBlock = workflowWithConnections.blocks.find(
        (b) => b.metadata?.id === 'input_trigger'
      )
      if (triggerBlock) {
        testBlockAccessible.add(triggerBlock.id)
      }
      connectionResolver.accessibleBlocksMap?.set('test-block', testBlockAccessible)

      const testBlock: SerializedBlock = {
        id: 'test-block',
        metadata: { id: BlockType.FUNCTION, name: 'Test Block' },
        position: { x: 500, y: 500 },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            code: 'return <isolated-block.content>', // test-block cannot reference isolated-block (not connected)
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      // Should not throw - inaccessible references remain as strings
      const result = connectionResolver.resolveInputs(testBlock, contextWithConnections)
      expect(result.code).toBe('return <isolated-block.content>') // Reference remains as-is
    })

    it('should always allow references to trigger block', () => {
      const functionBlock = workflowWithConnections.blocks[2] // function-1
      const testBlock: SerializedBlock = {
        ...functionBlock,
        config: {
          tool: BlockType.FUNCTION,
          params: {
            code: 'return <start.input>', // Any block can reference start
          },
        },
      }

      const result = connectionResolver.resolveInputs(testBlock, contextWithConnections)
      expect(result.code).toBe('return "Hello World"') // Should be quoted for function blocks
    })

    it('resolves start references from the runtime trigger block', () => {
      const workflow: SerializedWorkflow = {
        ...workflowWithConnections,
        blocks: [
          ...workflowWithConnections.blocks,
          {
            id: 'schedule-trigger',
            metadata: { id: 'schedule', name: 'Schedule', category: 'triggers' },
            position: { x: 0, y: 0 },
            config: { tool: 'schedule', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
        ],
      }
      const resolver = createInputResolver(workflow)
      const context = {
        ...contextWithConnections,
        workflow,
        triggerBlockId: 'schedule-trigger',
        blockStates: new Map([
          ...contextWithConnections.blockStates,
          ['trigger-1', { output: { symbol: 'WRONG' }, executed: true, executionTime: 0 }],
          ['schedule-trigger', { output: { symbol: 'AAPL' }, executed: true, executionTime: 0 }],
        ]),
      }

      const result = resolver.resolveBlockReferences(
        'return <start.symbol>',
        context,
        workflow.blocks.find((block) => block.id === 'function-1')!
      )

      expect(result).toBe('return "AAPL"')
    })

    it.each(['start', 'trigger-1', 'variable'])(
      'preserves native Response values in both modes for <%s.*>',
      async (source) => {
        const output = {
          symbol: 'AAPL',
          input: 'Say "go"\\next\n$&',
          quantity: 0,
          total: 123.5,
          active: false,
          nullable: null,
          accountId: '123',
          booleanText: 'true',
          nullText: 'null',
          arrayText: '[1,2]',
          objectText: '{"id":1}',
          details: { cash: 0, accountId: '123' },
          positions: [{ quantity: 0, accountId: '123' }, null],
          files: [
            {
              id: '123',
              name: 'report.txt',
              type: 'text/plain',
              url: '/report.txt',
              size: 0,
              key: '123',
              uploadedAt: '2026-10-19T00:00:00.000Z',
              expiresAt: '2026-10-20T00:00:00.000Z',
            },
          ],
          listingIdentity: {
            listing_id: '123',
            base_id: '',
            quote_id: '',
            listing_type: 'default',
          },
        }
        contextWithConnections.blockStates.get('trigger-1')!.output = {
          ...output,
          responseStatus: '201',
        }
        if (source === 'variable') {
          connectionResolver = createInputResolver(
            workflowWithConnections,
            {},
            Object.fromEntries(
              Object.entries({ ...output, responseStatus: '201' }).map(([name, value]) => [
                name,
                {
                  name,
                  value,
                  type:
                    typeof value === 'string'
                      ? 'plain'
                      : Array.isArray(value)
                        ? 'array'
                        : typeof value,
                },
              ])
            )
          )
        }
        const builderData: Parameters<
          typeof ResponseBlockHandler.convertBuilderDataToJsonString
        >[0] = [
          ...Object.keys(output).map((name) => ({
            id: name,
            name,
            type: 'string' as const,
            value: `<${source}.${name}>`,
          })),
          {
            id: 'greeting',
            name: 'greeting',
            type: 'string',
            value: `Say "<${source}.input>" for <${source}.symbol>`,
          },
          { id: 'nativeFiles', name: 'nativeFiles', type: 'files', value: output.files },
        ]
        expect(ResponseBlockHandler.convertBuilderDataToJsonString(builderData)).toBeUndefined()
        const data = `{
          ${Object.keys(output)
            .map((name) => `"${name}": <${source}.${name}>`)
            .join(',')},
          "nativeFiles": ${JSON.stringify(output.files)},
          "greeting": ${JSON.stringify(`Say "<${source}.input>" for <${source}.symbol>`)}
        }`
        for (const dataMode of ['structured', 'json']) {
          const block: SerializedBlock = {
            ...workflowWithConnections.blocks[2],
            id: 'test-response-block',
            metadata: { id: BlockType.RESPONSE },
            config: {
              tool: BlockType.RESPONSE,
              params: {
                dataMode,
                builderData,
                data,
                status: `<${source}.responseStatus>`,
                headers: [{ id: 'symbol', cells: { Key: 'X-Symbol', Value: `<${source}.input>` } }],
              },
            },
          }
          vi.mocked(getBlock).mockReturnValueOnce(ResponseBlock)
          const inputs = connectionResolver.resolveInputs(block, contextWithConnections)
          expect((await new ResponseBlockHandler().execute(block, inputs)).response).toMatchObject({
            status: 201,
            data: {
              ...output,
              nativeFiles: output.files,
              greeting: `Say "${output.input}" for ${output.symbol}`,
            },
            headers: { 'X-Symbol': output.input },
          })
        }
      }
    )

    it.each([
      { averagePrice: undefined, expected: {} },
      { averagePrice: null, expected: {} },
      { averagePrice: '', expected: {} },
      { averagePrice: '   ', expected: {} },
      { averagePrice: 0, expected: { price: 0 } },
      { averagePrice: '0', expected: { price: 0 } },
      { averagePrice: 12.5, expected: { price: 12.5 } },
    ])(
      'preserves absent portfolio prices without inventing zero: $averagePrice',
      async ({ averagePrice, expected }) => {
        contextWithConnections.blockStates.get('trigger-1')!.output = {
          portfolioDetail: { positions: [{ averagePrice, quantity: 0 }] },
        }
        const block: SerializedBlock = {
          ...workflowWithConnections.blocks[2],
          id: 'test-response-block',
          metadata: { id: BlockType.RESPONSE },
          config: {
            tool: BlockType.RESPONSE,
            params: {
              dataMode: 'structured',
              builderData: [
                {
                  id: 'price',
                  name: 'price',
                  type: 'number',
                  value: '<start.portfolioDetail.positions[0].averagePrice>',
                },
                {
                  id: 'quantity',
                  name: 'quantity',
                  type: 'number',
                  value: '<start.portfolioDetail.positions[0].quantity>',
                },
                ...(
                  ['boolean', 'object', 'array', 'files', LISTING_IDENTITY_VALUE_TYPE] as const
                ).map((type) => ({
                  id: type,
                  name: type,
                  type,
                  value: '<start.portfolioDetail.positions[0].missing>',
                })),
              ],
            },
          },
        }
        vi.mocked(getBlock).mockReturnValueOnce(ResponseBlock)
        const inputs = connectionResolver.resolveInputs(block, contextWithConnections)
        const { response } = await new ResponseBlockHandler().execute(block, inputs)
        expect(response.status).toBe(200)
        expect(response.data).toStrictEqual({ quantity: 0, ...expected })
      }
    )

    it.each(['start', 'trigger-1'])(
      'formats Builder object and array JSON using the same context as Editor for <%s.*>',
      async (source) => {
        const output = {
          symbol: `A"\\B\n$&<${source}.quantity>`,
          quantity: 0,
          accountId: '123',
          positions: [{ type: 'number', value: '123' }, null],
        }
        contextWithConnections.blockStates.get('trigger-1')!.output = output
        const details = `{"symbol": <${source}.symbol>, "quantity": <${source}.quantity>, "quoted": "<${source}.quantity>", "accountId": <${source}.accountId>, "greeting": "Hello <${source}.symbol>!"}`
        const positions = `[<${source}.positions>, {"symbol": <${source}.symbol>}, null]`
        const block: SerializedBlock = {
          ...workflowWithConnections.blocks[2],
          id: 'test-response-block',
          metadata: { id: BlockType.RESPONSE },
          config: {
            tool: BlockType.RESPONSE,
            params: {
              dataMode: 'structured',
              builderData: [
                { id: 'details', name: 'details', type: 'object', value: details },
                { id: 'positions', name: 'positions', type: 'array', value: positions },
                { id: 'native', name: 'native', type: 'array', value: `<${source}.positions>` },
              ],
            },
          },
        }
        const expected = {
          details: {
            symbol: output.symbol,
            quantity: 0,
            quoted: '0',
            accountId: '123',
            greeting: `Hello ${output.symbol}!`,
          },
          positions: [output.positions, { symbol: output.symbol }, null],
          native: output.positions,
        }
        for (const params of [
          block.config.params,
          {
            dataMode: 'json',
            data: `{"details": ${details}, "positions": ${positions}, "native": <${source}.positions>}`,
          },
        ]) {
          block.config.params = params
          vi.mocked(getBlock).mockReturnValueOnce(ResponseBlock)
          const inputs = connectionResolver.resolveInputs(block, contextWithConnections)
          const { response } = await new ResponseBlockHandler().execute(block, inputs)
          expect(response.status).toBe(200)
          expect(response.data).toStrictEqual(expected)
        }
      }
    )

    it.each([
      { text: '{{UPSTREAM_DATA}}', records: [{ type: 'number', value: '123' }] },
      '{{SECRET}}',
      '{{UPSTREAM_DATA}}',
      'prefix {{SECRET}} / {{SECRET}} / {{EMPTY_VALUE}} / {{UPSTREAM_DATA}}',
    ])('preserves native Builder data: %j', async (payload) => {
      connectionResolver = createInputResolver(workflowWithConnections, {
        SECRET: 'must-stay-private',
        EMPTY_VALUE: '',
      })
      contextWithConnections.blockStates.get('trigger-1')!.output = { payload }
      const block: SerializedBlock = {
        ...workflowWithConnections.blocks[2],
        id: 'test-response-block',
        metadata: { id: BlockType.RESPONSE },
        config: {
          tool: BlockType.RESPONSE,
          params: {
            dataMode: 'structured',
            builderData: [
              { id: 'payload', name: 'payload', type: 'string', value: '<start.payload>' },
            ],
          },
        },
      }
      vi.mocked(getBlock).mockReturnValueOnce(ResponseBlock)
      const { response } = await new ResponseBlockHandler().execute(
        block,
        connectionResolver.resolveInputs(block, contextWithConnections)
      )
      expect(response.status).toBe(200)
      expect(response.data).toStrictEqual({ payload })
    })

    it('should properly format start.input when resolved directly via resolveBlockReferences', () => {
      // Test that start.input gets proper formatting for different block types
      const functionBlock: SerializedBlock = {
        id: 'test-function',
        metadata: { id: BlockType.FUNCTION, name: 'Test Function' },
        position: { x: 100, y: 100 },
        config: { tool: BlockType.FUNCTION, params: {} },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const conditionBlock: SerializedBlock = {
        id: 'test-condition',
        metadata: { id: BlockType.CONDITION, name: 'Test Condition' },
        position: { x: 200, y: 100 },
        config: { tool: BlockType.CONDITION, params: {} },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      // Test function block - should quote strings
      const functionResult = connectionResolver.resolveBlockReferences(
        'return <start.input>',
        contextWithConnections,
        functionBlock
      )
      expect(functionResult).toBe('return "Hello World"')

      // Test condition block - should quote strings
      const conditionResult = connectionResolver.resolveBlockReferences(
        '<start.input> === "test"',
        contextWithConnections,
        conditionBlock
      )
      expect(conditionResult).toBe('"Hello World" === "test"')

      // Test other block types - should use raw string
      const otherBlock: SerializedBlock = {
        id: 'test-other',
        metadata: { id: 'other', name: 'Other Block' },
        position: { x: 300, y: 100 },
        config: { tool: 'other', params: {} },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const otherResult = connectionResolver.resolveBlockReferences(
        'content: <start.input>',
        contextWithConnections,
        otherBlock
      )
      expect(otherResult).toBe('content: Hello World')
    })

    it('should not throw for unconnected blocks and leave references as strings', () => {
      // Create a test block in the workflow first
      workflowWithConnections.blocks.push({
        id: 'test-block-2',
        metadata: { id: BlockType.FUNCTION, name: 'Test Block 2' },
        position: { x: 600, y: 600 },
        config: { tool: BlockType.FUNCTION, params: {} },
        inputs: {},
        outputs: {},
        enabled: true,
      })

      // Add a connection so test-block-2 can reference agent-1
      workflowWithConnections.connections.push({ source: 'agent-1', target: 'test-block-2' })

      // Update the accessibility map for test-block-2 to include the new connection
      const testBlock2Accessible = new Set<string>()
      workflowWithConnections.connections.forEach((conn) => {
        if (conn.target === 'test-block-2') {
          testBlock2Accessible.add(conn.source)
        }
      })
      // Always allow trigger block access
      const triggerBlock = workflowWithConnections.blocks.find(
        (b) => b.metadata?.id === 'input_trigger'
      )
      if (triggerBlock) {
        testBlock2Accessible.add(triggerBlock.id)
      }
      connectionResolver.accessibleBlocksMap?.set('test-block-2', testBlock2Accessible)

      const testBlock: SerializedBlock = {
        id: 'test-block-2',
        metadata: { id: BlockType.FUNCTION, name: 'Test Block 2' },
        position: { x: 600, y: 600 },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            code: 'return <nonexistent.value>',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      // Should not throw - references to nonexistent blocks remain as strings
      const result = connectionResolver.resolveInputs(testBlock, contextWithConnections)
      expect(result.code).toBe('return <nonexistent.value>') // Reference remains as-is
    })

    it('should work with block names and normalized names', () => {
      const functionBlock = workflowWithConnections.blocks[2] // function-1
      const testBlock: SerializedBlock = {
        ...functionBlock,
        inputs: { nameRef: 'string', normalizedRef: 'string', idRef: 'string' },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            nameRef: '<Agent Block.content>', // Reference by actual name
            normalizedRef: '<agentblock.content>', // Reference by normalized name
            idRef: '<agent-1.content>', // Reference by ID
          },
        },
      }

      const result = connectionResolver.resolveInputs(testBlock, contextWithConnections)
      expect(result.nameRef).toBe('"Agent response"') // Should be quoted for function blocks
      expect(result.normalizedRef).toBe('"Agent response"') // Should be quoted for function blocks
      expect(result.idRef).toBe('"Agent response"') // Should be quoted for function blocks
    })

    it('should handle complex connection graphs', () => {
      // Add a new block connected to function-1
      const extendedWorkflow = {
        ...workflowWithConnections,
        blocks: [
          ...workflowWithConnections.blocks,
          {
            id: 'response-1',
            metadata: { id: BlockType.RESPONSE, name: 'Response Block' },
            position: { x: 400, y: 400 },
            config: { tool: BlockType.RESPONSE, params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
        ],
        connections: [
          ...workflowWithConnections.connections,
          { source: 'function-1', target: 'response-1' },
        ],
      }

      // Create accessibility map for extended workflow
      const extendedAccessibilityMap = new Map<string, Set<string>>()
      const extendedTestBlockIds = [
        'test-response-block',
        'test-block',
        'test-block-2',
        'generic-block',
      ]

      extendedWorkflow.blocks.forEach((block) => {
        const accessibleBlocks = new Set<string>()
        // Add directly connected blocks (sources that connect to this block)
        extendedWorkflow.connections.forEach((conn) => {
          if (conn.target === block.id) {
            accessibleBlocks.add(conn.source)
          }
        })
        // Always allow trigger block access
        const triggerBlock = extendedWorkflow.blocks.find((b) => b.metadata?.id === 'input_trigger')
        if (triggerBlock) {
          accessibleBlocks.add(triggerBlock.id)
        }
        extendedAccessibilityMap.set(block.id, accessibleBlocks)
      })

      // Set up accessibility for test blocks
      extendedTestBlockIds.forEach((testId) => {
        const accessibleBlocks = new Set<string>()
        // Add directly connected blocks
        extendedWorkflow.connections.forEach((conn) => {
          if (conn.target === testId) {
            accessibleBlocks.add(conn.source)
          }
        })
        // Always allow trigger block access
        const triggerBlock = extendedWorkflow.blocks.find((b) => b.metadata?.id === 'input_trigger')
        if (triggerBlock) {
          accessibleBlocks.add(triggerBlock.id)
        }
        extendedAccessibilityMap.set(testId, accessibleBlocks)
      })

      const extendedResolver = new InputResolver(extendedWorkflow, {}, {}, extendedAccessibilityMap)
      const responseBlock = extendedWorkflow.blocks[4] // response-1
      const testBlock: SerializedBlock = {
        ...responseBlock,
        config: {
          tool: BlockType.RESPONSE,
          params: {
            canReferenceFunction: '<function-1.result>', // Can reference directly connected function-1
            cannotReferenceAgent: '<agent-1.content>', // Cannot reference agent-1 (not directly connected)
          },
        },
      }

      const extendedContext = {
        ...contextWithConnections,
        workflow: extendedWorkflow,
        blockStates: new Map([
          ...contextWithConnections.blockStates,
          [
            'response-1',
            { output: { message: 'Final response' }, executed: true, executionTime: 0 },
          ],
        ]),
      }

      // Should work for direct connection
      expect(() => {
        const block1 = {
          ...testBlock,
          config: { tool: BlockType.RESPONSE, params: { test: '<function-1.result>' } },
        }
        extendedResolver.resolveInputs(block1, extendedContext)
      }).not.toThrow()

      // Should not fail for indirect connection - reference remains as string
      expect(() => {
        // Add the response block to the workflow so it can be validated properly
        extendedWorkflow.blocks.push({
          id: 'test-response-block',
          metadata: { id: BlockType.RESPONSE, name: 'Test Response Block' },
          position: { x: 500, y: 500 },
          config: { tool: BlockType.RESPONSE, params: {} },
          inputs: {},
          outputs: {},
          enabled: true,
        })
        extendedWorkflow.connections.push({ source: 'function-1', target: 'test-response-block' })

        const block2 = {
          id: 'test-response-block',
          metadata: { id: BlockType.RESPONSE, name: 'Test Response Block' },
          position: { x: 500, y: 500 },
          config: { tool: BlockType.RESPONSE, params: { test: '<agent-1.content>' } },
          inputs: { test: 'string' as const },
          outputs: {},
          enabled: true,
        }
        const result = extendedResolver.resolveInputs(block2, extendedContext)
        expect(result.test).toBe('<agent-1.content>') // Reference remains as-is since agent-1 is not accessible
      }).not.toThrow()
    })

    it('should handle blocks in same loop referencing each other', () => {
      const loopWorkflow: SerializedWorkflow = {
        version: '1.0',
        blocks: [
          {
            id: 'trigger-1',
            metadata: { id: 'input_trigger', name: 'Start' },
            position: { x: 0, y: 0 },
            config: { tool: 'input_trigger', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'loop-1',
            metadata: { id: BlockType.LOOP, name: 'Loop' },
            position: { x: 100, y: 100 },
            config: { tool: '', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'function-1',
            metadata: { id: BlockType.FUNCTION, name: 'Function 1' },
            position: { x: 200, y: 200 },
            config: { tool: BlockType.FUNCTION, params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'function-2',
            metadata: { id: BlockType.FUNCTION, name: 'Function 2' },
            position: { x: 300, y: 300 },
            config: { tool: BlockType.FUNCTION, params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
        ],
        connections: [{ source: 'trigger-1', target: 'loop-1' }],
        loops: {
          'loop-1': {
            id: 'loop-1',
            nodes: ['function-1', 'function-2'], // Both functions in same loop
            iterations: 3,
            loopType: 'for',
          },
        },
      }

      // Create accessibility map for loop workflow
      const loopAccessibilityMap = new Map<string, Set<string>>()
      const loopTestBlockIds = ['test-block', 'test-block-2', 'generic-block']

      loopWorkflow.blocks.forEach((block) => {
        const accessibleBlocks = new Set<string>()
        // Add directly connected blocks
        loopWorkflow.connections.forEach((conn) => {
          if (conn.target === block.id) {
            accessibleBlocks.add(conn.source)
          }
        })
        // Always allow trigger block access
        const triggerBlock = loopWorkflow.blocks.find((b) => b.metadata?.id === 'input_trigger')
        if (triggerBlock) {
          accessibleBlocks.add(triggerBlock.id)
        }
        // Allow blocks in same loop to reference each other
        const blockLoop = Object.values(loopWorkflow.loops || {}).find((loop) =>
          loop.nodes.includes(block.id)
        )
        if (blockLoop) {
          blockLoop.nodes.forEach((nodeId) => accessibleBlocks.add(nodeId))
        }
        loopAccessibilityMap.set(block.id, accessibleBlocks)
      })

      // Set up accessibility for test blocks
      loopTestBlockIds.forEach((testId) => {
        const accessibleBlocks = new Set<string>()
        // Add directly connected blocks
        loopWorkflow.connections.forEach((conn) => {
          if (conn.target === testId) {
            accessibleBlocks.add(conn.source)
          }
        })
        loopAccessibilityMap.set(testId, accessibleBlocks)
      })

      const loopResolver = new InputResolver(loopWorkflow, {}, {}, loopAccessibilityMap)
      const testBlock: SerializedBlock = {
        ...loopWorkflow.blocks[2],
        config: {
          tool: BlockType.FUNCTION,
          params: {
            code: 'return <function-2.result>', // function-1 can reference function-2 (same loop)
          },
        },
      }

      const loopContext = {
        ...contextWithConnections,
        workflow: loopWorkflow,
        blockStates: new Map([
          ['trigger-1', { output: { input: 'Hello' }, executed: true, executionTime: 0 }],
          ['function-1', { output: { result: 'Result 1' }, executed: true, executionTime: 0 }],
          ['function-2', { output: { result: 'Result 2' }, executed: true, executionTime: 0 }],
        ]),
      }

      expect(() => loopResolver.resolveInputs(testBlock, loopContext)).not.toThrow()
    })
  })

  describe('Conditional Input Filtering', () => {
    const mockGetBlock = getBlock as ReturnType<typeof vi.fn>

    afterEach(() => {
      mockGetBlock.mockReset()
      useModelRegistry.setState({ providers: [] })
    })

    it.each(['<variable.stringVar>', '{{MODEL}}', '<start.model>'])(
      'validates the selected level after resolving %s',
      (model) => {
        mockGetBlock.mockReturnValue(AgentBlock)
        const run = (id: string, fields: Record<string, unknown>) => {
          mockWorkflowVars.stringVar.value = id
          mockEnvironmentVars.MODEL = id
          mockContext.blockStates.get('trigger-block').output.model = id
          return resolver.resolveInputs(
            {
              ...sampleWorkflow.blocks[1],
              metadata: { id: BlockType.AGENT },
              config: { tool: BlockType.AGENT, params: { ...fields, model } },
            },
            mockContext,
            getNativeModel
          )
        }
        const id = 'google/gemini-2.5-flash'
        expect(run(id, { reasoningEffort: 'low' })).toEqual({ model: id, reasoningEffort: 'low' })
        expect(() => run('openai/gpt-4.1', { reasoningEffort: 'low' })).toThrow(/unsupported/)
        expect(() => run('openai/gpt-5', { reasoningEffort: 'max' })).toThrow(/unsupported/)
        expect(run(id, {})).toEqual({ model: id })
        expect(() => run(id, { reasoningEffort: 'default' })).toThrow(/unsupported/)
        expect(run('openai/gpt-4.1', {})).toEqual({ model: 'openai/gpt-4.1' })
        expect(run('unknown/model', {})).toEqual({ model: 'unknown/model' })
        mockContext.blockStates.get('trigger-block').output.level = 'high'
        expect(run(id, { reasoningEffort: '<start.level>' })).toEqual({
          model: id,
          reasoningEffort: 'high',
        })
        mockContext.blockStates.get('trigger-block').output.level = 'medium'
        expect(() => run('deepseek/deepseek-v4-pro', { reasoningEffort: 'medium' })).toThrow(
          /unsupported/
        )
        expect(() => run('deepseek/deepseek-v4-pro', { reasoningEffort: '<start.level>' })).toThrow(
          /unsupported/
        )
        expect(() => run('openai/gpt-4.1', { reasoningEffort: '<start.level>' })).toThrow(
          /unsupported/
        )
      }
    )

    it.each(['openai/gpt-5', '<variable.stringVar>', '{{MODEL}}', '<start.model>'])(
      'resolves model reference %s before applying native capability metadata',
      async (model) => {
        useModelRegistry.setState({ providers: [] })
        mockGetBlock.mockReturnValue(AgentBlock)
        mockWorkflowVars.stringVar.value = 'openai/gpt-5'
        mockEnvironmentVars.MODEL = 'openai/gpt-5'
        mockContext.blockStates.get('trigger-block').output.model = 'openai/gpt-5'
        const responseFormat = '{"schema":{"type":"object","properties":{}}}'
        const block = {
          ...sampleWorkflow.blocks[1],
          metadata: { id: BlockType.AGENT },
          config: {
            tool: BlockType.AGENT,
            params: {
              model,
              responseFormat,
              maxTokens: '<disabled-block.result>',
              reasoningEffort: 'high',
            },
          },
        }
        expect(resolver.resolveInputs(block, mockContext, getNativeModel)).toEqual({
          model: 'openai/gpt-5',
          responseFormat: JSON.parse(responseFormat),
          reasoningEffort: 'high',
        })
      }
    )

    it.each(['groq/llama-3.3-70b-versatile', '<variable.stringVar>', '{{MODEL}}', '<start.model>'])(
      'excludes unsupported structured output after resolving %s',
      async (model) => {
        useModelRegistry.setState({ providers: [] })
        mockGetBlock.mockReturnValue(AgentBlock)
        mockWorkflowVars.stringVar.value = 'groq/llama-3.3-70b-versatile'
        mockEnvironmentVars.MODEL = 'groq/llama-3.3-70b-versatile'
        mockContext.blockStates.get('trigger-block').output.model = 'groq/llama-3.3-70b-versatile'
        expect(
          resolver.resolveInputs(
            {
              ...sampleWorkflow.blocks[1],
              metadata: { id: BlockType.AGENT },
              config: {
                tool: BlockType.AGENT,
                params: { model, responseFormat: '<disabled-block.result>' },
              },
            },
            mockContext,
            getNativeModel
          )
        ).toEqual({ model: 'groq/llama-3.3-70b-versatile' })
      }
    )

    it.each([true, false])(
      'keeps ordinary AND conditions active for supported models, enabled=%s',
      (enabled) => {
        mockGetBlock.mockReturnValue({
          subBlocks: [
            {
              id: 'responseFormat',
              condition: {
                field: 'model',
                operator: 'modelCapability',
                value: 'structuredOutput',
                and: { field: 'enabled', value: true },
              },
            },
          ],
        })
        const model = 'openai/gpt-4.1'
        expect(
          resolver.resolveInputs(
            {
              ...sampleWorkflow.blocks[1],
              config: {
                tool: 'agent',
                params: {
                  responseFormat: enabled ? { schema: {} } : '<disabled-block.result>',
                  model,
                  enabled,
                },
              },
            },
            mockContext
          )
        ).toEqual({ model, enabled, ...(enabled && { responseFormat: { schema: {} } }) })
      }
    )

    it.each(['json', 'structured'])('resolves Response mode references to %s', async (mode) => {
      mockGetBlock.mockReturnValue(ResponseBlock)
      mockWorkflowVars.stringVar.value = mode
      const output = { symbol: 'A"\\B\n$&', quantity: 0, details: { accountId: '123' } }
      mockContext.blockStates.get('trigger-block').output = output
      const builderData = Object.keys(output).map((name) => ({
        id: name,
        name,
        type: 'string' as const,
        value: `<start.${name}>`,
      }))
      const block: SerializedBlock = {
        ...sampleWorkflow.blocks[1],
        metadata: { id: BlockType.RESPONSE },
        config: {
          tool: BlockType.RESPONSE,
          params: {
            data:
              mode === 'json'
                ? '{"symbol": <start.symbol>, "quantity": <start.quantity>, "details": <start.details>}'
                : '<disabled-block.result>',
            builderData:
              mode === 'structured'
                ? builderData
                : [{ ...builderData[0], value: '<disabled-block.result>' }],
            dataMode: '<variable.stringVar>',
          },
        },
      }

      const inputs = resolver.resolveInputs(block, mockContext)
      expect(inputs.dataMode).toBe(mode)
      expect(inputs).not.toHaveProperty(mode === 'json' ? 'builderData' : 'data')
      const { response } = await new ResponseBlockHandler().execute(block, inputs)
      expect(response.status).toBe(200)
      expect(response.data).toStrictEqual(output)
    })

    const staleMcpInputs = { arguments: { value: '<disabled-block.result>' }, tool: 'stale-tool' }
    const activeMcpInputs = {
      ...staleMcpInputs,
      arguments: { value: '<variable.stringVar>' },
      server: 'server',
    }
    const tradierInputs = { quantity: 5, provider: 'tradier' }
    it.each([
      ['missing MCP server', McpBlock, staleMcpInputs, {}],
      ['empty MCP server', McpBlock, { ...staleMcpInputs, server: '' }, { server: '' }],
      [
        'active MCP tool',
        McpBlock,
        activeMcpInputs,
        { ...activeMcpInputs, arguments: { value: 'Hello' } },
      ],
      ['omitted Tradier sizing', TradingActionBlock, tradierInputs, tradierInputs],
      [
        'inactive Tradier sizing',
        TradingActionBlock,
        { ...tradierInputs, orderSizingMode: 'quantity' },
        tradierInputs,
      ],
    ] as const)('resolves inputs for %s', (_, block, params, expected) => {
      mockGetBlock.mockReturnValue(block)
      expect(
        resolver.resolveInputs(
          {
            ...sampleWorkflow.blocks[1],
            metadata: { id: block.type },
            config: { tool: block.type, params },
          },
          mockContext
        )
      ).toEqual(expected)
    })

    it.each([
      [undefined, false],
      [{ id: undefined }, false],
      ['', false],
      [null, true],
      [false, true],
      [0, true],
    ])(
      'normalizes only undefined condition controllers to an empty selection: %s',
      (server, expected) => {
        expect(evaluateSubBlockConditionValues(McpBlock.subBlocks[1].condition, { server })).toBe(
          expected
        )
        expect(
          evaluateSubBlockConditionValues(
            GmailBlock.subBlocks.find((entry) => entry.id === 'messageId')!.condition,
            { operation: 'read_gmail', folder: server }
          )
        ).toBe(!expected)
      }
    )

    it.each(['update', 'skip'])('resolves out-of-order condition chains for %s', (operation) => {
      mockWorkflowVars.stringVar.value = operation
      mockGetBlock.mockReturnValue({
        subBlocks: [
          { id: 'payload', condition: { field: 'enabled', value: true } },
          { id: 'enabled', condition: { field: 'operation', value: 'update' } },
        ],
      })
      const result = resolver.resolveInputs(
        {
          ...sampleWorkflow.blocks[1],
          metadata: { id: 'test-block' },
          config: {
            tool: 'test-block',
            params: {
              payload: operation === 'update' ? 'content' : '<disabled-block.result>',
              enabled: operation === 'update' ? '<variable.boolVar>' : '<disabled-block.result>',
              operation: '<variable.stringVar>',
            },
          },
        },
        mockContext
      )

      expect(result).toEqual(
        operation === 'update' ? { operation, enabled: true, payload: 'content' } : { operation }
      )
    })

    it.each([true, false])('short-circuits nested AND conditions with enabled=%s', (enabled) => {
      mockGetBlock.mockReturnValue({
        subBlocks: [
          {
            id: 'payload',
            condition: {
              field: 'operation',
              value: 'update',
              and: { field: 'enabled', value: true, and: { field: 'confirmed', value: true } },
            },
          },
          { id: 'confirmed', condition: { field: 'enabled', value: true } },
        ],
      })
      const result = resolver.resolveInputs(
        {
          ...sampleWorkflow.blocks[1],
          metadata: { id: 'test-block' },
          config: {
            tool: 'test-block',
            params: {
              payload: '<disabled-block.result>',
              confirmed: enabled ? false : '<disabled-block.result>',
              enabled,
              operation: 'update',
            },
          },
        },
        mockContext
      )

      expect(result).toEqual(
        enabled
          ? { operation: 'update', enabled, confirmed: false }
          : { operation: 'update', enabled }
      )
    })

    it('propagates errors from active condition controllers', () => {
      mockGetBlock.mockReturnValue({
        subBlocks: [{ id: 'payload', condition: { field: 'operation', value: 'update' } }],
      })
      const block = {
        ...sampleWorkflow.blocks[1],
        metadata: { id: 'test-block' },
        config: {
          tool: 'test-block',
          params: { payload: 'content', operation: '<disabled-block.result>' },
        },
      }

      expect(() => resolver.resolveInputs(block, mockContext)).toThrow('Disabled Block')
    })

    it('reports condition dependency cycles', () => {
      mockGetBlock.mockReturnValue({
        subBlocks: [
          { id: 'first', condition: { field: 'second', value: true } },
          { id: 'second', condition: { field: 'first', value: true } },
        ],
      })
      const block = {
        ...sampleWorkflow.blocks[1],
        metadata: { id: 'test-block' },
        config: { tool: 'test-block', params: { first: true, second: true } },
      }

      expect(() => resolver.resolveInputs(block, mockContext)).toThrow(
        'Circular input condition dependency: first -> second -> first'
      )
    })

    it('should filter inputs based on operation conditions for Knowledge block', () => {
      // Mock the Knowledge block configuration
      mockGetBlock.mockReturnValue({
        type: 'knowledge',
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
            options: [
              { label: 'Search', id: 'search' },
              { label: 'Upload Chunk', id: 'upload_chunk' },
            ],
          },
          {
            id: 'query',
            type: 'short-input',
            condition: { field: 'operation', value: 'search' },
          },
          {
            id: 'knowledgeBaseIds',
            type: 'knowledge-base-selector',
            condition: { field: 'operation', value: 'search' },
          },
          {
            id: 'documentId',
            type: 'document-selector',
            condition: { field: 'operation', value: 'upload_chunk' },
          },
          {
            id: 'content',
            type: 'long-input',
            condition: { field: 'operation', value: 'upload_chunk' },
          },
        ],
      })

      // Create a Knowledge block with upload_chunk operation
      const knowledgeBlock: SerializedBlock = {
        id: 'knowledge-block',
        metadata: { id: 'knowledge', name: 'Knowledge Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'knowledge',
          params: {
            operation: 'upload_chunk',
            query: '<start.docName>', // This should be filtered out
            knowledgeBaseIds: 'kb-1', // This should be filtered out
            documentId: 'doc-1', // This should be included
            content: 'chunk content', // This should be included
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(knowledgeBlock, mockContext)

      // Should only include inputs for upload_chunk operation
      expect(result).toHaveProperty('operation', 'upload_chunk')
      expect(result).toHaveProperty('documentId', 'doc-1')
      expect(result).toHaveProperty('content', 'chunk content')

      // Should NOT include inputs for search operation
      expect(result).not.toHaveProperty('query')
      expect(result).not.toHaveProperty('knowledgeBaseIds')
    })

    it('should filter inputs based on operation conditions for Knowledge block search operation', () => {
      // Mock the Knowledge block configuration
      mockGetBlock.mockReturnValue({
        type: 'knowledge',
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
            options: [
              { label: 'Search', id: 'search' },
              { label: 'Upload Chunk', id: 'upload_chunk' },
            ],
          },
          {
            id: 'query',
            type: 'short-input',
            condition: { field: 'operation', value: 'search' },
          },
          {
            id: 'knowledgeBaseIds',
            type: 'knowledge-base-selector',
            condition: { field: 'operation', value: 'search' },
          },
          {
            id: 'documentId',
            type: 'document-selector',
            condition: { field: 'operation', value: 'upload_chunk' },
          },
          {
            id: 'content',
            type: 'long-input',
            condition: { field: 'operation', value: 'upload_chunk' },
          },
        ],
      })

      // Create a Knowledge block with search operation
      const knowledgeBlock: SerializedBlock = {
        id: 'knowledge-block',
        metadata: { id: 'knowledge', name: 'Knowledge Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'knowledge',
          params: {
            operation: 'search',
            query: 'search query',
            knowledgeBaseIds: 'kb-1',
            documentId: 'doc-1', // This should be filtered out
            content: 'chunk content', // This should be filtered out
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(knowledgeBlock, mockContext)

      // Should only include inputs for search operation
      expect(result).toHaveProperty('operation', 'search')
      expect(result).toHaveProperty('query', 'search query')
      expect(result).toHaveProperty('knowledgeBaseIds', 'kb-1')

      // Should NOT include inputs for upload_chunk operation
      expect(result).not.toHaveProperty('documentId')
      expect(result).not.toHaveProperty('content')
    })

    it('should handle array conditions correctly', () => {
      // Mock a block with array condition
      mockGetBlock.mockReturnValue({
        type: 'test-block',
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
            options: [
              { label: 'Create', id: 'create' },
              { label: 'Update', id: 'update' },
              { label: 'Delete', id: 'delete' },
            ],
          },
          {
            id: 'data',
            type: 'long-input',
            condition: { field: 'operation', value: ['create', 'update'] },
          },
          {
            id: 'id',
            type: 'short-input',
            condition: { field: 'operation', value: ['update', 'delete'] },
          },
        ],
      })

      const testBlock: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'test-block', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'test-block',
          params: {
            operation: 'update',
            data: 'some data',
            id: 'item-1',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(testBlock, mockContext)

      // Should include inputs for update operation (both data and id)
      expect(result).toHaveProperty('operation', 'update')
      expect(result).toHaveProperty('data', 'some data')
      expect(result).toHaveProperty('id', 'item-1')
    })

    it('should include all inputs when no conditions are present', () => {
      // Mock a block with no conditions
      mockGetBlock.mockReturnValue({
        type: 'simple-block',
        subBlocks: [
          {
            id: 'param1',
            type: 'short-input',
          },
          {
            id: 'param2',
            type: 'long-input',
          },
        ],
      })

      const simpleBlock: SerializedBlock = {
        id: 'simple-block',
        metadata: { id: 'simple-block', name: 'Simple Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'simple-block',
          params: {
            param1: 'value1',
            param2: 'value2',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(simpleBlock, mockContext)

      // Should include all inputs
      expect(result).toHaveProperty('param1', 'value1')
      expect(result).toHaveProperty('param2', 'value2')
    })

    it('reads the serialized input declaration when the block has no registry entry', () => {
      mockGetBlock.mockReturnValue(undefined)

      const unknownBlock: SerializedBlock = {
        id: 'unknown-block',
        metadata: { id: 'unknown-type', name: 'Unknown Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'unknown-type',
          params: {
            param1: 'value1',
            param2: 'value2',
            retired: '{{RETIRED_SETTING}}',
          },
        },
        inputs: { param1: 'string', param2: 'string' },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(unknownBlock, mockContext)

      expect(result).toEqual({ param1: 'value1', param2: 'value2' })
    })

    it('should handle negated conditions correctly', () => {
      // Mock a block with negated condition
      mockGetBlock.mockReturnValue({
        type: 'test-block',
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
            options: [
              { label: 'Create', id: 'create' },
              { label: 'Delete', id: 'delete' },
            ],
          },
          {
            id: 'confirmationField',
            type: 'short-input',
            condition: { field: 'operation', value: 'create', not: true },
          },
        ],
      })

      const testBlock: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'test-block', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'test-block',
          params: {
            operation: 'delete',
            confirmationField: 'confirmed',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(testBlock, mockContext)

      // Should include confirmationField because operation is NOT 'create'
      expect(result).toHaveProperty('operation', 'delete')
      expect(result).toHaveProperty('confirmationField', 'confirmed')
    })

    it('should handle compound AND conditions correctly', () => {
      // Mock a block with compound AND condition
      mockGetBlock.mockReturnValue({
        type: 'test-block',
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
            options: [
              { label: 'Create', id: 'create' },
              { label: 'Update', id: 'update' },
            ],
          },
          {
            id: 'enabled',
            type: 'switch',
          },
          {
            id: 'specialField',
            type: 'short-input',
            condition: {
              field: 'operation',
              value: 'update',
              and: { field: 'enabled', value: true },
            },
          },
        ],
      })

      const testBlock: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'test-block', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'test-block',
          params: {
            operation: 'update',
            enabled: true,
            specialField: 'special value',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(testBlock, mockContext)

      // Should include specialField because operation is 'update' AND enabled is true
      expect(result).toHaveProperty('operation', 'update')
      expect(result).toHaveProperty('enabled', true)
      expect(result).toHaveProperty('specialField', 'special value')
    })

    it('should always include inputs without conditions', () => {
      // Mock a block with mixed conditions
      mockGetBlock.mockReturnValue({
        type: 'test-block',
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
            // No condition - should always be included
          },
          {
            id: 'alwaysVisible',
            type: 'short-input',
            // No condition - should always be included
          },
          {
            id: 'conditionalField',
            type: 'short-input',
            condition: { field: 'operation', value: 'search' },
          },
        ],
      })

      const testBlock: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'test-block', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'test-block',
          params: {
            operation: 'upload',
            alwaysVisible: 'always here',
            conditionalField: 'should be filtered out',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(testBlock, mockContext)

      expect(result).toHaveProperty('operation', 'upload')
      expect(result).toHaveProperty('alwaysVisible', 'always here')

      expect(result).not.toHaveProperty('conditionalField')
    })

    it('should handle duplicate field names with different conditions (Knowledge block case)', () => {
      // Mock Knowledge block with duplicate content fields
      mockGetBlock.mockReturnValue({
        type: 'knowledge',
        subBlocks: [
          {
            id: 'operation',
            type: 'dropdown',
          },
          {
            id: 'content',
            title: 'Chunk Content',
            type: 'long-input',
            condition: { field: 'operation', value: 'upload_chunk' },
          },
          {
            id: 'content',
            title: 'Document Content',
            type: 'long-input',
            condition: { field: 'operation', value: 'create_document' },
          },
        ],
      })

      const uploadChunkBlock: SerializedBlock = {
        id: 'knowledge-block',
        metadata: { id: 'knowledge', name: 'Knowledge Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'knowledge',
          params: {
            operation: 'upload_chunk',
            content: 'chunk content here',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result1 = resolver.resolveInputs(uploadChunkBlock, mockContext)
      expect(result1).toHaveProperty('operation', 'upload_chunk')
      expect(result1).toHaveProperty('content', 'chunk content here')

      const createDocBlock: SerializedBlock = {
        id: 'knowledge-block',
        metadata: { id: 'knowledge', name: 'Knowledge Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'knowledge',
          params: {
            operation: 'create_document',
            content: 'document content here',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result2 = resolver.resolveInputs(createDocBlock, mockContext)
      expect(result2).toHaveProperty('operation', 'create_document')
      expect(result2).toHaveProperty('content', 'document content here')

      const searchBlock: SerializedBlock = {
        id: 'knowledge-block',
        metadata: { id: 'knowledge', name: 'Knowledge Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'knowledge',
          params: {
            operation: 'search',
            content: 'should be filtered out',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const result3 = resolver.resolveInputs(searchBlock, mockContext)
      expect(result3).toHaveProperty('operation', 'search')
      expect(result3).not.toHaveProperty('content')
    })
  })

  describe('2D Array Indexing', () => {
    let arrayResolver: InputResolver
    let arrayContext: any

    beforeEach(() => {
      const extendedWorkflow = {
        ...sampleWorkflow,
        blocks: [
          ...sampleWorkflow.blocks,
          {
            id: 'array-block',
            metadata: { id: 'generic', name: 'Array Block' },
            position: { x: 100, y: 200 },
            config: { tool: 'generic', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'non-array-block',
            metadata: { id: 'generic', name: 'Non Array Block' },
            position: { x: 300, y: 200 },
            config: { tool: 'generic', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'single-array-block',
            metadata: { id: 'generic', name: 'Single Array Block' },
            position: { x: 400, y: 200 },
            config: { tool: 'generic', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
        ],
        connections: [
          ...sampleWorkflow.connections,
          { source: 'trigger-block', target: 'array-block' },
          { source: 'trigger-block', target: 'non-array-block' },
          { source: 'trigger-block', target: 'single-array-block' },
        ],
      }

      const extendedAccessibilityMap = new Map<string, Set<string>>()
      const allBlockIds = extendedWorkflow.blocks.map((b) => b.id)
      const testBlockIds = ['test-block', 'function-test', 'condition-test']
      const allIds = [...allBlockIds, ...testBlockIds]

      extendedWorkflow.blocks.forEach((block) => {
        const accessibleBlocks = new Set(allIds)
        extendedAccessibilityMap.set(block.id, accessibleBlocks)
      })

      testBlockIds.forEach((testId) => {
        const accessibleBlocks = new Set(allIds)
        extendedAccessibilityMap.set(testId, accessibleBlocks)
      })

      arrayResolver = new InputResolver(
        extendedWorkflow,
        mockEnvironmentVars,
        mockWorkflowVars,
        extendedAccessibilityMap
      )

      arrayContext = {
        ...mockContext,
        workflow: extendedWorkflow,
        blockStates: new Map([
          ...mockContext.blockStates,
          [
            'array-block',
            {
              output: {
                matrix: [
                  ['a', 'b', 'c'],
                  ['d', 'e', 'f'],
                  ['g', 'h', 'i'],
                ],
                nestedData: {
                  values: [
                    [10, 20, 30],
                    [40, 50, 60],
                    [70, 80, 90],
                  ],
                },
                deepNested: [
                  [
                    [1, 2, 3],
                    [4, 5, 6],
                  ],
                  [
                    [7, 8, 9],
                    [10, 11, 12],
                  ],
                ],
              },
            },
          ],
          [
            'non-array-block',
            {
              output: {
                notAnArray: 'just a string',
              },
            },
          ],
          [
            'single-array-block',
            {
              output: {
                items: ['first', 'second', 'third'],
              },
            },
          ],
        ]),
        activeExecutionPath: new Set([
          ...mockContext.activeExecutionPath,
          'array-block',
          'non-array-block',
          'single-array-block',
        ]),
      }
    })

    it.concurrent('should resolve basic 2D array access like matrix[0][1]', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value: '<array-block.matrix[0][1]>',
          },
        },
        inputs: {
          value: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = arrayResolver.resolveInputs(block, arrayContext)
      expect(result.value).toBe('b')
    })

    it.concurrent('should resolve 2D array access with different indices', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            topLeft: '<array-block.matrix[0][0]>',
            center: '<array-block.matrix[1][1]>',
            bottomRight: '<array-block.matrix[2][2]>',
          },
        },
        inputs: {
          topLeft: 'string',
          center: 'string',
          bottomRight: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = arrayResolver.resolveInputs(block, arrayContext)
      expect(result.topLeft).toBe('a')
      expect(result.center).toBe('e')
      expect(result.bottomRight).toBe('i')
    })

    it.concurrent('should resolve property access combined with 2D array indexing', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value1: '<array-block.nestedData.values[0][1]>',
            value2: '<array-block.nestedData.values[1][2]>',
            value3: '<array-block.nestedData.values[2][0]>',
          },
        },
        inputs: {
          value1: 'string',
          value2: 'string',
          value3: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = arrayResolver.resolveInputs(block, arrayContext)
      expect(result.value1).toBe('20')
      expect(result.value2).toBe('60')
      expect(result.value3).toBe('70')
    })

    it.concurrent('should resolve 3D array access (multiple nested indices)', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            deep1: '<array-block.deepNested[0][0][1]>',
            deep2: '<array-block.deepNested[0][1][2]>',
            deep3: '<array-block.deepNested[1][0][0]>',
            deep4: '<array-block.deepNested[1][1][2]>',
          },
        },
        inputs: {
          deep1: 'string',
          deep2: 'string',
          deep3: 'string',
          deep4: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = arrayResolver.resolveInputs(block, arrayContext)
      expect(result.deep1).toBe('2')
      expect(result.deep2).toBe('6')
      expect(result.deep3).toBe('7')
      expect(result.deep4).toBe('12')
    })

    it.concurrent('should handle trigger input with 2D array access', () => {
      arrayContext.blockStates.set('trigger-block', {
        output: {
          input: 'Hello World',
          type: 'text',
          data: [
            ['row1col1', 'row1col2'],
            ['row2col1', 'row2col2'],
          ],
        },
      })

      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value1: '<start.data[0][0]>',
            value2: '<start.data[0][1]>',
            value3: '<start.data[1][0]>',
            value4: '<start.data[1][1]>',
          },
        },
        inputs: {
          value1: 'string',
          value2: 'string',
          value3: 'string',
          value4: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = arrayResolver.resolveInputs(block, arrayContext)
      expect(result.value1).toBe('row1col1')
      expect(result.value2).toBe('row1col2')
      expect(result.value3).toBe('row2col1')
      expect(result.value4).toBe('row2col2')
    })

    it.concurrent('omits missing values for out of bounds 2D array access', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value: '<array-block.matrix[5][1]>', // Row 5 doesn't exist
          },
        },
        inputs: {
          value: 'string',
        },
        outputs: {},
        enabled: true,
      }

      expect(arrayResolver.resolveInputs(block, arrayContext)).toEqual({ value: '' })
    })

    it.concurrent('omits missing values for out of bounds second dimension access', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value: '<array-block.matrix[1][5]>', // Column 5 doesn't exist
          },
        },
        inputs: {
          value: 'string',
        },
        outputs: {},
        enabled: true,
      }

      expect(arrayResolver.resolveInputs(block, arrayContext)).toEqual({ value: '' })
    })

    it.concurrent('should throw error when accessing non-array as array', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value: '<non-array-block.notAnArray[0][1]>',
          },
        },
        inputs: {
          value: 'string',
        },
        outputs: {},
        enabled: true,
      }

      expect(() => arrayResolver.resolveInputs(block, arrayContext)).toThrow(/Invalid path/)
    })

    it.concurrent('should throw error with invalid index format', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value: '<array-block.matrix[0][abc]>', // Non-numeric index
          },
        },
        inputs: {
          value: 'string',
        },
        outputs: {},
        enabled: true,
      }

      expect(() => arrayResolver.resolveInputs(block, arrayContext)).toThrow(/Invalid path/)
    })

    it.concurrent('should support single array indexing', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            first: '<single-array-block.items[0]>',
            second: '<single-array-block.items[1]>',
            third: '<single-array-block.items[2]>',
          },
        },
        inputs: {
          first: 'string',
          second: 'string',
          third: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = arrayResolver.resolveInputs(block, arrayContext)
      expect(result.first).toBe('first')
      expect(result.second).toBe('second')
      expect(result.third).toBe('third')
    })

    it.concurrent('requires explicit index before accessing array properties', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            value: '<single-array-block.items.name>',
          },
        },
        inputs: {
          value: 'string',
        },
        outputs: {},
        enabled: true,
      }

      expect(() => arrayResolver.resolveInputs(block, arrayContext)).toThrow(
        /must use an explicit index/
      )
    })

    it.concurrent('should handle mixed single and multi-dimensional access in same block', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            singleDim: '<array-block.matrix[1]>', // Should return the whole row
            multiDim: '<array-block.matrix[1][1]>', // Should return specific element
          },
        },
        inputs: {
          singleDim: 'string',
          multiDim: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = arrayResolver.resolveInputs(block, arrayContext)
      expect(result.singleDim).toEqual(['d', 'e', 'f']) // Whole row as array
      expect(result.multiDim).toBe('e') // Specific element
    })

    it.concurrent('should properly format 2D array values for different block types', () => {
      const functionBlock: SerializedBlock = {
        id: 'function-test',
        metadata: { id: BlockType.FUNCTION, name: 'Function Test' },
        position: { x: 0, y: 0 },
        config: {
          tool: BlockType.FUNCTION,
          params: {
            code: 'return <array-block.matrix[0][1]>',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const conditionBlock: SerializedBlock = {
        id: 'condition-test',
        metadata: { id: BlockType.CONDITION, name: 'Condition Test' },
        position: { x: 0, y: 0 },
        config: {
          tool: BlockType.CONDITION,
          params: {
            conditions: '<array-block.matrix[0][1]> === "b"',
          },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const functionResult = arrayResolver.resolveInputs(functionBlock, arrayContext)
      const conditionResult = arrayResolver.resolveInputs(conditionBlock, arrayContext)

      expect(functionResult.code).toBe('return "b"') // Should be quoted for function
      expect(conditionResult.conditions).toBe('<array-block.matrix[0][1]> === "b"')
    })
  })

  describe('Variable Reference Validation', () => {
    it.concurrent('should allow block references without dots like <start>', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            content: 'Value from <start> block',
          },
        },
        inputs: {
          content: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.content).not.toBe('Value from <start> block')
    })

    it.concurrent('should allow other block references without dots', () => {
      const testAccessibility = new Map<string, Set<string>>()
      const allIds = [
        'trigger-block',
        'function-block',
        'condition-block',
        'api-block',
        'testblock',
      ]
      allIds.forEach((id) => {
        testAccessibility.set(id, new Set(allIds))
      })
      testAccessibility.set('test-block', new Set(allIds))

      const extendedWorkflow = {
        ...sampleWorkflow,
        blocks: [
          ...sampleWorkflow.blocks,
          {
            id: 'testblock',
            metadata: { id: 'generic', name: 'TestBlock' },
            position: { x: 500, y: 100 },
            config: { tool: 'generic', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
        ],
      }

      const extendedContext = {
        ...mockContext,
        workflow: extendedWorkflow,
        blockStates: new Map([
          ...mockContext.blockStates,
          ['testblock', { output: { result: 'test result' }, executed: true, executionTime: 0 }],
        ]),
        activeExecutionPath: new Set([...mockContext.activeExecutionPath, 'testblock']),
      }

      const testResolverWithExtended = new InputResolver(
        extendedWorkflow,
        mockEnvironmentVars,
        mockWorkflowVars,
        testAccessibility
      )

      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            content: 'Value from <testblock> is here',
          },
        },
        inputs: {
          content: 'string',
        },
        outputs: {},
        enabled: true,
      }

      expect(() => testResolverWithExtended.resolveInputs(block, extendedContext)).not.toThrow()
    })

    it.concurrent('should reject operator expressions that look like comparisons', () => {
      const block: SerializedBlock = {
        id: 'condition-block',
        metadata: { id: BlockType.CONDITION, name: 'Condition Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'condition',
          params: {
            conditions: 'x < 5 && 8 > b',
          },
        },
        inputs: {
          conditions: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.conditions).toBe('x < 5 && 8 > b')
    })

    it.concurrent('should still allow regular dotted references', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            triggerInput: '<start.input>',
            functionResult: '<function-block.result>',
            variableRef: '<variable.stringVar>',
          },
        },
        inputs: {
          triggerInput: 'string',
          functionResult: 'string',
          variableRef: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.triggerInput).toBe('Hello World')
      expect(result.functionResult).toBe('42')
      expect(result.variableRef).toBe('Hello')
    })

    it.concurrent(
      'should handle complex expressions with both valid references and operators',
      () => {
        const block: SerializedBlock = {
          id: 'condition-block',
          metadata: { id: BlockType.CONDITION, name: 'Condition Block' },
          position: { x: 0, y: 0 },
          config: {
            tool: 'condition',
            params: {
              conditions:
                '<start.input> === "Hello" && x < 5 && 8 > y && <function-block.result> !== null',
            },
          },
          inputs: {
            conditions: 'string',
          },
          outputs: {},
          enabled: true,
        }

        const result = resolver.resolveInputs(block, mockContext)

        expect(result.conditions).toBe(
          '<start.input> === "Hello" && x < 5 && 8 > y && <function-block.result> !== null'
        )
      }
    )

    it.concurrent('should reject numeric patterns that look like arithmetic', () => {
      const block: SerializedBlock = {
        id: 'test-block',
        metadata: { id: 'generic', name: 'Test Block' },
        position: { x: 0, y: 0 },
        config: {
          tool: 'generic',
          params: {
            content1: 'value < 5 is true',
            content2: 'check 8 > x condition',
            content3: 'result = 10 + 5',
          },
        },
        inputs: {
          content1: 'string',
          content2: 'string',
          content3: 'string',
        },
        outputs: {},
        enabled: true,
      }

      const result = resolver.resolveInputs(block, mockContext)

      expect(result.content1).toBe('value < 5 is true')
      expect(result.content2).toBe('check 8 > x condition')
      expect(result.content3).toBe('result = 10 + 5')
    })
  })

  describe('Virtual Block Reference Resolution (Parallel Execution)', () => {
    let parallelWorkflow: SerializedWorkflow
    let parallelContext: ExecutionContext
    let resolver: InputResolver

    beforeEach(() => {
      parallelWorkflow = {
        version: '2.0',
        blocks: [
          {
            id: 'start-block',
            metadata: { id: 'input_trigger', name: 'Start', category: 'triggers' },
            position: { x: 0, y: 0 },
            config: { tool: 'input_trigger', params: {} },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'parallel-block',
            metadata: { id: BlockType.PARALLEL, name: 'Parallel' },
            position: { x: 200, y: 0 },
            config: { tool: BlockType.PARALLEL, params: { count: 3 } },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'function1-block',
            metadata: { id: BlockType.FUNCTION, name: 'Function 1' },
            position: { x: 100, y: 100 },
            config: {
              tool: BlockType.FUNCTION,
              params: { code: 'return <parallel.index>' },
            },
            inputs: {},
            outputs: {},
            enabled: true,
          },
          {
            id: 'function2-block',
            metadata: { id: BlockType.FUNCTION, name: 'Function 2' },
            position: { x: 300, y: 100 },
            config: {
              tool: BlockType.FUNCTION,
              params: { code: 'return <function1.result> * 2' },
            },
            inputs: {},
            outputs: {},
            enabled: true,
          },
        ],
        connections: [
          { source: 'start-block', target: 'parallel-block', sourceHandle: 'source' },
          {
            source: 'parallel-block',
            target: 'function1-block',
            sourceHandle: 'parallel-start-source',
          },
          { source: 'function1-block', target: 'function2-block', sourceHandle: 'source' },
        ],
        loops: {},
        parallels: {
          'parallel-block': {
            id: 'parallel-block',
            nodes: ['function1-block', 'function2-block'],
            count: 3,
          },
        },
      }

      parallelContext = {
        workflowId: 'test-parallel-workflow',
        workspaceId: 'test-workspace-id',
        workflow: parallelWorkflow,
        triggerBlockId: 'start-block',
        blockStates: new Map([
          [
            'function1-block',
            { output: { result: 'should-not-use-this' }, executed: true, executionTime: 0 },
          ],

          [
            'function1-block_parallel_parallel-block_iteration_0',
            { output: { result: 0 }, executed: true, executionTime: 0 },
          ],
          [
            'function2-block_parallel_parallel-block_iteration_0',
            { output: { result: 0 }, executed: true, executionTime: 0 },
          ],

          [
            'function1-block_parallel_parallel-block_iteration_1',
            { output: { result: 1 }, executed: true, executionTime: 0 },
          ],
          [
            'function2-block_parallel_parallel-block_iteration_1',
            { output: { result: 2 }, executed: true, executionTime: 0 },
          ],

          [
            'function1-block_parallel_parallel-block_iteration_2',
            { output: { result: 2 }, executed: true, executionTime: 0 },
          ],
          [
            'function2-block_parallel_parallel-block_iteration_2',
            { output: { result: 4 }, executed: true, executionTime: 0 },
          ],
        ]),
        activeExecutionPath: new Set([
          'start-block',
          'parallel-block',
          'function1-block',
          'function2-block',
        ]),
        blockLogs: [],
        metadata: { startTime: new Date().toISOString(), duration: 0 },
        environmentVariables: {},
        decisions: { router: new Map(), condition: new Map() },
        loopIterations: new Map(),
        loopItems: new Map(),
        completedLoops: new Set(),
        executedBlocks: new Set(['start-block']),
        parallelExecutions: new Map([
          [
            'parallel-block',
            {
              parallelCount: 3,
              currentIteration: 3,
              distributionItems: null,
              completedExecutions: 3,
              executionResults: new Map(),
              activeIterations: new Set(),
            },
          ],
        ]),
        parallelBlockMapping: new Map([
          [
            'function2-block_parallel_parallel-block_iteration_0',
            {
              originalBlockId: 'function2-block',
              parallelId: 'parallel-block',
              iterationIndex: 0,
            },
          ],
          [
            'function2-block_parallel_parallel-block_iteration_1',
            {
              originalBlockId: 'function2-block',
              parallelId: 'parallel-block',
              iterationIndex: 1,
            },
          ],
          [
            'function2-block_parallel_parallel-block_iteration_2',
            {
              originalBlockId: 'function2-block',
              parallelId: 'parallel-block',
              iterationIndex: 2,
            },
          ],
        ]),
      }

      resolver = createInputResolver(parallelWorkflow)
    })

    it('should resolve references to blocks within same parallel iteration', () => {
      const function2Block = parallelWorkflow.blocks[3] // function2-block

      parallelContext.currentVirtualBlockId = 'function2-block_parallel_parallel-block_iteration_0'

      const result = resolver.resolveInputs(function2Block, parallelContext)

      expect(result.code).toBe('return 0 * 2')
    })

    it('should resolve references correctly for different iterations', () => {
      const function2Block = parallelWorkflow.blocks[3] // function2-block

      parallelContext.currentVirtualBlockId = 'function2-block_parallel_parallel-block_iteration_1'
      let result = resolver.resolveInputs(function2Block, parallelContext)
      expect(result.code).toBe('return 1 * 2')

      parallelContext.currentVirtualBlockId = 'function2-block_parallel_parallel-block_iteration_2'
      result = resolver.resolveInputs(function2Block, parallelContext)
      expect(result.code).toBe('return 2 * 2')
    })

    it('resolves references from blocks outside parallel through standard state', () => {
      const function2Block: SerializedBlock = {
        ...parallelWorkflow.blocks[3],
        config: {
          tool: BlockType.FUNCTION,
          params: { code: 'return <start.input>' },
        },
      }

      parallelContext.blockStates.set('start-block', {
        output: { input: 'external-value' },
        executed: true,
        executionTime: 0,
      })
      parallelContext.currentVirtualBlockId = 'function2-block_parallel_parallel-block_iteration_0'

      const result = resolver.resolveInputs(function2Block, parallelContext)

      expect(result.code).toBe('return "external-value"')
    })

    it('throws when a virtual block mapping is missing', () => {
      const function2Block = parallelWorkflow.blocks[3] // function2-block

      parallelContext.parallelBlockMapping = new Map()
      parallelContext.currentVirtualBlockId = 'function2-block_parallel_parallel-block_iteration_0'

      expect(() => resolver.resolveInputs(function2Block, parallelContext)).toThrow(
        /No parallel mapping found/
      )
    })

    it('throws when a virtual block state is missing', () => {
      const function2Block = parallelWorkflow.blocks[3] // function2-block

      parallelContext.blockStates.delete('function1-block_parallel_parallel-block_iteration_0')
      parallelContext.currentVirtualBlockId = 'function2-block_parallel_parallel-block_iteration_0'

      expect(() => {
        resolver.resolveInputs(function2Block, parallelContext)
      }).toThrow(/No state found for block/)
    })

    it('should not use virtual resolution when not in parallel execution', () => {
      const function2Block = parallelWorkflow.blocks[3] // function2-block

      parallelContext.currentVirtualBlockId = undefined
      parallelContext.parallelBlockMapping = undefined

      parallelContext.blockStates.set('function1-block', {
        output: { result: 'regular-result' },
        executed: true,
        executionTime: 0,
      })

      const result = resolver.resolveInputs(function2Block, parallelContext)

      expect(result.code).toBe('return "regular-result" * 2')
    })

    it('should handle complex references within parallel iterations', () => {
      const function3Block: SerializedBlock = {
        id: 'function3-block',
        metadata: { id: BlockType.FUNCTION, name: 'Function 3' },
        position: { x: 500, y: 100 },
        config: {
          tool: BlockType.FUNCTION,
          params: { code: 'return <function1.result> + <function2.result>' },
        },
        inputs: {},
        outputs: {},
        enabled: true,
      }

      const updatedWorkflow = {
        ...parallelWorkflow,
        blocks: [...parallelWorkflow.blocks, function3Block],
        connections: [
          ...parallelWorkflow.connections,
          { source: 'function1-block', target: 'function3-block', sourceHandle: 'source' },
          { source: 'function2-block', target: 'function3-block', sourceHandle: 'source' },
        ],
        parallels: {
          'parallel-block': {
            id: 'parallel-block',
            nodes: ['function1-block', 'function2-block', 'function3-block'],
            count: 3,
          },
        },
      }

      parallelContext.workflow = updatedWorkflow

      parallelContext.parallelBlockMapping?.set(
        'function3-block_parallel_parallel-block_iteration_1',
        {
          originalBlockId: 'function3-block',
          parallelId: 'parallel-block',
          iterationIndex: 1,
        }
      )

      parallelContext.currentVirtualBlockId = 'function3-block_parallel_parallel-block_iteration_1'

      const updatedResolver = createInputResolver(updatedWorkflow)
      const result = updatedResolver.resolveInputs(function3Block, parallelContext)

      expect(result.code).toBe('return 1 + 2')
    })

    it('should validate that source block is in same parallel before using virtual resolution', () => {
      const function2Block = parallelWorkflow.blocks[3] // function2-block

      const modifiedWorkflow = {
        ...parallelWorkflow,
        parallels: {
          'parallel-block': {
            id: 'parallel-block',
            nodes: ['function2-block'],
            count: 3,
          },
        },
      }

      const modifiedResolver = createInputResolver(modifiedWorkflow)
      parallelContext.workflow = modifiedWorkflow
      parallelContext.currentVirtualBlockId = 'function2-block_parallel_parallel-block_iteration_0'

      const result = modifiedResolver.resolveInputs(function2Block, parallelContext)
      expect(result.code).toBe('return "should-not-use-this" * 2')
    })
  })
})
