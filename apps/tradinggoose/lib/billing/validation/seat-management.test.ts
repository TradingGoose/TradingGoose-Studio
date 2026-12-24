import {
  invitation,
  member,
  organization,
  organizationMemberBillingLedger,
  user,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { APIError } from 'better-auth/api'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pg-proxy'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import type { OrganizationTransaction } from '@/lib/organization/admission'
import { PUT } from '@/app/api/organizations/[id]/invitations/[invitationId]/route'
import {
  getOrganizationSeatAnalytics,
  getOrganizationSeatInfo,
  reserveOrganizationInvitations,
} from './seat-management'

const f = vi.hoisted(() => ({
  select: vi.fn(),
  subscription: vi.fn(),
  gate: vi.fn(),
  transaction: vi.fn(),
  session: vi.fn(),
  grant: vi.fn(),
  addMember: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({
  db: { select: f.select },
  organizationAdmissionDb: { $client: { options: { max: 10 } }, transaction: f.transaction },
}))
vi.mock('@/lib/auth', () => ({
  getSession: f.session,
  createProfileAuth: (tx: { addMember: unknown }) => ({ api: { addMember: tx.addMember } }),
}))
vi.mock('@/lib/workspaces/service', () => ({ grantWorkspaceAccessInTx: f.grant }))
vi.mock('@/lib/billing/settings', () => ({ getBillingGateState: f.gate }))
vi.mock('@/lib/billing/core/subscription', () => ({ readEffectiveSubscription: f.subscription }))

const tier = { ownerType: 'organization', displayName: 'Team' }
const share = vi.fn(async (_mode: string) => [{ id: 'org' }])
const values = vi.fn()
let members: number
let pending: number

function select(fields?: object) {
  return {
    from: (table: unknown) => ({
      innerJoin: vi.fn().mockReturnThis(),
      where() {
        if (table === organization) return { for: share, limit: () => [{ name: 'TradingGoose' }] }
        if (table === member && fields && 'memberSeats' in fields) return [{ memberSeats: members }]
        if (table === member)
          return Array.from({ length: members }, (_, i) => ({ userEmail: `m${i}@example.com` }))
        if (table === invitation && fields && 'pendingInvitations' in fields)
          return [{ pendingInvitations: pending }]
        if (table === invitation)
          return Array.from({ length: pending }, (_, i) => ({ email: `p${i}@example.com` }))
        return []
      },
    }),
  }
}
const tx = { select, insert: () => ({ values }) } as unknown as OrganizationTransaction
const reserve = (...emails: string[]) =>
  reserveOrganizationInvitations(tx, {
    organizationId: 'org',
    inviterId: 'owner',
    emails,
    role: 'member',
  })

beforeEach(() => {
  vi.clearAllMocks()
  members = 1
  pending = 2
  f.gate.mockReturnValue({ billingEnabled: true })
  f.select.mockImplementation(select)
  f.subscription.mockReturnValue({ seats: 3, tier })
})

it('rejects invitations if the active subscription ended while waiting for the team lock', async () => {
  share.mockImplementationOnce(async () => {
    f.subscription.mockReturnValue(null)
    return [{ id: 'org' }]
  })
  const { validation, invitations } = await reserve('guest@example.com')
  expect(validation.reason).toBe('No active subscription found')
  expect(invitations).toEqual([])
  expect(share).toHaveBeenCalledExactlyOnceWith('share')
  expect(share).toHaveBeenCalledBefore(f.subscription)
  expect(f.subscription).toHaveBeenCalledWith(
    { referenceType: 'organization', referenceId: 'org' },
    tx
  )
  expect(values).not.toHaveBeenCalled()
})

it('allows reinvitation after expiry while excluding live pending addresses', async () => {
  const store = drizzle(async (sql, params) => {
    if (sql.includes('from "organization"')) return { rows: [['org']] }
    if (sql.startsWith('insert into "invitation"')) values(params)
    if (!sql.includes('from "invitation"')) return { rows: [] }
    expect(sql).toContain('"invitation"."expires_at" >')
    const cutoff = Date.parse(String(params.at(-1)))
    return {
      rows: [
        ['expired@example.com', 0],
        ['pending@example.com', Date.now() + 60000],
      ]
        .filter(([, expiry]) => Number(expiry) > cutoff)
        .map(([email]) => [email]),
    }
  })
  const { validation } = await reserveOrganizationInvitations(
    store as unknown as OrganizationTransaction,
    {
      organizationId: 'org',
      emails: ['expired@example.com', 'pending@example.com'],
      inviterId: 'owner',
      role: 'member',
    }
  )
  expect(validation.pendingInvitations).toEqual(['pending@example.com'])
  expect(values).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(['expired@example.com']))
  expect(values.mock.calls[0][0]).not.toContain('pending@example.com')
})

it.each([true, false])(
  'reserves only the remaining native membership slots (billing %s)',
  async (billingEnabled) => {
    f.gate.mockReturnValue({ billingEnabled })
    pending = 0
    members = 50
    expect((await reserve('a@example.com')).invitations).toEqual([])
    members = 48
    pending = 1
    expect((await reserve('a@example.com', 'b@example.com')).invitations).toEqual([])
    expect(
      (await reserve('a@example.com', 'A@example.com', 'p0@example.com')).invitations
    ).toHaveLength(1)
    expect(values).toHaveBeenCalledOnce()
  }
)

it('invites each address once without counting pending invitations as billable members', async () => {
  members = 3
  expect((await reserve('guest@example.com', 'GUEST@example.com')).invitations).toHaveLength(1)
  expect(values).toHaveBeenCalledExactlyOnceWith([
    expect.objectContaining({ email: 'guest@example.com', status: 'pending' }),
  ])
  expect(await getOrganizationSeatInfo('org')).toEqual({
    organizationId: 'org',
    organizationName: 'TradingGoose',
    memberSeats: 3,
    pendingInvitations: 2,
    subscriptionTierName: 'Team',
  })
})

function mockRoster(usageScope = 'individual') {
  const recent = new Date()
  const old = new Date(recent.getTime() - 31 * 86_400_000)
  const roster = ['a', 'b', 'c']
  const personal = { lastActive: old }
  const other = { org: 'other', id: 'a', field: 'total_api_calls', amount: 1, date: old }
  const manual = { org: 'org', id: 'b', field: 'total_manual_executions', amount: 1, date: recent }
  const usage = [
    other,
    { org: 'org', id: 'a', field: 'total_cost', amount: 0.5, date: old },
    manual,
    { org: 'org', id: 'c', field: 'total_tokens_used', amount: 5, date: recent },
  ]
  members = roster.length
  f.subscription.mockReturnValue({ seats: 6, tier: { ...tier, usageScope } })
  const queries: string[] = []
  const store = drizzle(async (sql, params) => {
    queries.push(sql)
    if (sql.includes('from "organization"')) return { rows: [['TradingGoose']] }
    if (sql.includes('count('))
      return { rows: [[sql.includes('from "member"') ? members : pending]] }
    expect(sql).toContain('where "member"."organization_id" =')
    expect(params.at(-1)).toBe('org')
    const filters = [...sql.matchAll(/"(total_\w+)" > \$(\d+)/g)]
    if (filters.length) {
      expect(sql).toContain('left join "organization_member_billing_ledger"')
      expect(sql).toContain('"organization_id" = "member"."organization_id" and')
      expect(sql).toContain('"user_id" = "member"."user_id" and')
      expect(sql.split(' or ')).toHaveLength(filters.length)
    }
    return {
      rows: roster.map((id) => {
        const entry = usage.find((u) => u.org === params.at(-1) && u.id === id)
        const recorded =
          entry &&
          filters.some(
            ([, field, index]) =>
              field === entry.field && entry.amount > Number(params[Number(index) - 1])
          )
        const date = sql.includes('user_stats') ? personal.lastActive : recorded ? entry.date : null
        return [id, id, `${id}@example.com`, 'member', old, date]
      }),
    }
  })
  f.select.mockImplementation(store.select.bind(store))
  return { recent, old, personal, other, manual, usage, queries }
}

it('isolates recorded and zero-cost team work from personal and other team activity', async () => {
  const { recent, old, personal, other, queries } = mockRoster()
  const result = await getOrganizationSeatAnalytics('org')
  expect(result).toMatchObject({
    memberSeats: 3,
    pendingInvitations: 2,
    activeMembers: 2,
    inactiveMembers: 1,
    memberActivity: [
      { userId: 'a', lastActive: old },
      { userId: 'b', lastActive: recent },
      { userId: 'c', lastActive: recent },
    ],
  })
  personal.lastActive = recent
  expect(await getOrganizationSeatAnalytics('org')).toEqual(result)
  other.date = recent
  expect(await getOrganizationSeatAnalytics('org')).toEqual(result)
  expect(queries.join(' ')).not.toContain('user_stats')
})

it('omits counts and unproven dates for invitation-only and missing ledgers', async () => {
  const { old, manual, usage } = mockRoster()
  manual.amount = 0
  usage.pop()
  const result = await getOrganizationSeatAnalytics('org')
  expect(result?.memberActivity).toHaveLength(3)
  expect(result?.memberActivity[0]).toMatchObject({ lastActive: old })
  expect(result?.memberActivity[1]).not.toHaveProperty('lastActive')
  expect(result?.memberActivity[2]).not.toHaveProperty('lastActive')
  expect(result).not.toHaveProperty('activeMembers')
  expect(result).not.toHaveProperty('inactiveMembers')
})

it.each(['pooled', 'disabled'])(
  'keeps the roster without activity for %s billing',
  async (mode) => {
    const { old } = mockRoster(mode === 'pooled' ? mode : 'individual')
    f.gate.mockReturnValue({ billingEnabled: mode !== 'disabled' })
    const result = await getOrganizationSeatAnalytics('org')
    expect(result?.memberActivity[0]).toStrictEqual({
      userId: 'a',
      userName: 'a',
      userEmail: 'a@example.com',
      role: 'member',
      joinedAt: old,
    })
    expect(result).not.toHaveProperty('activeMembers')
    expect(result).not.toHaveProperty('inactiveMembers')
  }
)

it('keeps seat info and analytics absent without an effective subscription', async () => {
  f.subscription.mockReturnValue(null)
  expect(await getOrganizationSeatInfo('org')).toBeNull()
  expect(await getOrganizationSeatAnalytics('org')).toBeNull()
})

it('preserves admissions without a subscription when billing is disabled', async () => {
  f.gate.mockReturnValue({ billingEnabled: false })
  f.subscription.mockReturnValue(null)
  expect((await reserve('guest@example.com')).invitations).toHaveLength(1)
  expect(f.gate).toHaveBeenCalledWith(tx)
  expect(f.subscription).not.toHaveBeenCalled()
})

function mockAcceptance(expiresAt = new Date(Date.now() + 60_000), afterLock?: () => void) {
  const decisions = new Map<string, string>()
  const linked = new Map<string, string>()
  const ledger = vi.fn()
  let busy = false
  f.transaction.mockImplementation(async (run) => {
    let id = ''
    let locked = false
    const writes: (() => void)[] = []
    try {
      const result = await run({
        execute(statement: SQL) {
          const [, target] = new PgDialect().sqlToQuery(statement).params
          if (target !== 'org') id = String(target)
          else if (busy) return [{ acquired: false }]
          else {
            busy = locked = true
            afterLock?.()
          }
          return [{ acquired: true }]
        },
        select(fields?: object) {
          return {
            from(table: unknown) {
              const email = `${id}@example.com`
              if (table === user) return { where: () => [{ email }] }
              if (table === invitation && !fields) {
                const invite = {
                  email,
                  expiresAt,
                  role: 'member',
                  status: decisions.get(id) ?? 'pending',
                }
                return { where: () => ({ for: () => [invite] }) }
              }
              if (table === member)
                return {
                  where(condition: SQL) {
                    const { sql, params } = new PgDialect().sqlToQuery(condition)
                    expect(sql).toBe('"member"."user_id" = $1')
                    expect(params).toEqual([id])
                    if (id === 'existing') return [{ organizationId: 'org' }]
                    return id === 'other' ? [{ organizationId: 'other' }] : []
                  },
                }
              if (table === workspaceInvitation)
                return {
                  where(condition: SQL) {
                    const { sql, params } = new PgDialect().sqlToQuery(condition)
                    expect(sql).toContain('"org_invitation_id" = $1 and')
                    expect(params).toEqual([id, 'pending'])
                    return [{ id, workspaceId: 'workspace', permissions: 'write' }]
                  },
                }
              return select(fields).from(table)
            },
          }
        },
        update: (table: unknown) => ({
          set: ({ status }: { status: string }) => ({
            where() {
              writes.push(() => {
                if (table === invitation) {
                  decisions.set(id, status)
                  pending--
                } else if (table === workspaceInvitation) linked.set(id, status)
              })
            },
          }),
        }),
        addMember({ body }: { body: unknown }) {
          expect(body).toEqual({ userId: id, organizationId: 'org', role: 'member' })
          writes.push(() => members++)
          return f.addMember()
        },
        insert: (table: unknown) => ({
          values(data: unknown) {
            if (table === organizationMemberBillingLedger) writes.push(() => ledger(data))
            return { onConflictDoNothing() {} }
          },
        }),
      })
      for (const write of writes) write()
      return result
    } finally {
      if (locked) busy = false
    }
  })
  const accept = (id: string) => {
    f.session.mockResolvedValueOnce({ user: { id } })
    return PUT(
      new NextRequest('http://localhost/invitation', {
        method: 'PUT',
        body: JSON.stringify({ status: 'accepted' }),
      }),
      { params: Promise.resolve({ id: 'org', invitationId: id }) }
    )
  }
  return { accept, decisions, linked, ledger }
}

it('rolls back acceptance on grant failure and commits its linked access once', async () => {
  const { accept, decisions, linked, ledger } = mockAcceptance()
  f.grant.mockRejectedValueOnce(new Error('Grant failed'))
  expect((await accept('a')).status).toBe(500)
  expect([members, pending, decisions.size, linked.size]).toEqual([1, 2, 0, 0])
  expect(f.addMember).not.toHaveBeenCalled()
  expect(ledger).not.toHaveBeenCalled()
  f.grant.mockClear()
  expect((await accept('a')).status).toBe(200)
  expect((await accept('a')).status).toBe(400)
  expect([members, pending]).toEqual([2, 1])
  expect([decisions.get('a'), linked.get('a')]).toEqual(['accepted', 'accepted'])
  expect(ledger).toHaveBeenCalledExactlyOnceWith({ organizationId: 'org', userId: 'a' })
  expect(f.grant).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    workspaceId: 'workspace',
    userId: 'a',
    permissionType: 'write',
  })
})

it('rolls back linked access and keeps the invitation pending at the native membership limit', async () => {
  const { accept, decisions, linked, ledger } = mockAcceptance()
  const code = 'ORGANIZATION_MEMBERSHIP_LIMIT_REACHED'
  f.addMember.mockRejectedValueOnce(new APIError('FORBIDDEN', { code }))
  const response = await accept('a')
  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ code })
  expect([members, pending, decisions.size, linked.size]).toEqual([1, 2, 0, 0])
  expect(ledger).not.toHaveBeenCalled()
})

it('rejects membership in a second team before granting access or adding a seat', async () => {
  const { accept, decisions, linked, ledger } = mockAcceptance()
  expect((await accept('other')).status).toBe(409)
  expect(decisions.get('other')).toBe('rejected')
  expect(linked.size).toBe(0)
  expect(ledger).not.toHaveBeenCalled()
  expect(f.grant).not.toHaveBeenCalled()
  expect(f.addMember).not.toHaveBeenCalled()
})

it('rejects a duplicate membership before applying linked grants', async () => {
  const { accept, decisions, ledger } = mockAcceptance()
  members = 3
  const response = await accept('existing')
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: 'You are already a member of this organization' })
  expect(decisions.size).toBe(0)
  expect(ledger).not.toHaveBeenCalled()
  expect(f.grant).not.toHaveBeenCalled()
})

it.each(['after cancellation', 'while waiting for admission'])(
  'refuses a pending invitation that expires %s',
  async (timing) => {
    const expiresAt = new Date(Date.now() + 60_000)
    const { accept, decisions, ledger } = mockAcceptance(expiresAt, () => {
      if (timing === 'while waiting for admission') vi.setSystemTime(expiresAt)
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      if (timing === 'after cancellation') {
        f.subscription.mockReturnValue(null)
        vi.setSystemTime(expiresAt.getTime() + 1)
      }
      const response = await accept('a')
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'expired' })
      expect(decisions.size).toBe(0)
      expect([members, pending]).toEqual([1, 2])
      expect(ledger).not.toHaveBeenCalled()
      expect(f.grant).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  }
)

it('accepts an invitation reserved before subscription cancellation', async () => {
  const { accept, ledger } = mockAcceptance()
  pending = 0
  pending = (await reserve('a@example.com')).invitations.length
  f.subscription.mockReturnValue(null)
  expect((await accept('a')).status).toBe(200)
  expect([members, pending]).toEqual([2, 0])
  expect(ledger).toHaveBeenCalledOnce()
  expect(f.grant).toHaveBeenCalledOnce()
})

it('admits both invitees even if current members already match the native quantity', async () => {
  const { accept, decisions, ledger } = mockAcceptance()
  members = 3
  const results = await Promise.all([accept('a'), accept('b')])
  expect(results.map((response) => response.status)).toEqual([200, 200])
  expect([...decisions.values()]).toEqual(['accepted', 'accepted'])
  expect([members, pending]).toEqual([5, 0])
  expect(ledger).toHaveBeenCalledTimes(2)
  expect(f.grant).toHaveBeenCalledTimes(2)
})
