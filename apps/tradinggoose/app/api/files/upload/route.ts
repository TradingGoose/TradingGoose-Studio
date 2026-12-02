import { type NextRequest, NextResponse } from 'next/server'
import { createLogger } from '@/lib/logs/console/logger'
import '@/lib/uploads/core/setup.server'
import { getSession } from '@/lib/auth'
import { buildKnowledgeStorageKey } from '@/lib/knowledge/documents/storage'
import { profileImagePath, removeUnusedProfileImage } from '@/lib/uploads/contexts/profile-images'
import {
  buildProfilePictureKey,
  getUploadStorageContext,
} from '@/lib/uploads/contexts/profile-pictures'
import type { StorageContext } from '@/lib/uploads/core/config-resolver'
import { getStorageProvider } from '@/lib/uploads/core/setup'
import { createUploadToken, verifyUploadToken } from '@/lib/uploads/core/upload-token'
import { withStorageContext } from '@/lib/uploads/utils/storage-path'
import { resolveUploadContext, validateUploadRequest } from '@/lib/uploads/utils/validation'
import { hasWorkflowWriteAccess, readWorkflowAccessContext } from '@/lib/workflows/utils'
import {
  createErrorResponse,
  createOptionsResponse,
  InvalidRequestError,
} from '@/app/api/files/utils'

const ALLOWED_EXTENSIONS = new Set([
  'pdf',
  'doc',
  'docx',
  'txt',
  'md',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'csv',
  'xlsx',
  'xls',
  'json',
  'yaml',
  'yml',
])

/**
 * Validates file extension against allowlist
 */
function validateFileExtension(filename: string): boolean {
  const extension = filename.split('.').pop()?.toLowerCase()
  if (!extension) return false
  return ALLOWED_EXTENSIONS.has(extension)
}

function validateGeneralFileExtension(filename: string) {
  if (validateFileExtension(filename)) return null

  const extension = filename.split('.').pop()?.toLowerCase() || 'unknown'
  return `File type '${extension}' is not allowed. Allowed types: ${Array.from(ALLOWED_EXTENSIONS).join(', ')}`
}

function getUploadContext(request: NextRequest): StorageContext {
  const requestUrl = new URL(request.url)
  return resolveUploadContext(requestUrl.searchParams.get('type'))
}

function validateFileForContext(file: File, context: StorageContext): string | null {
  const contentType = file.type || 'application/octet-stream'

  if (context === 'general') {
    return validateGeneralFileExtension(file.name)
  }

  const validationError = validateUploadRequest({
    fileName: file.name,
    contentType,
    fileSize: file.size,
    context,
  })

  return validationError?.message ?? null
}

export const dynamic = 'force-dynamic'

const logger = createLogger('FilesUploadAPI')

export async function POST(request: NextRequest) {
  try {
    const session = await getSession()
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const formData = await request.formData()

    const files = formData.getAll('file') as File[]

    if (!files || files.length === 0) {
      throw new InvalidRequestError('No files provided')
    }

    const workflowId = String(formData.get('workflowId') ?? '').trim()
    const executionId = String(formData.get('executionId') ?? '').trim()
    const workspaceId = String(formData.get('workspaceId') ?? '').trim()
    const knowledgeBaseId = String(formData.get('knowledgeBaseId') ?? '').trim()
    const uploadContext = getUploadContext(request)
    if (request.nextUrl.searchParams.get('type') === 'copilot')
      throw new InvalidRequestError('Copilot images are sent inline with the conversation')
    const isExecutionUpload = formData.has('workflowId') || formData.has('executionId')
    if (
      uploadContext === 'profile-pictures' &&
      (isExecutionUpload || workspaceId || knowledgeBaseId)
    ) {
      throw new InvalidRequestError('Profile pictures must be uploaded for the signed-in user')
    }
    const storageContext = getUploadStorageContext(uploadContext)
    let executionUploadContext:
      | { workflowId: string; executionId: string; workspaceId: string }
      | undefined

    if (isExecutionUpload) {
      if (uploadContext === 'knowledge-base' || formData.has('knowledgeBaseId')) {
        throw new InvalidRequestError(
          'Execution-scoped and knowledge-base upload contexts cannot be combined'
        )
      }
      if (!workflowId || !executionId || !workspaceId) {
        throw new InvalidRequestError(
          'workspaceId, workflowId, and executionId are required for execution-scoped uploads'
        )
      }

      const accessContext = await readWorkflowAccessContext(workflowId, session.user.id)
      if (!accessContext) {
        return NextResponse.json({ error: 'Workflow not found' }, { status: 404 })
      }
      if (!hasWorkflowWriteAccess(accessContext)) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      }
      if (accessContext.workflow.workspaceId !== workspaceId) {
        throw new InvalidRequestError('workspaceId does not match workflowId')
      }

      executionUploadContext = {
        workflowId,
        executionId,
        workspaceId: accessContext.workflow.workspaceId,
      }
    }

    if (uploadContext === 'knowledge-base') {
      if (!workspaceId) {
        throw new InvalidRequestError('workspaceId is required for knowledge-base uploads')
      }
      if (!knowledgeBaseId) {
        throw new InvalidRequestError('knowledgeBaseId is required for knowledge-base uploads')
      }

      const { checkKnowledgeBaseAccess } = await import('@/app/api/knowledge/utils')
      const accessCheck = await checkKnowledgeBaseAccess(knowledgeBaseId, session.user.id, 'write')
      if (!accessCheck.hasAccess) {
        return NextResponse.json(
          { error: accessCheck.notFound ? 'Knowledge base not found' : 'Forbidden' },
          { status: accessCheck.notFound ? 404 : 403 }
        )
      }
      if (accessCheck.knowledgeBase.workspaceId !== workspaceId) {
        throw new InvalidRequestError('workspaceId does not match knowledgeBaseId')
      }
    }

    const storageService = await import('@/lib/uploads/core/storage-service')
    const usingCloudStorage = storageService.hasCloudStorage()
    logger.info(
      `Using storage mode: ${usingCloudStorage ? 'Cloud' : 'Local'} for ${uploadContext} file upload`
    )

    if (executionUploadContext) {
      logger.info(
        `Uploading files for execution-scoped storage: workflow=${executionUploadContext.workflowId}, execution=${executionUploadContext.executionId}`
      )
    } else if (workspaceId) {
      logger.info(`Uploading files for workspace-scoped storage: workspace=${workspaceId}`)
    }

    const uploadResults = []

    for (const file of files) {
      const originalName = file.name
      const contentType = file.type || 'application/octet-stream'

      const validationError = validateFileForContext(file, uploadContext)
      if (validationError) {
        throw new InvalidRequestError(validationError)
      }

      const bytes = await file.arrayBuffer()
      const buffer = Buffer.from(bytes)

      let uploadFileName = originalName
      let preserveUploadKey = false

      if (uploadContext === 'knowledge-base') {
        uploadFileName = buildKnowledgeStorageKey(workspaceId!, knowledgeBaseId!, originalName)
        preserveUploadKey = true
      } else if (uploadContext === 'profile-pictures') {
        uploadFileName = buildProfilePictureKey(session.user.id, contentType)
        preserveUploadKey = true
      }

      // Priority 1: Execution-scoped storage (temporary, 5 min expiry)
      if (executionUploadContext) {
        const { uploadExecutionFile } = await import('@/lib/uploads/contexts/execution')
        const userFile = await uploadExecutionFile(
          executionUploadContext,
          buffer,
          originalName,
          file.type
        )

        uploadResults.push(userFile)
        continue
      }

      // Priority 2: Workspace-scoped storage (persistent, no expiry)
      if (workspaceId && uploadContext !== 'knowledge-base') {
        try {
          const { uploadWorkspaceFile } = await import('@/lib/uploads/contexts/workspace')
          const userFile = await uploadWorkspaceFile(
            workspaceId,
            session.user.id,
            buffer,
            originalName,
            contentType
          )

          uploadResults.push(userFile)
          continue
        } catch (workspaceError) {
          // Check error type
          const errorMessage =
            workspaceError instanceof Error ? workspaceError.message : 'Upload failed'
          const isDuplicate = errorMessage.includes('already exists')
          const isStorageLimitError =
            errorMessage.includes('Storage limit exceeded') ||
            errorMessage.includes('storage limit')

          logger.warn(`Workspace file upload failed: ${errorMessage}`)

          // Determine appropriate status code
          let statusCode = 500
          if (isDuplicate) statusCode = 409
          else if (isStorageLimitError) statusCode = 413

          return NextResponse.json(
            {
              success: false,
              error: errorMessage,
              isDuplicate,
            },
            { status: statusCode }
          )
        }
      }

      try {
        logger.info(`Uploading file (${uploadContext} context): ${originalName}`)

        const fileInfo = await storageService.uploadFile({
          file: buffer,
          fileName: uploadFileName,
          contentType,
          context: storageContext,
          ...(preserveUploadKey ? { preserveKey: true, customKey: uploadFileName } : {}),
        })
        const filePath =
          uploadContext === 'knowledge-base' || uploadContext === 'profile-pictures'
            ? withStorageContext(fileInfo.path, storageContext)
            : fileInfo.path

        let downloadUrl: string | undefined
        if (storageService.hasCloudStorage()) {
          try {
            downloadUrl = await storageService.generatePresignedDownloadUrl(
              fileInfo.key,
              storageContext,
              24 * 60 * 60 // 24 hours
            )
          } catch (error) {
            logger.warn(`Failed to generate presigned URL for ${originalName}:`, error)
          }
        }

        const uploadResult = {
          name: originalName,
          size: buffer.length,
          type: contentType,
          key: fileInfo.key,
          path: filePath,
          url: downloadUrl || filePath,
          uploadedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), // 24 hours
          context: uploadContext,
          ...(uploadContext === 'profile-pictures'
            ? {
                clientUploadAuthorization: await createUploadToken(
                  {
                    provider: getStorageProvider(),
                    context: uploadContext,
                    pathname: fileInfo.key,
                    userId: session.user.id,
                    contentType,
                    size: buffer.length,
                  },
                  3600
                ),
              }
            : {}),
        }

        logger.info(`Successfully uploaded: ${fileInfo.key}`)
        uploadResults.push(uploadResult)
      } catch (error) {
        logger.error(`Error uploading ${originalName}:`, error)
        throw error
      }
    }

    if (uploadResults.length === 1) {
      return NextResponse.json(uploadResults[0])
    }
    return NextResponse.json({ files: uploadResults })
  } catch (error) {
    logger.error('Error in file upload:', error)
    return createErrorResponse(error instanceof Error ? error : new Error('File upload failed'))
  }
}

export async function DELETE(request: NextRequest) {
  const session = await getSession()
  if (!session?.user?.id) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await request.json().catch(() => null)
  const receipt =
    typeof body?.clientUploadAuthorization === 'string'
      ? await verifyUploadToken(body.clientUploadAuthorization, { allowExpired: true })
      : null
  if (
    !receipt ||
    receipt.userId !== session.user.id ||
    receipt.context !== 'profile-pictures' ||
    receipt.provider !== getStorageProvider()
  )
    return NextResponse.json({ error: 'Invalid image upload authorization' }, { status: 403 })
  await removeUnusedProfileImage(profileImagePath(receipt.pathname), session.user.id)
  return new NextResponse(null, { status: 204 })
}

export async function OPTIONS() {
  return createOptionsResponse()
}
