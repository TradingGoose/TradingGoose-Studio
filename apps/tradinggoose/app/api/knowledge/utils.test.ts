/**
 * @vitest-environment node
 *
 * Knowledge Utils Unit Tests
 *
 * This file contains unit tests for the knowledge base utility functions,
 * including access checks, document processing, and embedding generation.
 */
import { document, embedding, knowledgeBase } from '@tradinggoose/db/schema'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockWorkspaceAccess = vi.hoisted(() => vi.fn())

vi.mock('drizzle-orm', () => ({
  and: (...args: any[]) => args,
  asc: (...args: any[]) => args,
  desc: (...args: any[]) => args,
  eq: (...args: any[]) => args,
  inArray: (...args: any[]) => args,
  isNull: (column: unknown) => [column, null],
  sql: (strings: TemplateStringsArray, ...expr: any[]) => ({ strings, expr }),
}))

vi.mock('@/lib/env', () => ({
  env: {},
  getEnv: (key: string) => process.env[key],
  isTruthy: (value: string | boolean | number | undefined) =>
    typeof value === 'string' ? value === 'true' || value === '1' : Boolean(value),
}))

vi.mock('@/lib/permissions/utils', () => ({
  checkWorkspaceAccess: mockWorkspaceAccess,
}))

vi.mock('@/lib/knowledge/documents/document-processor', () => ({
  processDocument: vi.fn().mockResolvedValue({
    chunks: [
      {
        text: 'alpha',
        tokenCount: 1,
        metadata: { startIndex: 0, endIndex: 4 },
      },
      {
        text: 'beta',
        tokenCount: 1,
        metadata: { startIndex: 5, endIndex: 8 },
      },
    ],
    metadata: {
      characterCount: 9,
      tokenCount: 3,
      chunkCount: 2,
    },
  }),
}))

const dbOps: {
  order: string[]
  insertRecords: any[][]
  updatePayloads: any[]
} = {
  order: [],
  insertRecords: [],
  updatePayloads: [],
}

const kbRows: any[] = []
const docRows: any[] = []
const chunkRows: any[] = []
const rowsByTable = new Map<unknown, any[]>([
  [knowledgeBase, kbRows],
  [document, docRows],
  [embedding, chunkRows],
])
const selectWhere = vi.fn()

vi.mock('@/lib/embeddings/utils', () => ({
  generateEmbeddings: vi.fn(async (texts: string[], _scope: unknown, model: string) => ({
    embeddings: texts.map((_, index) => [index + 0.1, index + 0.2]),
    model,
    tokens: { prompt: texts.length, total: texts.length },
    usage: { status: 'reported', batches: 1 },
    cost: { status: 'unavailable' },
  })),
}))

vi.mock('@tradinggoose/db', () => ({
  db: {
    select: (fields?: unknown) => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          selectWhere(table, condition, fields)
          return { limit: (n: number) => rowsByTable.get(table)!.slice(0, n) }
        },
      }),
    }),
    transaction: (run: (tx: unknown) => Promise<unknown>) =>
      run({
        delete: () => ({ where: () => dbOps.order.push('deleteEmbeddings') }),
        insert: () => ({
          values: (rows: unknown[]) => {
            dbOps.order.push('insert')
            dbOps.insertRecords.push(rows)
          },
        }),
        update: () => ({
          set: (values: unknown) => ({
            where: () => {
              dbOps.order.push('update')
              dbOps.updatePayloads.push(values)
            },
          }),
        }),
      }),
  },
}))

import { processDocument } from '@/lib/knowledge/documents/document-processor'
import { processDocumentAsync } from '@/lib/knowledge/documents/service'

vi.mock('@/lib/knowledge/documents/claim', () => ({
  checkDocumentAttempt: vi.fn(),
  writeDocumentAttempt: async (
    _attempt: unknown,
    _payload: unknown,
    _stage: string,
    write: Parameters<typeof import('@/lib/knowledge/documents/claim').writeDocumentAttempt>[3]
  ) => {
    const { db } = await import('@tradinggoose/db')
    await db.transaction((tx) => write(tx, docRows[0]))
    return true
  },
}))
const payload = {
  knowledgeBaseId: 'kb1',
  documentId: 'doc1',
  userId: 'actor-1',
  workspaceId: 'workspace-1',
  requestId: 'id',
  docData: {
    filename: 'file.txt',
    fileUrl: 'https://example.com/file.txt',
    fileSize: 10,
    mimeType: 'text/plain',
  },
  processingOptions: { chunkSize: 512, chunkOverlap: 200, minCharactersPerChunk: 1 },
}
const attempt = { id: 'document_processing:doc1:id' }

import {
  checkChunkAccess,
  checkDocumentAccess,
  checkKnowledgeBaseAccess,
} from '@/app/api/knowledge/utils'

describe('Knowledge Utils', () => {
  beforeEach(() => {
    dbOps.order.length = 0
    dbOps.insertRecords.length = 0
    dbOps.updatePayloads.length = 0
    for (const rows of rowsByTable.values()) rows.length = 0
    vi.clearAllMocks()
    mockWorkspaceAccess.mockResolvedValue({ hasAccess: true, canWrite: true })
  })

  describe('processDocumentAsync', () => {
    it('does not insert completed embeddings after native cancellation', async () => {
      kbRows.push({ id: 'kb1', workspaceId: 'workspace-1', embeddingModel: 'kb-embedding-model' })
      docRows.push({ id: 'doc1', deletedAt: null, processingStatus: 'processing' })
      const controller = new AbortController()
      const { generateEmbeddings } = await import('@/lib/embeddings/utils')
      const generate = vi.mocked(generateEmbeddings).getMockImplementation()!
      vi.mocked(generateEmbeddings).mockImplementationOnce(async (...args) => {
        const result = await generate(...args)
        controller.abort(new Error('Native task cancelled'))
        return result
      })
      await expect(processDocumentAsync(payload, attempt, controller.signal)).rejects.toThrow(
        'Native task cancelled'
      )
      expect(dbOps.insertRecords).toEqual([])
      expect(dbOps.updatePayloads.map((value) => value.processingStatus)).toEqual(['processing'])
    })

    it('resets persisted embeddings before processing native batches', async () => {
      kbRows.push({ id: 'kb1', workspaceId: 'workspace-1', embeddingModel: 'kb-embedding-model' })
      docRows.push({ id: 'doc1', deletedAt: null })

      await processDocumentAsync(payload, attempt)

      expect(processDocument).toHaveBeenCalledExactlyOnceWith(
        'https://example.com/file.txt',
        'file.txt',
        'text/plain',
        'actor-1',
        512,
        200,
        1,
        undefined
      )
      expect(dbOps.order).toEqual(['deleteEmbeddings', 'update', 'insert', 'update'])

      expect(dbOps.updatePayloads[0]).toMatchObject({
        processingStatus: 'processing',
        chunkCount: 0,
      })
      expect(dbOps.updatePayloads[1]).toMatchObject({
        processingStatus: 'completed',
        chunkCount: 2,
      })

      expect(dbOps.insertRecords[0].length).toBe(2)
      expect(dbOps.insertRecords[0][0].embeddingModel).toBe('kb-embedding-model')
      const { generateEmbeddings } = await import('@/lib/embeddings/utils')
      expect(generateEmbeddings).toHaveBeenCalledExactlyOnceWith(
        ['alpha', 'beta'],
        expect.objectContaining({
          actorUserId: 'actor-1',
          workspaceId: 'workspace-1',
          runId: 'embedding-document:doc1:1',
        }),
        'kb-embedding-model'
      )
    })
  })

  describe('checkKnowledgeBaseAccess', () => {
    it.each([
      ['read', false, true],
      ['write', false, false],
      ['write', true, true],
    ] as const)('checks %s access when canWrite is %s', async (permission, canWrite, allowed) => {
      kbRows.push({ id: 'kb1', workspaceId: 'workspace1' })
      mockWorkspaceAccess.mockResolvedValueOnce({ hasAccess: true, canWrite })
      const result = await checkKnowledgeBaseAccess('kb1', 'user1', permission)
      expect(result.hasAccess).toBe(allowed)
      expect(mockWorkspaceAccess).toHaveBeenCalledExactlyOnceWith('workspace1', 'user1')
    })

    it('should return notFound when knowledge base is missing', async () => {
      const result = await checkKnowledgeBaseAccess('missing', 'user1')

      expect(result.hasAccess).toBe(false)
      expect('notFound' in result && result.notFound).toBe(true)
    })
  })

  describe('checkDocumentAccess', () => {
    it('retains the document write projection and knowledge-base scope', async () => {
      kbRows.push({ id: 'kb1', workspaceId: 'workspace1' })
      docRows.push({ id: 'doc1' })
      expect((await checkDocumentAccess('kb1', 'doc1', 'writer', 'write')).hasAccess).toBe(true)
      const [table, condition, fields] = selectWhere.mock.lastCall!
      expect(table).toBe(document)
      expect(condition).toEqual([
        [document.id, 'doc1'],
        [document.knowledgeBaseId, 'kb1'],
        [document.deletedAt, null],
      ])
      expect(fields).toHaveProperty('processingStatus', document.processingStatus)
      expect(fields).not.toHaveProperty('deletedAt')
      expect(fields).not.toHaveProperty('tag1')
    })

    it('should return unauthorized when user mismatch', async () => {
      kbRows.push({ id: 'kb1', userId: 'owner', workspaceId: 'workspace1' })
      mockWorkspaceAccess.mockResolvedValueOnce({ hasAccess: false, canWrite: false })
      const result = await checkDocumentAccess('kb1', 'doc1', 'intruder')

      expect(result.hasAccess).toBe(false)
      if ('reason' in result) {
        expect(result.reason).toBe('Unauthorized knowledge base access')
      }
    })
  })

  describe('checkChunkAccess', () => {
    it('should fail when document is not completed', async () => {
      kbRows.push({ id: 'kb1', userId: 'user1', workspaceId: 'workspace1' })
      docRows.push({ id: 'doc1', knowledgeBaseId: 'kb1', processingStatus: 'processing' })

      const result = await checkChunkAccess('kb1', 'doc1', 'chunk1', 'user1')

      expect(result.hasAccess).toBe(false)
      if ('reason' in result) {
        expect(result.reason).toContain('Document is not ready')
      }
    })

    it('should return success for valid access', async () => {
      kbRows.push({ id: 'kb1', userId: 'user1', workspaceId: 'workspace1' })
      docRows.push({ id: 'doc1', knowledgeBaseId: 'kb1', processingStatus: 'completed' })
      chunkRows.push({ id: 'chunk1', documentId: 'doc1' })

      const result = await checkChunkAccess('kb1', 'doc1', 'chunk1', 'user1')

      expect(result.hasAccess).toBe(true)
      expect(selectWhere).toHaveBeenCalledWith(
        document,
        [
          [document.id, 'doc1'],
          [document.knowledgeBaseId, 'kb1'],
          [document.deletedAt, null],
        ],
        undefined
      )
      expect(selectWhere).toHaveBeenCalledWith(
        embedding,
        [
          [embedding.id, 'chunk1'],
          [embedding.documentId, 'doc1'],
        ],
        undefined
      )
      if ('chunk' in result) {
        expect(result.chunk.id).toBe('chunk1')
      }
    })
  })
})
