/** @vitest-environment node */
import { drizzle } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getWorkspacePermission } from '@/lib/permissions/utils'
import { PATCH } from '@/app/api/workspaces/[id]/route'
import { DELETE, GET, POST } from './route'

const f = vi.hoisted(() => ({
  transaction: vi.fn(),
  socket: vi.fn(),
  query: vi.fn(),
  events: [] as string[],
  actor: 'manager',
  currentTeam: 'team' as string | null,
  role: 'admin',
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: (await import('drizzle-orm/pg-proxy')).drizzle(f.query),
  organizationAdmissionDb: { transaction: f.transaction },
}))
vi.mock('@/lib/auth', () => ({ getSession: () => ({ user: { id: f.actor } }) }))
vi.mock('@/lib/logs/execution/cleanup', () => ({}))
vi.mock('@/lib/logs/execution/logger', () => ({}))
vi.mock('@/lib/mastra/workflow-memory', () => ({}))
vi.mock('@/lib/execution/pending-execution', () => ({}))
vi.mock('@/lib/workspaces/service', () => ({}))
vi.mock('@/lib/billing/core/billing', () => ({ getOrganizationSubscription: () => null }))
vi.mock('@/lib/billing/core/subscription', () => ({}))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: (store: unknown) => {
    expect(store).toBe(tx)
    return true
  },
}))
vi.mock('@/lib/env', () => ({
  env: { INTERNAL_API_SECRET: 'fixture' },
  getInternalRealtimeUrl: () => 'http://socket.test',
}))

const workspace = () => [
  'ws',
  'Workspace',
  'original',
  ...(f.currentTeam ? ['organization', null, f.currentTeam] : ['user', 'original', null]),
]
const tx = drizzle(async (sql, params) => {
  if (sql.includes('for no key update')) {
    f.events.push(`storage:${params[0]}`)
    return { rows: [[0]] }
  }
  if (sql.includes('sum(')) return { rows: [[0]] }
  if (sql.includes('pg_try_advisory_xact_lock')) {
    f.events.push(params[1])
    return { rows: [{ acquired: true }] }
  }
  if (sql.includes('set_config')) {
    f.events.push('timeouts')
    return { rows: [] }
  }
  if (sql.includes('pg_advisory_xact_lock')) {
    f.events.push(params[1])
    return { rows: [] }
  }
  if (sql.includes('from "member"')) {
    f.events.push('authorize')
    expect(params).toEqual(['team', f.actor, 1])
    return { rows: [[f.role]] }
  }
  if (sql.includes('from "workspace"')) {
    expect(sql).toContain('for update')
    f.events.push('lock')
    return { rows: [workspace()] }
  }
  expect(sql).toContain('update "workspace"')
  expect(params.slice(0, 3)).toEqual(
    f.currentTeam ? ['user', 'original', null] : ['organization', null, 'team']
  )
  f.events.push(f.currentTeam ? 'release' : 'assign')
  f.currentTeam = f.currentTeam ? null : 'team'
  return { rows: [workspace()] }
})

beforeEach(() => {
  Object.assign(f, { events: [], actor: 'manager', currentTeam: 'team', role: 'admin' })
  f.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('from "permissions"')) {
      if (params[0] === 'delegate') return { rows: [['admin']] }
      return { rows: params[0] === 'granted' ? [['write']] : [] }
    }
    if (sql.includes('from "member"'))
      return { rows: sql.startsWith('select "role"') ? [[f.role]] : [['id', f.role]] }
    return { rows: [workspace()] }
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

it('lists only personal sources owned by the requesting team administrator', async () => {
  const result = await GET(new NextRequest('http://localhost/workspaces?available=true'), {
    params: Promise.resolve({ id: 'team' }),
  })
  expect(result.status).toBe(200)
  const [sql, params] = f.query.mock.calls.at(-1)!
  expect(sql).toContain('"workspace"."owner_id" =')
  expect(sql).toContain('"workspace"."billing_owner_type" =')
  expect(params).toEqual(['manager', 'user'])
})

it.each(['POST', 'PATCH'])(
  '%s transfers only the acting team administrator’s own workspace',
  async (method) => {
    f.currentTeam = null
    f.actor = 'delegate'
    const assign = method === 'POST'
    const transfer = () =>
      (assign ? POST : PATCH)(
        new NextRequest('http://localhost/workspaces', {
          method,
          body: JSON.stringify(
            assign
              ? { workspaceId: 'ws' }
              : { billingOwner: { type: 'organization', organizationId: 'team' } }
          ),
        }),
        { params: Promise.resolve({ id: assign ? 'team' : 'ws' }) }
      )
    const result = await transfer()
    expect(result.status).toBe(400)
    expect((await result.json()).error).toMatch(/own personal workspace/)
    expect(f.socket).not.toHaveBeenCalled()
    expect(f.events).toEqual([])
    f.actor = 'original'
    const assigned = await transfer()
    expect(assigned.status).toBe(200)
    if (!assign) expect((await assigned.json()).workspace.permissions).toBe('admin')
    expect(f.events).toEqual([
      'team',
      'authorize',
      'timeouts',
      'workspace:ws',
      'drain',
      'lock',
      'authorize',
      'storage:team',
      'storage:original',
      'assign',
      'commit',
    ])
  }
)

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
    'timeouts',
    'workspace:ws',
    'drain',
    'lock',
    'authorize',
    'storage:team',
    'storage:original',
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
