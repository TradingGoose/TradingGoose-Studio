/** @vitest-environment jsdom */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkTagTrigger, TagDropdown } from '@/components/ui/tag-dropdown'
import { extractFieldsFromSchema, parseResponseFormatSafely } from '@/lib/response-format'
import { buildInitialSubBlockStates } from '@/lib/workflows/subblock-values'
import {
  useWorkflowBlocks,
  useWorkflowEdges,
  useWorkflowLoops,
  useWorkflowParallels,
  useWorkflowVariables,
} from '@/lib/yjs/use-workflow-doc'
import { AgentBlock } from '@/blocks/blocks/agent'
import { LoopBlock } from '@/blocks/blocks/loop'
import { ParallelContainerBlock } from '@/blocks/blocks/parallel_container'
import { VariablesBlock } from '@/blocks/blocks/variables'
import { useModelRegistry } from '@/stores/model-registry'
import type { BlockState } from '@/stores/workflows/workflow/types'
import { generateLoopBlocks, generateParallelBlocks } from '@/stores/workflows/workflow/utils'

vi.unmock('@/blocks/registry')

vi.mock('@/lib/yjs/use-workflow-doc', () => ({
  useWorkflowBlocks: vi.fn(),
  useWorkflowEdges: vi.fn(),
  useWorkflowLoops: vi.fn(),
  useWorkflowParallels: vi.fn(),
  useWorkflowVariables: vi.fn(),
}))

describe('TagDropdown', () => {
  let container: HTMLDivElement
  let root: Root
  const onSelect = vi.fn()
  const source: BlockState = {
    id: 'source',
    type: 'function',
    name: 'FetchData',
    position: { x: 0, y: 0 },
    subBlocks: {},
    outputs: {},
    enabled: true,
  }
  beforeEach(() => {
    onSelect.mockClear()
    vi.mocked(useWorkflowBlocks).mockReturnValue({ source })
    vi.mocked(useWorkflowEdges).mockReturnValue([])
    vi.mocked(useWorkflowLoops).mockReturnValue({})
    vi.mocked(useWorkflowParallels).mockReturnValue({})
    vi.mocked(useWorkflowVariables).mockReturnValue({})
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  const render = (
    blockId: string,
    activeSourceBlockId: string | null = null,
    allowContextualTags = true,
    inputValue = '<',
    cursorPosition = inputValue.length
  ) => {
    act(() =>
      root.render(
        <TagDropdown
          visible
          onSelect={onSelect}
          blockId={blockId}
          activeSourceBlockId={activeSourceBlockId}
          inputValue={inputValue}
          cursorPosition={cursorPosition}
          allowContextualTags={allowContextualTags}
        />
      )
    )
    return container.innerHTML
  }

  it.each([
    ['for', LoopBlock, 'function', 'for'],
    ['forEach', LoopBlock, 'function', 'for'],
    ['count', ParallelContainerBlock, 'function', 'for'],
    ['collection', ParallelContainerBlock, 'function', 'for'],
    ['forEach', LoopBlock, 'loop', 'forEach'],
    ['for', LoopBlock, 'loop', 'while'],
    ['for', LoopBlock, 'loop', 'doWhile'],
  ] as const)(
    'keeps %s context separate from completed outputs',
    (mode, config, childType, childMode) => {
      const child: BlockState = {
        ...source,
        id: 'child',
        type: childType,
        name: 'Child',
        subBlocks: buildInitialSubBlockStates(childType === 'loop' ? LoopBlock.subBlocks : [], {
          loopType: childMode,
        }) as BlockState['subBlocks'],
        data: { parentId: 'container' },
      }
      const blocks = {
        container: {
          ...child,
          id: 'container',
          type: config.type,
          name: 'Container',
          subBlocks: buildInitialSubBlockStates(config.subBlocks, {
            [config.type === 'loop' ? 'loopType' : 'parallelType']: mode,
          }) as BlockState['subBlocks'],
          data: {},
        },
        child,
        after: { ...child, id: 'after', name: 'After', data: {} },
      }
      vi.mocked(useWorkflowBlocks).mockReturnValue(blocks)
      vi.mocked(useWorkflowEdges).mockReturnValue([
        { id: 'inside', source: 'container', target: 'child' },
        { id: 'outside', source: 'container', target: 'after' },
      ])
      vi.mocked(useWorkflowLoops).mockReturnValue(generateLoopBlocks(blocks))
      vi.mocked(useWorkflowParallels).mockReturnValue(generateParallelBlocks(blocks))

      const selfContext = childType === 'loop' && (childMode === 'while' || childMode === 'doWhile')
      const collectionContext = !selfContext && (mode === 'forEach' || mode === 'collection')
      for (const source of [null, 'container']) {
        const inside = render('child', source)
        expect(
          inside.match(new RegExp(`>${selfContext ? 'Child' : 'Container'}<`, 'g'))
        ).toHaveLength(1)
        if (selfContext) expect(inside).not.toContain('>Container<')
        expect(inside).toContain('>index<')
        expect(inside.includes('>currentItem<')).toBe(collectionContext)
        expect(inside.includes('>items<')).toBe(collectionContext)
        expect(inside).not.toContain('>currentIteration<')
        expect(inside).not.toContain('>results<')
        expect(render('child', source, false)).not.toContain('>Container<')
        expect(render('after', source)).toContain('>results<')
      }
      expect(render('child', 'child')).not.toContain('>results<')

      act(() =>
        container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      )
      const reference = `<${config.type}.index>`
      expect(onSelect).toHaveBeenLastCalledWith(reference, reference.length)
    }
  )

  it('replaces the complete reference at the caret and preserves literal suffixes', () => {
    vi.mocked(useWorkflowBlocks).mockReturnValue({
      source: {
        ...source,
        type: 'variables',
        subBlocks: buildInitialSubBlockStates(VariablesBlock.subBlocks, {
          variables: [{ variableName: 'Result' }, { variableName: 'Gross Profit' }],
        }) as BlockState['subBlocks'],
      },
      other: { ...source, id: 'other', name: 'Feed Prices' },
    })
    const completed = 'Use <fetchdata.Result>'
    for (const [beforeCaret, afterCaret, suffix] of [
      ['fetchdata.', '> after <next>', ' after <next>'],
      ['fetchdata.', 'items[10][0].unit-price> after <next>', ' after <next>'],
      ['fetchdata.', 'Gross Profit> after', ' after'],
      ['FeTcHdAtA.', 'gross PROFIT> after', ' after'],
      ['FeTcHdAtA.', 'gross PROFIT is high> after', 'gross PROFIT is high> after'],
      ['fe', 'tchdata.x> zero', ' zero'],
      ['fe', 'tch Data.result> zero', ' zero'],
      ['fe', 'ed Prices.result> zero', ' zero'],
      ['fe', ' when price > zero', ' when price > zero'],
      ['fe', ' literal.text> zero', ' literal.text> zero'],
      ['fetchdata.', 'x\nwhen> zero', 'x\nwhen> zero'],
    ]) {
      const prefix = `Use <${beforeCaret}`
      render('target', 'source', true, prefix + afterCaret, prefix.length)
      onSelect.mockClear()
      act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(completed + suffix, completed.length)
    }
  })

  it('filters variable suggestions and selects them in the order shown', () => {
    vi.mocked(useWorkflowVariables).mockReturnValue({
      name: { id: 'name', name: 'User Name', type: 'plain' },
      age: { id: 'age', name: 'User Age', type: 'number' },
      active: { id: 'active', name: 'Is Active', type: 'boolean' },
    })
    render('target', null, true, '<user')
    expect(
      Array.from(container.querySelectorAll('button'), (button) => button.textContent)
    ).toEqual(['VUserNameplain', 'VUserAgenumber'])
    for (const key of ['ArrowDown', 'Enter']) {
      act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })))
    }
    const tag = '<variable.UserAge>'
    expect(onSelect).toHaveBeenLastCalledWith(tag, tag.length)
  })

  it.each([
    ['outlook', 'email.subject', 'results'],
    ['slack', 'event.text', 'messages'],
  ])(
    'shows the selected %s trigger outputs and switches back to tool outputs',
    (type, path, toolOutput) => {
      const search = `<source.${path}`
      const trigger = { ...source, type, name: 'Source', triggerMode: true }
      vi.mocked(useWorkflowBlocks).mockReturnValue({ source: trigger })
      render('target', 'source', true, search)
      expect(container.querySelector('button')?.textContent).toContain(path.split('.')[0])
      vi.mocked(useWorkflowBlocks).mockReturnValue({ source: { ...trigger, triggerMode: false } })
      render('target', 'source', true, search)
      expect(container.querySelector('button')).toBeNull()
      render('target', 'source', true, `<source.${toolOutput}`)
      expect(container.querySelector('button')?.textContent).toContain(toolOutput)
    }
  )

  it('refreshes saved Agent schema tags when model capabilities arrive without block changes', () => {
    const previousProviders = useModelRegistry.getState().providers
    const subBlocks = buildInitialSubBlockStates(AgentBlock.subBlocks, {
      model: 'example/model',
      responseFormat: JSON.stringify({
        schema: { type: 'object', properties: { answer: { type: 'number' } } },
      }),
    }) as BlockState['subBlocks']
    const blocks = { agent: { ...source, id: 'agent', type: 'agent', name: 'Agent', subBlocks } }
    vi.mocked(useWorkflowBlocks).mockReturnValue(blocks)
    useModelRegistry.setState({ providers: [] })
    try {
      render('after', 'agent')
      expect(container.innerHTML).toContain('>answer<')
      act(() =>
        useModelRegistry.setState({
          providers: [
            {
              id: 'example',
              name: 'Example',
              models: [{ id: 'example/model', structuredOutput: false }],
            },
          ],
        })
      )
      expect(container.innerHTML).not.toContain('>answer<')
      expect(container.innerHTML).toContain('>content<')
      expect(vi.mocked(useWorkflowBlocks)()).toBe(blocks)
      expect(subBlocks.responseFormat.value).toContain('answer')
    } finally {
      act(() => useModelRegistry.setState({ providers: previousProviders }))
    }
  })
})

describe('checkTagTrigger', () => {
  it('reads only the fragment before the caret', () => {
    expect(checkTagTrigger('<Fetch Data.result>', 3)).toEqual({ show: true, searchTerm: 'fe' })
    expect(checkTagTrigger('Use <Fetch', 0)).toEqual({ show: false, searchTerm: '' })
  })

  it.each([
    ['', false, ''],
    ['Hello world', false, ''],
    ['Hello <var> and more', false, ''],
    ['Hello <var> and <loop>', false, ''],
    ['Hello <var> and <loo', true, 'loo'],
    ['Hello <', true, ''],
    ['Hello <Variable.', true, 'variable.'],
    ['Use <Price Source.Quote.Last Price', true, 'pricesource.Quote.Last Price'],
  ] as const)('recognizes the unfinished reference in %j', (text, show, searchTerm) => {
    expect(checkTagTrigger(text, text.length)).toEqual({ show, searchTerm })
  })
})

describe('response format fields', () => {
  const schema = {
    properties: {
      user: { type: 'object', description: 'Profile', properties: { age: { type: 'number' } } },
      active: { type: 'boolean' },
      tags: ['string', 'array'],
      label: { description: 'Label' },
    },
  }

  it.each([schema, { schema }])(
    'reads top-level fields from parsed or serialized schemas',
    (format) => {
      expect(parseResponseFormatSafely(format, 'agent')).toBe(format)
      const parsed = parseResponseFormatSafely(JSON.stringify(format), 'agent')
      expect(parsed).toEqual(format)
      expect(extractFieldsFromSchema(parsed)).toEqual([
        { name: 'user', type: 'object', description: 'Profile' },
        { name: 'active', type: 'boolean', description: undefined },
        { name: 'tags', type: 'array', description: undefined },
        { name: 'label', type: 'string', description: 'Label' },
      ])
    }
  )

  it('ignores invalid or missing response formats', () => {
    for (const value of [null, undefined, '', 'invalid']) {
      expect(parseResponseFormatSafely(value, 'agent')).toBeNull()
      expect(extractFieldsFromSchema(value)).toEqual([])
    }
    for (const value of [{}, { schema: null }, { schema: { properties: null } }]) {
      expect(extractFieldsFromSchema(value)).toEqual([])
    }
  })
})
