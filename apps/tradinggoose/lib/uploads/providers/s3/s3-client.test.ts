/** @vitest-environment node */
import { Readable } from 'node:stream'
import { S3Client } from '@aws-sdk/client-s3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const f = vi.hoisted(() => ({
  send: vi.fn(),
  put: vi.fn(),
  get: vi.fn(),
  remove: vi.fn(),
  sign: vi.fn(),
  env: {
    AWS_ACCESS_KEY_ID: 'test-access-key' as string | undefined,
    AWS_SECRET_ACCESS_KEY: 'test-secret-key' as string | undefined,
  },
}))
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn(function () {
    void new.target
    return { send: f.send }
  }),
  PutObjectCommand: f.put,
  GetObjectCommand: f.get,
  DeleteObjectCommand: f.remove,
}))
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: f.sign }))
vi.mock('@/lib/env', () => ({ env: f.env }))
vi.mock('@/lib/uploads/core/setup', () => ({
  S3_CONFIG: { bucket: 'test-bucket', region: 'test-region' },
}))
beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  f.env.AWS_ACCESS_KEY_ID = 'test-access-key'
  f.env.AWS_SECRET_ACCESS_KEY = 'test-secret-key'
})
afterEach(() => vi.restoreAllMocks())

it.each([
  ['test-file.txt', undefined],
  ['test file with spaces.txt', 1000],
] as const)('uploads %s with canonical metadata and size %s', async (name, size) => {
  const { uploadToS3 } = await import('./s3-client')
  const file = Buffer.from('test content')
  const result = await uploadToS3(file, name, 'text/plain', size)
  expect(f.put).toHaveBeenCalledWith({
    Bucket: 'test-bucket',
    Key: expect.stringContaining(name.replaceAll(' ', '-')),
    Body: file,
    ContentType: 'text/plain',
    Metadata: { originalName: encodeURIComponent(name), uploadedAt: expect.any(String) },
  })
  expect(f.send).toHaveBeenCalledExactlyOnceWith(expect.any(Object))
  expect(result).toEqual({
    path: expect.stringContaining('/api/files/serve/s3/'),
    key: expect.stringContaining(name.replaceAll(' ', '-')),
    name,
    size: size ?? file.length,
    type: 'text/plain',
  })
})
it.each([undefined, 1800])('signs with expiration %s', async (expiresIn) => {
  const { getPresignedUrl } = await import('./s3-client')
  f.sign.mockResolvedValueOnce('https://example.com/signed')
  expect(await getPresignedUrl('file.txt', expiresIn)).toBe('https://example.com/signed')
  expect(f.get).toHaveBeenCalledWith({ Bucket: 'test-bucket', Key: 'file.txt' })
  expect(f.sign).toHaveBeenCalledWith({ send: f.send }, expect.any(Object), {
    expiresIn: expiresIn ?? 3600,
  })
})
it('downloads all stream chunks', async () => {
  const { downloadFromS3 } = await import('./s3-client')
  f.send.mockResolvedValueOnce({
    Body: { transformToWebStream: () => new Blob(['chunk1', 'chunk2']).stream() },
  })
  expect(await downloadFromS3('file.txt')).toEqual(Buffer.from('chunk1chunk2'))
  expect(f.get).toHaveBeenCalledWith({ Bucket: 'test-bucket', Key: 'file.txt' })
  expect(f.send).toHaveBeenCalledOnce()
})
it('propagates stream failures', async () => {
  const { downloadFromS3 } = await import('./s3-client')
  const stream = new Readable({
    read() {
      this.destroy(new Error('Stream failed'))
    },
  })
  f.send.mockResolvedValueOnce({ Body: { transformToWebStream: () => Readable.toWeb(stream) } })
  await expect(downloadFromS3('file.txt')).rejects.toThrow('Stream failed')
})
it('deletes the exact object', async () => {
  const { deleteFromS3 } = await import('./s3-client')
  await deleteFromS3('file.txt')
  expect(f.remove).toHaveBeenCalledWith({ Bucket: 'test-bucket', Key: 'file.txt' })
  expect(f.send).toHaveBeenCalledOnce()
})
it.each(['uploadToS3', 'downloadFromS3', 'deleteFromS3', 'getPresignedUrl'] as const)(
  'propagates %s provider failures',
  async (operation) => {
    const api = await import('./s3-client')
    ;(operation === 'getPresignedUrl' ? f.sign : f.send).mockRejectedValueOnce(
      new Error('Provider failed')
    )
    const result =
      operation === 'uploadToS3'
        ? api.uploadToS3(Buffer.from('file'), 'file.txt', 'text/plain')
        : api[operation]('file.txt')
    await expect(result).rejects.toThrow('Provider failed')
  }
)
it.each([true, false])('initializes explicit credentials=%s once', async (explicit) => {
  if (!explicit) {
    f.env.AWS_ACCESS_KEY_ID = undefined
    f.env.AWS_SECRET_ACCESS_KEY = undefined
  }
  const { getS3Client } = await import('./s3-client')
  expect(getS3Client()).toBe(getS3Client())
  expect(S3Client).toHaveBeenCalledExactlyOnceWith({
    region: 'test-region',
    credentials: explicit
      ? { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' }
      : undefined,
  })
})

it('cancels an oversized stored object before reading its body', async () => {
  const pull = vi.fn()
  const cancel = vi.fn()
  f.send.mockResolvedValueOnce({
    ContentLength: 6,
    Body: {
      transformToWebStream: () => new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
    },
  })
  const { downloadFromS3 } = await import('./s3-client')
  await expect(downloadFromS3('photo.png', undefined, 5)).rejects.toThrow('maximum size')
  expect(pull).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledOnce()
})
