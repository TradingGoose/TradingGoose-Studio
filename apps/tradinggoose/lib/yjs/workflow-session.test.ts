import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { buildInitialSubBlockStates } from '@/lib/workflows/subblock-values'
import { AgentBlock } from '@/blocks/blocks/agent'
import { FunctionBlock } from '@/blocks/blocks/function'
import { LoopBlock } from '@/blocks/blocks/loop'
import { ParallelContainerBlock } from '@/blocks/blocks/parallel_container'
import { TtsBlock } from '@/blocks/blocks/tts'
import { WaitBlock } from '@/blocks/blocks/wait'
import { getBlock } from '@/blocks/registry'
import { Serializer } from '@/serializer'
import type { BlockState } from '@/stores/workflows/workflow/types'
import { generateLoopBlocks, generateParallelBlocks } from '@/stores/workflows/workflow/utils'
import {
  TOOL_LIST_ID,
  validateWorkflowToolLists,
  WORKFLOW_BLOCK_DELETED,
  WORKFLOW_BLOCK_STATE,
  WORKFLOW_SUB_BLOCK_FIELDS,
} from './workflow-serializers'
import {
  createBuiltinToolInstanceId,
  createWorkflowSnapshot,
  extractPersistedStateFromDoc,
  getToolInputFields,
  materializeWorkflowBlockFields,
  readWorkflowBlocks,
  readWorkflowSnapshot,
  readWorkflowSnapshotCloned,
  readWorkflowSubBlockFieldsMap,
  readWorkflowSubBlockFieldValue,
  readWorkflowTextField,
  setWorkflowBlock,
  setWorkflowState,
  setWorkflowSubBlockValues,
} from './workflow-session'

vi.unmock('@/blocks/registry')

describe('workflow session fields', () => {
  it('validates tool map changes without reading tool lists on text edits or node moves', () => {
    const doc = new Y.Doc()
    const fields = new Y.Map()
    readWorkflowSubBlockFieldsMap(doc).set('agent', fields)
    fields.set(WORKFLOW_BLOCK_STATE, { type: 'agent', name: 'Agent' })
    const script = new Y.Text()
    const tools = new Y.Map([[TOOL_LIST_ID, 'list-1']])
    fields.set('script', script)
    fields.set('tools', tools)
    const readList = vi.spyOn(tools, 'get')
    const readWorkflow = vi.spyOn(doc.getMap('workflow'), 'get')
    doc.transact((transaction) => {
      script.insert(0, 'text')
      validateWorkflowToolLists(getToolInputFields, doc, transaction)
    })
    expect(readWorkflow).not.toHaveBeenCalled()
    doc.transact((transaction) => {
      script.insert(0, 'a')
      fields.set(WORKFLOW_BLOCK_STATE, { type: 'agent', name: 'Agent', position: { x: 20, y: 5 } })
      validateWorkflowToolLists(getToolInputFields, doc, transaction)
    })
    expect(readList).not.toHaveBeenCalled()
    doc.transact((transaction) => {
      fields.set('skills', [])
      validateWorkflowToolLists(getToolInputFields, doc, transaction)
    })
    expect(() =>
      doc.transact((transaction) => {
        tools.delete(TOOL_LIST_ID)
        validateWorkflowToolLists(getToolInputFields, doc, transaction)
      })
    ).toThrow('Workflow tool list is missing its shared identity')
    expect(() =>
      doc.transact((transaction) => {
        fields.set('tools', [])
        validateWorkflowToolLists(getToolInputFields, doc, transaction)
      })
    ).toThrow('Missing workflow tool list')
    fields.set(WORKFLOW_BLOCK_DELETED, true)
    fields.set('tools', new Y.Map())
    validateWorkflowToolLists(getToolInputFields, doc)
    expect(() =>
      doc.transact((transaction) => {
        fields.delete(WORKFLOW_BLOCK_DELETED)
        validateWorkflowToolLists(getToolInputFields, doc, transaction)
      })
    ).toThrow('Workflow tool list is missing its shared identity')
    doc.destroy()
  })

  it('checks only the affected surviving blocks in a multi-block edit', () => {
    const doc = new Y.Doc()
    const blocks = readWorkflowSubBlockFieldsMap(doc)
    const addBlock = (id: string) => {
      const tools = new Y.Map<unknown>([[TOOL_LIST_ID, id]])
      const fields = new Y.Map<unknown>([
        [WORKFLOW_BLOCK_STATE, { type: 'agent', name: id }],
        ['tools', tools],
      ])
      blocks.set(id, fields)
      return { fields, tools, read: vi.spyOn(tools, 'get') }
    }
    const toolEdit = addBlock('tool-edit')
    const fieldEdit = addBlock('field-edit')
    const previous = addBlock('replaced')
    const removed = addBlock('removed')
    const untouched = addBlock('untouched')
    const readUntouchedFields = vi.spyOn(untouched.fields, 'values')

    doc.transact((transaction) => {
      toolEdit.tools.set(JSON.stringify(['builtin:serper', 1]), true)
      fieldEdit.fields.set('enabled', true)
      const replacement = addBlock('replaced')
      removed.fields.set(WORKFLOW_BLOCK_DELETED, true)
      validateWorkflowToolLists(getToolInputFields, doc, transaction)
      expect(replacement.read).toHaveBeenCalledWith(TOOL_LIST_ID)
    })
    expect(toolEdit.read).toHaveBeenCalledWith(TOOL_LIST_ID)
    expect(fieldEdit.read).toHaveBeenCalledWith(TOOL_LIST_ID)
    expect(previous.read).not.toHaveBeenCalled()
    expect(removed.read).not.toHaveBeenCalled()
    expect(readUntouchedFields).not.toHaveBeenCalled()
    doc.destroy()
  })

  it('checks tool lists inside a newly received block', () => {
    const source = new Y.Doc()
    const fields = new Y.Map()
    readWorkflowSubBlockFieldsMap(source).set('agent', fields)
    fields.set(WORKFLOW_BLOCK_STATE, { type: 'agent' })
    fields.set('tools', new Y.Map())
    const candidate = new Y.Doc()
    expect(() =>
      candidate.transact((transaction) => {
        Y.applyUpdate(candidate, Y.encodeStateAsUpdate(source))
        validateWorkflowToolLists(getToolInputFields, candidate, transaction)
      })
    ).toThrow('Workflow tool list is missing its shared identity')
    candidate.destroy()
    source.destroy()
  })

  it('rejects a stored null block during incremental validation', () => {
    const doc = new Y.Doc()
    expect(() =>
      doc.transact((transaction) => {
        doc.getMap(WORKFLOW_SUB_BLOCK_FIELDS).set('agent', null)
        validateWorkflowToolLists(getToolInputFields, doc, transaction)
      })
    ).toThrow()
    doc.destroy()
  })

  it('rejects a whole-graph write before a reader can mistake it for an empty workflow', () => {
    const doc = new Y.Doc()
    expect(() =>
      doc.transact((transaction) => {
        doc.getMap('workflow').set('blocks', { agent: { type: 'agent' } })
        validateWorkflowToolLists(getToolInputFields, doc, transaction)
      })
    ).toThrow('Incompatible workflow block layout')
    expect(() => readWorkflowSnapshot(doc)).toThrow('Incompatible workflow block layout')
    doc.destroy()
  })

  it('materializes canonical fields, derives outputs, and preserves null and synthetic values', () => {
    const doc = new Y.Doc()
    setWorkflowState(
      doc,
      createWorkflowSnapshot({
        blocks: {
          block: {
            id: 'block',
            type: 'agent',
            name: 'Agent',
            enabled: true,
            position: { x: 0, y: 0 },
            outputs: {},
            subBlocks: {
              model: { id: 'model', type: 'combobox', value: 'openai/gpt-4.1' },
              responseFormat: { id: 'responseFormat', type: 'code', value: '' },
            },
          },
        },
      })
    )
    const responseFormat = JSON.stringify({
      type: 'object',
      properties: { symbol: { type: 'string' } },
    })
    const rawBlock = readWorkflowBlocks(doc).block
    setWorkflowSubBlockValues(doc, [
      { blockId: 'block', subBlockId: 'responseFormat', value: responseFormat },
      { blockId: 'block', subBlockId: '_toolSchema', value: { enabled: true } },
      { blockId: 'block', subBlockId: '_empty', value: null },
    ])
    setWorkflowSubBlockValues(doc, [
      {
        blockId: 'block',
        subBlockId: 'tool_code',
        value: 'return 1',
        collaborative: true,
      },
    ])
    expect(readWorkflowBlocks(doc).block).toBe(rawBlock)

    const snapshot = readWorkflowSnapshot(doc)
    expect(snapshot.blocks.block.subBlocks.responseFormat.value).toBe(responseFormat)
    expect(snapshot.blocks.block.outputs).toEqual({ symbol: 'string' })
    expect(snapshot.blocks.block.subBlocks._toolSchema.value).toEqual({ enabled: true })
    expect(snapshot.blocks.block.subBlocks._empty.value).toBeNull()
    expect(readWorkflowSubBlockFieldValue(doc, 'block', '_empty')).toBeNull()
    expect(readWorkflowSubBlockFieldValue(doc, 'block', 'missing')).toBeUndefined()
    expect(readWorkflowTextField(doc, 'block', 'tool_code')?.toString()).toBe('return 1')
    doc.destroy()
  })

  it('keeps existing Y.Text entries in sync when workflow state is replaced', () => {
    const doc = new Y.Doc()
    const textFields = new Y.Map()
    readWorkflowSubBlockFieldsMap(doc).set('block-1', textFields)

    const staleText = new Y.Text()
    staleText.insert(0, 'stale')
    textFields.set('code', staleText)

    setWorkflowState(doc, {
      blocks: {
        'block-1': {
          id: 'block-1',
          type: 'script',
          name: 'Script',
          enabled: true,
          position: { x: 0, y: 0 },
          subBlocks: {
            code: {
              id: 'code',
              type: 'code',
              value: 'fresh',
            },
          },
          outputs: {},
        },
      },
      edges: [],
      loops: {},
      parallels: {},
    })

    expect(textFields.get('code')).toBe(staleText)
    expect(staleText.toString()).toBe('fresh')
    expect(readWorkflowSnapshot(doc).blocks['block-1']?.subBlocks?.code?.value).toBe('fresh')
  })

  it.each(['undo', 'replace'] as const)(
    'isolates replacements but retains original field identities on %s',
    (restoration) => {
      for (const beforeRestoration of [true, false]) {
        const doc = new Y.Doc()
        const peer = new Y.Doc()
        const state = createWorkflowSnapshot({
          blocks: {
            block: {
              id: 'block',
              type: 'function',
              name: 'Function',
              position: { x: 0, y: 0 },
              enabled: true,
              outputs: {},
              subBlocks: { code: { id: 'code', type: 'code', value: 'original' } },
            },
          },
        })
        setWorkflowState(doc, state)
        const originalId = readWorkflowSnapshot(doc).blocks.block.data?.instanceId
        expect(originalId).toEqual(expect.any(String))
        // Full saves without instance metadata must keep the active identity.
        setWorkflowState(doc, state)
        expect(readWorkflowSnapshot(doc).blocks.block.data?.instanceId).toBe(originalId)
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
        const originalFields = readWorkflowSubBlockFieldsMap(doc).get('block')
        const undo = new Y.UndoManager(readWorkflowSubBlockFieldsMap(doc), {
          trackedOrigins: new Set(['user']),
        })
        const beforeEdit = Y.encodeStateVector(peer)
        readWorkflowTextField(peer, 'block', 'code')!.insert(8, ' delayed')
        const delayed = Y.encodeStateAsUpdate(peer, beforeEdit)
        setWorkflowState(doc, createWorkflowSnapshot(), 'user')
        if (beforeRestoration) Y.applyUpdate(doc, delayed)
        if (restoration === 'undo') undo.undo()
        else {
          const replacement = readWorkflowSnapshotCloned(peer)
          replacement.blocks.block.subBlocks.code.value = 'replacement'
          setWorkflowState(doc, replacement)
        }
        expect(readWorkflowSubBlockFieldsMap(doc).get('block') === originalFields).toBe(
          restoration === 'undo'
        )
        if (!beforeRestoration) Y.applyUpdate(doc, delayed)
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
        for (const candidate of [doc, peer]) {
          validateWorkflowToolLists(getToolInputFields, candidate)
          expect(readWorkflowSnapshot(candidate).blocks.block.data?.instanceId === originalId).toBe(
            restoration === 'undo'
          )
          expect(readWorkflowSubBlockFieldValue(candidate, 'block', 'code')).toBe(
            restoration === 'undo' ? 'original delayed' : 'replacement'
          )
        }
        const rebuilt = new Y.Doc()
        setWorkflowState(
          rebuilt,
          extractPersistedStateFromDoc(doc, 'storage'),
          undefined,
          'storage'
        )
        expect(readWorkflowSnapshot(rebuilt).blocks.block.data?.instanceId).toBe(
          readWorkflowSnapshot(doc).blocks.block.data?.instanceId
        )
        rebuilt.destroy()
        undo.destroy()
        doc.destroy()
        peer.destroy()
      }
    }
  )

  it.each([
    [LoopBlock, 'iterations', '8', {}, false, false],
    [ParallelContainerBlock, 'count', '9', {}, false, false],
    [WaitBlock, 'timeValue', '<variable.delay>', {}, false, false],
    [TtsBlock, 'voice', 'alloy', { provider: 'openai' }, false, false],
    [TtsBlock, 'voice', 'cartesia-voice', { provider: 'cartesia' }, false, false],
    [
      getBlock('servicenow')!,
      'fields',
      '{}',
      { operation: 'servicenow_create_record' },
      true,
      false,
    ],
    [
      getBlock('webflow')!,
      'collectionId',
      'collection',
      { selectedTriggerId: 'webflow_collection_item_created' },
      false,
      false,
    ],
    [
      getBlock('webflow')!,
      'collectionId',
      'collection',
      { selectedTriggerId: 'webflow_collection_item_created' },
      false,
      true,
    ],
  ] as const)(
    'keeps field storage stable across widget variants (case %#)',
    (config, fieldId, value, params, collaborative, triggerMode) => {
      const doc = new Y.Doc()
      const block: BlockState = {
        id: 'block',
        type: config.type,
        name: config.name,
        position: { x: 0, y: 0 },
        enabled: true,
        triggerMode,
        outputs: {},
        subBlocks: buildInitialSubBlockStates(config.subBlocks, {
          ...params,
          [fieldId]: value,
        }) as BlockState['subBlocks'],
      }
      const state = createWorkflowSnapshot({ blocks: { block } })
      setWorkflowState(doc, state)
      const textFields = readWorkflowSubBlockFieldsMap(doc).get('block')!
      expect(textFields.get(fieldId) instanceof Y.Text).toBe(collaborative)
      expect(readWorkflowSubBlockFieldValue(doc, 'block', fieldId)).toBe(value)
      expect(readWorkflowSnapshot(doc).blocks.block.subBlocks[fieldId].value).toBe(value)
      expect(extractPersistedStateFromDoc(doc).blocks.block.subBlocks[fieldId].value).toBe(value)
      setWorkflowSubBlockValues(doc, [
        {
          blockId: 'block',
          subBlockId: fieldId,
          value,
          collaborative: !collaborative,
        },
      ])
      expect(textFields.get(fieldId) instanceof Y.Text).toBe(collaborative)
      doc.destroy()
    }
  )

  it('scopes synchronized Agent reads to their fields and preserves derived outputs', () => {
    const seed = new Y.Doc()
    const blocks = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => {
        const id = `agent-${index}`
        return [
          id,
          {
            id,
            type: 'agent',
            name: id,
            data: index === 0 ? { parentId: 'agent-99' } : undefined,
            enabled: true,
            position: { x: 0, y: 0 },
            outputs: {},
            subBlocks: buildInitialSubBlockStates(AgentBlock.subBlocks, {
              model: 'openai/gpt-4.1',
            }) as BlockState['subBlocks'],
          },
        ]
      })
    )
    setWorkflowState(seed, createWorkflowSnapshot({ blocks }))
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed))
    const rawBlocks = readWorkflowBlocks(doc)
    expect(readWorkflowSubBlockFieldValue(doc, 'agent-0', 'tools')).not.toBe(
      rawBlocks['agent-0'].subBlocks.tools.value
    )
    expect(readWorkflowSnapshot(doc).blocks['agent-0']).toBe(rawBlocks['agent-0'])
    const responseFormat = JSON.stringify({
      type: 'object',
      properties: { symbol: { type: 'string' } },
    })
    doc.transact(() => {
      setWorkflowSubBlockValues(doc, [
        { blockId: 'agent-0', subBlockId: 'responseFormat', value: responseFormat },
        { blockId: 'agent-0', subBlockId: '_toolSchema', value: { enabled: true } },
        { blockId: 'agent-0', subBlockId: '_empty', value: null },
      ])
      expect(
        materializeWorkflowBlockFields(readWorkflowSubBlockFieldsMap(doc).get('agent-0'))?.subBlocks
          ._toolSchema.value
      ).toEqual({ enabled: true })
    })
    const fields = readWorkflowSubBlockFieldsMap(doc)
    let visited = 0
    let fieldCount = 0
    const scans = [...fields.values()].map((blockFields) => {
      fieldCount += blockFields.size
      const entries = blockFields.entries.bind(blockFields)
      return vi.spyOn(blockFields, 'entries').mockImplementation(function* () {
        for (const entry of entries()) {
          visited++
          yield entry
        }
      })
    })

    for (const [id, block] of Object.entries(rawBlocks)) {
      const materialized = materializeWorkflowBlockFields(fields.get(id))!
      if (id === 'agent-0') {
        expect(materialized.outputs).toEqual({ symbol: 'string' })
        expect(materialized.subBlocks._empty.value).toBeNull()
      } else {
        expect(materialized).toBe(block)
        expect(materialized.outputs).toBe(block.outputs)
      }
    }
    expect(visited).toBeLessThanOrEqual(fieldCount)
    visited = 0
    const snapshot = readWorkflowSnapshot(doc)
    expect(visited).toBeLessThanOrEqual(fieldCount)
    expect(snapshot.blocks['agent-0'].subBlocks.responseFormat.value).toBe(responseFormat)
    expect(snapshot.blocks['agent-0'].outputs).toEqual({ symbol: 'string' })
    const ids = Object.keys(snapshot.blocks)
    expect(ids).toHaveLength(100)
    expect(ids.indexOf('agent-99')).toBeLessThan(ids.indexOf('agent-0'))
    for (const scan of scans) scan.mockRestore()

    const tools = [{ toolId: 'tool', params: { symbols: ['NVDA'], limit: 1 } }]
    setWorkflowSubBlockValues(seed, [{ blockId: 'agent-1', subBlockId: 'tools', value: tools }])
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed))
    const updated = readWorkflowSnapshot(doc)
    expect(updated.blocks['agent-1']).not.toBe(rawBlocks['agent-1'])
    expect(updated.blocks['agent-1'].subBlocks.tools.value).toEqual([
      { ...tools[0], instanceId: expect.any(String) },
    ])
    expect(updated.blocks['agent-2']).toBe(rawBlocks['agent-2'])
    expect(readWorkflowSnapshot(doc).blocks['agent-2']).toBe(updated.blocks['agent-2'])

    const onUpdate = vi.fn()
    doc.on('update', onUpdate)
    setWorkflowSubBlockValues(doc, [
      {
        blockId: 'agent-1',
        subBlockId: 'tools',
        value: [{ params: { limit: 1, symbols: ['NVDA'] }, toolId: 'tool' }],
      },
    ])
    expect(onUpdate).not.toHaveBeenCalled()
    doc.destroy()
    seed.destroy()
  })

  it('merges concurrent edits to separate block fields, tool parameters and tool expansion', () => {
    const seed = new Y.Doc()
    const block: BlockState = {
      id: 'block',
      type: 'agent',
      name: 'Agent',
      enabled: true,
      position: { x: 0, y: 0 },
      subBlocks: {},
      outputs: {},
    }
    const state = createWorkflowSnapshot({
      blocks: { block, agent: { ...block, id: 'agent', name: 'Other Agent' } },
    })
    setWorkflowState(seed, state)
    const sharedTools = readWorkflowSubBlockFieldsMap(seed).get('block')!.get('tools')
    expect(sharedTools).toBeInstanceOf(Y.Map)
    setWorkflowState(seed, state)
    expect(readWorkflowSubBlockFieldsMap(seed).get('block')!.get('tools')).toBe(sharedTools)
    const toolField = { blockId: 'agent', subBlockId: 'tools' }
    setWorkflowSubBlockValues(seed, [
      {
        ...toolField,
        value: [{ toolId: 'lookup', params: {}, isExpanded: true, usageControl: 'auto' }],
      },
    ])
    const initial = Y.encodeStateAsUpdate(seed)
    const peers = ['first', 'second'].map((key, index) => {
      const peer = new Y.Doc()
      Y.applyUpdate(peer, initial)
      const [tool] = readWorkflowSubBlockFieldValue(peer, 'agent', 'tools')
      const instanceId = createBuiltinToolInstanceId(peer, 'block', 'tools', key)
      setWorkflowSubBlockValues(peer, [
        { blockId: 'block', subBlockId: key, value: index },
        { blockId: 'block', subBlockId: 'tools', value: [{ type: key, toolId: key, instanceId }] },
        {
          ...toolField,
          value: [
            {
              ...tool,
              ...(index === 0 ? { usageControl: 'none' } : { isExpanded: false }),
              params: { ...tool.params, [key]: index },
            },
          ],
        },
      ])
      return peer
    })
    for (const peer of peers) Y.applyUpdate(seed, Y.encodeStateAsUpdate(peer))
    for (const peer of peers) {
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(seed))
      const { block, agent } = extractPersistedStateFromDoc(peer).blocks
      expect(block.subBlocks).toMatchObject({ first: { value: 0 }, second: { value: 1 } })
      expect(
        readWorkflowSubBlockFieldValue(peer, 'block', 'tools').map(
          (row: { toolId: string }) => row.toolId
        )
      ).toEqual(['first', 'second'])
      expect(agent.subBlocks.tools.value).toMatchObject([
        { params: { first: 0, second: 1 }, usageControl: 'none', isExpanded: false },
      ])
      peer.destroy()
    }
    seed.destroy()
  })

  it('keeps an explicitly selected Slack channel when a workflow save changes its credential', () => {
    const doc = new Y.Doc()
    for (const credential of ['credential-a', 'credential-b']) {
      const tool = {
        instanceId: 'slack-1',
        type: 'slack',
        toolId: 'slack_message',
        operation: 'send',
        params: { credential, channel: 'C123' },
      }
      const agent: BlockState = {
        id: 'agent',
        type: 'agent',
        name: 'Agent',
        enabled: true,
        position: { x: 0, y: 0 },
        outputs: {},
        subBlocks: buildInitialSubBlockStates(AgentBlock.subBlocks, {
          tools: [tool],
        }) as BlockState['subBlocks'],
      }
      setWorkflowState(doc, createWorkflowSnapshot({ blocks: { agent } }))
      expect(extractPersistedStateFromDoc(doc).blocks.agent.subBlocks.tools.value).toEqual([tool])
    }
    doc.destroy()
  })

  it('merges singleton edits and isolates replacements from stale edits and removals', () => {
    const first = new Y.Doc()
    const second = new Y.Doc()
    first.clientID = 1
    second.clientID = 2
    const agent: BlockState = {
      id: 'agent',
      type: 'agent',
      name: 'Agent',
      enabled: true,
      position: { x: 0, y: 0 },
      outputs: {},
      subBlocks: { tools: { id: 'tools', type: 'tool-input', value: [] } },
    }
    setWorkflowState(first, createWorkflowSnapshot({ blocks: { agent } }))
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first))
    const sync = () => {
      Y.applyUpdate(first, Y.encodeStateAsUpdate(second))
      Y.applyUpdate(second, Y.encodeStateAsUpdate(first))
    }
    const write = (doc: Y.Doc, value: unknown[]) =>
      setWorkflowSubBlockValues(doc, [{ blockId: 'agent', subBlockId: 'tools', value }])
    const newSerper = (doc: Y.Doc) => ({
      instanceId: createBuiltinToolInstanceId(doc, 'agent', 'tools', 'serper'),
      type: 'serper',
      toolId: 'serper_search',
      params: { type: 'search' },
      usageControl: 'auto',
    })
    const serper = newSerper(first)
    for (const doc of [first, second]) write(doc, [newSerper(doc)])
    write(first, [{ ...serper, params: { type: 'news' } }])
    write(second, [{ ...serper, usageControl: 'none' }])
    sync()
    const [previous] = readWorkflowSubBlockFieldValue(second, 'agent', 'tools')
    expect(previous).toEqual({ ...serper, params: { type: 'news' }, usageControl: 'none' })

    write(first, [])
    write(first, [serper])
    write(second, [{ ...previous, params: { ...previous.params, apiKey: 'stale-test-key' } }])
    sync()
    for (const doc of [first, second]) {
      expect(extractPersistedStateFromDoc(doc).blocks.agent.subBlocks.tools.value).toEqual([serper])
    }

    for (const [replacing, removing] of [
      [second, first],
      [first, second],
    ] as const) {
      const [original] = readWorkflowSubBlockFieldValue(removing, 'agent', 'tools')
      write(replacing, [])
      const next = newSerper(replacing)
      expect(next.instanceId).not.toBe(original.instanceId)
      write(replacing, [next])
      const configured = { ...next, params: { ...next.params, query: 'new search' } }
      write(replacing, [configured])
      write(removing, [])
      sync()
      for (const doc of [first, second]) {
        expect(readWorkflowSubBlockFieldValue(doc, 'agent', 'tools')).toEqual([configured])
      }
    }
    first.destroy()
    second.destroy()
  })

  it.each([
    [LoopBlock, 'while', 'whileCondition', 'false', 'true', 'loops'],
    [LoopBlock, 'doWhile', 'whileCondition', 'false', 'true', 'loops'],
    [LoopBlock, 'forEach', 'forEachItems', '["old"]', '["new"]', 'loops'],
    [ParallelContainerBlock, 'collection', 'distribution', '["old"]', '["new"]', 'parallels'],
  ] as const)(
    'derives canonical execution settings across concurrent edits (case %#)',
    (config, mode, fieldId, oldValue, newValue, mapKey) => {
      const container: BlockState = {
        id: 'container',
        type: config.type,
        name: 'Container',
        position: { x: 0, y: 0 },
        enabled: true,
        outputs: {},
        subBlocks: buildInitialSubBlockStates(config.subBlocks, {
          [config.type === 'loop' ? 'loopType' : 'parallelType']: mode,
          [fieldId]: oldValue,
        }) as BlockState['subBlocks'],
      }
      const seed = new Y.Doc()
      seed.clientID = 1
      const blocks = { container }
      setWorkflowState(seed, {
        blocks,
        edges: [],
        loops: generateLoopBlocks(blocks),
        parallels: generateParallelBlocks(blocks),
      })
      const initialUpdate = Y.encodeStateAsUpdate(seed)
      const initialVector = Y.encodeStateVector(seed)
      const textClient = new Y.Doc()
      const graphClient = new Y.Doc()
      textClient.clientID = 2
      graphClient.clientID = 3
      for (const client of [textClient, graphClient]) Y.applyUpdate(client, initialUpdate)

      textClient.transact(() => {
        setWorkflowSubBlockValues(textClient, [
          { blockId: 'container', subBlockId: fieldId, value: newValue },
        ])
      }, 'user')
      graphClient.transact(() =>
        setWorkflowBlock(graphClient, 'unrelated', {
          ...container,
          id: 'unrelated',
          type: 'function',
          name: 'Unrelated',
          subBlocks: buildInitialSubBlockStates(FunctionBlock.subBlocks) as BlockState['subBlocks'],
        })
      )
      const textUpdate = Y.encodeStateAsUpdate(textClient, initialVector)
      const graphUpdate = Y.encodeStateAsUpdate(graphClient, initialVector)

      for (const updates of [
        [textUpdate, graphUpdate],
        [graphUpdate, textUpdate],
      ]) {
        const merged = new Y.Doc()
        Y.applyUpdate(merged, initialUpdate)
        for (const update of updates) Y.applyUpdate(merged, update)
        const onUpdate = vi.fn()
        merged.on('update', onUpdate)
        const snapshot = readWorkflowSnapshot(merged)
        const cloned = readWorkflowSnapshotCloned(merged)
        const persisted = extractPersistedStateFromDoc(merged)
        expect(onUpdate).not.toHaveBeenCalled()

        const restored = new Y.Doc()
        Y.applyUpdate(restored, Y.encodeStateAsUpdate(merged))
        for (const state of [snapshot, cloned, persisted, extractPersistedStateFromDoc(restored)]) {
          expect(state.blocks.container.subBlocks[fieldId].value).toBe(newValue)
          expect(Object.keys(state.blocks)).toEqual(['container', 'unrelated'])
          expect(state[mapKey].container).toMatchObject({ [fieldId]: newValue, nodes: [] })
          const serialized = new Serializer().serializeWorkflow(
            state.blocks,
            state.edges,
            state.loops,
            state.parallels
          )
          expect(serialized[mapKey]?.container).toMatchObject({ [fieldId]: newValue })
        }

        cloned.blocks.container.name = 'Changed clone'
        cloned[mapKey].container.nodes.push('unrelated')
        expect(readWorkflowSnapshot(merged).blocks.container.name).toBe('Container')
        expect(readWorkflowSnapshot(merged)[mapKey].container.nodes).toEqual([])
        restored.destroy()
        merged.destroy()
      }
      textClient.destroy()
      graphClient.destroy()
      seed.destroy()
    }
  )
})
