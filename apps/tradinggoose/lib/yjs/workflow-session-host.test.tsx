/**
 * @vitest-environment jsdom
 */

import { act, Suspense, startTransition } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  useOptionalWorkflowSession,
  WorkflowSessionProvider,
} from '@/lib/yjs/workflow-session-host'
import type { SharedWorkflowSessionState } from '@/lib/yjs/workflow-shared-session'

const mocks = vi.hoisted(() => {
  const emptyState: SharedWorkflowSessionState = {
    doc: null,
    provider: null,
    awareness: null,
    canUndo: false,
    canRedo: false,
    isSynced: false,
    isLoading: true,
    error: null,
  }
  return {
    emptyState,
    states: new Map<string, SharedWorkflowSessionState>(),
    observations: vi.fn(),
  }
})

vi.mock('@/app/workspace/[workspaceId]/providers/workspace-permissions-provider', () => ({
  useUserPermissionsContext: () => ({ canEdit: true, isLoading: false }),
}))

vi.mock('@/lib/yjs/use-entity-fields', () => ({
  useYjsTargetSession: () => ({
    result: null,
    doc: null,
    isLoading: false,
    error: null,
  }),
}))

vi.mock('@/lib/yjs/workflow-shared-session', () => ({
  EMPTY_SHARED_WORKFLOW_SESSION_STATE: mocks.emptyState,
  getSharedWorkflowSessionState: (workflowId: string) =>
    mocks.states.get(workflowId) ?? mocks.emptyState,
  acquireSharedWorkflowSession: () => () => {},
  subscribeToSharedWorkflowSession: () => () => {},
  setSharedWorkflowSessionUser: vi.fn(),
  undoSharedWorkflowSession: vi.fn(),
  redoSharedWorkflowSession: vi.fn(),
}))

function SessionProbe() {
  const session = useOptionalWorkflowSession()
  mocks.observations({
    workflowId: session?.workflowId ?? null,
    doc: session?.doc ?? null,
    canEdit: session?.canEdit,
  })
  return null
}

const stateWithDoc = (doc: Y.Doc): SharedWorkflowSessionState => ({
  ...mocks.emptyState,
  doc,
  isSynced: true,
  isLoading: false,
})

describe('WorkflowSessionProvider', () => {
  it('keeps the committed write target during a suspended workflow change', async () => {
    const reactActEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const root = createRoot(document.createElement('div'))
    const doc = new Y.Doc()
    let session: ReturnType<typeof useOptionalWorkflowSession>
    const pending = new Promise<never>(() => {})
    function Probe({ suspend }: { suspend: boolean }) {
      session = useOptionalWorkflowSession()
      if (suspend) throw pending
      return null
    }
    const render = (workflowId: string, suspend: boolean) =>
      root.render(
        <Suspense fallback={null}>
          <WorkflowSessionProvider workspaceId='workspace-1' workflowId={workflowId}>
            <Probe suspend={suspend} />
          </WorkflowSessionProvider>
        </Suspense>
      )
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    mocks.states.set('workflow-a', stateWithDoc(doc))
    try {
      await act(async () => render('workflow-a', false))
      const committed = session!
      await act(async () => startTransition(() => render('workflow-b', true)))
      const write = vi.fn()
      committed.transactWorkflow(write)
      expect(write).toHaveBeenCalledExactlyOnceWith(doc)
    } finally {
      act(() => root.unmount())
      doc.destroy()
      mocks.states.clear()
      reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false
    }
  })

  it.each([false, true])('blocks rejected writes before rerender: %s', async (beforeRerender) => {
    const reactActEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const root = createRoot(document.createElement('div'))
    const doc = new Y.Doc()
    let session: ReturnType<typeof useOptionalWorkflowSession>
    function Probe() {
      session = useOptionalWorkflowSession()
      return null
    }
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    const rejectedState = {
      ...stateWithDoc(doc),
      canUndo: true,
      canRedo: true,
      error: 'Yjs session was rejected',
    }
    mocks.states.set('rejected', beforeRerender ? stateWithDoc(doc) : rejectedState)
    try {
      await act(async () =>
        root.render(
          <WorkflowSessionProvider workspaceId='workspace-1' workflowId='rejected'>
            <Probe />
          </WorkflowSessionProvider>
        )
      )
      if (beforeRerender) mocks.states.set('rejected', rejectedState)
      else expect(session!).toMatchObject({ doc, canEdit: false, canUndo: false, canRedo: false })
      const write = vi.fn()
      session!.transactWorkflow(write)
      expect(write).not.toHaveBeenCalled()
      expect(session!.readWorkflowSnapshot()).not.toBeNull()
    } finally {
      act(() => root.unmount())
      doc.destroy()
      mocks.states.clear()
      reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false
    }
  })

  it('never exposes the departed workflow document under a new workflow identity', async () => {
    const reactActEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const container = document.createElement('div')
    const root = createRoot(container)
    const workflowADoc = new Y.Doc()
    const workflowBDoc = new Y.Doc()
    const renderSession = (workflowId: string) =>
      act(async () => {
        root.render(
          <WorkflowSessionProvider workspaceId='workspace-1' workflowId={workflowId}>
            <SessionProbe />
          </WorkflowSessionProvider>
        )
      })

    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    mocks.states.set('workflow-a', stateWithDoc(workflowADoc))
    mocks.states.set('workflow-b', stateWithDoc(workflowBDoc))

    try {
      await renderSession('workflow-a')
      expect(mocks.observations).toHaveBeenLastCalledWith({
        workflowId: 'workflow-a',
        doc: workflowADoc,
        canEdit: true,
      })

      await renderSession('workflow-b')
      expect(mocks.observations).not.toHaveBeenCalledWith(
        expect.objectContaining({ workflowId: 'workflow-b', doc: workflowADoc })
      )
      expect(mocks.observations).toHaveBeenCalledWith({
        workflowId: 'workflow-b',
        doc: null,
        canEdit: false,
      })
      expect(mocks.observations).toHaveBeenLastCalledWith({
        workflowId: 'workflow-b',
        doc: workflowBDoc,
        canEdit: true,
      })
    } finally {
      act(() => root.unmount())
      workflowADoc.destroy()
      workflowBDoc.destroy()
      mocks.states.clear()
      reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false
    }
  })
})
