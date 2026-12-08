import { diffChars } from 'diff'
import { isEqual, isPlainObject, pick } from 'lodash'
import { messageSync, WebsocketProvider } from 'y-websocket'
import * as Y from 'yjs'
import {
  buildYjsTransportEnvelope,
  serializeYjsTransportEnvelope,
} from '@/lib/copilot/review-sessions/identity'
import {
  type ReviewAccessMode,
  type ReviewTargetDescriptor,
  YJS_CLOSE_CODE_AUTHORIZATION_REVOKED,
  YJS_CLOSE_CODE_DOCUMENT_REJECTED,
} from '@/lib/copilot/review-sessions/types'
import { getEnv } from '@/lib/env'
import {
  decodeYjsLifecycleMessage,
  encodeYjsPersistRequest,
  YJS_MESSAGE_LIFECYCLE,
} from '@/lib/yjs/lifecycle-protocol'
import { YJS_ORIGINS } from '@/lib/yjs/transaction-origins'
import {
  readToolRows,
  setToolRows,
  type ToolFields,
  validateWorkflowToolLists,
  WORKFLOW_BLOCK_DELETED,
  WORKFLOW_BLOCK_STATE,
  WORKFLOW_SUB_BLOCK_FIELDS,
  WorkflowGraphConflictError,
} from '@/lib/yjs/workflow-serializers'

interface PendingUpdate {
  pending: boolean
  update: Uint8Array
  undoneBlocks?: { id: string; pairedIndex: number }[]
}

export interface YjsPendingLocalEdits {
  readonly base: Uint8Array
  readonly replay: PendingUpdate[]
}

export interface YjsProviderBootstrapResult {
  readonly doc: Y.Doc
  readonly provider: WebsocketProvider
  readonly lifecycle: Promise<YjsProviderLifecycleEvent>
  readonly persist: (identityName?: string) => Promise<void>
  readonly dispose: () => void
}

type YjsProviderError = Error & { retryable: false; code?: number }
type YjsProviderLifecycleEvent =
  | { type: 'lineage-replaced'; pendingLocalEdits?: YjsPendingLocalEdits }
  | { type: 'terminal-failure'; error: YjsProviderError }

function terminalProviderError(message: string): YjsProviderError {
  return Object.assign(new Error(message), { retryable: false as const })
}

const SYNC_TIMEOUT_MS = 10_000
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const RECONNECT_JITTER_RATIO = 0.3

function connectionCloseError(event: unknown): YjsProviderError | null {
  const code = Number((event as { code?: unknown } | null)?.code)
  if (code === 1009) {
    return terminalProviderError('Yjs update exceeds the realtime transport payload limit')
  }
  return code === YJS_CLOSE_CODE_AUTHORIZATION_REVOKED || code === YJS_CLOSE_CODE_DOCUMENT_REJECTED
    ? Object.assign(terminalProviderError('Yjs session was rejected'), { code })
    : null
}

function requireSuccessfulResponse(response: Response, label: string): void {
  if (response.ok) return
  const message = `${label} failed: ${response.status}`
  if (response.status >= 500 || response.status === 408 || response.status === 429) {
    throw new Error(message)
  }
  throw terminalProviderError(message)
}

const MISSING_Y_MAP_VALUE = Symbol('missing-y-map-value')
type StableIdRecord = Record<string, unknown> & { id: string }

function indexStableIdArray(value: unknown): Map<string, StableIdRecord> | null {
  if (!Array.isArray(value)) return null
  const items = new Map<string, StableIdRecord>()
  for (const item of value) {
    if (!isPlainObject(item)) return null
    const id = (item as Record<string, unknown>).id
    if (typeof id !== 'string' || !id.trim() || items.has(id)) return null
    items.set(id, item as StableIdRecord)
  }
  return items
}

const yValueJson = (value: unknown) =>
  value instanceof Y.Map || value instanceof Y.Text ? value.toJSON() : value
const yValuesEqual = (left: unknown, right: unknown) =>
  left instanceof Y.Map === right instanceof Y.Map &&
  left instanceof Y.Text === right instanceof Y.Text &&
  isEqual(yValueJson(left), yValueJson(right))

function readTextBranch(base: string, next: string) {
  const kept = Array.from(base, () => false)
  const insertions = Array.from({ length: kept.length + 1 }, () => '')
  let baseIndex = 0

  for (const change of diffChars(base, next)) {
    if (change.added) {
      insertions[baseIndex] += change.value
      continue
    }
    const length = Array.from(change.value).length
    if (!change.removed) kept.fill(true, baseIndex, baseIndex + length)
    baseIndex += length
  }
  return { kept, insertions }
}

function mergeYTextValue(base: Y.Text, local: Y.Text, remote: Y.Text): Y.Text {
  const baseValue = base.toString()
  const localBranch = readTextBranch(baseValue, local.toString())
  const remoteBranch = readTextBranch(baseValue, remote.toString())
  let merged = ''

  for (const [index, character] of [...baseValue, ''].entries()) {
    merged += remoteBranch.insertions[index]! + localBranch.insertions[index]!
    if (character && remoteBranch.kept[index] && localBranch.kept[index]) merged += character
  }

  remote.applyDelta(
    diffChars(remote.toString(), merged).map((change) =>
      change.added
        ? { insert: change.value }
        : change.removed
          ? { delete: change.value.length }
          : { retain: change.value.length }
    )
  )
  return remote
}

type ToolEdit = { before?: ToolFields; edited?: ToolFields; defaults?: ToolFields }
type ToolEdits = Map<Y.Map<unknown>, Map<string, ToolEdit>[]>

function applyToolEdits(pending: ToolEdits, parent?: Y.Map<unknown>): void {
  for (const [entries, batches] of pending) {
    if (parent && ![entries, entries.parent, entries.parent?.parent].includes(parent)) continue
    pending.delete(entries)
    for (const batch of batches) {
      if (!batch.size) continue
      const savedDefaults: Record<string, ToolFields> = Object.create(null)
      const localDefaults: Record<string, ToolFields> = Object.create(null)
      const previous = readToolRows(entries, savedDefaults)
      const merged = new Map(Object.entries(previous))
      for (const [slot, { before, edited, defaults }] of batch) {
        const saved = previous[slot]
        const originalId = before?.config[0].instanceId
        const editedId = edited?.config[0].instanceId
        if (defaults && originalId !== editedId) localDefaults[slot] = defaults
        if (saved && edited && saved.config[0].instanceId === editedId) {
          const baseFields =
            originalId === editedId ? before : pick(savedDefaults[slot] ?? {}, Object.keys(edited))
          merged.set(slot, mergeYMapValue(baseFields, edited, saved, pending) as ToolFields)
          continue
        }
        // Removing an instance wins over edits to it. Keep any independently saved replacement.
        if (saved && saved.config[0].instanceId !== originalId) continue
        if (edited && editedId !== originalId) merged.set(slot, edited)
        else merged.delete(slot)
      }
      entries.doc!.transact(
        () => setToolRows(entries, Object.fromEntries(merged), previous, localDefaults),
        YJS_ORIGINS.SYSTEM
      )
    }
  }
}

function mergeYMapValue(
  base: unknown,
  local: unknown,
  remote: unknown,
  pending: ToolEdits,
  allowStableIdCollection = false
): unknown {
  if (base instanceof Y.Map && local instanceof Y.Map && remote instanceof Y.Map) {
    const blockFields = remote.doc?.share.get(WORKFLOW_SUB_BLOCK_FIELDS)
    if (blockFields && remote.parent?.parent === blockFields) {
      const baseRows = readToolRows(base)
      const localDefaults: Record<string, ToolFields> = Object.create(null)
      const localRows = readToolRows(local, localDefaults)
      if (isEqual(baseRows, localRows)) return remote
      const batches = pending.get(remote) ?? []
      const batch = new Map<string, ToolEdit>()
      for (const slot of new Set([...Object.keys(baseRows), ...Object.keys(localRows)])) {
        let before: ToolFields | undefined = baseRows[slot]
        const edited = localRows[slot]
        const restoredId = edited?.config[0].instanceId
        let priorId = before?.config[0].instanceId
        if (restoredId && priorId !== restoredId) {
          // Undo restored this instance. Cancel its removal and any temporary replacement.
          for (let i = batches.length - 1; i >= 0; i--) {
            const prior = batches[i].get(slot)
            if (!prior) continue
            if (prior.edited?.config[0].instanceId !== priorId) break
            priorId = prior.before?.config[0].instanceId
            if (priorId === restoredId) {
              before = prior.before
              for (let j = i; j < batches.length; j++) batches[j].delete(slot)
              break
            }
          }
        }
        if (!isEqual(before, edited))
          batch.set(slot, { before, edited, defaults: localDefaults[slot] })
      }
      if (batch.size) {
        batches.push(batch)
        pending.set(remote, batches)
      }
      return remote
    }
    mergeYMapEntries(base, local, remote, pending)
    return remote
  }
  if (base instanceof Y.Text && local instanceof Y.Text && remote instanceof Y.Text) {
    return mergeYTextValue(base, local, remote)
  }
  if (yValuesEqual(local, base)) return remote
  // A parent deletion or type change compares the whole subtree, including pending tool edits.
  if (remote instanceof Y.Map) applyToolEdits(pending, remote)
  if (yValuesEqual(remote, base)) return local
  const baseItems = allowStableIdCollection ? indexStableIdArray(base) : null
  const localItems = allowStableIdCollection ? indexStableIdArray(local) : null
  const remoteItems = allowStableIdCollection ? indexStableIdArray(remote) : null
  if (baseItems && localItems && remoteItems) {
    const merged = new Map<string, unknown>(remoteItems)
    for (const id of new Set([...baseItems.keys(), ...localItems.keys()])) {
      const value = mergeYMapValue(
        baseItems.get(id) ?? MISSING_Y_MAP_VALUE,
        localItems.get(id) ?? MISSING_Y_MAP_VALUE,
        remoteItems.get(id) ?? MISSING_Y_MAP_VALUE,
        pending
      )
      if (value === MISSING_Y_MAP_VALUE) merged.delete(id)
      else merged.set(id, value)
    }
    return [
      ...[...remoteItems.keys()].flatMap((id) => (merged.has(id) ? [merged.get(id)] : [])),
      ...[...localItems.keys()].flatMap((id) =>
        !baseItems.has(id) && !remoteItems.has(id) && merged.has(id) ? [merged.get(id)] : []
      ),
    ]
  }
  if (isPlainObject(base) && isPlainObject(local) && isPlainObject(remote)) {
    const baseRecord = base as Record<string, unknown>
    const localRecord = local as Record<string, unknown>
    const remoteRecord = remote as Record<string, unknown>
    const merged = new Map(Object.entries(remoteRecord))
    for (const key of new Set([...Object.keys(baseRecord), ...Object.keys(localRecord)])) {
      const value = mergeYMapValue(
        Object.hasOwn(baseRecord, key) ? baseRecord[key] : MISSING_Y_MAP_VALUE,
        Object.hasOwn(localRecord, key) ? localRecord[key] : MISSING_Y_MAP_VALUE,
        Object.hasOwn(remoteRecord, key) ? remoteRecord[key] : MISSING_Y_MAP_VALUE,
        pending
      )
      if (value === MISSING_Y_MAP_VALUE) merged.delete(key)
      else merged.set(key, value)
    }
    return Object.fromEntries(merged)
  }
  return remote
}

type MapEntries = Pick<Y.Map<unknown>, 'get' | 'has' | 'keys'>

function mergeYMapEntries(
  base: MapEntries,
  local: Y.Map<unknown>,
  remote: Y.Map<unknown>,
  pending: ToolEdits,
  ignoredBlockDeletions?: Set<string>
): void {
  const root = remote.doc?.share.get(WORKFLOW_SUB_BLOCK_FIELDS)
  const workflow = remote.doc?.share.get('workflow')
  const blockEntries = root instanceof Y.Map && remote === root
  const read = (entries: MapEntries, key: string): unknown => {
    const value = entries.has(key) ? entries.get(key) : MISSING_Y_MAP_VALUE
    return blockEntries && value instanceof Y.Map && value.get(WORKFLOW_BLOCK_DELETED) === true
      ? MISSING_Y_MAP_VALUE
      : value
  }
  for (const key of new Set([...base.keys(), ...local.keys()])) {
    const baseline = base.get(key)
    const edited = local.get(key)
    const stored = remote.get(key)
    if (blockEntries && baseline instanceof Y.Map && edited instanceof Y.Map) {
      if (yValuesEqual(baseline, edited)) continue
      const baselineId = baseline.get(WORKFLOW_BLOCK_STATE)?.data?.instanceId
      const editedId = edited.get(WORKFLOW_BLOCK_STATE)?.data?.instanceId
      const storedId = stored instanceof Y.Map && stored.get(WORKFLOW_BLOCK_STATE)?.data?.instanceId
      if (
        typeof baselineId !== 'string' ||
        !baselineId ||
        typeof editedId !== 'string' ||
        !editedId ||
        (stored instanceof Y.Map && (typeof storedId !== 'string' || !storedId))
      )
        throw new WorkflowGraphConflictError(`Conflicting block replacement ${key}`)
      if (baselineId !== editedId) {
        if (
          stored instanceof Y.Map &&
          !stored.get(WORKFLOW_BLOCK_DELETED) &&
          baselineId !== storedId
        ) {
          if (editedId !== storedId)
            throw new WorkflowGraphConflictError(`Conflicting block replacement ${key}`)
          mergeYMapEntries(new Map(), edited, stored, pending)
          continue
        }
        if (stored instanceof Y.Map) applyToolEdits(pending, stored)
        remote.set(key, edited.clone())
        continue
      }
      if (stored instanceof Y.Map && editedId === storedId) {
        // Merge a surviving block's deletion marker separately from its fields.
        mergeYMapEntries(baseline, edited, stored, pending)
        continue
      }
      if (stored instanceof Y.Map) {
        if (!baseline.get(WORKFLOW_BLOCK_DELETED) && edited.get(WORKFLOW_BLOCK_DELETED) === true)
          ignoredBlockDeletions?.add(key)
        continue
      }
    }
    let baseValue = read(base, key)
    let remoteValue = read(remote, key)
    if (workflow instanceof Y.Map && remote === workflow && key === 'edges') {
      const savedEdges = indexStableIdArray(remoteValue)
      if (savedEdges && root instanceof Y.Map) {
        // Accepted block deletions also remove edges retained by an earlier replay entry.
        remoteValue = [...savedEdges.values()].filter((edge) =>
          [edge.source, edge.target].every((id) => {
            const fields = typeof id === 'string' && root.get(id)
            return fields instanceof Y.Map && !fields.get(WORKFLOW_BLOCK_DELETED)
          })
        )
      }
      const baseEdges = indexStableIdArray(baseValue)
      const localEdges = indexStableIdArray(edited)
      if (ignoredBlockDeletions?.size && baseEdges && localEdges) {
        // Ignore incident-edge removals only when the corresponding block deletion was ignored.
        for (const [id, edge] of baseEdges) {
          const endpoints = [edge.source, edge.target]
          if (
            !localEdges.has(id) &&
            endpoints.some((id) => typeof id === 'string' && ignoredBlockDeletions.has(id))
          )
            baseEdges.delete(id)
        }
        baseValue = [...baseEdges.values()]
      }
    }
    const merged = mergeYMapValue(baseValue, read(local, key), remoteValue, pending, true)
    if (yValuesEqual(read(remote, key), merged)) continue
    if (merged === MISSING_Y_MAP_VALUE) {
      if (blockEntries && stored instanceof Y.Map) stored.set(WORKFLOW_BLOCK_DELETED, true)
      else remote.delete(key)
    } else {
      remote.set(
        key,
        merged instanceof Y.Map || merged instanceof Y.Text
          ? merged.clone()
          : structuredClone(merged)
      )
    }
  }
}

// Leave an undone deletion out of the target. Its inverse must compare against the original
// block and incident edges, even if other updates occurred between them.
function blockUndoBaselines(
  base: Y.Doc,
  current: Y.Doc,
  index: number,
  paired: NonNullable<PendingUpdate['undoneBlocks']>,
  removedFields: Y.Map<Y.Map<unknown>>,
  removedEdges: Map<string, StableIdRecord[]>
): Map<string, MapEntries> {
  const fields = new Map(base.getMap<Y.Map<unknown>>(WORKFLOW_SUB_BLOCK_FIELDS))
  const workflow = new Map(base.getMap('workflow'))
  const originalEdges = indexStableIdArray(workflow.get('edges'))
  const edges = new Map(originalEdges)
  const currentEdges = indexStableIdArray(current.getMap('workflow').get('edges'))

  for (const { id, pairedIndex } of paired) {
    if (pairedIndex < index) {
      fields.set(id, removedFields.get(id)!)
      for (const edge of removedEdges.get(id) ?? [])
        if (!edges.has(edge.id)) edges.set(edge.id, edge)
      removedEdges.delete(id)
    } else {
      removedFields.set(id, fields.get(id)!.clone())
      fields.delete(id)
      if (!originalEdges || !currentEdges) continue
      const incidentEdges = [...originalEdges.values()].filter(
        (edge) => (edge.source === id || edge.target === id) && !currentEdges.has(edge.id)
      )
      removedEdges.set(id, incidentEdges)
      for (const edge of incidentEdges) edges.delete(edge.id)
    }
  }
  if (originalEdges) workflow.set('edges', [...edges.values()])
  return new Map<string, MapEntries>([
    ['workflow', workflow],
    [WORKFLOW_SUB_BLOCK_FIELDS, fields],
  ])
}

function replayYjsPendingLocalEdits(target: Y.Doc, pending: YjsPendingLocalEdits): void {
  const base = new Y.Doc()
  const current = new Y.Doc()
  let archives: Y.Doc | undefined
  const toolEdits: ToolEdits = new Map()
  try {
    Y.applyUpdate(base, pending.base, YJS_ORIGINS.SYSTEM)
    Y.applyUpdate(current, pending.base, YJS_ORIGINS.SYSTEM)
    const saved = Y.snapshot(target)
    const needsReplay = pending.replay.map(
      (entry) => entry.pending && !Y.snapshotContainsUpdate(saved, entry.update)
    )
    const removedEdges = new Map<string, StableIdRecord[]>()
    for (const [index, { undoneBlocks, update }] of pending.replay.entries()) {
      Y.applyUpdate(current, update, YJS_ORIGINS.SYSTEM)
      if (needsReplay[index])
        target.transact(() => {
          const paired = undoneBlocks?.filter(({ pairedIndex }) => needsReplay[pairedIndex])
          const baselines = paired?.length
            ? blockUndoBaselines(
                base,
                current,
                index,
                paired,
                (archives ??= new Y.Doc()).getMap<Y.Map<unknown>>(),
                removedEdges
              )
            : undefined
          const ignoredBlockDeletions = new Set<string>()
          for (const name of new Set([WORKFLOW_SUB_BLOCK_FIELDS, ...current.share.keys()])) {
            if (name === 'metadata' || !current.share.has(name)) continue
            mergeYMapEntries(
              baselines?.get(name) ?? base.getMap(name),
              current.getMap(name),
              target.getMap(name),
              toolEdits,
              ignoredBlockDeletions
            )
          }
        }, YJS_ORIGINS.SYSTEM)
      Y.applyUpdate(base, update, YJS_ORIGINS.SYSTEM)
    }
    applyToolEdits(toolEdits)
  } finally {
    base.destroy()
    current.destroy()
    archives?.destroy()
  }
}

async function fetchSocketToken(): Promise<string> {
  const response = await fetch('/api/auth/socket-token', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'include',
    headers: { 'cache-control': 'no-store' },
  })
  requireSuccessfulResponse(response, 'Socket token fetch')
  const data = (await response.json().catch(() => null)) as { token?: unknown } | null
  if (typeof data?.token !== 'string' || !data.token) {
    throw terminalProviderError('Socket token response is malformed')
  }
  return data.token
}

export function waitForYjsSync(provider: WebsocketProvider): Promise<void> {
  if (provider.synced) return Promise.resolve()

  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | null = null
    const finish = (error?: Error) => {
      if (timeout) clearTimeout(timeout)
      timeout = null
      provider.off('sync', handleSync)
      provider.off('connection-close', handleConnectionFailure)
      provider.off('connection-error', handleConnectionFailure)
      error ? reject(error) : resolve()
    }
    const handleSync = (isSynced: boolean) => {
      if (isSynced) finish()
    }
    const handleConnectionFailure = (event?: unknown) => {
      finish(connectionCloseError(event) ?? new Error('Failed to establish authorized Yjs sync'))
    }

    timeout = setTimeout(handleConnectionFailure, SYNC_TIMEOUT_MS)
    provider.on('sync', handleSync)
    provider.on('connection-close', handleConnectionFailure)
    provider.on('connection-error', handleConnectionFailure)
    if (provider.synced) finish()
  })
}

export async function bootstrapYjsProvider(
  descriptor: ReviewTargetDescriptor,
  wsOrigin = getDefaultWsOrigin(),
  accessMode: ReviewAccessMode = 'write',
  pendingLocalEdits?: YjsPendingLocalEdits
): Promise<YjsProviderBootstrapResult> {
  const envelopeParams = serializeYjsTransportEnvelope(buildYjsTransportEnvelope(descriptor))
  const token = await fetchSocketToken()
  const doc = new Y.Doc()
  let active = true
  const provider = new WebsocketProvider(`${wsOrigin}/yjs`, descriptor.yjsSessionId, doc, {
    params: { token, accessMode, ...envelopeParams },
    connect: false,
    disableBc: true,
  })
  let localEdits: YjsPendingLocalEdits | undefined
  const removedBlockFrames = new Map<string, number>()
  let lineageId: string | null = null
  let resolveLineage!: () => void
  const lineage = new Promise<void>((resolve) => {
    resolveLineage = resolve
  })
  let disposed = false
  let ready = false
  let reconnecting = false
  let reconnectAttempt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  const persistRequests = new Map<string, (error?: Error, snapshot?: Y.Snapshot) => void>()
  let resolveLifecycle!: (event: YjsProviderLifecycleEvent) => void
  const lifecycle = new Promise<YjsProviderLifecycleEvent>((resolve) => {
    resolveLifecycle = resolve
  })

  function acceptPersistedSnapshot(snapshot: Y.Snapshot): void {
    if (!localEdits) return
    // Acknowledged frames still supply the baseline for later pending edits.
    for (const entry of localEdits.replay) {
      if (entry.pending && Y.snapshotContainsUpdate(snapshot, entry.update)) entry.pending = false
    }
    if (!localEdits.replay.some((entry) => entry.pending)) {
      localEdits = undefined
      removedBlockFrames.clear()
    }
  }

  function handleBeforeTransaction(transaction: Y.Transaction): void {
    if (active && transaction.origin !== provider && !localEdits) {
      localEdits = { base: Y.encodeStateAsUpdate(transaction.doc), replay: [] }
    }
  }

  function handleDocumentUpdate(
    update: Uint8Array,
    origin: unknown,
    doc: Y.Doc,
    transaction: Y.Transaction
  ): void {
    if (!active || !localEdits) return
    const entry: PendingUpdate = { pending: origin !== provider, update }
    const index = localEdits.replay.length
    localEdits.replay.push(entry)
    if (descriptor.entityKind !== 'workflow') return
    const fields = doc.share.get(WORKFLOW_SUB_BLOCK_FIELDS)
    if (!fields) return
    const changed = new Set(transaction.changed.get(fields))
    if (!(fields instanceof Y.Map)) return
    for (const [type, keys] of transaction.changed) {
      if (!(type instanceof Y.Map) || type.parent !== fields || !keys.has(WORKFLOW_BLOCK_DELETED))
        continue
      if (type._item?.parentSub) changed.add(type._item.parentSub)
    }
    for (const id of changed) {
      if (!id) continue
      const removal = removedBlockFrames.get(id)
      removedBlockFrames.delete(id)
      if (!fields.has(id) || fields.get(id)?.get(WORKFLOW_BLOCK_DELETED) === true) {
        if (entry.pending) removedBlockFrames.set(id, index)
      } else if (origin instanceof Y.UndoManager && removal !== undefined) {
        const previous = localEdits.replay[removal]
        ;(previous.undoneBlocks ??= []).push({ id, pairedIndex: index })
        ;(entry.undoneBlocks ??= []).push({ id, pairedIndex: removal })
      }
    }
  }

  provider.messageHandlers[YJS_MESSAGE_LIFECYCLE] = (_encoder, decoder) => {
    if (!active) return
    const message = decodeYjsLifecycleMessage(decoder)
    if (message.type === 'persist-error') {
      persistRequests.get(message.requestId)?.(new Error(message.error))
      return
    }
    if (message.type !== 'checkpoint') return
    if (lineageId && lineageId !== message.lineageId) {
      provider.messageHandlers[messageSync] = () => undefined
      finishLifecycle({
        type: 'lineage-replaced',
        pendingLocalEdits: localEdits?.replay.some((entry) => entry.pending)
          ? localEdits
          : undefined,
      })
      return
    }
    if (!lineageId) {
      lineageId = message.lineageId
      resolveLineage()
    }
    acceptPersistedSnapshot(message.snapshot)
    if (message.requestId) persistRequests.get(message.requestId)?.(undefined, message.snapshot)
  }

  function rejectPersistRequests(error: Error): void {
    for (const settle of persistRequests.values()) settle(error)
  }

  function deactivate(): void {
    if (!active) return
    active = false
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    provider.off('connection-close', handleConnectionLoss)
    provider.off('connection-error', handleConnectionError)
    provider.off('sync', handleSync)
    rejectPersistRequests(new Error('Yjs session closed before persistence completed'))
    doc.off('beforeTransaction', handleBeforeTransaction)
    doc.off('update', handleDocumentUpdate)
    doc.off('destroy', deactivate)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    deactivate()
    provider.disconnect()
    provider.destroy()
    doc.destroy()
  }

  function finishLifecycle(event: YjsProviderLifecycleEvent): void {
    if (!active) return
    deactivate()
    provider.shouldConnect = false
    provider.disconnect()
    resolveLifecycle(event)
  }

  function scheduleReconnect(): void {
    if (!active || reconnecting || reconnectTimer) return
    const backoffMs = Math.min(
      RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt,
      RECONNECT_MAX_DELAY_MS
    )
    const delayMs = backoffMs * (1 + Math.random() * RECONNECT_JITTER_RATIO)
    reconnectAttempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void reconnect()
    }, delayMs)
  }

  async function reconnect(): Promise<void> {
    if (!active || reconnecting || !lineageId) return
    reconnecting = true
    let retry = false
    try {
      const nextToken = await fetchSocketToken()
      if (!active) return
      provider.params.token = nextToken
      provider.connect()
    } catch (error) {
      if (!active) return
      if ((error as { retryable?: unknown } | null)?.retryable === false) {
        finishLifecycle({
          type: 'terminal-failure',
          error: error as YjsProviderError,
        })
      } else {
        retry = true
      }
    } finally {
      reconnecting = false
    }
    if (retry) scheduleReconnect()
  }

  function handleSync(isSynced: boolean): void {
    if (isSynced) reconnectAttempt = 0
  }

  function handleConnectionLoss(event?: unknown): void {
    rejectPersistRequests(new Error('Yjs connection closed before persistence completed'))
    const terminalError = connectionCloseError(event)
    if (terminalError) {
      finishLifecycle({ type: 'terminal-failure', error: terminalError })
      return
    }
    provider.shouldConnect = false
    if (ready) scheduleReconnect()
  }

  function handleConnectionError(): void {
    provider.disconnect()
  }

  function persist(identityName?: string): Promise<void> {
    if (
      !active ||
      accessMode !== 'write' ||
      !provider.wsconnected ||
      !provider.synced ||
      !provider.ws
    ) {
      return Promise.reject(new Error('Yjs session is not connected for persistence'))
    }
    const requestId = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const updates = localEdits?.replay.filter((entry) => entry.pending) ?? []
      const settle = (error?: Error, snapshot?: Y.Snapshot) => {
        if (!persistRequests.delete(requestId)) return
        clearTimeout(timeout)
        if (error) reject(error)
        else if (
          snapshot &&
          updates.every(({ update }) => Y.snapshotContainsUpdate(snapshot, update))
        ) {
          resolve()
        } else reject(new Error('Persistence checkpoint omitted requested Yjs updates'))
      }
      const timeout = setTimeout(() => settle(new Error('Yjs persistence timed out')), 60_000)
      persistRequests.set(requestId, settle)
      try {
        provider.ws!.send(encodeYjsPersistRequest(requestId, identityName).slice())
      } catch (error) {
        settle(error instanceof Error ? error : new Error('Failed to request Yjs persistence'))
      }
    })
  }

  provider.on('connection-close', handleConnectionLoss)
  provider.on('connection-error', handleConnectionError)
  provider.on('sync', handleSync)
  doc.on('beforeTransaction', handleBeforeTransaction)
  doc.on('update', handleDocumentUpdate)
  doc.on('destroy', deactivate)

  try {
    const toolFields =
      descriptor.entityKind === 'workflow' && descriptor.entityId
        ? (await import('@/lib/yjs/workflow-session')).getToolInputFields
        : undefined
    const initialSync = waitForYjsSync(provider)
    provider.connect()
    await Promise.all([initialSync, lineage])
    if (toolFields) validateWorkflowToolLists(toolFields, doc)
    if (pendingLocalEdits) {
      const staged = new Y.Doc()
      try {
        Y.applyUpdate(staged, Y.encodeStateAsUpdate(doc), YJS_ORIGINS.SYSTEM)
        staged.on('beforeTransaction', handleBeforeTransaction)
        staged.on('update', handleDocumentUpdate)
        replayYjsPendingLocalEdits(staged, pendingLocalEdits)
        if (toolFields) validateWorkflowToolLists(toolFields, staged)
        // Retain individual replay baselines for later rebuilds, but publish only the validated result.
        doc.off('update', handleDocumentUpdate)
        Y.applyUpdate(
          doc,
          Y.encodeStateAsUpdate(staged, Y.encodeStateVector(doc)),
          YJS_ORIGINS.SYSTEM
        )
        doc.on('update', handleDocumentUpdate)
      } finally {
        staged.destroy()
      }
    }
    ready = true
  } catch (error) {
    dispose()
    throw error instanceof WorkflowGraphConflictError
      ? Object.assign(terminalProviderError(error.message), {
          code: YJS_CLOSE_CODE_DOCUMENT_REJECTED,
        })
      : error
  }

  return Object.freeze<YjsProviderBootstrapResult>({
    doc,
    provider,
    lifecycle,
    persist,
    dispose,
  })
}

function getDefaultWsOrigin(): string {
  return (getEnv('NEXT_PUBLIC_SOCKET_URL')?.trim() || 'http://localhost:3002')
    .replace(/^http:\/\//, 'ws://')
    .replace(/^https:\/\//, 'wss://')
}
