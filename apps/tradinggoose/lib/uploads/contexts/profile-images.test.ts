/** @vitest-environment node */
import '@/app/api/__test-utils__/upload-signing'

import { db } from '@tradinggoose/db'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { organization, testUtils } from 'better-auth/plugins'
import { PgDialect } from 'drizzle-orm/pg-core'
import { decodeJwt, SignJWT } from 'jose'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { auth } from '@/lib/auth'
import { env } from '@/lib/env'
import { createUploadToken } from '@/lib/uploads/core/upload-token'
import { MAX_FILE_SIZE } from '@/lib/uploads/utils/validation'
import { DELETE } from '@/app/api/files/upload/route'
import { PUT } from '@/app/api/organizations/[id]/route'
import { PATCH } from '@/app/api/users/me/profile/route'
import {
  organizationProfileImageHooks,
  profileImagePath,
  profileImageWrite,
  removeUnusedProfileImage,
  validateNativeProfileImage,
} from './profile-images'

vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  vi.stubEnv('BETTER_AUTH_SECRET', 'mock-only-profile-image-authorization')
})
const f = vi.hoisted(() => ({
  provider: 'local',
  actor: 'u' as string | null,
  rows: [] as unknown[][],
  tables: {} as Record<string, any[]>,
  commit: vi.fn(),
  size: vi.fn(),
  advisory: vi.fn(),
  failSave: false,
  failCommit: false,
  newImage: '',
  remove: vi.fn(),
  lock: vi.fn(),
}))
vi.mock('@/lib/auth', async (original) => ({
  ...(await original<typeof import('@/lib/auth')>()),
  getSession: () => (f.actor ? { user: { id: f.actor } } : null),
}))
vi.mock('better-auth/adapters/drizzle', () => ({
  drizzleAdapter: (store: { authAdapter: unknown }) => store.authAdapter,
}))
function saveImage() {
  if (f.failSave) throw new Error('Save failed')
  return { id: 'u', image: f.newImage }
}
vi.mock('@tradinggoose/db', async () => {
  const schema = await import('@tradinggoose/db/schema')
  const db = {
    authAdapter: (await import('better-auth/adapters/memory')).memoryAdapter(f.tables),
    select: () => ({
      from: () => ({
        where: () => {
          const rows = f.rows.shift() ?? []
          const query = Object.assign(Promise.resolve(rows), {
            limit: () => query,
            for: f.lock.mockReturnValue(rows),
          })
          return query
        },
      }),
    }),
    update: () => ({ set: () => ({ where: () => ({ returning: () => [saveImage()] }) }) }),
    transaction: async (write: (tx: unknown) => unknown) => {
      let release: (() => void) | undefined
      try {
        const result = await write({
          ...db,
          execute: async (statement: any) => {
            const { sql, params } = new PgDialect().sqlToQuery(statement)
            expect(sql).toContain('pg_advisory_xact_lock')
            release = await f.advisory(params[0])
          },
        })
        if (f.failCommit) throw new Error('Commit failed')
        f.commit()
        return result
      } finally {
        release?.()
      }
    },
  }
  return { ...schema, db }
})
vi.mock('@/lib/organization/admission', async (original) => ({
  ...(await original<object>()),
  withOrganizationAdmission: async (
    _target: unknown,
    write: Parameters<typeof db.transaction>[0]
  ) => {
    return (await auth.$context).adapter.transaction((adapter) => {
      const update = adapter.update
      adapter.update = (input) => {
        if (f.failSave && input.model === 'organization') throw new Error('Save failed')
        return update(input)
      }
      return db.transaction((tx) => write(Object.assign(tx, { authAdapter: () => adapter })))
    })
  },
}))
vi.mock('@/lib/uploads/core/setup', () => ({ getStorageProvider: () => f.provider }))
vi.mock('@/lib/uploads/core/setup.server', () => ({}))
vi.mock('@/lib/uploads/core/storage-client', () => ({
  getServePathPrefix: () => `/api/files/serve/${f.provider === 'local' ? '' : `${f.provider}/`}`,
}))
vi.mock('@/lib/uploads/core/storage-service', () => ({
  deleteFile: f.remove,
  getProfileImageSize: f.size,
}))
vi.mock('@/lib/billing/plans', () => ({ getBetterAuthPlansConfig: () => [] }))
vi.mock('@/lib/billing/validation/seat-management', () => ({}))
vi.mock('@/lib/workspaces/billing-owner', () => ({}))
vi.mock('@/lib/workflows/utils', () => ({}))

beforeEach(() => {
  vi.clearAllMocks()
  f.provider = 'local'
  f.actor = 'u'
  f.rows = []
  f.failSave = false
  f.failCommit = false
  f.size.mockReset().mockResolvedValue(4)
  f.advisory.mockReset()
  f.newImage = profileImagePath('new.png')
  f.remove.mockReset()
})

afterEach(() => vi.useRealTimers())

const uploadReceipt = (claims: Partial<Parameters<typeof createUploadToken>[0]> = {}) =>
  createUploadToken(
    {
      provider: 'local',
      context: 'profile-pictures',
      pathname: 'new.png',
      contentType: 'image/png',
      size: 4,
      userId: 'u',
      ...claims,
    },
    3600
  )

const removeDraft = (receipt: string) =>
  DELETE(
    new NextRequest('http://localhost/api/files/upload', {
      method: 'DELETE',
      body: JSON.stringify({ clientUploadAuthorization: receipt }),
    })
  )

async function profileEditor(owner: string) {
  const native = owner === 'team' ? await profileAuth() : undefined
  return (image: unknown, receipt?: string) => {
    const headers = new Headers(native?.headers)
    if (receipt) headers.set('x-profile-upload', receipt)
    const request = new NextRequest('http://localhost/profile', {
      method: native ? 'PUT' : 'PATCH',
      headers,
      body: JSON.stringify(native ? { name: 'Edited', slug: 'edited', logo: image } : { image }),
    })
    return native ? PUT(request, { params: Promise.resolve({ id: 'team' }) }) : PATCH(request)
  }
}

it.each(['account', 'team'])(
  '%s checks normalized references and stored bytes before saving',
  async (owner) => {
    f.provider = 'azure'
    const image = profileImagePath('new.png')
    const alias = image.replace('serve/', 'ser\tve\\').replace('new', 'n%65w')
    const repeated = '/api//files///serve//azure//new.png//?context=profile-pictures'
    const receipt = await uploadReceipt({ provider: 'azure' })
    const saveProfile = await profileEditor(owner)
    const save = (value: unknown, token?: string) => {
      if (owner === 'team') f.rows.push([{ role: 'admin' }])
      return saveProfile(value, token)
    }
    for (const invalid of [{}, false, 0]) expect((await save(invalid)).status).toBe(400)
    for (const invalid of [
      'http://[',
      alias,
      repeated,
      image.replace('new.png', '%2e%2e%2fsecret'),
      image.replace('new.png', '%xy'),
    ]) {
      expect((await save(invalid)).status).toBe(403)
    }
    const oversized = await uploadReceipt({ provider: 'azure', size: MAX_FILE_SIZE + 1 })
    expect((await save(image, oversized)).status).toBe(403)
    expect((await save(repeated.replace('azure', 's3'), receipt)).status).toBe(403)
    expect((await save(repeated.replace('.png//', '.png%2F'), receipt)).status).toBe(403)
    expect((await save(repeated.replace('profile-pictures', 'workspace'), receipt)).status).toBe(
      403
    )
    expect(f.size).not.toHaveBeenCalled()
    f.size.mockResolvedValueOnce(MAX_FILE_SIZE + 1)
    expect((await save(image, receipt)).status).toBe(409)
    expect(f.advisory).toHaveBeenCalledBefore(f.size)
    expect(f.commit).not.toHaveBeenCalled()
    expect((await save(alias, receipt)).status).toBe(200)
    expect((await save(repeated, receipt)).status).toBe(200)
  }
)

it.each(
  ['account', 'team'].flatMap((owner) =>
    [
      'saved',
      'unchanged',
      'same-key',
      'save-failed',
      'commit-failed',
      'shared',
      'cleanup-failed',
    ].map((outcome) => ({ owner, outcome }))
  )
)(
  '$owner replacement cleans only an unreferenced image after success: $outcome',
  async ({ owner, outcome }) => {
    const previous = profileImagePath('old.png')
    if (owner === 'team') f.rows.push([{ role: 'admin' }])
    f.rows.push([{ image: previous, logo: previous }])
    if (outcome === 'shared') {
      const shared = [{ image: `http://localhost:3000${previous.replace('/files/', '//files/')}` }]
      if (owner === 'account') f.rows.push([])
      f.rows.push(shared)
    }
    if (outcome === 'unchanged') f.newImage = previous
    if (outcome === 'same-key') {
      f.newImage = `http://localhost:3000${previous}&v=2`
      if (owner === 'team') f.rows.push([])
      f.rows.push([{ image: f.newImage }])
    }
    f.failSave = outcome === 'save-failed'
    f.failCommit = outcome === 'commit-failed'
    if (outcome === 'cleanup-failed') f.remove.mockRejectedValueOnce(new Error('Cleanup failed'))
    const save = await profileEditor(owner)
    const editedAt = new Date()
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(editedAt)
    const receipt = outcome === 'same-key' ? undefined : await uploadReceipt()
    const response = await save(f.newImage, receipt)
    expect(response.status).toBe(f.failSave || f.failCommit ? 500 : 200)
    if (owner === 'account') expect(f.lock).toHaveBeenCalledWith('no key update')
    else {
      expect(f.tables.organization[0]).toMatchObject(
        f.failSave || f.failCommit
          ? { name: 'Team', slug: 'team', logo: previous, updatedAt: new Date(0) }
          : { name: 'Edited', slug: 'edited', logo: f.newImage, updatedAt: editedAt }
      )
      if (response.ok) expect((await response.json()).data.updatedAt).toBe(editedAt.toISOString())
    }
    if (outcome === 'saved' || outcome === 'cleanup-failed') {
      expect(f.commit).toHaveBeenCalledBefore(f.remove)
      expect(f.remove).toHaveBeenCalledExactlyOnceWith({
        key: 'old.png',
        context: 'profile-pictures',
      })
    } else expect(f.remove).not.toHaveBeenCalled()
  }
)

it.each(
  (['local', 's3', 'azure', 'vercel'] as const).flatMap((provider) =>
    [0, 3601_000].map((elapsed) => ({ provider, elapsed }))
  )
)(
  'cleans an owned $provider draft after $elapsed ms and preserves live references',
  async ({ provider, elapsed }) => {
    f.provider = provider
    const receipt = await uploadReceipt({ provider, pathname: 'draft.png' })
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(Date.now() + elapsed)
    const alias = profileImagePath('draft.png')
      .replace('serve', 'ser\tve')
      .replace('draft', 'dra\nft')
    f.rows.push([], [{ image: `http://localhost:3000${alias}&v=2` }])
    expect((await removeDraft(receipt)).status).toBe(204)
    expect(f.remove).not.toHaveBeenCalled()
    f.rows.push([{ image: `https://example.com${profileImagePath('draft.png')}` }])
    expect((await removeDraft(receipt)).status).toBe(204)
    expect(f.remove).toHaveBeenCalledExactlyOnceWith({
      key: 'draft.png',
      context: 'profile-pictures',
    })
  }
)

it.each(['no-session', 'other-user', 'other-context', 'other-provider', 'tampered'])(
  'rejects an expired cleanup receipt with %s',
  async (invalid) => {
    const receipt = await uploadReceipt({
      provider: invalid === 'other-provider' ? 'vercel' : 'local',
      context: invalid === 'other-context' ? 'workspace' : 'profile-pictures',
      userId: invalid === 'other-user' ? 'another' : 'u',
    })
    if (invalid === 'no-session') f.actor = null
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(Date.now() + 3601_000)
    const response = await removeDraft(invalid === 'tampered' ? `${receipt}tampered` : receipt)
    expect(response.status).toBe(invalid === 'no-session' ? 401 : 403)
    expect(f.remove).not.toHaveBeenCalled()
  }
)

it.each(['iss', 'aud', 'type'])(
  'still rejects an expired signed receipt with an invalid %s claim',
  async (claim) => {
    const receipt = await new SignJWT({ ...decodeJwt(await uploadReceipt()), [claim]: 'other' })
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new TextEncoder().encode(env.INTERNAL_API_SECRET))
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(Date.now() + 3601_000)
    expect((await removeDraft(receipt)).status).toBe(403)
    expect(f.remove).not.toHaveBeenCalled()
  }
)

it.each([
  '/profile/avatar.png',
  'https://example.com/avatar.png',
  '/api/files/serve/team/file.png',
  '/api/files/serve/%2e%2e%2fsecret',
  '/api/files/serve/old.png?context=workspace',
])('does not delete an unmanaged or out-of-scope reference: %s', async (image) => {
  await removeUnusedProfileImage(image)
  expect(f.remove).not.toHaveBeenCalled()
})

async function profileAuth() {
  const previous = profileImagePath('old.png')
  const tables = Object.assign(f.tables, {
    user: [
      { id: 'u', name: 'User', email: 'user@example.test', image: previous, emailVerified: true },
    ],
    organization: [
      {
        id: 'team',
        name: 'Team',
        slug: 'team',
        logo: previous,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    ],
    member: [
      { id: 'm', organizationId: 'team', userId: 'u', role: 'owner', createdAt: new Date() },
    ],
    session: [],
    account: [],
    invitation: [],
  })
  const auth = betterAuth({
    baseURL: 'http://localhost:3000',
    secret: process.env.BETTER_AUTH_SECRET,
    database: memoryAdapter(tables),
    databaseHooks: {
      user: {
        create: { before: validateNativeProfileImage },
        update: { before: validateNativeProfileImage },
      },
    },
    plugins: [organization({ organizationHooks: organizationProfileImageHooks() }), testUtils()],
  })
  const { headers } = await (await auth.$context).test.login({ userId: 'u' })
  return { auth, headers, tables, previous }
}

async function editor(entry: string) {
  const { auth, headers, tables, previous } = await profileAuth()
  async function save(image: string, receipt?: string) {
    const requestHeaders = new Headers(headers)
    requestHeaders.set('content-type', 'application/json')
    if (receipt) requestHeaders.set('x-profile-upload', receipt)
    const creating = entry === 'native-create'
    const personal = entry === 'native-user' || entry === 'profile'
    const path = personal ? 'update-user' : creating ? 'organization/create' : 'organization/update'
    if (personal) f.rows.push([{ image: previous }])
    const request = new NextRequest(`http://localhost:3000/api/auth/${path}`, {
      method: entry === 'profile' ? 'PATCH' : 'POST',
      headers: requestHeaders,
      body: JSON.stringify(
        personal
          ? { image }
          : creating
            ? { name: 'New', slug: `new-${tables.organization.length}`, logo: image }
            : { organizationId: 'team', data: { logo: image } }
      ),
    })
    if (entry === 'profile') return PATCH(request)
    return db.transaction((tx) =>
      profileImageWrite.run(
        { tx, previousLogo: creating ? undefined : tables.organization[0].logo },
        () => auth.handler(request)
      )
    )
  }
  return { save, tables }
}

it.each(['save', 'cleanup'])('keeps team logo binding consistent when %s wins', async (first) => {
  const { save, tables } = await editor('native-update')
  const receipt = await uploadReceipt()
  const image = `http://localhost:3000${f.newImage}`
  const saving = () => save(image, receipt)
  const cleaning = () => removeDraft(receipt)
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  f.advisory
    .mockImplementationOnce(async () => {
      await vi.waitFor(() => expect(f.advisory).toHaveBeenCalledTimes(2))
      return release
    })
    .mockReturnValueOnce(held)
  f.remove.mockImplementation(() => f.size.mockRejectedValue(new Error('Deleted')))
  const saveFirst = first === 'save'
  if (saveFirst)
    f.commit.mockImplementationOnce(() => f.rows.push([], [{ image: tables.organization[0].logo }]))
  const winner = saveFirst ? saving() : cleaning()
  await vi.waitFor(() => expect(f.advisory).toHaveBeenCalledTimes(1))
  const loser = saveFirst ? cleaning() : saving()
  expect([(await winner).status, (await loser).status]).toEqual(saveFirst ? [200, 204] : [204, 409])
  expect(f.advisory.mock.calls).toEqual([['new.png'], ['new.png']])
  expect(f.remove).toHaveBeenCalledTimes(saveFirst ? 0 : 1)
  expect(tables.organization[0].logo).toBe(saveFirst ? image : profileImagePath('old.png'))
})

it.each(
  ['profile', 'native-user', 'native-create', 'native-update'].flatMap((entry) =>
    [0, 3601_000].map((elapsed) => ({ entry, elapsed }))
  )
)(
  '$entry accepts only owned uploads after $elapsed ms, unchanged images and external avatars',
  async ({ entry, elapsed }) => {
    const { save, tables } = await editor(entry)
    const previous = profileImagePath('old.png')
    const receipt = await uploadReceipt()
    const invalidReceipts = [
      undefined,
      await uploadReceipt({ userId: 'other' }),
      await uploadReceipt({ pathname: 'other.png' }),
      await uploadReceipt({ context: 'workspace' }),
      await uploadReceipt({ provider: 'vercel' }),
      `${receipt}tampered`,
    ]
    vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(Date.now() + elapsed)
    for (const invalid of invalidReceipts) {
      expect((await save(f.newImage, invalid)).status).toBe(403)
      expect(tables.user[0].image).toBe(previous)
      expect(tables.organization[0].logo).toBe(previous)
      expect(f.remove).not.toHaveBeenCalled()
    }
    if (entry !== 'native-create') expect((await save(previous)).status).toBe(200)
    const absolute = `http://localhost:3000${f.newImage}`
    expect((await save(absolute)).status).toBe(403)
    expect((await save(absolute.replace('serve', 'ser\tve'))).status).toBe(403)
    f.size.mockResolvedValueOnce(5)
    expect((await save(f.newImage, receipt)).status).toBe(409)
    expect((await save(elapsed ? absolute : f.newImage, receipt)).status).toBe(200)
    expect((await save('https://example.test/avatar.png')).status).toBe(200)
  }
)
