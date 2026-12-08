import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  YJS_CLOSE_CODE_AUTHORIZATION_REVOKED,
  YJS_CLOSE_CODE_DOCUMENT_REJECTED,
} from '@/lib/copilot/review-sessions/types'
import { YJS_ORIGINS } from '@/lib/yjs/transaction-origins'
import { validateWorkflowToolLists, WORKFLOW_BLOCK_DELETED } from '@/lib/yjs/workflow-serializers'
import {
  getToolInputFields,
  readWorkflowSnapshot,
  setWorkflowState,
} from '@/lib/yjs/workflow-session'

vi.unmock('@/blocks/registry')

const mockBootstrapYjsProvider = vi.fn()
const mockWaitForYjsSync = vi.fn()
const mockRegisterWorkflowSession = vi.fn()
const mockUnregisterWorkflowSession = vi.fn()

vi.mock('@/lib/yjs/provider', () => ({
  bootstrapYjsProvider: (...args: any[]) => mockBootstrapYjsProvider(...args),
  waitForYjsSync: (...args: any[]) => mockWaitForYjsSync(...args),
}))

vi.mock('@/lib/yjs/workflow-session-registry', () => ({
  registerWorkflowSession: (...args: any[]) => mockRegisterWorkflowSession(...args),
  unregisterWorkflowSession: (...args: any[]) => mockUnregisterWorkflowSession(...args),
}))

function createMockProvider() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()

  return {
    awareness: {
      getLocalState: vi.fn(() => ({})),
      setLocalState: vi.fn(),
    },
    connect: vi.fn(),
    destroy: vi.fn(),
    disconnect: vi.fn(),
    emit: (event: string, ...args: any[]) => {
      for (const handler of listeners.get(event) ?? []) handler(...args)
    },
    off: vi.fn((event: string, handler: (...args: any[]) => void) => {
      listeners.get(event)?.delete(handler)
    }),
    on: vi.fn((event: string, handler: (...args: any[]) => void) => {
      const handlers = listeners.get(event) ?? new Set()
      handlers.add(handler)
      listeners.set(event, handlers)
    }),
  }
}

function createBootstrapResult(doc: Y.Doc, provider: ReturnType<typeof createMockProvider>) {
  let resolveLifecycle!: (event: unknown) => void
  const lifecycle = new Promise((resolve) => {
    resolveLifecycle = resolve
  })
  const result = {
    doc,
    provider,
    lifecycle,
    persist: vi.fn(),
    dispose: vi.fn(() => {
      provider.disconnect()
      provider.destroy()
      doc.destroy()
    }),
    emitTerminal: (error: Error & { retryable: false }) =>
      resolveLifecycle({ type: 'terminal-failure', error }),
    emitLineageReplaced: (pendingLocalEdits?: unknown) =>
      resolveLifecycle({ type: 'lineage-replaced', pendingLocalEdits }),
  }
  return result
}

async function waitForCondition(assertion: () => void, timeoutMs = 1000) {
  const start = Date.now()

  while (true) {
    try {
      assertion()
      return
    } catch (error) {
      if (Date.now() - start >= timeoutMs) {
        throw error
      }
      if (vi.isFakeTimers()) {
        await vi.advanceTimersByTimeAsync(10)
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
  }
}

describe('workflow shared session lifecycle', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    mockBootstrapYjsProvider.mockReset()
    mockWaitForYjsSync.mockReset()
    mockWaitForYjsSync.mockResolvedValue(undefined)
    mockRegisterWorkflowSession.mockReset()
    mockUnregisterWorkflowSession.mockReset()
    globalThis.__workflowYjsSessionEntries = undefined
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock('@/lib/yjs/workflow-session-host')
    globalThis.__workflowYjsSessionEntries = undefined
  })

  it('does not publish a readable doc before bootstrap completes', async () => {
    const doc = new Y.Doc()
    const provider = createMockProvider()
    let finishBootstrap!: () => void
    const bootstrapReady = new Promise<void>((resolve) => {
      finishBootstrap = resolve
    })

    mockBootstrapYjsProvider.mockImplementation(async () => {
      await bootstrapReady
      return createBootstrapResult(doc, provider)
    })

    const { acquireSharedWorkflowSession, getSharedWorkflowSessionState } = await import(
      './workflow-shared-session'
    )

    const release = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })

    await waitForCondition(() => {
      expect(mockBootstrapYjsProvider).toHaveBeenCalledTimes(1)
    })
    expect(getSharedWorkflowSessionState('workflow-1')).toMatchObject({
      doc: null,
      isLoading: true,
    })

    finishBootstrap()

    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').doc).toBe(doc)
      expect(getSharedWorkflowSessionState('workflow-1').isLoading).toBe(false)
    })

    release()
  })

  it('reuses one workflow session and clears it on terminal revocation', async () => {
    const doc = new Y.Doc()
    const provider = createMockProvider()

    const result = createBootstrapResult(doc, provider)
    mockBootstrapYjsProvider.mockResolvedValue(result)

    const {
      acquireSharedWorkflowSession,
      acquireWritableWorkflowSessionLease,
      getSharedWorkflowSessionState,
    } = await import('./workflow-shared-session')

    const releaseEditor = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })
    const releaseChat = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })

    await waitForCondition(() => {
      expect(mockBootstrapYjsProvider).toHaveBeenCalledTimes(1)
      expect(getSharedWorkflowSessionState('workflow-1').provider).toBe(provider as any)
    })
    expect(mockBootstrapYjsProvider.mock.calls[0]).toEqual([
      expect.objectContaining({
        workspaceId: 'workspace-1',
        entityKind: 'workflow',
        entityId: 'workflow-1',
        yjsSessionId: 'workflow-1',
      }),
      undefined,
      'write',
      undefined,
    ])

    const writeLease = await acquireWritableWorkflowSessionLease({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })
    expect(mockWaitForYjsSync).toHaveBeenCalledWith(provider)
    expect(writeLease.session.workspaceId).toBe('workspace-1')
    writeLease.release()

    expect(mockRegisterWorkflowSession).toHaveBeenCalledWith({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
      doc,
    })

    result.emitTerminal(
      Object.assign(new Error('Authorization revoked'), { retryable: false as const })
    )
    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1')).toMatchObject({
        doc: null,
        provider: null,
        error: 'Authorization revoked',
      })
    })
    expect(mockUnregisterWorkflowSession).toHaveBeenCalledWith('workflow-1', doc)
    expect(result.dispose).toHaveBeenCalledOnce()
    await expect(
      acquireWritableWorkflowSessionLease({
        workflowId: 'workflow-1',
        workspaceId: 'workspace-1',
      })
    ).rejects.toThrow('Authorization revoked')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mockBootstrapYjsProvider).toHaveBeenCalledOnce()
    releaseEditor()
    releaseChat()
  })

  it.each([true, false])('retains recovery state: %s', async (retainLocal) => {
    const stale = createBootstrapResult(new Y.Doc(), createMockProvider())
    const fresh = createBootstrapResult(new Y.Doc(), createMockProvider())
    mockBootstrapYjsProvider
      .mockResolvedValueOnce(stale)
      .mockRejectedValueOnce(new Error('realtime unavailable'))
      .mockResolvedValueOnce(fresh)

    const {
      acquireSharedWorkflowSession,
      acquireWritableWorkflowSessionLease,
      getSharedWorkflowSessionState,
    } = await import('./workflow-shared-session')
    const release = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })
    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').doc).toBe(stale.doc)
    })

    const pendingLocalEdits = {
      base: new Uint8Array([0]),
      replay: [{ pending: true, update: new Uint8Array([1]) }],
    }
    stale.emitLineageReplaced(pendingLocalEdits)
    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').error).toBe('realtime unavailable')
    })
    expect(stale.dispose).not.toHaveBeenCalled()
    expect(mockUnregisterWorkflowSession).not.toHaveBeenCalledWith('workflow-1', stale.doc)
    await vi.advanceTimersByTimeAsync(1_000)
    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').doc).toBe(fresh.doc)
    })

    expect(stale.dispose).toHaveBeenCalledOnce()
    expect(mockBootstrapYjsProvider.mock.calls.slice(1)).toEqual([
      [
        expect.objectContaining({ yjsSessionId: 'workflow-1' }),
        undefined,
        'write',
        pendingLocalEdits,
      ],
      [
        expect.objectContaining({ yjsSessionId: 'workflow-1' }),
        undefined,
        'write',
        pendingLocalEdits,
      ],
    ])

    const conflict = Object.assign(
      new Error(retainLocal ? 'Duplicate block name Shared' : 'Authorization revoked'),
      {
        retryable: false,
        code: retainLocal ? YJS_CLOSE_CODE_DOCUMENT_REJECTED : YJS_CLOSE_CODE_AUTHORIZATION_REVOKED,
      }
    )
    mockBootstrapYjsProvider.mockRejectedValue(conflict)
    fresh.emitLineageReplaced(pendingLocalEdits)
    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1')).toMatchObject({
        doc: retainLocal ? fresh.doc : null,
        isLoading: false,
        error: conflict.message,
      })
    })
    expect(fresh.dispose).toHaveBeenCalledTimes(retainLocal ? 0 : 1)
    if (retainLocal)
      expect(mockUnregisterWorkflowSession).not.toHaveBeenCalledWith('workflow-1', fresh.doc)
    await expect(
      acquireWritableWorkflowSessionLease({
        workflowId: 'workflow-1',
        workspaceId: 'workspace-1',
      })
    ).rejects.toThrow(conflict.message)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mockBootstrapYjsProvider).toHaveBeenCalledTimes(4)
    release()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(fresh.dispose).toHaveBeenCalledOnce()
  })

  it('keeps the shared session alive when a new consumer reacquires during the destroy grace window', async () => {
    const doc = new Y.Doc()
    const destroyDoc = vi.spyOn(doc, 'destroy')
    const provider = createMockProvider()

    mockBootstrapYjsProvider.mockResolvedValue(createBootstrapResult(doc, provider))

    const { acquireSharedWorkflowSession, getSharedWorkflowSessionState } = await import(
      './workflow-shared-session'
    )

    const releaseEditor = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })

    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').provider).toBe(provider as any)
    })

    releaseEditor()
    await vi.advanceTimersByTimeAsync(1_000)

    const releaseChat = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })

    await vi.advanceTimersByTimeAsync(2_000)

    expect(mockBootstrapYjsProvider).toHaveBeenCalledTimes(1)
    expect(mockUnregisterWorkflowSession).not.toHaveBeenCalled()
    expect(provider.disconnect).not.toHaveBeenCalled()
    expect(provider.destroy).not.toHaveBeenCalled()
    expect(destroyDoc).not.toHaveBeenCalled()

    releaseChat()
    await vi.advanceTimersByTimeAsync(2_500)

    expect(mockUnregisterWorkflowSession).toHaveBeenCalledTimes(1)
    expect(provider.disconnect).toHaveBeenCalledTimes(1)
    expect(provider.destroy).toHaveBeenCalledTimes(1)
    expect(destroyDoc).toHaveBeenCalledTimes(1)
  })

  it('keeps quick block moves and deletions separate during synchronized undo/redo', async () => {
    const doc = new Y.Doc()
    const peer = new Y.Doc()
    let currentDoc = doc
    vi.doMock('@/lib/yjs/workflow-session-host', () => ({
      useWorkflowSession: () => {
        const doc = currentDoc
        return {
          doc,
          transactWorkflow: (fn: (doc: Y.Doc) => void, origin?: string) =>
            doc.transact(() => fn(doc), origin),
        }
      },
    }))
    const { useWorkflowMutations } = await import('./use-workflow-doc')
    let mutations!: ReturnType<typeof useWorkflowMutations>
    function Harness() {
      mutations = useWorkflowMutations()
      return null
    }
    renderToStaticMarkup(React.createElement(Harness))
    mutations.addBlock('agent', 'agent', 'Agent', { x: 0, y: 0 })
    mutations.addBlock('other', 'function', 'Other', { x: 0, y: 0 })
    mutations.setSubBlockValue('agent', 'systemPrompt', 'keep')
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
    doc.on('update', (update: Uint8Array) => Y.applyUpdate(peer, update, 'remote'))
    mockBootstrapYjsProvider.mockResolvedValue(createBootstrapResult(doc, createMockProvider()))
    const {
      acquireSharedWorkflowSession,
      getSharedWorkflowSessionState,
      undoSharedWorkflowSession,
      redoSharedWorkflowSession,
    } = await import('./workflow-shared-session')
    const release = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })
    await waitForCondition(() => expect(getSharedWorkflowSessionState('workflow-1').doc).toBe(doc))

    mutations.setSubBlockValue('agent', 'systemPrompt', 'local text')
    currentDoc = peer
    renderToStaticMarkup(React.createElement(Harness))
    peer.on('update', (update: Uint8Array) => Y.applyUpdate(doc, update, 'remote'))
    mutations.addBlock('remote', 'function', 'Remote', { x: 0, y: 0 })
    expect(getSharedWorkflowSessionState('workflow-1').canUndo).toBe(true)
    undoSharedWorkflowSession('workflow-1')
    expect(readWorkflowSnapshot(doc).blocks.agent.subBlocks.systemPrompt.value).toBe('keep')
    expect(readWorkflowSnapshot(doc).blocks.remote).toBeDefined()
    currentDoc = doc
    renderToStaticMarkup(React.createElement(Harness))

    mutations.updateBlockPosition('agent', { x: 10, y: 20 })
    mutations.removeBlock('agent')
    mutations.updateBlockPosition('other', { x: 5, y: 6 })
    undoSharedWorkflowSession('workflow-1')
    for (const candidate of [doc, peer]) {
      const blocks = readWorkflowSnapshot(candidate).blocks
      expect(blocks.agent).toBeUndefined()
      expect(blocks.other.position).toEqual({ x: 0, y: 0 })
    }
    for (const [action, position] of [
      [undoSharedWorkflowSession, { x: 10, y: 20 }],
      [undoSharedWorkflowSession, { x: 0, y: 0 }],
      [redoSharedWorkflowSession, { x: 10, y: 20 }],
      [redoSharedWorkflowSession, undefined],
      [undoSharedWorkflowSession, { x: 10, y: 20 }],
    ] as const) {
      action('workflow-1')
      for (const candidate of [peer, doc]) {
        validateWorkflowToolLists(getToolInputFields, candidate)
        const block = readWorkflowSnapshot(candidate).blocks.agent
        expect(block?.position).toEqual(position)
        if (block) expect(block.subBlocks.systemPrompt.value).toBe('keep')
      }
      expect(readWorkflowSnapshot(peer)).toEqual(readWorkflowSnapshot(doc))
    }
    mutations.setSubBlockValue('agent', 'systemPrompt', 'one')
    mutations.setSubBlockValue('agent', 'systemPrompt', 'two')
    undoSharedWorkflowSession('workflow-1')
    for (const candidate of [doc, peer])
      expect(readWorkflowSnapshot(candidate).blocks.agent.subBlocks.systemPrompt.value).toBe('keep')
    mutations.updateBlockPosition('agent', { x: 30, y: 40 })
    undoSharedWorkflowSession('workflow-1')
    mutations.updateBlockPosition('other', { x: 50, y: 60 })
    peer.getMap<Y.Map<any>>('subBlockFields').get('agent')!.set(WORKFLOW_BLOCK_DELETED, true)
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote')
    expect(getSharedWorkflowSessionState('workflow-1')).toMatchObject({
      canUndo: false,
      canRedo: false,
    })
    undoSharedWorkflowSession('workflow-1')
    expect(() => undoSharedWorkflowSession('workflow-1')).not.toThrow()
    for (const candidate of [doc, peer]) {
      validateWorkflowToolLists(getToolInputFields, candidate)
      const blocks = readWorkflowSnapshot(candidate).blocks
      expect(blocks.agent).toBeUndefined()
      expect(blocks.other.position).toEqual({ x: 50, y: 60 })
    }
    redoSharedWorkflowSession('workflow-1')
    expect(readWorkflowSnapshot(doc)).toEqual(readWorkflowSnapshot(peer))
    expect(readWorkflowSnapshot(doc).blocks.agent).toBeUndefined()
    expect(readWorkflowSnapshot(doc).blocks.other.position).toEqual({ x: 50, y: 60 })

    mutations.addBlock('loop', 'loop', 'Loop', { x: 0, y: 0 }, undefined, undefined, undefined, {
      initialSubBlockValues: { whileCondition: 'true' },
      autoConnectEdge: { id: 'edge', source: 'other', target: 'loop' },
    })
    const fields = doc.getMap<Y.Map<any>>('subBlockFields').get('loop')!
    const delayed = new Y.Doc()
    Y.applyUpdate(delayed, Y.encodeStateAsUpdate(doc))
    const beforeEdit = Y.encodeStateVector(delayed)
    const { setWorkflowSubBlockValues } = await import('./workflow-session')
    setWorkflowSubBlockValues(delayed, [
      { blockId: 'loop', subBlockId: 'whileCondition', value: 'false' },
    ])
    setWorkflowState(peer, structuredClone(readWorkflowSnapshot(peer)), YJS_ORIGINS.SYSTEM)
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote')
    undoSharedWorkflowSession('workflow-1')
    expect(readWorkflowSnapshot(doc).blocks.loop).toBeUndefined()
    expect(readWorkflowSnapshot(doc).edges).toEqual([])
    redoSharedWorkflowSession('workflow-1')
    expect(doc.getMap('subBlockFields').get('loop')).toBe(fields)
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(delayed, beforeEdit), 'remote')
    for (const candidate of [doc, peer]) {
      validateWorkflowToolLists(getToolInputFields, candidate)
      expect(readWorkflowSnapshot(candidate).blocks.loop.subBlocks.whileCondition.value).toBe(
        'false'
      )
      expect(readWorkflowSnapshot(candidate).edges).toEqual([
        { id: 'edge', source: 'other', target: 'loop' },
      ])
    }
    mutations.removeBlock('loop')
    setWorkflowState(peer, structuredClone(readWorkflowSnapshot(peer)), YJS_ORIGINS.SYSTEM)
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote')
    undoSharedWorkflowSession('workflow-1')
    for (const candidate of [doc, peer]) {
      validateWorkflowToolLists(getToolInputFields, candidate)
      expect(readWorkflowSnapshot(candidate).blocks.loop).toBeDefined()
      expect(readWorkflowSnapshot(candidate).edges).toEqual([
        { id: 'edge', source: 'other', target: 'loop' },
      ])
    }
    delayed.destroy()
    release()
    await vi.advanceTimersByTimeAsync(2_500)
    peer.destroy()
  })

  it('resets undo/redo for remote connections without losing edits or later undo', async () => {
    const doc = new Y.Doc()
    const peer = new Y.Doc()
    let currentDoc = doc
    vi.doMock('@/lib/yjs/workflow-session-host', () => ({
      useWorkflowSession: () => {
        const doc = currentDoc
        return {
          doc,
          transactWorkflow: (fn: (doc: Y.Doc) => void, origin?: string) =>
            doc.transact(() => fn(doc), origin),
        }
      },
    }))
    const { useWorkflowMutations } = await import('./use-workflow-doc')
    let mutations!: ReturnType<typeof useWorkflowMutations>
    function Harness() {
      mutations = useWorkflowMutations()
      return null
    }
    mockBootstrapYjsProvider.mockResolvedValue(createBootstrapResult(doc, createMockProvider()))
    const {
      acquireSharedWorkflowSession,
      getSharedWorkflowSessionState,
      undoSharedWorkflowSession,
      redoSharedWorkflowSession,
    } = await import('./workflow-shared-session')
    const release = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })
    await waitForCondition(() => expect(getSharedWorkflowSessionState('workflow-1').doc).toBe(doc))
    renderToStaticMarkup(React.createElement(Harness))
    mutations.addBlock('x', 'function', 'X', { x: 0, y: 0 })
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc), 'remote')
    currentDoc = peer
    renderToStaticMarkup(React.createElement(Harness))
    const peerMutations = mutations
    mutations.updateBlockPosition('x', { x: 10, y: 20 })
    mutations.updateNodeDimensions('x', { width: 400, height: 200 })
    mutations.toggleBlockEnabled('x')
    mutations.updateBlockName('x', 'x')
    mutations.setSubBlockValue('x', 'code', 'peer text')
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote')
    expect(getSharedWorkflowSessionState('workflow-1').canUndo).toBe(true)
    mutations.addBlock('y', 'function', 'Y', { x: 100, y: 0 }, undefined, undefined, undefined, {
      initialSubBlockValues: { code: 'return "peer work"' },
      autoConnectEdge: { id: 'xy', source: 'x', target: 'y' },
    })
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote')
    const updates = vi.fn((update: Uint8Array) => {
      Y.applyUpdate(peer, update, 'remote')
      validateWorkflowToolLists(getToolInputFields, peer)
    })
    doc.on('update', updates)
    const beforeUndo = readWorkflowSnapshot(doc)
    expect(getSharedWorkflowSessionState('workflow-1').canUndo).toBe(false)
    undoSharedWorkflowSession('workflow-1')
    expect(updates).not.toHaveBeenCalled()
    expect(readWorkflowSnapshot(doc)).toEqual(beforeUndo)

    currentDoc = doc
    renderToStaticMarkup(React.createElement(Harness))
    mutations.setSubBlockValue('y', 'code', 'local text')
    for (const [action, code] of [
      [undoSharedWorkflowSession, 'return "peer work"'],
      [redoSharedWorkflowSession, 'local text'],
      [undoSharedWorkflowSession, 'return "peer work"'],
    ] as const) {
      action('workflow-1')
      expect(readWorkflowSnapshot(doc).blocks.y.subBlocks.code.value).toBe(code)
    }
    expect(getSharedWorkflowSessionState('workflow-1').canRedo).toBe(true)
    peerMutations.removeEdge('xy')
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote')
    expect(getSharedWorkflowSessionState('workflow-1').canRedo).toBe(false)
    updates.mockClear()
    redoSharedWorkflowSession('workflow-1')
    expect(updates).not.toHaveBeenCalled()
    for (const candidate of [doc, peer]) {
      validateWorkflowToolLists(getToolInputFields, candidate)
      expect(readWorkflowSnapshot(candidate).blocks.x.subBlocks.code.value).toBe('peer text')
      expect(readWorkflowSnapshot(candidate).blocks.y.subBlocks.code.value).toBe(
        'return "peer work"'
      )
    }
    expect(readWorkflowSnapshot(doc)).toEqual(readWorkflowSnapshot(peer))
    release()
    await vi.advanceTimersByTimeAsync(2_500)
    peer.destroy()
  })

  it.each(
    [
      ['parent', 'loop'],
      ['name', 'function'],
      ['trigger', 'manual_trigger'],
    ].flatMap(([conflict, type]) => ['add', 'edit'].map((change) => ({ conflict, type, change })))
  )('resets $conflict undo after a remote block $change', async ({ conflict, type, change }) => {
    const doc = new Y.Doc()
    const peer = new Y.Doc()
    let currentDoc = doc
    vi.doMock('@/lib/yjs/workflow-session-host', () => ({
      useWorkflowSession: () => {
        const doc = currentDoc
        return {
          doc,
          transactWorkflow: (fn: (doc: Y.Doc) => void, origin?: string) =>
            doc.transact(() => fn(doc), origin),
        }
      },
    }))
    const { useWorkflowMutations } = await import('./use-workflow-doc')
    let mutations!: ReturnType<typeof useWorkflowMutations>
    function Harness() {
      mutations = useWorkflowMutations()
      return null
    }
    renderToStaticMarkup(React.createElement(Harness))
    if (conflict !== 'parent') mutations.addBlock('original', type, 'Original', { x: 0, y: 0 })
    if (change === 'edit') mutations.addBlock('remote', 'function', 'Replacement', { x: 10, y: 20 })
    setWorkflowState(doc, readWorkflowSnapshot(doc))
    mockBootstrapYjsProvider.mockResolvedValue(createBootstrapResult(doc, createMockProvider()))
    const {
      acquireSharedWorkflowSession,
      getSharedWorkflowSessionState,
      undoSharedWorkflowSession,
    } = await import('./workflow-shared-session')
    const release = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })
    await waitForCondition(() => expect(getSharedWorkflowSessionState('workflow-1').doc).toBe(doc))
    if (conflict === 'name') mutations.setSubBlockValue('original', 'code', 'local text')
    if (conflict === 'parent') mutations.addBlock('original', type, 'Original', { x: 0, y: 0 })
    else if (conflict === 'name') mutations.updateBlockName('original', 'Renamed')
    else mutations.removeBlock('original')
    expect(getSharedWorkflowSessionState('workflow-1').canUndo).toBe(true)
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc), 'remote')
    currentDoc = peer
    renderToStaticMarkup(React.createElement(Harness))
    if (change === 'add') {
      mutations.addBlock(
        'remote',
        conflict === 'parent' ? 'function' : type,
        conflict === 'name' ? 'Original' : 'Replacement',
        { x: 10, y: 20 },
        undefined,
        conflict === 'parent' ? 'original' : undefined
      )
    } else if (conflict === 'parent') mutations.updateParentId('remote', 'original', 'parent')
    else if (conflict === 'name') mutations.updateBlockName('remote', 'Original')
    else {
      const state = structuredClone(readWorkflowSnapshot(peer))
      state.blocks.remote.type = type
      setWorkflowState(peer, state, YJS_ORIGINS.USER)
    }
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), 'remote')
    const updates = vi.fn((update: Uint8Array) => {
      Y.applyUpdate(peer, update, 'remote')
      validateWorkflowToolLists(getToolInputFields, peer)
    })
    doc.on('update', updates)
    const beforeUndo = readWorkflowSnapshot(doc)
    undoSharedWorkflowSession('workflow-1')
    expect(updates).not.toHaveBeenCalled()
    expect(getSharedWorkflowSessionState('workflow-1').canUndo).toBe(false)
    expect(readWorkflowSnapshot(doc)).toEqual(beforeUndo)
    expect(readWorkflowSnapshot(peer)).toEqual(beforeUndo)
    validateWorkflowToolLists(getToolInputFields, doc)
    release()
    await vi.advanceTimersByTimeAsync(2_500)
    peer.destroy()
  })

  it('tracks undo/redo for explicit workflow edit origins', async () => {
    const doc = new Y.Doc()
    const provider = createMockProvider()

    mockBootstrapYjsProvider.mockResolvedValue(createBootstrapResult(doc, provider))

    const {
      acquireSharedWorkflowSession,
      getSharedWorkflowSessionState,
      undoSharedWorkflowSession,
    } = await import('./workflow-shared-session')

    const release = acquireSharedWorkflowSession({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })

    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').doc).toBe(doc)
    })

    const workflowMap = doc.getMap('workflow')

    doc.transact(() => {
      workflowMap.set('direction', 'LR')
    }, YJS_ORIGINS.USER)

    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').canUndo).toBe(true)
    })

    provider.emit('sync', false)
    expect(getSharedWorkflowSessionState('workflow-1')).toMatchObject({
      doc,
      provider,
      canUndo: true,
    })
    provider.emit('sync', true)

    setWorkflowState(doc, readWorkflowSnapshot(doc), YJS_ORIGINS.SYSTEM)
    undoSharedWorkflowSession('workflow-1')

    await waitForCondition(() => {
      expect(workflowMap.get('direction')).toBeUndefined()
      expect(getSharedWorkflowSessionState('workflow-1').canRedo).toBe(true)
    })

    doc.transact(() => {
      workflowMap.set('direction', 'TD')
    }, YJS_ORIGINS.COPILOT_REVIEW_ACCEPT)

    await waitForCondition(() => {
      expect(getSharedWorkflowSessionState('workflow-1').canUndo).toBe(true)
    })

    undoSharedWorkflowSession('workflow-1')

    await waitForCondition(() => {
      expect(workflowMap.get('direction')).toBeUndefined()
    })

    release()
  })
})
