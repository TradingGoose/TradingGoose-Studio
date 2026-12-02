/** @vitest-environment node */
import { beforeEach, expect, it, vi } from 'vitest'
import { deleteFromVercel, downloadFromVercel } from './vercel-client'

const f = vi.hoisted(() => ({ get: vi.fn(), remove: vi.fn() }))
const config = { token: 'blob-token', access: 'private' as const }
vi.mock('@vercel/blob', () => ({ del: f.remove, get: f.get, put: vi.fn() }))
vi.mock('@/lib/uploads/core/setup', () => ({
  VERCEL_BLOB_CONFIG: { token: 'blob-token', access: 'private' },
}))
beforeEach(() => vi.clearAllMocks())
it('downloads the native get() stream', async () => {
  f.get.mockResolvedValueOnce({
    statusCode: 200,
    stream: new Response('hello from blob').body,
    blob: { size: 15 },
  })
  expect((await downloadFromVercel('file.txt', config)).toString()).toBe('hello from blob')
  expect(f.get).toHaveBeenCalledWith('file.txt', config)
})
it('deletes the native pathname with its configured token', async () => {
  await deleteFromVercel('kb/report.pdf', config)
  expect(f.remove).toHaveBeenCalledWith('kb/report.pdf', { token: 'blob-token' })
})

it('stops reading when streamed bytes exceed the reported size and the limit', async () => {
  const cancel = vi.fn()
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    controller.enqueue(new Uint8Array(3))
    if (pull.mock.calls.length === 3) controller.close()
  })
  f.get.mockResolvedValueOnce({
    statusCode: 200,
    stream: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
    blob: { size: 2 },
  })
  await expect(downloadFromVercel('photo.webp', config, 5)).rejects.toThrow('maximum size')
  expect(pull).toHaveBeenCalledTimes(2)
  expect(cancel).toHaveBeenCalledOnce()
})
