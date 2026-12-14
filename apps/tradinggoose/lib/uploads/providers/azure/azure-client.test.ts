/** @vitest-environment node */
import { Readable } from 'node:stream'
import { beforeEach, expect, it, vi } from 'vitest'

const f = vi.hoisted(() => ({
  upload: vi.fn(),
  download: vi.fn(),
  remove: vi.fn(),
  blob: vi.fn(),
  container: vi.fn(),
  connect: vi.fn(),
  sign: vi.fn(),
}))
vi.mock('@azure/storage-blob', () => ({
  BlobServiceClient: { fromConnectionString: f.connect },
  StorageSharedKeyCredential: vi.fn(function () {
    void new.target
  }),
  generateBlobSASQueryParameters: f.sign,
  BlobSASPermissions: { parse: () => 'r' },
}))
vi.mock('@/lib/uploads/core/setup', () => ({
  AZURE_CONFIG: {
    accountName: 'testaccount',
    accountKey: 'testkey',
    connectionString: 'connection-string',
    containerName: 'testcontainer',
  },
}))
beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  f.blob.mockReturnValue({
    upload: f.upload,
    download: f.download,
    deleteIfExists: f.remove,
    url: 'https://test.blob.core.windows.net/container/file',
  })
  f.container.mockReturnValue({ getBlockBlobClient: f.blob })
  f.connect.mockReturnValue({ getContainerClient: f.container })
  f.sign.mockReturnValue({ toString: () => 'sv=2021-06-08&sig=test' })
})
it.each([
  undefined,
  { containerName: 'customcontainer', accountName: 'customaccount', accountKey: 'customkey' },
])('uploads with configuration %j', async (config) => {
  const { uploadToAzure } = await import('./azure-client')
  const file = Buffer.from('file content')
  const result = config
    ? await uploadToAzure(file, 'test-file.txt', 'text/plain', config)
    : await uploadToAzure(file, 'test-file.txt', 'text/plain')
  expect(f.container).toHaveBeenCalledWith(config?.containerName ?? 'testcontainer')
  expect(f.upload).toHaveBeenCalledWith(file, file.length, {
    blobHTTPHeaders: { blobContentType: 'text/plain' },
    metadata: { originalName: 'test-file.txt', uploadedAt: expect.any(String) },
  })
  expect(result).toEqual({
    path: expect.stringContaining('/api/files/serve/azure/'),
    key: expect.stringContaining('test-file.txt'),
    name: 'test-file.txt',
    size: file.length,
    type: 'text/plain',
  })
})
it('downloads the selected object', async () => {
  const { downloadFromAzure } = await import('./azure-client')
  const file = Buffer.from('downloaded content')
  f.download.mockResolvedValueOnce({
    readableStreamBody: Readable.from([file]),
    contentLength: file.length,
  })
  expect(await downloadFromAzure('file-key', undefined, file.length)).toEqual(file)
  expect(f.blob).toHaveBeenCalledWith('file-key')
  expect(f.download).toHaveBeenCalledOnce()
})
it('deletes the selected object, accepts absence and propagates failure', async () => {
  const { deleteFromAzure } = await import('./azure-client')
  f.remove
    .mockResolvedValueOnce({ succeeded: true })
    .mockResolvedValueOnce({ succeeded: false })
    .mockRejectedValueOnce(new Error('Network unavailable'))
  await deleteFromAzure('file-key')
  expect(f.blob).toHaveBeenCalledWith('file-key')
  expect(f.remove).toHaveBeenCalledOnce()
  await expect(deleteFromAzure('absent')).resolves.toBeUndefined()
  await expect(deleteFromAzure('pending')).rejects.toThrow('Network unavailable')
})
it('signs the selected object', async () => {
  const { getPresignedUrl } = await import('./azure-client')
  expect(await getPresignedUrl('file-key', 3600)).toBe(
    'https://test.blob.core.windows.net/container/file?sv=2021-06-08&sig=test'
  )
  expect(f.blob).toHaveBeenCalledWith('file-key')
  expect(f.sign).toHaveBeenCalledOnce()
})
it.each([
  ['test file.txt', 'test file.txt'],
  ['test"file.txt', 'testfile.txt'],
  ['test\\file.txt', 'testfile.txt'],
  ['test  file.txt', 'test file.txt'],
  ['', 'file'],
])('sanitizes metadata %s to %s', async (input, expected) => {
  const { sanitizeFilenameForMetadata } = await import('./azure-client')
  expect(sanitizeFilenameForMetadata(input)).toBe(expected)
})

it('bounds the actual bytes when the download length is missing', async () => {
  const { downloadFromAzure } = await import('./azure-client')
  const stream = Readable.from([Buffer.alloc(3), Buffer.alloc(3)])
  f.download.mockResolvedValueOnce({ readableStreamBody: stream })
  await expect(downloadFromAzure('photo.png', undefined, 5)).rejects.toThrow('maximum size')
  expect(stream.destroyed).toBe(true)
})
