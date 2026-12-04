/** @vitest-environment jsdom */

import { act } from 'react'
import { ReactFlowProvider } from '@xyflow/react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  createWorkflowSnapshot,
  readWorkflowSnapshot,
  setVariables,
  setWorkflowState,
  setWorkflowSubBlockValues,
} from '@/lib/yjs/workflow-session'
import { VariablesBlock } from '@/blocks/blocks/variables'
import { getBlock } from '@/blocks/registry'
import { ErrorBoundary } from '@/widgets/widgets/editor_workflow/components/error'
import { WorkflowRouteProvider } from '@/widgets/widgets/editor_workflow/context/workflow-route-context'
import { NodeEditorPanel } from './node-editor-panel'

const doc = new Y.Doc()
vi.mock('@/lib/yjs/workflow-session-host', () => ({
  useWorkflowSession: () => session,
  useOptionalWorkflowSession: () => session,
}))
const session = {
  canEdit: true,
  doc,
  readWorkflowSnapshot: () => readWorkflowSnapshot(doc),
  transactWorkflow: (fn: (doc: Y.Doc) => void, origin: string) =>
    doc.transact(() => fn(doc), origin),
}

function edit(control: HTMLInputElement | HTMLTextAreaElement, text: string, caret = text.length) {
  return act(async () => {
    control.focus()
    const prototype = Object.getPrototypeOf(control)
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(control, text)
    control.setSelectionRange(caret, caret)
    control.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('opens the Variables panel and edits a saved assignment without rewriting its siblings', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.mocked(getBlock).mockReturnValue(VariablesBlock)
  const assignments = [
    { id: 'a', variableId: 'limit', variableName: 'limit', type: 'number', value: 42 },
    { id: 'b', variableId: 'enabled', variableName: 'enabled', type: 'boolean', value: false },
    { id: 'c', variableId: 'config', variableName: 'config', type: 'object', value: { lots: 2 } },
    { id: 'd', variableId: 'list', variableName: 'list', type: 'array', value: [1, 2] },
    { id: 'e', variableId: 'zero', variableName: 'zero', type: 'number', value: 0 },
  ]
  const vars = {
    id: 'vars',
    type: 'variables',
    name: 'Variables',
    position: { x: 0, y: 0 },
    enabled: true,
    outputs: {},
    subBlocks: { variables: { id: 'variables', type: 'variables-input' as const, value: '' } },
  }
  setWorkflowState(
    doc,
    createWorkflowSnapshot({
      blocks: {
        vars,
        source: { ...vars, id: 'source', name: 'Price Source' },
      },
      edges: [{ id: 'incoming', source: 'source', target: 'vars' }],
    })
  )
  setVariables(
    doc,
    Object.fromEntries(
      assignments.map((a) => [
        a.variableId,
        {
          id: a.variableId,
          name: a.variableName,
          type: a.type,
          value: a.value,
          workflowId: 'workflow',
        },
      ])
    )
  )
  const container = document.createElement('div')
  document.body.appendChild(container)
  const errors: unknown[] = []
  const root = createRoot(container, { onCaughtError: (error) => errors.push(error) })
  const select = (id: string | null) =>
    act(async () =>
      root.render(
        <ReactFlowProvider>
          <WorkflowRouteProvider workspaceId='workspace' workflowId='workflow'>
            <ErrorBoundary fallback='Unable to load workflows'>
              <NodeEditorPanel selectedNodeId={id} />
            </ErrorBoundary>
          </WorkflowRouteProvider>
        </ReactFlowProvider>
      )
    )
  const saved = () => readWorkflowSnapshot(doc).blocks.vars.subBlocks.variables.value
  try {
    await select('vars')
    expect(errors).toEqual([])
    expect(container).toHaveTextContent('Add Variable Assignment')
    await select(null)
    setWorkflowSubBlockValues(doc, [
      { blockId: 'vars', subBlockId: 'variables', value: assignments },
      { blockId: 'source', subBlockId: 'variables', value: [assignments[0]] },
    ])
    await select('vars')
    expect(errors).toEqual([])
    const [input, zero] = container.querySelectorAll<HTMLInputElement>(
      'input[placeholder="number value"]'
    )
    expect(input).toHaveValue('42')
    expect(zero).toHaveValue('0')
    expect(container.querySelector('input[placeholder="boolean value"]')).toHaveValue('false')
    const [object, list] = container.querySelectorAll('textarea')
    expect(JSON.parse(object.value)).toEqual({ lots: 2 })
    expect(JSON.parse(list.value)).toEqual([1, 2])
    expect(saved()).toEqual(assignments)
    await edit(input, '<variable.other>')
    expect(saved()).toEqual([
      { ...assignments[0], value: '<variable.other>' },
      ...assignments.slice(1),
    ])
    await edit(object, '{"lots":')
    await select(null)
    await select('vars')
    expect(container.querySelector('input[placeholder="number value"]')).toHaveValue(
      '<variable.other>'
    )
    const restored = container.querySelector('textarea')!
    expect(restored).toHaveValue('{"lots":')
    const prefix = '{"lots":"<variable.lim'
    const confirm = async () => {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      })
      await new Promise(requestAnimationFrame)
    }
    for (const selection of ['Enter', 'click']) {
      await edit(restored, `${prefix}","active":true}`, prefix.length)
      if (selection === 'Enter') {
        await confirm()
      } else {
        const option = restored.parentElement!.querySelector('button')!
        await act(async () => {
          option.focus()
          option.click()
        })
        await new Promise(requestAnimationFrame)
      }
      expect(JSON.parse(restored.value)).toEqual({ lots: '<variable.limit>', active: true })
      expect(restored).toHaveFocus()
      const caret = '{"lots":"<variable.limit>'.length
      expect([restored.selectionStart, restored.selectionEnd]).toEqual([caret, caret])
    }

    const stale = '<variable.lim> and <variable.lim'
    await edit(restored, stale)
    const closed = stale.indexOf('>') + 1
    restored.setSelectionRange(closed, closed)
    await confirm()
    expect(restored.value).toBe(stale)
    expect(restored.parentElement!.querySelector('button')).toBeNull()

    const tail = 'label> threshold'
    for (const [query, expected] of [
      ['', '<pricesource.limit>'],
      ['pricesource.lim', '<pricesource.limit>'],
      ['Price Source.lim', '<pricesource.limit>'],
      ['variable.lim', '<variable.limit>'],
      ['lim', '<variable.limit>'],
    ]) {
      await edit(restored, tail, 0)
      const drop = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(drop, 'dataTransfer', {
        value: { getData: () => JSON.stringify({ connectionData: { sourceBlockId: 'source' } }) },
      })
      await act(async () => {
        restored.dispatchEvent(drop)
      })
      await new Promise(requestAnimationFrame)
      if (query) await edit(restored, `<${query}${restored.value.slice(1)}`, query.length + 1)
      await confirm()
      expect(restored.value).toBe(expected + tail)
    }
  } finally {
    await act(async () => root.unmount())
    container.remove()
    doc.destroy()
    vi.unstubAllGlobals()
  }
})
