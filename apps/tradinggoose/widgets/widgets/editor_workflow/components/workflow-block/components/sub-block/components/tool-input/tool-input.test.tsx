/** @vitest-environment jsdom */

import { act, StrictMode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ReactFlowProvider } from '@xyflow/react'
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
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { InputResolver } from '@/executor/resolver/resolver'
import { Serializer } from '@/serializer'
import { WorkflowRouteProvider } from '@/widgets/widgets/editor_workflow/context/workflow-route-context'
import { ToolInput } from './tool-input'

const fixture = vi.hoisted(() => ({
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

it('preserves sibling tool parameters through editing, save, reload and execution serialization', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({}))
  )
  const docs = [new Y.Doc(), new Y.Doc()]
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
                <ToolInput blockId='agent' subBlockId='tools' isConnecting={false} />
              </WorkflowRouteProvider>
            </ReactFlowProvider>
          </QueryClientProvider>
        </StrictMode>
      )
    )
  }
  const input = (field: string) =>
    container.querySelector<HTMLInputElement>(`input[placeholder="${field}"]`)!
  const type = (control: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(control, value)
    control.dispatchEvent(new Event('input', { bubbles: true }))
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
        properties: {
          query: { type: 'string', description: 'Search term' },
          language: { type: 'string', description: 'Language filter' },
        },
      },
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
          subBlocks: { tools: { id: 'tools', type: 'tool-input', value: [] } },
        },
      },
      edges: [],
      loops: {},
      parallels: {},
    })
    setWorkflowSubBlockValues(docs[0], [
      {
        blockId: 'agent',
        subBlockId: 'tools',
        value: [
          tool,
          {
            type: 'serper',
            toolId: 'serper_search',
            isExpanded: true,
            params: { query: 'original search', type: 'search' },
          },
        ],
      },
    ])
    mount(docs[0], false)
    expect(readWorkflowSubBlockFieldValue(docs[0], 'agent', 'tools')[0]).not.toHaveProperty(
      'instanceId'
    )
    mount(docs[0])
    const query = input('Search term')
    const language = input('Language filter')
    act(() => {
      query.focus()
      type(query, 'earnings report')
      language.focus()
      type(language, '{{')
    })
    const option = container.querySelector<HTMLButtonElement>('[data-env-var-index="0"]')!
    act(() => option.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    act(() => language.blur())
    expect(readWorkflowSnapshot(docs[0]).blocks.agent.subBlocks.tools.value).toMatchObject([
      { params: { query: 'earnings report', language: '{{variable-name}}' } },
      { params: { query: 'original search', type: 'search', gl: 'US', hl: 'en' } },
    ])
    const select = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'search'
    )!
    act(() => select.click())
    const news = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (item) => item.textContent === 'news'
    )!
    act(() => news.click())
    vi.useFakeTimers()
    act(() => {
      type(query, 'updated report')
      type(language, 'locale={{variable-name}}')
    })
    act(() => vi.advanceTimersByTime(300))
    const saved = extractPersistedStateFromDoc(docs[0])
    const blocks = sanitizeAgentBlocks(saved.blocks).blocks
    const expected = { ...params, query: 'updated report', language: 'locale={{variable-name}}' }
    expect(blocks.agent.subBlocks.tools.value[0].params).toEqual(expected)
    expect(blocks.agent.subBlocks.tools.value[1].params).toMatchObject({
      query: 'original search',
      type: 'news',
    })
    act(() => root.render(null))
    setWorkflowState(docs[1], { ...saved, blocks })
    mount(docs[1])
    expect(input('Search term').value).toBe(expected.query)
    expect(input('Language filter').value).toBe(expected.language)
    const restored = readWorkflowSnapshot(docs[1])
    const serialized = new Serializer().serializeWorkflow(restored.blocks, [], {})
    expect(serialized.blocks[0].config.params.tools[0].params).toEqual(expected)
    expect(serialized.blocks[0].config.params.tools[1].params).toMatchObject({
      query: 'original search',
      type: 'news',
    })
    const resolver = new InputResolver(serialized, { 'variable-name': 'en' }, {}, new Map())
    const inputs = resolver.resolveInputs(
      serialized.blocks[0],
      createMockContext({ workflow: serialized })
    )
    expect(inputs.tools[0].params).toEqual({ ...expected, language: 'locale=en' })

    // The click still belongs to the previous render while the Yjs transaction already sees the reorder.
    const selected = () => readWorkflowSubBlockFieldValue(docs[1], 'agent', 'tools')
    const replace = (tools: unknown[]) =>
      setWorkflowSubBlockValues(docs[1], [{ blockId: 'agent', subBlockId: 'tools', value: tools }])
    act(() => replace([tool, { ...tool, params: { ...params, query: 'duplicate' } }]))
    const [first, second] = selected()
    expect(first.instanceId).toEqual(expect.any(String))
    expect(second.instanceId).not.toBe(first.instanceId)
    const firstControl = container.querySelector<HTMLButtonElement>('button[aria-pressed]')!
    act(() => {
      replace([second, first])
      firstControl.click()
    })
    expect(selected()).toMatchObject([
      { instanceId: second.instanceId, params: { query: 'duplicate' } },
      { instanceId: first.instanceId, usageControl: 'force' },
    ])
    expect(selected()[0].usageControl).toBeUndefined()
    const staleWrites = vi.fn()
    act(() => {
      replace([second])
      docs[1].on('update', staleWrites)
      firstControl.click()
      docs[1].off('update', staleWrites)
    })
    expect(staleWrites).not.toHaveBeenCalled()
    expect(selected()).toEqual([second])
  } finally {
    act(() => root.unmount())
    client.clear()
    container.remove()
    for (const doc of docs) doc.destroy()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
