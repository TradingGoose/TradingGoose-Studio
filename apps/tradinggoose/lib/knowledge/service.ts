import { randomUUID } from 'crypto'
import { db } from '@tradinggoose/db'
import {
  document,
  embedding,
  knowledgeBase,
  knowledgeBaseTagDefinitions,
} from '@tradinggoose/db/schema'
import { and, count, eq, inArray, isNull } from 'drizzle-orm'
import {
  checkStorageQuota,
  lockStorageWorkspace,
  withKnowledgeStorage,
} from '@/lib/billing/storage'
import { ENTITY_KIND_KNOWLEDGE_BASE } from '@/lib/copilot/review-sessions/types'
import { enqueueDocumentProcessingJobs } from '@/lib/knowledge/documents/service'
import {
  buildKnowledgeStorageKey,
  copyKnowledgeDocumentFile,
  deleteKnowledgeDocumentFiles,
} from '@/lib/knowledge/documents/storage'
import type {
  ChunkingConfig,
  CreateKnowledgeBaseData,
  KnowledgeBaseWithCounts,
} from '@/lib/knowledge/types'
import { createLogger } from '@/lib/logs/console/logger'
import { checkWorkspaceAccess, getUserEntityPermissions } from '@/lib/permissions/utils'
import { applySavedEntityState } from '@/lib/yjs/server/apply-entity-state'
import { type EntityListBeforeInsert, lockSavedEntityList } from '@/lib/yjs/server/entity-loaders'
import { refreshEntityListSession } from '@/lib/yjs/server/snapshot-bridge'

const logger = createLogger('KnowledgeBaseService')

/**
 * Get knowledge bases that a user can access
 */
export async function getKnowledgeBases(
  userId: string,
  workspaceId: string
): Promise<KnowledgeBaseWithCounts[]> {
  const workspaceAccess = await checkWorkspaceAccess(workspaceId, userId)
  if (!workspaceAccess.hasAccess) {
    return []
  }

  const rows = await db
    .select()
    .from(knowledgeBase)
    .where(and(eq(knowledgeBase.workspaceId, workspaceId), isNull(knowledgeBase.deletedAt)))

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    tokenCount: row.tokenCount,
    embeddingModel: row.embeddingModel,
    embeddingDimension: row.embeddingDimension,
    chunkingConfig: row.chunkingConfig as ChunkingConfig,
    workspaceId: row.workspaceId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }))
}

/**
 * Create a new knowledge base
 */
export async function createKnowledgeBase(
  data: CreateKnowledgeBaseData,
  requestId: string,
  options?: { beforeInsert?: EntityListBeforeInsert }
): Promise<KnowledgeBaseWithCounts> {
  const kbId = randomUUID()
  const now = new Date()

  const newKnowledgeBase = {
    id: kbId,
    name: data.name,
    description: data.description ?? null,
    workspaceId: data.workspaceId,
    userId: data.userId,
    tokenCount: 0,
    embeddingModel: data.embeddingModel,
    embeddingDimension: data.embeddingDimension,
    chunkingConfig: data.chunkingConfig,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }

  const created = {
    id: kbId,
    name: data.name,
    description: data.description ?? null,
    tokenCount: 0,
    embeddingModel: data.embeddingModel,
    embeddingDimension: data.embeddingDimension,
    chunkingConfig: data.chunkingConfig,
    createdAt: now,
    updatedAt: now,
    workspaceId: data.workspaceId,
    docCount: 0,
  }

  await db.transaction(async (tx) => {
    await lockStorageWorkspace(tx, data.workspaceId, data.userId)
    await lockSavedEntityList(tx, 'knowledge_base', data.workspaceId)
    await options?.beforeInsert?.(tx)
    await tx.insert(knowledgeBase).values(newKnowledgeBase)
  })
  await refreshEntityListSession('knowledge_base', data.workspaceId)

  logger.info(`[${requestId}] Created knowledge base: ${data.name} (${kbId})`)
  return created
}

export async function copyKnowledgeBaseToWorkspace(
  sourceKnowledgeBaseId: string,
  targetWorkspaceId: string,
  userId: string,
  requestId: string
): Promise<KnowledgeBaseWithCounts> {
  const hasPermission = await getUserEntityPermissions(userId, 'workspace', targetWorkspaceId)
  if (hasPermission !== 'write' && hasPermission !== 'admin') {
    throw new Error('User does not have permission to create knowledge bases in this workspace')
  }

  const [sourceKnowledgeBase] = await db
    .select()
    .from(knowledgeBase)
    .where(and(eq(knowledgeBase.id, sourceKnowledgeBaseId), isNull(knowledgeBase.deletedAt)))
    .limit(1)

  if (!sourceKnowledgeBase) {
    throw new Error(`Knowledge base ${sourceKnowledgeBaseId} not found`)
  }

  const sourceDocuments = await db
    .select()
    .from(document)
    .where(and(eq(document.knowledgeBaseId, sourceKnowledgeBaseId), isNull(document.deletedAt)))

  const newKnowledgeBaseId = randomUUID()
  // Normalized filenames can share a destination. Accounting uses the largest size per stored URL.
  const sizes = new Map<string, number>()
  for (const { filename, fileSize } of sourceDocuments) {
    const key = buildKnowledgeStorageKey(targetWorkspaceId, newKnowledgeBaseId, filename)
    sizes.set(key, Math.max(sizes.get(key) ?? 0, fileSize))
  }
  const additionalBytes = [...sizes.values()].reduce((sum, size) => sum + size, 0)
  if (additionalBytes > 0) {
    const { error } = await checkStorageQuota(userId, additionalBytes, targetWorkspaceId)
    if (error) throw new Error(error)
  }

  const now = new Date()
  const processingJobs: Parameters<typeof enqueueDocumentProcessingJobs>[0] = []
  const copiedDocuments: Array<{
    sourceDocument: (typeof sourceDocuments)[number]
    fileUrl: string
  }> = []

  const copiedName = `${sourceKnowledgeBase.name} (Copy)`
  const insertCopy = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
    await tx.insert(knowledgeBase).values({
      id: newKnowledgeBaseId,
      userId,
      workspaceId: targetWorkspaceId,
      name: copiedName,
      description: sourceKnowledgeBase.description,
      tokenCount: sourceKnowledgeBase.tokenCount,
      embeddingModel: sourceKnowledgeBase.embeddingModel,
      embeddingDimension: sourceKnowledgeBase.embeddingDimension,
      chunkingConfig: sourceKnowledgeBase.chunkingConfig,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    })

    const tagDefinitions = await tx
      .select()
      .from(knowledgeBaseTagDefinitions)
      .where(eq(knowledgeBaseTagDefinitions.knowledgeBaseId, sourceKnowledgeBaseId))

    if (tagDefinitions.length > 0) {
      await tx.insert(knowledgeBaseTagDefinitions).values(
        tagDefinitions.map((definition) => ({
          id: randomUUID(),
          knowledgeBaseId: newKnowledgeBaseId,
          tagSlot: definition.tagSlot,
          displayName: definition.displayName,
          fieldType: definition.fieldType,
          createdAt: now,
          updatedAt: now,
        }))
      )
    }

    const documentIdMap = new Map<string, string>()
    const documentRecords = copiedDocuments.map(({ sourceDocument, fileUrl }) => {
      const newDocumentId = randomUUID()
      const shouldCopyEmbeddings = sourceDocument.processingStatus === 'completed'
      documentIdMap.set(sourceDocument.id, newDocumentId)

      if (!shouldCopyEmbeddings) {
        processingJobs.push({
          knowledgeBaseId: newKnowledgeBaseId,
          documentId: newDocumentId,
          docData: {
            filename: sourceDocument.filename,
            fileUrl,
            fileSize: sourceDocument.fileSize,
            mimeType: sourceDocument.mimeType,
          },
          processingOptions: {
            chunkSize: (sourceKnowledgeBase.chunkingConfig as ChunkingConfig).maxSize,
            minCharactersPerChunk: (sourceKnowledgeBase.chunkingConfig as ChunkingConfig).minSize,
            chunkOverlap: (sourceKnowledgeBase.chunkingConfig as ChunkingConfig).overlap,
          },
          requestId,
        })
      }

      return {
        id: newDocumentId,
        knowledgeBaseId: newKnowledgeBaseId,
        filename: sourceDocument.filename,
        fileUrl,
        fileSize: sourceDocument.fileSize,
        mimeType: sourceDocument.mimeType,
        chunkCount: shouldCopyEmbeddings ? sourceDocument.chunkCount : 0,
        tokenCount: shouldCopyEmbeddings ? sourceDocument.tokenCount : 0,
        characterCount: shouldCopyEmbeddings ? sourceDocument.characterCount : 0,
        processingStatus: shouldCopyEmbeddings ? 'completed' : 'pending',
        processingStartedAt: null,
        processingCompletedAt: shouldCopyEmbeddings ? now : null,
        processingError: null,
        enabled: sourceDocument.enabled,
        deletedAt: null,
        uploadedAt: now,
        tag1: sourceDocument.tag1,
        tag2: sourceDocument.tag2,
        tag3: sourceDocument.tag3,
        tag4: sourceDocument.tag4,
        tag5: sourceDocument.tag5,
        tag6: sourceDocument.tag6,
        tag7: sourceDocument.tag7,
      }
    })

    if (documentRecords.length > 0) {
      await tx.insert(document).values(documentRecords)
    }

    const completedSourceDocumentIds = copiedDocuments
      .filter(({ sourceDocument }) => sourceDocument.processingStatus === 'completed')
      .map(({ sourceDocument }) => sourceDocument.id)

    if (completedSourceDocumentIds.length > 0) {
      const sourceEmbeddings = await tx
        .select()
        .from(embedding)
        .where(inArray(embedding.documentId, completedSourceDocumentIds))

      if (sourceEmbeddings.length > 0) {
        await tx.insert(embedding).values(
          sourceEmbeddings.map((sourceEmbedding) => ({
            id: randomUUID(),
            knowledgeBaseId: newKnowledgeBaseId,
            documentId: documentIdMap.get(sourceEmbedding.documentId)!,
            chunkIndex: sourceEmbedding.chunkIndex,
            chunkHash: sourceEmbedding.chunkHash,
            content: sourceEmbedding.content,
            contentLength: sourceEmbedding.contentLength,
            tokenCount: sourceEmbedding.tokenCount,
            embedding: sourceEmbedding.embedding,
            embeddingModel: sourceEmbedding.embeddingModel,
            startOffset: sourceEmbedding.startOffset,
            endOffset: sourceEmbedding.endOffset,
            tag1: sourceEmbedding.tag1,
            tag2: sourceEmbedding.tag2,
            tag3: sourceEmbedding.tag3,
            tag4: sourceEmbedding.tag4,
            tag5: sourceEmbedding.tag5,
            tag6: sourceEmbedding.tag6,
            tag7: sourceEmbedding.tag7,
            enabled: sourceEmbedding.enabled,
            createdAt: now,
            updatedAt: now,
          }))
        )
      }
    }
  }

  try {
    for (const sourceDocument of sourceDocuments) {
      copiedDocuments.push({
        sourceDocument,
        fileUrl: await copyKnowledgeDocumentFile({
          sourceFileUrl: sourceDocument.fileUrl,
          targetWorkspaceId,
          targetKnowledgeBaseId: newKnowledgeBaseId,
          filename: sourceDocument.filename,
          mimeType: sourceDocument.mimeType,
        }),
      })
    }

    await db.transaction(async (tx) => {
      const sourceId = sourceKnowledgeBase.workspaceId
      const lockSource = () => lockStorageWorkspace(tx, sourceId, userId, 'read')
      if (sourceId < targetWorkspaceId) await lockSource()
      const payer = await lockStorageWorkspace(tx, targetWorkspaceId, userId)
      if (sourceId > targetWorkspaceId) await lockSource()
      const [base] = await tx
        .select({ id: knowledgeBase.id })
        .from(knowledgeBase)
        .where(
          and(
            eq(knowledgeBase.id, sourceKnowledgeBaseId),
            eq(knowledgeBase.workspaceId, sourceId),
            isNull(knowledgeBase.deletedAt)
          )
        )
      if (!base) throw new Error(`Knowledge base ${sourceKnowledgeBaseId} not found`)
      const live = await tx
        .select({ id: document.id })
        .from(document)
        .where(and(eq(document.knowledgeBaseId, sourceKnowledgeBaseId), isNull(document.deletedAt)))
      const ids = new Set(live.map((row) => row.id))
      if (sourceDocuments.some((doc) => !ids.has(doc.id)))
        throw new Error('Source document deleted during copy')
      await lockSavedEntityList(tx, 'knowledge_base', targetWorkspaceId)
      await withKnowledgeStorage(tx, targetWorkspaceId, payer, 'add', () => insertCopy(tx))
    })
  } catch (error) {
    if (copiedDocuments.length > 0) {
      await deleteKnowledgeDocumentFiles(copiedDocuments.map(({ fileUrl }) => fileUrl))
    }
    throw error
  }

  const copied = {
    id: newKnowledgeBaseId,
    name: copiedName,
    description: sourceKnowledgeBase.description,
    tokenCount: sourceKnowledgeBase.tokenCount,
    embeddingModel: sourceKnowledgeBase.embeddingModel,
    embeddingDimension: sourceKnowledgeBase.embeddingDimension,
    chunkingConfig: sourceKnowledgeBase.chunkingConfig as ChunkingConfig,
    createdAt: now,
    updatedAt: now,
    workspaceId: targetWorkspaceId,
    docCount: sourceDocuments.length,
  }

  await refreshEntityListSession('knowledge_base', targetWorkspaceId)

  if (processingJobs.length > 0) {
    await enqueueDocumentProcessingJobs(processingJobs, requestId, userId)
  }

  logger.info(
    `[${requestId}] Copied knowledge base ${sourceKnowledgeBaseId} to workspace ${targetWorkspaceId} as ${newKnowledgeBaseId}`
  )

  return copied
}

export async function applyKnowledgeBaseMetadata(
  knowledgeBaseId: string,
  actorUserId: string,
  fields: {
    name: string
    description: string
    chunkingConfig: ChunkingConfig
  },
  requestId: string
): Promise<KnowledgeBaseWithCounts> {
  const existing = await getKnowledgeBaseById(knowledgeBaseId)
  if (!existing) {
    throw new Error(`Knowledge base ${knowledgeBaseId} not found`)
  }

  await applySavedEntityState(
    ENTITY_KIND_KNOWLEDGE_BASE,
    knowledgeBaseId,
    existing.workspaceId,
    actorUserId,
    {
      description: fields.description,
      chunkingConfig: fields.chunkingConfig,
    },
    { identity: { name: fields.name } }
  )

  logger.info(`[${requestId}] Applied knowledge base metadata through Yjs: ${knowledgeBaseId}`)

  return (await getKnowledgeBaseById(knowledgeBaseId)) ?? existing
}

/**
 * Get a single knowledge base by ID
 */
export async function getKnowledgeBaseById(
  knowledgeBaseId: string
): Promise<KnowledgeBaseWithCounts | null> {
  const result = await db
    .select({
      id: knowledgeBase.id,
      name: knowledgeBase.name,
      description: knowledgeBase.description,
      tokenCount: knowledgeBase.tokenCount,
      embeddingModel: knowledgeBase.embeddingModel,
      embeddingDimension: knowledgeBase.embeddingDimension,
      chunkingConfig: knowledgeBase.chunkingConfig,
      createdAt: knowledgeBase.createdAt,
      updatedAt: knowledgeBase.updatedAt,
      workspaceId: knowledgeBase.workspaceId,
      docCount: count(document.id),
    })
    .from(knowledgeBase)
    .leftJoin(
      document,
      and(eq(document.knowledgeBaseId, knowledgeBase.id), isNull(document.deletedAt))
    )
    .where(and(eq(knowledgeBase.id, knowledgeBaseId), isNull(knowledgeBase.deletedAt)))
    .groupBy(knowledgeBase.id)
    .limit(1)

  if (result.length === 0) {
    return null
  }

  return {
    ...result[0],
    chunkingConfig: result[0].chunkingConfig as ChunkingConfig,
    docCount: Number(result[0].docCount),
  }
}
