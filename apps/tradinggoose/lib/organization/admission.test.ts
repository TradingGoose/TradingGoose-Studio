import { runWithRequestState } from '@better-auth/core/context'
import { betterAuth } from 'better-auth'
import { organization } from 'better-auth/plugins'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { authDatabase } from '@/lib/auth/database'
import { ssoAdmission } from '@/lib/sso/options'
import { PUT as respond } from '@/app/api/organizations/[id]/invitations/[invitationId]/route'
import { withOrganizationAdmission } from './admission'

const { transaction, seats, tables, provision } = vi.hoisted(() => ({
  transaction: vi.fn(),
  seats: vi.fn(),
  provision: vi.fn(),
  tables: { member: [], invitation: [] } as Record<string, Record<string, unknown>[]>,
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: { transaction: provision },
  organizationAdmissionDb: { transaction },
}))
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory')
  return {
    drizzleAdapter: (store: { tables?: typeof tables }) => memoryAdapter(store.tables ?? tables),
  }
})
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({ billingEnabled: false, onboardingAllowanceUsd: 12 }),
}))
vi.mock('@/lib/billing/validation/seat-management', () => ({ validateSeatAvailability: seats }))
vi.mock('@/lib/sso/management', () => ({
  requireOrganizationSsoEnabled: async () => ({ billingEnabled: true }),
}))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'user' } }) }))

const execute = vi.fn<(statement: SQL) => Promise<{ acquired: boolean }[]>>()
const auth = betterAuth({
  baseURL: 'http://localhost:3000',
  secret: 'organization-admission-test-fixture-secret',
  database: authDatabase,
  emailAndPassword: { enabled: true },
  plugins: [organization()],
})

beforeEach(() => {
  tables.member.length = 0
  tables.invitation.length = 0
  execute.mockReset().mockResolvedValue([{ acquired: true }])
  transaction.mockReset().mockImplementation((write) => write({ execute }))
  seats.mockReset().mockResolvedValue({ canInvite: true })
})

it.each(['password', 'oauth'])('commits the %s signup and its grant together', async (method) => {
  Object.assign(tables, { user: [], account: [], session: [] })
  const insert = vi.fn().mockRejectedValueOnce(new Error('ledger unavailable'))
  provision.mockImplementation(async (write) => {
    const staged = structuredClone(tables)
    const result = await write({
      tables: staged,
      insert: () => ({ values: (row: object) => ({ onConflictDoNothing: () => insert(row) }) }),
    })
    Object.assign(tables, staged)
    return result
  })
  const { internalAdapter } = await auth.$context
  const user = { name: 'Owner', email: 'owner@example.test' }
  const signup = () =>
    method === 'password'
      ? auth.api.signUpEmail({ body: { ...user, password: 'fixture-password' } })
      : internalAdapter.createOAuthUser(
          { ...user, emailVerified: true },
          { providerId: 'github', accountId: '1' }
        )
  await expect(signup()).rejects.toThrow()
  expect(insert).toHaveBeenCalledOnce()
  expect(tables.user).toHaveLength(0)
  expect(tables.account).toHaveLength(0)
  const created = await signup()
  expect(tables.user).toHaveLength(1)
  expect(insert).toHaveBeenCalledTimes(2)
  expect(insert).toHaveBeenLastCalledWith(
    expect.objectContaining({
      userId: created.user.id,
      grantedOnboardingAllowanceUsd: '12',
      customUsageLimit: '12',
    })
  )
})

it('reacquires the user lock before the team lock and runs the writer once after contention', async () => {
  execute.mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([{ acquired: false }])
  const write = vi.fn(async () => 'admitted')
  await expect(
    withOrganizationAdmission({ userId: 'user', organizationId: 'org' }, write)
  ).resolves.toBe('admitted')
  expect(transaction).toHaveBeenCalledTimes(2)
  const queries = execute.mock.calls.map(([statement]) => new PgDialect().sqlToQuery(statement))
  expect(queries.map(({ sql }) => sql)).toEqual(
    Array(4).fill('select pg_try_advisory_xact_lock($1, hashtext($2)) as acquired')
  )
  expect(queries.slice(2)).toEqual(queries.slice(0, 2))
  const [userLock, orgLock] = queries.map(({ params }) => params)
  expect(userLock[1]).toBe('user')
  expect(orgLock[1]).toBe('org')
  expect(userLock[0]).not.toBe(orgLock[0])
  expect(write).toHaveBeenCalledExactlyOnceWith({ execute })
})

it('reuses membership in the same organization and refuses a different organization', async () => {
  const { adapter } = await auth.$context
  const join = (organizationId: string) =>
    adapter.create({
      model: 'member',
      data: { userId: 'user', organizationId, role: 'member', createdAt: new Date() },
    })
  const member = await join('first')
  await expect(join('first')).resolves.toEqual(member)
  await expect(join('second')).rejects.toMatchObject({ status: 'FORBIDDEN' })
  expect(tables.member).toHaveLength(1)
  expect(seats).toHaveBeenCalledOnce()
})

it('preserves a pending invitation and refuses native provisioning when the last seat is occupied', async () => {
  const { adapter } = await auth.$context
  const identity = { organizationId: 'org', userId: 'user', email: 'user@example.test' }
  const provision = () =>
    runWithRequestState(new WeakMap(), async () => {
      await ssoAdmission.set(identity)
      return adapter.create({
        model: 'member',
        data: { ...identity, role: 'member', createdAt: new Date() },
      })
    })
  tables.invitation.push({
    ...identity,
    id: 'invitation',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000),
  })
  await expect(provision()).rejects.toMatchObject({ status: 'CONFLICT' })
  expect(seats).not.toHaveBeenCalled()
  tables.invitation.length = 0
  seats.mockResolvedValue({ canInvite: false, reason: 'No available seats' })
  await expect(provision()).rejects.toMatchObject({ status: 'FORBIDDEN' })
  expect(tables.member).toHaveLength(0)
})

it('restricts recipient responses and converts a reserved seat to membership once', async () => {
  const invite = {
    id: 'invite',
    email: 'guest@example.com',
    role: 'admin',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000),
  }
  const where = vi.fn().mockResolvedValue([])
  const values = vi.fn(() => ({ onConflictDoNothing: vi.fn() }))
  const set = vi.fn(() => ({ where: vi.fn() }))
  transaction.mockImplementation((callback) =>
    callback({
      execute,
      select: () => ({ from: () => ({ where }) }),
      insert: () => ({ values }),
      update: () => ({ set }),
    })
  )
  const confirm = async (status: string, actor: object | null, state = 'pending') => {
    where.mockReturnValueOnce({ for: async () => [{ ...invite, status: state }] })
    if (state === 'pending')
      where.mockImplementationOnce((condition: SQL) => {
        if (!actor || !('role' in actor)) return actor ? [actor] : []
        const { sql, params } = new PgDialect().sqlToQuery(condition)
        return sql.includes('"member"."role" = $3') && actor.role !== params[2] ? [] : [actor]
      })
    const result = await respond(
      new NextRequest('http://localhost/api/invitation', {
        method: 'PUT',
        body: JSON.stringify({ status }),
      }),
      { params: Promise.resolve({ id: 'org', invitationId: invite.id }) }
    )
    return result.status
  }
  for (const status of ['accepted', 'rejected'])
    expect(await confirm(status, { email: 'other@example.com' })).toBe(403)
  expect(await confirm('cancelled', null)).toBe(403)
  expect(await confirm('cancelled', { role: 'member' })).toBe(403)
  expect(set).not.toHaveBeenCalled()
  const recipient = { email: invite.email.toUpperCase() }
  expect(await confirm('rejected', recipient)).toBe(200)
  expect(set).toHaveBeenCalledExactlyOnceWith({ status: 'rejected' })
  expect(await confirm('cancelled', { role: 'admin' })).toBe(200)
  expect(set).toHaveBeenLastCalledWith({ status: 'cancelled' })
  expect(values).not.toHaveBeenCalled()
  expect(seats).not.toHaveBeenCalled()
  set.mockClear()
  expect(await confirm('accepted', recipient)).toBe(200)
  expect(await confirm('accepted', recipient, 'accepted')).toBe(400)
  expect(set).toHaveBeenCalledExactlyOnceWith({ status: 'accepted' })
  expect(values.mock.calls).toEqual([
    [expect.objectContaining({ userId: 'user', organizationId: 'org', role: 'admin' })],
    [{ userId: 'user', organizationId: 'org' }],
  ])
})
