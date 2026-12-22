import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute, mockAuth, mockConsoleLogger } from '@/app/api/__test-utils__/utils'

mockConsoleLogger()
vi.setConfig({ testTimeout: 15000 })

const mocks = vi.hoisted(() => ({
  getKnowledgeBaseById: vi.fn(),
  applyKnowledgeBaseMetadata: vi.fn(),
  checkKnowledgeBaseAccess: vi.fn(),
  deleteSavedEntity: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({ db: {} }))
vi.mock('@/lib/knowledge/service', () => ({
  getKnowledgeBaseById: mocks.getKnowledgeBaseById,
  applyKnowledgeBaseMetadata: mocks.applyKnowledgeBaseMetadata,
}))
vi.mock('@/app/api/knowledge/utils', () => ({
  checkKnowledgeBaseAccess: mocks.checkKnowledgeBaseAccess,
}))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({ deleteSavedEntity: mocks.deleteSavedEntity }))

const mockAuth$ = mockAuth()
const { GET, PUT, DELETE } = await import('./route')

describe('Knowledge Base By ID API Route', () => {
  const mockKnowledgeBase = {
    id: 'kb-123',
    userId: 'user-123',
    name: 'Test Knowledge Base',
    description: 'Test description',
    tokenCount: 100,
    embeddingModel: 'text-embedding-3-small',
    embeddingDimension: 1536,
    chunkingConfig: { maxSize: 1024, minSize: 100, overlap: 200 },
    createdAt: new Date(),
    updatedAt: new Date(),
    workspaceId: 'workspace-123',
    deletedAt: null,
  }

  const request = jsonRoute({ GET, PUT, DELETE }, { id: 'kb-123' })
  beforeEach(() => {
    vi.clearAllMocks()
    mockAuth$.mockAuthenticatedUser()
    mocks.checkKnowledgeBaseAccess.mockResolvedValue({
      hasAccess: true,
      knowledgeBase: mockKnowledgeBase,
    })
  })

  describe('GET /api/knowledge/[id]', () => {
    it('should retrieve knowledge base successfully for authenticated user', async () => {
      mocks.getKnowledgeBaseById.mockResolvedValueOnce(mockKnowledgeBase)
      const data = await request('GET', 200)
      expect(data.success).toBe(true)
      expect(data.data.id).toBe('kb-123')
      expect(data.data.name).toBe('Test Knowledge Base')
      expect(mocks.checkKnowledgeBaseAccess).toHaveBeenCalledWith('kb-123', 'user-123')
      expect(mocks.getKnowledgeBaseById).toHaveBeenCalledWith('kb-123')
    })

    it('should return unauthorized for unauthenticated user', async () => {
      mockAuth$.mockUnauthenticated()
      expect((await request('GET', 401)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent knowledge base', async () => {
      mocks.checkKnowledgeBaseAccess.mockResolvedValue({ hasAccess: false, notFound: true })
      expect((await request('GET', 404)).error).toBe('Knowledge base not found')
    })

    it('should return unauthorized for knowledge base owned by different user', async () => {
      mocks.checkKnowledgeBaseAccess.mockResolvedValue({ hasAccess: false, notFound: false })
      expect((await request('GET', 401)).error).toBe('Unauthorized')
    })

    it('should return not found when service returns null', async () => {
      mocks.getKnowledgeBaseById.mockResolvedValueOnce(null)
      expect((await request('GET', 404)).error).toBe('Knowledge base not found')
    })

    it('should handle database errors', async () => {
      mocks.checkKnowledgeBaseAccess.mockRejectedValueOnce(new Error('Database error'))
      expect((await request('GET', 500)).error).toBe('Failed to fetch knowledge base')
    })
  })

  describe('PUT /api/knowledge/[id]', () => {
    const validUpdateData = {
      name: 'Updated Knowledge Base',
      description: 'Updated description',
    }

    it('should update knowledge base successfully', async () => {
      const updatedKnowledgeBase = { ...mockKnowledgeBase, ...validUpdateData }
      mocks.getKnowledgeBaseById.mockResolvedValueOnce(mockKnowledgeBase)
      mocks.applyKnowledgeBaseMetadata.mockResolvedValueOnce(updatedKnowledgeBase)
      const data = await request('PUT', 200, validUpdateData)
      expect(data.success).toBe(true)
      expect(data.data.name).toBe('Updated Knowledge Base')
      expect(mocks.checkKnowledgeBaseAccess).toHaveBeenCalledWith('kb-123', 'user-123', 'write')
      expect(mocks.applyKnowledgeBaseMetadata).toHaveBeenCalledWith(
        'kb-123',
        'user-123',
        {
          name: validUpdateData.name,
          description: validUpdateData.description,
          chunkingConfig: mockKnowledgeBase.chunkingConfig,
        },
        expect.any(String)
      )
    })

    it('should return unauthorized for unauthenticated user', async () => {
      mockAuth$.mockUnauthenticated()
      expect((await request('PUT', 401, validUpdateData)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent knowledge base', async () => {
      mocks.checkKnowledgeBaseAccess.mockResolvedValue({ hasAccess: false, notFound: true })
      expect((await request('PUT', 404, validUpdateData)).error).toBe('Knowledge base not found')
    })

    it('should validate update data', async () => {
      const invalidData = {
        name: '',
      }
      const data = await request('PUT', 400, invalidData)
      expect(data.error).toBe('Invalid request data')
      expect(data.details).toBeDefined()
    })

    it('should handle database errors during update', async () => {
      mocks.getKnowledgeBaseById.mockResolvedValueOnce(mockKnowledgeBase)
      mocks.applyKnowledgeBaseMetadata.mockRejectedValueOnce(new Error('Yjs apply error'))
      expect((await request('PUT', 500, validUpdateData)).error).toBe(
        'Failed to update knowledge base'
      )
    })
  })

  describe('DELETE /api/knowledge/[id]', () => {
    it('should delete knowledge base successfully', async () => {
      mocks.deleteSavedEntity.mockResolvedValueOnce(true)
      const data = await request('DELETE', 200)
      expect(data.success).toBe(true)
      expect(data.data.message).toBe('Knowledge base deleted successfully')
      expect(mocks.checkKnowledgeBaseAccess).toHaveBeenCalledWith('kb-123', 'user-123', 'write')
      expect(mocks.deleteSavedEntity).toHaveBeenCalledWith(
        'knowledge_base',
        'kb-123',
        'workspace-123',
        'user-123'
      )
    })

    it('should return unauthorized for unauthenticated user', async () => {
      mockAuth$.mockUnauthenticated()
      expect((await request('DELETE', 401)).error).toBe('Unauthorized')
    })

    it('should return not found for non-existent knowledge base', async () => {
      mocks.checkKnowledgeBaseAccess.mockResolvedValue({ hasAccess: false, notFound: true })
      expect((await request('DELETE', 404)).error).toBe('Knowledge base not found')
    })

    it('should return unauthorized for knowledge base owned by different user', async () => {
      mocks.checkKnowledgeBaseAccess.mockResolvedValue({ hasAccess: false, notFound: false })
      expect((await request('DELETE', 401)).error).toBe('Unauthorized')
    })

    it('should handle database errors during delete', async () => {
      mocks.deleteSavedEntity.mockRejectedValueOnce(new Error('Database error'))
      expect((await request('DELETE', 500)).error).toBe('Failed to delete knowledge base')
    })
  })
})
