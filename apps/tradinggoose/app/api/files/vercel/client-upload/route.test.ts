import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUploadToken } from '@/lib/uploads/core/upload-token'
import { setupFileApiMocks } from '@/app/api/__test-utils__/utils'

/**
 * Tests for Vercel client upload token generation route
 *
 * @vitest-environment node
 */

const createTokenRequest = (
  type: string,
  payload: {
    pathname: string
    clientPayload: string | null
    multipart?: boolean
  }
) =>
  new NextRequest(`http://localhost:3000/api/files/vercel/client-upload?type=${type}`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'blob.generate-client-token',
      payload: {
        pathname: payload.pathname,
        multipart: payload.multipart ?? false,
        clientPayload: payload.clientPayload,
      },
    }),
  })

describe('/api/files/vercel/client-upload', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const createAuthorization = (overrides: Partial<Parameters<typeof createUploadToken>[0]>) =>
    createUploadToken(
      {
        pathname: 'kb/1712345678-report.pdf',
        context: 'knowledge-base',
        contentType: 'application/pdf',
        size: 2048,
        userId: 'user-123',
        provider: 'vercel',
        ...overrides,
      },
      3600
    )

  it('still requires an authenticated session to generate a client upload token', async () => {
    setupFileApiMocks({
      authenticated: false,
      cloudEnabled: true,
      storageProvider: 'vercel',
    })

    const { handleUpload } = await import('@vercel/blob/client')
    vi.mocked(handleUpload).mockImplementation(async ({ body, onBeforeGenerateToken }) => {
      if (body.type !== 'blob.generate-client-token') {
        throw new Error('Expected client token generation request')
      }

      await onBeforeGenerateToken(body.payload.pathname, body.payload.clientPayload, false)

      return {
        type: 'blob.generate-client-token',
        clientToken: 'client-token',
      }
    })

    const { POST } = await import('@/app/api/files/vercel/client-upload/route')
    const request = createTokenRequest('knowledge-base', {
      pathname: 'kb/1712345678-report.pdf',
      clientPayload: JSON.stringify({
        clientUploadAuthorization: await createAuthorization({}),
        pathname: 'kb/1712345678-report.pdf',
        fileName: 'report.pdf',
        contentType: 'application/pdf',
        fileSize: 2048,
      }),
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(401)
    expect(data.error).toBe('Unauthorized')
  })

  it('binds generated Vercel upload tokens to the declared content type and file size', async () => {
    setupFileApiMocks({
      cloudEnabled: true,
      storageProvider: 'vercel',
    })

    const { handleUpload } = await import('@vercel/blob/client')
    const handleUploadMock = vi.mocked(handleUpload)
    let capturedTokenOptions: Record<string, unknown> | undefined

    handleUploadMock.mockImplementation(async ({ body, onBeforeGenerateToken }) => {
      if (body.type !== 'blob.generate-client-token') {
        throw new Error('Expected client token generation request')
      }

      capturedTokenOptions = await onBeforeGenerateToken(
        body.payload.pathname,
        body.payload.clientPayload,
        body.payload.multipart
      )

      return {
        type: 'blob.generate-client-token',
        clientToken: 'client-token',
      }
    })

    const { POST } = await import('@/app/api/files/vercel/client-upload/route')
    const authorization = await createAuthorization({})
    const request = createTokenRequest('knowledge-base', {
      pathname: 'kb/1712345678-report.pdf',
      clientPayload: JSON.stringify({
        clientUploadAuthorization: authorization,
        pathname: 'kb/1712345678-report.pdf',
        fileName: 'report.pdf',
        contentType: 'application/pdf',
        fileSize: 2048,
      }),
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data).toEqual({
      type: 'blob.generate-client-token',
      clientToken: 'client-token',
    })
    expect(capturedTokenOptions).toMatchObject({
      allowedContentTypes: ['application/pdf'],
      maximumSizeInBytes: 2048,
      addRandomSuffix: false,
      allowOverwrite: false,
    })
    expect(capturedTokenOptions).not.toHaveProperty('callbackUrl')
  })

  it.each(['knowledge-base', 'profile-pictures'] as const)(
    'enforces Vercel %s upload expiry',
    async (context) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-04-19T00:00:00.000Z'))

      setupFileApiMocks({
        cloudEnabled: true,
        storageProvider: 'vercel',
      })

      const { handleUpload } = await import('@vercel/blob/client')
      const handleUploadMock = vi.mocked(handleUpload)
      let capturedTokenOptions: Record<string, unknown> | undefined

      handleUploadMock.mockImplementation(async ({ body, onBeforeGenerateToken }) => {
        if (body.type !== 'blob.generate-client-token') {
          throw new Error('Expected client token generation request')
        }

        capturedTokenOptions = await onBeforeGenerateToken(
          body.payload.pathname,
          body.payload.clientPayload,
          body.payload.multipart
        )

        return {
          type: 'blob.generate-client-token',
          clientToken: 'client-token',
        }
      })

      const { POST } = await import('@/app/api/files/vercel/client-upload/route')
      const pathname = context === 'profile-pictures' ? 'avatar.png' : 'kb/1712345678-report.pdf'
      const contentType = context === 'profile-pictures' ? 'image/png' : 'application/pdf'
      const authorization = await createUploadToken(
        {
          pathname,
          context,
          contentType,
          size: 2048,
          userId: 'user-123',
          provider: 'vercel',
        },
        120
      )
      const request = createTokenRequest(context, {
        pathname,
        clientPayload: JSON.stringify({
          clientUploadAuthorization: authorization,
          pathname,
          fileName: pathname,
          contentType,
          fileSize: 2048,
        }),
      })

      const response = await POST(request.clone())

      expect(response.status).toBe(200)
      expect(capturedTokenOptions).toMatchObject({
        validUntil: Date.parse('2026-04-19T00:02:00.000Z'),
      })
      capturedTokenOptions = undefined
      vi.setSystemTime(new Date('2026-04-19T00:02:00.000Z'))
      const expired = await POST(request)
      expect(expired.status).toBe(400)
      expect((await expired.json()).error).toBe('Valid client upload authorization is required')
      expect(capturedTokenOptions).toBeUndefined()
    }
  )

  it('rejects oversized uploads before generating a client token', async () => {
    setupFileApiMocks({
      cloudEnabled: true,
      storageProvider: 'vercel',
    })

    const { handleUpload } = await import('@vercel/blob/client')
    vi.mocked(handleUpload).mockImplementation(async ({ body, onBeforeGenerateToken }) => {
      if (body.type !== 'blob.generate-client-token') {
        throw new Error('Expected client token generation request')
      }

      await onBeforeGenerateToken(body.payload.pathname, body.payload.clientPayload, false)

      return {
        type: 'blob.generate-client-token',
        clientToken: 'client-token',
      }
    })

    const { POST } = await import('@/app/api/files/vercel/client-upload/route')
    const authorization = await createAuthorization({ size: 101 * 1024 * 1024 })
    const request = createTokenRequest('knowledge-base', {
      pathname: 'kb/1712345678-report.pdf',
      clientPayload: JSON.stringify({
        clientUploadAuthorization: authorization,
        pathname: 'kb/1712345678-report.pdf',
        fileName: 'report.pdf',
        contentType: 'application/pdf',
        fileSize: 101 * 1024 * 1024,
      }),
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toContain('exceeds maximum allowed size')
  })

  it('rejects Copilot object uploads', async () => {
    setupFileApiMocks({ cloudEnabled: true, storageProvider: 'vercel' })
    const { POST } = await import('@/app/api/files/vercel/client-upload/route')
    const response = await POST(
      createTokenRequest('copilot', { pathname: 'image.png', clientPayload: null })
    )
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe(
      'Copilot images are sent inline with the conversation'
    )
  })

  it('rejects non-image profile picture uploads before generating a client token', async () => {
    setupFileApiMocks({
      cloudEnabled: true,
      storageProvider: 'vercel',
    })

    const { handleUpload } = await import('@vercel/blob/client')
    vi.mocked(handleUpload).mockImplementation(async ({ body, onBeforeGenerateToken }) => {
      if (body.type !== 'blob.generate-client-token') {
        throw new Error('Expected client token generation request')
      }

      await onBeforeGenerateToken(body.payload.pathname, body.payload.clientPayload, false)

      return {
        type: 'blob.generate-client-token',
        clientToken: 'client-token',
      }
    })

    const { POST } = await import('@/app/api/files/vercel/client-upload/route')
    const request = createTokenRequest('profile-pictures', {
      pathname: '1712345678-avatar.txt',
      clientPayload: JSON.stringify({
        clientUploadAuthorization: await createUploadToken(
          {
            pathname: '1712345678-avatar.txt',
            context: 'profile-pictures',
            contentType: 'text/plain',
            size: 1024,
            userId: 'user-123',
            provider: 'vercel',
          },
          3600
        ),
        pathname: '1712345678-avatar.txt',
        fileName: 'avatar.txt',
        contentType: 'text/plain',
        fileSize: 1024,
      }),
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toBe(
      'Only image files (JPEG, PNG, GIF, WebP, SVG) are allowed for profile picture uploads'
    )
  })

  it('rejects uploads whose pathname does not match the server authorization', async () => {
    setupFileApiMocks({
      cloudEnabled: true,
      storageProvider: 'vercel',
    })

    const { handleUpload } = await import('@vercel/blob/client')
    vi.mocked(handleUpload).mockImplementation(async ({ body, onBeforeGenerateToken }) => {
      if (body.type !== 'blob.generate-client-token') {
        throw new Error('Expected client token generation request')
      }

      await onBeforeGenerateToken(body.payload.pathname, body.payload.clientPayload, false)

      return {
        type: 'blob.generate-client-token',
        clientToken: 'client-token',
      }
    })

    const { POST } = await import('@/app/api/files/vercel/client-upload/route')
    const request = createTokenRequest('knowledge-base', {
      pathname: 'kb/1712345678-other.pdf',
      clientPayload: JSON.stringify({
        clientUploadAuthorization: await createAuthorization({}),
        pathname: 'kb/1712345678-other.pdf',
        fileName: 'report.pdf',
        contentType: 'application/pdf',
        fileSize: 2048,
      }),
    })

    const response = await POST(request)
    const data = await response.json()

    expect(response.status).toBe(400)
    expect(data.error).toBe('Upload pathname is not authorized')
  })
})
