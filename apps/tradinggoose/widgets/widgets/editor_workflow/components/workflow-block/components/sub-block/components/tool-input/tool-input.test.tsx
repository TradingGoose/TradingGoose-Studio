/** @vitest-environment jsdom */

import { act, type ReactNode, StrictMode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ReactFlowProvider } from '@xyflow/react'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { sanitizeAgentBlocks } from '@/lib/workflows/validation'
import {
  extractPersistedStateFromDoc,
  readWorkflowSnapshot,
  readWorkflowSubBlockFieldValue,
  setWorkflowState,
  setWorkflowSubBlockValues,
} from '@/lib/yjs/workflow-session'
import type { WorkflowSessionContextValue } from '@/lib/yjs/workflow-session-host'
import { S3Block } from '@/blocks/blocks/s3'
import { SerperBlock } from '@/blocks/blocks/serper'
import type { SubBlockConfig } from '@/blocks/types'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { InputResolver } from '@/executor/resolver/resolver'
import { getLocalizedToolParametersConfig } from '@/i18n/block-editor'
import { getPublicCopy } from '@/i18n/public-copy'
import { Serializer } from '@/serializer'
import { WorkflowRouteProvider } from '@/widgets/widgets/editor_workflow/context/workflow-route-context'
import { SubBlock } from '../../sub-block'
import { ToolInput } from './tool-input'

const fixture = vi.hoisted(() => ({
  showTooltips: false,
  session: null as Pick<
    WorkflowSessionContextValue,
    'canEdit' | 'doc' | 'transactWorkflow' | 'readWorkflowSnapshot'
  > | null,
}))
vi.unmock('@/blocks/registry')
vi.mock('@/lib/yjs/workflow-session-host', () => ({
  useWorkflowSession: () => fixture.session,
  useOptionalWorkflowSession: () => fixture.session,
}))
vi.mock('@/hooks/use-mcp-tools', () => ({ useMcpTools: () => ({ mcpTools: [] }) }))
vi.mock('@/hooks/queries/custom-tools', () => ({ useCustomTools: () => ({ data: [] }) }))
vi.mock('@/hooks/queries/environment', () => ({
  usePersonalEnvironment: () => ({ data: { 'variable-name': true } }),
  useWorkspaceEnvironment: () => ({ data: {} }),
}))
vi.mock('@/hooks/use-webhook-management', () => ({ useWebhookManagement: () => ({}) }))
vi.mock('@/components/ui/tooltip', () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render }: { render: ReactNode }) => render,
  TooltipContent: ({ children }: { children: ReactNode }) =>
    fixture.showTooltips ? <span data-tooltip-content>{children}</span> : null,
}))

it.each(['en', 'es', 'zh'] as const)(
  'renders ownership and actual-required tooltips through real controls in %s',
  (locale) => {
    fixture.showTooltips = true
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', async () => Response.json({}))
    const doc = new Y.Doc()
    const client = new QueryClient()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    fixture.session = {
      canEdit: true,
      doc,
      transactWorkflow: (fn, origin) => doc.transact(() => fn(doc), origin),
      readWorkflowSnapshot: () => readWorkflowSnapshot(doc),
    }
    const nativeSchema = {
      type: 'object',
      properties: {
        tokenId: { type: ['null', 'string'], description: 'Public token identifier' },
        keyword: { type: 'string', description: 'Public keyword' },
      },
      required: ['keyword'],
      additionalProperties: false,
    }
    const selected = [
      {
        type: 'serper',
        toolId: 'serper_search',
        instanceId: 'search',
        isExpanded: true,
        params: { query: 'active', gl: 'US', apiKey: 'secret' },
      },
      ...['upsert', 'search', 'fetch'].map((operation) => ({
        type: 'qdrant',
        operation,
        instanceId: operation,
        isExpanded: true,
        params: { apiKey: 'secret' },
      })),
      {
        type: 's3',
        toolId: 's3_list_objects',
        operation: 'list_objects',
        instanceId: 's3-list',
        isExpanded: true,
        params: {},
      },
      {
        type: 'mcp',
        toolId: 'mcp-public',
        instanceId: 'public',
        isExpanded: true,
        schema: nativeSchema,
        params: {},
      },
    ]
    setWorkflowState(doc, {
      blocks: {
        agent: {
          id: 'agent',
          type: 'agent',
          name: 'Agent',
          position: { x: 0, y: 0 },
          enabled: true,
          outputs: {},
          subBlocks: { tools: { id: 'tools', type: 'tool-input', value: [] } },
        },
      },
      edges: [],
      loops: {},
      parallels: {},
    })
    setWorkflowSubBlockValues(doc, [{ blockId: 'agent', subBlockId: 'tools', value: selected }])
    const standalone: SubBlockConfig = {
      id: 'standalone',
      title: 'Standalone',
      type: 'short-input',
      required: true,
      tooltip: 'Separate field information',
    }
    const copy = getPublicCopy(locale).workspace.widgets.workflowEditor
    const mount = (markerTooltip?: string) =>
      act(() =>
        root.render(
          <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)}>
            <QueryClientProvider client={client}>
              <ReactFlowProvider>
                <WorkflowRouteProvider workflowId='workflow' workspaceId='workspace'>
                  <ToolInput blockId='agent' subBlockId='tools' isConnecting={false} />
                  <SubBlock
                    blockId='agent'
                    config={standalone}
                    isConnecting={false}
                    markerTooltip={markerTooltip}
                  />
                </WorkflowRouteProvider>
              </ReactFlowProvider>
            </QueryClientProvider>
          </NextIntlClientProvider>
        )
      )
    // Labels use the real control's generated id; this also works with translated placeholders.
    const labelFor = (input: Element) => container.querySelector(`label[for="${input.id}"]`)!
    const marker = (label: Element) => label.querySelector('.text-red-500')
    const keyInput = () => container.querySelector<HTMLInputElement>('input[value="••••••"]')!
    const sourceSubBlocks = SerperBlock.subBlocks
    try {
      mount()
      const password = keyInput()
      expect(password).toBeTruthy()
      expect(labelFor(password).textContent).toContain(copy.requiredField)
      const labels = Array.from(password.closest('.bg-card')!.querySelectorAll('label'))
      expect(
        labels.filter((label) => label.textContent?.includes(copy.suppliedByYou))
      ).toHaveLength(4)
      const query = container.querySelector<HTMLInputElement>('input[value="active"]')!
      expect(marker(labelFor(query))).toBeNull()
      const s3Params = getLocalizedToolParametersConfig(locale, 's3_list_objects', S3Block, {
        operation: 'list_objects',
      })!
      for (const id of ['continuationToken', 'accessKeyId', 'secretAccessKey']) {
        const param = s3Params.userInputParameters.find((param) => param.id === id)!
        const required = id !== 'continuationToken'
        expect(param.required).toBe(required)
        expect(param.uiComponent?.required).toBe(required ? true : undefined)
        const input = container.querySelector(
          `input[placeholder="${param.uiComponent!.placeholder}"]`
        )!
        expect(input).toBeTruthy()
        const label = labelFor(input)
        expect(Boolean(marker(label))).toBe(required)
        if (required) expect(label.textContent).toContain(copy.requiredField)
        else expect(label.textContent).not.toContain(copy.requiredField)
      }
      for (const placeholder of ['Public token identifier', 'Public keyword']) {
        const input = container.querySelector(`input[placeholder="${placeholder}"]`)!
        expect(input).toBeTruthy()
        expect(marker(labelFor(input))).toBeNull()
      }
      expect(readWorkflowSubBlockFieldValue(doc, 'agent', 'tools').at(-1).schema).toEqual(
        nativeSchema
      )
      const keys = Array.from(container.querySelectorAll<HTMLInputElement>('input[value="••••••"]'))
      expect(keys).toHaveLength(4)
      for (const input of keys.slice(1)) expect(marker(labelFor(input))).toBeNull()
      const standaloneLabel = () =>
        Array.from(container.querySelectorAll('label')).find((label) =>
          label.textContent?.startsWith('Standalone')
        )!
      expect(standaloneLabel().textContent).toContain(copy.requiredField)
      expect(standaloneLabel().textContent).toContain('Separate field information')
      mount('Tooltip-only change')
      expect(standaloneLabel().textContent).toContain('Tooltip-only change')
      expect(standaloneLabel().textContent).not.toContain(copy.requiredField)
      expect(standaloneLabel().textContent).toContain('Separate field information')

      for (const required of [
        undefined,
        false,
        { field: 'query', value: 'inactive' },
        () => ({ field: 'query', value: 'active' }),
      ] as const) {
        SerperBlock.subBlocks = sourceSubBlocks.map((field) =>
          field.id === 'apiKey' ? { ...field, required } : field
        )
        mount()
        expect(Boolean(marker(labelFor(keyInput())))).toBe(
          required === undefined || typeof required === 'function'
        )
      }
    } finally {
      fixture.showTooltips = false
      SerperBlock.subBlocks = sourceSubBlocks
      act(() => root.unmount())
      client.clear()
      container.remove()
      doc.destroy()
      vi.unstubAllGlobals()
    }
  }
)

it('preserves sibling tool parameters through editing, save, reload and execution serialization', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', async () => Response.json({}))
  const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()]
  docs.forEach((doc, index) => {
    doc.clientID = index + 1
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const client = new QueryClient()
  const mount = (doc: Y.Doc, canEdit = true) => {
    fixture.session = {
      canEdit,
      doc,
      transactWorkflow: (fn, origin) => (canEdit ? doc.transact(() => fn(doc), origin) : undefined),
      readWorkflowSnapshot: () => readWorkflowSnapshot(doc),
    }
    act(() =>
      root.render(
        <StrictMode>
          <QueryClientProvider client={client}>
            <ReactFlowProvider>
              <WorkflowRouteProvider workflowId='workflow' workspaceId='workspace'>
                <ToolInput
                  blockId='agent'
                  subBlockId='tools'
                  isConnecting={false}
                  disabled={!canEdit}
                />
              </WorkflowRouteProvider>
            </ReactFlowProvider>
          </QueryClientProvider>
        </StrictMode>
      )
    )
  }
  const input = (field: string) =>
    container.querySelector<HTMLInputElement>(`input[placeholder="${field}"]`)!
  const tools = (doc: Y.Doc) => readWorkflowSubBlockFieldValue(doc, 'agent', 'tools')
  const type = (control: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(control, value)
    control.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const echoSave = (doc: Y.Doc) => {
    const staged = new Y.Doc()
    docs.push(staged)
    const liveState = Y.encodeStateVector(doc)
    Y.applyUpdate(staged, Y.encodeStateAsUpdate(doc))
    const snapshot = extractPersistedStateFromDoc(staged)
    const saved = { ...snapshot, blocks: sanitizeAgentBlocks(snapshot.blocks).blocks }
    setWorkflowState(staged, saved)
    act(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(staged, liveState)))
    return saved
  }
  try {
    const params = { serverId: 'mcp-server', toolName: 'lookup' }
    const tool = {
      type: 'mcp',
      toolId: 'lookup',
      isExpanded: true,
      params,
      schema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Search term' },
          language: { type: 'string', description: 'Language filter' },
        },
      },
    }
    const serper = {
      type: 'serper',
      toolId: 'serper_search',
      isExpanded: true,
      params: { query: 'original search', type: 'search' },
    }
    setWorkflowState(docs[0], {
      blocks: {
        agent: {
          id: 'agent',
          type: 'agent',
          name: 'Agent',
          position: { x: 0, y: 0 },
          enabled: true,
          outputs: {},
          // Mermaid overlays can carry generic field types; the Agent registry declares tools.
          subBlocks: { tools: { id: 'tools', type: 'short-input', value: [] } },
        },
      },
      edges: [],
      loops: {},
      parallels: {},
    })
    const peer = new Y.Doc()
    peer.clientID = 4
    docs.push(peer)
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(docs[0]))
    const selectOption = (buttonLabel: string, name: string, beforeSelect?: () => void) => {
      const picker = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === buttonLabel
      )!
      act(() => picker.click())
      const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
        (option) => option.textContent === name
      )!
      act(() => {
        beforeSelect?.()
        item.click()
      })
    }
    const addTool = (name: string, beforeSelect?: () => void) =>
      selectOption('Add Tool', name, beforeSelect)
    for (const [doc, field, param, value] of [
      [docs[0], 'Enter your Serper API key', 'apiKey', '{{SERPER_KEY}}'],
      [peer, 'Enter your search query...', 'query', 'market news'],
    ] as const) {
      mount(doc)
      addTool('Serper')
      if (doc === docs[0]) selectOption('US', 'GB')
      const control = input(field)
      act(() => {
        control.focus()
        type(control, value)
        control.blur()
      })
      expect(tools(doc)[0].params[param]).toBe(value)
      addTool('ArXiv')
    }
    const serperId = tools(docs[0])[0].instanceId
    expect(serperId).toEqual(expect.any(String))
    expect(tools(peer)[0].instanceId).toBe(serperId)
    act(() => Y.applyUpdate(peer, Y.encodeStateAsUpdate(docs[0])))
    const merged = tools(peer)
    expect(merged.filter((tool: { type: string }) => tool.type === 'serper')).toMatchObject([
      { params: { apiKey: '{{SERPER_KEY}}', query: 'market news', gl: 'GB' } },
    ])
    expect(merged.filter((tool: { type: string }) => tool.type === 'arxiv')).toHaveLength(2)
    Y.applyUpdate(docs[0], Y.encodeStateAsUpdate(peer))
    expect(tools(docs[0])).toEqual(merged)
    const imported = { ...serper, instanceId: 'imported' }
    act(() =>
      setWorkflowSubBlockValues(peer, [{ blockId: 'agent', subBlockId: 'tools', value: [] }])
    )
    addTool('Serper')
    expect(tools(peer)[0].instanceId).not.toBe(serperId)
    act(() => container.querySelector<HTMLButtonElement>('button[aria-pressed] + button')!.click())
    expect(tools(peer)).toEqual([])
    addTool('Serper', () =>
      setWorkflowSubBlockValues(peer, [
        { blockId: 'agent', subBlockId: 'tools', value: [imported] },
      ])
    )
    expect(tools(peer)).toMatchObject([imported])
    act(() => root.render(null))
    for (const required of [true, {}, 'query']) {
      setWorkflowSubBlockValues(docs[0], [
        {
          blockId: 'agent',
          subBlockId: 'tools',
          value: [{ ...tool, schema: { ...tool.schema, required } }],
        },
      ])
      mount(docs[0])
      expect(input('Search term').labels?.[0].textContent).not.toContain('*')
      act(() => root.render(null))
    }
    setWorkflowSubBlockValues(docs[0], [
      { blockId: 'agent', subBlockId: 'tools', value: [tool, serper] },
    ])
    const importedTools = tools(docs[0])
    expect(importedTools[0].instanceId).toEqual(expect.any(String))
    const readOnlyWrites = vi.fn()
    docs[0].on('update', readOnlyWrites)
    mount(docs[0], false)
    expect(input('Search term').disabled).toBe(true)
    expect(readOnlyWrites).not.toHaveBeenCalled()
    docs[0].off('update', readOnlyWrites)
    // The inspector unmounts its fields while the writable workflow session opens.
    act(() => root.render(null))
    mount(docs[0])
    const query = input('Search term')
    const language = input('Language filter')
    expect(query.labels?.[0].textContent).toContain('*')
    expect(language.labels?.[0].textContent).not.toContain('*')
    act(() => {
      query.focus()
      type(query, 'earnings report')
      language.focus()
      type(language, '{{')
    })
    const option = container.querySelector<HTMLButtonElement>('[data-env-var-index="0"]')!
    act(() => option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    act(() => language.blur())
    expect(tools(docs[0])).toMatchObject([
      { params: { query: 'earnings report', language: '{{variable-name}}' } },
      { params: { query: 'original search', type: 'search', gl: 'US', hl: 'en' } },
    ])
    selectOption('search', 'news')
    vi.useFakeTimers()
    act(() => {
      type(query, 'updated report')
      type(language, 'locale={{variable-name}}')
      type(input('Enter your search query...'), 'market news')
    })
    act(() => vi.advanceTimersByTime(300))
    const saved = echoSave(docs[0])
    const expected = { ...params, query: 'updated report', language: 'locale={{variable-name}}' }
    const builtIn = { query: 'market news', type: 'news' }
    expect(input('Search term').value).toBe(expected.query)
    expect(input('Language filter').value).toBe(expected.language)
    expect(input('Enter your search query...').value).toBe(builtIn.query)
    expect(tools(docs[0])).toMatchObject([{ params: expected }, { params: builtIn }])
    act(() => root.render(null))
    setWorkflowState(docs[1], saved)
    mount(docs[1])
    expect(input('Search term').value).toBe(expected.query)
    expect(input('Language filter').value).toBe(expected.language)
    const restored = readWorkflowSnapshot(docs[1])
    const serialized = new Serializer().serializeWorkflow(restored.blocks, [], {})
    expect(serialized.blocks[0].config.params.tools[0].params).toEqual(expected)
    expect(serialized.blocks[0].config.params.tools[1].params).toMatchObject(builtIn)
    const resolver = new InputResolver(serialized, { 'variable-name': 'en' }, {}, new Map())
    const inputs = resolver.resolveInputs(
      serialized.blocks[0],
      createMockContext({ workflow: serialized })
    )
    expect(inputs.tools[0].params).toEqual({ ...expected, language: 'locale=en' })

    act(() => type(input('Language filter'), ''))
    act(() => vi.advanceTimersByTime(300))
    echoSave(docs[1])
    expect(input('Language filter').value).toBe('')
    act(() => type(input('Search term'), 'last edit before close'))
    act(() => root.render(null))
    mount(docs[1])
    expect(input('Search term').value).toBe('last edit before close')
    expect(tools(docs[1])).toMatchObject([
      { params: { query: 'last edit before close', language: '' } },
      { params: builtIn },
    ])

    // The click still belongs to the previous render while the Yjs transaction already sees the reorder.
    const replace = (tools: unknown[]) =>
      setWorkflowSubBlockValues(docs[1], [{ blockId: 'agent', subBlockId: 'tools', value: tools }])
    const row = { ...tool, isExpanded: false }
    act(() => replace([row, { ...row, params: { ...params, query: 'duplicate' } }]))
    const [first, second] = tools(docs[1])
    expect(first.instanceId).toEqual(expect.any(String))
    expect(second.instanceId).toEqual(expect.any(String))
    expect(second.instanceId).not.toBe(first.instanceId)
    Y.applyUpdate(docs[2], Y.encodeStateAsUpdate(docs[1]))
    expect(tools(docs[2])).toEqual([first, second])
    const firstControl = container.querySelector<HTMLButtonElement>('button[aria-pressed]')!
    act(() => {
      replace([second, first])
      firstControl.click()
    })
    expect(tools(docs[1])).toMatchObject([
      { instanceId: second.instanceId, params: { query: 'duplicate' } },
      { instanceId: first.instanceId, usageControl: 'force' },
    ])
    expect(tools(docs[1])[0].usageControl).toBeUndefined()
    const staleWrites = vi.fn()
    act(() => {
      replace([second])
      docs[1].on('update', staleWrites)
      firstControl.click()
      docs[1].off('update', staleWrites)
    })
    expect(staleWrites).not.toHaveBeenCalled()

    const stalePeer = docs[2]
    stalePeer.on('update', staleWrites)
    mount(stalePeer)
    expect(staleWrites).not.toHaveBeenCalled()
    act(() => Y.applyUpdate(stalePeer, Y.encodeStateAsUpdate(docs[1])))
    expect(tools(stalePeer)).toEqual([second])
    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(stalePeer))
    expect(tools(docs[1])).toEqual([second])

    const airtable = {
      type: 'airtable',
      toolId: 'airtable_list_records',
      operation: 'list',
      isExpanded: true,
      params: { credential: 'account', baseId: 'base-A', tableId: 'A1' },
    }
    replace([airtable])
    await act(async () => Y.applyUpdate(stalePeer, Y.encodeStateAsUpdate(docs[1])))
    const table = () => input('Enter table ID (e.g., tblXXXXXXXXXXXXXX)')
    act(() => {
      table().focus()
      type(table(), 'A2')
      vi.advanceTimersByTime(300)
      type(table(), 'pending edit')
    })
    expect(document.activeElement).toBe(table())
    const [selection] = tools(docs[1])
    replace([{ ...selection, params: { ...selection.params, baseId: 'base-B', tableId: '' } }])
    act(() => Y.applyUpdate(stalePeer, Y.encodeStateAsUpdate(docs[1])))
    act(() => {
      table().blur()
      vi.advanceTimersByTime(300)
    })
    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(stalePeer))
    expect(table().value).toBe('')
    expect(tools(docs[1])[0].params).toMatchObject({ baseId: 'base-B', tableId: '' })
    const beforeEcho = Y.encodeStateVector(docs[1])
    replace(tools(docs[1]))
    expect(Y.encodeStateVector(docs[1])).toEqual(beforeEcho)
    act(() => type(input('Enter your base ID (e.g., appXXXXXXXXXXXXXX)'), 'base-A'))
    act(() => vi.advanceTimersByTime(300))
    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(stalePeer))
    expect(tools(docs[1])[0].params).toMatchObject({ baseId: 'base-A', tableId: '' })
    expect(table().value).toBe('')
    act(() => type(table(), 'A3'))
    act(() => vi.advanceTimersByTime(300))
    expect(tools(stalePeer)[0].params).toMatchObject({ baseId: 'base-A', tableId: 'A3' })

    Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(stalePeer))
    replace([{ ...tools(docs[1])[0], operation: 'get', toolId: 'airtable_get_record' }])
    act(() => {
      type(input('Maximum records to return (optional)'), '20')
      type(table(), 'A4')
      Y.applyUpdate(stalePeer, Y.encodeStateAsUpdate(docs[1]))
      vi.advanceTimersByTime(300)
    })
    expect(tools(stalePeer)[0].params).toMatchObject({ tableId: 'A4' })
    expect(tools(stalePeer)[0].params).not.toHaveProperty('maxRecords')

    act(() => root.render(null))
    replace([tool])
    mount(docs[1])
    act(() => {
      type(input('Search term'), 'pending query')
      type(input('Language filter'), 'removed field')
      replace([
        {
          ...tools(docs[1])[0],
          schema: { type: 'object', properties: { query: tool.schema.properties.query } },
        },
      ])
      vi.advanceTimersByTime(300)
    })
    expect(tools(docs[1])[0].params).toEqual({ ...params, query: 'pending query' })

    act(() =>
      replace([
        {
          type: 'google_vault',
          toolId: 'google_vault_create_matters_export',
          operation: 'create_matters_export',
          isExpanded: true,
          params: {},
        },
      ])
    )
    selectOption('Create Export', 'List Matters')
    expect(tools(docs[1])[0].toolId).toBe('google_vault_list_matters')
  } finally {
    act(() => root.unmount())
    client.clear()
    container.remove()
    for (const doc of docs) doc.destroy()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
