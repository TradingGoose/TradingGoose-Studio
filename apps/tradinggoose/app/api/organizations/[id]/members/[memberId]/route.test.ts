/** @vitest-environment node */
import { drizzle } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getWorkspacePermission } from '@/lib/permissions/utils'
import { DELETE, PUT } from './route'

const f = vi.hoisted(() => ({
  transaction: vi.fn(),
  actor: 'owner',
  role: 'admin' as string | null,
  actorRole: 'owner',
  grant: null as string | null,
  events: [] as string[],
  drain: vi.fn(),
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: (await import('drizzle-orm/pg-proxy')).drizzle(async (sql) => {
    expect(f.events.at(-1)).toBe('commit')
    const value = sql.includes('from "member"') ? f.role : f.grant
    return { rows: value ? [[value]] : [] }
  }),
  organizationAdmissionDb: { transaction: f.transaction },
}))
vi.mock('@/lib/auth', () => ({ getSession: () => ({ user: { id: f.actor } }) }))
vi.mock('@/lib/billing/core/organization', () => ({}))
vi.mock('@/lib/billing/core/usage', () => ({}))
vi.mock('@/lib/env', () => ({
  env: { INTERNAL_API_SECRET: 'fixture' },
  getInternalRealtimeUrl: () => 'http://socket.test',
}))

const tx = drizzle(async (sql, params) => {
  if (sql.includes('pg_try_advisory_xact_lock')) {
    f.events.push('organization')
    return { rows: [{ acquired: true }] }
  }
  if (sql.includes('set_config')) {
    expect(sql).toMatch(
      /'statement_timeout'.*'idle_in_transaction_session_timeout'.*'transaction_timeout'/s
    )
    expect(params).toEqual(['60000', '60000', '60000'])
    f.events.push('timeouts')
    return { rows: [] }
  }
  if (sql.includes('pg_advisory_xact_lock')) {
    f.events.push(params[1])
    return { rows: [] }
  }
  if (sql.includes('from "workspace"')) {
    expect(sql).toContain('not exists')
    expect(sql).toContain('"permissions"."entity_id" = "workspace"."id"')
    expect(sql).toContain('for share')
    expect(params).toEqual(['target', 'workspace', 'write', 'admin', 'organization', 'team'])
    return { rows: [['ws', !params.slice(2, 4).includes(f.grant)]] }
  }
  if (sql.startsWith('select')) {
    f.events.push('authorize')
    return {
      rows: [
        ['a', 'owner', f.actorRole],
        ['b', 'target', f.role],
      ],
    }
  }
  expect(sql).toMatch(/^(update|delete from) "member"/)
  expect(params.at(-1)).toBe('b')
  f.events.push('mutate')
  f.role = sql.startsWith('delete') ? null : params[0]
  return { rows: [['b', 'target', f.role]] }
})

beforeEach(() => {
  Object.assign(f, { actor: 'owner', actorRole: 'owner', role: 'admin', grant: null, events: [] })
  f.transaction.mockImplementation(async (write) => {
    const result = await write(tx)
    f.events.push('commit')
    return result
  })
  f.drain.mockReset().mockImplementation(async (_url, init) => {
    expect(JSON.parse(init.body)).toEqual({ sessionIds: [], workspaceIds: ['ws'] })
    f.events.push('drain')
    return Response.json({ success: true })
  })
  vi.stubGlobal('fetch', f.drain)
})
afterEach(() => vi.unstubAllGlobals())

function change(method: 'PUT' | 'DELETE', role = 'member') {
  const request = new NextRequest('http://localhost/member', {
    method,
    body: method === 'PUT' ? JSON.stringify({ role }) : undefined,
  })
  return (method === 'PUT' ? PUT : DELETE)(request, {
    params: Promise.resolve({ id: 'team', memberId: 'target' }),
  })
}

it.each(['PUT', 'DELETE'] as const)(
  '%s fences derived access and preserves the remaining grant',
  async (method) => {
    for (const grant of [null, 'read', 'write', 'admin']) {
      Object.assign(f, { role: 'admin', grant, events: [] })
      const result = await change(method)
      expect(result.status).toBe(200)
      expect((await result.json()).data.workspaceIds).toEqual(['ws'])
      expect(f.events).toEqual([
        'organization',
        'authorize',
        ...(!grant || grant === 'read' ? ['timeouts', 'workspace:ws', 'drain', 'authorize'] : []),
        'mutate',
        'commit',
      ])
      expect(
        await getWorkspacePermission(
          {
            id: 'ws',
            ownerId: 'target',
            billingOwnerType: 'organization',
            billingOwnerOrganizationId: 'team',
          },
          'target'
        )
      ).toBe(grant)
    }
  }
)

it('fences an admin leaving and rejects stale authority after the drain', async () => {
  f.actor = 'target'
  expect((await change('DELETE')).status).toBe(200)
  expect(f.drain).toHaveBeenCalledOnce()
  Object.assign(f, { actor: 'owner', role: 'admin' })
  f.drain.mockImplementationOnce(() => {
    f.actorRole = 'member'
    return Response.json({ success: true })
  })
  expect((await change('DELETE')).status).toBe(403)
  expect(f.role).toBe('admin')
})

it('leaves roles intact when the live session drain fails', async () => {
  f.drain.mockResolvedValueOnce(new Response('Conflict', { status: 409 }))
  expect((await change('PUT')).status).toBe(409)
  expect(f.role).toBe('admin')
  expect(f.events).not.toContain('commit')
})

it('protects owners and removes ordinary members without draining workspaces', async () => {
  f.role = 'owner'
  expect((await change('DELETE')).status).toBe(400)
  expect((await change('PUT')).status).toBe(400)
  f.role = 'member'
  expect((await change('DELETE')).status).toBe(200)
  expect(f.drain).not.toHaveBeenCalled()
})
