import { describe, expect, it, vi } from 'vitest'
import {
  createWorkflowExportFile,
  parseImportedWorkflowFile,
  remapVariableIds,
  resolveImportedWorkflowName,
} from '@/lib/workflows/import-export'
import { getBlock } from '@/blocks/registry'
import type { WorkflowState } from '@/stores/workflows/workflow/types'

vi.unmock('@/blocks/registry')

const createWorkflowState = (): WorkflowState => ({
  blocks: {
    block_1: {
      id: 'block_1',
      type: 'agent',
      name: 'Workflow Block',
      position: { x: 0, y: 0 },
      subBlocks: {
        apiKey: {
          id: 'apiKey',
          type: 'text',
          value: 'secret-value',
        },
      },
      outputs: {},
      enabled: true,
    },
  },
  edges: [],
  loops: {},
  parallels: {},
})

const createWorkflowStateWithSkills = (): WorkflowState => ({
  blocks: {
    block_1: {
      id: 'block_1',
      type: 'agent',
      name: 'Workflow Block',
      position: { x: 0, y: 0 },
      subBlocks: {
        skills: {
          id: 'skills',
          type: 'skill-input',
          value: [
            {
              skillId: 'skill-1',
              name: 'Market Research',
            },
            {
              skillId: 'skill-2',
              name: 'Market Research',
            },
          ] as any,
        },
        apiKey: {
          id: 'apiKey',
          type: 'text',
          value: 'secret-value',
        },
      },
      outputs: {},
      enabled: true,
    },
  },
  edges: [],
  loops: {},
  parallels: {},
})

describe('workflow import/export helpers', () => {
  it.each(['threshold', '__proto__'])('exports settings with variable %s', (id) => {
    const state = {
      ...createWorkflowState(),
      direction: 'LR' as const,
      variables: {
        [id]: {
          id,
          workflowId: 'source',
          name: 'threshold',
          type: 'number' as const,
          value: 12,
        },
      },
    }
    for (const [id, value] of Object.entries({
      maxTokens: 4096,
      authType: 'bearer',
      tagFilters: '["tag-a"]',
      documentTags: '["tag-b"]',
    }))
      state.blocks.block_1.subBlocks[id] = { id, type: 'short-input', value }
    const original = structuredClone(state)
    const payload = createWorkflowExportFile({
      exportedFrom: 'workflowEditor',
      workflow: {
        name: '  Primary Workflow  ',
        description: '  Workflow used for trading  ',
        state,
      },
    })

    expect(payload).toMatchObject({
      version: '1',
      fileType: 'tradingGooseExport',
      exportedAt: expect.any(String),
      exportedFrom: 'workflowEditor',
      resourceTypes: ['workflows'],
      skills: [],
      workflows: [
        {
          name: 'Primary Workflow',
          description: 'Workflow used for trading',
          state: {
            blocks: {
              block_1: {
                subBlocks: {
                  apiKey: {
                    value: '',
                  },
                },
              },
            },
          },
        },
      ],
      customTools: [],
      watchlists: [],
      indicators: [],
    })
    const expected = structuredClone(original)
    expected.blocks.block_1.subBlocks.apiKey.value = ''
    expect(payload.workflows[0].state).toEqual(expected)
    expect(parseImportedWorkflowFile(payload).data?.state).toEqual(expected)
    const remapped = remapVariableIds(original.variables, 'imported')
    expect(Object.hasOwn(remapped, id)).toBe(true)
    expect(Object.getPrototypeOf(remapped)).toBe(Object.prototype)
    expect(JSON.parse(JSON.stringify(remapped))).toEqual({
      [id]: { ...original.variables[id], workflowId: 'imported' },
    })
    expect(state).toEqual(original)
  })

  it.each([
    ['qdrant', 'apiKey'],
    ['ssh', 'password'],
    ['zoom', 'password'],
    ['gmail', 'credential'],
  ])('omits %s %s from blocks and Agent tools', (type, id) => {
    const state = createWorkflowState()
    const definition = getBlock(type)!
    const block = state.blocks.block_1
    block.type = type
    block.subBlocks = {
      [id]: {
        id,
        type: definition.subBlocks.find((field) => field.id === id)!.type,
        value: 'fake-secret',
      },
    }
    const tool = {
      type,
      toolId: definition.tools.access[0],
      instanceId: 'tool-1',
      params: { [id]: 'fake-secret', query: 'keep' },
    }
    state.blocks.agent = {
      ...block,
      id: 'agent',
      name: 'Agent',
      type: 'agent',
      subBlocks: { tools: { id: 'tools', type: 'tool-input', value: [tool] as any } },
    }
    const original = structuredClone(state)
    const exported = createWorkflowExportFile({ workflow: { name: 'Workflow', state } })
      .workflows[0].state
    expect(exported.blocks.block_1.subBlocks[id]).toEqual({ ...block.subBlocks[id], value: '' })
    expect(exported.blocks.agent.subBlocks.tools.value).toEqual([
      { ...tool, params: { ...tool.params, [id]: '' } },
    ])
    expect(state).toEqual(original)
  })

  it('exports workflow skills into the mixed unified format and resolves duplicate names', () => {
    const payload = createWorkflowExportFile({
      exportedFrom: 'workflowEditor',
      workflow: {
        name: 'Primary Workflow',
        description: 'Workflow used for trading',
        state: createWorkflowStateWithSkills(),
      },
      skills: [
        {
          id: 'skill-1',
          name: '  Market Research  ',
          description: '  Research the market before execution.  ',
          content: 'Review catalysts and confirm direction.',
        },
        {
          id: 'skill-2',
          name: 'Market Research',
          description: 'Investigate the market before execution.',
          content: 'Follow the premarket checklist.',
        },
      ],
    })

    expect(payload.resourceTypes).toEqual(['workflows', 'skills'])
    expect(payload.skills).toEqual([
      {
        name: 'Market Research',
        description: 'Research the market before execution.',
        content: 'Review catalysts and confirm direction.',
      },
      {
        name: 'Market Research (imported) 1',
        description: 'Investigate the market before execution.',
        content: 'Follow the premarket checklist.',
      },
    ])
    expect(payload.workflows[0]?.state.blocks).toMatchObject({
      block_1: {
        subBlocks: {
          skills: {
            value: [
              {
                skillId: 'skill-1',
                name: 'Market Research',
              },
              {
                skillId: 'skill-2',
                name: 'Market Research (imported) 1',
              },
            ],
          },
        },
      },
    })
  })

  it('parses unified workflow import files and keeps the workflow payload', () => {
    const parsed = parseImportedWorkflowFile({
      version: '1',
      fileType: 'tradingGooseExport',
      exportedAt: '2026-04-08T15:30:00.000Z',
      exportedFrom: 'workflowEditor',
      resourceTypes: ['workflows', 'skills'],
      skills: [
        {
          name: 'Ignore me',
          description: 'Ignore this skill.',
          content: 'Use this skill only for tests.',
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
    })

    expect(parsed.errors).toEqual([])
    expect(parsed.data).toMatchObject({
      name: 'Primary Workflow',
      description: 'Workflow used for trading',
      skills: [
        {
          name: 'Ignore me',
          description: 'Ignore this skill.',
          content: 'Use this skill only for tests.',
        },
      ],
      state: {
        blocks: {
          block_1: {
            subBlocks: {
              apiKey: {
                value: 'secret-value',
              },
            },
          },
        },
      },
    })
  })

  it('ignores generated workflow presentation color in transfer records', () => {
    expect(
      parseImportedWorkflowFile({
        version: '1',
        fileType: 'tradingGooseExport',
        exportedAt: '2026-04-08T15:30:00.000Z',
        exportedFrom: 'workflowEditor',
        resourceTypes: ['workflows'],
        workflows: [
          {
            name: 'Primary Workflow',
            color: '#3972F6',
            state: createWorkflowState(),
          },
        ],
      }).errors
    ).toEqual([])
  })

  it('renames duplicate imported workflows with the imported marker', () => {
    expect(
      resolveImportedWorkflowName('Primary Workflow', [
        'Primary Workflow',
        'Primary Workflow (imported) 1',
      ])
    ).toBe('Primary Workflow (imported) 2')
  })

  it('keeps the imported marker only once when the incoming name already includes it', () => {
    expect(
      resolveImportedWorkflowName('Primary Workflow (imported)', [
        'Primary Workflow (imported)',
        'Primary Workflow (imported) 1',
      ])
    ).toBe('Primary Workflow (imported) 2')
  })
})
