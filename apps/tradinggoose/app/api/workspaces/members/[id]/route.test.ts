/** @vitest-environment node */
import { drizzle } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DELETE as leave } from '@/app/api/organizations/[id]/members/[memberId]/route'
import { PATCH } from '../../[id]/permissions/route'
import { GET as accept } from '../../invitations/[invitationId]/route'
import { POST as invite } from '../../invitations/route'
import { POST as add } from '../route'
import { DELETE } from './route'

const f = vi.hoisted(() => ({
  transaction: vi.fn(),
  read: vi.fn(),
  email: vi.fn(),
  drain: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: Object.assign((await import('drizzle-orm/pg-proxy')).drizzle(f.read), {
    transaction: f.transaction,
  }),
  organizationAdmissionDb: { $client: { options: { max: 10 } }, transaction: f.transaction },
}))
vi.mock('@/lib/auth', () => ({
  getSession: () => ({ user: { id: 'actor', email: 'actor@example.test' } }),
  createProfileAuth: (tx: { leave: () => void }) => ({ api: { removeMember: tx.leave } }),
}))
vi.mock('@/lib/dashboard-layouts/operations', () => ({
  provisionDashboardLayoutForWorkspaceUserInTx: vi.fn(),
}))
vi.mock('@/lib/billing/core/billing', () => ({}))
vi.mock('@/lib/billing/core/organization', () => ({}))
vi.mock('@/lib/billing/core/usage', () => ({}))
vi.mock('@/lib/billing/tiers', () => ({}))
vi.mock('@/lib/env', () => ({
  env: { INTERNAL_API_SECRET: 'fixture' },
  getInternalRealtimeUrl: () => 'http://socket.test',
}))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: f.email }))
vi.mock('@/lib/email/locale', () => ({ resolveEmailLocale: () => 'en' }))
vi.mock('@/lib/urls/utils', () => ({ getBaseUrl: () => 'https://example.test' }))
vi.mock('@/components/emails/render-email', () => ({
  getEmailSubject: () => 'Invite',
  renderWorkspaceInvitationEmail: () => 'Email',
}))

const team = ['ws', 'Workspace', 'original', 'organization', null, 'team']
const personal = ['ws', 'Workspace', 'owner', 'user', 'payer', null]
let source: typeof team
let member: boolean
let grants: Map<string, string>
let pending: boolean
let held: boolean
const acquired = vi.fn()
const beforeInsert = vi.fn()
const blocked = vi.fn()
const commit = vi.fn()
const read = (sql: string, params: unknown[], explicit = grants.get('actor')) => {
  if (sql.includes('workspace_member_candidates'))
    return [
      [
        'actor',
        'actor@example.test',
        null,
        member ? 'admin' : explicit,
        explicit ?? null,
        member ? 'organization' : 'workspace',
      ],
    ]
  if (sql.includes('from "workspace"')) return [source]
  if (sql.includes('from "permissions"')) {
    const grant = grants.get(String(params[0]))
    return grant ? [[grant]] : []
  }
  if (sql.includes('from "member"')) return member ? [['admin']] : []
  if (sql.includes('from "user"')) return [['actor']]
  if (sql.includes('from "workspace_invitation"')) return []
  throw new Error(sql)
}

beforeEach(() => {
  vi.resetAllMocks()
  source = team
  member = true
  grants = new Map([['other', 'read']])
  pending = held = false
  f.email.mockImplementation(() => ({ success: pending && !held }))
  f.drain.mockImplementation(() => Response.json({ success: true }))
  vi.stubGlobal('fetch', f.drain)
  f.read.mockImplementation(async (sql, params) => ({ rows: read(sql, params) }))
  f.transaction.mockImplementation(async (work) => {
    let ownsTeam = false
    let locked = false
    let actorGrant: string | undefined
    let apply: (() => void) | undefined
    const tx = drizzle(async (sql, params) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        expect(params).toEqual([1910620202, 'team'])
        if (held) {
          blocked()
          return { rows: [{ acquired: false }] }
        }
        ownsTeam = held = true
        await acquired()
        return { rows: [{ acquired: true }] }
      }
      if (sql.includes('set_config')) return { rows: [] }
      if (source === team) expect(ownsTeam).toBe(true)
      if (sql.includes('pg_advisory_xact_lock')) {
        expect(params[1]).toBe('workspace:ws')
        return { rows: [] }
      }
      if (sql.includes('not exists')) return { rows: [['ws', !grants.has('actor')]] }
      if (sql.startsWith('select "id", "user_id", "role"'))
        return { rows: [['id', 'actor', 'admin']] }
      if (sql.startsWith('select "role"') || sql.startsWith('select "permission_type"'))
        return { rows: read(sql, params) }
      if (sql.includes('for no key update')) locked = true
      expect(locked).toBe(true)
      if (sql.startsWith('select')) return { rows: read(sql, params, actorGrant) }
      if (sql.startsWith('delete from "permissions"'))
        apply = () => {
          grants.delete(params[0])
        }
      else if (sql.startsWith('insert into "permissions"')) {
        await beforeInsert()
        const prior = grants.get(params[1])
        if (prior) expect(sql).toContain('"permission_type" = excluded.permission_type')
        const tier = params[4]
        actorGrant = tier
        apply = () => grants.set(params[1], tier)
      } else if (sql.startsWith('update "permissions"'))
        apply = () => {
          grants.set(params[2], params[0])
        }
      else if (sql.startsWith('insert into "workspace_invitation"'))
        apply = () => {
          pending = true
        }
      else throw new Error(sql)
      return { rows: [['id']] }
    })
    try {
      const result = await work(
        Object.assign(tx, {
          leave() {
            expect(ownsTeam).toBe(true)
            apply = () => {
              member = false
            }
          },
        })
      )
      if (apply) {
        commit()
        apply()
      }
      return result
    } finally {
      if (ownsTeam) held = false
    }
  })
})
afterEach(() => vi.unstubAllGlobals())

const request = (method: string, body: object = {}) =>
  new NextRequest('http://localhost/workspaces', {
    method,
    body: JSON.stringify({ workspaceId: 'ws', ...body }),
  })
const remove = (id: string) => DELETE(request('DELETE'), { params: Promise.resolve({ id }) })
const revoke = () =>
  leave(request('DELETE'), { params: Promise.resolve({ id: 'team', memberId: 'actor' }) })
const mutations = {
  add: () => add(request('POST', { userEmail: 'actor@example.test', permission: 'admin' })),
  invite: () => invite(request('POST', { email: 'actor@example.test', permission: 'admin' })),
  patch: (permissions = 'admin') =>
    PATCH(request('PATCH', { updates: [{ userId: 'actor', permissions }] }), {
      params: Promise.resolve({ id: 'ws' }),
    }),
  remove: () => remove('other'),
}

it.each(['add', 'invite', 'patch', 'remove'] as const)(
  'serializes %s with admin departure in either order',
  async (kind) => {
    const mutate = mutations[kind]
    for (const first of ['revoke', 'grant']) {
      member = true
      grants = new Map([['other', 'read']])
      if (kind === 'patch' || kind === 'remove') grants.set('actor', 'write')
      const before = new Map(grants)
      let release!: () => void
      acquired.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          release = resolve
        })
      )
      blocked.mockClear()
      const revoking = first === 'revoke'
      const a = revoking ? revoke() : mutate()
      await vi.waitFor(() => expect(held).toBe(true))
      const b = revoking ? mutate() : revoke()
      await vi.waitFor(() => expect(blocked).toHaveBeenCalled())
      release()
      expect((await a).status).toBe(200)
      expect((await b).status).toBe(revoking ? 403 : 200)
      expect(member).toBe(false)
      expect(pending).toBe(!revoking && kind === 'invite')
      expect(f.email).toHaveBeenCalledTimes(Number(pending))
      if (pending) expect(f.email).toHaveReturnedWith({ success: true })
      if (revoking) expect(grants).toEqual(before)
      else if (kind === 'remove') expect(grants.has('other')).toBe(false)
      else if (kind !== 'invite') expect(grants.get('actor')).toBe('admin')
    }
  }
)

async function acceptAdminInvite() {
  f.read.mockResolvedValueOnce({
    rows: [
      [
        'invite',
        'ws',
        'actor@example.test',
        'owner',
        'member',
        'pending',
        'token',
        'admin',
        null,
        new Date(Date.now() + 60000).toISOString(),
      ],
    ],
  })
  f.transaction.mockImplementationOnce((work) =>
    work(
      drizzle(async (sql, params) => {
        if (sql.startsWith('insert into "permissions"')) {
          expect(sql).toContain('case')
          grants.set(params[1], params[4])
        } else expect(sql).toContain('update "workspace_invitation"')
        return { rows: [] }
      })
    )
  )
  const accepted = await accept(new NextRequest('http://localhost/invite?token=token'), {
    params: Promise.resolve({ invitationId: 'invite' }),
  })
  expect(accepted.headers.get('location')).toContain('/workspace/ws/dashboard')
  expect(grants.get('actor')).toBe('admin')
}

it.each(['before', 'after'])(
  'honors the edit and a valid invitation accepted %s the PATCH write',
  async (order) => {
    if (order === 'before') beforeInsert.mockImplementationOnce(acceptAdminInvite)
    const result = await mutations.patch('read')
    expect(result.status).toBe(200)
    expect(beforeInsert).toHaveBeenCalledOnce()
    expect(grants.get('actor')).toBe('read')
    expect(await result.json()).toMatchObject({
      users: [{ permissionType: 'admin', explicitPermissionType: 'read' }],
    })
    if (order === 'after') await acceptAdminInvite()
  }
)

it('rejects personal and explicit-only admin self-downgrades before any editor drain', async () => {
  member = false
  grants.set('actor', 'admin')
  for (source of [team, personal]) {
    expect((await mutations.patch('write')).status).toBe(400)
    expect(f.drain).not.toHaveBeenCalled()
  }
  expect(commit).not.toHaveBeenCalled()
})

it('keeps editors connected if the team role disappears while a self-downgrade waits for admission', async () => {
  grants.set('actor', 'admin')
  acquired.mockImplementationOnce(() => {
    member = false
  })
  expect((await mutations.patch('read')).status).toBe(400)
  expect(f.drain).not.toHaveBeenCalled()
  expect(grants.get('actor')).toBe('admin')
})

it('uses an explicit admin without membership and lets a writer remove their own grant', async () => {
  member = false
  grants.set('actor', 'admin')
  expect((await remove('other')).status).toBe(200)
  grants.set('actor', 'write')
  expect((await remove('actor')).status).toBe(200)
  expect(grants.size).toBe(0)
  expect((await remove('actor')).status).toBe(404)
  expect(f.drain).toHaveBeenCalledTimes(2)
})

it('keeps personal owner and billing owner protections private and allows admin self-removal', async () => {
  source = personal
  expect((await remove('owner')).status).toBe(403)
  grants.set('actor', 'admin')
  for (const [id, error] of [
    ['owner', 'Cannot remove the workspace owner'],
    ['payer', 'Cannot remove the workspace billing owner. Please reassign billing first.'],
  ]) {
    const result = await remove(id)
    expect(result.status).toBe(400)
    expect(await result.json()).toEqual({ error })
  }
  expect(f.drain).not.toHaveBeenCalled()
  expect((await remove('actor')).status).toBe(200)
  expect(grants.has('actor')).toBe(false)
  expect(f.drain).toHaveBeenCalledOnce()
})

it('refuses changed ownership and never removes a grant on a failed drain', async () => {
  acquired.mockImplementationOnce(() => {
    source = personal
  })
  expect((await remove('other')).status).toBe(409)
  source = team
  f.drain.mockImplementation(() => new Response(null, { status: 503 }))
  expect((await remove('other')).status).toBe(503)
  expect(grants.has('other')).toBe(true)
  expect(commit).not.toHaveBeenCalled()
})

it('does not send an invitation on rollback', async () => {
  commit.mockImplementationOnce(() => {
    throw new Error('rollback')
  })
  expect((await mutations.invite()).status).toBe(500)
  expect(commit).toHaveBeenCalledOnce()
  expect(pending).toBe(false)
  expect(f.email).not.toHaveBeenCalled()
})
