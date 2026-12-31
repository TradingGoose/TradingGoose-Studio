/** @vitest-environment node */
import { drizzle, type RemoteCallback } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getWorkspacePermission } from '@/lib/permissions/utils'
import { DELETE, GET, PUT } from './route'

const f = vi.hoisted(() => ({
  query: vi.fn<RemoteCallback>(),
  billing: vi.fn(),
  personal: vi.fn(),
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
  db: (await import('drizzle-orm/pg-proxy')).drizzle(f.query),
  organizationAdmissionDb: { $client: { options: { max: 10 } }, transaction: f.transaction },
}))
vi.mock('@/lib/auth', () => ({
  getSession: () => (f.actor ? { user: { id: f.actor } } : null),
  createProfileAuth: (store: unknown, leaving: boolean) => ({
    api: {
      removeMember({ body, headers }: { body: unknown; headers: Headers }) {
        expect(store).toBe(tx)
        expect(leaving).toBe(f.actor === 'target')
        expect(body).toEqual({ organizationId: 'team', memberIdOrEmail: 'b' })
        expect(headers).toBeInstanceOf(Headers)
        f.events.push('mutate')
        f.role = null
      },
    },
  }),
}))
vi.mock('@/lib/billing/core/organization', () => ({ getOrganizationBillingData: f.billing }))
vi.mock('@/lib/billing/core/usage', () => ({ getUserUsageData: f.personal }))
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
  expect(sql).toMatch(/^update "member"/)
  expect(params.at(-1)).toBe('b')
  f.events.push('mutate')
  f.role = params[0]
  return { rows: [['b', 'target', f.role]] }
})

beforeEach(() => {
  vi.clearAllMocks()
  f.query.mockImplementation(async (sql) => {
    expect(f.events.at(-1)).toBe('commit')
    const value = sql.includes('from "member"') ? f.role : f.grant
    return { rows: value ? [[value]] : [] }
  })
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

const joined = '2026-01-01T00:00:00.000Z'
const start = new Date('2026-04-01')
const end = new Date('2026-10-01')
const teams = {
  A: {
    totalCurrentUsage: 23,
    totalUsageLimit: 54,
    billingPeriodStart: start,
    billingPeriodEnd: null,
    costs: [['9.50', '4.25']],
  },
  B: {
    totalCurrentUsage: 17,
    totalUsageLimit: 62,
    billingPeriodStart: null,
    billingPeriodEnd: end,
    costs: [['0', '0']],
  },
  empty: {
    totalCurrentUsage: 15,
    totalUsageLimit: 70,
    billingPeriodStart: null,
    billingPeriodEnd: null,
    costs: [],
  },
}

async function detail(
  id: keyof typeof teams,
  scope?: 'individual' | 'pooled' | 'inactive' | 'disabled',
  status = 200
) {
  const member = {
    id: 'b',
    userId: 'target',
    organizationId: id,
    role: f.role,
    createdAt: joined,
    userName: 'Target',
    userEmail: 'target@example.com',
  }
  const { costs, ...team } = teams[id]
  f.personal.mockReturnValue({
    currentPeriodCost: 91,
    customUsageLimit: 92,
    billingPeriodStart: new Date('2024-02-01'),
  })
  f.billing.mockReturnValue({
    ...team,
    subscriptionTier: scope === 'individual' || scope === 'pooled' ? { usageScope: scope } : null,
    subscriptionStatus: scope === 'disabled' ? null : scope === 'inactive' ? 'canceled' : 'active',
  })
  f.query.mockImplementation(async (sql, params) => {
    const ledger = sql.includes('from "organization_member_billing_ledger"')
    const target = sql.includes('join "user"')
    expect(sql).toMatch(/"organization_id" = \$1 and .*"user_id" = \$2/)
    expect(params).toEqual([id, ledger || target ? member.userId : f.actor, 1])
    if (ledger) {
      expect(sql).toContain('select "current_period_cost", "last_period_cost"')
      return { rows: costs }
    }
    if (target)
      return { rows: f.role ? [Object.values({ ...member, createdAt: new Date(joined) })] : [] }
    return { rows: f.actorRole ? [[f.actorRole]] : [] }
  })
  const response = await GET(
    new NextRequest(`http://localhost/member${scope ? '?include=usage' : ''}`),
    {
      params: Promise.resolve({ id, memberId: member.userId }),
    }
  )
  expect(response.status).toBe(status)
  const admin = f.actorRole === 'admin' || f.actorRole === 'owner'
  const canRead = status === 200 && admin && scope
  if (canRead) expect(f.billing).toHaveBeenCalledExactlyOnceWith(id)
  else expect(f.billing).not.toHaveBeenCalled()
  expect(f.personal).not.toHaveBeenCalled()
  const queries = f.query.mock.calls.map(([sql]) => sql)
  expect(queries.join(' ')).not.toContain('user_stats')
  expect(queries.filter((sql) => sql.includes('organization_member_billing_ledger'))).toHaveLength(
    canRead === 'individual' ? 1 : 0
  )
  vi.clearAllMocks()
  if (status !== 200) return
  const {
    data: { usage, ...identity },
    ...envelope
  } = await response.json()
  expect(envelope).toEqual({ success: true, userRole: f.actorRole, hasAdminAccess: admin })
  expect(identity).toEqual(member)
  return usage
}

it.each(['owner', 'admin'])(
  'shows %s only selected-team costs and available dates',
  async (role) => {
    f.actorRole = role
    const a = { billingPeriodStart: start.toISOString() }
    const b = { billingPeriodEnd: end.toISOString() }
    expect(await detail('A', 'individual')).toEqual({
      ...a,
      usageScope: 'individual',
      currentPeriodCost: 9.5,
      lastPeriodCost: '4.25',
    })
    expect(await detail('B', 'individual')).toEqual({
      ...b,
      usageScope: 'individual',
      currentPeriodCost: 0,
      lastPeriodCost: '0',
    })
    expect(await detail('empty', 'individual')).toEqual({ usageScope: 'individual' })
    expect(await detail('A', 'pooled')).toEqual({
      ...a,
      usageScope: 'pooled',
      sharedCurrentPeriodCost: 23,
    })
    expect(await detail('B', 'pooled')).toEqual({
      ...b,
      usageScope: 'pooled',
      sharedCurrentPeriodCost: 17,
    })
    expect(await detail('A')).toBeUndefined()
    expect(await detail('A', 'inactive')).toBeUndefined()
    expect(await detail('A', 'disabled')).toBeUndefined()
  }
)

it('preserves self detail and denies unauthorized or absent targets before reading usage', async () => {
  f.role = null
  await detail('A', 'individual', 404)
  Object.assign(f, { actorRole: 'member', role: 'member', actor: 'target' })
  expect(await detail('A', 'individual')).toBeUndefined()
  f.actor = 'other'
  await detail('A', 'individual', 403)
  f.actorRole = ''
  await detail('A', 'individual', 403)
  f.actor = ''
  await detail('A', 'individual', 401)
})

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

it('permits self-removal and denies an ordinary member removing another user', async () => {
  Object.assign(f, { actorRole: 'member', role: 'member' })
  expect((await change('DELETE')).status).toBe(403)
  expect(f.role).toBe('member')
  f.actor = 'target'
  expect((await change('DELETE')).status).toBe(200)
  expect(f.role).toBeNull()
})
