import { randomUUID } from 'crypto'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { checkSessionOrInternalAuth } from '@/lib/auth/hybrid'
import { authorizeWorkflowScope } from '@/lib/auth/workflow-scope'
import { recoverInterruptedDocumentsOnRead } from '@/lib/knowledge/documents/claim'
import {
  bulkDocumentOperation,
  createDocumentRecords,
  enqueueDocumentProcessingJobs,
  getDocuments,
} from '@/lib/knowledge/documents/service'
import type { DocumentSortField, SortOrder } from '@/lib/knowledge/documents/types'
import { createLogger } from '@/lib/logs/console/logger'
import { TriggerExecutionUnavailableError } from '@/lib/trigger/settings'
import { checkKnowledgeBaseAccess } from '@/app/api/knowledge/utils'

const logger = createLogger('DocumentsAPI')

const CreateDocumentSchema = z.object({
  filename: z.string().min(1, 'Filename is required'),
  fileUrl: z.string().url('File URL must be valid'),
  fileSize: z.number().min(1, 'File size must be greater than 0'),
  mimeType: z.string().min(1, 'MIME type is required'),
  // Document tag slots for filtering
  tag1: z.string().optional(),
  tag2: z.string().optional(),
  tag3: z.string().optional(),
  tag4: z.string().optional(),
  tag5: z.string().optional(),
  tag6: z.string().optional(),
  tag7: z.string().optional(),
  // Structured tag data
  documentTagsData: z.string().optional(),
})

const BulkCreateDocumentsSchema = z.object({
  documents: z.array(CreateDocumentSchema),
  processingOptions: z.object({
    chunkSize: z.number().min(100).max(4000),
    minCharactersPerChunk: z.number().min(1).max(2000),
    chunkOverlap: z.number().min(0).max(500),
  }),
  bulk: z.literal(true),
})

const BulkUpdateDocumentsSchema = z.object({
  operation: z.enum(['enable', 'disable', 'delete']),
  documentIds: z
    .array(z.string())
    .min(1, 'At least one document ID is required')
    .max(100, 'Cannot operate on more than 100 documents at once'),
})

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const requestId = randomUUID().slice(0, 8)
  const { id: knowledgeBaseId } = await params

  try {
    const session = await getSession()
    if (!session?.user?.id) {
      logger.warn(`[${requestId}] Unauthorized documents access attempt`)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const accessCheck = await checkKnowledgeBaseAccess(knowledgeBaseId, session.user.id)

    if (!accessCheck.hasAccess) {
      if ('notFound' in accessCheck && accessCheck.notFound) {
        logger.warn(`[${requestId}] Knowledge base not found: ${knowledgeBaseId}`)
        return NextResponse.json({ error: 'Knowledge base not found' }, { status: 404 })
      }
      logger.warn(
        `[${requestId}] User ${session.user.id} attempted to access unauthorized knowledge base documents ${knowledgeBaseId}`
      )
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const url = new URL(req.url)
    const includeDisabled = url.searchParams.get('includeDisabled') === 'true'
    const search = url.searchParams.get('search') || undefined
    const limit = Number.parseInt(url.searchParams.get('limit') || '50')
    const offset = Number.parseInt(url.searchParams.get('offset') || '0')
    const sortByParam = url.searchParams.get('sortBy')
    const sortOrderParam = url.searchParams.get('sortOrder')

    // Validate sort parameters
    const validSortFields: DocumentSortField[] = [
      'filename',
      'fileSize',
      'tokenCount',
      'chunkCount',
      'uploadedAt',
      'processingStatus',
    ]
    const validSortOrders: SortOrder[] = ['asc', 'desc']

    const sortBy =
      sortByParam && validSortFields.includes(sortByParam as DocumentSortField)
        ? (sortByParam as DocumentSortField)
        : undefined
    const sortOrder =
      sortOrderParam && validSortOrders.includes(sortOrderParam as SortOrder)
        ? (sortOrderParam as SortOrder)
        : undefined

    await recoverInterruptedDocumentsOnRead(knowledgeBaseId)
    const result = await getDocuments(
      knowledgeBaseId,
      {
        includeDisabled,
        search,
        limit,
        offset,
        ...(sortBy && { sortBy }),
        ...(sortOrder && { sortOrder }),
      },
      requestId
    )

    return NextResponse.json({
      success: true,
      data: {
        documents: result.documents,
        pagination: result.pagination,
      },
    })
  } catch (error) {
    logger.error(`[${requestId}] Error fetching documents`, error)
    return NextResponse.json({ error: 'Failed to fetch documents' }, { status: 500 })
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const requestId = randomUUID().slice(0, 8)
  const { id: knowledgeBaseId } = await params

  try {
    const body = await req.json()
    const { workflowId } = body

    logger.info(`[${requestId}] Knowledge base document creation request`, {
      knowledgeBaseId,
      workflowId,
      hasWorkflowId: !!workflowId,
      bodyKeys: Object.keys(body),
    })

    const auth = await checkSessionOrInternalAuth(req, { requireWorkflowId: false })
    if (!auth.success || !auth.userId)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const userId = auth.userId
    let workflowWorkspaceId: string | undefined
    if (workflowId !== undefined) {
      if (typeof workflowId !== 'string' || !workflowId.trim())
        return NextResponse.json({ error: 'Invalid workflowId' }, { status: 400 })
      const scope = await authorizeWorkflowScope(auth, workflowId, 'read')
      if (!scope.ok) return NextResponse.json({ error: scope.error }, { status: scope.status })
      workflowWorkspaceId = scope.workspaceId
    }

    const accessCheck = await checkKnowledgeBaseAccess(knowledgeBaseId, userId, 'write')

    if (!accessCheck.hasAccess) {
      if ('notFound' in accessCheck && accessCheck.notFound) {
        logger.warn(`[${requestId}] Knowledge base not found: ${knowledgeBaseId}`)
        return NextResponse.json({ error: 'Knowledge base not found' }, { status: 404 })
      }
      logger.warn(
        `[${requestId}] User ${userId} attempted to create document in unauthorized knowledge base ${knowledgeBaseId}`
      )
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (workflowWorkspaceId && workflowWorkspaceId !== accessCheck.knowledgeBase.workspaceId)
      return NextResponse.json(
        { error: 'Knowledge base is outside the workflow workspace' },
        { status: 403 }
      )

    const actor = { userId, workspaceId: accessCheck.knowledgeBase.workspaceId }
    if (body.bulk === true) {
      try {
        const validatedData = BulkCreateDocumentsSchema.parse(body)

        const createdDocuments = await createDocumentRecords(
          validatedData.documents,
          knowledgeBaseId,
          requestId,
          actor
        )

        logger.info(
          `[${requestId}] Queueing ${createdDocuments.length} document pending executions`
        )

        // Track bulk document upload
        try {
          const { trackPlatformEvent } = await import('@/lib/telemetry/tracer')
          trackPlatformEvent('platform.knowledge_base.documents_uploaded', {
            'knowledge_base.id': knowledgeBaseId,
            'documents.count': createdDocuments.length,
            'documents.upload_type': 'bulk',
            'processing.chunk_size': validatedData.processingOptions.chunkSize,
          })
        } catch (_e) {
          // Silently fail
        }

        const taskIds = await enqueueDocumentProcessingJobs(
          createdDocuments.map((doc) => ({
            knowledgeBaseId,
            documentId: doc.documentId,
            docData: {
              filename: doc.filename,
              fileUrl: doc.fileUrl,
              fileSize: doc.fileSize,
              mimeType: doc.mimeType,
            },
            processingOptions: {
              chunkSize: validatedData.processingOptions.chunkSize,
              minCharactersPerChunk: validatedData.processingOptions.minCharactersPerChunk,
              chunkOverlap: validatedData.processingOptions.chunkOverlap,
            },
            requestId,
          })),
          requestId,
          userId
        )

        return NextResponse.json({
          success: true,
          data: {
            total: createdDocuments.length,
            documentsCreated: createdDocuments.map((doc, index) => ({
              documentId: doc.documentId,
              filename: doc.filename,
              status: 'pending',
              taskId: taskIds[index] ?? null,
            })),
          },
        })
      } catch (validationError) {
        if (validationError instanceof z.ZodError) {
          logger.warn(`[${requestId}] Invalid bulk processing request data`, {
            errors: validationError.issues,
          })
          return NextResponse.json(
            { error: 'Invalid request data', details: validationError.issues },
            { status: 400 }
          )
        }
        throw validationError
      }
    } else {
      try {
        const validatedData = CreateDocumentSchema.parse(body)

        const [newDocument] = await createDocumentRecords(
          [validatedData],
          knowledgeBaseId,
          requestId,
          actor
        )

        if (!newDocument) {
          throw new Error('Document was not created')
        }

        const [taskId] = await enqueueDocumentProcessingJobs(
          [
            {
              knowledgeBaseId,
              documentId: newDocument.documentId,
              docData: {
                filename: newDocument.filename,
                fileUrl: newDocument.fileUrl,
                fileSize: newDocument.fileSize,
                mimeType: newDocument.mimeType,
              },
              processingOptions: {
                chunkSize: 1024,
                minCharactersPerChunk: 1,
                chunkOverlap: 200,
              },
              requestId,
            },
          ],
          requestId,
          userId
        )

        // Track single document upload
        try {
          const { trackPlatformEvent } = await import('@/lib/telemetry/tracer')
          trackPlatformEvent('platform.knowledge_base.documents_uploaded', {
            'knowledge_base.id': knowledgeBaseId,
            'documents.count': 1,
            'documents.upload_type': 'single',
            'document.mime_type': validatedData.mimeType,
            'document.file_size': validatedData.fileSize,
          })
        } catch (_e) {
          // Silently fail
        }

        return NextResponse.json({
          success: true,
          data: {
            id: newDocument.documentId,
            knowledgeBaseId,
            filename: newDocument.filename,
            fileUrl: newDocument.fileUrl,
            fileSize: newDocument.fileSize,
            mimeType: newDocument.mimeType,
            chunkCount: 0,
            tokenCount: 0,
            characterCount: 0,
            enabled: true,
            uploadedAt: newDocument.uploadedAt ?? new Date(),
            tag1: newDocument.tag1 ?? null,
            tag2: newDocument.tag2 ?? null,
            tag3: newDocument.tag3 ?? null,
            tag4: newDocument.tag4 ?? null,
            tag5: newDocument.tag5 ?? null,
            tag6: newDocument.tag6 ?? null,
            tag7: newDocument.tag7 ?? null,
            status: 'pending',
            taskId,
          },
        })
      } catch (validationError) {
        if (validationError instanceof z.ZodError) {
          logger.warn(`[${requestId}] Invalid document data`, {
            errors: validationError.issues,
          })
          return NextResponse.json(
            { error: 'Invalid request data', details: validationError.issues },
            { status: 400 }
          )
        }
        throw validationError
      }
    }
  } catch (error) {
    if (error instanceof TriggerExecutionUnavailableError) {
      logger.error(`[${requestId}] Document processing blocked`, { error: error.message })
      return NextResponse.json({ error: error.message }, { status: error.statusCode })
    }

    logger.error(`[${requestId}] Error creating document`, error)

    // Check if it's a storage limit error
    const documentCreationFailure =
      error instanceof Error ? error.message : 'Failed to create document'
    const isStorageLimitError =
      documentCreationFailure.includes('Storage limit exceeded') ||
      documentCreationFailure.includes('storage limit')

    return NextResponse.json(
      { error: documentCreationFailure },
      { status: isStorageLimitError ? 413 : 500 }
    )
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const requestId = randomUUID().slice(0, 8)
  const { id: knowledgeBaseId } = await params

  try {
    const session = await getSession()
    if (!session?.user?.id) {
      logger.warn(`[${requestId}] Unauthorized bulk document operation attempt`)
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const accessCheck = await checkKnowledgeBaseAccess(knowledgeBaseId, session.user.id, 'write')

    if (!accessCheck.hasAccess) {
      if ('notFound' in accessCheck && accessCheck.notFound) {
        logger.warn(`[${requestId}] Knowledge base not found: ${knowledgeBaseId}`)
        return NextResponse.json({ error: 'Knowledge base not found' }, { status: 404 })
      }
      logger.warn(
        `[${requestId}] User ${session.user.id} attempted to perform bulk operation on unauthorized knowledge base ${knowledgeBaseId}`
      )
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json()

    try {
      const validatedData = BulkUpdateDocumentsSchema.parse(body)
      const { operation, documentIds } = validatedData

      try {
        const result = await bulkDocumentOperation(
          knowledgeBaseId,
          operation,
          documentIds,
          requestId,
          { userId: session.user.id, workspaceId: accessCheck.knowledgeBase.workspaceId }
        )

        return NextResponse.json({
          success: true,
          data: {
            operation,
            successCount: result.successCount,
            updatedDocuments: result.updatedDocuments,
          },
        })
      } catch (error) {
        if (error instanceof Error && error.message === 'No valid documents found to update') {
          return NextResponse.json({ error: 'No valid documents found to update' }, { status: 404 })
        }
        throw error
      }
    } catch (validationError) {
      if (validationError instanceof z.ZodError) {
        logger.warn(`[${requestId}] Invalid bulk operation data`, {
          errors: validationError.issues,
        })
        return NextResponse.json(
          { error: 'Invalid request data', details: validationError.issues },
          { status: 400 }
        )
      }
      throw validationError
    }
  } catch (error) {
    logger.error(`[${requestId}] Error in bulk document operation`, error)
    return NextResponse.json({ error: 'Failed to perform bulk operation' }, { status: 500 })
  }
}
