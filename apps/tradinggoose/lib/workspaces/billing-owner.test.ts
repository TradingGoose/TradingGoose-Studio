import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrganizationTransaction } from '@/lib/organization/admission'
import {
  assertOrganizationCanBeDeleted,
  assertWorkspaceBillingOwnerCanBeRemoved,
  assertWorkspaceBillingOwnerRetainsAdminAccess,
  updateWorkspaceBillingOwner,
} from './billing-owner'

const f = vi.hoisted(() => ({
  organization: vi.fn(),
  subscription: vi.fn(),
  drain: vi.fn(),
  access: vi.fn(),
}))
vi.mock('@/lib/organization/admission', () => ({ withOrganizationAdmission: f.organization }))
vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({ runYjsDrainFencedTransaction: f.drain }))
vi.mock('@/lib/billing/core/billing', () => ({ getOrganizationSubscription: f.subscription }))
vi.mock('@/lib/billing/tiers', () => ({ isOrganizationSubscription: (row: unknown) => !!row }))
vi.mock('@/lib/permissions/utils', () => ({ getWorkspacePermission: f.access }))

describe('workspace billing owner helpers', () => {
  const results: unknown[][] = []
  const initial = {
    id: 'ws',
    ownerId: 'owner',
    billingOwnerType: 'user',
    billingOwnerUserId: 'owner',
    billingOwnerOrganizationId: null,
  }
  const team = [{ role: 'admin' }]
  const tx = {
    select: () => ({
      from: () => ({
        where: () => {
          const rows = results.shift() ?? []
          return Object.assign([...rows], {
            limit: () => rows,
            for: () => rows,
            orderBy: () => ({ for: () => rows }),
          })
        },
      }),
    }),
    update: vi.fn(() => ({
      set: (values: object) => ({ where: () => ({ returning: () => [values] }) }),
    })),
  }
  beforeEach(() => {
    vi.clearAllMocks()
    results.length = 0
    f.organization.mockImplementation((_target, write) => write(tx))
    f.drain.mockImplementation((_target, write, store) => {
      expect(store).toBe(tx)
      return write(tx)
    })
    f.access.mockReset().mockResolvedValue('admin')
    f.subscription.mockReset().mockResolvedValue({ id: 'subscription' })
  })
  const identity = {
    actingUserId: 'actor',
    workspaceId: 'ws',
    workspaceOwnerId: 'owner',
    sourceOrganizationId: null,
  }
  const changeUser = (userId: string, sourceOrganizationId: string | null = null) =>
    updateWorkspaceBillingOwner({
      ...identity,
      sourceOrganizationId,
      billingOwner: { type: 'user', userId },
    })
  const transfer = () =>
    updateWorkspaceBillingOwner({
      ...identity,
      actingUserId: initial.ownerId,
      billingOwner: { type: 'organization', organizationId: 'team' },
      updates: { name: 'Shared', allowPersonalApiKeys: false },
    })

  it('requires workspace admin access for both personal billing actors', async () => {
    results.push([initial], [initial])
    await expect(changeUser('other')).resolves.toMatchObject({
      billingOwnerType: 'user',
      billingOwnerUserId: 'other',
      billingOwnerOrganizationId: null,
    })
    expect(f.access).toHaveBeenLastCalledWith(initial, 'other', tx)
    f.access.mockResolvedValueOnce('admin').mockResolvedValueOnce('read')
    await expect(changeUser('other')).rejects.toThrow(
      'Workspace billing owner user must have admin access'
    )
    expect(f.drain).not.toHaveBeenCalled()
  })

  it('fences assignment and writes edits together on the admission connection', async () => {
    results.push(team, [initial], team)
    await expect(transfer()).resolves.toMatchObject({
      billingOwnerType: 'organization',
      billingOwnerUserId: null,
      billingOwnerOrganizationId: 'team',
      name: 'Shared',
      allowPersonalApiKeys: false,
    })
    expect(f.drain).toHaveBeenCalledExactlyOnceWith(
      { workspaceIds: ['ws'] },
      expect.any(Function),
      tx
    )
    expect(f.subscription).toHaveBeenCalledExactlyOnceWith('team', tx)
    expect(f.access).not.toHaveBeenCalled()
  })

  it('rejects a missing or lost team role, stale ownership and inactive tier', async () => {
    results.push(
      [],
      team,
      [initial],
      [{ role: 'member' }],
      team,
      [{ ...initial, ownerId: 'other' }],
      team,
      [initial],
      team
    )
    await expect(transfer()).rejects.toThrow('Team owner or admin')
    await expect(transfer()).rejects.toThrow('Team owner or admin')
    await expect(transfer()).rejects.toThrow('Workspace ownership changed')
    f.subscription.mockResolvedValueOnce(null)
    await expect(transfer()).rejects.toThrow(
      'Organization must have an active organization billing tier'
    )
    expect(tx.update).not.toHaveBeenCalled()
  })

  it('only allows a team admin to release to the original owner', async () => {
    await expect(changeUser('owner', 'team')).rejects.toThrow('Team owner or admin')
    await expect(changeUser('other', 'team')).rejects.toThrow('original owner')
    expect(f.drain).not.toHaveBeenCalled()
    expect(tx.update).not.toHaveBeenCalled()
  })

  it('blocks deleting an organization while workspaces are still billed to it', async () => {
    results.push([{ id: 'workspace-1' }])

    await expect(
      assertOrganizationCanBeDeleted('org-1', tx as unknown as OrganizationTransaction)
    ).rejects.toThrow('Cannot delete an organization while workspaces are billed to it')
  })

  it('blocks deleting an organization while it still has a billing subscription', async () => {
    results.push([])
    results.push([{ id: 'team' }], [{ referenceType: 'organization', status: 'active' }])

    await expect(
      assertOrganizationCanBeDeleted('org-1', tx as unknown as OrganizationTransaction)
    ).rejects.toThrow('Cannot delete an organization while it still has a billing subscription')
  })

  it('blocks downgrading the workspace billing owner away from admin', async () => {
    expect(() =>
      assertWorkspaceBillingOwnerRetainsAdminAccess({
        billingOwnerType: 'user',
        billingOwnerUserId: 'user-2',
        updates: [{ userId: 'user-2', permissions: 'write' }],
      })
    ).toThrow('Workspace billing owner must retain admin permissions')
  })

  it('blocks removing the workspace billing owner from the workspace', async () => {
    expect(() =>
      assertWorkspaceBillingOwnerCanBeRemoved({
        billingOwnerType: 'user',
        billingOwnerUserId: 'user-2',
        userId: 'user-2',
      })
    ).toThrow('Cannot remove the workspace billing owner. Please reassign billing first.')
  })
})
