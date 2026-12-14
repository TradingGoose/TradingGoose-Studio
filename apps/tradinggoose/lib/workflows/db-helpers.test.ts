/** @vitest-environment node */
import {
  member,
  workflowBlocks as mockWorkflowBlocks,
  workflowDeploymentVersion as mockWorkflowDeploymentVersion,
  workflowEdges as mockWorkflowEdges,
  workflowSubflows as mockWorkflowSubflows,
  workflow as mockWorkflowTable,
  permissions,
  workspace,
} from '@tradinggoose/db/schema'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { buildInitialSubBlockStates } from '@/lib/workflows/subblock-values'
import {
  readWorkflowBlocks,
  readWorkflowSnapshot,
  setVariables,
  setWorkflowState,
} from '@/lib/yjs/workflow-session'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { AgentBlock } from '@/blocks/blocks/agent'
import { LoopBlock } from '@/blocks/blocks/loop'
import { getBlock } from '@/blocks/registry'
import type { BlockState, WorkflowState } from '@/stores/workflows/workflow/types'

const mockDb = {
  select: vi.fn(),
  insert: vi.fn(),
  delete: vi.fn(),
  update: vi.fn(),
  transaction: vi.fn(),
}

vi.doMock('@tradinggoose/db', () => ({
  db: mockDb,
  workflow: mockWorkflowTable,
  workspace,
  workflowBlocks: mockWorkflowBlocks,
  workflowEdges: mockWorkflowEdges,
  workflowSubflows: mockWorkflowSubflows,
  workflowDeploymentVersion: mockWorkflowDeploymentVersion,
}))

vi.doMock('drizzle-orm', () => ({
  eq: vi.fn((field, value) => ({ field, value, type: 'eq' })),
  and: vi.fn((...conditions) => ({ type: 'and', conditions })),
  desc: vi.fn((field) => ({ field, type: 'desc' })),
  inArray: vi.fn((field, values) => ({ field, values, type: 'inArray' })),
  ne: vi.fn((field, value) => ({ field, value, type: 'ne' })),
  sql: Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
      text: String.raw({ raw: strings }, ...values.map(String)),
      values,
      type: 'sql',
    })),
    { raw: vi.fn((value: string) => ({ text: value, values: [], type: 'sql.raw' })) }
  ),
}))

vi.doMock('@/lib/logs/console/logger', () => ({
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  })),
}))

const mockDeploymentKey = vi.fn()
vi.doMock('@/lib/api-key/service', () => ({ resolveApiKeyForDeployment: mockDeploymentKey }))
const mockReconcilePublishedChatsForDeploymentTx = vi.fn()
const mockReadBootstrappedReviewTargetSnapshot = vi.fn()
const mockRefreshEntityListSession = vi.fn()
const mockBeginRealtimeMutation = vi.fn()

vi.doMock('@/lib/yjs/server/mutation-idempotency', () => ({
  beginRealtimeMutationTransaction: mockBeginRealtimeMutation,
}))

vi.doMock('@/lib/yjs/server/bootstrap-review-target', () => ({
  readBootstrappedReviewTargetSnapshot: mockReadBootstrappedReviewTargetSnapshot,
}))

vi.doMock('@/lib/yjs/server/snapshot-bridge', () => ({
  refreshEntityListSession: mockRefreshEntityListSession,
}))

vi.doMock('@/lib/chat/published-deployment', () => ({
  reconcilePublishedChatsForDeploymentTx: mockReconcilePublishedChatsForDeploymentTx,
}))

const mockWorkflowId = 'test-workflow-123'

function buildWorkflowSnapshotResponse(update: Uint8Array) {
  return {
    snapshotBase64: Buffer.from(update).toString('base64'),
    descriptor: {
      workspaceId: null,
      entityKind: 'workflow' as const,
      entityId: mockWorkflowId,
      draftSessionId: null,
      reviewSessionId: null,
      yjsSessionId: mockWorkflowId,
    },
  }
}

function buildWorkflowSnapshotResponseFromState(
  workflowState: Parameters<typeof setWorkflowState>[1],
  variables: Record<string, any> = {}
) {
  const doc = new Y.Doc()
  try {
    setWorkflowState(doc, workflowState, 'test')
    setVariables(doc, variables, 'test')
    return buildWorkflowSnapshotResponse(Y.encodeStateAsUpdate(doc))
  } finally {
    doc.destroy()
  }
}

const mockBlocksFromDb = [
  {
    id: 'block-1',
    workflowId: mockWorkflowId,
    type: 'input_trigger',
    name: 'Trigger Block',
    positionX: 100,
    positionY: 100,
    enabled: true,
    horizontalHandles: true,
    isWide: false,
    advancedMode: false,
    triggerMode: false,
    height: 150,
    subBlocks: { input: { id: 'input', type: 'short-input' as const, value: 'test' } },
    outputs: { result: { type: 'string' } },
    data: { parentId: null, extent: null, width: 350 },
    parentId: null,
    extent: null,
  },
  {
    id: 'block-2',
    workflowId: mockWorkflowId,
    type: 'api',
    name: 'API Block',
    positionX: 300,
    positionY: 100,
    enabled: true,
    horizontalHandles: true,
    isWide: true,
    height: 200,
    subBlocks: {},
    outputs: {},
    data: { parentId: 'loop-1', extent: 'parent' },
    parentId: 'loop-1',
    extent: 'parent',
  },
]

const mockEdgesFromDb = [
  {
    id: 'edge-1',
    workflowId: mockWorkflowId,
    sourceBlockId: 'block-1',
    targetBlockId: 'block-2',
    sourceHandle: 'output',
    targetHandle: 'input',
  },
]

const mockSubflowsFromDb = [
  {
    id: 'loop-1',
    workflowId: mockWorkflowId,
    type: 'loop',
    config: {
      id: 'loop-1',
      nodes: ['block-2'],
      iterations: 5,
      loopType: 'for',
    },
  },
  {
    id: 'parallel-1',
    workflowId: mockWorkflowId,
    type: 'parallel',
    config: {
      id: 'parallel-1',
      nodes: ['block-3'],
      distribution: ['item1', 'item2'],
    },
  },
]

const mockWorkflowState: WorkflowState = {
  blocks: {
    'block-1': {
      id: 'block-1',
      type: 'input_trigger',
      name: 'Start Block',
      position: { x: 100, y: 100 },
      subBlocks: { input: { id: 'input', type: 'short-input' as const, value: 'test' } },
      outputs: { result: { type: 'string' } },
      enabled: true,
      horizontalHandles: true,
      isWide: false,
      height: 150,
      data: { width: 350 },
    },
    'block-2': {
      id: 'block-2',
      type: 'api',
      name: 'API Block',
      position: { x: 300, y: 100 },
      subBlocks: {},
      outputs: {},
      enabled: true,
      horizontalHandles: true,
      isWide: true,
      height: 200,
      data: { parentId: 'loop-1', extent: 'parent' },
    },
    'loop-1': {
      id: 'loop-1',
      type: 'loop',
      name: 'Loop',
      position: { x: 0, y: 0 },
      subBlocks: buildInitialSubBlockStates(LoopBlock.subBlocks) as BlockState['subBlocks'],
      outputs: {},
      enabled: true,
    },
  },
  edges: [
    {
      id: 'edge-1',
      source: 'block-1',
      target: 'block-2',
      sourceHandle: 'output',
      targetHandle: 'input',
    },
  ],
  loops: {
    'loop-1': {
      id: 'loop-1',
      nodes: ['block-2'],
      iterations: 5,
      loopType: 'for',
    },
  },
  parallels: {
    'parallel-1': {
      id: 'parallel-1',
      nodes: ['block-3'],
      distribution: ['item1', 'item2'],
    },
  },
  lastSaved: Date.now(),
  isDeployed: false,
  deploymentStatuses: {},
}

const createMockTx = (
  overrides: Partial<Record<'delete' | 'execute' | 'insert' | 'update', any>> = {}
) => ({
  execute: overrides.execute ?? vi.fn().mockResolvedValue([]),
  update:
    overrides.update ??
    vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }),
  delete:
    overrides.delete ??
    vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([]),
    }),
  insert:
    overrides.insert ??
    vi.fn().mockReturnValue({
      values: vi.fn().mockResolvedValue([]),
    }),
})

const mockNoConflictingBlockIds = () => {
  mockDb.select.mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([]),
    }),
  })
}

function mockNormalizedRows(
  blocks: unknown[] = [],
  edges: unknown[] = [],
  subflows: unknown[] = []
) {
  const rows = new Map<unknown, unknown[]>([
    [mockWorkflowBlocks, blocks],
    [mockWorkflowEdges, edges],
    [mockWorkflowSubflows, subflows],
  ])
  mockDb.select.mockImplementation(() => ({
    from: (table: unknown) => ({ where: async () => rows.get(table) ?? [] }),
  }))
}

describe('Database Helpers', () => {
  let dbHelpers: typeof import('@/lib/workflows/db-helpers')

  beforeAll(async () => {
    dbHelpers = await import('@/lib/workflows/db-helpers')
  }, 30000)

  beforeEach(() => {
    vi.clearAllMocks()
    mockReconcilePublishedChatsForDeploymentTx.mockResolvedValue(undefined)
    mockRefreshEntityListSession.mockResolvedValue(undefined)
    mockDb.select.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    })
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  describe('refreshWorkflowListForWorkflow', () => {
    it('refreshes the workflow list for the owning workspace', async () => {
      mockDb.select.mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ workspaceId: 'workspace-1' }]),
          }),
        }),
      })

      await dbHelpers.refreshWorkflowListForWorkflow('workflow-1')

      expect(mockRefreshEntityListSession).toHaveBeenCalledWith('workflow', 'workspace-1')
    })

    it('does not reject when the workspace lookup fails', async () => {
      mockDb.select.mockImplementationOnce(() => {
        throw new Error('database unavailable')
      })

      await expect(dbHelpers.refreshWorkflowListForWorkflow('workflow-1')).resolves.toBeUndefined()
      expect(mockRefreshEntityListSession).not.toHaveBeenCalled()
    })
  })

  describe('loadWorkflowFromNormalizedTables', () => {
    it('should successfully load workflow data from normalized tables', async () => {
      vi.clearAllMocks()

      mockNormalizedRows(mockBlocksFromDb, mockEdgesFromDb, mockSubflowsFromDb)

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)
      expect(result).toBeDefined()
      expect(result?.isFromNormalizedTables).toBe(true)
      expect(result?.blocks).toBeDefined()
      expect(result?.edges).toBeDefined()
      expect(result?.loops).toBeDefined()
      expect(result?.parallels).toBeDefined()

      expect(result?.blocks['block-1']).toEqual({
        id: 'block-1',
        type: 'input_trigger',
        name: 'Trigger Block',
        position: { x: 100, y: 100 },
        enabled: true,
        horizontalHandles: true,
        isWide: false,
        locked: false,
        height: 150,
        subBlocks: { input: { id: 'input', type: 'short-input' as const, value: 'test' } },
        outputs: { result: { type: 'string' } },
        data: { parentId: null, extent: null, width: 350 },
        advancedMode: false,
        layout: {},
        triggerMode: false,
      })

      expect(result?.edges[0]).toEqual({
        id: 'edge-1',
        source: 'block-1',
        target: 'block-2',
        sourceHandle: 'output',
        targetHandle: 'input',
        type: 'default',
        data: {},
      })

      expect(result?.loops['loop-1']).toEqual({
        id: 'loop-1',
        nodes: ['block-2'],
        iterations: 5,
        loopType: 'for',
        forEachItems: '',
      })

      expect(result?.parallels['parallel-1']).toEqual({
        id: 'parallel-1',
        nodes: ['block-3'],
        count: 2,
        distribution: ['item1', 'item2'],
        parallelType: 'count',
      })
    })

    it('should load an empty workflow state when no normalized rows are found', async () => {
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      })

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)

      expect(result).toEqual({
        blocks: {},
        edges: [],
        loops: {},
        parallels: {},
        isFromNormalizedTables: true,
      })
    })

    it('should handle unknown subflow types gracefully', async () => {
      const subflowsWithUnknownType = [
        {
          id: 'unknown-1',
          workflowId: mockWorkflowId,
          type: 'unknown-type',
          config: { id: 'unknown-1' },
        },
      ]

      mockNormalizedRows(mockBlocksFromDb, mockEdgesFromDb, subflowsWithUnknownType)

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)

      expect(result).toBeDefined()
      expect(result?.loops).toEqual({})
      expect(result?.parallels).toEqual({})
      expect(result?.blocks).toBeDefined()
      expect(result?.edges).toBeDefined()
    })

    it('should handle malformed database responses', async () => {
      const malformedBlocks = [
        {
          id: 'block-1',
          workflowId: mockWorkflowId,
          type: null,
          name: null,
          positionX: 0,
          positionY: 0,
          enabled: true,
          horizontalHandles: true,
          isWide: false,
          height: 0,
          subBlocks: {},
          outputs: {},
          data: {},
          parentId: null,
          extent: null,
        },
      ]

      mockNormalizedRows(malformedBlocks)

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)

      expect(result).toBeDefined()
      expect(result?.blocks['block-1']).toBeDefined()
      expect(result?.blocks['block-1'].type).toBeNull()
      expect(result?.blocks['block-1'].name).toBeNull()
    })

    it.each([
      ['Database connection failed', undefined],
      ['Connection refused', 'ECONNREFUSED'],
    ])('propagates database read failure %s', async (message, code) => {
      const error = Object.assign(new Error(message), { code })
      mockDb.select.mockReturnValue({ from: () => ({ where: () => Promise.reject(error) }) })
      await expect(dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)).rejects.toBe(error)
    })
  })

  describe('saveWorkflowToNormalizedTables', () => {
    it('commits a workflow mutation receipt with its normalized writes', async () => {
      const events: string[] = []
      const tx = createMockTx({ execute: vi.fn(async () => void events.push('write')) })
      const mutation = {
        requestId: crypto.randomUUID(),
        fingerprint: 'bound',
        deadlineAt: Date.now() + 35_000,
      }
      mockBeginRealtimeMutation.mockImplementation(async (store, bound, maximumMs) => {
        expect(store).toBe(tx)
        expect(bound).toMatchObject(mutation)
        expect(maximumMs).toBe(30_000)
        expect(tx.execute).not.toHaveBeenCalled()
        events.push('claim')
        return async (result: unknown) => {
          expect(tx.update).toHaveBeenCalledOnce()
          expect(bound.serializeResult(result)).toBe('{"success":true}')
          events.push('receipt')
          return result
        }
      })
      mockDb.transaction.mockImplementation(async (run) => {
        const result = await run(tx)
        events.push('commit')
        return result
      })
      const doc = new Y.Doc()
      setWorkflowState(doc, mockWorkflowState)
      try {
        await dbHelpers.saveWorkflowYjsDocToDb(mockWorkflowId, doc, mutation)
        expect(events).toEqual(['claim', 'write', 'receipt', 'commit'])
        expect(mockBeginRealtimeMutation).toHaveBeenCalledOnce()
      } finally {
        doc.destroy()
      }
    })

    it.each([
      ['claim', 425],
      ['claim', 409],
      ['write', 500],
      ['receipt', 500],
    ])('rolls back a failed %s mutation (%s) without publishing Yjs', async (phase, status) => {
      const error = Object.assign(new Error('Mutation did not commit'), { status })
      const tx = createMockTx()
      const complete = vi.fn(async () => {
        if (phase === 'receipt') throw error
      })
      mockBeginRealtimeMutation.mockImplementation(async () => {
        if (phase === 'claim') throw error
        return complete
      })
      if (phase === 'write') tx.execute.mockRejectedValueOnce(error)
      const committed = vi.fn()
      const rolledBack = vi.fn()
      mockDb.transaction.mockImplementation(async (run) => {
        try {
          const result = await run(tx)
          committed()
          return result
        } catch (error) {
          rolledBack()
          throw error
        }
      })
      const doc = new Y.Doc()
      setWorkflowState(doc, mockWorkflowState)
      const before = readWorkflowSnapshot(doc)
      try {
        await expect(
          dbHelpers.saveWorkflowYjsDocToDb(mockWorkflowId, doc, {
            requestId: crypto.randomUUID(),
            fingerprint: 'bound',
            deadlineAt: Date.now() + 35_000,
          })
        ).rejects.toBe(error)
        expect(rolledBack).toHaveBeenCalledOnce()
        expect(committed).not.toHaveBeenCalled()
        expect(readWorkflowSnapshot(doc)).toEqual(before)
        if (phase === 'claim') expect(tx.execute).not.toHaveBeenCalled()
        expect(complete).toHaveBeenCalledTimes(phase === 'receipt' ? 1 : 0)
      } finally {
        doc.destroy()
      }
    })

    beforeEach(() => {
      mockNoConflictingBlockIds()
    })

    it('should successfully save workflow data to normalized tables', async () => {
      const variables = {
        'var-1': { id: 'var-1', workflowId: mockWorkflowId, name: 'risk', value: '1' },
      }
      let capturedWorkflowUpdate: Record<string, unknown> | undefined
      const mockTransaction = vi.fn().mockImplementation(async (callback) =>
        callback(
          createMockTx({
            update: vi.fn((table) => ({
              set: vi.fn((data: Record<string, unknown>) => ({
                where: vi.fn().mockImplementation(async () => {
                  if (table === mockWorkflowTable) capturedWorkflowUpdate = data
                  return []
                }),
              })),
            })),
          })
        )
      )

      mockDb.transaction = mockTransaction

      const result = await dbHelpers.saveWorkflowToNormalizedTables(mockWorkflowId, {
        ...mockWorkflowState,
        variables,
      })

      expect(result.success).toBe(true)
      expect(result.normalizedState).toEqual(mockWorkflowState)
      expect(capturedWorkflowUpdate).toEqual(expect.objectContaining({ variables }))

      expect(mockTransaction).toHaveBeenCalledTimes(1)
      expect(mockBeginRealtimeMutation).not.toHaveBeenCalled()
    })

    it('should handle empty workflow state gracefully', async () => {
      const emptyWorkflowState: WorkflowState = {
        blocks: {},
        edges: [],
        loops: {},
        parallels: {},
        lastSaved: Date.now(),
        isDeployed: false,
        deploymentStatuses: {},
      }

      const mockTransaction = vi
        .fn()
        .mockImplementation(async (callback) => callback(createMockTx()))

      mockDb.transaction = mockTransaction

      const result = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        emptyWorkflowState
      )

      expect(result.success).toBe(true)
    })

    it.each([
      ['Transaction failed', undefined],
      ['Unique constraint violation', '23505'],
    ])('reports transaction failure %s', async (message, code) => {
      mockDb.transaction.mockRejectedValue(Object.assign(new Error(message), { code }))
      const result = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        mockWorkflowState
      )
      expect(result).toMatchObject({ success: false, error: message })
    })

    it('should properly format block data for database insertion', async () => {
      let capturedBlockInserts: any[] = []
      let capturedEdgeInserts: any[] = []
      let capturedSubflowInserts: any[] = []

      const mockTransaction = vi.fn().mockImplementation(async (callback) => {
        const tx = createMockTx({
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation((data) => {
              if (data.length > 0) {
                if (data[0].positionX !== undefined) {
                  capturedBlockInserts = data
                } else if (data[0].sourceBlockId !== undefined) {
                  capturedEdgeInserts = data
                } else if (data[0].type === 'loop' || data[0].type === 'parallel') {
                  capturedSubflowInserts = data
                }
              }
              return Promise.resolve([])
            }),
          }),
        })
        return await callback(tx)
      })

      mockDb.transaction = mockTransaction

      await dbHelpers.saveWorkflowToNormalizedTables(mockWorkflowId, mockWorkflowState)

      expect(capturedBlockInserts).toHaveLength(3)
      expect(capturedBlockInserts[0]).toMatchObject({
        id: 'block-1',
        workflowId: mockWorkflowId,
        type: 'input_trigger',
        name: 'Start Block',
        positionX: '100',
        positionY: '100',
        enabled: true,
        horizontalHandles: true,
        isWide: false,
        height: '150',
        advancedMode: false,
        triggerMode: false,
        data: {
          width: 350,
        },
        layout: {},
      })

      expect(capturedEdgeInserts).toHaveLength(1)
      expect(capturedEdgeInserts[0]).toMatchObject({
        id: 'edge-1',
        workflowId: mockWorkflowId,
        sourceBlockId: 'block-1',
        targetBlockId: 'block-2',
        sourceHandle: 'output',
        targetHandle: 'input',
      })

      expect(capturedSubflowInserts).toHaveLength(2)
      expect(capturedSubflowInserts[0]).toMatchObject({
        id: 'loop-1',
        workflowId: mockWorkflowId,
        type: 'loop',
      })
    })

    it('saves sanitized Agent tools from a frozen snapshot without mutating the source', async () => {
      vi.mocked(getBlock).mockReturnValue(AgentBlock)
      let capturedBlockInserts: any[] = []
      const workflowState = {
        blocks: {
          agent: {
            id: 'agent',
            type: 'agent',
            name: 'Agent',
            position: { x: 0, y: 0 },
            subBlocks: {
              model: { id: 'model', type: 'combobox', value: 'google/gemini-2.5-flash' },
              reasoningEffort: { id: 'reasoningEffort', type: 'combobox', value: 'high' },
              temperature: { id: 'temperature', type: 'short-input', value: 0 },
              tools: {
                id: 'tools',
                type: 'tool-input',
                value: [
                  {
                    instanceId: 'tool-1',
                    type: 'custom-tool',
                    title: 'Valid tool',
                    toolId: 'custom_valid-tool',
                    usageControl: 'auto',
                    schema: {
                      function: {
                        parameters: { type: 'object', properties: {} },
                      },
                    },
                  },
                  { type: 'custom-tool', title: 'Invalid tool', toolId: 'not-custom' },
                ],
              },
            },
            outputs: {},
            enabled: true,
          },
        },
        edges: [],
        loops: {},
        parallels: {},
        lastSaved: Date.now(),
      } as unknown as WorkflowState

      mockDb.transaction = vi.fn().mockImplementation(async (callback) => {
        const tx = createMockTx({
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation((data) => {
              if (Array.isArray(data) && data[0]?.positionX !== undefined) {
                capturedBlockInserts = data
              }
              return Promise.resolve([])
            }),
          }),
        })
        return callback(tx)
      })

      const doc = new Y.Doc()
      Object.freeze(workflowState.blocks.agent.subBlocks.tools)
      setWorkflowState(doc, workflowState)
      await dbHelpers.saveWorkflowYjsDocToDb(mockWorkflowId, doc)
      const fields = capturedBlockInserts[0].subBlocks

      expect(workflowState.blocks.agent.subBlocks.tools.value).toHaveLength(2)
      expect(Object.keys(fields).sort()).toEqual(['model', 'reasoningEffort', 'tools'])
      expect(fields.reasoningEffort.value).toBe('high')
      expect(fields.tools.value).toEqual([
        {
          instanceId: 'tool-1',
          type: 'custom-tool',
          title: 'Valid tool',
          toolId: 'custom_valid-tool',
          usageControl: 'auto',
          schema: { function: { parameters: { type: 'object', properties: {} } } },
        },
      ])
      const { toolDefaults, ...tools } = fields.tools
      expect(toolDefaults).toEqual({ 'tool-1': ['usageControl'] })
      expect(readWorkflowSnapshot(doc).blocks.agent.subBlocks).toEqual({ ...fields, tools })
      expect(readWorkflowBlocks(doc).agent.subBlocks.tools).toEqual(tools)
      doc.destroy()
    })

    it.each(['other workflow', 'same payload'])(
      'replaces conflicting edge identities from %s',
      async (source) => {
        let capturedEdges: any[] = []
        mockNormalizedRows([], source === 'other workflow' ? [{ id: 'edge-1' }] : [])
        mockDb.transaction.mockImplementation((write) =>
          write(
            createMockTx({
              insert: vi.fn((table) => ({
                values: async (rows: any[]) => {
                  if (table === mockWorkflowEdges) capturedEdges = rows
                  return []
                },
              })),
            })
          )
        )
        const edges =
          source === 'other workflow'
            ? mockWorkflowState.edges
            : [
                { ...mockWorkflowState.edges[0], id: 'edge-duplicate' },
                {
                  id: 'edge-duplicate',
                  source: 'block-2',
                  target: 'block-1',
                  sourceHandle: 'output',
                  targetHandle: 'input',
                },
              ]
        const result = await dbHelpers.saveWorkflowToNormalizedTables(mockWorkflowId, {
          ...mockWorkflowState,
          edges,
        })
        expect(result.success).toBe(true)
        const normalized = result.normalizedState!.edges
        expect(normalized).toHaveLength(edges.length)
        expect(new Set(normalized.map((edge) => edge.id)).size).toBe(edges.length)
        if (source === 'other workflow') expect(normalized[0].id).not.toBe('edge-1')
        else {
          expect(normalized[0].id).toBe('edge-duplicate')
          expect(normalized[1].id).not.toBe('edge-duplicate')
        }
        expect(normalized.map(({ id: _id, ...edge }) => edge)).toEqual(
          edges.map(({ id: _id, ...edge }) => edge)
        )
        expect(capturedEdges.map((edge) => edge.id)).toEqual(normalized.map((edge) => edge.id))
      }
    )
  })

  describe('error handling and edge cases', () => {
    beforeEach(() => {
      mockNoConflictingBlockIds()
    })

    it('should handle very large workflow data', async () => {
      const largeWorkflowState: WorkflowState = {
        blocks: {},
        edges: [],
        loops: {},
        parallels: {},
        lastSaved: Date.now(),
        isDeployed: false,
        deploymentStatuses: {},
      }

      for (let i = 0; i < 1000; i++) {
        largeWorkflowState.blocks[`block-${i}`] = {
          id: `block-${i}`,
          type: 'api',
          name: `Block ${i}`,
          position: { x: i * 100, y: i * 100 },
          subBlocks: {},
          outputs: {},
          enabled: true,
        }
      }

      for (let i = 0; i < 999; i++) {
        largeWorkflowState.edges.push({
          id: `edge-${i}`,
          source: `block-${i}`,
          target: `block-${i + 1}`,
        })
      }

      const mockTransaction = vi
        .fn()
        .mockImplementation(async (callback) => callback(createMockTx()))

      mockDb.transaction = mockTransaction

      const result = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        largeWorkflowState
      )

      expect(result.success).toBe(true)
    })
  })

  describe('deployWorkflow', () => {
    const lock = vi.fn()
    const membership = vi.fn()
    const team = {
      id: 'space',
      ownerId: 'deployer-1',
      billingOwnerType: 'organization',
      billingOwnerOrganizationId: 'team',
    }
    const select = () => ({
      from: (table: unknown) => ({
        where: () => {
          if (table === workspace) return { for: lock, limit: () => [team] }
          if (table === member) return { limit: membership }
          if (table === permissions) return []
          if (table === mockWorkflowTable) return [{ workspaceId: 'space' }]
          return [{ maxVersion: 2 }]
        },
      }),
    })
    beforeEach(() => {
      lock.mockResolvedValue([{ id: 'space' }])
    })

    it.each(['deploy', 'activate'])(
      'distinguishes late key rejection from %s errors',
      async (route) => {
        vi.doMock('@/lib/workflows/utils', () => ({
          validateWorkflowPermissions: async () => ({
            session: { user: { id: 'deployer-1' } },
            workflow: { workspaceId: 'space', pinnedApiKeyId: 'key' },
          }),
        }))
        vi.doMock('@/app/api/monitors/reconcile', () => ({ notifyMonitorsReconcile: vi.fn() }))
        vi.doMock('@/app/api/monitors/shared', () => ({
          pauseMonitorsMissingDeployedTrigger: vi.fn(),
        }))
        const { POST } = await (route === 'deploy'
          ? import('@/app/api/workflows/[id]/deploy/route')
          : import('@/app/api/workflows/[id]/deployments/[version]/activate/route'))
        const request = jsonRoute({ POST }, { id: mockWorkflowId, version: '1' })
        const tx = { select, update: vi.fn(), insert: vi.fn() }
        mockDb.transaction.mockImplementation((write) => write(tx))
        mockReadBootstrappedReviewTargetSnapshot.mockResolvedValue(
          buildWorkflowSnapshotResponseFromState(mockWorkflowState)
        )
        membership.mockResolvedValue([{ role: 'admin' }])
        mockDeploymentKey.mockResolvedValueOnce({ id: 'key' }).mockResolvedValueOnce(null)
        const refused = await request('POST', 400)
        expect(refused.error).toBe('Select a valid API key before deploying.')
        if (route === 'deploy') expect(refused.needsApiKey).toBe(true)
        expect(mockDeploymentKey).toHaveBeenLastCalledWith('key', 'deployer-1', 'space', tx)
        mockDeploymentKey
          .mockResolvedValueOnce({ id: 'key' })
          .mockRejectedValueOnce(new Error('db offline'))
        expect((await request('POST', 500)).error).toBe('db offline')
        expect(tx.update).not.toHaveBeenCalled()
        expect(tx.insert).not.toHaveBeenCalled()
      }
    )

    it.each(['actor denied', 'allowed'])(
      'checks the actor and pinned key under the workspace lock (%s)',
      async (access) => {
        membership.mockResolvedValue(access === 'actor denied' ? [] : [{ role: 'owner' }])
        mockDeploymentKey.mockResolvedValue({ id: 'key' })
        const savedVariables = {
          'var-db': {
            id: 'var-db',
            name: 'Persisted variable',
            type: 'plain',
            value: 'latest',
          },
        }
        const currentState = {
          blocks: {
            'block-1': {
              id: 'block-1',
              type: 'input_trigger',
              name: 'Trigger Block',
              position: { x: 100, y: 100 },
              subBlocks: {},
              outputs: {},
              enabled: true,
            },
            'block-2': { ...mockWorkflowState.blocks['block-2'], data: {} },
          },
          edges: [{ id: 'edge-1', source: 'block-1', target: 'block-2' }],
          loops: {},
          parallels: {},
          lastSaved: '2026-04-06T00:00:00.000Z',
          isDeployed: false,
        }

        mockReadBootstrappedReviewTargetSnapshot.mockResolvedValue(
          buildWorkflowSnapshotResponseFromState(currentState, savedVariables)
        )
        const updateCalls: Array<{ table: unknown; data: Record<string, unknown> }> = []
        const insertCalls: Array<{ table: unknown; data: Record<string, unknown> }> = []
        const tx = {
          select,
          update: vi.fn((table) => ({
            set: vi.fn((data: Record<string, unknown>) => ({
              where: vi.fn().mockImplementation(async () => {
                updateCalls.push({ table, data })
                return []
              }),
            })),
          })),
          insert: vi.fn((table) => ({
            values: vi.fn().mockImplementation(async (data: Record<string, unknown>) => {
              insertCalls.push({ table, data })
              return []
            }),
          })),
        }

        mockDb.transaction.mockImplementation((callback) => callback(tx))
        const result = await dbHelpers.deployWorkflow({
          workflowId: mockWorkflowId,
          deployedBy: 'deployer-1',
          pinnedApiKeyId: 'key',
          workflowOwnerId: 'owner-1',
        })
        expect(lock).toHaveBeenCalledExactlyOnceWith('no key update')
        expect(lock).toHaveBeenCalledBefore(membership)
        expect(membership).toHaveBeenCalledOnce()
        if (access === 'actor denied') {
          expect(mockDeploymentKey).not.toHaveBeenCalled()
        } else {
          expect(membership).toHaveBeenCalledBefore(mockDeploymentKey)
          expect(mockDeploymentKey).toHaveBeenCalledExactlyOnceWith(
            'key',
            'deployer-1',
            'space',
            tx
          )
        }
        if (access !== 'allowed') {
          expect(result.success).toBe(false)
          expect(tx.insert).not.toHaveBeenCalled()
          expect(tx.update).not.toHaveBeenCalled()
          expect(mockReconcilePublishedChatsForDeploymentTx).not.toHaveBeenCalled()
          return
        }
        expect(result.success).toBe(true)
        expect(mockReadBootstrappedReviewTargetSnapshot).toHaveBeenCalled()
        expect(result.currentState).toMatchObject({
          blocks: expect.objectContaining({
            'block-1': expect.objectContaining({ id: 'block-1' }),
          }),
          edges: expect.arrayContaining([expect.objectContaining({ id: 'edge-1' })]),
          variables: savedVariables,
        })

        const deploymentInsert = insertCalls.find(
          (call) => call.table === mockWorkflowDeploymentVersion
        )
        expect(deploymentInsert?.data.state).toMatchObject({
          blocks: expect.objectContaining({
            'block-1': expect.objectContaining({ id: 'block-1' }),
          }),
          variables: savedVariables,
        })
        expect(deploymentInsert?.data.state).not.toHaveProperty('source')

        const workflowUpdate = updateCalls.find((call) => call.table === mockWorkflowTable)
        expect(workflowUpdate?.data.variables).toEqual(savedVariables)

        expect(mockReconcilePublishedChatsForDeploymentTx).toHaveBeenCalledWith(
          expect.objectContaining({
            workflowId: mockWorkflowId,
            workflowOwnerId: 'owner-1',
            state: expect.objectContaining({
              blocks: expect.objectContaining({
                'block-1': expect.objectContaining({ id: 'block-1' }),
              }),
              variables: savedVariables,
            }),
          })
        )
      }
    )
  })

  describe('requireWorkflowRealtimeState', () => {
    it('loads workflow state through a bootstrapped Yjs session', async () => {
      const yjsState = {
        direction: 'LR' as const,
        blocks: {},
        edges: [],
        loops: {},
        parallels: {},
        lastSaved: new Date().toISOString(),
      }
      const yjsVariables = {
        'var-yjs': { id: 'var-yjs', value: 'latest' },
      }

      mockReadBootstrappedReviewTargetSnapshot.mockResolvedValue(
        buildWorkflowSnapshotResponseFromState(yjsState, yjsVariables)
      )

      const result = await dbHelpers.requireWorkflowRealtimeState(mockWorkflowId)

      expect(mockReadBootstrappedReviewTargetSnapshot).toHaveBeenCalledWith({
        workspaceId: null,
        entityKind: 'workflow',
        entityId: mockWorkflowId,
        yjsSessionId: mockWorkflowId,
      })
      expect(result).toMatchObject({
        direction: 'LR',
        variables: yjsVariables,
      })
      expect(mockDb.select).not.toHaveBeenCalled()
    })

    it('returns null when the bootstrapped Yjs session has no snapshot', async () => {
      mockReadBootstrappedReviewTargetSnapshot.mockResolvedValue({
        snapshotBase64: '',
        descriptor: {
          workspaceId: null,
          entityKind: 'workflow',
          entityId: mockWorkflowId,
          draftSessionId: null,
          reviewSessionId: null,
          yjsSessionId: mockWorkflowId,
        },
      })

      const result = await dbHelpers.requireWorkflowRealtimeState(mockWorkflowId)

      expect(result).toBeNull()
      expect(mockDb.select).not.toHaveBeenCalled()
    })

    it('requires the live Yjs bridge for editable workflow state', async () => {
      mockReadBootstrappedReviewTargetSnapshot.mockRejectedValue(new Error('bridge unavailable'))

      await expect(dbHelpers.requireWorkflowRealtimeState(mockWorkflowId)).rejects.toThrow(
        'bridge unavailable'
      )
      expect(mockDb.select).not.toHaveBeenCalled()
    })
  })

  it.each([
    [false, false],
    [true, true],
    [true, false],
    [false, true],
    [true, true, true],
  ])(
    'round-trips advancedMode=%s / isWide=%s with mixed duplicate=%s',
    async (advancedMode, isWide, mixed = false) => {
      const state: WorkflowState = {
        ...mockWorkflowState,
        edges: [],
        loops: {},
        parallels: {},
        blocks: Object.fromEntries(
          ['original', 'duplicate'].map((id) => [
            id,
            {
              ...mockWorkflowState.blocks['block-1'],
              id,
              type: 'agent',
              advancedMode: mixed && id === 'duplicate' ? !advancedMode : advancedMode,
              isWide: mixed && id === 'duplicate' ? !isWide : isWide,
              triggerMode: false,
              subBlocks: {
                systemPrompt: { id: 'systemPrompt', type: 'long-input' as const, value: 'System' },
                model: { id: 'model', type: 'dropdown' as const, value: 'gpt-4o' },
              },
              data: { instanceId: `instance-${id}` },
            },
          ])
        ),
      }
      let savedBlocks: unknown[] = []
      mockDb.transaction.mockImplementation((write) =>
        write(
          createMockTx({
            insert: vi.fn((table) => ({
              values: async (rows: unknown[]) => {
                if (table === mockWorkflowBlocks) savedBlocks = rows
                return []
              },
            })),
          })
        )
      )
      mockNoConflictingBlockIds()
      expect((await dbHelpers.saveWorkflowToNormalizedTables(mockWorkflowId, state)).success).toBe(
        true
      )
      expect(savedBlocks).toContainEqual(
        expect.objectContaining({ id: 'original', advancedMode, isWide })
      )
      mockNormalizedRows(savedBlocks)
      const loaded = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)
      for (const id of ['original', 'duplicate']) {
        expect(loaded?.blocks[id]).toMatchObject({
          advancedMode: state.blocks[id].advancedMode,
          isWide: state.blocks[id].isWide,
          triggerMode: false,
          data: { instanceId: `instance-${id}` },
          subBlocks: state.blocks[id].subBlocks,
        })
      }
    }
  )
})
