import { beforeEach, describe, expect, it, vi } from 'vitest'
import { recoverInterruptedDocumentsOnRead } from '@/lib/knowledge/documents/claim'
import {
  bulkDocumentOperation,
  createDocumentRecords,
  enqueueDocumentProcessingJobs,
  getDocuments,
} from '@/lib/knowledge/documents/service'
import { knowledgeBase, mockDocument } from '@/app/api/__test-utils__/knowledge'
import { jsonRoute, mockAuth, mockConsoleLogger } from '@/app/api/__test-utils__/utils'
import { checkKnowledgeBaseAccess } from '@/app/api/knowledge/utils'

vi.mock('@tradinggoose/db', () => ({ db: {} }))
vi.mock('@/lib/knowledge/documents/claim', () => ({
  recoverInterruptedDocumentsOnRead: vi.fn(async () => 0),
}))

vi.mock('@/lib/auth/hybrid', () => ({
  checkSessionOrInternalAuth: async () => {
    const { getSession } = await import('@/lib/auth')
    const session = await getSession()
    return { success: !!session?.user?.id, userId: session?.user?.id }
  },
}))

vi.mock('@/app/api/knowledge/utils', () => ({
  checkKnowledgeBaseAccess: vi.fn(),
}))

vi.mock('@/lib/knowledge/documents/service', () => ({
  getDocuments: vi.fn(),
  bulkDocumentOperation: vi.fn(),
  createDocumentRecords: vi.fn(),
  enqueueDocumentProcessingJobs: vi.fn(),
}))

mockConsoleLogger()

const auth = mockAuth()
const { GET, POST, PATCH } = await import('./route')

describe('Knowledge Base Documents API Route', () => {
  const validDocumentData = {
    filename: 'test-document.pdf',
    fileUrl: 'https://example.com/test-document.pdf',
    fileSize: 1024,
    mimeType: 'application/pdf',
  }
  const request = jsonRoute({ GET, POST, PATCH }, { id: 'kb-123' })
  beforeEach(() => {
    vi.clearAllMocks()
    auth.mockAuthenticatedUser()
    vi.mocked(checkKnowledgeBaseAccess).mockResolvedValue({ hasAccess: true, knowledgeBase })
  })

  it('binds bulk deletion to the authenticated actor and authorized workspace', async () => {
    vi.mocked(bulkDocumentOperation).mockResolvedValueOnce({
      success: true,
      successCount: 1,
      updatedDocuments: [{ id: 'doc' }],
    })
    await request('PATCH', 200, { operation: 'delete', documentIds: ['doc'] })
    expect(bulkDocumentOperation).toHaveBeenCalledWith(
      'kb-123',
      'delete',
      ['doc'],
      expect.any(String),
      { userId: 'user-123', workspaceId: knowledgeBase.workspaceId }
    )
  })

  describe('GET /api/knowledge/[id]/documents', () => {
    it.each(['completed', 'processing'] as const)(
      'returns saved %s documents for an authorized read',
      async (processingStatus) => {
        vi.mocked(recoverInterruptedDocumentsOnRead).mockResolvedValueOnce(0)
        vi.mocked(getDocuments).mockResolvedValue({
          documents: [{ ...mockDocument, processingStatus }],
          pagination: {
            total: 1,
            limit: 50,
            offset: 0,
            hasMore: false,
          },
        })
        const data = await request('GET', 200)
        expect(data.success).toBe(true)
        expect(data.data.documents).toHaveLength(1)
        expect(data.data.documents[0]).toMatchObject({
          id: 'doc-123',
          processingStatus,
          processingError: null,
        })
        expect(recoverInterruptedDocumentsOnRead).toHaveBeenCalledExactlyOnceWith('kb-123')
        expect(vi.mocked(checkKnowledgeBaseAccess)).toHaveBeenCalledWith('kb-123', 'user-123')
        expect(vi.mocked(getDocuments)).toHaveBeenCalledWith(
          'kb-123',
          {
            includeDisabled: false,
            search: undefined,
            limit: 50,
            offset: 0,
          },
          expect.any(String)
        )
      }
    )

    it('should include disabled documents when requested', async () => {
      vi.mocked(getDocuments).mockResolvedValue({
        documents: [mockDocument],
        pagination: {
          total: 1,
          limit: 50,
          offset: 0,
          hasMore: false,
        },
      })

      const url = 'http://localhost:3000/api/knowledge/kb-123/documents?includeDisabled=true'
      const req = new Request(url, { method: 'GET' }) as any

      const response = await GET(req, { params: Promise.resolve({ id: 'kb-123' }) })
      expect(response.status).toBe(200)
      expect(vi.mocked(getDocuments)).toHaveBeenCalledWith(
        'kb-123',
        {
          includeDisabled: true,
          search: undefined,
          limit: 50,
          offset: 0,
        },
        expect.any(String)
      )
    })

    it('should return unauthorized for unauthenticated user', async () => {
      auth.mockUnauthenticated()
      expect((await request('GET', 401)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent knowledge base', async () => {
      vi.mocked(checkKnowledgeBaseAccess).mockResolvedValue({ hasAccess: false, notFound: true })
      expect((await request('GET', 404)).error).toBe('Knowledge base not found')
    })

    it('should return unauthorized for knowledge base without access', async () => {
      vi.mocked(checkKnowledgeBaseAccess).mockResolvedValue({ hasAccess: false })
      expect((await request('GET', 401)).error).toBe('Unauthorized')
      expect(recoverInterruptedDocumentsOnRead).not.toHaveBeenCalled()
    })

    it('should handle database errors', async () => {
      vi.mocked(getDocuments).mockRejectedValue(new Error('Database error'))
      expect((await request('GET', 500)).error).toBe('Failed to fetch documents')
    })

    it('returns an error when authorized read recovery fails', async () => {
      vi.mocked(recoverInterruptedDocumentsOnRead).mockRejectedValueOnce(
        new Error('Document recovery failed')
      )
      expect(await request('GET', 500)).toEqual({ error: 'Failed to fetch documents' })
      expect(getDocuments).not.toHaveBeenCalled()
    })
  })

  describe('POST /api/knowledge/[id]/documents - Single Document', () => {
    it('should create single document successfully', async () => {
      const createdDocument = {
        ...validDocumentData,
        documentId: 'doc-123',
        uploadedAt: new Date(),
      }
      vi.mocked(createDocumentRecords).mockResolvedValue([createdDocument])
      vi.mocked(enqueueDocumentProcessingJobs).mockResolvedValue(['pending-document-1'])
      const data = await request('POST', 200, validDocumentData)
      expect(data.success).toBe(true)
      expect(data.data.filename).toBe(validDocumentData.filename)
      expect(data.data.fileUrl).toBe(validDocumentData.fileUrl)
      expect(data.data.status).toBe('pending')
      expect(data.data.taskId).toBe('pending-document-1')
      expect(vi.mocked(createDocumentRecords)).toHaveBeenCalledWith(
        [validDocumentData],
        'kb-123',
        expect.any(String),
        { userId: 'user-123', workspaceId: knowledgeBase.workspaceId }
      )
      expect(vi.mocked(enqueueDocumentProcessingJobs)).toHaveBeenCalled()
    })

    it('should validate single document data', async () => {
      const invalidData = {
        filename: '', // Invalid: empty filename
        fileUrl: 'invalid-url', // Invalid: not a valid URL
        fileSize: 0, // Invalid: size must be > 0
        mimeType: '', // Invalid: empty mime type
      }
      const data = await request('POST', 400, invalidData)
      expect(data.error).toBe('Invalid request data')
      expect(data.details).toBeDefined()
    })
  })

  describe('POST /api/knowledge/[id]/documents - Bulk Documents', () => {
    const validBulkData = {
      bulk: true,
      documents: [
        {
          filename: 'doc1.pdf',
          fileUrl: 'https://example.com/doc1.pdf',
          fileSize: 1024,
          mimeType: 'application/pdf',
        },
        {
          filename: 'doc2.pdf',
          fileUrl: 'https://example.com/doc2.pdf',
          fileSize: 2048,
          mimeType: 'application/pdf',
        },
      ],
      processingOptions: {
        chunkSize: 1024,
        minCharactersPerChunk: 100,
        chunkOverlap: 200,
      },
    }

    it('should create bulk documents successfully', async () => {
      const createdDocuments = validBulkData.documents.map((doc, i) => ({
        ...doc,
        documentId: `doc-${i + 1}`,
      }))

      vi.mocked(createDocumentRecords).mockResolvedValue(createdDocuments)
      vi.mocked(enqueueDocumentProcessingJobs).mockResolvedValue(['pending-doc-1', 'pending-doc-2'])
      const data = await request('POST', 200, validBulkData)
      expect(data.success).toBe(true)
      expect(data.data.total).toBe(2)
      expect(data.data.documentsCreated).toHaveLength(2)
      expect(data.data.documentsCreated[0].taskId).toBe('pending-doc-1')
      expect(data.data.documentsCreated[1].taskId).toBe('pending-doc-2')
      expect(vi.mocked(createDocumentRecords)).toHaveBeenCalledWith(
        validBulkData.documents,
        'kb-123',
        expect.any(String),
        { userId: 'user-123', workspaceId: knowledgeBase.workspaceId }
      )
      expect(vi.mocked(enqueueDocumentProcessingJobs)).toHaveBeenCalled()
    })

    it('should validate bulk document data', async () => {
      const invalidBulkData = {
        bulk: true,
        documents: [
          {
            filename: '', // Invalid: empty filename
            fileUrl: 'invalid-url',
            fileSize: 0,
            mimeType: '',
          },
        ],
        processingOptions: {
          chunkSize: 50, // Invalid: too small
          minCharactersPerChunk: 0, // Invalid: too small
          chunkOverlap: 1000, // Invalid: too large
        },
      }
      const data = await request('POST', 400, invalidBulkData)
      expect(data.error).toBe('Invalid request data')
      expect(data.details).toBeDefined()
    })

    it('should handle processing errors gracefully', async () => {
      const createdDocuments = [{ ...validBulkData.documents[0], documentId: 'doc-1' }]

      vi.mocked(createDocumentRecords).mockResolvedValue(createdDocuments)
      vi.mocked(enqueueDocumentProcessingJobs).mockResolvedValue(['pending-doc-1'])
      const data = await request('POST', 200, validBulkData)
      expect(data.success).toBe(true)
    })
  })

  describe('POST /api/knowledge/[id]/documents - Authentication & Authorization', () => {
    it('should return unauthorized for unauthenticated user', async () => {
      auth.mockUnauthenticated()
      expect((await request('POST', 401, validDocumentData)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent knowledge base', async () => {
      vi.mocked(checkKnowledgeBaseAccess).mockResolvedValue({ hasAccess: false, notFound: true })
      expect((await request('POST', 404, validDocumentData)).error).toBe('Knowledge base not found')
    })

    it('should return unauthorized for knowledge base without access', async () => {
      vi.mocked(checkKnowledgeBaseAccess).mockResolvedValue({ hasAccess: false })
      expect((await request('POST', 401, validDocumentData)).error).toBe('Unauthorized')
    })

    it('should handle database errors during creation', async () => {
      vi.mocked(createDocumentRecords).mockRejectedValue(new Error('Database error'))
      expect((await request('POST', 500, validDocumentData)).error).toBe('Database error')
    })
  })
})
