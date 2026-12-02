import { join } from 'node:path'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const owner = { id: 'owner-1', username: 'jane.doe', image: null as string | null }
const signedIn = vi.fn()
const selectWhere = vi.fn()
const signAzureDownload = vi.fn(() => {
  throw new Error('Account key is required')
})
const objects = new Map<string, Buffer>()
const read = vi.fn((location: string, _maxBytes?: number) => {
  const buffer = objects.get(location)
  if (!buffer) throw new Error(`Fixture missing at ${location}`)
  return buffer
})

vi.mock('@/lib/env', () => ({ env: process.env, getEnv: (name: string) => process.env[name] }))
vi.mock('@/lib/auth', () => ({ getSession: () => (signedIn() ? { user: owner } : null) }))
vi.mock('@/lib/auth/hybrid', () => ({
  checkHybridAuth: () => ({ success: signedIn(), userId: owner.id }),
}))
vi.mock('@tradinggoose/db', () => {
  const queries = {
    execute: vi.fn(),
    select: () => ({ from: () => ({ where: selectWhere }) }),
    update: () => ({
      set: ({ image }: { image: string | null }) => ({
        where: () => ({
          returning: () => [Object.assign(owner, { image })],
        }),
      }),
    }),
  }
  return { db: { ...queries, transaction: (run: (tx: typeof queries) => unknown) => run(queries) } }
})
vi.mock('@/lib/uploads', async () => import('@/lib/uploads/core/setup'))
vi.mock('@/lib/workflows/utils', () => ({}))
vi.mock('@/lib/uploads/contexts/workspace', () => ({
  resolveAuthorizedWorkspaceFileReference: () => null,
}))
vi.mock('@/lib/uploads/core/setup.server', () => ({
  UPLOAD_DIR_SERVER: join(process.cwd(), 'uploads'),
}))
vi.mock('fs/promises', async (original) => ({
  ...(await original<typeof import('fs/promises')>()),
  mkdir: vi.fn(),
  stat: (path: string) => ({ size: objects.get(path)?.length, isFile: () => objects.has(path) }),
  unlink: (path: string) => objects.delete(path),
  writeFile: (path: string, bytes: Buffer) => objects.set(path, bytes),
  readFile: (path: string) => read(path),
  open: async (path: string) => ({
    stat: async () => ({ size: objects.get(path)!.length }),
    readableWebStream: () =>
      new ReadableStream(
        {
          pull(controller) {
            controller.enqueue(read(path))
            controller.close()
          },
        },
        { highWaterMark: 0 }
      ),
    close: vi.fn(),
  }),
}))
vi.mock('fs', async (original) => ({
  ...(await original<typeof import('fs')>()),
  existsSync: (path: string) => objects.has(path),
}))
vi.mock('@/lib/uploads/providers/s3/s3-client', () => ({
  getS3Client: () => ({
    send: ({ input }: { input: { Bucket: string; Key: string } }) => ({
      ContentLength: objects.get(`${input.Bucket}/${input.Key}`)?.length,
    }),
  }),
  sanitizeFilenameForMetadata: (name: string) => name,
  downloadFromS3: (key: string, config: { bucket: string }, maxBytes?: number) =>
    read(`${config.bucket}/${key}`, maxBytes),
  deleteFromS3: (key: string, config: { bucket: string }) =>
    objects.delete(`${config.bucket}/${key}`),
}))
vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: (_client: unknown, { input }: { input: { Bucket: string; Key: string } }) =>
    `https://s3.example/${input.Bucket}/${input.Key}`,
}))
vi.mock('@/lib/uploads/providers/azure/azure-client', () => ({
  getAzureServiceClient: () => ({
    getContainerClient: (container: string) => ({
      getBlockBlobClient: (key: string) => ({
        getProperties: () => ({ contentLength: objects.get(`${container}/${key}`)?.length }),
      }),
    }),
  }),
  uploadToAzure: (
    bytes: Buffer,
    key: string,
    _type: string,
    config: { containerName: string },
    _size: number,
    preserve: boolean
  ) => {
    expect(preserve).toBe(true)
    objects.set(`${config.containerName}/${key}`, bytes)
    return { key, path: `/api/files/serve/azure/${encodeURIComponent(key)}?version=1&context=old` }
  },
  downloadFromAzure: (key: string, config: { containerName: string }, maxBytes?: number) =>
    read(`${config.containerName}/${key}`, maxBytes),
  getPresignedUrlWithConfig: signAzureDownload,
  deleteFromAzure: (key: string, config: { containerName: string }) =>
    objects.delete(`${config.containerName}/${key}`),
}))
vi.mock('@vercel/blob', () => ({
  head: (key: string, { token }: { token: string }) => ({
    size: objects.get(`${token}/${key}`)?.length,
  }),
}))
vi.mock('@/lib/uploads/providers/vercel/vercel-client', () => ({
  downloadFromVercel: (key: string, config: { token: string }, maxBytes?: number) =>
    read(`${config.token}/${key}`, maxBytes),
  deleteFromVercel: (key: string, config: { token: string }) =>
    objects.delete(`${config.token}/${key}`),
}))

const origin = 'http://localhost'
const params = Promise.resolve({ username: 'JANE.DOE' })
function request(path: string, method: string, body?: BodyInit) {
  return new NextRequest(origin + path, { method, body })
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  objects.clear()
  vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  owner.image = null
  signedIn.mockReturnValue(true)
  selectWhere.mockImplementation(() =>
    Object.assign([owner], {
      limit: () => Object.assign([owner], { for: () => [owner] }),
    })
  )
})
afterEach(() => vi.unstubAllEnvs())

describe.each([
  ['', 'png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
  [
    'different-location',
    'webp',
    Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAdQwIj+ByKi/wEA', 'base64'),
  ],
] as const)('dedicated profile storage = "%s", format = %s', (dedicated, format, contents) => {
  it.each(['s3', 'azure', 'vercel', 'local'])(
    'persists and serves the same %s object to the owner and a guest',
    async (provider) => {
      vi.stubEnv('STORAGE_PROVIDER', provider)
      vi.stubEnv('AWS_REGION', 'us-east-1')
      vi.stubEnv('S3_BUCKET_NAME', 'general')
      vi.stubEnv('S3_PROFILE_PICTURES_BUCKET_NAME', dedicated)
      vi.stubEnv('AZURE_STORAGE_CONTAINER_NAME', 'general')
      vi.stubEnv('AZURE_STORAGE_PROFILE_PICTURES_CONTAINER_NAME', dedicated)
      vi.stubEnv('AZURE_CONNECTION_STRING', 'fixture')
      vi.stubEnv('AZURE_ACCOUNT_NAME', '')
      vi.stubEnv('AZURE_ACCOUNT_KEY', '')
      vi.stubEnv('BLOB_READ_WRITE_TOKEN', 'fixture-blob-token')
      vi.stubEnv('INTERNAL_API_SECRET', 'fixture-api-secret')
      const { POST: presign } = await import('@/app/api/files/presigned/route')
      const { POST: upload } = await import('@/app/api/files/upload/route')
      const { PATCH } = await import('@/app/api/users/me/profile/route')
      const { GET: serve } = await import('@/app/api/files/serve/[...path]/route')
      const { GET: avatar } = await import('./route')
      const purpose = '?type=profile-pictures'
      const pre = await presign(
        request(
          `/api/files/presigned${purpose}`,
          'POST',
          JSON.stringify({
            fileName: `photo.${format}`,
            contentType: `image/${format}`,
            fileSize: contents.length,
            userId: 'another',
          })
        )
      )
      expect(pre.status).toBe(200)
      const signed = await pre.json()
      let { key, path } = signed.fileInfo
      let receipt = signed.clientUploadAuthorization
      let location: string
      if (provider === 's3') {
        expect(signed.directUploadSupported).toBe(true)
        location = new URL(signed.presignedUrl).pathname.slice(1)
        expect(location).toBe(`general/${key}`)
        objects.set(location, contents)
      } else if (provider === 'vercel') {
        expect(signed.requiresClientUpload).toBe(true)
        const { verifyUploadToken } = await import('@/lib/uploads/core/upload-token')
        const claims = await verifyUploadToken(receipt)
        expect(claims).toMatchObject({
          context: 'profile-pictures',
          pathname: key,
          userId: owner.id,
          size: contents.length,
        })
        location = `fixture-blob-token/${claims!.pathname}`
        objects.set(location, contents)
      } else {
        expect(signed.directUploadSupported).toBe(false)
        const form = new FormData()
        form.append(
          'file',
          new File([new Uint8Array(contents)], `photo.${format}`, { type: `image/${format}` })
        )
        const multipart = await upload(request(`/api/files/upload${purpose}`, 'POST', form))
        expect(multipart.status).toBe(200)
        const file = await multipart.json()
        key = file.key
        path = file.path
        receipt = file.clientUploadAuthorization
        location = provider === 'azure' ? `general/${key}` : join(process.cwd(), 'uploads', key)
        if (provider === 'azure') {
          expect(new URL(path, origin).searchParams.get('version')).toBe('1')
          expect(signAzureDownload).toHaveBeenCalledWith(
            key,
            expect.objectContaining({ containerName: 'general' }),
            86400
          )
        }
      }
      expect(key).toMatch(/^profile-pictures\/owner-1\/[^/]+$/)
      expect(key.endsWith(`.${format}`)).toBe(true)
      expect(new URL(path, origin).searchParams.get('context')).toBe('general')
      expect([...objects.keys()]).toEqual([location])
      const previousKey = 'profile-pictures/owner-1/previous.png'
      const previousLocation = location.replace(key, previousKey)
      owner.image = path
        .replace(encodeURIComponent(key), encodeURIComponent(previousKey))
        .replace(key, previousKey)
      objects.set(previousLocation, Buffer.from('previous photo'))
      const update = () =>
        request('/api/users/me/profile', 'PATCH', JSON.stringify({ image: path }))
      expect((await PATCH(update())).status).toBe(403)
      expect(objects.has(previousLocation)).toBe(true)
      const patch = update()
      patch.headers.set('x-profile-upload', receipt)
      const saved = await PATCH(patch)
      expect(saved.status).toBe(200)
      expect((await saved.json()).user.image).toBe(path)
      expect(objects.has(previousLocation)).toBe(false)
      const parts = new URL(path, origin).pathname
        .replace('/api/files/serve/', '')
        .split('/')
        .map(decodeURIComponent)
      const serveOwner = () =>
        serve(request(path, 'GET'), { params: Promise.resolve({ path: parts }) })
      const privateImage = await serveOwner()
      expect(privateImage.status).toBe(200)
      expect(Buffer.from(await privateImage.arrayBuffer())).toEqual(contents)
      signedIn.mockReturnValue(false)
      expect((await serveOwner()).status).toBe(401)
      const publicImage = await avatar(request('/api/users/jane.doe/avatar', 'GET'), { params })
      expect(new PgDialect().sqlToQuery(selectWhere.mock.lastCall![0])).toMatchObject({
        sql: '"user"."username" = $1',
        params: ['jane.doe'],
      })
      expect(publicImage.status).toBe(200)
      expect(publicImage.headers.get('Cache-Control')).toBe('no-store')
      expect(publicImage.headers.get('Content-Type')).toBe(`image/${format}`)
      expect(publicImage.headers.get('Content-Disposition')).toMatch(/^inline;/)
      expect(publicImage.headers.get('X-Content-Type-Options')).toBe('nosniff')
      expect(Buffer.from(await publicImage.arrayBuffer())).toEqual(contents)
      if (provider !== 'local') expect(read).toHaveBeenLastCalledWith(location, 5 * 1024 * 1024)
    }
  )
})

it.each([
  [5 * 1024 * 1024, 200],
  [5 * 1024 * 1024 + 1, 404],
])('checks the actual %i-byte local avatar before returning it', async (size, status) => {
  vi.stubEnv('STORAGE_PROVIDER', 'local')
  const key = 'profile-pictures/owner-1/avatar.webp'
  owner.image = `/api/files/serve/${key}?context=general`
  objects.set(join(process.cwd(), 'uploads', key), Buffer.alloc(size))
  signedIn.mockReturnValue(false)
  const { GET } = await import('./route')
  const response = await GET(request('/api/users/jane.doe/avatar', 'GET'), { params })
  expect(response.status).toBe(status)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect((await response.arrayBuffer()).byteLength).toBe(status === 200 ? size : 0)
  expect(read).toHaveBeenCalledTimes(status === 200 ? 1 : 0)
})

it.each([
  null,
  'https://avatars.githubusercontent.com/user.png',
  '/api/files/serve/s3/old-avatar.png',
  '/api/files/serve/s3/profile-pictures%2Fanother-user%2Fa.png',
  '/api/files/serve/profile-pictures/owner-1/extra/a.png',
  '/api/files/serve/other/key.png',
  '/api/files/serve/profile-pictures/owner-1/avatar.html',
  '/api/files/serve/profile-pictures/owner-1/avatar.svg',
])('returns a private-key-safe missing response for unmatched profile images', async (image) => {
  owner.image = image
  const { GET } = await import('./route')
  const response = await GET(request('/api/users/jane.doe/avatar', 'GET'), { params })
  expect(response.status).toBe(404)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.text()).toBe('')
  expect(read).not.toHaveBeenCalled()
})
