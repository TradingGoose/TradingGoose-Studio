'use client'

import type { WebsocketProvider } from 'y-websocket'
import * as Y from 'yjs'
import {
  type ReviewTargetDescriptor,
  YJS_CLOSE_CODE_DOCUMENT_REJECTED,
} from '@/lib/copilot/review-sessions/types'
import { deriveUserColor } from '@/lib/utils'
import {
  bootstrapYjsProvider,
  waitForYjsSync,
  type YjsPendingLocalEdits,
  type YjsProviderBootstrapResult,
} from '@/lib/yjs/provider'
import { createYjsUndoTrackedOrigins } from '@/lib/yjs/transaction-origins'
import {
  WORKFLOW_BLOCK_DELETED,
  WORKFLOW_BLOCK_STATE,
  WORKFLOW_SUB_BLOCK_FIELDS,
} from '@/lib/yjs/workflow-serializers'
import {
  getVariablesMap,
  readWorkflowMap,
  readWorkflowSubBlockFieldsMap,
  YJS_KEYS,
} from '@/lib/yjs/workflow-session'
import {
  type RegisteredWorkflowSession,
  registerWorkflowSession,
  unregisterWorkflowSession,
} from '@/lib/yjs/workflow-session-registry'
import { normalizeBlockName } from '@/stores/workflows/utils'

export interface SharedWorkflowSessionState {
  doc: Y.Doc | null
  provider: WebsocketProvider | null
  awareness: WebsocketProvider['awareness'] | null
  canUndo: boolean
  canRedo: boolean
  isSynced: boolean
  isLoading: boolean
  error: string | null
}

export interface SharedWorkflowSessionUser {
  id: string
  name?: string
  email?: string
}

interface SharedWorkflowSessionEntry {
  workflowId: string
  workspaceId: string | null
  refCount: number
  destroyTimeout: ReturnType<typeof setTimeout> | null
  state: SharedWorkflowSessionState
  listeners: Set<() => void>
  initPromise: Promise<void> | null
  result: YjsProviderBootstrapResult | null
  isTerminal: boolean
  undoManager: Y.UndoManager | null
  syncUndoState: (() => void) | null
  cleanup: (() => void) | null
  pendingLocalEdits?: YjsPendingLocalEdits
}

declare global {
  // eslint-disable-next-line no-var
  var __workflowYjsSessionEntries: Map<string, SharedWorkflowSessionEntry> | undefined
}

export const EMPTY_SHARED_WORKFLOW_SESSION_STATE: SharedWorkflowSessionState = {
  doc: null,
  provider: null,
  awareness: null,
  canUndo: false,
  canRedo: false,
  isSynced: false,
  isLoading: true,
  error: null,
}

const SHARED_SESSION_DESTROY_GRACE_MS = 2_500
const SESSION_REOPEN_RETRY_MS = 1_000

function getSharedSessionEntries(): Map<string, SharedWorkflowSessionEntry> {
  if (!globalThis.__workflowYjsSessionEntries) {
    globalThis.__workflowYjsSessionEntries = new Map()
  }

  return globalThis.__workflowYjsSessionEntries
}

function emitChange(entry: SharedWorkflowSessionEntry): void {
  for (const listener of entry.listeners) {
    listener()
  }
}

function setEntryState(
  entry: SharedWorkflowSessionEntry,
  patch: Partial<SharedWorkflowSessionState>
): void {
  const changed = Object.entries(patch).some(
    ([key, value]) => entry.state[key as keyof SharedWorkflowSessionState] !== value
  )

  if (!changed) {
    return
  }

  entry.state = {
    ...entry.state,
    ...patch,
  }
  emitChange(entry)
}

function cancelPendingDestroy(entry: SharedWorkflowSessionEntry): void {
  if (!entry.destroyTimeout) {
    return
  }

  clearTimeout(entry.destroyTimeout)
  entry.destroyTimeout = null
}

function createSessionEntry(args: {
  workflowId: string
  workspaceId: string | null
}): SharedWorkflowSessionEntry {
  return {
    workflowId: args.workflowId,
    workspaceId: args.workspaceId,
    refCount: 0,
    destroyTimeout: null,
    state: { ...EMPTY_SHARED_WORKFLOW_SESSION_STATE },
    listeners: new Set(),
    initPromise: null,
    result: null,
    isTerminal: false,
    undoManager: null,
    syncUndoState: null,
    cleanup: null,
  }
}

function disposeWorkflowSessionEntry(entry: SharedWorkflowSessionEntry): void {
  const result = entry.result
  entry.cleanup?.()
  entry.cleanup = null
  entry.undoManager?.destroy()
  entry.undoManager = null
  entry.syncUndoState = null
  entry.result = null
  unregisterWorkflowSession(entry.workflowId, result?.doc)
  result?.dispose()
}

function ensureSessionEntry(args: {
  workflowId: string
  workspaceId: string | null
}): SharedWorkflowSessionEntry {
  const entries = getSharedSessionEntries()
  const current = entries.get(args.workflowId)
  if (current) {
    cancelPendingDestroy(current)
    if (args.workspaceId != null) {
      current.workspaceId = args.workspaceId
    }
    return current
  }

  const entry = createSessionEntry(args)
  entries.set(args.workflowId, entry)
  return entry
}

async function initializeSharedSession(entry: SharedWorkflowSessionEntry): Promise<void> {
  const descriptor: ReviewTargetDescriptor = {
    workspaceId: entry.workspaceId,
    entityKind: 'workflow',
    entityId: entry.workflowId,
    yjsSessionId: entry.workflowId,
  }

  try {
    const result = await bootstrapYjsProvider(
      descriptor,
      undefined,
      'write',
      entry.pendingLocalEdits
    )

    if (entry.refCount === 0 || getSharedSessionEntries().get(entry.workflowId) !== entry) {
      result.dispose()
      return
    }

    if (entry.result) disposeWorkflowSessionEntry(entry)
    entry.pendingLocalEdits = undefined
    entry.result = result
    void result.lifecycle.then((event) => {
      if (entry.result !== result) return
      if (event.type === 'lineage-replaced') {
        entry.pendingLocalEdits = event.pendingLocalEdits
        setEntryState(entry, { ...EMPTY_SHARED_WORKFLOW_SESSION_STATE })
        if (entry.refCount > 0) entry.initPromise = initializeSharedSession(entry)
        return
      }
      entry.isTerminal = true
      const retainLocal = event.error.code === YJS_CLOSE_CODE_DOCUMENT_REJECTED
      if (!retainLocal) disposeWorkflowSessionEntry(entry)
      setEntryState(entry, {
        doc: retainLocal ? result.doc : null,
        provider: null,
        awareness: null,
        canUndo: false,
        canRedo: false,
        isSynced: false,
        isLoading: false,
        error: event.error.message,
      })
    })

    // shortcut: retain deleted content until session disposal, remove when Yjs #809 is fixed.
    result.doc.gc = false
    let changesGraph = false
    let separateCapture = false
    const undoManager = new Y.UndoManager(
      [
        readWorkflowMap(result.doc),
        readWorkflowSubBlockFieldsMap(result.doc),
        getVariablesMap(result.doc),
      ],
      {
        trackedOrigins: createYjsUndoTrackedOrigins(),
        captureTransaction: (transaction) => {
          const fields = result.doc.share.get(WORKFLOW_SUB_BLOCK_FIELDS)!
          const graphHistory =
            !transaction.local &&
            [...undoManager.undoStack, ...undoManager.redoStack].some((item) =>
              item.meta.get('workflowGraph')
            )
          // Remote graph changes can invalidate earlier local undo/redo.
          changesGraph = !!(
            transaction.changed
              .get(result.doc.share.get(YJS_KEYS.WORKFLOW)!)
              ?.has(YJS_KEYS.EDGES) ||
            transaction.changedParentTypes.get(fields)?.some((event) => {
              if (event.target === fields)
                return (
                  transaction.local ||
                  graphHistory ||
                  [...event.changes.keys.values()].some(({ action }) => action !== 'add')
                )
              if (!(event.target instanceof Y.Map) || event.target.parent !== fields) return false
              if (
                event.changes.keys.has(WORKFLOW_BLOCK_DELETED) &&
                (transaction.local ||
                  graphHistory ||
                  event.target.get(WORKFLOW_BLOCK_DELETED) === true)
              )
                return true
              const change = event.changes.keys.get(WORKFLOW_BLOCK_STATE)
              if (!change) return false
              const previous = change.oldValue
              const current = event.target.get(WORKFLOW_BLOCK_STATE)
              return (
                normalizeBlockName(previous?.name ?? '') !==
                  normalizeBlockName(current?.name ?? '') ||
                previous?.type !== current?.type ||
                previous?.data?.parentId !== current?.data?.parentId
              )
            })
          )
          if (!transaction.local && changesGraph) {
            undoManager.clear()
            return false
          }
          // Keep deleting a block separate from preceding and following edits.
          separateCapture = [...transaction.changed].some(
            ([type, keys]) => type === fields || keys.has(WORKFLOW_BLOCK_DELETED)
          )
          if (separateCapture) undoManager.stopCapturing()
          return true
        },
      }
    )
    undoManager.clear()

    const syncUndoState = (
      event?:
        | { stackItem: Y.UndoManager['undoStack'][number] }
        | { undoStackCleared: boolean; redoStackCleared: boolean }
    ) => {
      if (event && 'stackItem' in event) {
        if (changesGraph) event.stackItem.meta.set('workflowGraph', true)
        if (separateCapture) undoManager.stopCapturing()
      }
      setEntryState(entry, {
        canUndo: undoManager.canUndo(),
        canRedo: undoManager.canRedo(),
      })
    }

    const syncStatus = (synced: boolean) => {
      setEntryState(entry, { isSynced: synced })
    }

    undoManager.on('stack-item-added', syncUndoState)
    undoManager.on('stack-item-updated', syncUndoState)
    undoManager.on('stack-item-popped', syncUndoState)
    undoManager.on('stack-cleared', syncUndoState)
    result.provider.on('sync', syncStatus)

    entry.undoManager = undoManager
    entry.syncUndoState = syncUndoState
    entry.cleanup = () => {
      undoManager.off('stack-item-added', syncUndoState)
      undoManager.off('stack-item-updated', syncUndoState)
      undoManager.off('stack-item-popped', syncUndoState)
      undoManager.off('stack-cleared', syncUndoState)
      result.provider.off('sync', syncStatus)
    }

    registerWorkflowSession({
      workflowId: entry.workflowId,
      workspaceId: entry.workspaceId,
      doc: result.doc,
    })

    setEntryState(entry, {
      doc: result.doc,
      provider: result.provider,
      awareness: result.provider.awareness ?? null,
      canUndo: false,
      canRedo: false,
      isSynced: result.provider.synced === true,
      isLoading: false,
      error: null,
    })
  } catch (error) {
    if (entry.refCount === 0 || getSharedSessionEntries().get(entry.workflowId) !== entry) {
      return
    }

    entry.isTerminal = (error as { retryable?: unknown } | null)?.retryable === false
    if (
      entry.isTerminal &&
      (error as { code?: unknown } | null)?.code !== YJS_CLOSE_CODE_DOCUMENT_REJECTED
    )
      disposeWorkflowSessionEntry(entry)
    setEntryState(entry, {
      doc: entry.isTerminal ? (entry.result?.doc ?? null) : null,
      isLoading: false,
      error: error instanceof Error ? error.message : 'Failed to initialize workflow session',
    })
    if (!entry.isTerminal) scheduleWorkflowSessionReopen(entry)
  } finally {
    entry.initPromise = null
  }
}

function scheduleWorkflowSessionReopen(entry: SharedWorkflowSessionEntry): void {
  setTimeout(() => {
    if (getSharedSessionEntries().get(entry.workflowId) === entry && entry.refCount > 0) {
      ensureSharedSessionInitialized(entry)
    }
  }, SESSION_REOPEN_RETRY_MS)
}

function ensureSharedSessionInitialized(entry: SharedWorkflowSessionEntry): void {
  if (entry.isTerminal || entry.initPromise || entry.state.provider) {
    return
  }

  entry.initPromise = initializeSharedSession(entry)
}

function releaseSharedSession(workflowId: string): void {
  const entries = getSharedSessionEntries()
  const entry = entries.get(workflowId)
  if (!entry) {
    return
  }

  entry.refCount = Math.max(0, entry.refCount - 1)
  if (entry.refCount > 0) {
    return
  }

  cancelPendingDestroy(entry)
  entry.destroyTimeout = setTimeout(() => {
    const currentEntry = getSharedSessionEntries().get(workflowId)
    if (!currentEntry || currentEntry !== entry || currentEntry.refCount > 0) {
      return
    }

    currentEntry.destroyTimeout = null
    entries.delete(workflowId)

    disposeWorkflowSessionEntry(currentEntry)

    currentEntry.listeners.clear()
    currentEntry.state = { ...EMPTY_SHARED_WORKFLOW_SESSION_STATE }
  }, SHARED_SESSION_DESTROY_GRACE_MS)
}

export function acquireSharedWorkflowSession(args: {
  workflowId: string
  workspaceId: string | null
}): () => void {
  const entry = ensureSessionEntry(args)
  entry.refCount += 1
  ensureSharedSessionInitialized(entry)

  let released = false

  return () => {
    if (released) {
      return
    }
    released = true
    releaseSharedSession(args.workflowId)
  }
}

export async function acquireWritableWorkflowSessionLease(args: {
  workflowId: string
  workspaceId: string | null
}): Promise<{ session: RegisteredWorkflowSession; release: () => void }> {
  const entry = ensureSessionEntry(args)
  entry.refCount += 1
  ensureSharedSessionInitialized(entry)

  let released = false
  const release = () => {
    if (released) {
      return
    }
    released = true
    releaseSharedSession(args.workflowId)
  }

  if (entry.initPromise) {
    await entry.initPromise
  }

  const result = entry.result
  if (!result || entry.isTerminal || entry.state.provider !== result.provider) {
    release()
    throw new Error(entry.state.error || 'Failed to initialize workflow Yjs session')
  }

  try {
    await waitForYjsSync(result.provider)
    if (entry.result !== result || entry.isTerminal || entry.state.provider !== result.provider) {
      throw new Error(entry.state.error || 'Workflow Yjs session ended during sync')
    }
  } catch (error) {
    release()
    throw error
  }

  return {
    session: {
      workflowId: entry.workflowId,
      workspaceId: entry.workspaceId,
      doc: result.doc,
    },
    release,
  }
}

export function subscribeToSharedWorkflowSession(
  workflowId: string,
  listener: () => void
): () => void {
  const entry = getSharedSessionEntries().get(workflowId)
  if (!entry) {
    return () => {}
  }

  entry.listeners.add(listener)
  return () => {
    entry.listeners.delete(listener)
  }
}

export function getSharedWorkflowSessionState(
  workflowId: string | null | undefined
): SharedWorkflowSessionState {
  if (!workflowId) {
    return EMPTY_SHARED_WORKFLOW_SESSION_STATE
  }

  return getSharedSessionEntries().get(workflowId)?.state ?? EMPTY_SHARED_WORKFLOW_SESSION_STATE
}

export function setSharedWorkflowSessionUser(
  workflowId: string | null | undefined,
  user?: SharedWorkflowSessionUser
): void {
  if (!workflowId || !user) {
    return
  }

  const awareness = getSharedSessionEntries().get(workflowId)?.state.provider?.awareness
  if (!awareness) {
    return
  }

  const nextUser = {
    id: user.id,
    name: user.name ?? user.email ?? 'Anonymous',
    email: user.email,
    color: deriveUserColor(user.id),
  }
  const currentState = awareness.getLocalState() ?? {}
  const currentUser = currentState.user

  if (
    currentUser?.id === nextUser.id &&
    currentUser?.name === nextUser.name &&
    currentUser?.email === nextUser.email &&
    currentUser?.color === nextUser.color
  ) {
    return
  }

  awareness.setLocalState({
    ...currentState,
    user: nextUser,
  })
}

export function undoSharedWorkflowSession(workflowId: string | null | undefined): void {
  if (!workflowId) {
    return
  }

  const entry = getSharedSessionEntries().get(workflowId)
  const undoManager = entry?.undoManager
  if (!entry || entry.isTerminal || !entry.state.provider || !undoManager) {
    return
  }

  undoManager.undo()
  entry.syncUndoState?.()
}

export function redoSharedWorkflowSession(workflowId: string | null | undefined): void {
  if (!workflowId) {
    return
  }

  const entry = getSharedSessionEntries().get(workflowId)
  const undoManager = entry?.undoManager
  if (!entry || entry.isTerminal || !entry.state.provider || !undoManager) {
    return
  }

  undoManager.redo()
  entry.syncUndoState?.()
}
