import '@/app/api/__test-utils__/upload-signing'

import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Tests for storage service provider behavior
 *
 * @vitest-environment node
 */

describe('storage-service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    vi.doUnmock('@/lib/uploads/core/config-resolver')
  })
  afterEach(() => vi.restoreAllMocks())

  it.each(['account-key', 'connection-key', 'connection-sas'])(
    'uses native Azure credentials and supported upload transport: %s',
    async (mode) => {
      const accountKey = Buffer.alloc(32, 1).toString('base64')
      const sas = 'sv=2024-11-04&sp=rcw&sig=server-only-credential'
      const config = {
        containerName: 'profile-pictures',
        accountName: mode === 'account-key' ? 'mockaccount' : '',
        accountKey: mode === 'account-key' ? accountKey : '',
        connectionString:
          mode === 'account-key'
            ? ''
            : mode === 'connection-key'
              ? `DefaultEndpointsProtocol=https;AccountName=mockaccount;AccountKey=${accountKey};EndpointSuffix=core.windows.net`
              : `BlobEndpoint=https://mockaccount.blob.core.windows.net/;SharedAccessSignature=${sas}`,
      }
      vi.doMock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'u' } }) }))
      vi.doMock('@/lib/uploads/core/setup', () => ({
        USE_AZURE_STORAGE: true,
        USE_S3_STORAGE: false,
        USE_VERCEL_STORAGE: false,
        AZURE_CONFIG: config,
        getStorageProvider: () => 'azure',
      }))
      vi.doMock('@/lib/uploads/core/config-resolver', () => ({ getStorageConfig: () => config }))
      vi.doUnmock('@/lib/uploads/providers/azure/azure-client')
      const { BlockBlobClient } = await import('@azure/storage-blob')
      const upload = vi.spyOn(BlockBlobClient.prototype, 'upload').mockResolvedValue({} as any)
      const properties = vi
        .spyOn(BlockBlobClient.prototype, 'getProperties')
        .mockResolvedValue({ contentLength: 4 } as any)
      const { POST } = await import('@/app/api/files/presigned/route')
      const response = await POST(
        new NextRequest('http://localhost/api/files/presigned?type=profile-pictures', {
          method: 'POST',
          body: JSON.stringify({ fileName: 'avatar.png', contentType: 'image/png', fileSize: 4 }),
        })
      )
      expect(response.status).toBe(200)
      const data = await response.json()
      const { uploadFile, getProfileImageSize } = await import('./storage-service')
      expect(await getProfileImageSize('avatar.png')).toBe(4)
      expect(properties.mock.contexts[0]).toHaveProperty('name', 'avatar.png')
      expect(properties.mock.contexts[0]).toHaveProperty('containerName', config.containerName)
      expect(JSON.stringify(data)).not.toContain(accountKey)
      expect(JSON.stringify(data)).not.toContain('server-only-credential')
      expect(data.storageProvider).toBe('azure')
      expect(data.directUploadSupported).toBe(false)
      expect(data.presignedUrl).toBe('')
      const general = await POST(
        new NextRequest('http://localhost/api/files/presigned?type=general', {
          method: 'POST',
          body: JSON.stringify({ fileName: 'avatar.png', contentType: 'image/png', fileSize: 4 }),
        })
      )
      const direct = await general.json()
      expect(direct.directUploadSupported).toBe(mode !== 'connection-sas')
      if (mode === 'connection-sas') {
        expect(direct.presignedUrl).toBe('')
        const image = await uploadFile({
          file: Buffer.from('logo'),
          fileName: 'avatar.png',
          contentType: 'image/png',
          context: 'profile-pictures',
        })
        expect(image.path).toBe(`/api/files/serve/azure/${encodeURIComponent(image.key)}`)
        expect(JSON.stringify(image)).not.toContain(sas)
        expect(upload).toHaveBeenCalledOnce()
        expect(upload.mock.contexts[0]).toHaveProperty('url', expect.stringContaining(sas))
      } else {
        const url = new URL(direct.presignedUrl)
        expect(url.pathname).toBe(`/profile-pictures/${direct.fileInfo.key}`)
        expect(url.searchParams.get('sp')).toBe('w')
        expect(url.searchParams.get('sr')).toBe('b')
        expect(url.searchParams.get('sig')).toBeTruthy()
        expect(direct.uploadHeaders['x-ms-blob-type']).toBe('BlockBlob')
        expect(upload).not.toHaveBeenCalled()
      }
    }
  )

  it.each(['local', 's3', 'vercel'])(
    'reads only %s metadata to bind a profile image',
    async (provider) => {
      const stat = vi.fn().mockResolvedValue({ size: 4, isFile: () => true })
      const head = vi.fn().mockResolvedValue({ size: 4 })
      const send = vi.fn().mockResolvedValue({ ContentLength: 4 })
      vi.doMock('fs/promises', () => ({ stat }))
      vi.doMock('./setup.server', () => ({ UPLOAD_DIR_SERVER: '/uploads' }))
      vi.doMock('@vercel/blob', () => ({ head }))
      vi.doMock('../providers/s3/s3-client', () => ({ getS3Client: () => ({ send }) }))
      vi.doMock('./setup', () => ({
        USE_AZURE_STORAGE: false,
        USE_S3_STORAGE: provider === 's3',
        USE_VERCEL_STORAGE: provider === 'vercel',
      }))
      const getStorageConfig = vi.fn(() => ({ bucket: 'profiles', token: 'profile-token' }))
      vi.doMock('./config-resolver', () => ({ getStorageConfig }))
      const { getProfileImageSize } = await import('./storage-service')
      expect(await getProfileImageSize('avatar.png')).toBe(4)
      expect(getStorageConfig).toHaveBeenCalledWith('general')
      if (provider === 'local') expect(stat).toHaveBeenCalledWith('/uploads/avatar.png')
      if (provider === 'vercel')
        expect(head).toHaveBeenCalledWith('avatar.png', { token: 'profile-token' })
      if (provider === 's3') {
        const { HeadObjectCommand } = await import('@aws-sdk/client-s3')
        expect(send.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand)
        expect(send.mock.calls[0][0].input).toEqual({ Bucket: 'profiles', Key: 'avatar.png' })
      }
    }
  )

  it('returns a context-aware serve path for Vercel uploads', async () => {
    const uploadToVercelMock = vi.fn().mockResolvedValue({
      path: '/api/files/serve/vercel/workspace%2Freport.txt',
      key: 'workspace/report.txt',
      name: 'workspace/report.txt',
      size: 4,
      type: 'text/plain',
    })

    vi.doMock('@/lib/uploads/core/setup', () => ({
      USE_AZURE_STORAGE: false,
      USE_S3_STORAGE: false,
      USE_VERCEL_STORAGE: true,
    }))
    vi.doMock('@/lib/uploads/core/config-resolver', () => ({
      getStorageConfig: vi.fn().mockReturnValue({
        token: 'blob-token',
        access: 'private',
      }),
    }))
    vi.doMock('@/lib/uploads/providers/vercel/vercel-client', () => ({
      uploadToVercel: uploadToVercelMock,
    }))

    const { uploadFile } = await import('@/lib/uploads/core/storage-service')

    const result = await uploadFile({
      file: Buffer.from('test'),
      fileName: 'workspace/report.txt',
      contentType: 'text/plain',
      context: 'workspace',
      preserveKey: true,
      customKey: 'workspace/report.txt',
    })

    expect(uploadToVercelMock).toHaveBeenCalled()
    expect(result.path).toBe('/api/files/serve/vercel/workspace%2Freport.txt?context=workspace')
  })

  it.each(['s3', 'azure', 'vercel'] as const)(
    'deletes generated execution files through the configured %s storage scope',
    async (provider) => {
      const remove = vi.fn().mockResolvedValue(undefined)
      vi.doMock('@/lib/uploads/core/setup', () => ({
        USE_AZURE_STORAGE: provider === 'azure',
        USE_S3_STORAGE: provider === 's3',
        USE_VERCEL_STORAGE: provider === 'vercel',
        S3_CONFIG: { bucket: 'general-bucket', region: 'general-region' },
        S3_EXECUTION_FILES_CONFIG: { bucket: 'execution-bucket', region: 'execution-region' },
        AZURE_CONFIG: { containerName: 'general-container', accountName: 'general-account' },
        AZURE_EXECUTION_FILES_CONFIG: {
          containerName: 'execution-container',
          accountName: 'execution-account',
          accountKey: 'execution-key',
        },
        VERCEL_BLOB_CONFIG: { token: 'execution-token', access: 'private' },
      }))
      vi.doMock('@/lib/uploads/providers/s3/s3-client', () => ({ deleteFromS3: remove }))
      vi.doMock('@/lib/uploads/providers/azure/azure-client', () => ({ deleteFromAzure: remove }))
      vi.doMock('@/lib/uploads/providers/vercel/vercel-client', () => ({
        deleteFromVercel: remove,
      }))
      const { deleteFile } = await import('./storage-service')
      const key = 'workspace/workflow/execution/report.pdf'
      await deleteFile({ key, context: 'execution' })
      const config = {
        s3: { bucket: 'execution-bucket', region: 'execution-region' },
        azure: {
          containerName: 'execution-container',
          accountName: 'execution-account',
          accountKey: 'execution-key',
          connectionString: undefined,
        },
        vercel: { token: 'execution-token', access: 'private' },
      }
      expect(remove).toHaveBeenCalledExactlyOnceWith(key, config[provider])
    }
  )
})
