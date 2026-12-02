import { user } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GET, PATCH } from './route'

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  select: vi.fn(),
  where: vi.fn(),
  set: vi.fn(),
  returning: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ getSession: mocks.session }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: mocks.select,
    update: () => ({ set: mocks.set }),
  },
}))

const owner = {
  id: 'owner',
  name: 'Ana',
  email: 'ana@example.com',
  image: null,
  about: 'First line',
  profileLinks: ['https://example.com'],
  updatedAt: new Date().toISOString(),
}

function patch(body: unknown) {
  return PATCH(
    new NextRequest('https://example.com/api/users/me/profile', {
      method: 'PATCH',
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
    mocks.where.mockReturnValue({
      limit: () => [{ ...owner, emailVerified: true }],
      returning: mocks.returning,
    })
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
    [{ name: 'Ada', userId: 'another' }, { name: 'Ada' }],
    [{ image: null }, { image: null }],
    [{ about: '  Intro\nNext line ' }, { about: 'Intro\nNext line' }],
    [
      { about: '  ', profileLinks: ['  '] },
      { about: null, profileLinks: [] },
    ],
    [
      { about: null, profileLinks: [] },
      { about: null, profileLinks: [] },
    ],
    [
      { profileLinks: [' https://b.test ', '', 'http://a.test', 'https://b.test'] },
      { profileLinks: ['https://b.test', 'http://a.test', 'https://b.test'] },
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
    { profileLinks: ['mailto:foo@example.com'] },
    { profileLinks: ['/relative'] },
    { profileLinks: ['https:relative'] },
    { profileLinks: ['ftp://example.com'] },
    { profileLinks: ['https://'] },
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
    mocks.returning.mockRejectedValue(new Error('write failed'))
    expect((await patch({ profileLinks: [] })).status).toBe(500)
  })
})
