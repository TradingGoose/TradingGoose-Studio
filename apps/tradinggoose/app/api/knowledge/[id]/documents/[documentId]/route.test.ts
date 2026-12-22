import { beforeEach, describe, expect, it, vi } from 'vitest'
import { recoverInterruptedDocumentsOnRead } from '@/lib/knowledge/documents/claim'
import {
  deleteDocument,
  retryDocumentProcessing,
  updateDocument,
} from '@/lib/knowledge/documents/service'
import { knowledgeBase, mockDocument } from '@/app/api/__test-utils__/knowledge'
import { jsonRoute, mockAuth, mockConsoleLogger } from '@/app/api/__test-utils__/utils'
import { checkDocumentAccess } from '@/app/api/knowledge/utils'

vi.mock('@tradinggoose/db', () => ({ db: {} }))

vi.mock('@/lib/knowledge/documents/claim', () => ({
  recoverInterruptedDocuments: async () => 0,
  recoverInterruptedDocumentsOnRead: vi.fn(async () => 0),
}))

vi.mock('@/app/api/knowledge/utils', () => ({
  checkDocumentAccess: vi.fn(),
}))

vi.mock('@/lib/knowledge/documents/service', () => ({
  updateDocument: vi.fn(),
  deleteDocument: vi.fn(),
  DocumentRetryConflictError: class extends Error {},
  retryDocumentProcessing: vi.fn(),
}))

mockConsoleLogger()

const auth = mockAuth()
const { DELETE, GET, PUT } = await import('./route')

describe('Document By ID API Route', () => {
  const request = jsonRoute({ GET, PUT, DELETE }, { id: 'kb-123', documentId: 'doc-123' })
  beforeEach(() => {
    vi.clearAllMocks()
    auth.mockAuthenticatedUser()
    vi.mocked(checkDocumentAccess).mockResolvedValue({
      hasAccess: true,
      knowledgeBase,
      document: mockDocument,
    })
  })

  describe('GET /api/knowledge/[id]/documents/[documentId]', () => {
    it.each(['completed', 'processing'] as const)(
      'returns the saved %s document for an authorized read',
      async (processingStatus) => {
        vi.mocked(checkDocumentAccess).mockResolvedValue({
          hasAccess: true,
          document: { ...mockDocument, processingStatus },
          knowledgeBase,
        })

        vi.mocked(recoverInterruptedDocumentsOnRead).mockResolvedValueOnce(0)
        const data = await request('GET', 200)
        expect(data.success).toBe(true)
        expect(data.data).toMatchObject({
          id: 'doc-123',
          processingStatus,
          processingError: null,
        })
        expect(recoverInterruptedDocumentsOnRead).toHaveBeenCalledExactlyOnceWith(
          'kb-123',
          'doc-123'
        )
        expect(data.data.filename).toBe('test-document.pdf')
        expect(vi.mocked(checkDocumentAccess)).toHaveBeenCalledWith('kb-123', 'doc-123', 'user-123')
      }
    )

    it('reloads the document after authorized recovery', async () => {
      const allowed = {
        hasAccess: true as const,
        knowledgeBase: { ...knowledgeBase, embeddingModel: 'test' },
        document: mockDocument,
      }
      vi.mocked(checkDocumentAccess)
        .mockResolvedValueOnce({
          ...allowed,
          document: { ...mockDocument, processingStatus: 'processing' },
        })
        .mockResolvedValueOnce({
          ...allowed,
          document: { ...mockDocument, processingStatus: 'failed' },
        })
      vi.mocked(recoverInterruptedDocumentsOnRead).mockResolvedValueOnce(1)
      expect((await request('GET', 200)).data.processingStatus).toBe('failed')
      expect(recoverInterruptedDocumentsOnRead).toHaveBeenCalledExactlyOnceWith('kb-123', 'doc-123')
    })
    it('should return unauthorized for unauthenticated user', async () => {
      auth.mockUnauthenticated()
      expect((await request('GET', 401)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent document', async () => {
      vi.mocked(checkDocumentAccess).mockResolvedValue({
        hasAccess: false,
        notFound: true,
        reason: 'Document not found',
      })
      expect((await request('GET', 404)).error).toBe('Document not found')
    })

    it('should return unauthorized for document without access', async () => {
      vi.mocked(checkDocumentAccess).mockResolvedValue({
        hasAccess: false,
        reason: 'Access denied',
      })
      expect((await request('GET', 401)).error).toBe('Unauthorized')
      expect(recoverInterruptedDocumentsOnRead).not.toHaveBeenCalled()
    })

    it('should handle database errors', async () => {
      vi.mocked(checkDocumentAccess).mockRejectedValue(new Error('Database error'))
      expect((await request('GET', 500)).error).toBe('Failed to fetch document')
    })

    it('returns an error when authorized read recovery fails', async () => {
      vi.mocked(checkDocumentAccess).mockResolvedValue({
        hasAccess: true,
        document: mockDocument,
        knowledgeBase: { ...knowledgeBase, embeddingModel: 'test' },
      })
      vi.mocked(recoverInterruptedDocumentsOnRead).mockRejectedValueOnce(
        new Error('Document recovery failed')
      )
      expect(await request('GET', 500)).toEqual({ error: 'Failed to fetch document' })
      expect(checkDocumentAccess).toHaveBeenCalledOnce()
    })
  })

  describe('PUT /api/knowledge/[id]/documents/[documentId] - Regular Updates', () => {
    const validUpdateData = {
      filename: 'updated-document.pdf',
      enabled: false,
      chunkCount: 10,
      tokenCount: 200,
    }

    it('should update document successfully', async () => {
      const updatedDocument = {
        ...mockDocument,
        ...validUpdateData,
        deletedAt: null,
      }
      vi.mocked(updateDocument).mockResolvedValue(updatedDocument)
      const data = await request('PUT', 200, validUpdateData)
      expect(data.success).toBe(true)
      expect(data.data.filename).toBe('updated-document.pdf')
      expect(data.data.enabled).toBe(false)
      expect(vi.mocked(updateDocument)).toHaveBeenCalledWith(
        'doc-123',
        validUpdateData,
        expect.any(String)
      )
    })

    it('should validate update data', async () => {
      const invalidData = {
        filename: '', // Invalid: empty filename
        chunkCount: -1, // Invalid: negative count
        processingStatus: 'invalid', // Invalid: not in enum
      }
      const data = await request('PUT', 400, invalidData)
      expect(data.error).toBe('Invalid request data')
      expect(data.details).toBeDefined()
    })
  })

  describe('PUT /api/knowledge/[id]/documents/[documentId] - Retry Processing', () => {
    it('should retry processing successfully', async () => {
      const failedDocument = {
        ...mockDocument,
        processingStatus: 'failed',
        processingError: 'Previous processing failed',
      }

      vi.mocked(checkDocumentAccess).mockResolvedValue({
        hasAccess: true,
        document: failedDocument,
        knowledgeBase,
      })

      vi.mocked(retryDocumentProcessing).mockResolvedValue({
        success: true,
        status: 'pending',
        message: 'Document retry processing started',
      })
      const data = await request('PUT', 200, { retryProcessing: true })
      expect(data.success).toBe(true)
      expect(data.data.status).toBe('pending')
      expect(data.data.message).toBe('Document retry processing started')
      expect(vi.mocked(retryDocumentProcessing)).toHaveBeenCalledWith(
        'kb-123',
        'doc-123',
        {
          filename: failedDocument.filename,
          fileUrl: failedDocument.fileUrl,
          fileSize: failedDocument.fileSize,
          mimeType: failedDocument.mimeType,
        },
        expect.any(String),
        'user-123'
      )
    })

    it('should reject retry for non-failed document', async () => {
      expect((await request('PUT', 400, { retryProcessing: true })).error).toBe(
        'Document is not in failed state'
      )
    })
  })

  describe('PUT /api/knowledge/[id]/documents/[documentId] - Authentication & Authorization', () => {
    const validUpdateData = { filename: 'updated-document.pdf' }

    it('should return unauthorized for unauthenticated user', async () => {
      auth.mockUnauthenticated()
      expect((await request('PUT', 401, validUpdateData)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent document', async () => {
      vi.mocked(checkDocumentAccess).mockResolvedValue({
        hasAccess: false,
        notFound: true,
        reason: 'Document not found',
      })
      expect((await request('PUT', 404, validUpdateData)).error).toBe('Document not found')
    })

    it('should handle database errors during update', async () => {
      vi.mocked(updateDocument).mockRejectedValue(new Error('Database error'))
      expect((await request('PUT', 500, validUpdateData)).error).toBe('Failed to update document')
    })
  })

  describe('DELETE /api/knowledge/[id]/documents/[documentId]', () => {
    it('should delete document successfully', async () => {
      vi.mocked(deleteDocument).mockResolvedValue({
        success: true,
        message: 'Document deleted successfully',
      })
      const data = await request('DELETE', 200)
      expect(data.success).toBe(true)
      expect(data.data.message).toBe('Document deleted successfully')
      expect(deleteDocument).toHaveBeenCalledWith('kb-123', 'doc-123', expect.any(String), {
        userId: 'user-123',
        workspaceId: knowledgeBase.workspaceId,
      })
    })

    it('should return unauthorized for unauthenticated user', async () => {
      auth.mockUnauthenticated()
      expect((await request('DELETE', 401)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent document', async () => {
      vi.mocked(checkDocumentAccess).mockResolvedValue({
        hasAccess: false,
        notFound: true,
        reason: 'Document not found',
      })
      expect((await request('DELETE', 404)).error).toBe('Document not found')
    })

    it('should return unauthorized for document without access', async () => {
      vi.mocked(checkDocumentAccess).mockResolvedValue({
        hasAccess: false,
        reason: 'Access denied',
      })
      expect((await request('DELETE', 401)).error).toBe('Unauthorized')
    })

    it('should handle database errors during deletion', async () => {
      vi.mocked(deleteDocument).mockRejectedValue(new Error('Database error'))
      expect((await request('DELETE', 500)).error).toBe('Failed to delete document')
    })
  })
})
