import { readFile } from 'fs/promises'
import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { checkHybridAuth } from '@/lib/auth/hybrid'
import { createLogger } from '@/lib/logs/console/logger'
import { isUsingCloudStorage } from '@/lib/uploads'
import type { StorageContext } from '@/lib/uploads/core/config-resolver'
import { downloadFile } from '@/lib/uploads/core/storage-service'
import { verifyVercelDownloadToken } from '@/lib/uploads/providers/vercel/download-token'
import {
  assertStorageReferenceAccess,
  extractStorageKey,
  isWorkspaceFileKey,
  StorageAccessError,
} from '@/lib/uploads/utils/file-utils'
import {
  createErrorResponse,
  createFileResponse,
  FileNotFoundError,
  findLocalFile,
  getContentType,
} from '@/app/api/files/utils'

const logger = createLogger('FilesServeAPI')

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path } = await params

    if (!path || path.length === 0) {
      throw new FileNotFoundError('No file path provided')
    }

    logger.info('File serve request:', { path })

    const fullPath = path.join('/')
    const isS3Path = path[0] === 's3'
    const isAzurePath = path[0] === 'azure'
    const isVercelPath = path[0] === 'vercel'
    const isCloudPath = isS3Path || isAzurePath || isVercelPath
    const cloudKey = isCloudPath ? path.slice(1).join('/') : fullPath
    assertStorageReferenceAccess(cloudKey, request.nextUrl.searchParams.get('context') ?? undefined)

    const signedVercelAccess = isVercelPath
      ? await resolveSignedVercelAccess(request, cloudKey)
      : { authorized: false as const }
    if (signedVercelAccess.authorized)
      assertStorageReferenceAccess(cloudKey, signedVercelAccess.context)

    let userId: string | undefined = signedVercelAccess.authorized
      ? signedVercelAccess.sub
      : undefined

    if (!signedVercelAccess.authorized) {
      const authResult = await checkHybridAuth(request, { requireWorkflowId: false })

      if (!authResult.success) {
        logger.warn('Unauthorized file access attempt', { path, error: authResult.error })
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }

      userId = authResult.userId
    }

    const { resolveAuthorizedWorkspaceFileReference } = await import(
      '@/lib/uploads/contexts/workspace'
    )
    const reference = new URL(request.url)
    if (signedVercelAccess.authorized && signedVercelAccess.context)
      reference.searchParams.set('context', signedVercelAccess.context)
    const file = await resolveAuthorizedWorkspaceFileReference(reference.toString(), userId)
    if (file) {
      const buffer = await downloadFile({ key: file.key, context: 'workspace' })
      return privateFileResponse({ buffer, contentType: file.type, filename: file.name })
    }

    const contextParam = signedVercelAccess.authorized
      ? signedVercelAccess.context
      : request.nextUrl.searchParams.get('context')

    if (isUsingCloudStorage() || isCloudPath) {
      return await handleCloudProxy(cloudKey, contextParam, userId)
    }

    return await handleLocalFile(fullPath, userId)
  } catch (error) {
    logger.error('Error serving file:', error)

    if (error instanceof FileNotFoundError) {
      return createErrorResponse(error)
    }

    return createErrorResponse(error instanceof Error ? error : new Error('Failed to serve file'))
  }
}

async function resolveSignedVercelAccess(
  request: NextRequest,
  cloudKey: string
): Promise<{ authorized: true; context?: StorageContext; sub?: string } | { authorized: false }> {
  const downloadToken = request.nextUrl.searchParams.get('downloadToken')
  if (!downloadToken) {
    return { authorized: false }
  }

  const tokenClaims = await verifyVercelDownloadToken(downloadToken)
  const context = request.nextUrl.searchParams.get('context')
  if (
    !tokenClaims ||
    tokenClaims.key !== extractStorageKey(cloudKey) ||
    (context && context !== tokenClaims.context)
  ) {
    logger.warn('Invalid signed Vercel download token', { key: cloudKey })
    throw new StorageAccessError()
  }

  return {
    authorized: true,
    context: tokenClaims.context,
    sub: tokenClaims.sub,
  }
}

async function handleLocalFile(filename: string, userId?: string): Promise<NextResponse> {
  try {
    const filePath = findLocalFile(filename)

    if (!filePath) {
      throw new FileNotFoundError(`File not found: ${filename}`)
    }

    const fileBuffer = await readFile(filePath)
    const contentType = getContentType(filename)

    logger.info('Local file served', { userId, filename, size: fileBuffer.length })

    return createFileResponse({
      buffer: fileBuffer,
      contentType,
      filename,
    })
  } catch (error) {
    logger.error('Error reading local file:', error)
    throw error
  }
}

/**
 * Infer storage context from file key pattern
 */
function inferContextFromKey(key: string): StorageContext {
  // KB files always start with 'kb/' prefix
  if (key.startsWith('kb/')) {
    return 'knowledge-base'
  }

  // Workspace files: UUID-like ID followed by timestamp pattern
  // Pattern: {uuid}/{timestamp}-{random}-{filename}
  if (isWorkspaceFileKey(key)) {
    return 'workspace'
  }

  // Execution files: three UUID segments (workspace/workflow/execution)
  // Pattern: {uuid}/{uuid}/{uuid}/{filename}
  const segments = key.split('/')
  if (segments.length >= 4 && segments[0].match(/^[a-f0-9-]{36}$/)) {
    return 'execution'
  }

  // Copilot files: timestamp-random-filename (no path segments)
  // Pattern: {timestamp}-{random}-{filename}
  // NOTE: This is ambiguous with other contexts - prefer explicit context parameter
  if (key.match(/^\d+-[a-z0-9]+-/)) {
    // Could be copilot, general, or chat - default to general
    return 'general'
  }

  return 'general'
}

async function handleCloudProxy(
  cloudKey: string,
  contextParam?: string | null,
  userId?: string
): Promise<NextResponse> {
  try {
    let context: StorageContext

    if (contextParam) {
      context = contextParam as StorageContext
      logger.info(`Using explicit context: ${context} for key: ${cloudKey}`)
    } else {
      context = inferContextFromKey(cloudKey)
      logger.info(`Inferred context: ${context} from key pattern: ${cloudKey}`)
    }

    const fileBuffer = await downloadFile({
      key: cloudKey,
      context,
    })

    const originalFilename = cloudKey.split('/').pop() || 'download'
    const contentType = getContentType(originalFilename)

    logger.info('Cloud file served', {
      userId,
      key: cloudKey,
      size: fileBuffer.length,
      context,
    })

    return createFileResponse({
      buffer: fileBuffer,
      contentType,
      filename: originalFilename,
    })
  } catch (error) {
    logger.error('Error downloading from cloud storage:', error)
    throw error
  }
}

function privateFileResponse(file: { buffer: Buffer; contentType: string; filename: string }) {
  const response = createFileResponse(file)
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}
