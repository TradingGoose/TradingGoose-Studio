/** @vitest-environment node */
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { organization, testUtils } from 'better-auth/plugins'
import { decodeJwt, SignJWT } from 'jose'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { env } from '@/lib/env'
import { createUploadToken } from '@/lib/uploads/core/upload-token'
import { DELETE } from '@/app/api/files/upload/route'
import { PUT } from '@/app/api/organizations/[id]/route'
import { PATCH } from '@/app/api/users/me/profile/route'
import {
  organizationProfileImageHooks,
  profileImagePath,
  removeUnusedProfileImage,
  validateNativeProfileImage,
} from './profile-images'

const f = vi.hoisted(() => ({
  provider: 'local',
  actor: 'u' as string | null,
  rows: [] as unknown[][],
  committed: true,
  failSave: false,
  failCommit: false,
  newImage: '',
  remove: vi.fn(),
  lock: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({
  getSession: () => (f.actor ? { user: { id: f.actor } } : null),
  auth: {
    api: {
      updateOrganization: async () => {
        if (f.failSave) throw new Error('Save failed')
        return { id: 'team', logo: f.newImage }
      },
    },
  },
}))
vi.mock('@tradinggoose/db', async () => {
  const schema = await import('@tradinggoose/db/schema')
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => {
            const rows = f.rows.shift() ?? []
            return Object.assign(Promise.resolve(rows), {
              for: (mode: string) => {
                f.lock(mode)
                return rows
              },
            })
          },
        }),
      }),
    }),
    update: () => ({
      set: () => ({
        where: () => ({
          returning: () => {
            if (f.failSave) throw new Error('Save failed')
            return [{ id: 'u', image: f.newImage }]
          },
        }),
      }),
    }),
    transaction: async (write: (tx: unknown) => unknown) => {
      f.committed = false
      const result = await write(db)
      if (f.failCommit) throw new Error('Commit failed')
      f.committed = true
      return result
    },
  }
  return { ...schema, db }
})
vi.mock('@/lib/organization/admission', async () => {
  const { db } = await import('@tradinggoose/db')
  return {
    withOrganizationAdmission: (_target: unknown, write: Parameters<typeof db.transaction>[0]) =>
      db.transaction(write),
  }
})
vi.mock('@/lib/uploads/core/setup', () => ({ getStorageProvider: () => f.provider }))
vi.mock('@/lib/uploads/core/setup.server', () => ({}))
vi.mock('@/lib/uploads/core/storage-client', () => ({
  getServePathPrefix: () => `/api/files/serve/${f.provider === 'local' ? '' : `${f.provider}/`}`,
}))
vi.mock('@/lib/uploads/core/storage-service', () => ({ deleteFile: f.remove }))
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
  f.committed = true
  f.newImage = profileImagePath('new.png')
  f.remove.mockReset().mockImplementation(() => {
    expect(f.committed).toBe(true)
  })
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

it.each(
  ['account', 'team'].flatMap((owner) =>
    ['saved', 'unchanged', 'save-failed', 'commit-failed', 'shared', 'cleanup-failed'].map(
      (outcome) => ({
        owner,
        outcome,
      })
    )
  )
)(
  '$owner replacement cleans only an unreferenced image after success: $outcome',
  async ({ owner, outcome }) => {
    const previous = profileImagePath('old.png')
    if (owner === 'team') f.rows.push([{ role: 'admin' }])
    f.rows.push([{ image: previous, logo: previous }])
    if (outcome === 'shared') f.rows.push([{ id: 'another-user' }])
    if (outcome === 'unchanged') f.newImage = previous
    f.failSave = outcome === 'save-failed'
    f.failCommit = outcome === 'commit-failed'
    if (outcome === 'cleanup-failed') f.remove.mockRejectedValueOnce(new Error('Cleanup failed'))
    const request = new NextRequest('http://localhost/profile', {
      method: owner === 'account' ? 'PATCH' : 'PUT',
      headers: { 'x-profile-upload': await uploadReceipt() },
      body: JSON.stringify({ image: f.newImage, logo: f.newImage }),
    })
    const response =
      owner === 'account'
        ? await PATCH(request)
        : await PUT(request, { params: Promise.resolve({ id: 'team' }) })
    expect(response.status).toBe(f.failSave || f.failCommit ? 500 : 200)
    if (owner === 'account') expect(f.lock).toHaveBeenCalledWith('update')
    if (outcome === 'saved' || outcome === 'cleanup-failed')
      expect(f.remove).toHaveBeenCalledExactlyOnceWith({
        key: 'old.png',
        context: 'profile-pictures',
      })
    else expect(f.remove).not.toHaveBeenCalled()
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
    f.rows.push([], [{ id: 'team' }])
    expect((await removeDraft(receipt)).status).toBe(204)
    expect(f.remove).not.toHaveBeenCalled()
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

it.each(
  ['profile', 'native-user', 'native-create', 'native-update'].flatMap((entry) =>
    [0, 3601_000].map((elapsed) => ({ entry, elapsed }))
  )
)(
  '$entry accepts only owned uploads after $elapsed ms, unchanged images and external avatars',
  async ({ entry, elapsed }) => {
    const previous = profileImagePath('old.png')
    const tables: Record<string, any[]> = {
      user: [
        { id: 'u', name: 'User', email: 'user@example.test', image: previous, emailVerified: true },
      ],
      organization: [
        { id: 'team', name: 'Team', slug: 'team', logo: previous, createdAt: new Date() },
      ],
      member: [
        { id: 'm', organizationId: 'team', userId: 'u', role: 'owner', createdAt: new Date() },
      ],
      session: [],
      account: [],
      invitation: [],
    }
    const auth = betterAuth({
      baseURL: 'http://localhost:3000',
      secret: 'mock-only-profile-image-authorization',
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
    async function save(image: string, receipt?: string) {
      const requestHeaders = new Headers(headers)
      requestHeaders.set('content-type', 'application/json')
      if (receipt) requestHeaders.set('x-profile-upload', receipt)
      if (entry === 'profile') {
        f.rows.push([{ image: previous }])
        return PATCH(
          new NextRequest('http://localhost:3000/profile', {
            method: 'PATCH',
            headers: requestHeaders,
            body: JSON.stringify({ image }),
          })
        )
      }
      const creating = entry === 'native-create'
      const personal = entry === 'native-user'
      const path = personal
        ? 'update-user'
        : creating
          ? 'organization/create'
          : 'organization/update'
      return auth.handler(
        new Request(`http://localhost:3000/api/auth/${path}`, {
          method: 'POST',
          headers: requestHeaders,
          body: JSON.stringify(
            personal
              ? { image }
              : creating
                ? { name: 'New', slug: `new-${tables.organization.length}`, logo: image }
                : { organizationId: 'team', data: { logo: image } }
          ),
        })
      )
    }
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
    expect((await save(f.newImage, receipt)).status).toBe(200)
    expect((await save('https://example.test/avatar.png')).status).toBe(200)
  }
)
