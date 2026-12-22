/** @vitest-environment node */
import { createHmac } from 'node:crypto'
import { S3Client } from '@aws-sdk/client-s3'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLogger } from '@/lib/logs/console/logger'
import { uploadExecutionFile } from '@/lib/uploads/contexts/execution'
import { generatePresignedDownloadUrl } from '@/lib/uploads/core/storage-service'
import {
  createVercelDownloadToken,
  verifyVercelDownloadToken,
} from '@/lib/uploads/providers/vercel/download-token'
import {
  downloadFileFromStorage,
  processSingleFileToUserFile,
} from '@/lib/uploads/utils/file-processing'
import {
  assertStorageReferenceAccess,
  extractStorageKey,
  isWorkspaceFileKey,
} from '@/lib/uploads/utils/file-utils'
import { POST as download } from '@/app/api/files/download/route'
import { POST as parse } from '@/app/api/files/parse/route'
import { GET as serve } from '@/app/api/files/serve/[...path]/route'
import { POST as upload } from '@/app/api/files/upload/route'
import { POST as mistral } from '@/app/api/tools/mistral/parse/route'
import { POST as workspaceDownload } from '@/app/api/workspaces/[id]/files/[fileId]/download/route'
import { GET as list } from '@/app/api/workspaces/[id]/files/route'
import { firefliesUploadAudioTool } from '@/tools/fireflies/upload_audio'
import { formatRequestParams } from '@/tools/utils'
import {
  resolveAuthorizedWorkspaceFileReference,
  uploadWorkspaceFile,
} from './workspace-file-manager'

const f = vi.hoisted(() => ({
  rows: [] as any[],
  actor: 'issuer' as string | null,
  allowed: ['issuer'],
  listError: false,
  readError: false,
  provider: 'vercel',
  appUrl: 'https://studio.example',
  read: vi.fn(),
  put: vi.fn(),
  access: vi.fn(),
  hybrid: vi.fn(),
  external: vi.fn(),
  publicFetch: vi.fn(),
  s3: vi.fn(),
  azure: vi.fn(),
  s3Read: vi.fn(),
  azureRead: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    transaction: (write: (tx: unknown) => Promise<void>) =>
      write({ insert: () => ({ values: (row: unknown) => f.rows.push(row) }) }),
    select: () => ({
      from: () => ({
        where: (condition: any) => {
          const query = new PgDialect().sqlToQuery(condition)
          const rows = () =>
            f.rows.filter((row) =>
              query.sql.includes('"key"')
                ? row.key === query.params[0]
                : query.sql.includes('"name"')
                  ? row.workspaceId === query.params[0] && row.name === query.params[1]
                  : query.sql.includes('"id"')
                    ? row.id === query.params[0] && row.workspaceId === query.params[1]
                    : row.workspaceId === query.params[0]
            )
          return {
            limit: async () => {
              if (f.readError) throw new Error('File SELECT failed')
              return rows()
            },
            orderBy: async () => {
              if (f.listError) throw new Error('List SELECT failed')
              return rows()
            },
          }
        },
      }),
    }),
  },
}))
vi.mock('@/lib/auth', () => ({
  getSession: async () => (f.actor ? { user: { id: f.actor } } : null),
}))
vi.mock('@/lib/auth/hybrid', () => ({ checkHybridAuth: f.hybrid }))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: f.access }))
vi.mock('@/lib/billing/storage', () => ({
  checkStorageQuota: vi.fn(),
  lockStorageWorkspace: vi.fn(),
  changeFileStorage: vi.fn(),
}))
vi.mock('@/lib/env', () => ({
  env: { INTERNAL_API_SECRET: 'b3-test-only-secret' },
  getEnv: (name: string) => (name === 'NEXT_PUBLIC_APP_URL' ? f.appUrl : undefined),
}))
vi.mock('@/lib/uploads/core/setup', () => ({
  get USE_S3_STORAGE() {
    return f.provider === 's3'
  },
  get USE_AZURE_STORAGE() {
    return f.provider === 'azure'
  },
  get USE_VERCEL_STORAGE() {
    return f.provider === 'vercel'
  },
  S3_CONFIG: { region: 'mock-region' },
  S3_EXECUTION_FILES_CONFIG: {},
  AZURE_EXECUTION_FILES_CONFIG: {},
  VERCEL_BLOB_CONFIG: { token: 'mock-blob-token', access: 'private' },
}))
vi.mock('@/lib/uploads/core/setup.server', () => ({ UPLOAD_DIR_SERVER: '/mock-uploads' }))
vi.mock('@/lib/uploads/core/config-resolver', () => ({
  getStorageConfig: () => ({
    token: 'mock-blob-token',
    access: 'private',
    bucket: 'shared-bucket',
    region: 'mock-region',
    containerName: 'shared-container',
    accountName: 'account',
  }),
}))
vi.mock('@/lib/uploads', async () => ({
  StorageService: await import('@/lib/uploads/core/storage-service'),
  isUsingCloudStorage: () => true,
  getServePathPrefix: () => '/api/files/serve/vercel/',
}))
vi.mock('@vercel/blob', () => ({ get: f.read, put: f.put, del: vi.fn() }))
vi.mock('@/lib/uploads/providers/s3/s3-client', async (original) => ({
  ...(await original<typeof import('@/lib/uploads/providers/s3/s3-client')>()),
  getPresignedUrlWithConfig: f.s3,
  downloadFromS3: f.s3Read,
}))
vi.mock('@/lib/uploads/providers/azure/azure-client', () => ({
  getPresignedUrlWithConfig: f.azure,
  downloadFromAzure: f.azureRead,
}))
vi.mock('@/lib/uploads/utils/file-utils', async (original) => ({
  ...(await original<typeof import('@/lib/uploads/utils/file-utils')>()),
  fetchPublicStorageUrl: f.publicFetch,
}))
vi.mock('@/lib/file-parsers', () => ({ isSupportedFileType: () => false, parseFile: vi.fn() }))

const workspaceId = '11111111-1111-4111-8111-111111111111'
const key = `${workspaceId}/123456-abc-document.txt`
const filePath = `/api/files/serve/vercel/${encodeURIComponent(key)}`
const request = (path: string, body: unknown) =>
  new NextRequest(`https://studio.example${path}`, { method: 'POST', body: JSON.stringify(body) })
const get = (url: string) => {
  const parsed = new URL(url, 'https://studio.example')
  return serve(new NextRequest(parsed), {
    params: Promise.resolve({
      path: parsed.pathname.split('/api/files/serve/')[1].split('/').map(decodeURIComponent),
    }),
  })
}
beforeEach(() => {
  vi.clearAllMocks()
  f.put.mockImplementation(async (pathname: string) => ({ pathname }))
  f.actor = 'issuer'
  f.allowed = ['issuer']
  f.provider = 'vercel'
  f.appUrl = 'https://studio.example'
  f.listError = false
  f.readError = false
  f.rows = [
    {
      id: 'A',
      workspaceId,
      key,
      name: 'document.txt',
      type: 'text/plain',
      size: 7,
      uploadedBy: 'uploader',
      uploadedAt: new Date(0),
    },
  ]
  f.access.mockImplementation(async (id: string, actor: string) => ({
    hasAccess: id === workspaceId && f.allowed.includes(actor),
    canWrite: id === workspaceId && f.allowed.includes(actor),
  }))
  f.hybrid.mockImplementation(async () => ({ success: !!f.actor, userId: f.actor }))
  f.read.mockImplementation(async () => ({ statusCode: 200, stream: new Response('content').body }))
  f.s3.mockResolvedValue('https://provider.example/s3?native=token')
  f.azure.mockResolvedValue('https://provider.example/azure?native=token')
  f.s3Read.mockResolvedValue(Buffer.from('content'))
  f.azureRead.mockResolvedValue(Buffer.from('content'))
  f.external.mockImplementation(async () => Response.json({ pages: [] }))
  f.publicFetch.mockResolvedValue(new Response('public'))
  vi.stubGlobal('fetch', f.external)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function issue(issuer: string, reference = issuer === 'generic' ? key : filePath) {
  if (issuer === 'Fireflies') {
    const result = await formatRequestParams(firefliesUploadAudioTool, {
      apiKey: 'mock',
      audioFile: { path: reference },
      userId: 'forged-user',
      _context: { userId: f.actor },
    })
    return JSON.parse(result.body as string).variables.input.url as string
  }
  if (issuer === 'Mistral') {
    const result = await mistral(
      request('/api/tools/mistral/parse', {
        apiKey: 'mock',
        filePath: reference,
        userId: 'forged-user',
      })
    )
    expect(result.status).toBe(200)
    return JSON.parse(f.external.mock.calls[0][1].body).document.document_url as string
  }
  const result =
    issuer === 'generic'
      ? await download(
          request('/api/files/download', {
            key: reference,
            context: 'general',
            userId: 'forged-user',
          })
        )
      : await workspaceDownload(
          request(`/api/workspaces/${workspaceId}/files/A/download`, { userId: 'forged-user' }),
          { params: Promise.resolve({ id: workspaceId, fileId: 'A' }) }
        )
  expect(result.status).toBe(200)
  return (await result.json()).downloadUrl as string
}
async function expectParsedContent(filePath: string) {
  const response = await parse(request('/api/files/parse', { filePath }))
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ success: true, output: { content: 'content' } })
}
it('B3.8 authorized live raw parse and genuine general-file fallbacks remain usable', async () => {
  await expectParsedContent(key)
  expect(f.read).toHaveBeenCalledWith(key, { access: 'private', token: 'mock-blob-token' })
  const general = await download(
    request('/api/files/download', { key: 'general.txt', context: 'general' })
  )
  const url = (await general.json()).downloadUrl
  f.actor = null
  expect((await get(url)).status).toBe(200)
  f.actor = 'issuer'
  await expectParsedContent('/api/files/serve/vercel/general.txt')
  expect(
    (
      await mistral(
        request('/api/tools/mistral/parse', {
          apiKey: 'mock',
          filePath: '/api/files/serve/vercel/general.txt',
        })
      )
    ).status
  ).toBe(200)
  expect(f.external).toHaveBeenCalledOnce()
})
it('keeps failed file lookups distinct from missing files before upload and download', async () => {
  f.readError = true
  await expect(
    uploadWorkspaceFile(workspaceId, 'issuer', Buffer.from('x'), 'f.txt', 'text/plain')
  ).rejects.toThrow('File SELECT failed')
  expect(f.put).not.toHaveBeenCalled()
  const response = await workspaceDownload(
    request(`/api/workspaces/${workspaceId}/files/A/download`, {}),
    { params: Promise.resolve({ id: workspaceId, fileId: 'A' }) }
  )
  expect(response.status).toBe(500)
})
it('B3.5 actual list GET and external parse deduplication propagate list failure instead of successful emptiness', async () => {
  f.listError = true
  const response = await list(
    new NextRequest(`https://studio.example/api/workspaces/${workspaceId}/files`),
    { params: Promise.resolve({ id: workspaceId }) }
  )
  expect(response.status).toBe(500)
  expect(await response.json()).toMatchObject({ success: false, error: 'List SELECT failed' })
  const parsed = await parse(
    request('/api/files/parse', { filePath: 'https://public.example/document.txt', workspaceId })
  )
  expect(await parsed.json()).toMatchObject({
    success: false,
    error: expect.stringContaining('List SELECT failed'),
  })
  expect(f.publicFetch).not.toHaveBeenCalled()
  f.listError = false
  f.rows = []
  const empty = await list(
    new NextRequest(`https://studio.example/api/workspaces/${workspaceId}/files`),
    { params: Promise.resolve({ id: workspaceId }) }
  )
  expect(await empty.json()).toMatchObject({ success: true, files: [] })
})
function resign(token: string, update: (payload: any) => void, header?: object) {
  const parts = token.split('.')
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
  update(payload)
  if (header) parts[0] = Buffer.from(JSON.stringify(header)).toString('base64url')
  parts[1] = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const unsigned = parts.slice(0, 2).join('.')
  return `${unsigned}.${createHmac('sha256', 'b3-test-only-secret').update(unsigned).digest('base64url')}`
}
it.each([
  ['malformed', () => 'invalid'],
  ['extra segment', (token: string) => `${token}.extra`],
  ['tampered', (token: string) => `${token.slice(0, -3)}abc`],
  ['header', (token: string) => resign(token, () => {}, { alg: 'none', typ: 'JWT' })],
  ['query context mismatch', (token: string) => token],
  ...Object.entries({
    actorless: { sub: undefined },
    'empty actor': { sub: ' ' },
    expired: { exp: 0 },
    'key mismatch': { key: `${key}.other` },
    'claim context mismatch': { context: 'general' },
    issuer: { iss: 'other' },
    audience: { aud: 'other' },
    type: { type: 'other' },
  }).map(
    ([name, patch]) =>
      [name, (token: string) => resign(token, (p) => Object.assign(p, patch))] as const
  ),
] as const)('B3.10 verifier rejects %s before provider access', async (invalid, mutate) => {
  const token = await createVercelDownloadToken({ key, context: 'workspace', sub: 'issuer' }, 300)
  const url = new URL(filePath, 'https://studio.example')
  url.searchParams.set('downloadToken', mutate(token))
  if (invalid === 'query context mismatch') url.searchParams.set('context', 'general')
  expect((await get(url.toString())).status).toBe(403)
  expect(f.hybrid).not.toHaveBeenCalled()
  expect(f.read).not.toHaveBeenCalled()
})
it('B3.10 signer refuses workspace claims without the issuing actor and preserves actorless general tokens', async () => {
  await expect(createVercelDownloadToken({ key, context: 'workspace' }, 300)).rejects.toThrow(
    'denied'
  )
  await expect(
    createVercelDownloadToken({ key, context: 'general', sub: 'issuer' }, 300)
  ).rejects.toThrow('denied')
  const token = await createVercelDownloadToken({ key: 'general.txt', context: 'general' }, 300)
  expect(await verifyVercelDownloadToken(token)).toMatchObject({
    key: 'general.txt',
    context: 'general',
  })
})
it.each(['s3', 'azure'])(
  'B3.10 %s direct URLs keep the native provider expiry path',
  async (provider) => {
    f.provider = provider
    const url = await generatePresignedDownloadUrl(key, 'workspace', 300, 'issuer')
    expect(url).toBe(`https://provider.example/${provider}?native=token`)
    expect(provider === 's3' ? f.s3 : f.azure).toHaveBeenCalledWith(key, expect.any(Object), 300)
    expect(f.read).not.toHaveBeenCalled()
  }
)

const proxy = (reference: string) =>
  `https://studio.example/api/files/serve/vercel/${encodeURIComponent(reference)}`
const blobUrl = `https://store.private.blob.vercel-storage.com/${key}`
it.each([
  'http://localhost:3000',
  'https://localhost',
  'https://127.0.0.1',
  'http://studio.example',
])(
  'explains external delivery configuration for %s without changing browser access',
  async (origin) => {
    f.appUrl = origin
    const filePath = `https://store.public.blob.vercel-storage.com/${key}`
    await expect(issue('Fireflies', filePath)).rejects.toThrow(/public HTTPS/)
    const response = await mistral(
      request('/api/tools/mistral/parse', { apiKey: 'mock', filePath })
    )
    expect(response.status).toBe(500)
    expect((await response.json()).error).toMatch(/public HTTPS/)
    expect(f.external).not.toHaveBeenCalled()
    expect((await get(await issue('generic'))).status).toBe(200)
  }
)
it('serves the original workspace filename safely in a signed response', async () => {
  f.rows[0].name = 'a\n"résumé".txt'
  const url = await issue('generic')
  f.actor = null
  const response = await get(url)
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Disposition')).toContain(
    "filename*=UTF-8''a%0A%22r%C3%A9sum%C3%A9%22.txt"
  )
})
const references = [
  ['raw', key],
  ['omitted context', filePath],
  ['forged context', `${filePath}?context=general`],
  ['private Blob URL', blobUrl],
  [
    'encoded Blob pathname',
    `https://store.private.blob.vercel-storage.com/${encodeURIComponent(key)}`,
  ],
  ['public Blob URL', `https://store.public.blob.vercel-storage.com/${key}`],
  [
    'SDK host with default port',
    `https://store.private.blob.vercel-storage.com:443/${key}?download=1`,
  ],
  ['proxy around Blob URL', proxy(blobUrl)],
  ['nested proxy', proxy(proxy(blobUrl))],
] as const
it.each(
  references.flatMap(([name, reference]) =>
    ['generic', 'Fireflies', 'Mistral', 'workspace'].map((issuer) => ({ name, reference, issuer }))
  )
)(
  'B3/E1 $issuer authorizes $name through the actual signer and sessionless serve',
  async ({ reference, issuer }) => {
    expect(extractStorageKey(reference)).toBe(key)
    expect(isWorkspaceFileKey(reference)).toBe(true)
    const url = await issue(issuer, reference)
    const token = new URL(url).searchParams.get('downloadToken')!
    expect(await verifyVercelDownloadToken(token)).toEqual({
      key,
      context: 'workspace',
      sub: 'issuer',
    })
    expect(f.rows[0].uploadedBy).toBe('uploader')
    f.actor = null
    f.hybrid.mockClear()
    // Both the issued canonical URL and an equivalent proxy representation use the same authority.
    const served = await get(url)
    expect(served.status).toBe(200)
    expect(await served.text()).toBe('content')
    expect(f.hybrid).not.toHaveBeenCalled()
    const aliased = `${proxy(reference)}?downloadToken=${token}`
    expect((await get(aliased)).status).toBe(200)
    expect(f.read).toHaveBeenLastCalledWith(key, { access: 'private', token: 'mock-blob-token' })
    expect(f.access).toHaveBeenLastCalledWith(workspaceId, 'issuer')
    f.read.mockClear()
    f.allowed = []
    expect((await get(aliased)).status).toBe(403)
    f.allowed = ['issuer']
    f.rows = []
    expect((await get(aliased)).status).toBe(403)
    expect(f.read).not.toHaveBeenCalled()
  }
)
it.each(references)(
  'B3/E1 %s cannot reissue, parse or serve a missing or revoked workspace file',
  async (_name, reference) => {
    for (const state of ['revoked', 'missing']) {
      f.allowed = state === 'revoked' ? [] : ['issuer']
      if (state === 'missing') f.rows = []
      await expect(resolveAuthorizedWorkspaceFileReference(reference, 'issuer')).rejects.toThrow(
        'denied'
      )
      expect(
        (await download(request('/api/files/download', { key: reference, context: 'general' })))
          .status
      ).toBe(403)
      expect(
        (
          await mistral(
            request('/api/tools/mistral/parse', { apiKey: 'mock', filePath: reference })
          )
        ).status
      ).toBe(403)
      expect((await parse(request('/api/files/parse', { filePath: reference }))).status).toBe(403)
      await expect(
        formatRequestParams(firefliesUploadAudioTool, {
          apiKey: 'mock',
          audioFile: { path: reference },
          _context: { userId: 'issuer' },
        })
      ).rejects.toThrow('denied')
      expect((await get(proxy(reference))).status).toBe(403)
    }
    expect(f.read).not.toHaveBeenCalled()
    expect(f.external).not.toHaveBeenCalled()
    expect(f.publicFetch).not.toHaveBeenCalled()
    expect(f.s3).not.toHaveBeenCalled()
    expect(f.azure).not.toHaveBeenCalled()
  }
)
it.each(references)(
  'E1 %s keeps canonical subject and context checks in builder/signer/verifier',
  async (_name, reference) => {
    await expect(generatePresignedDownloadUrl(reference, 'general', 300)).rejects.toThrow('denied')
    await expect(createVercelDownloadToken({ key: reference }, 300)).rejects.toThrow('denied')
    await expect(
      createVercelDownloadToken({ key: reference, context: 'workspace' }, 300)
    ).rejects.toThrow('denied')
    const url = await generatePresignedDownloadUrl(reference, 'workspace', 300, 'issuer')
    const token = new URL(url).searchParams.get('downloadToken')!
    expect(await verifyVercelDownloadToken(token)).toEqual({
      key,
      context: 'workspace',
      sub: 'issuer',
    })
    const aliasClaim = resign(token, (p) => {
      p.key = reference
    })
    expect(await verifyVercelDownloadToken(aliasClaim)).toEqual({
      key,
      context: 'workspace',
      sub: 'issuer',
    })
    f.actor = null
    expect((await get(`${proxy(reference)}?downloadToken=${aliasClaim}`)).status).toBe(200)
    f.read.mockClear()
    for (const context of ['general', undefined]) {
      const invalid = resign(aliasClaim, (p) => {
        p.context = context
        p.sub = undefined
      })
      expect(await verifyVercelDownloadToken(invalid)).toBeNull()
      expect((await get(`${proxy(reference)}?downloadToken=${invalid}`)).status).toBe(403)
    }
    expect(f.read).not.toHaveBeenCalled()
    expect(f.hybrid).not.toHaveBeenCalled()
  }
)
it('E1 preserves genuine external/general aliases, S3/Azure extraction and workspace locators', async () => {
  const external = `https://store.private.blob.vercel-storage.com.example/${key}`
  expect(extractStorageKey(external)).toBe(external)
  expect(isWorkspaceFileKey(external)).toBe(false)
  expect(await resolveAuthorizedWorkspaceFileReference(external, 'issuer')).toBeNull()
  expect(await issue('Fireflies', external)).toBe(external)
  expect(await issue('Mistral', external)).toBe(external)
  for (const provider of ['s3', 'azure'])
    expect(extractStorageKey(`/api/files/serve/${provider}/${encodeURIComponent(key)}`)).toBe(key)
  const general = await issue(
    'generic',
    'https://store.private.blob.vercel-storage.com/general.txt'
  )
  f.actor = null
  expect((await get(general)).status).toBe(200)
  expect(f.read).toHaveBeenLastCalledWith('general.txt', {
    access: 'private',
    token: 'mock-blob-token',
  })
  f.actor = 'issuer'
  f.read.mockClear()
  for (const locator of ['workspaceId', 'fileId'])
    expect(
      (
        await download(
          request('/api/files/download', { key: `${proxy(blobUrl)}?${locator}=other` })
        )
      ).status
    ).toBe(403)
  expect(f.read).not.toHaveBeenCalled()
})
it.each([
  'folder/../private',
  'folder/%2e/private',
  'folder/.%2E/private',
  'folder/%252e%252e/private',
  'folder/%255cprivate',
  '%2fprivate',
  'report%2f..%2fprivate',
  'report%252f..%255cprivate',
  'report%5C..%5cprivate',
  'report%2F%252e./private',
  '1730000000000-report%2F%252e.%2Fprivate',
  'report%2F',
  key.replace('/', '%2F'),
  key.replace('/', '%252f'),
])('E1 preserves invalid terminal-path rejection through nested proxies: %s', (path) => {
  expect(() => assertStorageReferenceAccess(proxy(proxy(path)))).toThrow('denied')
})

const literalS3Filenames = [
  'report%25.txt',
  'report%2e.txt',
  'a%2E%252eb.txt',
  'report%2f.txt',
  'report%2F.txt',
  'report%252f.txt',
  'report%5c.txt',
  'report%00.txt',
]
it.each(literalS3Filenames)(
  'signs, attaches and serves the exact general S3 upload key for %s',
  async (name) => {
    f.provider = 's3'
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue(undefined)
    const body = new FormData()
    body.set('file', new File(['content'], name, { type: 'text/plain' }))
    const response = await upload(
      new NextRequest('https://studio.example/api/files/upload', { method: 'POST', body })
    )
    expect(response.status).toBe(200)
    const logger = createLogger('test')
    const uploaded = await response.json()
    const file = processSingleFileToUserFile(uploaded, 'request', logger)
    expect(file.key).toContain(`-${name}`)
    expect(send.mock.calls[0][0]).toMatchObject({ input: { Key: file.key } })
    for (const literal of [file.key, name]) {
      await issue('generic', literal)
      expect(f.s3).toHaveBeenLastCalledWith(literal, expect.any(Object), 300)
    }
    const bytes = await downloadFileFromStorage(file, 'request', logger, {
      actorUserId: 'issuer',
      signal: new AbortController().signal,
    })
    expect(bytes.toString()).toBe('content')
    expect(f.s3Read).toHaveBeenCalledExactlyOnceWith(file.key, expect.any(Object))
    const served = await get(uploaded.path)
    expect(await served.text()).toBe('content')
    expect(f.s3Read).toHaveBeenLastCalledWith(file.key, expect.any(Object))
  }
)

const filenames = [
  'report#1.txt',
  'report?1.txt',
  'report%1.txt',
  'report%zz.txt',
  'report%23.txt',
  'report%25.txt',
  'report%2e.txt',
  'report?workspaceId=other#1%zz.txt',
]
it.each(filenames)(
  'F1 preserves exact terminal %s across actual parsing and signed workspace downloads',
  async (filename) => {
    const exact = `${workspaceId}/123456-abc-${filename}`
    f.rows[0].key = exact
    const nativeUrl = `https://store.private.blob.vercel-storage.com/${encodeURIComponent(exact)}?download=1#fragment`
    for (const reference of [
      exact,
      proxy(exact),
      proxy(proxy(exact)),
      nativeUrl,
      proxy(nativeUrl),
    ]) {
      expect(extractStorageKey(reference)).toBe(exact)
      expect(() => assertStorageReferenceAccess(reference)).not.toThrow()
      await expectParsedContent(reference)
      expect(f.read).toHaveBeenLastCalledWith(exact, {
        access: 'private',
        token: 'mock-blob-token',
      })
      for (const issuer of ['generic', 'Mistral', 'Fireflies', 'workspace']) {
        f.external.mockClear()
        const url = await issue(issuer, reference)
        expect(
          await verifyVercelDownloadToken(new URL(url).searchParams.get('downloadToken')!)
        ).toEqual({ key: exact, context: 'workspace', sub: 'issuer' })
        f.actor = null
        expect((await get(url)).status).toBe(200)
        expect(f.read).toHaveBeenLastCalledWith(exact, {
          access: 'private',
          token: 'mock-blob-token',
        })
        f.actor = 'issuer'
      }
    }
    const url = await generatePresignedDownloadUrl(nativeUrl, 'workspace', 300, 'issuer')
    f.read.mockClear()
    f.actor = null
    f.allowed = []
    expect((await get(url)).status).toBe(403)
    f.allowed = ['issuer']
    f.rows = []
    expect((await get(url)).status).toBe(403)
    expect(f.read).not.toHaveBeenCalled()
  }
)
it.each(
  ['s3', 'azure', 'vercel'].flatMap((provider) =>
    filenames.map((filename) => ({ provider, filename }))
  )
)(
  'F1 $provider general parse and Mistral preserve exact $filename',
  async ({ provider, filename }) => {
    f.provider = provider
    const exact = `1730000000000-${filename}`
    const reference = `/api/files/serve/${provider}/${encodeURIComponent(exact)}?context=general#fragment`
    const read = provider === 's3' ? f.s3Read : provider === 'azure' ? f.azureRead : f.read
    expect(extractStorageKey(reference)).toBe(exact)
    for (const filePath of [exact, reference]) {
      await expectParsedContent(filePath)
      expect(read).toHaveBeenLastCalledWith(exact, expect.any(Object))
    }
    const url = await issue('Mistral', reference)
    if (provider === 'vercel') {
      expect(
        await verifyVercelDownloadToken(new URL(url).searchParams.get('downloadToken')!)
      ).toMatchObject({ key: exact, context: 'general' })
      f.actor = null
      expect((await get(url)).status).toBe(200)
      expect(read).toHaveBeenLastCalledWith(exact, expect.any(Object))
    } else {
      expect(provider === 's3' ? f.s3 : f.azure).toHaveBeenLastCalledWith(
        exact,
        expect.any(Object),
        300
      )
      expect(url).toBe(`https://provider.example/${provider}?native=token`)
    }
  }
)
it.each([
  `${'/api/files/serve/'.repeat(20)}general.txt`,
  proxy('a'.repeat(16 * 1024)),
  '/api/files/serve/vercel/broken%zz',
  proxy('/api/files/serve/vercel/broken%zz'),
  'https://store.private.blob.vercel-storage.com/broken%zz',
  'https://storage.example/folder/%252e%252e?download=1',
  '/api/files/serve/vercel/folder%2F..%2Fprivate',
  '/api/files/serve/vercel/%252fprivate',
  '/api/files/serve/vercel/folder%5Cprivate',
  '/api/files/serve/vercel/folder%00private',
])('F1 rejects malformed or dangerous encoded layer %# before providers', async (reference) => {
  expect(() => assertStorageReferenceAccess(reference)).toThrow('denied')
  expect((await parse(request('/api/files/parse', { filePath: reference }))).status).toBe(403)
  expect((await download(request('/api/files/download', { key: reference }))).status).toBe(403)
  expect(f.read).not.toHaveBeenCalled()
  expect(f.external).not.toHaveBeenCalled()
})

it('keeps execution files downloadable when the workflow UUID starts with decimal digits', async () => {
  const file = await uploadExecutionFile(
    { workspaceId, workflowId: '12345678-1234-4abc-8def-123456789abc', executionId: 'run' },
    Buffer.from('content'),
    'report.txt',
    'text/plain'
  )
  const urls = [file.url]
  for (const options of [{ context: 'execution' }, { isExecutionFile: true }]) {
    const result = await download(request('/api/files/download', { key: file.key, ...options }))
    expect(result.status).toBe(200)
    urls.push((await result.json()).downloadUrl)
  }
  const filePath = proxy(file.key)
  await expectParsedContent(filePath)
  urls.push(await issue('Mistral', filePath))
  const bytes = await downloadFileFromStorage(file, 'request', createLogger('test'), {
    actorUserId: 'issuer',
    workspaceId,
    signal: new AbortController().signal,
  })
  expect(bytes.toString()).toBe('content')
  f.actor = null
  for (const url of urls) {
    const token = new URL(url).searchParams.get('downloadToken')!
    expect(await verifyVercelDownloadToken(token)).toMatchObject({
      key: file.key,
      context: 'execution',
    })
    expect((await get(url)).status).toBe(200)
    expect(f.read).toHaveBeenLastCalledWith(file.key, expect.any(Object))
  }
})

it('signs a new workspace upload at the actual Fireflies boundary', async () => {
  f.rows = []
  const file = await uploadWorkspaceFile(
    workspaceId,
    'issuer',
    Buffer.from('recording'),
    'audio.mp3',
    'audio/mpeg'
  )
  expect(file.url).toMatch(/^\/api\/files\/serve\/vercel\//)
  expect(file.url).not.toContain('downloadToken')
  expect(f.rows[0]).toMatchObject({ key: file.key, size: 9, uploadedBy: 'issuer' })
  const url = await issue('Fireflies', file.url)
  expect(await verifyVercelDownloadToken(new URL(url).searchParams.get('downloadToken')!)).toEqual({
    key: file.key,
    context: 'workspace',
    sub: 'issuer',
  })
  f.actor = null
  expect((await get(url)).status).toBe(200)
})
it('Fireflies refuses absent actors and propagates native signing failures', async () => {
  f.actor = null
  await expect(issue('Fireflies')).rejects.toThrow('denied')
  f.actor = 'issuer'
  f.provider = 's3'
  f.s3.mockRejectedValueOnce(new Error('Signing unavailable'))
  await expect(issue('Fireflies')).rejects.toThrow('Signing unavailable')
  f.s3.mockResolvedValueOnce('/api/files/serve/workspace/document.txt')
  await expect(issue('Fireflies')).rejects.toThrow('Audio URL must be a valid HTTPS URL')
})
