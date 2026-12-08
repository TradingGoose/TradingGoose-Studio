import { describe, expect, it, vi } from 'vitest'
import {
  createWorkflowExportFile,
  resolveImportedWorkflowName,
  type WorkflowTransferRecord,
} from '@/lib/workflows/import-export'
import { buildInitialSubBlockStates } from '@/lib/workflows/subblock-values'
import { getBlock } from '@/blocks/registry'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { InputResolver } from '@/executor/resolver/resolver'
import { Serializer } from '@/serializer'
import { parseWorkflowJson } from './importer'

vi.unmock('@/blocks/registry')

const createWorkflowState = () => ({
  blocks: {
    block_1: {
      id: 'block_1',
      type: 'agent',
      name: 'Agent 1',
      position: { x: 0, y: 0 },
      subBlocks: {},
      outputs: {},
      enabled: true,
    },
  },
  edges: [],
  loops: {},
  parallels: {},
})

describe('workflow json importer', () => {
  it.each(['source(1)', 'source', 'loop', 'parallel'])('remaps %s references', (sourceId) => {
    const base = createWorkflowState()
    const source = { ...base.blocks.block_1, id: sourceId, name: 'Source' }
    const consumer = { ...base.blocks.block_1, id: 'consumer', name: 'Consumer' }
    consumer.subBlocks = {
      tools: {
        id: 'tools',
        type: 'tool-input',
        value: [
          {
            params: {
              query: `<${sourceId}.result>`,
              byName: '<source.nested.result>',
              index: `<${sourceId}.index>`,
              all: `<${sourceId}>`,
              untouched: '<source111.result>',
              ['__proto__']: { query: `<${sourceId}.result>` },
            },
          },
        ],
      },
    }
    const state = {
      ...base,
      direction: 'LR' as const,
      blocks: {
        'source.nested': { ...base.blocks.block_1, id: 'source.nested', name: 'Other' },
        [source.id]: source,
        consumer,
      },
      edges: [{ id: 'edge', source: source.id, target: consumer.id }],
      variables: {
        size: {
          id: 'size',
          name: 'size',
          type: 'number' as const,
          value: 3,
          workflowId: 'original',
        },
      },
    }
    const exported = createWorkflowExportFile({ workflow: { name: 'Round trip', state } })
    const { data, errors } = parseWorkflowJson(JSON.stringify(exported))
    expect(errors).toEqual([])
    const imported = data!.state
    const importedSource = Object.values(imported.blocks).find((block) => block.name === 'Source')!
    const importedConsumer = Object.values(imported.blocks).find(
      (block) => block.name === 'Consumer'
    )!
    expect(imported.direction).toBe('LR')
    expect(imported.variables).toEqual(state.variables)
    expect(importedSource.id).not.toBe(source.id)
    expect(importedConsumer.subBlocks.tools.value).toEqual([
      {
        params: {
          query: `<${importedSource.id}.result>`,
          byName: `<${sourceId === 'source' ? importedSource.id : 'source'}.nested.result>`,
          index: `<${importedSource.id}.index>`,
          all: `<${importedSource.id}>`,
          untouched: '<source111.result>',
          ['__proto__']: { query: `<${importedSource.id}.result>` },
        },
      },
    ])
    const params = (importedConsumer.subBlocks.tools.value as any[])[0].params
    expect(Object.hasOwn(params, '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(params)).toBe(Object.prototype)
    const serialized = new Serializer().serializeWorkflow(
      imported.blocks,
      imported.edges,
      imported.loops
    )
    const resolver = new InputResolver(
      serialized,
      {},
      imported.variables,
      new Map([[importedConsumer.id, new Set([importedSource.id])]])
    )
    const context = createMockContext({
      workflow: serialized,
      blockStates: new Map([
        [importedSource.id, { output: { result: 'answer', nested: { result: 'nested answer' } } }],
      ]),
    })
    const resolved = resolver.resolveInputValue(
      'tools',
      importedConsumer.subBlocks.tools.value,
      serialized.blocks.find((block) => block.id === importedConsumer.id)!,
      context
    )[0].params
    expect(resolved.query).toBe('answer')
    expect(resolved.byName).toBe('nested answer')
  })

  it.each(['start', 'variable', 'START'])(
    'preserves system references when a block ID is %s',
    (id) => {
      const base = createWorkflowState()
      const value = `<${id}.input> <${id}>`
      const block = {
        ...base.blocks.block_1,
        id,
        subBlocks: { prompt: { id: 'prompt', type: 'long-input' as const, value } },
      }
      const exported = createWorkflowExportFile({
        workflow: { name: 'System references', state: { ...base, blocks: { [id]: block } } },
      })
      const { data, errors } = parseWorkflowJson(JSON.stringify(exported))
      expect(errors).toEqual([])
      const importedBlock = Object.values(data!.state.blocks)[0]
      expect(importedBlock.id).not.toBe(id)
      expect(importedBlock.subBlocks.prompt.value).toEqual(value)
    }
  )

  it.each([
    ['loop', true, true],
    ['loop', false, true],
    ['parallel', true, true],
    ['parallel', false, true],
    ['loop', true, false],
    ['loop', false, false],
    ['parallel', true, false],
    ['parallel', false, false],
  ] as const)(
    'preserves %s context references (collection=%s, metadata=%s)',
    (prefix, collection, metadata) => {
      const base = createWorkflowState()
      const block = {
        ...base.blocks.block_1,
        id: prefix,
        data: { parentId: 'container' },
        subBlocks: {
          systemPrompt: {
            id: 'systemPrompt',
            type: 'long-input' as const,
            value: `<${prefix}.index> <${prefix}.currentItem.key> <${prefix}.items> <${prefix}.result>`,
          },
        },
      }
      const container = {
        ...base.blocks.block_1,
        id: 'container',
        type: prefix,
        name: 'Container',
        subBlocks: buildInitialSubBlockStates(getBlock(prefix)!.subBlocks, {
          loopType: collection ? 'forEach' : 'for',
          parallelType: collection ? 'collection' : 'count',
          iterations: 1,
          count: 1,
        }) as WorkflowTransferRecord['state']['blocks'][string]['subBlocks'],
      }
      const state: WorkflowTransferRecord['state'] = {
        ...base,
        variables: {},
        blocks: { [prefix]: block, container },
        loops:
          prefix === 'loop'
            ? {
                container: {
                  id: 'container',
                  nodes: [prefix],
                  iterations: 1,
                  loopType: collection ? 'forEach' : 'for',
                },
              }
            : {},
        parallels:
          prefix === 'parallel'
            ? {
                container: {
                  id: 'container',
                  nodes: [prefix],
                  count: 1,
                  parallelType: collection ? 'collection' : 'count',
                },
              }
            : {},
      }
      const exported = createWorkflowExportFile({ workflow: { name: 'Context references', state } })
      const json = JSON.stringify(exported, (key, value) =>
        !metadata && (key === 'loops' || key === 'parallels') ? undefined : value
      )
      const { data, errors } = parseWorkflowJson(json)
      expect(errors).toEqual([])
      const importedBlock = Object.values(data!.state.blocks).find(
        (candidate) => candidate.type === 'agent'
      )!
      expect(importedBlock.subBlocks.systemPrompt.value).toBe(
        `<${prefix}.index> <${prefix}.currentItem.key> <${collection ? prefix : importedBlock.id}.items> <${importedBlock.id}.result>`
      )
    }
  )

  it.each([
    ['', ['Missing block name wait_1']],
    [' \t ', ['Missing block name wait_1']],
    [undefined, ['Missing block name wait_1']],
    ['Wait 1', []],
  ])('validates imported block name %j', (name, expectedErrors) => {
    const state = createWorkflowState()
    const blocks = Object.fromEntries(
      [name, 'Wait 2'].map((blockName, index) => {
        const id = `wait_${index + 1}`
        return [id, { ...state.blocks.block_1, id, type: 'wait', name: blockName }]
      })
    )
    const payload = {
      version: '1',
      fileType: 'tradingGooseExport',
      exportedAt: '2026-04-08T15:30:00.000Z',
      exportedFrom: 'workflowEditor',
      resourceTypes: ['workflows'],
      workflows: [{ name: 'Wait Workflow', state: { ...state, blocks } }],
    }

    const { data, errors } = parseWorkflowJson(JSON.stringify(payload), false)

    expect(errors).toEqual(expectedErrors)
    if (expectedErrors.length > 0) {
      expect(data).toBeNull()
    } else {
      expect(data?.state.blocks).toEqual(blocks)
    }
  })

  it('parses the unified workflow export format', () => {
    const payload = {
      version: '1',
      fileType: 'tradingGooseExport',
      exportedAt: '2026-04-08T15:30:00.000Z',
      exportedFrom: 'workflowEditor',
      resourceTypes: ['workflows'],
      skills: [],
      workflows: [
        {
          name: '  Primary Workflow  ',
          description: '  Workflow used for trading  ',
          state: createWorkflowState(),
        },
      ],
      customTools: [],
      watchlists: [],
      indicators: [],
    }

    const { data, errors } = parseWorkflowJson(JSON.stringify(payload), false)

    expect(errors).toEqual([])
    expect(data).not.toBeNull()
    expect(data).toMatchObject({
      name: 'Primary Workflow',
      description: 'Workflow used for trading',
      state: {
        blocks: {
          block_1: {
            id: 'block_1',
          },
        },
      },
    })
  })

  it('parses the mixed workflow export format and keeps embedded skills', () => {
    const payload = {
      version: '1',
      fileType: 'tradingGooseExport',
      exportedAt: '2026-04-08T15:30:00.000Z',
      exportedFrom: 'workflowEditor',
      resourceTypes: ['workflows', 'skills'],
      skills: [
        {
          name: 'Market Research',
          description: 'Investigate the market.',
          content: 'Use multiple trusted sources.',
        },
      ],
      workflows: [
        {
          name: '  Primary Workflow  ',
          description: '  Workflow used for trading  ',
          state: createWorkflowState(),
        },
      ],
      customTools: [],
      watchlists: [],
      indicators: [],
    }

    const { data, errors } = parseWorkflowJson(JSON.stringify(payload), false)

    expect(errors).toEqual([])
    expect(data).not.toBeNull()
    expect(data).toMatchObject({
      name: 'Primary Workflow',
      description: 'Workflow used for trading',
      skills: [
        {
          name: 'Market Research',
          description: 'Investigate the market.',
          content: 'Use multiple trusted sources.',
        },
      ],
      state: {
        blocks: {
          block_1: {
            id: 'block_1',
          },
        },
      },
    })
  })

  it('rejects mixed workflow export files without embedded skills', () => {
    const payload = {
      version: '1',
      fileType: 'tradingGooseExport',
      exportedAt: '2026-04-08T15:30:00.000Z',
      exportedFrom: 'workflowEditor',
      resourceTypes: ['workflows', 'skills'],
      workflows: [
        {
          name: 'Primary Workflow',
          description: 'Workflow used for trading',
          state: createWorkflowState(),
        },
      ],
      customTools: [],
      watchlists: [],
      indicators: [],
    }

    const { data, errors } = parseWorkflowJson(JSON.stringify(payload), false)

    expect(data).toBeNull()
    expect(errors.some((error) => error.includes('At least one skill is required'))).toBe(true)
  })

  it('rejects mixed workflow export files with duplicate normalized skill names', () => {
    const payload = {
      version: '1',
      fileType: 'tradingGooseExport',
      exportedAt: '2026-04-08T15:30:00.000Z',
      exportedFrom: 'workflowEditor',
      resourceTypes: ['workflows', 'skills'],
      skills: [
        {
          name: '  Market Research  ',
          description: 'Investigate the market.',
          content: 'Use multiple trusted sources.',
        },
        {
          name: 'Market Research',
          description: 'Investigate the market further.',
          content: 'Review catalysts.',
        },
      ],
      workflows: [
        {
          name: 'Primary Workflow',
          description: 'Workflow used for trading',
          state: createWorkflowState(),
        },
      ],
      customTools: [],
      watchlists: [],
      indicators: [],
    }

    const { data, errors } = parseWorkflowJson(JSON.stringify(payload), false)

    expect(data).toBeNull()
    expect(errors.some((error) => error.includes('Duplicate skill name'))).toBe(true)
  })

  it('rejects invalid workflow envelopes', () => {
    const payload = {
      version: '1',
      fileType: 'wrongFileType',
      exportedAt: '2026-04-08T15:30:00.000Z',
      exportedFrom: 'workflowEditor',
      resourceTypes: ['skills'],
      workflows: [
        {
          name: 'Primary Workflow',
          state: createWorkflowState(),
        },
      ],
    }

    const { data, errors } = parseWorkflowJson(JSON.stringify(payload), false)

    expect(data).toBeNull()
    expect(errors[0]).toContain('Unsupported JSON format')
  })

  it('resolves imported workflow names without duplicating the imported marker', () => {
    const resolvedName = resolveImportedWorkflowName('Primary Workflow (imported)', [
      'Primary Workflow (imported)',
      'Primary Workflow (imported) 1',
    ])

    expect(resolvedName).toBe('Primary Workflow (imported) 2')
  })
})
