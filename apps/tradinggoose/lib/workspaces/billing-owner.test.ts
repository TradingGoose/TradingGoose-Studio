import { member, workspace } from '@tradinggoose/db/schema'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertOrganizationCanBeDeleted,
  assertWorkspaceBillingOwnerCanBeRemoved,
  assertWorkspaceBillingOwnerRetainsAdminAccess,
  updateWorkspaceBillingOwner,
} from './billing-owner'

const f = vi.hoisted(() => ({
  row: {} as any,
  reads: 0,
  hold: Promise.resolve(),
  role: 'owner',
  active: true,
  enabled: true,
  fail: false,
  balances: { A: 40, team: 0 } as Record<string, number>,
  limits: { A: 10, team: 100 } as Record<string, number>,
  events: [] as string[],
  chain: Promise.resolve(),
  tx: {} as any,
  guardRows: [] as any[][],
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  db: { select: () => f.tx.select() },
}))
vi.mock('@/lib/permissions/utils', () => ({
  getWorkspaceById: async () => {
    const row = { ...f.row }
    f.reads++
    await f.hold
    return row
  },
}))
vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: async (store: unknown) => {
    expect(store).toBe(f.tx)
    return { billingEnabled: f.enabled }
  },
}))
vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: async () =>
    f.active ? { tier: { ownerType: 'organization' } } : null,
}))
vi.mock('@/lib/billing/tiers', () => ({
  isOrganizationSubscription: (sub: any) => sub?.tier.ownerType === 'organization',
}))
vi.mock('@/lib/organization/admission', () => ({
  withOrganizationAdmission: async (_target: any, write: any) => {
    const previous = f.chain
    let release!: () => void
    f.chain = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    f.events.push('organization')
    const row = { ...f.row }
    const balances = { ...f.balances }
    try {
      return await write(f.tx)
    } catch (error) {
      f.row = row
      f.balances = balances
      throw error
    } finally {
      release()
    }
  },
}))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  runYjsDrainFencedTransaction: async (_target: any, write: any, tx: any) => {
    expect(tx).toBe(f.tx)
    f.events.push('fence-drain')
    return write(tx)
  },
}))
vi.mock('@/lib/workspaces/access-revocation', () => ({
  revokeWorkspaceExecutions: async () => {
    f.events.push('revoke')
    return []
  },
  drainRevokedExecutions: vi.fn(),
}))
vi.mock('@/lib/billing/storage/tracking', () => {
  const key = (owner: any) => owner.userId ?? owner.organizationId
  return {
    lockStorageAccounts: async (_tx: any, owners: any[]) => {
      f.events.push(`accounts:${owners.map(key).sort().join(',')}`)
    },
    getAccountStorageBytes: async (_tx: any, owner: any) =>
      key(owner) === (f.row.billingOwnerUserId ?? f.row.billingOwnerOrganizationId) ? 40 : 0,
    getStorageUsage: async (owner: any) => f.balances[key(owner)],
    getStorageLimit: async (owner: any) => f.limits[key(owner)],
    changeStorageUsage: async (_tx: any, owner: any, bytes: number) => {
      if (f.fail) throw new Error('counter write failed')
      f.balances[key(owner)] += bytes
    },
  }
})

beforeEach(() => {
  f.row = {
    id: 'ws',
    ownerId: 'A',
    billingOwnerType: 'user',
    billingOwnerUserId: 'A',
    billingOwnerOrganizationId: null,
  }
  f.reads = 0
  f.hold = Promise.resolve()
  f.role = 'owner'
  f.active = true
  f.enabled = true
  f.fail = false
  f.balances = { A: 40, team: 0 }
  f.limits = { A: 10, team: 100 }
  f.events = []
  f.guardRows = []
  f.chain = Promise.resolve()
  f.tx = {
    select: () => {
      let table: unknown
      const query: any = {
        from: (value: unknown) => {
          table = value
          return query
        },
        where: () => query,
        limit: () => query,
        for: () => {
          f.events.push('workspace')
          return query
        },
        then: (resolve: any) =>
          Promise.resolve(
            f.guardRows.length
              ? f.guardRows.shift()
              : table === workspace
                ? [{ ...f.row }]
                : table === member
                  ? f.role
                    ? [{ role: f.role }]
                    : []
                  : []
          ).then(resolve),
      }
      return query
    },
    update: () => ({
      set: (values: any) => ({
        where: () => ({
          returning: async () => {
            Object.assign(f.row, values)
            return [{ ...f.row }]
          },
        }),
      }),
    }),
    delete: () => ({
      where: async () => {
        f.events.push('clear-grants')
      },
    }),
  }
})
const move = (actingUserId = 'A') =>
  updateWorkspaceBillingOwner({
    actingUserId,
    workspaceId: 'ws',
    billingOwner: { type: 'organization', organizationId: 'team' },
  })
const release = (actingUserId = 'B') =>
  updateWorkspaceBillingOwner({
    actingUserId,
    workspaceId: 'ws',
    sourceOrganizationId: 'team',
    billingOwner: { type: 'user', userId: 'A' },
  })

describe('A13–A15 shared workspace transfer', () => {
  it('imports only an actual owner personal workspace and moves counters with its reference', async () => {
    await move()
    expect(f.row).toMatchObject({
      billingOwnerType: 'organization',
      billingOwnerUserId: null,
      billingOwnerOrganizationId: 'team',
      ownerId: 'A',
    })
    expect(f.balances).toEqual({ A: 0, team: 40 })
    expect(f.events).toEqual([
      'organization',
      'fence-drain',
      'workspace',
      'accounts:A,team',
      'revoke',
    ])
  })
  it.each(['other-owner', 'member', 'inactive', 'team-source'])(
    'rejects %s without changing reference or counters',
    async (reason) => {
      if (reason === 'member') f.role = 'member'
      if (reason === 'inactive') f.active = false
      if (reason === 'team-source')
        Object.assign(f.row, {
          billingOwnerType: 'organization',
          billingOwnerUserId: null,
          billingOwnerOrganizationId: 'other',
        })
      const before = { ...f.row }
      await expect(move(reason === 'other-owner' ? 'B' : 'A')).rejects.toThrow()
      expect(f.row).toEqual(before)
      expect(f.balances).toEqual({ A: 40, team: 0 })
    }
  )
  it('rolls back ownership and counters when destination capacity or counter persistence fails', async () => {
    f.limits.team = 20
    await expect(move()).rejects.toThrow('storage limit')
    expect(f.row.billingOwnerType).toBe('user')
    expect(f.balances).toEqual({ A: 40, team: 0 })
    f.limits.team = 100
    f.fail = true
    await expect(move()).rejects.toThrow('counter write failed')
    expect(f.row.billingOwnerType).toBe('user')
    expect(f.balances).toEqual({ A: 40, team: 0 })
  })
  it('releases to the retained owner despite inactive team and exceeded personal quota, once', async () => {
    await move()
    f.active = false
    await release()
    expect(f.row).toMatchObject({ billingOwnerType: 'user', billingOwnerUserId: 'A', ownerId: 'A' })
    expect(f.balances).toEqual({ A: 40, team: 0 })
    expect(f.events).toContain('clear-grants')
    await expect(release()).rejects.toThrow('owner access required')
    expect(f.balances).toEqual({ A: 40, team: 0 })
  })
  it('does not double-move on a same destination repeat or a concurrent changed-source retry', async () => {
    let start!: () => void
    f.hold = new Promise<void>((resolve) => {
      start = resolve
    })
    const first = move()
    await vi.waitFor(() => expect(f.reads).toBe(1))
    const competing = move()
    await vi.waitFor(() => expect(f.reads).toBe(2))
    const rejected = expect(competing).rejects.toThrow('ownership changed')
    start()
    await Promise.all([first, rejected])
    await move()
    expect(f.balances).toEqual({ A: 0, team: 40 })
  })
  it('rejects arbitrary personal recipients and mismatched source organizations', async () => {
    await move()
    await expect(
      updateWorkspaceBillingOwner({
        actingUserId: 'B',
        workspaceId: 'ws',
        billingOwner: { type: 'user', userId: 'B' },
      })
    ).rejects.toThrow('retained owner')
    await expect(
      updateWorkspaceBillingOwner({
        actingUserId: 'B',
        workspaceId: 'ws',
        sourceOrganizationId: 'other',
        billingOwner: { type: 'user', userId: 'A' },
      })
    ).rejects.toThrow('does not belong')
  })
  it('preserves billing-disabled transfer behavior without counter writes', async () => {
    f.enabled = false
    f.active = false
    await move()
    await release()
    expect(f.events.some((event) => event.startsWith('accounts:'))).toBe(false)
  })
})

it('A7 keeps organization deletion guards for assigned workspaces and active subscriptions', async () => {
  f.guardRows = [[{ id: 'ws' }]]
  await expect(assertOrganizationCanBeDeleted('team', f.tx)).rejects.toThrow('workspaces')
  f.guardRows = [[], [{ id: 'sub' }]]
  await expect(assertOrganizationCanBeDeleted('team', f.tx)).rejects.toThrow('subscription')
})
it('preserves personal billing owner permission and removal guards', () => {
  expect(() =>
    assertWorkspaceBillingOwnerRetainsAdminAccess({
      billingOwnerType: 'user',
      billingOwnerUserId: 'A',
      updates: [{ userId: 'A', permissions: 'read' }],
    })
  ).toThrow('retain admin')
  expect(() =>
    assertWorkspaceBillingOwnerCanBeRemoved({
      billingOwnerType: 'user',
      billingOwnerUserId: 'A',
      userId: 'A',
    })
  ).toThrow('Cannot remove')
})
