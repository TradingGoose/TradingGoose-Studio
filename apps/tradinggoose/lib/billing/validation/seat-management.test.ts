import {
  invitation,
  member,
  organization,
  organizationMemberBillingLedger,
  user,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import type { OrganizationTransaction } from '@/lib/organization/admission'
import { PUT } from '@/app/api/organizations/[id]/invitations/[invitationId]/route'
import {
  getOrganizationSeatInfo,
  reserveOrganizationInvitations,
  validateSeatAvailability,
} from './seat-management'

const f = vi.hoisted(() => ({
  select: vi.fn(),
  subscription: vi.fn(),
  gate: vi.fn(),
  transaction: vi.fn(),
  session: vi.fn(),
  grant: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({
  db: { select: f.select },
  organizationAdmissionDb: { transaction: f.transaction },
}))
vi.mock('@/lib/auth', () => ({ getSession: f.session }))
vi.mock('@/lib/workspaces/service', () => ({ grantWorkspaceAccessInTx: f.grant }))
vi.mock('@/lib/billing/settings', () => ({ getBillingGateState: f.gate }))
vi.mock('@/lib/billing/core/subscription', () => ({ readEffectiveSubscription: f.subscription }))

const tier = { ownerType: 'organization', seatMode: 'adjustable', displayName: 'Team' }
const share = vi.fn(async (_mode: string) => [{ id: 'org' }])
const values = vi.fn()
let members: number
let pending: number

function select(fields?: { count?: unknown }) {
  return {
    from: (table: unknown) => ({
      innerJoin: vi.fn().mockReturnThis(),
      where() {
        if (table === organization) return { for: share, limit: () => [{ name: 'TradingGoose' }] }
        return fields?.count ? [{ count: table === member ? members : pending }] : []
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

it('rejects a new invitation without an active subscription', async () => {
  f.subscription.mockReturnValue(null)
  expect(await validateSeatAvailability('org')).toEqual({
    canInvite: false,
    reason: 'No active subscription found',
    currentSeats: 0,
    maxSeats: 0,
    availableSeats: 0,
  })
  expect(f.select).not.toHaveBeenCalled()
})

it.each([
  ['single', ['guest@example.com'], 1, 1],
  ['batch', ['guest@example.com', 'GUEST@example.com'], 1, 1],
  ['last seat already occupied', ['guest@example.com'], 2, 0],
] as const)('reserves the available seat once for %s', async (_name, emails, count, expected) => {
  members = count
  pending = 0
  f.subscription.mockReturnValue({ seats: 2, tier })
  expect((await reserve(...emails)).invitations).toHaveLength(expected)
  expect(share).toHaveBeenCalledExactlyOnceWith('share')
  expect(share).toHaveBeenCalledBefore(f.subscription)
  expect(f.subscription).toHaveBeenCalledWith(
    { referenceType: 'organization', referenceId: 'org' },
    tx
  )
  expect(values).toHaveBeenCalledTimes(expected)
  if (expected)
    expect(values).toHaveBeenCalledWith([
      expect.objectContaining({ email: 'guest@example.com', status: 'pending' }),
    ])
})

it('reads committed quantity and occupancy only after acquiring the shared team lock', async () => {
  pending = 0
  f.subscription.mockReturnValue({ seats: 5, tier })
  share.mockImplementationOnce(async () => {
    await Promise.resolve()
    pending = 2
    f.subscription.mockReturnValue({ seats: 3, tier })
    return [{ id: 'org' }]
  })
  expect(await validateSeatAvailability('org', 1, tx)).toEqual({
    canInvite: false,
    reason: 'No available seats. Currently using 3 of 3 seats.',
    currentSeats: 3,
    maxSeats: 3,
    availableSeats: 0,
  })
  expect(share).toHaveBeenCalledBefore(f.subscription)
})

it.each([
  [3, 0],
  [5, 1],
])('reports actual occupancy with %i purchased seats', async (seats, availableSeats) => {
  members = 2
  f.subscription.mockReturnValue({ seats, tier })
  expect((await reserve('guest@example.com')).invitations).toHaveLength(availableSeats)
  expect(await getOrganizationSeatInfo('org')).toEqual({
    organizationId: 'org',
    organizationName: 'TradingGoose',
    currentSeats: 4,
    memberSeats: 2,
    pendingInvitations: 2,
    maxSeats: seats,
    availableSeats,
    subscriptionTierName: 'Team',
    canAddSeats: true,
  })
})

it('preserves admissions without a subscription when billing is disabled', async () => {
  f.gate.mockReturnValue({ billingEnabled: false })
  f.subscription.mockReturnValue(null)
  expect((await reserve('guest@example.com')).invitations).toHaveLength(1)
  for (const request of [1, 'accept'] as const)
    expect((await validateSeatAvailability('org', request, tx)).canInvite).toBe(true)
  expect(f.gate).toHaveBeenCalledWith(tx)
  expect(f.subscription).not.toHaveBeenCalled()
})

function mockAcceptance(expiresAt = new Date(Date.now() + 60_000)) {
  const decisions = new Map<string, string>()
  const ledger = vi.fn()
  let busy = false
  f.transaction.mockImplementation(async (run) => {
    let id = ''
    let locked = false
    try {
      return await run({
        execute(statement: SQL) {
          const [, target] = new PgDialect().sqlToQuery(statement).params
          if (target !== 'org') id = String(target)
          else if (busy) return [{ acquired: false }]
          else busy = locked = true
          return [{ acquired: true }]
        },
        select(fields?: { count?: unknown }) {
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
              if (table === member && !fields?.count && id === 'existing')
                return { where: () => [{ organizationId: 'org' }] }
              if (table === workspaceInvitation)
                return { where: () => [{ id, workspaceId: 'workspace' }] }
              return select(fields).from(table)
            },
          }
        },
        update: (table: unknown) => ({
          set: ({ status }: { status: string }) => ({
            where() {
              if (table === invitation) {
                decisions.set(id, status)
                pending--
              }
            },
          }),
        }),
        insert: (table: unknown) => ({
          values(data: unknown) {
            if (table === member) members++
            if (table === organizationMemberBillingLedger) ledger(data)
            return { onConflictDoNothing() {} }
          },
        }),
      })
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
  return { accept, decisions, ledger }
}

it('reports duplicate membership before capacity on a full team', async () => {
  const { accept, decisions, ledger } = mockAcceptance()
  members = 3
  const response = await accept('existing')
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: 'You are already a member of this organization' })
  expect(decisions.size).toBe(0)
  expect(ledger).not.toHaveBeenCalled()
  expect(f.grant).not.toHaveBeenCalled()
})

it.each(['after cancellation', 'while waiting for the seat lock'])(
  'refuses a pending invitation that expires %s',
  async (timing) => {
    const expiresAt = new Date(Date.now() + 60_000)
    const { accept, decisions, ledger } = mockAcceptance(expiresAt)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      if (timing === 'after cancellation') {
        f.subscription.mockReturnValue(null)
        vi.setSystemTime(expiresAt.getTime() + 1)
      } else {
        share.mockImplementationOnce(async () => {
          vi.setSystemTime(expiresAt)
          return [{ id: 'org' }]
        })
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

it('admits one of two invitees for the last purchased seat and leaves the other retryable', async () => {
  const { accept, decisions, ledger } = mockAcceptance()
  members = 2
  const results = await Promise.all([accept('a'), accept('b')])
  expect(results.map((response) => response.status).sort()).toEqual([200, 409])
  expect([...decisions.values()]).toEqual(['accepted'])
  const [winner] = decisions.keys()
  expect([members, pending]).toEqual([3, 1])
  expect(ledger).toHaveBeenCalledExactlyOnceWith({ organizationId: 'org', userId: winner })
  expect(f.grant).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    expect.objectContaining({ userId: winner })
  )
  expect(share.mock.calls).toEqual([['share'], ['share']])
  members--
  expect((await accept(winner === 'a' ? 'b' : 'a')).status).toBe(200)
  expect([...decisions.values()]).toEqual(['accepted', 'accepted'])
})
