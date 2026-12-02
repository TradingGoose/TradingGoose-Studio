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
  setWorkflowState(
    doc,
    createWorkflowSnapshot({
      blocks: {
        vars: {
          id: 'vars',
          type: 'variables',
          name: 'Variables',
          position: { x: 0, y: 0 },
          enabled: true,
          outputs: {},
          subBlocks: { variables: { id: 'variables', type: 'variables-input', value: '' } },
        },
      },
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
    await edit(restored, prefix + '","active":true}', prefix.length)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(JSON.parse(restored.value)).toEqual({ lots: '<variable.limit>', active: true })
  } finally {
    await act(async () => root.unmount())
    container.remove()
    doc.destroy()
    vi.unstubAllGlobals()
  }
})
