/** @vitest-environment node */
import {
  invitation,
  member,
  organization,
  organizationMemberBillingLedger,
  permissions,
  user,
  workspace,
  workspaceInvitation,
} from '@tradinggoose/db/schema'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { getSeatOccupancy } from '@/lib/billing/validation/seat-management'
import { PUT as accept } from '@/app/api/organizations/[id]/invitations/[invitationId]/route'
import {
  DELETE as cancelTeam,
  POST as invite,
} from '@/app/api/organizations/[id]/invitations/route'
import { POST as inviteMember } from '@/app/api/organizations/[id]/members/route'
import {
  DELETE as cancelWorkspace,
  POST as resendWorkspace,
} from '@/app/api/workspaces/invitations/[invitationId]/route'
import { POST as grantWorkspace } from '@/app/api/workspaces/members/route'

const state = vi.hoisted(() => ({
  rows: new Map<any, any[]>(),
  userId: 'owner',
  active: true,
  billingEnabled: true,
  lockEvents: [] as string[],
  seats: 2,
  beforeAdmission: () => {},
  beforeUpdate: async (_table: any, _values: any) => {},
  tail: Promise.resolve(),
  mail: vi.fn(),
  renderedLink: '',
}))
vi.mock('drizzle-orm', async (original) => ({
  ...(await original<typeof import('drizzle-orm')>()),
  eq: (field: any, value: any) => ({ op: 'eq', field, value }),
  and: (...args: any[]) => ({ op: 'and', args }),
  inArray: (field: any, value: any[]) => ({ op: 'in', field, value }),
  count: () => ({ count: true }),
}))
vi.mock('@tradinggoose/db', () => {
  const value = (column: any, context: Map<any, any>) => {
    if (!column?.table) return column
    const key = Object.keys(column.table).find((key) => column.table[key] === column)!
    return context.get(column.table)?.[key]
  }
  const matches = (c: any, context: Map<any, any>): boolean =>
    !c
      ? true
      : c.op === 'and'
        ? c.args.every((x: any) => matches(x, context))
        : c.op === 'in'
          ? c.value.includes(value(c.field, context))
          : value(c.field, context) === value(c.value, context)
  const db: any = {
    execute: async () => {
      state.lockEvents.push('organization')
    },
    transaction: async (write: any) => {
      const before = state.tail
      let unlock!: () => void
      state.tail = new Promise<void>((resolve) => {
        unlock = resolve
      })
      await before
      state.beforeAdmission()
      const snapshot = new Map(
        [...state.rows].map(([table, rows]) => [table, structuredClone(rows)])
      )
      try {
        return await write(db)
      } catch (error) {
        state.rows = snapshot
        throw error
      } finally {
        unlock()
      }
    },
    select: (fields?: any) => {
      let table: any
      let join: any
      let condition: any
      const read = () => {
        let contexts = (state.rows.get(table) ?? []).map((row) => new Map([[table, row]]))
        if (join)
          contexts = contexts.map((context) => {
            context.set(
              user,
              state.rows.get(user)!.find((u) => u.id === context.get(member)?.userId)
            )
            return context
          })
        contexts = contexts.filter((context) => matches(condition, context))
        if (fields?.count?.count) return [{ count: contexts.length }]
        return contexts.map((context) =>
          fields
            ? Object.fromEntries(
                Object.entries(fields).map(([key, column]) => [key, value(column, context)])
              )
            : { ...context.get(table) }
        )
      }
      const q: any = {
        from: (t: any) => {
          table = t
          return q
        },
        innerJoin: () => {
          join = true
          return q
        },
        where: (c: any) => {
          condition = c
          return q
        },
        for: () => {
          if (table === workspace) state.lockEvents.push('workspace')
          return q
        },
        limit: () => q,
        then: (resolve: any) => Promise.resolve(read()).then(resolve),
      }
      return q
    },
    insert: (table: any) => ({
      values: (values: any) => {
        const write = () => {
          state.rows.get(table)!.push(...(Array.isArray(values) ? values : [values]))
          return []
        }
        return {
          then: (resolve: any) => Promise.resolve(write()).then(resolve),
          onConflictDoNothing: async () => write(),
          onConflictDoUpdate: async () => {
            const existing = state.rows
              .get(table)!
              .find((row) => row.userId === values.userId && row.entityId === values.entityId)
            if (existing) existing.permissionType = values.permissionType
            else write()
          },
        }
      },
    }),
    update: (table: any) => ({
      set: (values: any) => ({
        where: async (condition: any) => {
          await state.beforeUpdate(table, values)
          state.rows
            .get(table)!
            .filter((row) => matches(condition, new Map([[table, row]])))
            .forEach((row) => Object.assign(row, values))
        },
      }),
    }),
  }
  return { db, organizationAdmissionDb: db }
})
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: state.userId } }) }))
vi.mock('@/lib/dashboard-layouts/operations', () => ({
  provisionDashboardLayoutForWorkspaceUserInTx: vi.fn(),
}))
vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: async () =>
    state.active ? { seats: state.seats, tier: { ownerType: 'organization' } } : null,
}))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => state.billingEnabled,
}))
vi.mock('@/components/emails/render-email', () => ({
  getEmailSubject: () => 'Invitation',
  renderBatchInvitationEmail: async () => '',
  renderInvitationEmail: async () => '',
  renderWorkspaceInvitationEmail: async ({ invitationLink }: any) => {
    state.renderedLink = invitationLink
    return ''
  },
}))
vi.mock('@/lib/email/locale', () => ({ resolveEmailLocale: async () => 'en' }))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: state.mail }))
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost:3000')
  state.userId = 'owner'
  state.active = true
  state.billingEnabled = true
  state.lockEvents = []
  state.seats = 2
  state.beforeAdmission = () => {}
  state.beforeUpdate = async () => {}
  state.tail = Promise.resolve()
  state.mail.mockReset().mockResolvedValue({ success: true })
  state.renderedLink = ''
  state.rows = new Map<any, any[]>([
    [member, [{ id: 'owner-member', userId: 'owner', organizationId: 'team', role: 'owner' }]],
    [
      user,
      [
        { id: 'owner', email: 'owner@example.test', name: 'Owner' },
        { id: 'guest', email: 'guest@example.test', name: 'Guest' },
      ],
    ],
    [
      workspace,
      [
        {
          id: 'ws',
          name: 'Workspace',
          billingOwnerType: 'organization',
          billingOwnerOrganizationId: 'team',
        },
      ],
    ],
    [organization, [{ id: 'team', name: 'Team' }]],
    [invitation, []],
    [workspaceInvitation, []],
    [permissions, []],
    [organizationMemberBillingLedger, []],
  ])
})
const send = (overrides = {}) =>
  invite(
    new NextRequest('http://localhost/api/organizations/team/invitations?batch=true', {
      method: 'POST',
      body: JSON.stringify({
        email: 'guest@example.test',
        role: 'member',
        workspaceInvitations: [{ workspaceId: 'ws', permission: 'write' }],
        ...overrides,
      }),
    }),
    { params: Promise.resolve({ id: 'team' }) }
  )
const confirm = (status = 'accepted') =>
  accept(
    new NextRequest('http://localhost/api/organizations/team/invitations/invite', {
      method: 'PUT',
      body: JSON.stringify({ status }),
    }),
    { params: Promise.resolve({ id: 'team', invitationId: state.rows.get(invitation)![0].id }) }
  )
it.each(['paid', 'disabled no subscription', 'disabled exhausted seats'])(
  'L5/B2 %s invitation atomically reserves membership, ledger and usable linked access',
  async (mode) => {
    state.billingEnabled = mode === 'paid'
    state.active = mode !== 'disabled no subscription'
    state.seats = mode === 'paid' ? 2 : 1
    const otherMembership = {
      id: 'other-member',
      userId: 'guest',
      organizationId: 'other-team',
      role: 'member',
    }
    state.rows.get(member)!.push(otherMembership)
    const role = mode === 'paid' ? 'admin' : 'member'
    expect((await send({ role })).status).toBe(200)
    const orgInvite = state.rows.get(invitation)![0]
    expect(state.rows.get(workspaceInvitation)).toEqual([
      expect.objectContaining({
        workspaceId: 'ws',
        orgInvitationId: orgInvite.id,
        permissions: 'write',
      }),
    ])
    state.userId = 'guest'
    expect((await confirm()).status).toBe(200)
    expect(state.rows.get(member)).toContainEqual(
      expect.objectContaining({ userId: 'guest', organizationId: 'team', role })
    )
    expect(state.rows.get(permissions)).toContainEqual(
      expect.objectContaining({ userId: 'guest', entityId: 'ws', permissionType: 'write' })
    )
    expect(state.rows.get(organizationMemberBillingLedger)).toEqual([
      { organizationId: 'team', userId: 'guest' },
    ])
    expect(state.rows.get(workspaceInvitation)![0].status).toBe('accepted')
    expect((await confirm()).status).toBe(400)
    expect(state.rows.get(permissions)).toHaveLength(1)
    expect(state.rows.get(member)).toHaveLength(3)
    expect(state.rows.get(member)).toContainEqual(otherMembership)
  }
)
it.each([
  ...['inactive', 'full', 'member', 'wrong team', 'invalid permission'].map((reason) => ({
    reason,
    enabled: true,
  })),
  ...['member', 'wrong team'].map((reason) => ({ reason, enabled: false })),
])(
  'L5/B2 refuses $reason invitation (billing=$enabled) without reserving or granting access',
  async ({ reason, enabled }) => {
    state.billingEnabled = enabled
    state.active = enabled
    if (reason === 'inactive') state.active = false
    if (reason === 'full') state.seats = 1
    if (reason === 'member') state.rows.get(member)![0].role = 'member'
    if (reason === 'wrong team') state.rows.get(workspace)![0].billingOwnerOrganizationId = 'other'
    const response = await send(
      reason === 'invalid permission'
        ? { workspaceInvitations: [{ workspaceId: 'ws', permission: 'owner' }] }
        : {}
    )
    expect(response.status).toBe(reason === 'member' ? 403 : 400)
    expect(state.rows.get(invitation)).toEqual([])
    expect(state.rows.get(workspaceInvitation)).toEqual([])
    expect(state.rows.get(permissions)).toEqual([])
  }
)
it.each(['inactive', 'full', 'released', 'expired', 'wrong-email'])(
  'L5 rechecks %s admission when a linked invitation is accepted',
  async (reason) => {
    expect((await send()).status).toBe(200)
    if (reason === 'inactive') state.active = false
    else if (reason === 'full') state.seats = 1
    else if (reason === 'released') state.rows.get(workspace)![0].billingOwnerType = 'user'
    else if (reason === 'expired') state.rows.get(invitation)![0].expiresAt = new Date(0)
    else state.rows.get(user)!.find((row) => row.id === 'guest')!.email = 'another@example.test'
    state.userId = 'guest'
    expect((await confirm()).status).toBe(
      reason === 'released' ? 409 : reason === 'wrong-email' ? 403 : 400
    )
    expect(state.rows.get(member)).toHaveLength(1)
    expect(state.rows.get(invitation)![0].status).toBe('pending')
    expect(state.rows.get(permissions)).toEqual([])
  }
)

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

function existingGuest() {
  state.rows
    .get(member)!
    .push({ id: 'guest-member', userId: 'guest', organizationId: 'team', role: 'member' })
}

it.each([true, false])(
  'R3/B2 grants existing members and admits only distinct external recipients (billing=%s)',
  async (enabled) => {
    existingGuest()
    state.billingEnabled = enabled
    state.active = enabled
    state.seats = enabled ? 3 : 1
    const response = await send({
      email: undefined,
      emails: ['guest@example.test', 'new@example.test', 'NEW@example.test', 'invalid'],
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      data: {
        invitationsSent: 1,
        workspaceGrantedEmails: ['guest@example.test'],
        invitedEmails: ['new@example.test'],
      },
    })
    expect(state.rows.get(member)).toHaveLength(2)
    expect(state.rows.get(invitation)).toHaveLength(1)
    expect(state.rows.get(workspaceInvitation)).toEqual([
      expect.objectContaining({
        email: 'new@example.test',
        orgInvitationId: state.rows.get(invitation)![0].id,
      }),
    ])
    expect(state.rows.get(organizationMemberBillingLedger)).toEqual([])
    expect(state.rows.get(permissions)).toEqual([
      expect.objectContaining({ userId: 'guest', permissionType: 'write' }),
    ])
    expect((await send({ email: 'new@example.test' })).status).toBe(400)
    expect(state.rows.get(invitation)).toHaveLength(1)
  }
)

it.each(['inactive', 'lost authority', 'released workspace'])(
  'R3 refuses existing-member access after %s under admission',
  async (reason) => {
    existingGuest()
    state.beforeAdmission = () => {
      if (reason === 'inactive') state.active = false
      if (reason === 'lost authority') state.rows.get(member)![0].role = 'member'
      if (reason === 'released workspace') state.rows.get(workspace)![0].billingOwnerType = 'user'
    }
    expect((await send()).status).toBe(reason === 'lost authority' ? 403 : 400)
    expect(state.rows.get(permissions)).toEqual([])
    expect(state.rows.get(member)).toHaveLength(2)
    expect(state.rows.get(organizationMemberBillingLedger)).toEqual([])
    expect(state.rows.get(invitation)).toEqual([])
    expect(state.rows.get(workspaceInvitation)).toEqual([])
  }
)

const manageChild = (action: typeof cancelWorkspace | typeof resendWorkspace) =>
  action(
    new NextRequest('http://localhost/api/workspaces/invitations/child', {
      method: action === cancelWorkspace ? 'DELETE' : 'POST',
    }),
    { params: Promise.resolve({ invitationId: state.rows.get(workspaceInvitation)![0].id }) }
  )
const cancelParent = () =>
  cancelTeam(
    new NextRequest(
      `http://localhost/api/organizations/team/invitations?invitationId=${state.rows.get(invitation)![0].id}`,
      { method: 'DELETE' }
    ),
    { params: Promise.resolve({ id: 'team' }) }
  )

it.each(['workspace', 'organization', 'put'])(
  'C2 %s cancellation revokes the emailed parent and linked children, releases its seat and rejects acceptance',
  async (surface) => {
    expect((await send()).status).toBe(200)
    expect((await getSeatOccupancy('team')).occupied).toBe(2)
    const cancel =
      surface === 'workspace'
        ? await manageChild(cancelWorkspace)
        : surface === 'organization'
          ? await cancelParent()
          : await confirm('cancelled')
    expect(cancel.status).toBe(200)
    expect(state.rows.get(invitation)![0].status).toBe('cancelled')
    expect(state.rows.get(workspaceInvitation)![0].status).toBe('cancelled')
    expect((await getSeatOccupancy('team')).occupied).toBe(1)
    state.userId = 'guest'
    expect((await confirm()).status).toBe(400)
    expect(state.rows.get(member)).toHaveLength(1)
    expect(state.rows.get(organizationMemberBillingLedger)).toEqual([])
    expect(state.rows.get(permissions)).toEqual([])
  }
)

it.each(['cancellation', 'acceptance'])(
  'C2 serializes linked cancellation against acceptance when %s wins',
  async (winner) => {
    expect((await send()).status).toBe(200)
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = false
    state.beforeUpdate = async (table, values) => {
      if (
        table === invitation &&
        values.status === (winner === 'cancellation' ? 'cancelled' : 'accepted')
      ) {
        held = true
        await hold
      }
    }
    state.userId = winner === 'cancellation' ? 'owner' : 'guest'
    const first = winner === 'cancellation' ? manageChild(cancelWorkspace) : confirm()
    await vi.waitFor(() => expect(held).toBe(true))
    state.userId = winner === 'cancellation' ? 'guest' : 'owner'
    let secondDone = false
    const second = (winner === 'cancellation' ? confirm() : manageChild(cancelWorkspace)).then(
      (response) => {
        secondDone = true
        return response
      }
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(secondDone).toBe(false)
    release()
    expect((await first).status).toBe(200)
    expect((await second).status).toBe(400)
    expect(state.rows.get(member)).toHaveLength(winner === 'cancellation' ? 1 : 2)
    expect(state.rows.get(permissions)).toHaveLength(winner === 'cancellation' ? 0 : 1)
    expect((await getSeatOccupancy('team')).pending).toBe(0)
  }
)

it('C3 day-six linked resend renews the canonical parent and every child for usable day-eight acceptance without another seat', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  expect((await send()).status).toBe(200)
  const parentId = state.rows.get(invitation)![0].id
  const originalExpiry = state.rows.get(invitation)![0].expiresAt
  const child = state.rows.get(workspaceInvitation)![0]
  state.rows.get(workspace)!.push({ ...state.rows.get(workspace)![0], id: 'second-workspace' })
  state.rows
    .get(workspaceInvitation)!
    .push({ ...child, id: 'sibling', token: 'sibling-token', workspaceId: 'second-workspace' })
  vi.setSystemTime(new Date('2026-01-07T00:00:00Z'))
  expect((await manageChild(resendWorkspace)).status).toBe(200)
  expect(state.renderedLink).toBe(`http://localhost:3000/en/invite/${parentId}`)
  const renewed = state.rows.get(invitation)![0].expiresAt
  expect(renewed.getTime()).toBeGreaterThan(originalExpiry.getTime())
  expect(
    state.rows
      .get(workspaceInvitation)!
      .every((row) => row.expiresAt.getTime() === renewed.getTime())
  ).toBe(true)
  expect(state.rows.get(invitation)).toHaveLength(1)
  expect((await getSeatOccupancy('team')).occupied).toBe(2)
  vi.setSystemTime(new Date('2026-01-09T00:00:00Z'))
  state.userId = 'guest'
  expect((await confirm()).status).toBe(200)
  expect(state.rows.get(member)).toHaveLength(2)
  expect(state.rows.get(permissions)).toHaveLength(2)
})

it.each([
  'accepted',
  'rejected',
  'cancelled',
  'inactive',
  'over seats',
  'member',
  'admin resending owner',
])(
  'C3 linked resend refuses %s without renewing, mailing or creating another reservation',
  async (reason) => {
    expect((await send()).status).toBe(200)
    state.mail.mockClear()
    const parent = state.rows.get(invitation)![0]
    const expiry = parent.expiresAt
    if (['accepted', 'rejected', 'cancelled'].includes(reason)) parent.status = reason
    if (reason === 'inactive') state.active = false
    if (reason === 'over seats') state.seats = 1
    if (reason === 'member') state.rows.get(member)![0].role = 'member'
    if (reason === 'admin resending owner') {
      state.rows.get(member)![0].role = 'admin'
      parent.role = 'owner'
    }
    const response = await manageChild(resendWorkspace)
    expect(response.status).toBe(
      reason === 'member' || reason === 'admin resending owner' ? 403 : 400
    )
    expect(state.rows.get(invitation)![0].expiresAt.getTime()).toBe(expiry.getTime())
    expect(state.rows.get(workspaceInvitation)![0].expiresAt.getTime()).toBe(expiry.getTime())
    expect(state.rows.get(invitation)).toHaveLength(1)
    expect(state.mail).not.toHaveBeenCalled()
  }
)

it('B2 disabled billing supports validation-only and organization member invitation callers', async () => {
  state.billingEnabled = false
  state.active = false
  const validation = await invite(
    new NextRequest('http://localhost/api/organizations/team/invitations?validate=true', {
      method: 'POST',
      body: JSON.stringify({ emails: ['guest@example.test'] }),
    }),
    { params: Promise.resolve({ id: 'team' }) }
  )
  expect(validation.status).toBe(200)
  expect(await validation.json()).toMatchObject({
    data: { canInviteAll: true, validEmails: ['guest@example.test'] },
  })
  expect(state.rows.get(invitation)).toEqual([])
  const response = await inviteMember(
    new NextRequest('http://localhost/api/organizations/team/members', {
      method: 'POST',
      body: JSON.stringify({ email: 'guest@example.test', role: 'member' }),
    }),
    { params: Promise.resolve({ id: 'team' }) }
  )
  expect(response.status).toBe(200)
  expect(state.rows.get(invitation)).toEqual([
    expect.objectContaining({ email: 'guest@example.test', role: 'member', status: 'pending' }),
  ])
})

const directGrant = (overrides = {}) =>
  grantWorkspace(
    new Request('http://localhost/api/workspaces/members', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'ws',
        organizationId: 'team',
        userEmail: 'guest@example.test',
        permission: 'write',
        ...overrides,
      }),
    })
  )
function delegateWorkspaceAdmin() {
  state.rows.get(member)![0].role = 'member'
  state.rows
    .get(permissions)!
    .push({ userId: 'owner', entityId: 'ws', entityType: 'workspace', permissionType: 'admin' })
}

it.each(['organization', 'workspace', 'workspace billing disabled'])(
  'R3/B4 %s grants an existing teammate without membership admission',
  async (surface) => {
    existingGuest()
    if (surface !== 'organization') delegateWorkspaceAdmin()
    state.active = state.billingEnabled = surface !== 'workspace billing disabled'
    const members = structuredClone(state.rows.get(member))
    const grant = () =>
      surface === 'organization' ? send() : directGrant({ userEmail: ' GUEST@example.test ' })
    const response = await grant()
    expect(response.status).toBe(200)
    if (surface === 'organization')
      expect(await response.json()).toMatchObject({
        data: {
          invitationsSent: 0,
          workspaceGrantedEmails: ['guest@example.test'],
          seatInfo: { seatsUsed: 2, maxSeats: 2, availableSeats: 0 },
        },
      })
    expect(state.lockEvents).toEqual(['organization', 'workspace'])
    expect(state.rows.get(member)).toEqual(members)
    expect(state.rows.get(invitation)).toEqual([])
    expect(state.rows.get(workspaceInvitation)).toEqual([])
    expect(state.rows.get(organizationMemberBillingLedger)).toEqual([])
    expect(state.rows.get(permissions)).toContainEqual(
      expect.objectContaining({ userId: 'guest', entityId: 'ws', permissionType: 'write' })
    )
    const { checkWorkspaceAccess } = await import('@/lib/permissions/utils')
    expect((await checkWorkspaceAccess('ws', 'guest')).canWrite).toBe(true)
    const { provisionDashboardLayoutForWorkspaceUserInTx } = await import(
      '@/lib/dashboard-layouts/operations'
    )
    expect(provisionDashboardLayoutForWorkspaceUserInTx).toHaveBeenCalledWith(expect.anything(), {
      workspaceId: 'ws',
      ownerUserId: 'guest',
    })
    expect((await grant()).status).toBe(surface === 'organization' ? 200 : 400)
    expect(state.rows.get(permissions)!.filter((row) => row.userId === 'guest')).toHaveLength(1)
  }
)

it.each([
  'actor revocation',
  'actor permission loss',
  'recipient removal',
  'transfer',
  'release',
  'no subscription',
])('B4 direct grant rejects current %s under the workspace lock', async (change) => {
  existingGuest()
  delegateWorkspaceAdmin()
  state.beforeAdmission = () => {
    if (change === 'actor revocation')
      state.rows.set(
        member,
        state.rows.get(member)!.filter((row) => row.userId !== 'owner')
      )
    if (change === 'actor permission loss') state.rows.get(permissions)![0].permissionType = 'read'
    if (change === 'recipient removal')
      state.rows.set(
        member,
        state.rows.get(member)!.filter((row) => row.userId !== 'guest')
      )
    if (change === 'transfer')
      state.rows.get(workspace)![0].billingOwnerOrganizationId = 'other-team'
    if (change === 'release') state.rows.get(workspace)![0].billingOwnerType = 'user'
    if (change === 'no subscription') state.active = false
  }
  const response = await directGrant()
  expect(response.status).toBe(
    change.startsWith('actor') ? 403 : change === 'no subscription' ? 400 : 409
  )
  expect(state.lockEvents).toEqual(['organization', 'workspace'])
  expect(state.rows.get(permissions)!.some((row) => row.userId === 'guest')).toBe(false)
  expect(state.rows.get(invitation)).toEqual([])
})

it.each(['existing account', 'new account'])(
  'B4 external recipient (%s) requires organization invitation authority',
  async (mode) => {
    delegateWorkspaceAdmin()
    if (mode === 'new account')
      state.rows.set(
        user,
        state.rows.get(user)!.filter((row) => row.id !== 'guest')
      )
    const response = await directGrant()
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'TEAM_INVITATION_REQUIRED' })
    expect((await send()).status).toBe(403)
    expect(state.rows.get(member)).toHaveLength(1)
    expect(state.rows.get(invitation)).toEqual([])
  }
)

it('B4 personal direct grants retain access without organization membership or paid subscription', async () => {
  Object.assign(state.rows.get(workspace)![0], {
    billingOwnerType: 'user',
    billingOwnerOrganizationId: null,
    ownerId: 'owner',
  })
  state.active = false
  expect((await directGrant({ organizationId: undefined })).status).toBe(200)
  expect(state.lockEvents).toEqual(['workspace'])
  expect(state.rows.get(member)).toHaveLength(1)
  expect(state.rows.get(permissions)).toEqual([
    expect.objectContaining({ userId: 'guest', entityId: 'ws', permissionType: 'write' }),
  ])
})

it('B4 rejects an obsolete selected team even when the actor administers the current workspace', async () => {
  existingGuest()
  expect((await directGrant({ organizationId: 'previous-team' })).status).toBe(409)
  expect(state.rows.get(permissions)).toEqual([])
})
