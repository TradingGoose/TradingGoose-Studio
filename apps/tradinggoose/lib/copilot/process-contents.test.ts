/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { ChatContext } from '@/lib/copilot/chat-context-schema'
import {
  MAX_COPILOT_CONTEXT_BYTES_PER_ITEM,
  MAX_COPILOT_CONTEXT_BYTES_PER_TURN,
} from '@/lib/copilot/context-limits'
import { buildCopilotWorkspaceEntityContext } from '@/lib/copilot/workspace-entities'

const WORKSPACE_CONTEXT_ENTITY_KINDS = [
  'workflow',
  'skill',
  'indicator',
  'custom_tool',
  'mcp_server',
  'watchlist',
  'dashboard_layout',
] as const
const WORKFLOW_BLOCK_CONTEXT = {
  kind: 'workflow_block',
  workflowId: 'workflow-1',
  blockId: 'block-1',
  label: 'Attached Block',
} satisfies ChatContext

const mockReadNativeThreadHistory = vi.fn()
const mockGetBlocksMetadataExecute = vi.fn()
const mockVerifyWorkflowAccess = vi.fn()
const mockReadBootstrappedReviewTargetSnapshot = vi.fn()
const mockReadWorkflowSnapshot = vi.fn()
const mockReadKnowledgeBaseExecute = vi.fn()
const mockGenerateSearchEmbedding = vi.fn()
const mockContextError = vi.fn()
const mockAnd = vi.fn((...conditions: unknown[]) => ({ conditions, type: 'and' }))
const mockEq = vi.fn((field: unknown, value: unknown) => ({ field, type: 'eq', value }))
const mockOr = vi.fn((...conditions: unknown[]) => ({ conditions, type: 'or' }))
const mockLogRowsQueue: unknown[][] = []
const buildLogRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'log-1',
  workflowId: 'workflow-1',
  executionId: 'execution-1',
  level: 'info',
  trigger: 'manual',
  startedAt: new Date('2026-04-23T00:00:00.000Z'),
  endedAt: null,
  totalDurationMs: null,
  executionData: {},
  cost: null,
  workflowSummary: { id: 'workflow-1', name: 'Workflow' },
  ...overrides,
})
const buildLogContext = (
  kind: 'logs' | 'current_logs' = 'logs',
  workspaceId = 'workspace-1',
  label = kind === 'logs' ? 'Attached log' : 'Current log'
): ChatContext => ({ kind, logId: 'log-1', workspaceId, label })
const buildMonitorContext = (workspaceId = 'workspace-1'): ChatContext => ({
  kind: 'current_monitor',
  monitorId: 'monitor-1',
  workspaceId,
  label: 'Current monitor',
})
const buildKnowledgeContext = (workspaceId: string) =>
  buildCopilotWorkspaceEntityContext({
    entityKind: 'knowledge_base',
    entityId: 'knowledge-1',
    workspaceId,
    label: 'Research',
  })
const processContexts = async (
  contexts: ChatContext[],
  workspaceId?: string,
  options?: { signal?: AbortSignal }
) => {
  const { processContextsServer } = await import('@/lib/copilot/process-contents')
  return processContextsServer(contexts, 'user-1', undefined, workspaceId, options)
}
const processWorkspaceContext = (context: ChatContext) => processContexts([context], 'workspace-1')
const expectContextWithinItemLimit = (content: string) =>
  expect(Buffer.byteLength(content, 'utf8')).toBeLessThanOrEqual(MAX_COPILOT_CONTEXT_BYTES_PER_ITEM)
const mockSelectChain: Record<string, any> = {}
mockSelectChain.from = vi.fn(() => mockSelectChain)
mockSelectChain.leftJoin = vi.fn(() => mockSelectChain)
mockSelectChain.innerJoin = vi.fn(() => mockSelectChain)
mockSelectChain.where = vi.fn(() => mockSelectChain)
mockSelectChain.orderBy = vi.fn(() => mockSelectChain)
mockSelectChain.limit = vi.fn(() => Promise.resolve(mockLogRowsQueue.shift() ?? []))
const mockDbSelect = vi.fn(() => mockSelectChain)

vi.mock('@tradinggoose/db', () => ({
  db: {
    select: mockDbSelect,
  },
}))

vi.mock('@tradinggoose/db/schema', () => ({
  member: { role: 'member.role', organizationId: 'member.organizationId', userId: 'member.userId' },
  docsEmbeddings: {
    chunkId: 'docsEmbeddings.chunkId',
    chunkText: 'docsEmbeddings.chunkText',
    sourceDocument: 'docsEmbeddings.sourceDocument',
    sourceLink: 'docsEmbeddings.sourceLink',
    headerText: 'docsEmbeddings.headerText',
    headerLevel: 'docsEmbeddings.headerLevel',
    embedding: 'docsEmbeddings.embedding',
  },
  permissions: {
    permissionType: 'permissions.permissionType',
    entityType: 'permissions.entityType',
    entityId: 'permissions.entityId',
    userId: 'permissions.userId',
  },
  workflowExecutionLogs: {
    id: 'workflowExecutionLogs.id',
    workflowId: 'workflowExecutionLogs.workflowId',
    workspaceId: 'workflowExecutionLogs.workspaceId',
    executionId: 'workflowExecutionLogs.executionId',
    level: 'workflowExecutionLogs.level',
    trigger: 'workflowExecutionLogs.trigger',
    startedAt: 'workflowExecutionLogs.startedAt',
    endedAt: 'workflowExecutionLogs.endedAt',
    totalDurationMs: 'workflowExecutionLogs.totalDurationMs',
    executionData: 'workflowExecutionLogs.executionData',
    cost: 'workflowExecutionLogs.cost',
    workflowSummary: 'workflowExecutionLogs.workflowSummary',
  },
  workspace: {
    id: 'workspace.id',
    ownerId: 'workspace.ownerId',
    billingOwnerType: 'workspace.billingOwnerType',
    billingOwnerOrganizationId: 'workspace.billingOwnerOrganizationId',
  },
}))

vi.mock('drizzle-orm', () => ({
  isNotNull: vi.fn((value) => ({ type: 'isNotNull', value })),
  and: mockAnd,
  eq: mockEq,
  or: mockOr,
  sql: vi.fn(() => 'controlled-vector-expression'),
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: vi.fn(() => ({
    error: mockContextError,
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  })),
}))

vi.mock('@/lib/embeddings/utils', () => ({
  generateSearchEmbedding: mockGenerateSearchEmbedding,
}))
vi.mock('@/lib/copilot/native/history', () => ({
  readNativeThreadHistory: mockReadNativeThreadHistory,
}))

vi.mock('@/lib/copilot/review-sessions/permissions', () => ({
  verifyWorkflowAccess: mockVerifyWorkflowAccess,
}))

vi.mock('@/lib/copilot/tools/server/blocks/get-blocks-metadata', () => ({
  getBlocksMetadataServerTool: {
    execute: mockGetBlocksMetadataExecute,
  },
}))

vi.mock('@/lib/copilot/tools/server/knowledge/knowledge-base', () => ({
  readKnowledgeBaseServerTool: {
    execute: mockReadKnowledgeBaseExecute,
  },
}))

vi.mock('@/lib/yjs/server/bootstrap-review-target', () => ({
  readBootstrappedReviewTargetSnapshot: mockReadBootstrappedReviewTargetSnapshot,
}))

vi.mock('@/lib/yjs/workflow-session', () => ({
  readWorkflowSnapshot: mockReadWorkflowSnapshot,
}))

describe('processContextsServer', () => {
  beforeEach(() => {
    vi.resetModules()
    mockReadNativeThreadHistory.mockReset()
    mockGetBlocksMetadataExecute.mockReset()
    mockVerifyWorkflowAccess.mockReset()
    mockReadBootstrappedReviewTargetSnapshot.mockReset()
    mockReadWorkflowSnapshot.mockReset()
    mockReadKnowledgeBaseExecute.mockReset()
    mockGenerateSearchEmbedding.mockReset().mockResolvedValue({
      embedding: [0.25, 0.5],
      model: 'source-test/embedding',
      tokens: { prompt: 12, total: 12 },
      usage: { status: 'reported', batches: 1 },
      cost: { status: 'unavailable' },
    })
    mockContextError.mockClear()
    mockSelectChain.limit
      .mockReset()
      .mockImplementation(() => Promise.resolve(mockLogRowsQueue.shift() ?? []))
    mockSelectChain.orderBy.mockClear()
    mockAnd.mockClear()
    mockEq.mockClear()
    mockOr.mockClear()
    mockLogRowsQueue.length = 0
    mockDbSelect.mockClear()
    mockSelectChain.leftJoin.mockClear()
    mockSelectChain.innerJoin.mockClear()
    mockVerifyWorkflowAccess.mockResolvedValue({
      hasAccess: true,
      userPermission: 'read',
      workspaceId: 'workspace-1',
      isOwner: false,
    })
  })

  it.each([null, 'past-workspace'])(
    'reads a past chat in its genuine %s scope independently of current workspace',
    async (workspaceId) => {
      mockReadNativeThreadHistory.mockResolvedValueOnce([
        {
          role: 'user',
          parts: [
            { type: 'text', text: '  first ' },
            {
              type: 'text',
              text: '\nsecond  ',
              providerMetadata: { secret: 'private-provider-marker' },
            },
          ],
        },
        {
          role: 'assistant',
          parts: [
            { type: 'reasoning', reasoning: 'private-reasoning' },
            { type: 'tool-invocation', toolInvocation: { result: 'private-tool-envelope' } },
            { type: 'text', text: 'answer' },
          ],
        },
      ])
      const signal = new AbortController().signal
      const result = await processContexts(
        [{ kind: 'past_chat', threadId: 'past-thread', workspaceId, label: 'Past' }],
        'different-current-workspace',
        { signal }
      )
      expect(mockReadNativeThreadHistory).toHaveBeenCalledWith(
        { actorUserId: 'user-1', workspaceId },
        'past-thread',
        signal
      )
      expect(result).toEqual([
        { type: 'past_chat', tag: '@Past', content: 'user:   first \nsecond  \nassistant: answer' },
      ])
      expect(JSON.stringify(result)).not.toContain('private-')
      expect(mockDbSelect).not.toHaveBeenCalled()
    }
  )

  it('omits the whole past chat on failed readback or malformed text instead of a prefix', async () => {
    const context: ChatContext = {
      kind: 'past_chat',
      threadId: 'past-thread',
      workspaceId: null,
      label: 'Past',
    }
    mockReadNativeThreadHistory.mockRejectedValueOnce(new Error('Page 2 unavailable'))
    expect(await processContexts([context])).toEqual([])
    mockReadNativeThreadHistory.mockResolvedValueOnce([
      {
        role: 'user',
        parts: [
          { type: 'text', text: 'prefix' },
          { type: 'text', text: 17 },
        ],
      },
    ])
    expect(await processContexts([context])).toEqual([])
    expect(mockDbSelect).not.toHaveBeenCalled()
  })

  it('omits oversized past-chat context without truncating it into success', async () => {
    mockReadNativeThreadHistory.mockResolvedValueOnce([
      {
        role: 'user',
        parts: [{ type: 'text', text: 'x'.repeat(MAX_COPILOT_CONTEXT_BYTES_PER_ITEM + 1) }],
      },
    ])
    expect(
      await processContexts([
        { kind: 'past_chat', threadId: 'past-thread', workspaceId: null, label: 'Past' },
      ])
    ).toEqual([])
  })

  it('expands block contexts through the canonical blockTypes path', async () => {
    mockGetBlocksMetadataExecute.mockResolvedValue({
      metadata: {
        'block-1': {
          blockType: 'block-1',
          blockName: 'RSI',
          blockDescription: 'Relative Strength Index',
        },
      },
    })

    const result = await processContexts([
      { kind: 'blocks', blockTypes: ['block-1'], label: 'RSI' },
    ])

    expect(mockGetBlocksMetadataExecute).toHaveBeenCalledWith({ blockTypes: ['block-1'] })
    expect(result).toEqual([
      {
        type: 'blocks',
        tag: '@RSI',
        content: JSON.stringify({
          metadata: {
            'block-1': {
              blockType: 'block-1',
              blockName: 'RSI',
              blockDescription: 'Relative Strength Index',
            },
          },
        }),
      },
    ])
  })

  it('skips block contexts without block types', async () => {
    const result = await processContexts([{ kind: 'blocks', label: 'Blocks' }])

    expect(mockGetBlocksMetadataExecute).not.toHaveBeenCalled()
    expect(result).toEqual([])
  })

  it.each(WORKSPACE_CONTEXT_ENTITY_KINDS)(
    'emits attached %s contexts as entity references',
    async (entityKind) => {
      const entityId = `${entityKind}-1`
      const label = `Attached ${entityKind}`
      const context = buildCopilotWorkspaceEntityContext({
        entityKind,
        entityId,
        workspaceId: 'workspace-metadata',
        ...(entityKind === 'dashboard_layout' ? { ownerUserId: 'user-1' } : {}),
        label,
      })
      const result = await processContexts([context])

      expect(result).toEqual([
        {
          type: context.kind,
          tag: `@${label}`,
          content: JSON.stringify({ entityId }, null, 2),
        },
      ])
      for (const context of result) {
        expect(Object.keys(JSON.parse(context.content))).toEqual(['entityId'])
      }

      expect(mockReadBootstrappedReviewTargetSnapshot).not.toHaveBeenCalled()
    }
  )

  it.each([
    [
      'knowledge',
      {
        kind: 'current_knowledge_base',
        knowledgeBaseId: 'knowledge-1',
        workspaceId: 'workspace-1',
        label: 'Current knowledge base',
      } satisfies ChatContext,
      'knowledge-1',
    ],
    ['log', buildLogContext('current_logs'), 'log-1'],
    ['monitor', buildMonitorContext(), 'monitor-1'],
    [
      'dashboard layout',
      {
        kind: 'current_dashboard_layout',
        dashboardLayoutId: 'layout-1',
        workspaceId: 'workspace-1',
        ownerUserId: 'user-1',
        label: 'Current dashboard layout',
      } satisfies ChatContext,
      'layout-1',
    ],
  ])('emits the current %s as an ID-only reference', async (_source, context, entityId) => {
    const result = await processWorkspaceContext(context)

    expect(result).toEqual([
      {
        type: context.kind,
        tag: `@${entityId}`,
        content: JSON.stringify({ entityId }, null, 2),
      },
    ])
    expect(mockReadKnowledgeBaseExecute).not.toHaveBeenCalled()
    expect(mockDbSelect).not.toHaveBeenCalled()
    expect(mockVerifyWorkflowAccess).not.toHaveBeenCalled()
    expect(mockReadBootstrappedReviewTargetSnapshot).not.toHaveBeenCalled()
    expect(mockReadWorkflowSnapshot).not.toHaveBeenCalled()
  })

  it('bounds and redacts explicitly attached knowledge-base content', async () => {
    mockReadKnowledgeBaseExecute.mockResolvedValue({
      entityId: 'knowledge-1',
      entityDocument: { description: 'x'.repeat(50_000), apiKey: 'raw-secret' },
    })

    const [result] = await processWorkspaceContext(buildKnowledgeContext('workspace-1'))
    const content = JSON.parse(result!.content)

    expect(mockReadKnowledgeBaseExecute).toHaveBeenCalledOnce()
    expect(content.contextTruncated).toBe(true)
    expect(content.entityDocument.apiKey).toBe('[redacted]')
    expectContextWithinItemLimit(result!.content)
    expect(result!.content).not.toContain('raw-secret')
  })

  it.each<[string, ChatContext, string | undefined]>([
    ['knowledge from another workspace', buildKnowledgeContext('workspace-2'), 'workspace-1'],
    ['log from another workspace', buildLogContext('logs', 'workspace-2', 'Run'), 'workspace-1'],
    ['log without an active workspace', buildLogContext('logs', 'workspace-1', 'Run'), undefined],
    ['monitor from another workspace', buildMonitorContext('workspace-2'), 'workspace-1'],
    ['monitor without an active workspace', buildMonitorContext(), undefined],
  ])('rejects %s', async (_source, context, activeWorkspaceId) => {
    const result = await processContexts([context], activeWorkspaceId)

    expect(result).toEqual([])
    expect(mockReadKnowledgeBaseExecute).not.toHaveBeenCalled()
    expect(mockDbSelect).not.toHaveBeenCalled()
  })

  it('reads workflow document content only for an attached workflow block', async () => {
    const doc = new Y.Doc()
    const snapshotBase64 = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
    doc.destroy()
    mockReadBootstrappedReviewTargetSnapshot.mockResolvedValue({
      snapshotBase64,
      descriptor: {},
    })
    mockReadWorkflowSnapshot.mockReturnValue({
      blocks: {
        'block-1': { id: 'block-1', type: 'function', name: 'Inspect' },
      },
      edges: [],
      loops: {},
      parallels: {},
    })

    const result = await processContexts([WORKFLOW_BLOCK_CONTEXT])

    expect(mockVerifyWorkflowAccess).toHaveBeenCalledWith('user-1', 'workflow-1', 'read')
    expect(mockReadBootstrappedReviewTargetSnapshot).toHaveBeenCalledTimes(1)
    expect(result).toEqual([
      {
        type: 'workflow_block',
        tag: '@Attached Block in Workflow',
        content: JSON.stringify({
          workflowId: 'workflow-1',
          block: { id: 'block-1', type: 'function', name: 'Inspect' },
        }),
      },
    ])
  })

  it('skips workflow block contexts without workflow read access', async () => {
    mockVerifyWorkflowAccess.mockResolvedValueOnce({
      hasAccess: false,
      userPermission: null,
      workspaceId: null,
      isOwner: false,
    })

    const result = await processWorkspaceContext(WORKFLOW_BLOCK_CONTEXT)

    expect(mockVerifyWorkflowAccess).toHaveBeenCalledWith('user-1', 'workflow-1', 'read')
    expect(mockReadBootstrappedReviewTargetSnapshot).not.toHaveBeenCalled()
    expect(result).toEqual([])
  })

  it('deduplicates canonical context identities before hydration', async () => {
    mockGetBlocksMetadataExecute.mockResolvedValue({
      metadata: { request: { blockType: 'request' } },
    })

    const result = await processContexts([
      { kind: 'blocks', blockTypes: ['request'], label: 'Request' },
      { kind: 'blocks', blockTypes: ['request'], label: 'Duplicate request' },
    ])

    expect(mockGetBlocksMetadataExecute).toHaveBeenCalledTimes(1)
    expect(result).toHaveLength(1)
  })

  it('enforces one aggregate byte budget across processed contexts', async () => {
    mockGetBlocksMetadataExecute.mockResolvedValue({
      metadata: { request: { description: 'x'.repeat(MAX_COPILOT_CONTEXT_BYTES_PER_TURN) } },
    })

    const result = await processContexts([
      { kind: 'blocks', blockTypes: ['request'], label: 'Request' },
    ])

    expect(mockGetBlocksMetadataExecute).toHaveBeenCalledTimes(1)
    expect(result).toEqual([])
  })

  it('redacts and structurally bounds explicitly attached log details', async () => {
    mockLogRowsQueue.push([
      buildLogRow({
        executionData: {
          traceSpans: [
            {
              id: 'span-1',
              input: {
                authToken: 'raw-auth-token',
                longText: 'x'.repeat(5_000),
              },
            },
          ],
        },
      }),
    ])

    const [result] = await processWorkspaceContext(buildLogContext())

    const content = JSON.parse(result!.content)
    const input = content.executionData.traceSpans[0].input
    expect(input.authToken).toBe('[redacted]')
    expect(input.longText).toContain('[truncated]')
    expect(content.contextTruncated).toBe(true)
    expectContextWithinItemLimit(result!.content)
    expect(result!.content).not.toContain('raw-auth-token')
  })

  it('falls back deterministically when bounded explicit details still exceed the byte cap', async () => {
    mockLogRowsQueue.push([
      buildLogRow({
        executionData: {
          traceSpans: Array.from({ length: 24 }, (_, index) => ({
            id: `span-${index}`,
            output: Object.fromEntries(
              Array.from({ length: 24 }, (__, field) => [`field-${field}`, 'x'.repeat(2_048)])
            ),
          })),
        },
      }),
    ])

    const [result] = await processWorkspaceContext(buildLogContext())

    expectContextWithinItemLimit(result!.content)
    expect(JSON.parse(result!.content)).toMatchObject({
      id: 'log-1',
      contextTruncated: true,
      executionDetailsOmitted: true,
    })
  })

  it('preserves a caller abort before processing current context IDs', async () => {
    const controller = new AbortController()
    controller.abort('Request was already cancelled')

    await expect(
      processContexts([buildMonitorContext()], 'workspace-1', { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError', message: 'Aborted' })
  })

  describe('explicit docs through the real authenticated docs tool', () => {
    // Only storage/config/embedding are controlled seams. The docs tool is NOT mocked.
    const indexed = { chunkId: 'docs-indexed' }
    const vectorRow = {
      chunkId: 'docs-chunk',
      chunkText: 'Actual source-tool projected documentation',
      sourceDocument: 'source-test-document',
      sourceLink: 'https://docs.example.test/cancellation',
      headerText: 'Cancellation',
      headerLevel: 2,
      similarity: 0.9,
    }
    const expectedResult = {
      id: 1,
      title: 'Cancellation',
      url: vectorRow.sourceLink,
      content: vectorRow.chunkText,
      similarity: 0.9,
    }
    function docsContext(): ChatContext {
      return { kind: 'docs', label: 'Docs' }
    }
    function seedIndexedDocs() {
      mockLogRowsQueue.push([indexed], [vectorRow])
    }
    it.each([undefined, 'trusted-workspace'])(
      'forwards the trusted actor, %j scope and exact signal; ignores caller context scope',
      async (workspaceId) => {
        seedIndexedDocs()
        const ctx = Object.assign(docsContext(), {
          userId: 'forged-actor',
          workspaceId: 'forged-workspace',
          nativeReviewBinding: 'forged-marker',
          financialSource: { namespace: 'forged-root', accepted: true },
        })
        const signal = new AbortController().signal
        const { processContextsServer } = await import('./process-contents')
        const result = await processContextsServer(
          [ctx],
          'user-1',
          '@Docs How do I cancel?',
          workspaceId,
          { signal }
        )
        expect(mockGenerateSearchEmbedding).toHaveBeenCalledExactlyOnceWith('How do I cancel?', {
          actorUserId: 'user-1',
          workspaceId,
          signal,
        })
        expect(mockGenerateSearchEmbedding.mock.calls[0][1]).not.toHaveProperty(
          'nativeReviewBinding'
        )
        expect(mockGenerateSearchEmbedding.mock.calls[0][1]).not.toHaveProperty('financialSource')
        expect(mockSelectChain.limit).toHaveBeenNthCalledWith(1, 1)
        expect(mockSelectChain.limit).toHaveBeenNthCalledWith(2, 10)
        expect(result).toEqual([
          { type: 'docs', tag: '@Docs', content: JSON.stringify([expectedResult]) },
        ])
      }
    )
    it('deduplicates explicit docs instead of repeating embedding work', async () => {
      seedIndexedDocs()
      const result = await processContexts([docsContext(), docsContext()], 'workspace-1')
      expect(result).toHaveLength(1)
      expect(mockGenerateSearchEmbedding).toHaveBeenCalledOnce()
      expect(mockDbSelect).toHaveBeenCalledTimes(2)
    })
    it('does not search without docs and preserves a genuine empty index without embedding', async () => {
      expect(await processContexts([])).toEqual([])
      expect(mockDbSelect).not.toHaveBeenCalled()
      expect(mockGenerateSearchEmbedding).not.toHaveBeenCalled()
      expect(await processContexts([docsContext()])).toEqual([
        { type: 'docs', tag: '@Docs', content: '[]' },
      ])
      expect(mockDbSelect).toHaveBeenCalledOnce()
      expect(mockGenerateSearchEmbedding).not.toHaveBeenCalled()
    })
    it('refuses a missing authenticated actor before index or embedding contact', async () => {
      const { processContextsServer } = await import('./process-contents')
      expect(await processContextsServer([docsContext()], '', 'docs')).toEqual([])
      expect(mockDbSelect).not.toHaveBeenCalled()
      expect(mockGenerateSearchEmbedding).not.toHaveBeenCalled()
      expect(mockContextError).toHaveBeenCalledWith(
        'Failed processing context (server)',
        expect.objectContaining({
          error: expect.objectContaining({ message: 'Authenticated embedding actor is required' }),
        })
      )
    })
    it('pre-abort prevents index and embedding contact', async () => {
      const controller = new AbortController()
      controller.abort()
      await expect(
        processContexts([docsContext()], undefined, { signal: controller.signal })
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(mockDbSelect).not.toHaveBeenCalled()
      expect(mockGenerateSearchEmbedding).not.toHaveBeenCalled()
    })
    it('drains the other attached context before reporting mid-embedding cancellation', async () => {
      mockLogRowsQueue.push([indexed])
      const controller = new AbortController()
      let finishSibling!: () => void
      mockReadKnowledgeBaseExecute.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishSibling = resolve
        })
      )
      mockGenerateSearchEmbedding.mockImplementationOnce(async (_query, context) => {
        expect(context.signal).toBe(controller.signal)
        controller.abort()
        const error = new Error('Aborted')
        error.name = 'AbortError'
        throw error
      })
      const rejected = vi.fn()
      const read = processContexts(
        [docsContext(), buildKnowledgeContext('workspace-1')],
        'workspace-1',
        {
          signal: controller.signal,
        }
      ).catch(rejected)
      try {
        await vi.waitFor(() => {
          expect(mockReadKnowledgeBaseExecute).toHaveBeenCalledOnce()
          expect(controller.signal.aborted).toBe(true)
        })
        expect(rejected).not.toHaveBeenCalled()
      } finally {
        finishSibling()
        await read
      }
      expect(rejected).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: 'AbortError' })
      )
      expect(mockGenerateSearchEmbedding).toHaveBeenCalledOnce()
      expect(mockDbSelect).toHaveBeenCalledOnce()
    })
    it('post-search cancellation refuses context delivery after completed embedding', async () => {
      const controller = new AbortController()
      mockSelectChain.limit.mockResolvedValueOnce([indexed]).mockImplementationOnce(async () => {
        controller.abort()
        return [vectorRow]
      })
      await expect(
        processContexts([docsContext()], 'workspace-1', { signal: controller.signal })
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(mockGenerateSearchEmbedding).toHaveBeenCalledOnce()
      expect(mockDbSelect).toHaveBeenCalledTimes(2)
    })
    it('retains ordinary refusal log/skip behavior without retry or invented results', async () => {
      mockLogRowsQueue.push([indexed])
      const denial = new Error('Original embedding financial admission denied')
      mockGenerateSearchEmbedding.mockRejectedValueOnce(denial)
      expect(await processContexts([docsContext()], 'workspace-1')).toEqual([])
      expect(mockGenerateSearchEmbedding).toHaveBeenCalledOnce()
      expect(mockDbSelect).toHaveBeenCalledOnce()
      expect(mockContextError).toHaveBeenCalledWith(
        'Failed processing context (server)',
        expect.objectContaining({ error: denial })
      )
    })
    it('preserves real docs-tool completed embedding accounting on later vector failure', async () => {
      const failure = new Error('Controlled vector read failed after embedding')
      mockSelectChain.limit.mockResolvedValueOnce([indexed]).mockRejectedValueOnce(failure)
      expect(await processContexts([docsContext()], 'workspace-1')).toEqual([])
      expect(mockGenerateSearchEmbedding).toHaveBeenCalledOnce()
      expect(mockContextError).toHaveBeenCalledWith(
        'Failed processing context (server)',
        expect.objectContaining({
          error: expect.objectContaining({
            model: 'source-test/embedding',
            tokens: { prompt: 12, total: 12 },
            cost: { status: 'unavailable' },
            embeddingUsage: { status: 'reported', batches: 1 },
            completedEmbeddings: [[0.25, 0.5]],
          }),
        })
      )
    })
  })
})
