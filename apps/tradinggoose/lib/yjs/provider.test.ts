/**
 * @vitest-environment jsdom
 */

import * as syncProtocol from '@y/protocols/sync'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  type ReviewTargetDescriptor,
  YJS_CLOSE_CODE_DOCUMENT_REJECTED,
} from '@/lib/copilot/review-sessions/types'
import { parseImportedWorkflowFile } from '@/lib/workflows/import-export'
import {
  decodeYjsLifecycleMessage,
  encodeYjsDurableCheckpoint,
  encodeYjsPersistError,
} from '@/lib/yjs/lifecycle-protocol'
import type { YjsPendingLocalEdits, YjsProviderBootstrapResult } from './provider'
import { createYjsUndoTrackedOrigins, YJS_ORIGINS } from './transaction-origins'
import {
  validateWorkflowToolLists,
  WORKFLOW_BLOCK_DELETED,
  WORKFLOW_BLOCK_STATE,
} from './workflow-serializers'
import {
  createBuiltinToolInstanceId,
  createWorkflowSnapshot,
  extractPersistedStateFromDoc,
  getToolInputFields,
  readWorkflowMap,
  readWorkflowSnapshot,
  readWorkflowSubBlockFieldsMap,
  readWorkflowSubBlockFieldValue,
  replaceWorkflowDocumentState,
  setWorkflowState,
  setWorkflowSubBlockValues,
} from './workflow-session'

vi.unmock('@/blocks/registry')

const fetchMock = vi.fn()

class MockWebsocketProvider {
  connect = vi.fn(() => {
    this.wsconnected = true
  })
  destroy = vi.fn()
  disconnect = vi.fn(() => {
    this.emit('connection-close', null, this)
  })
  doc: Y.Doc
  listeners = new Map<string, Set<(...args: any[]) => void>>()
  messageHandlers: Array<(...args: any[]) => void>
  params: Record<string, string>
  shouldConnect = false
  synced = false
  ws = { send: vi.fn() }
  wsconnected = false

  constructor(
    _serverUrl: string,
    _roomname: string,
    doc: Y.Doc,
    opts: {
      connect?: boolean
      params?: Record<string, string>
    } = {}
  ) {
    this.doc = doc
    this.params = opts.params ?? {}
    this.messageHandlers = [
      (encoder, decoder, provider, emitSynced) => {
        const messageType = syncProtocol.readSyncMessage(decoder, encoder, provider.doc, provider)
        if (emitSynced && messageType === syncProtocol.messageYjsSyncStep2) {
          provider.emit('sync', true)
        }
      },
    ]

    if (opts.connect !== false) this.connect()
    providerInstances.push(this)
  }

  on(event: string, handler: (...args: any[]) => void) {
    const handlers = this.listeners.get(event) ?? new Set()
    handlers.add(handler)
    this.listeners.set(event, handlers)
  }

  off(event: string, handler: (...args: any[]) => void) {
    this.listeners.get(event)?.delete(handler)
  }

  emit(event: string, ...args: any[]) {
    if (event === 'sync') {
      this.synced = args[0] === true
    }
    if (event === 'connection-close') {
      this.synced = false
      this.wsconnected = false
    }
    for (const handler of this.listeners.get(event) ?? []) {
      handler(...args)
    }
  }

  receive(message: Uint8Array) {
    const decoder = decoding.createDecoder(message)
    const encoder = encoding.createEncoder()
    const messageType = decoding.readVarUint(decoder)
    this.messageHandlers[messageType]?.(encoder, decoder, this, true, messageType)
  }
}

const providerInstances: MockWebsocketProvider[] = []

vi.mock('y-websocket', () => ({
  messageSync: 0,
  WebsocketProvider: MockWebsocketProvider,
}))

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function createSyncUpdateMessage(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, 0)
  syncProtocol.writeUpdate(encoder, update)
  return encoding.toUint8Array(encoder)
}

function readLifecycleMessage(message: Uint8Array) {
  const decoder = decoding.createDecoder(message)
  decoding.readVarUint(decoder)
  return decodeYjsLifecycleMessage(decoder)
}

describe('bootstrapYjsProvider', () => {
  const descriptor: ReviewTargetDescriptor = {
    workspaceId: 'workspace-1',
    entityKind: 'workflow',
    entityId: 'workflow-1',
    yjsSessionId: 'workflow-1',
  }

  async function bootstrapSyncedProvider(
    serverUpdate?: Uint8Array,
    pendingLocalEdits?: YjsPendingLocalEdits,
    lineageId = 'lineage-1',
    accessMode: 'read' | 'write' = 'write'
  ) {
    const { bootstrapYjsProvider } = await import('./provider')
    const providerCount = providerInstances.length + 1
    const bootstrapPromise = bootstrapYjsProvider(
      descriptor,
      'ws://localhost:3002',
      accessMode,
      pendingLocalEdits
    )
    await vi.waitFor(() => {
      expect(providerInstances).toHaveLength(providerCount)
    })
    const provider = providerInstances.at(-1)!
    const checkpointDoc = new Y.Doc()
    if (serverUpdate) Y.applyUpdate(checkpointDoc, serverUpdate)
    provider.receive(encodeYjsDurableCheckpoint(lineageId, Y.snapshot(checkpointDoc)))
    checkpointDoc.destroy()
    if (serverUpdate) provider.receive(createSyncUpdateMessage(serverUpdate))
    provider.emit('sync', true)
    return bootstrapPromise
  }

  async function recoverInRoom(
    client: YjsProviderBootstrapResult,
    room: Y.Doc,
    lineage = 'lineage-2'
  ) {
    const provider = client.provider as unknown as MockWebsocketProvider
    provider.receive(encodeYjsDurableCheckpoint(lineage, Y.emptySnapshot))
    const event = await client.lifecycle
    if (event.type !== 'lineage-replaced') throw event.error
    return bootstrapSyncedProvider(Y.encodeStateAsUpdate(room), event.pendingLocalEdits, lineage)
  }

  beforeEach(() => {
    vi.resetModules()
    fetchMock.mockReset()
    providerInstances.length = 0
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/api/auth/socket-token') return jsonResponse({ token: 'token-1' })
      throw new Error(`Unexpected fetch: ${url}`)
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('rebases pending local edits onto a fresh server history', async () => {
    const snapshot = (values: Record<string, unknown>) => {
      const doc = new Y.Doc()
      const fields = doc.getMap('workflow')
      for (const [key, value] of Object.entries(values)) fields.set(key, value)
      const update = Y.encodeStateAsUpdate(doc)
      doc.destroy()
      return update
    }
    const nested = (owned: string, foreign: string) => new Y.Map(Object.entries({ owned, foreign }))
    const records = (blockA: string, blockB: string) => ({
      blockA: { id: 'blockA', name: blockA },
      blockB: { id: 'blockB', name: blockB },
    })
    const item = (id: string) => ({ id })
    const layout = (ids: string[]) => ({
      id: 'group',
      children: ids.map((id) => ({ id })),
      sizes: ids.map((_, index) => index + 1),
    })
    const initial = snapshot({
      text: new Y.Text('a'),
      same: new Y.Text('ab'),
      records: records('Base A', 'Base B'),
      items: [item('B')],
      layout: layout(['B']),
      positional: ['base'],
      deleted: 'base',
      nested: nested('a', 'base'),
    })
    const result = await bootstrapSyncedProvider()
    const provider = result.provider as unknown as MockWebsocketProvider
    provider.receive(createSyncUpdateMessage(initial))
    const fields = result.doc.getMap('workflow')
    let acknowledgedUpdate!: Uint8Array
    result.doc.once('update', (update) => {
      acknowledgedUpdate = update
    })
    ;(fields.get('text') as Y.Text).insert(1, 'b')
    provider.receive(createSyncUpdateMessage(acknowledgedUpdate))
    fields.set('records', records('Local A', 'Base B'))
    fields.set('deleted', 'intermediate')
    ;(fields.get('nested') as Y.Map<unknown>).set('owned', 'b')
    const remote = new Y.Doc()
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(result.doc))
    remote.getMap('workflow').set('retyped', new Y.Text('base'))
    const intermediate = Y.encodeStateAsUpdate(remote)
    provider.receive(
      createSyncUpdateMessage(Y.encodeStateAsUpdate(remote, Y.encodeStateVector(result.doc)))
    )
    remote.destroy()
    fields.set('items', [item('B'), item('L')])
    fields.set('layout', layout(['B', 'L']))
    fields.set('positional', ['local'])
    ;(fields.get('retyped') as Y.Text).insert(4, '!')
    ;(fields.get('text') as Y.Text).insert(2, 'c')
    fields.delete('deleted')
    ;(fields.get('nested') as Y.Map<unknown>).set('owned', 'c')
    provider.receive(encodeYjsDurableCheckpoint('lineage-2', Y.emptySnapshot))
    const stale = snapshot({ stale: true })
    provider.receive(createSyncUpdateMessage(stale))
    expect(fields.has('stale')).toBe(false)
    const event = await result.lifecycle
    if (event.type !== 'lineage-replaced') throw event.error
    const pending = event.pendingLocalEdits
    result.dispose()
    const restarted = await bootstrapSyncedProvider(intermediate, pending, 'lineage-2')
    expect(restarted.doc.getMap('workflow').toJSON()).toEqual({
      text: 'abc',
      same: 'ab',
      records: records('Local A', 'Base B'),
      items: [item('B'), item('L')],
      layout: layout(['B', 'L']),
      positional: ['local'],
      retyped: 'base!',
      nested: { owned: 'c', foreign: 'base' },
    })
    ;(restarted.doc.getMap('workflow').get('same') as Y.Text).insert(1, 'X')
    const restartedProvider = restarted.provider as unknown as MockWebsocketProvider
    restartedProvider.receive(encodeYjsDurableCheckpoint('lineage-3', Y.emptySnapshot))
    const repeatedEvent = await restarted.lifecycle
    if (repeatedEvent.type !== 'lineage-replaced') throw repeatedEvent.error
    const replayedPending = repeatedEvent.pendingLocalEdits
    restarted.dispose()
    const concurrent = snapshot({
      text: new Y.Text('aX'),
      same: new Y.Text('aXb'),
      records: records('Local A', 'Remote B'),
      items: [item('B'), item('R')],
      layout: layout(['B', 'R']),
      positional: ['remote'],
      deleted: 'intermediate',
      nested: nested('b', 'server'),
    })
    const merged = await bootstrapSyncedProvider(concurrent, replayedPending, 'lineage-3')
    const mergedFields = merged.doc.getMap('workflow')
    expect((mergedFields.get('text') as Y.Text).toString()).toBe('aXc')
    expect((mergedFields.get('same') as Y.Text).toString()).toBe('aXXb')
    expect(mergedFields.has('deleted')).toBe(false)
    expect((mergedFields.get('nested') as Y.Map<unknown>).toJSON()).toEqual({
      owned: 'c',
      foreign: 'server',
    })
    expect(mergedFields.get('records')).toEqual(records('Local A', 'Remote B'))
    expect(mergedFields.get('items')).toEqual([item('B'), item('R'), item('L')])
    expect(mergedFields.get('layout')).toEqual(layout(['B', 'R']))
    expect(mergedFields.get('positional')).toEqual(['remote'])
    merged.dispose()
    const replacement = await bootstrapSyncedProvider(
      snapshot({
        text: new Y.Text('foreign'),
        deleted: 'foreign',
        retyped: 42,
        nested: nested('foreign', 'server'),
      }),
      pending,
      'lineage-4'
    )
    expect(replacement.doc.getMap('workflow').toJSON()).toEqual({
      text: 'foreignbc',
      deleted: 'foreign',
      retyped: 42,
      nested: { owned: 'foreign', foreign: 'server' },
    })
    const replacementFields = replacement.doc.getMap('workflow')
    replacementFields.set('checkpointed', true)
    const requested = new Y.Doc()
    Y.applyUpdate(requested, Y.encodeStateAsUpdate(replacement.doc))
    const replacementProvider = replacement.provider as unknown as MockWebsocketProvider
    const persisted = replacement.persist('Renamed workflow')
    replacementFields.set('after-request', true)
    const persistRequest = readLifecycleMessage(replacementProvider.ws.send.mock.calls[0]![0])
    if (persistRequest.type !== 'persist-request') throw new Error('Expected persist request')
    expect(persistRequest.identityName).toBe('Renamed workflow')
    replacementProvider.receive(
      encodeYjsDurableCheckpoint('lineage-4', Y.snapshot(requested), persistRequest.requestId)
    )
    requested.destroy()
    await expect(persisted).resolves.toBeUndefined()

    const failed = replacement.persist()
    const failedRequest = readLifecycleMessage(replacementProvider.ws.send.mock.calls[1]![0])
    if (failedRequest.type !== 'persist-request') throw new Error('Expected persist request')
    replacementProvider.receive(
      encodeYjsPersistError(failedRequest.requestId, 'database unavailable')
    )
    await expect(failed).rejects.toThrow('database unavailable')

    vi.useFakeTimers()
    const timedOut = replacement.persist()
    const timedOutResult = expect(timedOut).rejects.toThrow('Yjs persistence timed out')
    await vi.advanceTimersByTimeAsync(60_000)
    await timedOutResult

    replacementFields.delete('checkpointed')
    replacementProvider.receive(
      encodeYjsDurableCheckpoint('lineage-4', Y.snapshot(replacement.doc))
    )
    replacementProvider.receive(encodeYjsDurableCheckpoint('lineage-5', Y.emptySnapshot))
    await expect(replacement.lifecycle).resolves.toEqual({
      type: 'lineage-replaced',
      pendingLocalEdits: undefined,
    })
    replacement.dispose()
  })

  const tools = (doc: Y.Doc) => readWorkflowSubBlockFieldValue(doc, 'agent', 'tools')
  const write = (doc: Y.Doc, value: unknown[]) =>
    setWorkflowSubBlockValues(doc, [{ blockId: 'agent', subBlockId: 'tools', value }])
  const add = (doc: Y.Doc, params: Record<string, string> = {}) =>
    write(doc, [
      {
        instanceId: createBuiltinToolInstanceId(doc, 'agent', 'tools', 'serper'),
        type: 'serper',
        toolId: 'serper_search',
        params,
      },
    ])
  const edit = (doc: Y.Doc, params: Record<string, string>) =>
    write(doc, [{ ...tools(doc)[0], params }])

  function createSerperWorkflow() {
    const original = new Y.Doc()
    setWorkflowState(
      original,
      createWorkflowSnapshot({
        blocks: {
          agent: {
            id: 'agent',
            type: 'agent',
            name: 'Agent',
            enabled: true,
            position: { x: 0, y: 0 },
            outputs: {},
            subBlocks: { tools: { id: 'tools', type: 'tool-input', value: [] } },
          },
        },
      })
    )
    add(original)
    return original
  }

  function addConnectedBlock(doc: Y.Doc) {
    const { agent } = readWorkflowSnapshot(doc).blocks
    const other = { ...agent, id: 'other', name: 'Other', subBlocks: {} }
    const blocks = { agent, other }
    const edges = [{ id: 'agent-to-other', source: 'agent', target: 'other' }]
    setWorkflowState(doc, createWorkflowSnapshot({ blocks, edges }))
    return readWorkflowSnapshot(doc)
  }

  it.each([false, true])('retains rejected local work for export (replay: %s)', async (replay) => {
    const server = createSerperWorkflow()
    addConnectedBlock(server)
    const rebuilt = new Y.Doc()
    const errorMessage = replay ? 'Duplicate block name Shared' : 'Yjs session was rejected'
    const {
      acquireWritableWorkflowSessionLease,
      getSharedWorkflowSessionState,
      undoSharedWorkflowSession,
    } = await import('./workflow-shared-session')
    const opening = acquireWritableWorkflowSessionLease({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
    })
    await vi.waitFor(() => expect(providerInstances).toHaveLength(1))
    const provider = providerInstances[0]
    provider.receive(encodeYjsDurableCheckpoint('lineage-1', Y.snapshot(server)))
    provider.receive(createSyncUpdateMessage(Y.encodeStateAsUpdate(server)))
    provider.emit('sync', true)
    const { release } = await opening
    const { doc } = provider
    try {
      const { populateTriggerFieldsFromConfig } = await import(
        '@/hooks/use-trigger-config-aggregation'
      )
      populateTriggerFieldsFromConfig(
        'agent',
        { searchQuery: 'saved' },
        'gmail_poller',
        'workflow-1'
      )
      expect(readWorkflowSubBlockFieldValue(doc, 'agent', 'searchQuery')).toBe('saved')
      doc.transact(() => {
        setWorkflowSubBlockValues(doc, [
          { blockId: 'agent', subBlockId: 'userPrompt', value: 'unsaved work' },
          { blockId: 'agent', subBlockId: 'searchQuery', value: '' },
        ])
        doc
          .getMap('variables')
          .set('inflight', { id: 'inflight', name: 'inflight', type: 'string', value: 'keep' })
      }, YJS_ORIGINS.USER)
      if (replay) {
        const saved = readWorkflowSnapshot(server, 'storage')
        const local = readWorkflowSnapshot(doc)
        setWorkflowState(
          doc,
          {
            ...local,
            blocks: { ...local.blocks, agent: { ...local.blocks.agent, name: 'Shared' } },
          },
          YJS_ORIGINS.USER
        )
        setWorkflowState(
          rebuilt,
          {
            ...saved,
            blocks: { ...saved.blocks, other: { ...saved.blocks.other, name: 'Shared' } },
          },
          undefined,
          'storage'
        )
        provider.receive(encodeYjsDurableCheckpoint('lineage-2', Y.snapshot(rebuilt)))
        await vi.waitFor(() => expect(providerInstances).toHaveLength(2))
        undoSharedWorkflowSession('workflow-1')
        expect(readWorkflowSnapshot(doc).blocks.agent.name).toBe('Shared')
        populateTriggerFieldsFromConfig(
          'agent',
          { searchQuery: 'during recovery' },
          'gmail_poller',
          'workflow-1'
        )
        expect(readWorkflowSubBlockFieldValue(doc, 'agent', 'searchQuery')).toBe('')
        const replacement = providerInstances[1]
        replacement.receive(encodeYjsDurableCheckpoint('lineage-2', Y.snapshot(rebuilt)))
        replacement.receive(createSyncUpdateMessage(Y.encodeStateAsUpdate(rebuilt)))
        replacement.emit('sync', true)
      } else {
        provider.emit('connection-close', { code: YJS_CLOSE_CODE_DOCUMENT_REJECTED }, provider)
      }
      await vi.waitFor(() =>
        expect(getSharedWorkflowSessionState('workflow-1')).toMatchObject({
          doc,
          provider: null,
          canUndo: false,
          canRedo: false,
          isSynced: false,
          error: errorMessage,
        })
      )
      undoSharedWorkflowSession('workflow-1')
      expect(readWorkflowSubBlockFieldValue(doc, 'agent', 'userPrompt')).toBe('unsaved work')
      const { getReadableWorkflowState } = await import(
        '@/lib/copilot/tools/client/workflow/workflow-review-tool-utils'
      )
      await expect(getReadableWorkflowState('workflow-1')).rejects.toThrow(errorMessage)
      populateTriggerFieldsFromConfig(
        'agent',
        { searchQuery: 'late response' },
        'gmail_poller',
        'workflow-1'
      )
      expect(readWorkflowSubBlockFieldValue(doc, 'agent', 'searchQuery')).toBe('')
      const { useWorkflowJsonStore } = await import('@/stores/workflows/json/store')
      const exported = JSON.parse(
        await useWorkflowJsonStore.getState().getJson({
          workflowId: 'workflow-1',
          name: 'Local workflow',
        })
      )
      expect(exported.workflows[0].state.blocks.agent.subBlocks.userPrompt.value).toBe(
        'unsaved work'
      )
      expect(exported.workflows[0].state.variables.inflight.value).toBe('keep')
      expect(provider.destroy).not.toHaveBeenCalled()
      await expect(
        acquireWritableWorkflowSessionLease({
          workflowId: 'workflow-1',
          workspaceId: 'workspace-1',
        })
      ).rejects.toThrow(errorMessage)
      expect(providerInstances).toHaveLength(replay ? 2 : 1)
    } finally {
      vi.useFakeTimers()
      release()
      await vi.advanceTimersByTimeAsync(3_000)
      expect(provider.destroy).toHaveBeenCalledOnce()
      server.destroy()
      rebuilt.destroy()
    }
  })

  it.each([false, true])(
    'publishes pending replay only when its final graph is valid (%s)',
    async (valid) => {
      const local = createSerperWorkflow()
      addConnectedBlock(local)
      const saved = readWorkflowSnapshot(local, 'storage')
      const server = new Y.Doc()
      setWorkflowState(
        server,
        {
          ...saved,
          blocks: { ...saved.blocks, other: { ...saved.blocks.other, name: 'Shared' } },
        },
        undefined,
        'storage'
      )
      const pending: YjsPendingLocalEdits = { base: Y.encodeStateAsUpdate(local), replay: [] }
      local.on('update', (update) => pending.replay.push({ pending: true, update }))
      const rename = (name: string) =>
        setWorkflowState(local, {
          ...saved,
          blocks: { ...saved.blocks, agent: { ...saved.blocks.agent, name } },
        })
      rename('Shared')
      local.getMap('variables').set('pending', 'local edit')
      if (valid) rename('Recovered')

      const { bootstrapYjsProvider } = await import('./provider')
      const recovery = bootstrapYjsProvider(
        descriptor,
        'ws://localhost:3002',
        'write',
        pending
      ).catch((error: Error) => error)
      await vi.waitFor(() => expect(providerInstances).toHaveLength(1))
      const provider = providerInstances[0]
      const published: Uint8Array[] = []
      provider.doc.on('update', (update, origin) => {
        if (origin !== provider) published.push(update)
      })
      provider.receive(encodeYjsDurableCheckpoint('lineage-2', Y.snapshot(server)))
      provider.receive(createSyncUpdateMessage(Y.encodeStateAsUpdate(server)))
      provider.emit('sync', true)
      const result = await recovery
      try {
        if (!valid) {
          expect(result).toBeInstanceOf(Error)
          expect((result as Error).message).toMatch(/Duplicate block name/)
          expect(result).toMatchObject({ retryable: false, code: YJS_CLOSE_CODE_DOCUMENT_REJECTED })
          expect(published).toHaveLength(0)
          expect(readWorkflowSnapshot(provider.doc)).toEqual(readWorkflowSnapshot(server))
          expect(provider.doc.getMap('variables').has('pending')).toBe(false)
        } else {
          if (result instanceof Error) throw result
          expect(published).toHaveLength(1)
          Y.applyUpdate(server, published[0])
          expect(() => validateWorkflowToolLists(getToolInputFields, server)).not.toThrow()
          expect(readWorkflowSnapshot(server).blocks.agent.name).toBe('Recovered')
          expect(readWorkflowSnapshot(server).blocks.other.name).toBe('Shared')
          expect(server.getMap('variables').get('pending')).toBe('local edit')
        }
      } finally {
        if (!(result instanceof Error)) result.dispose()
        local.destroy()
        server.destroy()
      }
    }
  )

  it.each(['empty', 'configured'])(
    'rejects a staging workflow with a %s tool list before replaying offline edits',
    async (list) => {
      const server = createSerperWorkflow()
      const tool = { type: 'serper', toolId: 'serper_search', params: { query: 'saved' } }
      const selection = list === 'empty' ? [] : [{ ...tool, instanceId: 'tool-1' }]
      write(server, selection)
      const saved = readWorkflowSnapshot(server)
      const rows = new Y.Map<Y.Map<unknown>>()
      if (list === 'configured') {
        const row = new Y.Map<unknown>()
        row.set('tool', { ...tool, params: {} })
        row.set('order', 0)
        row.set('params', new Y.Map(Object.entries(tool.params)))
        rows.set('tool-1', row)
      }
      server.getMap<Y.Map<unknown>>('subBlockFields').get('agent')!.set('tools', rows)

      const offline = new Y.Doc()
      const base = Y.encodeStateAsUpdate(offline)
      offline.getMap('variables').set('pending', 'local edit')
      const pending = { base, replay: [{ pending: true, update: Y.encodeStateAsUpdate(offline) }] }
      offline.destroy()
      await expect(bootstrapSyncedProvider(Y.encodeStateAsUpdate(server), pending)).rejects.toThrow(
        /workflow tool list/i
      )
      server.destroy()
      const rejected = providerInstances.at(-1)!
      expect(rejected.disconnect).toHaveBeenCalledOnce()
      expect(rejected.destroy).toHaveBeenCalledOnce()
      expect(rejected.doc.getMap('variables').has('pending')).toBe(false)
      expect(rejected.ws.send).not.toHaveBeenCalled()

      const rebuilt = new Y.Doc()
      setWorkflowState(rebuilt, saved, undefined, 'storage')
      const recovered = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(rebuilt), pending)
      expect(tools(recovered.doc)).toEqual(selection)
      expect(recovered.doc.getMap('variables').get('pending')).toBe('local edit')
      recovered.dispose()
      rebuilt.destroy()
    }
  )

  it.each(['kept', 'replaced before rebuild', 're-added to empty rebuilt room'] as const)(
    'replays offline parameters only onto their original tool (%s)',
    async (toolState) => {
      const original = createSerperWorkflow()
      const rebuilt = new Y.Doc()
      if (toolState === 'kept') {
        write(original, [])
        add(original)
      }
      edit(original, { query: 'saved' })
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      edit(client.doc, { query: 'offline', apiKey: 'removed-tool-test-key' })

      if (toolState !== 'kept') write(original, [])
      if (toolState === 'replaced before rebuild') add(original)
      setWorkflowState(rebuilt, readWorkflowSnapshot(original, 'storage'), undefined, 'storage')
      if (toolState === 're-added to empty rebuilt room') add(rebuilt)
      edit(rebuilt, { query: 'saved', type: 'news' })

      const recovered = await recoverInRoom(client, rebuilt)
      expect(tools(recovered.doc)).toEqual([
        {
          ...tools(rebuilt)[0],
          params:
            toolState === 'kept'
              ? { query: 'offline', apiKey: 'removed-tool-test-key', type: 'news' }
              : { query: 'saved', type: 'news' },
        },
      ])
      recovered.dispose()
      original.destroy()
      client.dispose()
      rebuilt.destroy()
    }
  )

  it.each([
    { slot: 'empty', savedId: 2, offlineId: 1, liveType: 'news', liveNum: '10' },
    { slot: 'configured', savedId: 1, offlineId: 2, liveType: 'images', liveNum: '50' },
  ])(
    'merges configured additions in live and rebuilt rooms ($slot slot)',
    async ({ slot, savedId, offlineId, liveType, liveNum }) => {
      const original = createSerperWorkflow()
      if (slot === 'empty') write(original, [])
      else edit(original, { query: 'offline', type: 'news' })
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      const { doc: offline } = client
      original.clientID = savedId
      offline.clientID = offlineId
      const replace = (doc: Y.Doc, params: Record<string, string>) =>
        doc.transact(() => {
          write(doc, [])
          add(doc, params)
        })
      replace(offline, { query: 'offline', type: 'images', gl: 'GB', hl: 'en', num: '50' })
      replace(original, { apiKey: 'saved-test-key', type: 'news', gl: 'US', num: '10' })
      const setNum = (doc: Y.Doc, num: string) => edit(doc, { ...tools(doc)[0].params, num })
      setNum(original, '20')
      expect(tools(offline)[0].instanceId).toBe(tools(original)[0].instanceId)
      expect(tools(original)[0].params).not.toHaveProperty('hl')

      const rebuilt = new Y.Doc()
      if (slot === 'empty') setNum(original, '10')
      const stored = JSON.parse(JSON.stringify(extractPersistedStateFromDoc(original, 'storage')))
      setWorkflowState(rebuilt, stored, undefined, 'storage')
      expect(readWorkflowSnapshot(rebuilt).blocks).toEqual(readWorkflowSnapshot(original).blocks)
      if (slot === 'configured') setNum(rebuilt, '10')
      const recovered = await recoverInRoom(client, rebuilt)
      const merged = {
        ...tools(original)[0],
        params: {
          query: 'offline',
          apiKey: 'saved-test-key',
          type: 'news',
          gl: 'GB',
          hl: 'en',
          num: '10',
        },
      }
      expect(tools(recovered.doc)).toEqual([merged])
      Y.applyUpdate(original, Y.encodeStateAsUpdate(offline))
      Y.applyUpdate(offline, Y.encodeStateAsUpdate(original))
      expect(tools(original)).toEqual([
        { ...merged, params: { ...merged.params, type: liveType, num: liveNum } },
      ])
      expect(tools(offline)).toEqual(tools(original))
      recovered.dispose()
      original.destroy()
      client.dispose()
      rebuilt.destroy()
    }
  )

  it.each([
    { savedTool: 'edited', nextEdit: 'none' },
    { savedTool: 'edited', nextEdit: 'replace tool' },
    { savedTool: 'removed', nextEdit: 'none' },
    { savedTool: 'edited', nextEdit: 'delete block' },
    { savedTool: 'removed', nextEdit: 'delete block' },
    { savedTool: 'edited', nextEdit: 'delete block in same undo group' },
    { savedTool: 'block removed', nextEdit: 'delete block' },
  ])(
    'recovers an undone tool removal (saved tool $savedTool, next edit $nextEdit)',
    async ({ savedTool, nextEdit }) => {
      const original = createSerperWorkflow()
      const withoutAgent = createWorkflowSnapshot()
      if (savedTool === 'block removed') {
        withoutAgent.blocks.other = addConnectedBlock(original).blocks.other
      }
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      const { doc: offline } = client
      const provider = client.provider as unknown as MockWebsocketProvider
      const undo = new Y.UndoManager(
        [readWorkflowMap(offline), readWorkflowSubBlockFieldsMap(offline)],
        {
          captureTimeout: Number.POSITIVE_INFINITY,
          trackedOrigins: createYjsUndoTrackedOrigins(),
        }
      )
      edit(offline, { query: 'offline search' })
      const retained = tools(offline)
      undo.stopCapturing()
      write(offline, [])
      expect(tools(offline)).toEqual([])
      original.getMap('variables').set('unrelated', true)
      provider.receive(
        createSyncUpdateMessage(Y.encodeStateAsUpdate(original, Y.encodeStateVector(offline)))
      )
      if (nextEdit === 'replace tool') {
        undo.stopCapturing()
        add(offline, { query: 'temporary' })
        expect(tools(offline)[0].instanceId).not.toBe(retained[0].instanceId)
        undo.undo()
      }
      if (nextEdit.startsWith('delete block')) {
        if (nextEdit === 'delete block') undo.stopCapturing()
        setWorkflowState(offline, withoutAgent, YJS_ORIGINS.USER)
        expect(readWorkflowSnapshot(offline).blocks.agent).toBeUndefined()
        if (nextEdit === 'delete block') {
          undo.undo()
          expect(tools(offline)).toEqual([])
        }
      }
      undo.undo()
      expect(tools(offline)).toEqual(retained)

      if (savedTool === 'edited') edit(original, { type: 'news' })
      else if (savedTool === 'block removed') setWorkflowState(original, withoutAgent)
      else write(original, [])
      original.getMap('variables').delete('unrelated')
      const rebuilt = new Y.Doc()
      const saved = extractPersistedStateFromDoc(original, 'storage')
      setWorkflowState(rebuilt, saved, undefined, 'storage')
      const recovered = await recoverInRoom(client, rebuilt)
      if (savedTool === 'block removed') {
        const snapshot = readWorkflowSnapshot(recovered.doc)
        expect(snapshot.edges).toEqual([])
        expect(Object.keys(snapshot.blocks)).toEqual(['other'])
        expect(readWorkflowSubBlockFieldsMap(recovered.doc).has('agent')).toBe(false)
      } else {
        expect(tools(recovered.doc)).toEqual(
          savedTool === 'edited'
            ? [{ ...retained[0], params: { query: 'offline search', type: 'news' } }]
            : []
        )
        const nextId = (doc: Y.Doc) => createBuiltinToolInstanceId(doc, 'agent', 'tools', 'serper')
        expect(nextId(recovered.doc)).toBe(nextId(rebuilt))
      }
      expect(recovered.doc.getMap('variables').has('unrelated')).toBe(false)
      recovered.dispose()
      undo.destroy()
      original.destroy()
      client.dispose()
      rebuilt.destroy()
    }
  )

  it.each([
    { room: 'preserved', removal: 'block' },
    { room: 'rebuilt', removal: 'block' },
    { room: 'preserved', removal: 'tool and block' },
    { room: 'rebuilt', removal: 'tool and block' },
    { room: 'preserved', removal: 'undo addition' },
    { room: 'rebuilt', removal: 'undo addition' },
  ])(
    'restores a checkpointed deletion with a pending inverse ($room room, remove $removal)',
    async ({ room, removal }) => {
      const server = createSerperWorkflow()
      edit(server, { query: 'saved search' })
      const { blocks, edges } = addConnectedBlock(server)
      if (removal === 'undo addition') {
        readWorkflowSubBlockFieldsMap(server).delete('agent')
        readWorkflowMap(server).set('edges', [])
      }
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(server))
      const provider = providerInstances.at(-1)!
      const undo = new Y.UndoManager(
        [readWorkflowMap(client.doc), readWorkflowSubBlockFieldsMap(client.doc)],
        { trackedOrigins: createYjsUndoTrackedOrigins() }
      )
      const withoutAgent = createWorkflowSnapshot({ blocks: { other: blocks.other } })
      if (removal === 'undo addition') {
        setWorkflowState(client.doc, createWorkflowSnapshot({ blocks, edges }), YJS_ORIGINS.USER)
        blocks.agent = readWorkflowSnapshot(client.doc).blocks.agent
        undo.undo()
      } else {
        if (removal === 'tool and block') write(client.doc, [])
        setWorkflowState(client.doc, withoutAgent, YJS_ORIGINS.USER)
      }
      expect(readWorkflowSnapshot(client.doc).blocks.agent).toBeUndefined()
      Y.applyUpdate(server, Y.encodeStateAsUpdate(client.doc, Y.encodeStateVector(server)))
      if (removal === 'undo addition') undo.redo()
      else undo.undo()
      provider.receive(encodeYjsDurableCheckpoint('lineage-1', Y.snapshot(server)))

      const target = new Y.Doc()
      if (room === 'preserved') Y.applyUpdate(target, Y.encodeStateAsUpdate(server))
      else {
        const saved = extractPersistedStateFromDoc(server, 'storage')
        setWorkflowState(target, saved, undefined, 'storage')
      }
      const retainedId = readWorkflowSubBlockFieldsMap(target).get('agent')?._item?.id
      const recovered = await recoverInRoom(client, target)
      expect(readWorkflowSnapshot(recovered.doc)).toMatchObject({ blocks, edges })
      expect(tools(recovered.doc)).toEqual(blocks.agent.subBlocks.tools.value)
      if (retainedId)
        expect(readWorkflowSubBlockFieldsMap(recovered.doc).get('agent')?._item?.id).toEqual(
          retainedId
        )
      recovered.dispose()
      undo.destroy()
      client.dispose()
      target.destroy()
      server.destroy()
    }
  )

  it.each([
    { room: 'preserved', saved: 'edit' },
    { room: 'rebuilt', saved: 'edit' },
    { room: 'preserved', saved: 'replacement' },
    { room: 'rebuilt', saved: 'replacement' },
    { room: 'rebuilt', saved: 'identical replacement' },
  ])(
    'deletes only the proven original block ($room room, saved $saved)',
    async ({ room, saved }) => {
      const original = createSerperWorkflow()
      const { blocks } = addConnectedBlock(original)
      const withoutAgent = createWorkflowSnapshot({ blocks: { other: blocks.other } })
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      setWorkflowState(client.doc, withoutAgent, YJS_ORIGINS.USER)
      if (saved !== 'edit') {
        const replacement = readWorkflowSnapshot(original)
        setWorkflowState(original, withoutAgent)
        setWorkflowState(original, replacement)
      }
      if (saved !== 'identical replacement')
        setWorkflowSubBlockValues(original, [
          { blockId: 'agent', subBlockId: 'userPrompt', value: 'saved edit' },
        ])
      const target = new Y.Doc()
      if (room === 'preserved') Y.applyUpdate(target, Y.encodeStateAsUpdate(original))
      else
        setWorkflowState(
          target,
          extractPersistedStateFromDoc(original, 'storage'),
          undefined,
          'storage'
        )
      const recovered = await recoverInRoom(client, target)
      if (saved !== 'edit')
        expect(readWorkflowSnapshot(recovered.doc).blocks).toEqual(
          readWorkflowSnapshot(original).blocks
        )
      else expect(readWorkflowSnapshot(recovered.doc).blocks.agent).toBeUndefined()
      expect(readWorkflowSnapshot(recovered.doc).edges).toEqual(
        saved === 'edit' ? [] : readWorkflowSnapshot(original).edges
      )
      expect(
        readWorkflowSubBlockFieldsMap(recovered.doc).get('agent')?.get('userPrompt')?.toString()
      ).toBe(saved === 'identical replacement' ? undefined : 'saved edit')
      recovered.dispose()
      client.dispose()
      target.destroy()
      original.destroy()
    }
  )

  it.each(['deletion', 'edit'])(
    'keeps a deployment restored after rebuild safe from an offline %s',
    async (pending) => {
      const original = createSerperWorkflow()
      const deployed = addConnectedBlock(original)
      const withoutAgent = createWorkflowSnapshot({ blocks: { other: deployed.blocks.other } })
      setWorkflowSubBlockValues(original, [
        { blockId: 'agent', subBlockId: 'userPrompt', value: 'saved draft' },
      ])
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      if (pending === 'deletion') setWorkflowState(client.doc, withoutAgent, YJS_ORIGINS.USER)
      else
        setWorkflowSubBlockValues(client.doc, [
          { blockId: 'agent', subBlockId: 'systemPrompt', value: 'offline edit' },
        ])
      setWorkflowState(original, withoutAgent)
      const rebuilt = new Y.Doc()
      setWorkflowState(
        rebuilt,
        extractPersistedStateFromDoc(original, 'storage'),
        undefined,
        'storage'
      )
      replaceWorkflowDocumentState(rebuilt, deployed)
      const restored = readWorkflowSnapshot(rebuilt)
      const recovered = await recoverInRoom(client, rebuilt)
      expect(readWorkflowSnapshot(recovered.doc).blocks).toEqual(restored.blocks)
      expect(readWorkflowSnapshot(recovered.doc).edges).toEqual(restored.edges)
      expect(restored.blocks.agent.data?.instanceId).not.toBe(
        deployed.blocks.agent.data?.instanceId
      )
      recovered.dispose()
      client.dispose()
      rebuilt.destroy()
      original.destroy()
    }
  )

  it.each(['edge only', 'edge then block', 'both blocks', 'blocks separately'])(
    'keeps intentional connection removals when a block was replaced (%s)',
    async (removal) => {
      const original = createSerperWorkflow()
      const saved = addConnectedBlock(original)
      const withoutAgent = createWorkflowSnapshot({ blocks: { other: saved.blocks.other } })
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      if (removal === 'edge only' || removal === 'edge then block')
        client.doc.transact(() => readWorkflowMap(client.doc).set('edges', []), YJS_ORIGINS.USER)
      if (removal === 'edge then block' || removal === 'blocks separately')
        setWorkflowState(client.doc, withoutAgent, YJS_ORIGINS.USER)
      if (removal === 'both blocks' || removal === 'blocks separately')
        setWorkflowState(client.doc, createWorkflowSnapshot(), YJS_ORIGINS.USER)
      setWorkflowState(original, withoutAgent)
      setWorkflowState(original, saved)
      const rebuilt = new Y.Doc()
      setWorkflowState(
        rebuilt,
        extractPersistedStateFromDoc(original, 'storage'),
        undefined,
        'storage'
      )
      const recovered = await recoverInRoom(client, rebuilt)
      const snapshot = readWorkflowSnapshot(recovered.doc)
      expect(snapshot.blocks.agent).toEqual(readWorkflowSnapshot(original).blocks.agent)
      expect(snapshot.edges).toEqual([])
      expect(Boolean(snapshot.blocks.other)).toBe(
        removal === 'edge only' || removal === 'edge then block'
      )
      recovered.dispose()
      client.dispose()
      rebuilt.destroy()
      original.destroy()
    }
  )

  it.each([
    'preserved',
    'rebuilt',
    'preserved original',
    'rebuilt original',
    'rebuilt original separate',
  ])('recovers a new block that explicitly reuses a deleted block ID (%s)', async (room) => {
    const original = createSerperWorkflow()
    const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
    const replacement = createSerperWorkflow()
    edit(replacement, { query: 'replacement search' })
    expect(tools(replacement)[0].instanceId).not.toBe(tools(original)[0].instanceId)
    const replacementState = readWorkflowSnapshot(replacement)
    const empty = createWorkflowSnapshot()
    const replace = () => {
      setWorkflowState(client.doc, empty, YJS_ORIGINS.USER)
      setWorkflowState(client.doc, replacementState, YJS_ORIGINS.USER)
    }
    if (room === 'rebuilt original separate') replace()
    else client.doc.transact(replace, YJS_ORIGINS.USER)
    const expected = readWorkflowSnapshot(client.doc)

    const rebuilt = new Y.Doc()
    if (room.startsWith('rebuilt original')) {
      setWorkflowState(
        rebuilt,
        extractPersistedStateFromDoc(original, 'storage'),
        undefined,
        'storage'
      )
    } else if (room !== 'rebuilt') {
      Y.applyUpdate(rebuilt, Y.encodeStateAsUpdate(original))
      if (room === 'preserved') setWorkflowState(rebuilt, empty)
      else edit(rebuilt, { apiKey: 'saved-original-test-key' })
    } else setWorkflowState(rebuilt, empty, undefined, 'storage')
    const previousId = readWorkflowSubBlockFieldsMap(rebuilt).get('agent')?._item?.id
    const recovered = await recoverInRoom(client, rebuilt)
    expect(readWorkflowSnapshot(recovered.doc).blocks).toEqual(expected.blocks)
    if (previousId)
      expect(readWorkflowSubBlockFieldsMap(recovered.doc).get('agent')?._item?.id).not.toEqual(
        previousId
      )
    recovered.dispose()
    client.dispose()
    rebuilt.destroy()
    replacement.destroy()
    original.destroy()
  })

  it.each([
    'preserved',
    'rebuilt',
    'preserved identical',
    'rebuilt identical',
    'rebuilt missing identity',
  ])(
    'rejects an offline replacement that conflicts with an active saved replacement (%s)',
    async (room) => {
      const server = createSerperWorkflow()
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(server))
      const localReplacement = readWorkflowSnapshot(server)
      localReplacement.blocks.agent.name = 'Offline replacement'
      setWorkflowState(client.doc, createWorkflowSnapshot(), YJS_ORIGINS.USER)
      setWorkflowState(client.doc, localReplacement, YJS_ORIGINS.USER)
      setWorkflowSubBlockValues(client.doc, [
        { blockId: 'agent', subBlockId: 'userPrompt', value: 'replacement-only edit' },
      ])
      const savedReplacement = readWorkflowSnapshot(server)
      if (!room.endsWith('identical')) savedReplacement.blocks.agent.name = 'Saved replacement'
      setWorkflowState(server, createWorkflowSnapshot())
      setWorkflowState(server, savedReplacement)
      const target = new Y.Doc()
      if (!room.startsWith('rebuilt')) Y.applyUpdate(target, Y.encodeStateAsUpdate(server))
      else setWorkflowState(target, readWorkflowSnapshot(server, 'storage'), undefined, 'storage')
      if (room === 'rebuilt missing identity') {
        const fields = readWorkflowSubBlockFieldsMap(target).get('agent')!
        const block = fields.get(WORKFLOW_BLOCK_STATE)
        fields.set(WORKFLOW_BLOCK_STATE, { ...block, data: {} })
      }
      const savedBlocks = readWorkflowSnapshot(target).blocks

      await expect(recoverInRoom(client, target)).rejects.toMatchObject({
        message: 'Conflicting block replacement agent',
        retryable: false,
        code: YJS_CLOSE_CODE_DOCUMENT_REJECTED,
      })
      expect(readWorkflowSnapshot(providerInstances.at(-1)!.doc).blocks).toEqual(savedBlocks)
      expect(readWorkflowSubBlockFieldValue(client.doc, 'agent', 'userPrompt')).toBe(
        'replacement-only edit'
      )
      client.dispose()
      target.destroy()
      server.destroy()
    }
  )

  it.each(['', 0, 7, 'saved-instance'])(
    'recovers an imported block with instance ID %j',
    async (instanceId) => {
      const source = createSerperWorkflow()
      const state = readWorkflowSnapshot(source)
      const imported = parseImportedWorkflowFile({
        version: '1',
        fileType: 'tradingGooseExport',
        exportedAt: '2026-12-08T00:00:00.000Z',
        exportedFrom: 'workflowEditor',
        resourceTypes: ['workflows'],
        workflows: [
          {
            name: 'Imported',
            state: {
              ...state,
              blocks: { agent: { ...state.blocks.agent, data: { instanceId } } },
            },
          },
        ],
      })
      expect(imported.errors).toEqual([])
      const server = new Y.Doc()
      setWorkflowState(server, createWorkflowSnapshot(imported.data!.state), undefined, 'storage')
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(server))
      setWorkflowSubBlockValues(client.doc, [
        { blockId: 'agent', subBlockId: 'userPrompt', value: 'offline edit' },
      ])
      const target = new Y.Doc()
      setWorkflowState(
        target,
        extractPersistedStateFromDoc(server, 'storage'),
        undefined,
        'storage'
      )
      const recovered = await recoverInRoom(client, target)
      expect(readWorkflowSubBlockFieldValue(recovered.doc, 'agent', 'userPrompt')).toBe(
        'offline edit'
      )
      const savedId = readWorkflowSnapshot(server).blocks.agent.data?.instanceId
      expect(savedId).toEqual(expect.any(String))
      expect(savedId).not.toBe('')
      if (instanceId === 'saved-instance') expect(savedId).toBe(instanceId)
      expect(readWorkflowSnapshot(recovered.doc).blocks.agent.data?.instanceId).toBe(savedId)
      recovered.dispose()
      client.dispose()
      target.destroy()
      server.destroy()
      source.destroy()
    }
  )

  it.each([
    { room: 'preserved', replacement: false },
    { room: 'rebuilt', replacement: false },
    { room: 'preserved', replacement: true },
    { room: 'rebuilt', replacement: true },
  ])(
    'replays field edits only into the surviving instance ($room, replacement=$replacement)',
    async ({ room, replacement }) => {
      const server = createSerperWorkflow()
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(server))
      setWorkflowSubBlockValues(client.doc, [
        { blockId: 'agent', subBlockId: 'userPrompt', value: 'offline edit' },
      ])
      if (replacement) {
        const saved = readWorkflowSnapshot(server)
        setWorkflowState(server, createWorkflowSnapshot())
        setWorkflowState(server, saved)
      }
      setWorkflowSubBlockValues(server, [
        { blockId: 'agent', subBlockId: 'systemPrompt', value: 'saved edit' },
      ])
      const target = new Y.Doc()
      if (room === 'preserved') Y.applyUpdate(target, Y.encodeStateAsUpdate(server))
      else setWorkflowState(target, readWorkflowSnapshot(server, 'storage'), undefined, 'storage')

      const recovered = await recoverInRoom(client, target)
      expect(readWorkflowSubBlockFieldValue(recovered.doc, 'agent', 'userPrompt')).toBe(
        replacement ? undefined : 'offline edit'
      )
      expect(readWorkflowSubBlockFieldValue(recovered.doc, 'agent', 'systemPrompt')).toBe(
        'saved edit'
      )
      recovered.dispose()
      client.dispose()
      target.destroy()
      server.destroy()
    }
  )

  it.each(['preserved', 'rebuilt'])('merges edits to the same replacement (%s)', async (room) => {
    const server = createSerperWorkflow()
    const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(server))
    const replacement = readWorkflowSnapshot(server)
    replacement.blocks.agent.subBlocks.temperature = {
      id: 'temperature',
      type: 'slider',
      value: 0.2,
    }
    setWorkflowState(client.doc, createWorkflowSnapshot(), YJS_ORIGINS.USER)
    setWorkflowState(client.doc, replacement, YJS_ORIGINS.USER)
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client.doc))
    setWorkflowSubBlockValues(server, [
      { blockId: 'agent', subBlockId: 'systemPrompt', value: 'saved edit' },
      { blockId: 'agent', subBlockId: 'temperature', value: 0.7 },
    ])
    setWorkflowSubBlockValues(client.doc, [
      { blockId: 'agent', subBlockId: 'userPrompt', value: 'offline edit' },
      { blockId: 'agent', subBlockId: 'temperature', value: 0.9 },
    ])

    const target = new Y.Doc()
    if (room === 'preserved') Y.applyUpdate(target, Y.encodeStateAsUpdate(server))
    else
      setWorkflowState(
        target,
        extractPersistedStateFromDoc(server, 'storage'),
        undefined,
        'storage'
      )
    const recovered = await recoverInRoom(client, target)
    expect(readWorkflowSubBlockFieldValue(recovered.doc, 'agent', 'userPrompt')).toBe(
      'offline edit'
    )
    expect(readWorkflowSubBlockFieldValue(recovered.doc, 'agent', 'systemPrompt')).toBe(
      'saved edit'
    )
    expect(readWorkflowSubBlockFieldValue(recovered.doc, 'agent', 'temperature')).toBe(0.7)
    recovered.dispose()
    client.dispose()
    target.destroy()
    server.destroy()
  })

  it.each(['kept', 'removed'] as const)(
    'replays an offline tool removal when its block was %s',
    async (block) => {
      const original = createSerperWorkflow()
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      write(client.doc, [])
      if (block === 'removed') setWorkflowState(client.doc, createWorkflowSnapshot())
      else edit(original, { type: 'news' })

      const recovered = await recoverInRoom(client, original)
      if (block === 'removed') {
        expect(readWorkflowSnapshot(recovered.doc).blocks).toEqual({})
        expect(
          readWorkflowSubBlockFieldsMap(recovered.doc).get('agent')?.get(WORKFLOW_BLOCK_DELETED)
        ).toBe(true)
      } else expect(tools(recovered.doc)).toEqual([])
      recovered.dispose()
      original.destroy()
      client.dispose()
    }
  )

  it.each(['separate transactions', 'one transaction'] as const)(
    'keeps an offline replacement when the server edited the original (%s)',
    async (batching) => {
      const original = createSerperWorkflow()
      const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
      const { doc: offline } = client
      const replace = () => {
        write(offline, [])
        add(offline)
        edit(offline, { query: 'new search' })
      }
      if (batching === 'one transaction') offline.transact(replace)
      else replace()
      const replacement = tools(offline)
      expect(replacement[0].instanceId).not.toBe(tools(original)[0].instanceId)

      edit(original, { apiKey: 'old-test-key' })
      const rebuilt = new Y.Doc()
      setWorkflowState(rebuilt, readWorkflowSnapshot(original, 'storage'), undefined, 'storage')
      const recovered = await recoverInRoom(client, rebuilt)
      expect(tools(recovered.doc)).toEqual(replacement)
      recovered.dispose()
      original.destroy()
      client.dispose()
      rebuilt.destroy()
    }
  )

  it('keeps a later tool edit across a second rebuild that saved the intermediate value', async () => {
    const original = createSerperWorkflow()
    edit(original, { query: 'first' })
    const client = await bootstrapSyncedProvider(Y.encodeStateAsUpdate(original))
    edit(client.doc, { query: 'second' })
    const rebuilt = new Y.Doc()
    const persisted = extractPersistedStateFromDoc(client.doc, 'storage')
    setWorkflowState(rebuilt, persisted, undefined, 'storage')
    edit(client.doc, { query: 'third' })

    const first = await recoverInRoom(client, original)
    client.dispose()
    expect(tools(first.doc)[0].params.query).toBe('third')
    const second = await recoverInRoom(first, rebuilt, 'lineage-3')
    first.dispose()
    expect(tools(second.doc)[0].params.query).toBe('third')
    second.dispose()
    original.destroy()
    rebuilt.destroy()
  })

  it('backs off read-session token rotation until a successful resync', async () => {
    const result = await bootstrapSyncedProvider(undefined, undefined, 'lineage-1', 'read')
    const provider = result.provider as unknown as MockWebsocketProvider
    const tokenFetches = fetchMock.mock.calls.length
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    fetchMock.mockResolvedValueOnce(jsonResponse(null, 503))
    provider.emit('connection-error', new Event('error'), provider)
    provider.emit('connection-close', null, provider)
    await vi.advanceTimersByTimeAsync(1_149)
    expect(fetchMock).toHaveBeenCalledTimes(tokenFetches)
    await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(2_300)
    provider.emit('connection-close', null, provider)
    await vi.advanceTimersByTimeAsync(4_599)
    expect(provider.connect).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)

    provider.emit('sync', true)
    let resolveToken!: (response: Response) => void
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveToken = resolve))
    )
    provider.emit('connection-close', null, provider)
    await vi.advanceTimersByTimeAsync(1_150)
    expect(fetchMock).toHaveBeenCalledTimes(tokenFetches + 4)
    result.dispose()
    resolveToken(jsonResponse({ token: 'token-2' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(provider.connect).toHaveBeenCalledTimes(3)
  })

  it('terminates an oversized writer update instead of replaying it', async () => {
    const result = await bootstrapSyncedProvider()
    const provider = result.provider as unknown as MockWebsocketProvider
    result.doc.getMap('workflow').set('content', 'local edit')
    const persistence = result.persist()

    provider.emit('connection-close', { code: 1009 }, provider)

    await expect(persistence).rejects.toThrow('connection closed')
    await expect(result.lifecycle).resolves.toMatchObject({
      type: 'terminal-failure',
      error: { retryable: false },
    })
    expect(provider.disconnect).toHaveBeenCalledOnce()
    result.dispose()
  })
})
