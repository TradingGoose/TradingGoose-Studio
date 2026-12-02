import { type HandleUploadBody, handleUpload } from '@vercel/blob/client'
import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import { getStorageConfig } from '@/lib/uploads'
import { getUploadStorageContext } from '@/lib/uploads/contexts/profile-pictures'
import type { StorageContext } from '@/lib/uploads/core/config-resolver'
import { getStorageProvider } from '@/lib/uploads/core/setup'
import { verifyUploadToken } from '@/lib/uploads/core/upload-token'
import { resolveUploadContext, validateUploadRequest } from '@/lib/uploads/utils/validation'

const logger = createLogger('VercelClientUploadAPI')

interface ClientUploadPayload {
  clientUploadAuthorization?: string
  contentType?: string
  fileName?: string
  fileSize?: number
  pathname?: string
}

class ClientUploadValidationError extends Error {
  constructor(
    message: string,
    public statusCode = 400
  ) {
    super(message)
    this.name = 'ClientUploadValidationError'
  }
}

function parseClientUploadPayload(clientPayload: string | null): ClientUploadPayload {
  if (!clientPayload) {
    throw new ClientUploadValidationError('clientPayload is required for Vercel client uploads')
  }

  try {
    return JSON.parse(clientPayload) as ClientUploadPayload
  } catch {
    throw new ClientUploadValidationError('clientPayload must be valid JSON')
  }
}

export async function POST(request: Request) {
  try {
    if (getStorageProvider() !== 'vercel') {
      return NextResponse.json({ error: 'Vercel Blob storage is not enabled' }, { status: 400 })
    }

    const url = new URL(request.url)
    if (url.searchParams.get('type') === 'copilot')
      throw new ClientUploadValidationError('Copilot images are sent inline with the conversation')
    const context: StorageContext = resolveUploadContext(url.searchParams.get('type'))
    const body = (await request.json()) as HandleUploadBody
    const config = getStorageConfig(getUploadStorageContext(context))

    if (!config.token || !config.access) {
      return NextResponse.json(
        { error: 'Vercel Blob configuration missing token or access' },
        { status: 500 }
      )
    }

    const response = await handleUpload({
      body,
      request,
      token: config.token,
      onBeforeGenerateToken: async (pathname, clientPayload, multipart) => {
        const session = await getSession()
        if (!session?.user?.id) {
          throw new ClientUploadValidationError('Unauthorized', 401)
        }

        if (!pathname || pathname.startsWith('/') || pathname.includes('..')) {
          throw new ClientUploadValidationError('Invalid upload pathname')
        }

        const parsedPayload = parseClientUploadPayload(clientPayload)
        const authorizedUpload = parsedPayload.clientUploadAuthorization
          ? await verifyUploadToken(parsedPayload.clientUploadAuthorization)
          : null

        if (!authorizedUpload || authorizedUpload.provider !== 'vercel') {
          throw new ClientUploadValidationError('Valid client upload authorization is required')
        }

        if (authorizedUpload.userId !== session.user.id) {
          throw new ClientUploadValidationError('Upload authorization does not match the user')
        }

        if (authorizedUpload.context !== context) {
          throw new ClientUploadValidationError('Upload authorization does not match the context')
        }

        if (authorizedUpload.pathname !== pathname) {
          throw new ClientUploadValidationError('Upload pathname is not authorized')
        }

        if (parsedPayload.pathname && parsedPayload.pathname !== authorizedUpload.pathname) {
          throw new ClientUploadValidationError('Upload pathname does not match authorization')
        }

        if (parsedPayload.contentType !== authorizedUpload.contentType) {
          throw new ClientUploadValidationError('Upload content type does not match authorization')
        }

        if (parsedPayload.fileSize !== authorizedUpload.size) {
          throw new ClientUploadValidationError('Upload size does not match authorization')
        }

        const validationError = validateUploadRequest({
          fileName: authorizedUpload.pathname,
          contentType: authorizedUpload.contentType,
          fileSize: authorizedUpload.size,
          context,
        })

        if (validationError) {
          throw new ClientUploadValidationError(validationError.message)
        }

        return {
          addRandomSuffix: false,
          allowOverwrite: false,
          allowedContentTypes: [authorizedUpload.contentType],
          maximumSizeInBytes: authorizedUpload.size,
          validUntil: authorizedUpload.exp * 1000,
          tokenPayload: JSON.stringify({
            context,
            contentType: authorizedUpload.contentType,
            fileName: parsedPayload.fileName || authorizedUpload.pathname,
            fileSize: authorizedUpload.size,
            multipart,
            pathname: authorizedUpload.pathname,
            userId: session.user.id,
          }),
        }
      },
    })

    return NextResponse.json(response)
  } catch (error) {
    logger.error('Vercel client upload error:', error)
    if (error instanceof ClientUploadValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode })
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to handle upload' },
      { status: 500 }
    )
  }
}
