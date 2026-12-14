import '@/app/api/__test-utils__/upload-signing'

import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createUploadToken } from '@/lib/uploads/core/upload-token'
import { GET, PATCH } from './route'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  select: vi.fn(),
  where: vi.fn(),
  set: vi.fn(),
  returning: vi.fn(),
  lock: vi.fn(),
  deleteFile: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ getSession: mocks.session }))
vi.mock('@/lib/uploads/core/setup', () => ({ getStorageProvider: () => 'local' }))
vi.mock('@/lib/uploads/core/storage-client', () => ({
  getServePathPrefix: () => '/api/files/serve/',
}))
vi.mock('@/lib/uploads/core/storage-service', () => ({
  deleteFile: mocks.deleteFile,
  getProfileImageSize: async () => 4,
}))
vi.mock('@tradinggoose/db', () => {
  const queries = {
    execute: vi.fn(),
    select: mocks.select,
    update: () => ({ set: mocks.set }),
  }
  return { db: { ...queries, transaction: (run: (tx: typeof queries) => unknown) => run(queries) } }
})

const owner = {
  id: 'owner',
  name: 'Ana',
  email: 'ana@example.com',
  image: null,
  profile: { about: 'First line', profileLinks: ['https://example.com'] },
  updatedAt: new Date().toISOString(),
}

function patch(body: unknown, receipt?: string) {
  return PATCH(
    new NextRequest('https://example.com/api/users/me/profile', {
      method: 'PATCH',
      headers: receipt ? { 'x-profile-upload': receipt } : {},
      body: JSON.stringify(body),
    })
  )
}

describe('owner profile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.session.mockResolvedValue({ user: { id: owner.id } })
    mocks.select.mockReturnValue({ from: () => ({ where: mocks.where }) })
    mocks.set.mockReturnValue({ where: mocks.where })
    mocks.where.mockReturnValue(
      Object.assign([], {
        limit: () => Object.assign([{ ...owner, emailVerified: true }], { for: mocks.lock }),
        returning: mocks.returning,
      })
    )
    mocks.lock.mockResolvedValue([{ image: null }])
    mocks.returning.mockResolvedValue([owner])
  })

  it('hydrates owner fields with verification and the modification time', async () => {
    expect(await (await GET()).json()).toEqual({ user: { ...owner, emailVerified: true } })
    expect(Object.keys(mocks.select.mock.calls[0][0]).sort()).toEqual(
      [...Object.keys(owner), 'emailVerified'].sort()
    )
    expect(mocks.where).toHaveBeenCalledWith(eq(user.id, owner.id))
  })

  it.each([
    [{ name: 'Ada' }, { name: 'Ada' }],
    [{ image: null }, { image: null }],
    [
      { name: 'Ada', image: '/api/example.png' },
      { name: 'Ada', image: '/api/example.png' },
    ],
  ])('applies just the provided fields to the session owner', async (body, expected) => {
    expect(await (await patch(body)).json()).toEqual({ success: true, user: owner })
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ ...expected, updatedAt: expect.any(Date) })
    expect(mocks.where).toHaveBeenCalledWith(eq(user.id, owner.id))
    expect(Object.keys(mocks.returning.mock.calls[0][0]).sort()).toEqual(Object.keys(owner).sort())
  })

  it.each([
    {},
    { id: 'other' },
    { about: 'Intro' },
    { profileLinks: [] },
    { profile: owner.profile },
    { name: 'Ada', profile: owner.profile },
    { name: 'Ada', about: null },
    { image: null, profileLinks: ['https://example.com'] },
    { name: 'Ada', userId: 'another' },
  ])('rejects invalid updates', async (body) => {
    expect((await patch(body)).status).toBe(400)
    expect(mocks.set).not.toHaveBeenCalled()
  })

  it('requires an authenticated owner for both operations', async () => {
    mocks.session.mockResolvedValue(null)
    expect((await GET()).status).toBe(401)
    expect((await patch({ about: 'draft' })).status).toBe(401)
    expect(mocks.select).not.toHaveBeenCalled()
    expect(mocks.set).not.toHaveBeenCalled()
  })

  it('reports a failed database update', async () => {
    mocks.lock.mockResolvedValue([{ image: '/api/files/serve/profile-pictures/owner/old.png' }])
    mocks.returning.mockRejectedValue(new Error('write failed'))
    expect((await patch({ image: null })).status).toBe(500)
    expect(mocks.deleteFile).not.toHaveBeenCalled()
  })

  const previous = '/api/files/serve/profile-pictures%2Fowner%2Fold.png?context=general'
  it.each([
    [previous, '/api/files/serve/profile-pictures%2Fowner%2Fnew.png', true],
    [previous, null, true],
    [previous, '/api/files/serve/profile-pictures/owner/old.png?version=2', false],
    ['/api/files/serve/profile-pictures/someone-else/old.png', null, false],
    ['https://avatars.githubusercontent.com/u/1', null, false],
  ] as const)(
    'cleans up only a superseded owned upload (%s to %s)',
    async (image, next, remove) => {
      mocks.lock.mockResolvedValue([{ image }])
      mocks.returning.mockResolvedValue([{ ...owner, image: next }])
      const receipt = next
        ? await createUploadToken(
            {
              provider: 'local',
              context: 'profile-pictures',
              pathname: next.includes('new.png')
                ? 'profile-pictures/owner/new.png'
                : 'profile-pictures/owner/old.png',
              contentType: 'image/png',
              size: 4,
              userId: owner.id,
            },
            3600
          )
        : undefined
      if (next)
        mocks.where
          .mockReturnValueOnce({ limit: () => ({ for: mocks.lock }) })
          .mockReturnValueOnce({ returning: mocks.returning })
          .mockReturnValueOnce([{ image: next }])
      expect((await patch({ image: next }, receipt)).status).toBe(200)
      if (remove) {
        expect(mocks.deleteFile).toHaveBeenCalledExactlyOnceWith({
          key: 'profile-pictures/owner/old.png',
          context: 'general',
        })
        expect(mocks.returning).toHaveBeenCalledBefore(mocks.deleteFile)
      } else {
        expect(mocks.deleteFile).not.toHaveBeenCalled()
      }
    }
  )
})
