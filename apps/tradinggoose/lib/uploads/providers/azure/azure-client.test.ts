/**
 * Tests for Azure storage client
 *
 * @vitest-environment node
 */
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockUpload = vi.fn()
const mockDownload = vi.fn()
const mockDelete = vi.fn()
const mockGetBlockBlobClient = vi.fn()
const mockGetContainerClient = vi.fn()
const mockFromConnectionString = vi.fn()
const mockBlobServiceClient = vi.fn()
const mockStorageSharedKeyCredential = vi.fn()
const mockGenerateBlobSASQueryParameters = vi.fn()

vi.mock('@azure/storage-blob', () => ({
  BlobServiceClient: {
    fromConnectionString: mockFromConnectionString,
  },
  StorageSharedKeyCredential: mockStorageSharedKeyCredential,
  generateBlobSASQueryParameters: mockGenerateBlobSASQueryParameters,
  BlobSASPermissions: {
    parse: vi.fn().mockReturnValue('r'),
  },
}))

describe('Azure Storage Client', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.resetModules()

    mockGetBlockBlobClient.mockReturnValue({
      upload: mockUpload,
      download: mockDownload,
      deleteIfExists: mockDelete,
      url: 'https://test.blob.core.windows.net/container/test-file',
    })

    mockGetContainerClient.mockReturnValue({
      getBlockBlobClient: mockGetBlockBlobClient,
    })

    mockFromConnectionString.mockReturnValue({
      getContainerClient: mockGetContainerClient,
    })

    mockBlobServiceClient.mockReturnValue({
      getContainerClient: mockGetContainerClient,
    })

    mockGenerateBlobSASQueryParameters.mockReturnValue({
      toString: () => 'sv=2021-06-08&se=2023-01-01T00%3A00%3A00Z&sr=b&sp=r&sig=test',
    })

    vi.doMock('@/lib/env', () => ({
      env: {
        AZURE_ACCOUNT_NAME: 'testaccount',
        AZURE_ACCOUNT_KEY: 'testkey',
        AZURE_CONNECTION_STRING:
          'DefaultEndpointsProtocol=https;AccountName=testaccount;AccountKey=testkey;EndpointSuffix=core.windows.net',
        AZURE_STORAGE_CONTAINER_NAME: 'testcontainer',
      },
    }))

    vi.doMock('@/lib/logs/console/logger', () => ({
      createLogger: vi.fn().mockReturnValue({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    }))

    vi.doMock('@/lib/uploads/core/setup', () => ({
      AZURE_CONFIG: {
        accountName: 'testaccount',
        accountKey: 'testkey',
        connectionString:
          'DefaultEndpointsProtocol=https;AccountName=testaccount;AccountKey=testkey;EndpointSuffix=core.windows.net',
        containerName: 'testcontainer',
      },
    }))
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('uploadToAzure', () => {
    it('should upload a file to Azure storage', async () => {
      const { uploadToAzure } = await import('@/lib/uploads/providers/azure/azure-client')

      const testBuffer = Buffer.from('test file content')
      const fileName = 'test-file.txt'
      const contentType = 'text/plain'

      mockUpload.mockResolvedValueOnce({})

      const result = await uploadToAzure(testBuffer, fileName, contentType)

      expect(mockUpload).toHaveBeenCalledWith(testBuffer, testBuffer.length, {
        blobHTTPHeaders: {
          blobContentType: contentType,
        },
        metadata: {
          originalName: encodeURIComponent(fileName),
          uploadedAt: expect.any(String),
        },
      })

      expect(result).toEqual({
        path: expect.stringContaining('/api/files/serve/azure/'),
        key: expect.stringContaining(fileName.replace(/\s+/g, '-')),
        name: fileName,
        size: testBuffer.length,
        type: contentType,
      })
    })

    it('should handle custom Azure configuration', async () => {
      const { uploadToAzure } = await import('@/lib/uploads/providers/azure/azure-client')

      const testBuffer = Buffer.from('test file content')
      const fileName = 'test-file.txt'
      const contentType = 'text/plain'
      const customConfig = {
        containerName: 'customcontainer',
        accountName: 'customaccount',
        accountKey: 'customkey',
      }

      mockUpload.mockResolvedValueOnce({})

      const result = await uploadToAzure(testBuffer, fileName, contentType, customConfig)

      expect(mockGetContainerClient).toHaveBeenCalledWith('customcontainer')
      expect(result.name).toBe(fileName)
      expect(result.type).toBe(contentType)
    })
  })

  describe('downloadFromAzure', () => {
    it('should download a file from Azure storage', async () => {
      const { downloadFromAzure } = await import('@/lib/uploads/providers/azure/azure-client')

      const testKey = 'test-file-key'
      const testContent = Buffer.from('downloaded content')

      mockDownload.mockResolvedValueOnce({
        readableStreamBody: Readable.from([testContent]),
        contentLength: testContent.length,
      })

      const result = await downloadFromAzure(testKey, undefined, testContent.length)

      expect(mockGetBlockBlobClient).toHaveBeenCalledWith(testKey)
      expect(mockDownload).toHaveBeenCalled()
      expect(result).toEqual(testContent)
    })

    it('bounds the actual bytes when the download length is missing', async () => {
      const { downloadFromAzure } = await import('./azure-client')
      const stream = Readable.from([Buffer.alloc(3), Buffer.alloc(3)])
      mockDownload.mockResolvedValueOnce({ readableStreamBody: stream })
      await expect(downloadFromAzure('photo.png', undefined, 5)).rejects.toThrow('maximum size')
      expect(stream.destroyed).toBe(true)
    })
  })

  describe('deleteFromAzure', () => {
    it('should delete a file from Azure storage', async () => {
      const { deleteFromAzure } = await import('@/lib/uploads/providers/azure/azure-client')

      const testKey = 'test-file-key'

      mockDelete.mockResolvedValueOnce({})

      await deleteFromAzure(testKey)

      expect(mockGetBlockBlobClient).toHaveBeenCalledWith(testKey)
      expect(mockDelete).toHaveBeenCalled()
    })

    it('accepts already deleted blobs and propagates storage failures for retry', async () => {
      const { deleteFromAzure } = await import('@/lib/uploads/providers/azure/azure-client')
      mockDelete.mockResolvedValueOnce({ succeeded: false })
      await expect(deleteFromAzure('deleted-file')).resolves.toBeUndefined()
      mockDelete.mockRejectedValueOnce(new Error('Network unavailable'))
      await expect(deleteFromAzure('pending-file')).rejects.toThrow('Network unavailable')
    })
  })

  describe('getPresignedUrl', () => {
    it('should generate a presigned URL for Azure storage', async () => {
      const { getPresignedUrl } = await import('@/lib/uploads/providers/azure/azure-client')

      const testKey = 'test-file-key'
      const expiresIn = 3600

      const result = await getPresignedUrl(testKey, expiresIn)

      expect(mockGetBlockBlobClient).toHaveBeenCalledWith(testKey)
      expect(mockGenerateBlobSASQueryParameters).toHaveBeenCalled()
      expect(result).toContain('https://test.blob.core.windows.net/container/test-file')
      expect(result).toContain('sv=2021-06-08')
    })
  })

  describe('sanitizeFilenameForMetadata', () => {
    const testCases = [
      { input: 'test file.txt', expected: 'test file.txt' },
      { input: 'test"file.txt', expected: 'testfile.txt' },
      { input: 'test\\file.txt', expected: 'testfile.txt' },
      { input: 'test  file.txt', expected: 'test file.txt' },
      { input: '', expected: 'file' },
    ]

    it.each(testCases)('should sanitize "$input" to "$expected"', async ({ input, expected }) => {
      const { sanitizeFilenameForMetadata } = await import(
        '@/lib/uploads/providers/azure/azure-client'
      )
      expect(sanitizeFilenameForMetadata(input)).toBe(expected)
    })
  })
})
