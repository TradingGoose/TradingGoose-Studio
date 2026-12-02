import type { IncomingMessage, ServerResponse } from 'http'
import { Readable } from 'stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  buildSavedEntityDescriptor,
  buildYjsTransportEnvelope,
  serializeYjsTransportEnvelope,
} from '@/lib/copilot/review-sessions/identity'
import { hashServerToolReviewBase } from '@/lib/copilot/tools/server/base-tool'
import {
  buildDashboardLayoutReviewBase,
  buildDashboardWidgetReviewBase,
} from '@/lib/dashboard-layouts/review-base'
import {
  applyDashboardWidgetDocumentDelta,
  readDashboardColorPairDocument,
  readDashboardLayoutDocument,
  readDashboardWidgetDocument,
  seedDashboardColorPairSession,
  seedDashboardLayoutSession,
  seedDashboardWidgetSession,
} from '@/lib/yjs/dashboard-layout-session'
import { SavedEntityRealtimeRequiredError } from '@/lib/yjs/entity-state'
import { applyWorkflowState } from '@/lib/yjs/server/apply-workflow-state'
import { ReviewTargetBootstrapError } from '@/lib/yjs/server/bootstrap-review-target'
import { createRealtimeMutation } from '@/lib/yjs/server/mutation-idempotency'
import {
  getVariablesSnapshot,
  readWorkflowSnapshot,
  setVariables,
  setWorkflowState,
} from '@/lib/yjs/workflow-session'
import type { DocumentAdmission } from '@/socket-server/yjs/upstream-utils'
import type { DashboardLayoutProjectionContent } from '@/widgets/layout-document'
import { applyWidgetConfigMutation } from '@/widgets/widget-mutations'
import { createHttpHandler } from './http'

const mocks = vi.hoisted(() => ({
  verifyAccess: vi.fn(),
  saveDashboard: vi.fn(),
  saveWorkflow: vi.fn(),
  saveEntity: vi.fn(),
  initializeTarget: vi.fn(),
  refreshActiveEntityList: vi.fn(),
  acquireDocument: vi.fn(),
  persistStaged: vi.fn(),
  seedEntity: vi.fn(),
  getEntityFields: vi.fn(),
  commitDashboardStructure: vi.fn(),
  drainTargets: vi.fn(),
  inspectRealtimeMutation: vi.fn(),
  settleRealtimeMutation: vi.fn(),
  runRevocation: vi.fn(),
}))

vi.mock('@/lib/copilot/review-sessions/permissions', () => ({
  verifyReviewTargetAccess: mocks.verifyAccess,
}))

vi.mock('@/lib/env', async (importOriginal) => ({
  ...(await importOriginal()),
  env: { INTERNAL_API_SECRET: 'internal-secret' },
}))
vi.mock('@/lib/workflows/db-helpers', async (original) => ({
  ...(await original<typeof import('@/lib/workflows/db-helpers')>()),
  ensureUniqueBlockIds: async (_id: string, state: unknown) => state,
  ensureUniqueEdgeIds: async (_id: string, state: unknown) => state,
  saveWorkflowYjsDocToDb: mocks.saveWorkflow,
}))
vi.mock('@/socket-server/monitor-runtime-lock', () => ({
  getMonitorRuntimeLockHealth: () => ({ degraded: false }),
}))

vi.mock('@/lib/yjs/server/apply-entity-state', () => ({
  saveDashboardYjsDocsToDb: mocks.saveDashboard,
  saveSavedEntityYjsDocToDb: mocks.saveEntity,
}))

vi.mock('@/lib/yjs/server/bootstrap-review-target', async (importOriginal) => ({
  ...(await importOriginal()),
  initializeSavedReviewTargetDocument: mocks.initializeTarget,
}))

vi.mock('@/lib/yjs/server/revocation-fence', async (importOriginal) => ({
  ...(await importOriginal()),
  runYjsRevocationTransaction: mocks.runRevocation,
}))

vi.mock('@/lib/yjs/server/mutation-idempotency', async (importOriginal) => ({
  ...(await importOriginal()),
  inspectRealtimeMutation: mocks.inspectRealtimeMutation,
  settleRealtimeMutation: mocks.settleRealtimeMutation,
}))

vi.mock('@/socket-server/yjs/entity-list-session', () => ({
  refreshActiveEntityListSession: mocks.refreshActiveEntityList,
}))

vi.mock('@/socket-server/yjs/upstream-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/socket-server/yjs/upstream-utils')>()
  mocks.persistStaged.mockImplementation(actual.persistStagedDocuments)
  return {
    ...actual,
    acquireDocument: mocks.acquireDocument,
    drainYjsSessionTargets: mocks.drainTargets,
    persistStagedDocuments: mocks.persistStaged,
  }
})

vi.mock('@/lib/dashboard-layouts/operations', () => ({
  DashboardLayoutOperationError: class DashboardLayoutOperationError extends Error {},
  commitDashboardLayoutStructure: mocks.commitDashboardStructure,
}))

vi.mock('@/lib/yjs/entity-session', () => ({
  seedEntitySession: mocks.seedEntity,
  getEntityFields: mocks.getEntityFields,
}))

const logger = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() }
let documents = new Map<string, Y.Doc>()
let activeAcquisitions = new Set<string>()
const admissionReadStore = { select: vi.fn() }

function createLayoutDoc(
  layout: Parameters<typeof seedDashboardLayoutSession>[1]['layout'] = {
    id: 'panel-1',
    type: 'panel',
    identityId: 'widget-1',
    widgetKey: 'data_chart',
  }
) {
  const doc = new Y.Doc()
  seedDashboardLayoutSession(doc, { layout })
  return doc
}

function createWidgetDoc(
  pairColor: 'gray' | 'red' | 'blue' = 'gray',
  params: Record<string, unknown> | null = null
) {
  const doc = new Y.Doc()
  seedDashboardWidgetSession(doc, { pairColor, params })
  return doc
}

function createPairDoc(context: Record<string, unknown> = {}) {
  const doc = new Y.Doc()
  seedDashboardColorPairSession(doc, context)
  return doc
}

const listing = (listingId: string) => ({
  listing_type: 'default' as const,
  listing_id: listingId,
  base_id: '',
  quote_id: '',
})

function setDashboardDocuments(input?: {
  layout?: Y.Doc
  widget?: Y.Doc
  red?: Y.Doc
  blue?: Y.Doc
}) {
  documents.set('layout-1', input?.layout ?? createLayoutDoc())
  documents.set('dashboard-widget:layout-1:widget-1', input?.widget ?? createWidgetDoc())
  if (input?.red) documents.set('dashboard-color-pair:layout-1:red', input.red)
  if (input?.blue) documents.set('dashboard-color-pair:layout-1:blue', input.blue)
}

function snapshotOf(doc: Y.Doc) {
  return { state: Y.encodeStateAsUpdate(doc) }
}

async function invoke(
  method: string,
  url: string,
  body?: unknown,
  actorUserId: string | null = 'user-1',
  headers?: HeadersInit
) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as IncomingMessage
  req.method = method
  req.url = url
  req.headers = {
    host: 'localhost',
    'x-internal-secret': 'internal-secret',
    ...(actorUserId ? { 'x-yjs-actor-user-id': actorUserId } : {}),
    'x-yjs-request-id': '00000000-0000-4000-8000-000000000001',
    'x-yjs-deadline': String(Date.now() + 65_000),
    ...Object.fromEntries(new Headers(headers).entries()),
  }
  const res = {
    statusCode: 0,
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(status: number) {
      this.statusCode = status
      this.headersSent = true
      return this
    },
    end(chunk: string) {
      this.body = chunk
      this.writableEnded = true
      return this
    },
  }
  await createHttpHandler(logger)(req, res as ServerResponse & typeof res)
  return { status: res.statusCode, body: JSON.parse(res.body) }
}

function dashboardProjection(input?: {
  widget?: ReturnType<typeof readDashboardWidgetDocument>
  red?: Record<string, unknown>
  blue?: Record<string, unknown>
}): DashboardLayoutProjectionContent {
  return {
    layout: readDashboardLayoutDocument(documents.get('layout-1')!).layout,
    widgets: {
      'widget-1':
        input?.widget ??
        readDashboardWidgetDocument(
          documents.get('dashboard-widget:layout-1:widget-1')!,
          'data_chart'
        ),
    },
    colorPairs: {
      pairs: [
        ...(input?.red ? [{ color: 'red' as const, ...input.red }] : []),
        ...(input?.blue ? [{ color: 'blue' as const, ...input.blue }] : []),
      ],
    },
  }
}

function widgetReviewHash(
  current: DashboardLayoutProjectionContent,
  patch: Parameters<typeof applyWidgetConfigMutation>[0]['patch']
) {
  const mutation = applyWidgetConfigMutation({
    origin: 'copilot',
    widgetKey: 'data_chart',
    widget: current.widgets['widget-1'],
    colorPairs: current.colorPairs,
    patch,
  })
  return hashServerToolReviewBase(
    buildDashboardWidgetReviewBase(current, 'panel-1', mutation.reviewBase, patch)
  )
}

const invokeDashboardEdit = (body: Record<string, unknown>) =>
  invoke('POST', '/internal/yjs/dashboard-layouts/layout-1/edit', {
    workspaceId: 'workspace-1',
    ownerUserId: 'user-1',
    ...body,
  })

const invokeWidgetEdit = (
  patch: Parameters<typeof applyWidgetConfigMutation>[0]['patch'],
  expectedReviewBaseStateHash: string,
  panelId = 'panel-1'
) =>
  invokeDashboardEdit({
    mutation: 'widget',
    expectedReviewBaseStateHash,
    panelId,
    patch,
  })

function expectDashboardOwnerCommit(part: 'widget' | 'colorPair', sessionId: string) {
  expect(mocks.saveDashboard.mock.calls[0]?.[1]).toEqual({
    layoutId: 'layout-1',
    [part]: { sessionId, doc: expect.any(Y.Doc) },
  })
}

describe('socket internal HTTP Yjs routes', () => {
  beforeEach(() => {
    for (const doc of documents.values()) doc.destroy()
    documents = new Map()
    activeAcquisitions = new Set()
    vi.clearAllMocks()
    mocks.refreshActiveEntityList.mockResolvedValue(null)
    mocks.saveDashboard.mockResolvedValue({})
    mocks.inspectRealtimeMutation.mockResolvedValue(null)
    mocks.settleRealtimeMutation.mockImplementation(async (_request, failure) => failure)
    mocks.verifyAccess.mockResolvedValue({ hasAccess: true })
    mocks.drainTargets.mockResolvedValue(undefined)
    mocks.runRevocation.mockImplementation(async (target, drain, mutation) => {
      await drain(target)
      return mutation(admissionReadStore)
    })
    mocks.commitDashboardStructure.mockResolvedValue({ createdWidgets: {} })
    mocks.saveEntity.mockImplementation(
      async (_kind: string, _id: string, _workspaceId: string, doc: Y.Doc) =>
        doc.getMap('test').get('fields')
    )
    mocks.acquireDocument.mockImplementation(
      async (
        sessionId: string,
        options: {
          admission?: DocumentAdmission
          initialize: (
            doc: Y.Doc,
            admission: DocumentAdmission | undefined,
            readStore: typeof admissionReadStore
          ) => Promise<{ state?: Uint8Array } | undefined> | { state?: Uint8Array } | undefined
        },
        use: (doc: Y.Doc, admission?: DocumentAdmission) => Promise<unknown> | unknown
      ) => {
        if (activeAcquisitions.has(sessionId)) {
          throw new Error(`Nested document acquisition: ${sessionId}`)
        }
        activeAcquisitions.add(sessionId)
        let doc = documents.get(sessionId)
        const created = !doc
        try {
          if (!doc) {
            doc = new Y.Doc()
            documents.set(sessionId, doc)
            const initializedDocument = await options.initialize(
              doc,
              options.admission,
              admissionReadStore
            )
            if (initializedDocument?.state) Y.applyUpdate(doc, initializedDocument.state)
          }
          return await use(doc, options.admission)
        } finally {
          activeAcquisitions.delete(sessionId)
          if (created) documents.delete(sessionId)
        }
      }
    )
    mocks.initializeTarget.mockImplementation(async (descriptor: { entityKind: string }) => {
      const source =
        descriptor.entityKind === 'dashboard_color_pair'
          ? createPairDoc()
          : descriptor.entityKind === 'dashboard_widget'
            ? createWidgetDoc()
            : createLayoutDoc()
      const snapshot = snapshotOf(source)
      source.destroy()
      return snapshot
    })
    mocks.seedEntity.mockImplementation((doc: Y.Doc, options: { payload: unknown }) => {
      doc.getMap('test').set('fields', options.payload)
    })
    mocks.getEntityFields.mockImplementation((doc: Y.Doc) => doc.getMap('test').get('fields'))
  })

  it('rejects dashboard documents on the generic entity apply route', async () => {
    const response = await invoke('POST', '/internal/yjs/entities/layout-1/apply-state', {
      entityKind: 'dashboard_layout',
      fields: { name: 'Desk' },
    })
    expect(response).toMatchObject({ status: 400, body: { error: 'Invalid entityKind' } })
    expect(mocks.saveEntity).not.toHaveBeenCalled()
  })

  it('preserves saved-entity owner error details', async () => {
    mocks.initializeTarget.mockRejectedValueOnce(
      new ReviewTargetBootstrapError(410, 'Review target expired')
    )

    await expect(
      invoke('POST', '/internal/yjs/entities/skill-1/apply-state', {
        entityKind: 'skill',
        workspaceId: 'workspace-1',
        fields: { description: 'Skill', content: 'Content' },
      })
    ).resolves.toMatchObject({ status: 410, body: { error: 'Review target expired' } })
    mocks.saveEntity.mockRejectedValueOnce(new SavedEntityRealtimeRequiredError())

    await expect(
      invoke('POST', '/internal/yjs/entities/skill-1/apply-state', {
        entityKind: 'skill',
        workspaceId: 'workspace-1',
        fields: { description: 'Skill', content: 'Content' },
      })
    ).resolves.toMatchObject({
      status: 503,
      body: { code: 'SAVED_ENTITY_REALTIME_REQUIRED', retryable: true },
    })
  })

  it('keeps driver credentials out of the MCP failure receipt and replay', async () => {
    const fields = {
      description: 'MCP server',
      transport: 'http',
      url: 'https://mcp.example.test',
      headers: { Authorization: 'Bearer synthetic-header-secret' },
      command: '',
      args: [],
      env: { TOKEN: 'synthetic-env-secret' },
      timeout: 30_000,
      retries: 0,
      enabled: true,
    }
    const query = `insert into mcp_servers values (${JSON.stringify(fields)})`
    mocks.saveEntity.mockRejectedValueOnce(
      Object.assign(new Error(`Driver rejected ${query}`), {
        status: 409,
        query,
        cause: new Error('synthetic-private-cause'),
      })
    )
    let recorded: string | undefined
    mocks.settleRealtimeMutation.mockImplementationOnce(async (_mutation, failure) => {
      return (recorded = failure)
    })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const apply = () =>
      invoke('POST', '/internal/yjs/entities/mcp-1/apply-state', {
        entityKind: 'mcp_server',
        workspaceId: 'workspace-1',
        fields,
      })
    try {
      const first = await apply()
      expect(first).toEqual({ status: 409, body: { error: 'Failed to apply entity state' } })
      expect(JSON.parse(recorded!)).toEqual({ success: false, response: first })
      expect(recorded).not.toContain('synthetic-header-secret')
      expect(recorded).not.toContain('synthetic-env-secret')
      expect(recorded).not.toContain(query)
      expect(recorded).not.toContain('stack')
      expect(recorded).not.toContain('cause')
      mocks.inspectRealtimeMutation.mockResolvedValueOnce(recorded)
      await expect(apply()).resolves.toEqual(first)
      expect(mocks.inspectRealtimeMutation).toHaveBeenLastCalledWith(
        mocks.settleRealtimeMutation.mock.calls[0]![0]
      )
      expect(mocks.settleRealtimeMutation).toHaveBeenCalledOnce()
      expect(mocks.saveEntity).toHaveBeenCalledOnce()
    } finally {
      clock.mockRestore()
    }
  })

  it('binds workflow snapshots and actor-aware applies through canonical acquisition', async () => {
    const descriptor = buildSavedEntityDescriptor('workflow', 'workflow-1', null)
    const source = new Y.Doc()
    const bootstrap = snapshotOf(source)
    source.destroy()
    mocks.initializeTarget.mockResolvedValue(bootstrap)
    const query = new URLSearchParams(
      serializeYjsTransportEnvelope(buildYjsTransportEnvelope(descriptor))
    ).toString()

    const snapshot = await invoke('GET', `/internal/yjs/sessions/workflow-1/snapshot?${query}`)
    expect(snapshot.body.descriptor).toEqual(descriptor)
    expect(mocks.acquireDocument).toHaveBeenCalledOnce()
    expect(mocks.initializeTarget).toHaveBeenCalledWith(descriptor, admissionReadStore)

    mocks.acquireDocument.mockClear()
    mocks.initializeTarget.mockClear()
    await expect(
      invoke('POST', '/internal/yjs/workflows/workflow-1/apply-state', { variables: {} })
    ).resolves.toMatchObject({ status: 200 })
    expect(mocks.acquireDocument.mock.calls[0]?.[1]).toMatchObject({
      admission: { userId: 'user-1', accessMode: 'write', descriptor },
      workspaceId: null,
    })

    mocks.acquireDocument.mockClear()
    const missingActor = await invoke(
      'POST',
      '/internal/yjs/workflows/workflow-1/apply-state',
      { variables: {} },
      null
    )
    expect(missingActor).toMatchObject({ status: 400, body: { error: 'Acting user is required' } })
    expect(mocks.acquireDocument).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'replays an authorized workflow outcome (%s) before stale review validation',
    async (success) => {
      const doc = new Y.Doc()
      setVariables(doc, { risk: { value: 20 } })
      documents.set('workflow-1', doc)
      mocks.inspectRealtimeMutation.mockResolvedValueOnce(JSON.stringify({ success }))
      const response = await invoke('POST', '/internal/yjs/workflows/workflow-1/apply-state', {
        variables: { risk: { value: 10 } },
        expectedReviewBaseStateHash: 'stale',
      })
      if (success) expect(response).toEqual({ status: 200, body: { success: true } })
      else expect(response).toMatchObject({ status: 409 })
      expect(mocks.inspectRealtimeMutation.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.acquireDocument.mock.invocationCallOrder[0]!
      )
      expect(mocks.saveWorkflow).not.toHaveBeenCalled()
      expect(mocks.settleRealtimeMutation).not.toHaveBeenCalled()
      expect(getVariablesSnapshot(doc)).toEqual({ risk: { value: 20 } })
    }
  )

  it('authorizes workflow writes before reading a mutation receipt', async () => {
    mocks.acquireDocument.mockRejectedValueOnce(
      new ReviewTargetBootstrapError(403, 'Access denied')
    )
    await expect(
      invoke('POST', '/internal/yjs/workflows/workflow-1/apply-state', { variables: {} })
    ).resolves.toMatchObject({ status: 403 })
    expect(mocks.inspectRealtimeMutation).not.toHaveBeenCalled()
    expect(mocks.settleRealtimeMutation).not.toHaveBeenCalled()
    expect(mocks.saveWorkflow).not.toHaveBeenCalled()
  })

  it.each([
    { saved: true, allowed: true, expected: 'success' },
    { saved: false, allowed: true, expected: 'lost response' },
    { saved: true, allowed: false, expected: 'Forbidden' },
  ])(
    'settles a lost response after restart (committed: $saved, authorized: $allowed)',
    async ({ saved, allowed, expected }) => {
      mocks.verifyAccess.mockResolvedValue({ hasAccess: allowed })
      mocks.settleRealtimeMutation.mockImplementation(async (_mutation, refusal) =>
        saved ? '{"success":true}' : refusal
      )
      const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname
        if (!path.endsWith('/receipt')) throw new TypeError('lost response')
        const response = await invoke(
          'POST',
          path,
          JSON.parse(String(init?.body)),
          'user-1',
          init?.headers
        )
        return Response.json(response.body, { status: response.status })
      })
      try {
        const { applyWorkflowPatchInSocketServer } = await import(
          '@/lib/yjs/server/snapshot-bridge'
        )
        const operation = applyWorkflowPatchInSocketServer('workflow-1', 'user-1', {
          variables: {},
        })
        if (expected === 'success') await expect(operation).resolves.toBeUndefined()
        else await expect(operation).rejects.toThrow(expected)
        expect(transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          '/internal/yjs/workflows/workflow-1/apply-state',
          '/internal/yjs/workflows/workflow-1/apply-state/receipt',
        ])
        const ids = transport.mock.calls.map(([, init]) =>
          new Headers(init?.headers).get('x-yjs-request-id')
        )
        expect(ids[0]).toBeTruthy()
        expect(ids[1]).toBe(ids[0])
        expect(mocks.verifyAccess).toHaveBeenCalledWith(
          'user-1',
          buildSavedEntityDescriptor('workflow', 'workflow-1', null),
          'write'
        )
        expect(mocks.persistStaged).not.toHaveBeenCalled()
        expect(mocks.saveWorkflow).not.toHaveBeenCalled()
      } finally {
        transport.mockRestore()
      }
    }
  )

  it.each(['workflow', 'entity', 'dashboard'])(
    'owns the %s mutation through preparation and document cleanup',
    async (kind) => {
      const events: string[] = []
      let prepared!: () => void
      let prepare!: () => void
      let cleaning!: () => void
      let cleanup!: () => void
      const preparation = new Promise<void>((resolve) => (prepare = resolve))
      const entered = new Promise<void>((resolve) => (prepared = resolve))
      const cleaned = new Promise<void>((resolve) => (cleanup = resolve))
      const cleanupEntered = new Promise<void>((resolve) => (cleaning = resolve))
      const acquire = mocks.acquireDocument.getMockImplementation()!
      const persist = mocks.persistStaged.getMockImplementation()!
      mocks.acquireDocument.mockImplementationOnce((id, options, use) =>
        acquire(id, options, (doc: Y.Doc, admission?: DocumentAdmission) => {
          events.push('authorized')
          return use(doc, admission)
        })
      )
      mocks.persistStaged.mockImplementationOnce(async (...args) => {
        events.push('prepare')
        prepared()
        await preparation
        try {
          const value = await persist(...args)
          events.push('persisted')
          return value
        } finally {
          events.push('cleanup')
          cleaning()
          await cleaned
          events.push('cleaned')
        }
      })
      setDashboardDocuments()
      const responded = vi.fn()
      const request = (
        kind === 'workflow'
          ? invoke('POST', '/internal/yjs/workflows/workflow-1/apply-state', { variables: {} })
          : kind === 'entity'
            ? invoke('POST', '/internal/yjs/entities/skill-1/apply-state', {
                entityKind: 'skill',
                workspaceId: 'workspace-1',
                fields: { description: '', content: 'Saved' },
              })
            : invokeDashboardEdit({
                mutation: 'structure',
                structure: { type: 'replace', panelId: 'panel-1', widgetKey: 'watchlist' },
              })
      ).then((result) => {
        responded(result)
        return result
      })
      try {
        await entered
        expect(events).toEqual(['authorized', 'prepare'])
        expect(mocks.saveWorkflow).not.toHaveBeenCalled()
        expect(mocks.saveEntity).not.toHaveBeenCalled()
        expect(mocks.commitDashboardStructure).not.toHaveBeenCalled()
        expect(mocks.settleRealtimeMutation).not.toHaveBeenCalled()
        prepare()
        await cleanupEntered
        expect(events).toEqual(['authorized', 'prepare', 'persisted', 'cleanup'])
        expect(mocks.settleRealtimeMutation).not.toHaveBeenCalled()
        expect(responded).not.toHaveBeenCalled()
        cleanup()
        expect(await request).toMatchObject({ status: 200 })
        expect(events).toEqual(['authorized', 'prepare', 'persisted', 'cleanup', 'cleaned'])
      } finally {
        prepare()
        cleanup()
        await request
        mocks.persistStaged.mockImplementation(persist)
      }
    }
  )

  it.each(['actor', 'body'])(
    'binds a workflow mutation to its raw %s before writing',
    async (changed) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const body = { variables: { risk: { value: 10 } }, clientVersion: 1 }
      let fingerprint: string | undefined
      mocks.inspectRealtimeMutation.mockImplementation(async (mutation) => {
        if (fingerprint && mutation.fingerprint !== fingerprint)
          throw Object.assign(new Error('Realtime mutation request ID was reused'), { status: 409 })
        fingerprint = mutation.fingerprint
        return null
      })
      try {
        await expect(
          invoke('POST', '/internal/yjs/workflows/workflow-1/apply-state', body)
        ).resolves.toMatchObject({ status: 200 })
        const mutation = createRealtimeMutation({
          requestId: '00000000-0000-4000-8000-000000000001',
          deadline: String(Date.now() + 65_000),
          method: 'POST',
          pathname: '/internal/yjs/workflows/workflow-1/apply-state',
          actorUserId: 'user-1',
          body,
        })
        expect(mocks.inspectRealtimeMutation).toHaveBeenCalledWith(mutation)
        expect(mocks.saveWorkflow).toHaveBeenCalledWith('workflow-1', expect.any(Y.Doc), mutation)
        mocks.saveWorkflow.mockClear()
        await expect(
          invoke(
            'POST',
            '/internal/yjs/workflows/workflow-1/apply-state',
            changed === 'body' ? { ...body, clientVersion: 2 } : body,
            changed === 'actor' ? 'user-2' : 'user-1'
          )
        ).resolves.toMatchObject({ status: 409 })
        expect(mocks.saveWorkflow).not.toHaveBeenCalled()
      } finally {
        clock.mockRestore()
      }
    }
  )

  it('compares approved variables with the acquired document before replacing them', async () => {
    const doc = new Y.Doc()
    documents.set('workflow-1', doc)
    const variables = (value: number) => ({
      risk: { id: 'risk', workflowId: 'workflow-1', name: 'riskLimit', type: 'number', value },
    })
    const apply = (value: number, expectedReviewBaseStateHash?: string) =>
      invoke('POST', '/internal/yjs/workflows/workflow-1/apply-state', {
        variables: variables(value),
        expectedReviewBaseStateHash,
      })
    setVariables(doc, variables(10))
    const reviewed = hashServerToolReviewBase(getVariablesSnapshot(doc))
    await expect(apply(20)).resolves.toMatchObject({ status: 200 })
    mocks.saveWorkflow.mockClear()
    mocks.settleRealtimeMutation.mockClear()
    let recorded = JSON.stringify({ success: false })
    mocks.settleRealtimeMutation.mockImplementationOnce(async (_mutation, failure) => {
      return (recorded = failure ?? recorded)
    })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      const failure = await apply(11, reviewed)
      expect(failure).toMatchObject({
        status: 409,
        body: {
          code: 'stale_server_tool_review',
          error: expect.any(String),
          hint: expect.any(String),
          retryable: true,
        },
      })
      mocks.inspectRealtimeMutation.mockResolvedValueOnce(recorded)
      await expect(apply(11, reviewed)).resolves.toEqual(failure)
      expect(mocks.inspectRealtimeMutation).toHaveBeenLastCalledWith(
        mocks.settleRealtimeMutation.mock.calls[0]![0]
      )
      expect(mocks.settleRealtimeMutation).toHaveBeenCalledOnce()
    } finally {
      clock.mockRestore()
    }
    expect(getVariablesSnapshot(doc)).toEqual(variables(20))
    expect(mocks.saveWorkflow).not.toHaveBeenCalled()

    const fresh = hashServerToolReviewBase(getVariablesSnapshot(doc))
    doc.getMap('meta').set('description', 'independent change')
    await expect(apply(11, fresh)).resolves.toMatchObject({ status: 200 })
    expect(getVariablesSnapshot(doc)).toEqual(variables(11))
    expect(doc.getMap('meta').get('description')).toBe('independent change')
    expect(mocks.saveWorkflow).toHaveBeenCalledOnce()
  })

  it.each(['graph', 'variables'])(
    'preserves a concurrent %s edit during a full replacement',
    async (change) => {
      const doc = new Y.Doc()
      documents.set('workflow-1', doc)
      const current = () => ({ ...readWorkflowSnapshot(doc), variables: getVariablesSnapshot(doc) })
      const reviewed = current()
      const apply = (base: ReturnType<typeof current>) =>
        applyWorkflowState(
          'workflow-1',
          'user-1',
          { ...reviewed, direction: 'TD' },
          base.variables,
          hashServerToolReviewBase(base)
        )
      let saved: string | undefined
      mocks.settleRealtimeMutation.mockImplementation(
        async (_mutation, failure) => (saved ??= failure)
      )
      const transfer = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        const { status, body } = await invoke(
          'POST',
          new URL(String(url)).pathname + new URL(String(url)).search,
          JSON.parse(String(init?.body)),
          new Headers(init?.headers).get('x-yjs-actor-user-id'),
          init?.headers
        )
        return Response.json(body, { status })
      })
      if (change === 'graph') setWorkflowState(doc, { ...reviewed, direction: 'LR' })
      else setVariables(doc, { risk: { value: 20 } })
      const edited = current()
      expect(edited).not.toEqual(reviewed)
      try {
        await expect(apply(reviewed)).rejects.toMatchObject({
          status: 409,
          code: 'stale_server_tool_review',
        })
        expect(current()).toEqual(edited)
        expect(mocks.saveWorkflow).not.toHaveBeenCalled()
        expect(mocks.settleRealtimeMutation).toHaveBeenCalledTimes(2)
        await apply(edited)
        expect(current()).toMatchObject({ direction: 'TD', variables: edited.variables })
        expect(mocks.saveWorkflow).toHaveBeenCalledOnce()
      } finally {
        transfer.mockRestore()
      }
    }
  )

  it('replays the committed entity result before checking newer live state', async () => {
    const doc = new Y.Doc()
    doc.getMap('test').set('fields', { description: 'Changed', content: 'Current' })
    documents.set('skill-1', doc)
    const fields = { description: 'Original', content: 'Committed' }
    mocks.inspectRealtimeMutation.mockResolvedValueOnce(JSON.stringify(fields))
    const replay = await invoke('POST', '/internal/yjs/entities/skill-1/apply-state', {
      entityKind: 'skill',
      workspaceId: 'workspace-1',
      fields: { description: 'Reviewed', content: 'Next' },
    })
    expect(replay).toEqual({ status: 200, body: { success: true, fields } })
    mocks.inspectRealtimeMutation.mockResolvedValue(null)
    const response = await invoke('POST', '/internal/yjs/entities/skill-1/apply-state', {
      entityKind: 'skill',
      workspaceId: 'workspace-1',
      fields: { description: 'Reviewed', content: 'Next' },
      expectedReviewBaseStateHash: 'stale-review-hash',
    })
    expect(response).toMatchObject({
      status: 409,
      body: { code: 'stale_server_tool_review' },
    })
    expect(mocks.saveEntity).not.toHaveBeenCalled()
  })

  it('keeps snapshot-only layout state detached', async () => {
    const descriptor = buildSavedEntityDescriptor('dashboard_layout', 'layout-1', 'workspace-1', {
      ownerUserId: 'user-1',
    })
    const query = new URLSearchParams(
      serializeYjsTransportEnvelope(buildYjsTransportEnvelope(descriptor))
    ).toString()
    mocks.initializeTarget.mockImplementation(async (target: { entityKind: string }) => {
      const source =
        target.entityKind === 'dashboard_widget'
          ? createWidgetDoc()
          : target.entityKind === 'dashboard_color_pair'
            ? createPairDoc()
            : createLayoutDoc({
                id: 'panel-before',
                type: 'panel',
                identityId: 'widget-before',
                widgetKey: null,
              })
      const snapshot = snapshotOf(source)
      source.destroy()
      return snapshot
    })
    const snapshot = await invoke('GET', `/internal/yjs/sessions/layout-1/snapshot?${query}`)
    expect(snapshot.status).toBe(200)
    expect(documents.has('layout-1')).toBe(false)
  })

  it.each(['entity', 'layout', 'widget', 'structure'])(
    'refuses a failed %s receipt before response wrapping',
    async (mutation) => {
      setDashboardDocuments()
      mocks.inspectRealtimeMutation.mockResolvedValueOnce('{"success":false}')
      const response =
        mutation === 'entity'
          ? await invoke('POST', '/internal/yjs/entities/skill-1/apply-state', {
              entityKind: 'skill',
              workspaceId: 'workspace-1',
              fields: { description: 'Changed', content: 'Content' },
            })
          : await invokeDashboardEdit({ mutation, expectedReviewBaseStateHash: 'accepted' })
      expect(response).toMatchObject({ status: 409 })
      expect(response.body).not.toHaveProperty('fields')
      expect(response.body).not.toHaveProperty('content')
      expect(mocks.acquireDocument).toHaveBeenCalledOnce()
      expect(mocks.saveEntity).not.toHaveBeenCalled()
      expect(mocks.saveDashboard).not.toHaveBeenCalled()
      expect(mocks.commitDashboardStructure).not.toHaveBeenCalled()
    }
  )

  it('replays a committed structure null without treating it as an absent receipt', async () => {
    setDashboardDocuments()
    mocks.inspectRealtimeMutation.mockResolvedValueOnce('null')
    const response = await invokeDashboardEdit({ mutation: 'structure' })
    expect(response).toEqual({ status: 200, body: { success: true } })
    expect(mocks.commitDashboardStructure).not.toHaveBeenCalled()
    expect(mocks.acquireDocument).toHaveBeenCalledOnce()
  })

  it.each(['layout', 'widget'])(
    'replays the recorded %s document without reading newer child owners',
    async (mutation) => {
      setDashboardDocuments()
      const content = { layout: 'original committed result' }
      mocks.inspectRealtimeMutation.mockResolvedValueOnce(JSON.stringify(content))

      const response = await invokeDashboardEdit({
        mutation,
        expectedReviewBaseStateHash: 'already-accepted',
      })

      expect(response).toEqual({ status: 200, body: { success: true, content } })
      expect(mocks.commitDashboardStructure).not.toHaveBeenCalled()
      expect(mocks.acquireDocument.mock.calls.map(([sessionId]) => sessionId)).toEqual(['layout-1'])
    }
  )

  it('lets a topology review commit after an independent widget changes', async () => {
    setDashboardDocuments({
      widget: createWidgetDoc('gray', {
        data: { provider: 'alpaca', auth: { apiKey: 'raw-layout-key' } },
        view: { interval: '1h' },
      }),
      blue: createPairDoc({ watchlistId: 'preserved-watchlist' }),
    })
    const entityDocument = JSON.stringify({
      layout: { id: 'panel-1', type: 'panel' },
    })
    const currentLayout = readDashboardLayoutDocument(documents.get('layout-1')!)
    const expectedReviewBaseStateHash = hashServerToolReviewBase(
      buildDashboardLayoutReviewBase(currentLayout)
    )

    const response = await invokeDashboardEdit({
      mutation: 'layout',
      expectedReviewBaseStateHash,
      entityDocument,
      removedPanelIds: [],
    })

    expect(response.body.content.widgets['widget-1'].pairColor).toBe('gray')
    expect(response.body.content.widgets['widget-1'].params.view.interval).toBe('1h')
    expect(response.body.content.widgets['widget-1'].params.data.auth.apiKey).toBe('[redacted]')
    expect(response.body.content.colorPairs.pairs).toContainEqual({
      color: 'blue',
      watchlistId: 'preserved-watchlist',
    })
    expect(mocks.commitDashboardStructure).toHaveBeenCalledTimes(1)
    expect(mocks.saveDashboard).not.toHaveBeenCalled()
  })

  it('fences a removed widget source without pre-reading or reacquiring it', async () => {
    setDashboardDocuments({
      widget: createWidgetDoc('red', { view: { interval: '1h' } }),
    })
    mocks.refreshActiveEntityList.mockReturnValueOnce(new Promise(() => {}))

    const response = await invokeDashboardEdit({
      mutation: 'structure',
      structure: { type: 'replace', panelId: 'panel-1', widgetKey: 'watchlist' },
    })

    const commit = mocks.commitDashboardStructure.mock.calls[0]?.[2]
    expect(commit.removedIdentityIds).toEqual(['widget-1'])
    expect(commit.retainedSourceDocuments).toEqual(new Map())
    expect(mocks.runRevocation).toHaveBeenCalledWith(
      {
        sessionIds: ['dashboard-widget:layout-1:widget-1'],
      },
      mocks.drainTargets,
      expect.any(Function),
      { deadlineAt: expect.any(Number) }
    )
    expect(mocks.commitDashboardStructure.mock.calls[0]?.[3]).toBe(admissionReadStore)
    expect(mocks.refreshActiveEntityList).toHaveBeenCalledOnce()
    expect(response.body).toEqual({ success: true })
    expect(mocks.acquireDocument.mock.calls.map(([sessionId]) => sessionId)).toEqual(['layout-1'])
  })

  it('copies the live source widget when splitting a panel', async () => {
    setDashboardDocuments({
      widget: createWidgetDoc('red', { view: { interval: '4h' } }),
    })

    const response = await invokeDashboardEdit({
      mutation: 'structure',
      structure: { type: 'split', panelId: 'panel-1', direction: 'horizontal' },
    })

    expect(response.status).toBe(200)
    const commit = mocks.commitDashboardStructure.mock.calls[0]?.[2]
    expect(commit.retainedSourceDocuments.get('widget-1')).toEqual({
      pairColor: 'red',
      params: { view: { interval: '4h' } },
    })
    expect(mocks.runRevocation).not.toHaveBeenCalled()
    expect(mocks.acquireDocument.mock.calls.map(([sessionId]) => sessionId)).toEqual([
      'layout-1',
      'dashboard-widget:layout-1:widget-1',
    ])
  })

  it('applies a completed resize to the live topology after a split', async () => {
    setDashboardDocuments({ widget: createWidgetDoc() })

    const split = await invokeDashboardEdit({
      mutation: 'structure',
      structure: { type: 'split', panelId: 'panel-1', direction: 'horizontal' },
    })
    expect(split.status).toBe(200)
    const groupId = readDashboardLayoutDocument(documents.get('layout-1')!).layout.id
    mocks.acquireDocument.mockClear()

    const resize = await invokeDashboardEdit({
      mutation: 'structure',
      structure: { type: 'resize', groupId, sizes: [35, 65] },
    })

    expect(resize.status).toBe(200)
    const commit = mocks.commitDashboardStructure.mock.calls[1]?.[2]
    expect(commit).toMatchObject({
      layout: { id: groupId, sizes: [35, 65] },
      createdBindings: [],
      removedIdentityIds: [],
    })
    expect(commit.layout.children).toHaveLength(2)
    expect(mocks.saveDashboard).not.toHaveBeenCalled()
    expect(mocks.acquireDocument.mock.calls.map(([sessionId]) => sessionId)).toEqual(['layout-1'])
  })

  it('keeps live topology unchanged when protected structural persistence fails', async () => {
    setDashboardDocuments({ widget: createWidgetDoc() })
    const before = readDashboardLayoutDocument(documents.get('layout-1')!)
    mocks.commitDashboardStructure.mockRejectedValueOnce(new Error('database offline'))

    const response = await invokeDashboardEdit({
      mutation: 'structure',
      structure: { type: 'replace', panelId: 'panel-1', widgetKey: 'watchlist' },
    })

    expect(response.status).toBe(500)
    expect(readDashboardLayoutDocument(documents.get('layout-1')!)).toEqual(before)
    expect(mocks.runRevocation).toHaveBeenCalledWith(
      { sessionIds: ['dashboard-widget:layout-1:widget-1'] },
      mocks.drainTargets,
      expect.any(Function),
      { deadlineAt: expect.any(Number) }
    )
  })

  it('persists a local parameter edit only through the widget owner', async () => {
    setDashboardDocuments({
      widget: createWidgetDoc('gray', { view: { interval: '15m', candleType: 'candle_solid' } }),
    })
    const current = dashboardProjection()
    const patch = { params: { view: { interval: '1h' } } }
    const expectedReviewBaseStateHash = widgetReviewHash(current, patch)

    const response = await invokeWidgetEdit(patch, expectedReviewBaseStateHash)

    expectDashboardOwnerCommit('widget', 'dashboard-widget:layout-1:widget-1')
    expect(response.body.content.widgets['widget-1'].params.view).toMatchObject({
      interval: '1h',
      candleType: 'candle_solid',
    })
  })

  it('returns structured retryable widget validation and stale-target errors', async () => {
    setDashboardDocuments({ widget: createWidgetDoc() })
    const invalid = await invokeWidgetEdit(
      { params: { view: { pineIndicators: 123 } } },
      'unused-review-hash'
    )
    expect(invalid).toMatchObject({
      status: 422,
      body: {
        code: 'invalid_widget_config',
        retryable: true,
        issues: [{ path: 'params.view.pineIndicators' }],
      },
    })

    const stale = await invokeWidgetEdit({}, 'unused-review-hash', 'missing-panel')
    expect(stale).toMatchObject({
      status: 422,
      body: { code: 'invalid_widget_target', issues: [{ path: 'panelId' }] },
    })
  })

  it('persists a shared parameter edit only through the selected pair owner', async () => {
    const AAPL = listing('AAPL')
    const NVDA = { ...AAPL, listing_id: 'NVDA' }
    setDashboardDocuments({
      widget: createWidgetDoc('red'),
      red: createPairDoc({ listing: AAPL }),
    })
    const current = dashboardProjection({ red: { listing: AAPL } })
    const patch = { colorPair: { listing: NVDA } }
    const expectedReviewBaseStateHash = widgetReviewHash(current, patch)

    const response = await invokeWidgetEdit(patch, expectedReviewBaseStateHash)

    expectDashboardOwnerCommit('colorPair', 'dashboard-color-pair:layout-1:red')
    expect(response.body.content.colorPairs.pairs[0].listing.listing_id).toBe('NVDA')
  })

  it('commits mixed widget and color-pair edits atomically before updating either live owner', async () => {
    const widgetDoc = createWidgetDoc('red', { view: { interval: '15m' } })
    const pairDoc = createPairDoc({ listing: listing('AAPL') })
    setDashboardDocuments({ widget: widgetDoc, red: pairDoc })
    const current = dashboardProjection({ red: { listing: listing('AAPL') } })
    const patch = {
      params: { view: { interval: '1h' } },
      colorPair: { listing: listing('NVDA') },
    }
    const expectedReviewBaseStateHash = widgetReviewHash(current, patch)
    const beforeWidget = readDashboardWidgetDocument(widgetDoc, 'data_chart')
    const beforePair = readDashboardColorPairDocument(pairDoc)
    mocks.saveDashboard.mockRejectedValueOnce(new Error('database offline'))

    const response = await invokeWidgetEdit(patch, expectedReviewBaseStateHash)

    expect(response).toMatchObject({
      status: 500,
      body: { error: 'Failed to apply dashboard edit' },
    })
    expect(mocks.saveDashboard).toHaveBeenCalledOnce()
    expect(readDashboardWidgetDocument(widgetDoc, 'data_chart')).toEqual(beforeWidget)
    expect(readDashboardColorPairDocument(pairDoc)).toEqual(beforePair)
    expect(mocks.persistStaged).toHaveBeenCalledOnce()
  })

  it('validates the accepted widget review inside the widget mutation queue', async () => {
    const widgetDoc = createWidgetDoc('gray', { view: { interval: '15m' } })
    setDashboardDocuments({ widget: widgetDoc })
    const reviewed = dashboardProjection()
    const patch = { params: { view: { interval: '1h' } } }
    const expectedReviewBaseStateHash = widgetReviewHash(reviewed, patch)
    let injected = false
    const acquire = mocks.acquireDocument.getMockImplementation()!
    mocks.acquireDocument.mockImplementation((...args: Parameters<typeof acquire>) => {
      if (args[0] === 'dashboard-widget:layout-1:widget-1' && !injected) {
        injected = true
        const before = readDashboardWidgetDocument(widgetDoc, 'data_chart')
        applyDashboardWidgetDocumentDelta(widgetDoc, 'data_chart', before, {
          pairColor: 'gray',
          params: { view: { interval: '30m' } },
        })
      }
      return acquire(...args)
    })

    const response = await invokeWidgetEdit(patch, expectedReviewBaseStateHash)

    expect(response).toMatchObject({
      status: 409,
      body: { code: 'stale_server_tool_review' },
    })
    expect(mocks.saveDashboard).not.toHaveBeenCalled()
  })

  it('commits credential preserve, replace, and delete semantics by stable array id', async () => {
    const reviewedWidget = {
      pairColor: 'gray' as const,
      params: {
        view: {
          pineIndicators: [
            {
              id: 'indicator-a',
              inputs: { apiKey: 'reviewed-a', apiSecret: 'reviewed-secret-a' },
            },
            { id: 'indicator-b', inputs: { apiKey: 'reviewed-b' } },
          ],
        },
      },
    }
    const liveWidget = createWidgetDoc('gray', {
      view: {
        pineIndicators: [
          {
            id: 'indicator-a',
            inputs: { apiKey: 'reviewed-a', apiSecret: 'reviewed-secret-a' },
          },
          { id: 'indicator-b', inputs: { apiKey: 'latest-b' } },
        ],
      },
    })
    setDashboardDocuments({ widget: liveWidget })
    const reviewed = dashboardProjection({ widget: reviewedWidget })
    const patch = {
      params: {
        view: {
          pineIndicators: [
            { id: 'indicator-b', inputs: { apiKey: '[redacted]' } },
            { id: 'indicator-a', inputs: { apiKey: 'replacement-a' } },
          ],
        },
      },
    }
    const expectedReviewBaseStateHash = widgetReviewHash(reviewed, patch)
    let savedWidget: ReturnType<typeof readDashboardWidgetDocument> | undefined
    mocks.saveDashboard.mockImplementationOnce(async (_scope, parts) => {
      savedWidget = readDashboardWidgetDocument(parts.widget.doc, 'data_chart')
      return { widget: savedWidget }
    })

    const response = await invokeWidgetEdit(patch, expectedReviewBaseStateHash)

    expect(response.status).toBe(200)
    expect(response.body.content.widgets['widget-1'].pairColor).toBe('gray')
    expect(response.body.content.widgets['widget-1'].params.view.pineIndicators).toEqual([
      { id: 'indicator-b', inputs: { apiKey: '[redacted]' } },
      { id: 'indicator-a', inputs: { apiKey: '[redacted]' } },
    ])
    expect(response.body.content.colorPairs).toEqual({ pairs: [] })
    expect(JSON.parse(mocks.saveDashboard.mock.calls[0]?.[2].serializeResult())).toEqual(
      response.body.content
    )
    expect(savedWidget?.params?.view).toEqual({
      pineIndicators: [
        { id: 'indicator-b', inputs: { apiKey: 'latest-b' } },
        { id: 'indicator-a', inputs: { apiKey: 'replacement-a' } },
      ],
    })
  })

  it('delegates idempotent target drains and leaves removed lease routes absent', async () => {
    const drained = await invoke('POST', '/internal/yjs/session-drains', {
      sessionIds: ['layout-1', 'dashboard-widget:layout-1:widget-1'],
      workspaceIds: ['workspace-1'],
    })
    expect(drained).toEqual({ status: 200, body: { success: true } })
    expect(mocks.drainTargets).toHaveBeenCalledWith({
      sessionIds: ['layout-1', 'dashboard-widget:layout-1:widget-1'],
      workspaceIds: ['workspace-1'],
    })

    const invalid = await invoke('POST', '/internal/yjs/session-drains', {
      sessionIds: 'bad',
    })
    expect(invalid.status).toBe(400)

    const committed = await invoke('POST', '/internal/yjs/session-drains/lease-1/commit')
    expect(committed.status).toBe(404)

    const aborted = await invoke('DELETE', '/internal/yjs/session-drains/lease-2')
    expect(aborted.status).toBe(404)
  })
})
