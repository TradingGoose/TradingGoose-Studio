/** @vitest-environment node */
import { drizzle } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getWorkspacePermission } from '@/lib/permissions/utils'
import { DELETE } from './route'

const f = vi.hoisted(() => ({
  transaction: vi.fn(),
  socket: vi.fn(),
  query: vi.fn(),
  events: [] as string[],
  currentTeam: 'team',
  role: 'admin',
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: (await import('drizzle-orm/pg-proxy')).drizzle(f.query),
  organizationAdmissionDb: { transaction: f.transaction },
}))
vi.mock('@/lib/auth', () => ({ getSession: () => ({ user: { id: 'manager' } }) }))
vi.mock('@/lib/billing/core/billing', () => ({}))
vi.mock('@/lib/billing/tiers', () => ({}))
vi.mock('@/lib/env', () => ({
  env: { INTERNAL_API_SECRET: 'fixture' },
  getInternalRealtimeUrl: () => 'http://socket.test',
}))

const initial = ['ws', 'Workspace', 'original', 'organization', null, 'team']
const tx = drizzle(async (sql, params) => {
  if (sql.includes('pg_try_advisory_xact_lock')) {
    f.events.push(params[1])
    return { rows: [{ acquired: true }] }
  }
  if (sql.includes('pg_advisory_xact_lock')) {
    f.events.push(params[1])
    return { rows: [] }
  }
  if (sql.includes('from "member"')) {
    f.events.push('authorize')
    return { rows: [['manager', f.role]] }
  }
  if (sql.includes('from "workspace"')) {
    expect(sql).toContain('for update')
    f.events.push('lock')
    return { rows: [[...initial.slice(0, 5), f.currentTeam]] }
  }
  expect(sql).toContain('update "workspace"')
  expect(params.slice(0, 3)).toEqual(['user', 'original', null])
  f.events.push('release')
  return { rows: [[...initial.slice(0, 3), ...params.slice(0, 3)]] }
})

beforeEach(() => {
  Object.assign(f, { events: [], currentTeam: 'team', role: 'admin' })
  f.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('from "permissions"'))
      return { rows: params[0] === 'granted' ? [['write']] : [] }
    return { rows: sql.includes('from "member"') ? [['id', 'admin']] : [initial] }
  })
  f.transaction.mockImplementation(async (write) => {
    const result = await write(tx)
    f.events.push('commit')
    return result
  })
  f.socket.mockReset().mockImplementation(async (_url, init) => {
    expect(JSON.parse(init.body)).toEqual({ sessionIds: [], workspaceIds: ['ws'] })
    f.events.push('drain')
    return Response.json({ success: true })
  })
  vi.stubGlobal('fetch', f.socket)
})
afterEach(() => vi.unstubAllGlobals())

const release = () =>
  DELETE(
    new NextRequest('http://localhost/workspaces?workspaceId=ws', {
      method: 'DELETE',
    }),
    { params: Promise.resolve({ id: 'team' }) }
  )

it('drains the workspace before release and preserves independent grants on reconnect', async () => {
  const result = await release()
  expect(result.status).toBe(200)
  const payload = await result.json()
  expect(payload).toMatchObject({
    success: true,
    workspace: {
      id: 'ws',
      name: 'Workspace',
      ownerId: 'original',
      billingOwner: { type: 'user', userId: 'original' },
    },
  })
  expect(f.events).toEqual([
    'team',
    'authorize',
    'workspace:ws',
    'drain',
    'lock',
    'authorize',
    'release',
    'commit',
  ])
  const personal = {
    id: payload.workspace.id,
    ownerId: payload.workspace.ownerId,
    billingOwnerType: payload.workspace.billingOwner.type,
    billingOwnerOrganizationId: null,
  }
  expect(await getWorkspacePermission(personal, 'manager')).toBeNull()
  expect(await getWorkspacePermission(personal, 'granted')).toBe('write')
  expect(await getWorkspacePermission(personal, 'original')).toBe('admin')
})

it.each(['role', 'ownership', 'drain'])(
  'rejects a stale or failed release after %s changes',
  async (cause) => {
    f.socket.mockImplementationOnce(() => {
      if (cause === 'role') f.role = 'member'
      if (cause === 'ownership') f.currentTeam = 'other'
      return Response.json({}, { status: cause === 'drain' ? 409 : 200 })
    })
    expect((await release()).status).toBe(cause === 'drain' ? 409 : 400)
    expect(f.events).not.toContain('release')
    expect(f.events).not.toContain('commit')
  }
)
