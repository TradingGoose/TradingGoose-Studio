/** @vitest-environment node */
import '@/app/api/__test-utils__/upload-signing'

import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupFileApiMocks } from '@/app/api/__test-utils__/utils'

describe('/api/files/presigned', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2024-01-01T00:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  const body = (overrides: Record<string, unknown> = {}) => ({
    fileName: 'test.txt',
    contentType: 'text/plain',
    fileSize: 1024,
    ...overrides,
  })
  async function presign(payload = body(), context = 'general') {
    const { POST } = await import('./route')
    return POST(
      new NextRequest(`http://localhost/api/files/presigned?type=${context}`, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
    )
  }

  it.each(['s3', 'vercel'] as const)(
    'binds a %s profile upload receipt to its actor, provider and object',
    async (storageProvider) => {
      setupFileApiMocks({ cloudEnabled: true, storageProvider })
      const response = await presign(
        body({ fileName: 'avatar.png', contentType: 'image/png', fileSize: 4 }),
        'profile-pictures'
      )
      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.fileInfo.key).toMatch(/^profile-pictures\/user-123\/[^/]+\.png$/)
      expect(data.fileInfo.path).toBe(
        `/api/files/serve/${storageProvider}/${encodeURIComponent(data.fileInfo.key)}?context=general`
      )
      const { verifyUploadToken } = await import('@/lib/uploads/core/upload-token')
      expect(await verifyUploadToken(data.clientUploadAuthorization)).toMatchObject({
        provider: storageProvider,
        pathname: data.fileInfo.key,
        context: 'profile-pictures',
        userId: 'user-123',
        size: 4,
      })
    }
  )

  it.each([
    ['profile-pictures', 5 * 1024 * 1024, 200],
    ['profile-pictures', 5 * 1024 * 1024 + 1, 400],
    ['general', 100 * 1024 * 1024, 200],
  ] as const)('enforces the upload limit for %s at %s bytes', async (purpose, fileSize, status) => {
    setupFileApiMocks({ cloudEnabled: true, storageProvider: 's3' })
    const response = await presign(
      body({ fileSize, fileName: 'photo.webp', contentType: 'image/webp' }),
      purpose
    )
    expect(response.status).toBe(status)
  })

  it('returns local upload metadata when cloud storage is disabled', async () => {
    setupFileApiMocks({ cloudEnabled: false, storageProvider: 's3' })
    const response = await presign()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      directUploadSupported: false,
      presignedUrl: '',
      fileName: 'test.txt',
      fileInfo: { name: 'test.txt', size: 1024, type: 'text/plain' },
    })
  })

  it.each([
    ['fileName', undefined, 'fileName is required and cannot be empty'],
    ['contentType', undefined, 'contentType is required and cannot be empty'],
    ['fileSize', 0, 'fileSize must be a positive number'],
    ['fileSize', 150 * 1024 * 1024, 'exceeds maximum allowed size'],
  ] as const)('rejects invalid %s=%s', async (field, value, error) => {
    setupFileApiMocks({ cloudEnabled: true, storageProvider: 's3' })
    const response = await presign(body({ [field]: value }))
    expect(response.status).toBe(400)
    const data = await response.json()
    expect(data.error).toContain(error)
    expect(data.code).toBe('VALIDATION_ERROR')
  })

  it.each(['s3', 'azure'] as const)(
    'generates %s general and chat upload paths',
    async (storageProvider) => {
      setupFileApiMocks({ cloudEnabled: true, storageProvider })
      for (const context of ['general', 'chat']) {
        const fileName = context === 'chat' ? 'chat-logo.png' : 'test document.txt'
        const contentType = context === 'chat' ? 'image/png' : 'text/plain'
        const fileSize = context === 'chat' ? 4096 : 1024
        const response = await presign(body({ fileName, contentType, fileSize }), context)
        const data = await response.json()
        expect(response.status).toBe(200)
        expect(data.presignedUrl).toEqual(expect.any(String))
        expect(data.presignedUrl).toBeTruthy()
        if (storageProvider === 's3')
          expect(data.presignedUrl).toBe('https://example.com/presigned-url')
        expect(data.fileInfo).toMatchObject({ name: fileName, type: contentType, size: fileSize })
        expect(data.fileInfo.path).toMatch(
          new RegExp(`/api/files/serve/${storageProvider}/.+\\?context=${context}$`)
        )
        expect(data.fileInfo.key).toMatch(
          context === 'chat' ? /^chat\/.*chat-logo\.png$/ : /.*test.document\.txt$/
        )
        expect(data.directUploadSupported).toBe(true)
      }
    }
  )

  it('rejects knowledge-base presigned uploads', async () => {
    setupFileApiMocks({ cloudEnabled: true, storageProvider: 's3' })
    const response = await presign(
      body({ fileName: 'knowledge-doc.pdf', contentType: 'application/pdf', fileSize: 2048 }),
      'knowledge-base'
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'Knowledge base uploads must use /api/files/upload',
      code: 'VALIDATION_ERROR',
      directUploadSupported: false,
    })
  })

  it('generates Vercel client-upload metadata', async () => {
    setupFileApiMocks({ cloudEnabled: true, storageProvider: 'vercel' })
    const response = await presign(
      body({ fileName: 'chat-logo.png', contentType: 'image/png', fileSize: 4096 }),
      'chat'
    )
    const data = await response.json()
    expect(response.status).toBe(200)
    expect(data).toMatchObject({
      storageProvider: 'vercel',
      blobAccess: 'private',
      requiresClientUpload: true,
      clientUploadAuthorization: expect.any(String),
      presignedUrl: '',
      directUploadSupported: false,
    })
    expect(data.fileInfo.path).toMatch(/\/api\/files\/serve\/vercel\/.+\?context=chat$/)
  })

  it.each(['unknown', 's3', 'azure'] as const)(
    'reports %s presigning failures',
    async (provider) => {
      setupFileApiMocks({
        cloudEnabled: true,
        storageProvider: provider === 'azure' ? 'azure' : 's3',
      })
      vi.doMock('@/lib/uploads/core/storage-service', () => ({
        hasCloudStorage: vi.fn().mockReturnValue(true),
        generatePresignedUploadUrl: vi
          .fn()
          .mockRejectedValue(new Error(`Presigning failed: ${provider}`)),
      }))
      const response = await presign()
      expect(response.status).toBe(500)
      const data = await response.json()
      expect(data.error).toEqual(expect.any(String))
      expect(data.error).toBeTruthy()
    }
  )

  it('rejects malformed JSON and supports CORS preflight', async () => {
    setupFileApiMocks({ cloudEnabled: true, storageProvider: 's3' })
    const { POST, OPTIONS } = await import('./route')
    const response = await POST(
      new NextRequest('http://localhost/api/files/presigned', {
        method: 'POST',
        body: 'invalid json',
      })
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: 'Invalid JSON in request body',
      code: 'VALIDATION_ERROR',
    })
    const preflight = await OPTIONS()
    expect(preflight.status).toBe(200)
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS')
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe(
      'Content-Type, Authorization'
    )
  })
})
