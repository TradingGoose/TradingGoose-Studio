import { db } from '@tradinggoose/db'
import { document, embedding, knowledgeBase } from '@tradinggoose/db/schema'
import { and, eq, isNull } from 'drizzle-orm'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'

type AccessibleKnowledgeBase = Pick<
  typeof knowledgeBase.$inferSelect,
  'id' | 'userId' | 'workspaceId' | 'embeddingModel'
>

interface DocumentData {
  id: string
  knowledgeBaseId: string
  filename: string
  fileUrl: string
  fileSize: number
  mimeType: string
  chunkCount: number
  tokenCount: number
  characterCount: number
  processingStatus: string
  processingStartedAt?: Date | null
  processingCompletedAt?: Date | null
  processingError?: string | null
  enabled: boolean
  deletedAt?: Date | null
  uploadedAt: Date
  // Document tags
  tag1?: string | null
  tag2?: string | null
  tag3?: string | null
  tag4?: string | null
  tag5?: string | null
  tag6?: string | null
  tag7?: string | null
}

type KnowledgeBaseAccessCheck =
  | { hasAccess: true; knowledgeBase: AccessibleKnowledgeBase }
  | { hasAccess: false; notFound?: boolean }

type DocumentAccessResult = {
  hasAccess: true
  document: DocumentData
  knowledgeBase: AccessibleKnowledgeBase
}
type AccessDenied = { hasAccess: false; notFound?: boolean; reason: string }
type DocumentAccessCheck = DocumentAccessResult | AccessDenied
type ChunkAccessCheck =
  | (DocumentAccessResult & { chunk: typeof embedding.$inferSelect })
  | AccessDenied

export async function checkKnowledgeBaseAccess(
  knowledgeBaseId: string,
  userId: string,
  permission: 'read' | 'write' = 'read'
): Promise<KnowledgeBaseAccessCheck> {
  const [kb] = await db
    .select({
      id: knowledgeBase.id,
      userId: knowledgeBase.userId,
      workspaceId: knowledgeBase.workspaceId,
      embeddingModel: knowledgeBase.embeddingModel,
    })
    .from(knowledgeBase)
    .where(and(eq(knowledgeBase.id, knowledgeBaseId), isNull(knowledgeBase.deletedAt)))
    .limit(1)

  if (!kb) return { hasAccess: false, notFound: true }
  const access = await checkWorkspaceAccess(kb.workspaceId, userId)
  if (permission === 'write' ? access.canWrite : access.hasAccess)
    return { hasAccess: true, knowledgeBase: kb }
  return { hasAccess: false }
}

export async function checkDocumentAccess(
  knowledgeBaseId: string,
  documentId: string,
  userId: string,
  permission: 'read' | 'write' = 'read'
): Promise<DocumentAccessCheck> {
  const kbAccess = await checkKnowledgeBaseAccess(knowledgeBaseId, userId, permission)

  if (!kbAccess.hasAccess) {
    return {
      hasAccess: false,
      notFound: kbAccess.notFound,
      reason: kbAccess.notFound ? 'Knowledge base not found' : 'Unauthorized knowledge base access',
    }
  }

  const query =
    permission === 'write'
      ? db.select({
          id: document.id,
          filename: document.filename,
          fileUrl: document.fileUrl,
          fileSize: document.fileSize,
          mimeType: document.mimeType,
          chunkCount: document.chunkCount,
          tokenCount: document.tokenCount,
          characterCount: document.characterCount,
          enabled: document.enabled,
          processingStatus: document.processingStatus,
          processingError: document.processingError,
          uploadedAt: document.uploadedAt,
          processingStartedAt: document.processingStartedAt,
          processingCompletedAt: document.processingCompletedAt,
          knowledgeBaseId: document.knowledgeBaseId,
        })
      : db.select()
  const [doc] = await query
    .from(document)
    .where(
      and(
        eq(document.id, documentId),
        eq(document.knowledgeBaseId, knowledgeBaseId),
        isNull(document.deletedAt)
      )
    )
    .limit(1)

  if (!doc) {
    return { hasAccess: false, notFound: true, reason: 'Document not found' }
  }

  return {
    hasAccess: true,
    document: doc,
    knowledgeBase: kbAccess.knowledgeBase,
  }
}

/**
 * Check if a user has access to a chunk within a document and knowledge base
 */
export async function checkChunkAccess(
  knowledgeBaseId: string,
  documentId: string,
  chunkId: string,
  userId: string
): Promise<ChunkAccessCheck> {
  const access = await checkDocumentAccess(knowledgeBaseId, documentId, userId)
  if (!access.hasAccess) return access
  const docData = access.document

  if (docData.processingStatus !== 'completed') {
    return {
      hasAccess: false,
      reason: `Document is not ready for access (status: ${docData.processingStatus})`,
    }
  }

  const chunk = await db
    .select()
    .from(embedding)
    .where(and(eq(embedding.id, chunkId), eq(embedding.documentId, documentId)))
    .limit(1)

  if (chunk.length === 0) {
    return { hasAccess: false, notFound: true, reason: 'Chunk not found' }
  }

  return {
    ...access,
    chunk: chunk[0],
  }
}
