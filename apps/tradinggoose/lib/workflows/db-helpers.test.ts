/**
 * @vitest-environment node
 *
 * Database Helpers Unit Tests
 *
 * Tests for normalized table operations including loading, saving, and migrating
 * workflow data between JSON blob format and normalized database tables.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { buildInitialSubBlockStates } from '@/lib/workflows/subblock-values'
import {
  readWorkflowBlocks,
  readWorkflowSnapshot,
  setVariables,
  setWorkflowState,
} from '@/lib/yjs/workflow-session'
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

const mockWorkflowTable = {
  id: 'id',
  name: 'name',
  variables: 'variables',
  lastSynced: 'lastSynced',
  updatedAt: 'updatedAt',
  isDeployed: 'isDeployed',
  deployedAt: 'deployedAt',
  userId: 'userId',
}

const mockWorkflowDeploymentVersion = {
  id: 'id',
  workflowId: 'workflowId',
  version: 'version',
  state: 'state',
  isActive: 'isActive',
  createdAt: 'createdAt',
  createdBy: 'createdBy',
  deployedBy: 'deployedBy',
}

const mockWorkflowBlocks = {
  workflowId: 'workflowId',
  id: 'id',
  type: 'type',
  name: 'name',
  positionX: 'positionX',
  positionY: 'positionY',
  enabled: 'enabled',
  horizontalHandles: 'horizontalHandles',
  isWide: 'isWide',
  height: 'height',
  subBlocks: 'subBlocks',
  outputs: 'outputs',
  data: 'data',
  parentId: 'parentId',
  extent: 'extent',
}

const mockWorkflowEdges = {
  workflowId: 'workflowId',
  id: 'id',
  sourceBlockId: 'sourceBlockId',
  targetBlockId: 'targetBlockId',
  sourceHandle: 'sourceHandle',
  targetHandle: 'targetHandle',
}

const mockWorkflowSubflows = {
  workflowId: 'workflowId',
  id: 'id',
  type: 'type',
  config: 'config',
}

vi.doMock('@tradinggoose/db', () => ({
  db: mockDb,
  workflow: mockWorkflowTable,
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

      let callCount = 0
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) {
              return Promise.resolve(mockBlocksFromDb)
            }
            if (callCount === 2) {
              return Promise.resolve(mockEdgesFromDb)
            }
            if (callCount === 3) {
              return Promise.resolve(mockSubflowsFromDb)
            }
            return Promise.resolve([])
          }),
        }),
      }))

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)
      expect(result).toBeDefined()
      expect(result?.isFromNormalizedTables).toBe(true)
      expect(result?.blocks).toBeDefined()
      expect(result?.edges).toBeDefined()
      expect(result?.loops).toBeDefined()
      expect(result?.parallels).toBeDefined()

      // Verify blocks are transformed correctly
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

      // Verify edges are transformed correctly
      expect(result?.edges[0]).toEqual({
        id: 'edge-1',
        source: 'block-1',
        target: 'block-2',
        sourceHandle: 'output',
        targetHandle: 'input',
        type: 'default',
        data: {},
      })

      // Verify loops are transformed correctly
      expect(result?.loops['loop-1']).toEqual({
        id: 'loop-1',
        nodes: ['block-2'],
        iterations: 5,
        loopType: 'for',
        forEachItems: '',
      })

      // Verify parallels are transformed correctly
      expect(result?.parallels['parallel-1']).toEqual({
        id: 'parallel-1',
        nodes: ['block-3'],
        count: 2,
        distribution: ['item1', 'item2'],
        parallelType: 'count',
      })
    })

    it('should load an empty workflow state when no normalized rows are found', async () => {
      // Mock empty results from all queries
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

    it('should throw when database query fails', async () => {
      // Mock database error
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockRejectedValue(new Error('Database connection failed')),
        }),
      })

      await expect(dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)).rejects.toThrow(
        'Database connection failed'
      )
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

      // Mock the database queries properly
      let callCount = 0
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) return Promise.resolve(mockBlocksFromDb) // blocks query
            if (callCount === 2) return Promise.resolve(mockEdgesFromDb) // edges query
            if (callCount === 3) return Promise.resolve(subflowsWithUnknownType) // subflows query
            return Promise.resolve([])
          }),
        }),
      })

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)

      expect(result).toBeDefined()
      // The function should still return a result but with empty loops and parallels
      expect(result?.loops).toEqual({})
      expect(result?.parallels).toEqual({})
      // Verify blocks and edges are still processed correctly
      expect(result?.blocks).toBeDefined()
      expect(result?.edges).toBeDefined()
    })

    it('should handle malformed database responses', async () => {
      const malformedBlocks = [
        {
          id: 'block-1',
          workflowId: mockWorkflowId,
          // Missing required fields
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

      // Mock the database queries properly
      let callCount = 0
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) return Promise.resolve(malformedBlocks) // blocks query
            if (callCount === 2) return Promise.resolve([]) // edges query
            if (callCount === 3) return Promise.resolve([]) // subflows query
            return Promise.resolve([])
          }),
        }),
      })

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)

      expect(result).toBeDefined()
      expect(result?.blocks['block-1']).toBeDefined()
      // The function should handle null type and name gracefully
      expect(result?.blocks['block-1'].type).toBeNull()
      expect(result?.blocks['block-1'].name).toBeNull()
    })

    it('should throw database connection errors', async () => {
      const connectionError = new Error('Connection refused')
      ;(connectionError as any).code = 'ECONNREFUSED'

      // Mock database connection error
      mockDb.select.mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockRejectedValue(connectionError),
        }),
      })

      await expect(dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)).rejects.toThrow(
        'Connection refused'
      )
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

      // Verify transaction was called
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

    it('should return error when transaction fails', async () => {
      const mockTransaction = vi.fn().mockRejectedValue(new Error('Transaction failed'))
      mockDb.transaction = mockTransaction

      const result = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        mockWorkflowState
      )

      expect(result.success).toBe(false)
      expect(result.error).toBe('Transaction failed')
    })

    it('should handle database constraint errors', async () => {
      const constraintError = new Error('Unique constraint violation')
      ;(constraintError as any).code = '23505'

      const mockTransaction = vi.fn().mockRejectedValue(constraintError)
      mockDb.transaction = mockTransaction

      const result = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        mockWorkflowState
      )

      expect(result.success).toBe(false)
      expect(result.error).toBe('Unique constraint violation')
    })

    it('should properly format block data for database insertion', async () => {
      let capturedBlockInserts: any[] = []
      let capturedEdgeInserts: any[] = []
      let capturedSubflowInserts: any[] = []

      const mockTransaction = vi.fn().mockImplementation(async (callback) => {
        const tx = createMockTx({
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation((data) => {
              // Capture the data based on which insert call it is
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

    it('should regenerate edge ids that conflict with another workflow', async () => {
      let capturedEdgeInserts: any[] = []

      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            const callCount = mockDb.select.mock.calls.length
            if (callCount === 1) {
              return Promise.resolve([])
            }
            if (callCount === 2) {
              return Promise.resolve([{ id: 'edge-1' }])
            }
            return Promise.resolve([])
          }),
        }),
      }))

      mockDb.transaction = vi.fn().mockImplementation(async (callback) => {
        const tx = createMockTx({
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation((data) => {
              if (Array.isArray(data) && data[0]?.sourceBlockId !== undefined) {
                capturedEdgeInserts = data
              }
              return Promise.resolve([])
            }),
          }),
        })

        return callback(tx)
      })

      const result = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        mockWorkflowState
      )

      expect(result.success).toBe(true)
      expect(result.normalizedState?.edges).toHaveLength(1)
      expect(result.normalizedState?.edges[0].id).not.toBe('edge-1')
      expect(result.normalizedState?.edges[0].source).toBe('block-1')
      expect(result.normalizedState?.edges[0].target).toBe('block-2')
      expect(capturedEdgeInserts).toHaveLength(1)
      expect(capturedEdgeInserts[0].id).toBe(result.normalizedState?.edges[0].id)
    })

    it('should regenerate duplicate edge ids within a single save payload', async () => {
      let capturedEdgeInserts: any[] = []
      const stateWithDuplicateEdgeIds: WorkflowState = {
        ...mockWorkflowState,
        edges: [
          {
            id: 'edge-duplicate',
            source: 'block-1',
            target: 'block-2',
            sourceHandle: 'output',
            targetHandle: 'input',
          },
          {
            id: 'edge-duplicate',
            source: 'block-2',
            target: 'block-1',
            sourceHandle: 'output',
            targetHandle: 'input',
          },
        ],
      }

      mockDb.transaction = vi.fn().mockImplementation(async (callback) => {
        const tx = createMockTx({
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation((data) => {
              if (Array.isArray(data) && data[0]?.sourceBlockId !== undefined) {
                capturedEdgeInserts = data
              }
              return Promise.resolve([])
            }),
          }),
        })

        return callback(tx)
      })

      const result = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        stateWithDuplicateEdgeIds
      )

      expect(result.success).toBe(true)
      const normalizedEdgeIds = result.normalizedState!.edges.map((edge) => edge.id)
      expect(normalizedEdgeIds).toHaveLength(2)
      expect(normalizedEdgeIds[0]).toBe('edge-duplicate')
      expect(normalizedEdgeIds[1]).not.toBe('edge-duplicate')
      expect(new Set(normalizedEdgeIds).size).toBe(2)
      expect(capturedEdgeInserts.map((edge) => edge.id)).toEqual(normalizedEdgeIds)
    })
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

      // Create 1000 blocks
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

      // Create 999 edges to connect them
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
    it('should deploy the current workflow state', async () => {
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
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ maxVersion: 2 }]),
          }),
        }),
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

      mockDb.transaction.mockImplementation(async (callback) => callback(tx))
      const result = await dbHelpers.deployWorkflow({
        workflowId: mockWorkflowId,
        deployedBy: 'deployer-1',
        workflowOwnerId: 'owner-1',
      })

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
    })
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

  describe('advancedMode persistence comparison with isWide', () => {
    it('should load advancedMode property exactly like isWide from database', async () => {
      const testBlocks = [
        {
          id: 'block-advanced-wide',
          workflowId: mockWorkflowId,
          type: 'agent',
          name: 'Advanced Wide Block',
          positionX: 100,
          positionY: 100,
          enabled: true,
          horizontalHandles: true,
          isWide: true,
          advancedMode: true,
          height: 200,
          subBlocks: {},
          outputs: {},
          data: {},
          parentId: null,
          extent: null,
        },
        {
          id: 'block-basic-narrow',
          workflowId: mockWorkflowId,
          type: 'agent',
          name: 'Basic Narrow Block',
          positionX: 200,
          positionY: 100,
          enabled: true,
          horizontalHandles: true,
          isWide: false,
          advancedMode: false,
          height: 150,
          subBlocks: {},
          outputs: {},
          data: {},
          parentId: null,
          extent: null,
        },
        {
          id: 'block-advanced-narrow',
          workflowId: mockWorkflowId,
          type: 'agent',
          name: 'Advanced Narrow Block',
          positionX: 300,
          positionY: 100,
          enabled: true,
          horizontalHandles: true,
          isWide: false,
          advancedMode: true,
          height: 180,
          subBlocks: {},
          outputs: {},
          data: {},
          parentId: null,
          extent: null,
        },
      ]

      vi.clearAllMocks()

      let callCount = 0
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) return Promise.resolve(testBlocks)
            if (callCount === 2) return Promise.resolve([])
            if (callCount === 3) return Promise.resolve([])
            return Promise.resolve([])
          }),
        }),
      }))

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)

      expect(result).toBeDefined()

      // Test all combinations of isWide and advancedMode
      const advancedWideBlock = result?.blocks['block-advanced-wide']
      expect(advancedWideBlock?.isWide).toBe(true)
      expect(advancedWideBlock?.advancedMode).toBe(true)

      const basicNarrowBlock = result?.blocks['block-basic-narrow']
      expect(basicNarrowBlock?.isWide).toBe(false)
      expect(basicNarrowBlock?.advancedMode).toBe(false)

      const advancedNarrowBlock = result?.blocks['block-advanced-narrow']
      expect(advancedNarrowBlock?.isWide).toBe(false)
      expect(advancedNarrowBlock?.advancedMode).toBe(true)
    })

    it('should handle default values for boolean fields consistently', async () => {
      const blocksWithDefaultValues = [
        {
          id: 'block-with-defaults',
          workflowId: mockWorkflowId,
          type: 'agent',
          name: 'Block with default values',
          positionX: 100,
          positionY: 100,
          enabled: true,
          horizontalHandles: true,
          isWide: false, // Database default
          advancedMode: false, // Database default
          triggerMode: false, // Database default
          height: 150,
          subBlocks: {},
          outputs: {},
          data: {},
          parentId: null,
          extent: null,
        },
      ]

      vi.clearAllMocks()

      let callCount = 0
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) return Promise.resolve(blocksWithDefaultValues)
            return Promise.resolve([])
          }),
        }),
      }))

      const result = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)

      expect(result).toBeDefined()

      // All boolean fields should have their database default values
      const defaultsBlock = result?.blocks['block-with-defaults']
      expect(defaultsBlock?.isWide).toBe(false)
      expect(defaultsBlock?.advancedMode).toBe(false)
      expect(defaultsBlock?.triggerMode).toBe(false)
    })
  })

  describe('end-to-end advancedMode persistence verification', () => {
    it('should persist advancedMode through complete duplication and save cycle', async () => {
      // Simulate the exact user workflow:
      // 1. Create a block with advancedMode: true
      // 2. Duplicate the block
      // 3. Save workflow state (this was causing the bug)
      // 4. Reload from database (simulate refresh)
      // 5. Verify advancedMode is still true

      const originalBlock = {
        id: 'agent-original',
        workflowId: mockWorkflowId,
        type: 'agent',
        name: 'Agent 1',
        positionX: 100,
        positionY: 100,
        enabled: true,
        horizontalHandles: true,
        isWide: true,
        advancedMode: true, // User sets this to advanced mode
        height: 200,
        subBlocks: {
          systemPrompt: {
            id: 'systemPrompt',
            type: 'textarea',
            value: 'You are a helpful assistant',
          },
          userPrompt: { id: 'userPrompt', type: 'textarea', value: 'Help the user' },
          model: { id: 'model', type: 'select', value: 'gpt-4o' },
        },
        outputs: {},
        data: {},
        parentId: null,
        extent: null,
      }

      const duplicatedBlock = {
        id: 'agent-duplicate',
        workflowId: mockWorkflowId,
        type: 'agent',
        name: 'Agent 2',
        positionX: 200,
        positionY: 100,
        enabled: true,
        horizontalHandles: true,
        isWide: true,
        advancedMode: true, // Should be copied from original
        height: 200,
        subBlocks: {
          systemPrompt: {
            id: 'systemPrompt',
            type: 'textarea',
            value: 'You are a helpful assistant',
          },
          userPrompt: { id: 'userPrompt', type: 'textarea', value: 'Help the user' },
          model: { id: 'model', type: 'select', value: 'gpt-4o' },
        },
        outputs: {},
        data: {},
        parentId: null,
        extent: null,
      }

      // Step 1 & 2: Mock loading both original and duplicated blocks from database
      vi.clearAllMocks()

      let callCount = 0
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) return Promise.resolve([originalBlock, duplicatedBlock])
            if (callCount === 2) return Promise.resolve([]) // edges
            if (callCount === 3) return Promise.resolve([]) // subflows
            return Promise.resolve([])
          }),
        }),
      }))

      // Step 3: Load workflow state (simulates app loading after duplication)
      const loadedState = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)
      expect(loadedState).toBeDefined()
      expect(loadedState?.blocks['agent-original'].advancedMode).toBe(true)
      expect(loadedState?.blocks['agent-duplicate'].advancedMode).toBe(true)

      // Step 4: Test the critical saveWorkflowToNormalizedTables function
      // This was the function that was dropping advancedMode!
      const workflowState = {
        blocks: loadedState!.blocks,
        edges: loadedState!.edges,
        loops: {},
        parallels: {},
        deploymentStatuses: {},
      }

      // Mock the transaction for save operation
      const mockTransaction = vi.fn().mockImplementation(async (callback) => {
        const mockTx = createMockTx({
          insert: vi.fn().mockImplementation((_table) => ({
            values: vi.fn().mockImplementation((values) => {
              // Verify that advancedMode is included in the insert values
              if (Array.isArray(values)) {
                values.forEach((blockInsert) => {
                  if (blockInsert.id === 'agent-original') {
                    expect(blockInsert.advancedMode).toBe(true)
                  }
                  if (blockInsert.id === 'agent-duplicate') {
                    expect(blockInsert.advancedMode).toBe(true)
                  }
                })
              }
              return Promise.resolve()
            }),
          })),
        })
        return await callback(mockTx)
      })

      mockDb.transaction = mockTransaction
      mockNoConflictingBlockIds()

      // Step 5: Save workflow state (this should preserve advancedMode)
      const saveResult = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        workflowState
      )
      expect(saveResult.success).toBe(true)

      // Verify the database insert was called with the correct values
      expect(mockTransaction).toHaveBeenCalled()
    })

    it('should handle mixed advancedMode states correctly', async () => {
      // Test scenario: one block in advanced mode, one in basic mode
      const basicBlock = {
        id: 'agent-basic',
        workflowId: mockWorkflowId,
        type: 'agent',
        name: 'Basic Agent',
        positionX: 100,
        positionY: 100,
        enabled: true,
        horizontalHandles: true,
        isWide: false,
        advancedMode: false, // Basic mode
        height: 150,
        subBlocks: { model: { id: 'model', type: 'select', value: 'gpt-4o' } },
        outputs: {},
        data: {},
        parentId: null,
        extent: null,
      }

      const advancedBlock = {
        id: 'agent-advanced',
        workflowId: mockWorkflowId,
        type: 'agent',
        name: 'Advanced Agent',
        positionX: 200,
        positionY: 100,
        enabled: true,
        horizontalHandles: true,
        isWide: true,
        advancedMode: true, // Advanced mode
        height: 200,
        subBlocks: {
          systemPrompt: { id: 'systemPrompt', type: 'textarea', value: 'System prompt' },
          userPrompt: { id: 'userPrompt', type: 'textarea', value: 'User prompt' },
          model: { id: 'model', type: 'select', value: 'gpt-4o' },
        },
        outputs: {},
        data: {},
        parentId: null,
        extent: null,
      }

      vi.clearAllMocks()

      let callCount = 0
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) return Promise.resolve([basicBlock, advancedBlock])
            return Promise.resolve([])
          }),
        }),
      }))

      const loadedState = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)
      expect(loadedState).toBeDefined()

      // Verify mixed states are preserved
      expect(loadedState?.blocks['agent-basic'].advancedMode).toBe(false)
      expect(loadedState?.blocks['agent-advanced'].advancedMode).toBe(true)

      // Verify other properties are also preserved correctly
      expect(loadedState?.blocks['agent-basic'].isWide).toBe(false)
      expect(loadedState?.blocks['agent-advanced'].isWide).toBe(true)
    })

    it('should preserve advancedMode during workflow state round-trip', async () => {
      // Test the complete round-trip: save to DB → load from DB
      const testWorkflowState = {
        blocks: {
          'block-1': {
            id: 'block-1',
            type: 'agent',
            name: 'Test Agent',
            position: { x: 100, y: 100 },
            subBlocks: {
              systemPrompt: { id: 'systemPrompt', type: 'long-input' as const, value: 'System' },
              model: { id: 'model', type: 'dropdown' as const, value: 'gpt-4o' },
            },
            outputs: {},
            enabled: true,
            horizontalHandles: true,
            isWide: true,
            advancedMode: true,
            height: 200,
            data: {},
          },
        },
        edges: [],
        loops: {},
        parallels: {},
        deploymentStatuses: {},
      }

      // Mock successful save
      const mockTransaction = vi.fn().mockImplementation(async (callback) => {
        const mockTx = createMockTx()
        return await callback(mockTx)
      })

      mockDb.transaction = mockTransaction
      mockNoConflictingBlockIds()

      // Save the state
      const saveResult = await dbHelpers.saveWorkflowToNormalizedTables(
        mockWorkflowId,
        testWorkflowState
      )
      expect(saveResult.success).toBe(true)

      // Mock loading the saved state back
      vi.clearAllMocks()
      let callCount = 0
      mockDb.select.mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => {
            callCount++
            if (callCount === 1) {
              return Promise.resolve([
                {
                  id: 'block-1',
                  workflowId: mockWorkflowId,
                  type: 'agent',
                  name: 'Test Agent',
                  positionX: 100,
                  positionY: 100,
                  enabled: true,
                  horizontalHandles: true,
                  isWide: true,
                  advancedMode: true, // This should be preserved
                  height: 200,
                  subBlocks: {
                    systemPrompt: { id: 'systemPrompt', type: 'textarea', value: 'System' },
                    model: { id: 'model', type: 'select', value: 'gpt-4o' },
                  },
                  outputs: {},
                  data: {},
                  parentId: null,
                  extent: null,
                },
              ])
            }
            return Promise.resolve([])
          }),
        }),
      }))

      // Load the state back
      const loadedState = await dbHelpers.loadWorkflowFromNormalizedTables(mockWorkflowId)
      expect(loadedState).toBeDefined()
      expect(loadedState?.blocks['block-1'].advancedMode).toBe(true)
      expect(loadedState?.blocks['block-1'].isWide).toBe(true)
    })
  })
})
