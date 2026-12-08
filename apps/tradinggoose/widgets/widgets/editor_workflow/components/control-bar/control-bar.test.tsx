/** @vitest-environment jsdom */

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { TooltipProvider } from '@/components/ui/tooltip'
import { createWorkflowSnapshot, setWorkflowState } from '@/lib/yjs/workflow-session'
import {
  getRegisteredWorkflowSession,
  registerWorkflowSession,
  unregisterWorkflowSession,
} from '@/lib/yjs/workflow-session-registry'
import type { useWorkflowExecution } from '@/hooks/workflow/use-workflow-execution'
import { WorkflowWidgetControlBar } from '../workflow-controlbar'
import { ControlBar } from './control-bar'

const mocks = vi.hoisted(() => ({
  applyLayout: vi.fn<typeof import('./auto-layout').applyAutoLayoutToActiveWorkflow>(),
  canEdit: true,
  isExecuting: false,
  cancel: vi.fn(),
  deployProps: null as Record<string, unknown> | null,
  manualRunFeedback: { state: 'idle' } as ReturnType<
    typeof useWorkflowExecution
  >['manualRunFeedback'],
  logError: vi.fn(),
  run: vi.fn(),
  shortcut: null as { handler: () => void; disabled: boolean } | null,
  layoutSession: {
    doc: null as Y.Doc | null,
    provider: null as object | null,
    error: null as string | null,
  },
}))

vi.mock('@/lib/auth-client', () => ({ useSession: () => ({ data: null }) }))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ ...console, error: mocks.logError }),
}))
vi.mock('@/lib/workflows/triggers', () => ({
  listWorkflowRunTriggers: () => [{ blockId: 'trigger-1' }],
}))
vi.mock('@/lib/yjs/use-workflow-doc', () => ({
  useWorkflowBlocks: () => ({}),
  useWorkflowEdges: () => [],
}))
vi.mock('@/lib/yjs/workflow-session-host', () => ({
  useWorkflowSession: () => ({ canEdit: mocks.canEdit }),
}))
vi.mock('@/lib/yjs/workflow-shared-session', () => ({
  getSharedWorkflowSessionState: () => mocks.layoutSession,
}))
vi.mock('@/app/workspace/[workspaceId]/components/use-keyboard-shortcuts', () => ({
  getKeyboardShortcutText: () => 'shortcut',
  useKeyboardShortcuts: (handler: () => void, disabled: boolean) => {
    mocks.shortcut = { handler, disabled }
  },
}))
vi.mock('@/app/workspace/[workspaceId]/providers/workspace-permissions-provider', () => ({
  useUserPermissionsContext: () => ({ canAdmin: true, isLoading: false }),
}))
vi.mock('@/hooks/workflow/use-workflow-execution', () => ({
  useWorkflowExecution: () => ({
    isExecuting: mocks.isExecuting,
    isWorkflowSessionReady: true,
    manualRunFeedback: mocks.manualRunFeedback,
    handleRunWorkflow: mocks.run,
    handleCancelExecution: mocks.cancel,
  }),
}))
vi.mock('@/widgets/widgets/editor_workflow/components/control-bar/components', () => ({
  DeploymentControls: (props: Record<string, unknown>) => {
    mocks.deployProps = props
    return null
  },
  ExportControls: () => <div data-testid='export' />,
}))
vi.mock('@/widgets/widgets/editor_workflow/components/control-bar/auto-layout', () => ({
  applyAutoLayoutToActiveWorkflow: mocks.applyLayout,
}))
vi.mock('@/widgets/widgets/editor_workflow/context/workflow-route-context', () => ({
  useWorkflowRoute: () => ({ workflowId: 'workflow-1', channelId: 'channel-1' }),
}))
vi.mock('@/widgets/hooks/use-workflow-widget-state', () => ({
  useWorkflowWidgetState: () => ({ resolvedWorkflowId: null }),
}))

it('renders no controls when there is no selected workflow', () => {
  expect(
    renderToStaticMarkup(<WorkflowWidgetControlBar workspaceId='ws' channelId='channel-1' />)
  ).toBe('')
})

it.each([false, true])(
  'checks the session after loading auto-layout (rejected=%s)',
  async (rejected) => {
    const { applyAutoLayoutToActiveWorkflow } =
      await vi.importActual<typeof import('./auto-layout')>('./auto-layout')
    const doc = new Y.Doc()
    setWorkflowState(doc, {
      ...createWorkflowSnapshot(),
      blocks: {
        a: {
          id: 'a',
          type: 'function',
          name: 'Function',
          position: { x: 0, y: 0 },
          subBlocks: {},
          outputs: {},
          enabled: true,
        },
      },
    })
    registerWorkflowSession({ workflowId: 'layout', doc })
    mocks.layoutSession = { doc, provider: {}, error: null }
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }))
    vi.stubGlobal('fetch', fetch)
    try {
      const pending = applyAutoLayoutToActiveWorkflow({ workflowId: 'layout' })
      if (rejected) mocks.layoutSession = { doc, provider: null, error: 'Yjs session was rejected' }
      expect((await pending).success).toBe(!rejected)
      expect(fetch).toHaveBeenCalledTimes(rejected ? 0 : 1)
      expect(getRegisteredWorkflowSession('layout')?.doc).toBe(doc)
    } finally {
      unregisterWorkflowSession('layout', doc)
      doc.destroy()
      mocks.layoutSession = { doc: null, provider: null, error: null }
      vi.unstubAllGlobals()
    }
  }
)

it('shows only icon controls through execution and layout failures and keeps cancellation available', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({ isDeployed: false }) }))
  )
  const render = async () => {
    await act(async () =>
      root.render(
        <TooltipProvider>
          <ControlBar />
        </TooltipProvider>
      )
    )
    expect(container.querySelector('[role="status"], [role="alert"]')).toBeNull()
    expect(container.textContent).toBe('')
  }
  const button = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!

  await render()
  act(() => button('Run').click())
  expect(mocks.run).toHaveBeenCalledExactlyOnceWith({ triggerBlockId: 'trigger-1' })
  const layout = button('Auto Layout')
  const tryLayout = async (expectedTooltip: string | RegExp) => {
    await act(async () => {
      layout.click()
      await vi.dynamicImportSettled()
    })
    expect(layout).toBeEnabled()
    expect(container.textContent).toBe('')
    await act(async () => {
      // A retry dismisses the tooltip even when the button keeps keyboard focus.
      layout.blur()
      layout.focus()
    })
    await expect
      .poll(() => document.querySelector('[role="tooltip"][data-open]'))
      .toHaveTextContent(expectedTooltip)
  }
  mocks.applyLayout.mockResolvedValueOnce({ success: false, error: 'Layout unavailable' })
  await tryLayout('Could not apply auto layout. Layout unavailable')
  expect(layout).toHaveAccessibleDescription('Could not apply auto layout. Layout unavailable')
  expect(layout.querySelector('.lucide-triangle-alert')).toBeInTheDocument()
  expect(mocks.logError).toHaveBeenCalledWith('Auto layout failed:', 'Layout unavailable')
  const error = new Error('Layout interrupted')
  mocks.applyLayout.mockRejectedValueOnce(error)
  await tryLayout('Could not apply auto layout. Layout interrupted')
  expect(mocks.logError).toHaveBeenCalledWith('Auto layout error:', error)
  mocks.applyLayout.mockResolvedValueOnce({ success: true })
  await tryLayout(/^Auto Layout/)
  expect(layout.querySelector('.lucide-layout-dashboard')).toBeInTheDocument()
  mocks.canEdit = false
  await render()
  expect(button('Run')).toBeDisabled()
  expect(mocks.shortcut?.disabled).toBe(true)
  mocks.shortcut?.handler()
  expect(mocks.run).toHaveBeenCalledOnce()
  expect(mocks.deployProps).toEqual(expect.objectContaining({ canEdit: false }))
  mocks.isExecuting = true
  mocks.manualRunFeedback = { state: 'running' }
  await render()
  act(() => button('Cancel execution').click())
  expect(mocks.cancel).toHaveBeenCalledOnce()

  mocks.isExecuting = false
  mocks.manualRunFeedback = { state: 'success' }
  await render()
  mocks.manualRunFeedback = { state: 'error', message: 'Driver failed' }
  await render()
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})
