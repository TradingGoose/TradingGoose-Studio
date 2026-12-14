import { member, subscription, workspace } from '@tradinggoose/db'
import { and, eq, inArray, or } from 'drizzle-orm'
import { z } from 'zod'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { isOrganizationSubscription } from '@/lib/billing/tiers'
import {
  type OrganizationTransaction,
  withOrganizationAdmission,
} from '@/lib/organization/admission'
import { getWorkspacePermission } from '@/lib/permissions/utils'

type WorkspaceBillingOwnerRecord = Pick<
  typeof workspace.$inferSelect,
  'billingOwnerType' | 'billingOwnerUserId' | 'billingOwnerOrganizationId'
>

export const workspaceBillingOwnerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('user'),
    userId: z.string().trim().min(1, 'Billing owner user is required'),
  }),
  z.object({
    type: z.literal('organization'),
    organizationId: z.string().trim().min(1, 'Billing owner organization is required'),
  }),
])

type WorkspaceBillingOwnerInput = z.infer<typeof workspaceBillingOwnerSchema>

export class WorkspaceBillingOwnerUpdateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceBillingOwnerUpdateError'
  }
}

export type WorkspaceBillingOwner =
  | {
      type: 'user'
      userId: string
    }
  | {
      type: 'organization'
      organizationId: string
    }

export type WorkspacePermissionUpdate = {
  userId: string
  permissions: 'admin' | 'write' | 'read'
}

export function serializeWorkspaceBillingOwner(
  record: WorkspaceBillingOwnerRecord
): WorkspaceBillingOwner {
  if (record.billingOwnerType === 'organization') {
    if (!record.billingOwnerOrganizationId) {
      throw new Error('Workspace billing owner is missing organizationId')
    }

    return {
      type: 'organization',
      organizationId: record.billingOwnerOrganizationId,
    }
  }

  if (!record.billingOwnerUserId) {
    throw new Error('Workspace billing owner is missing userId')
  }

  return {
    type: 'user',
    userId: record.billingOwnerUserId,
  }
}

export function toWorkspaceApiRecord<T extends WorkspaceBillingOwnerRecord>(
  record: T
): Omit<T, keyof WorkspaceBillingOwnerRecord> & { billingOwner: WorkspaceBillingOwner } {
  const {
    billingOwnerType: _billingOwnerType,
    billingOwnerUserId: _billingOwnerUserId,
    billingOwnerOrganizationId: _billingOwnerOrganizationId,
    ...rest
  } = record

  return {
    ...rest,
    billingOwner: serializeWorkspaceBillingOwner(record),
  }
}

async function hasOrganizationBilledWorkspaces(
  organizationId: string,
  tx: OrganizationTransaction
): Promise<boolean> {
  const rows = await tx
    .select({ id: workspace.id })
    .from(workspace)
    .where(
      and(
        eq(workspace.billingOwnerType, 'organization'),
        eq(workspace.billingOwnerOrganizationId, organizationId)
      )
    )
    .limit(1)

  return rows.length > 0
}

async function hasBlockingOrganizationSubscription(
  organizationId: string,
  tx: OrganizationTransaction
): Promise<boolean> {
  const rows = await tx
    .select({ id: subscription.id })
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, 'organization'),
        eq(subscription.referenceId, organizationId),
        or(
          eq(subscription.status, 'active'),
          eq(subscription.status, 'trialing'),
          eq(subscription.cancelAtPeriodEnd, true)
        )
      )
    )
    .limit(1)

  return rows.length > 0
}

export async function assertOrganizationCanBeDeleted(
  organizationId: string,
  tx: OrganizationTransaction
): Promise<void> {
  if (await hasOrganizationBilledWorkspaces(organizationId, tx)) {
    throw new Error('Cannot delete an organization while workspaces are billed to it')
  }

  if (await hasBlockingOrganizationSubscription(organizationId, tx)) {
    throw new Error('Cannot delete an organization while it still has a billing subscription')
  }
}

export function assertWorkspaceBillingOwnerRetainsAdminAccess(args: {
  billingOwnerType: 'user' | 'organization'
  billingOwnerUserId: string | null
  updates: WorkspacePermissionUpdate[]
}): void {
  if (args.billingOwnerType !== 'user') {
    return
  }

  if (!args.billingOwnerUserId) {
    throw new Error('Workspace billing owner is missing userId')
  }

  const billingOwnerUpdate = args.updates.find(
    (update) => update.userId === args.billingOwnerUserId
  )

  if (billingOwnerUpdate && billingOwnerUpdate.permissions !== 'admin') {
    throw new Error('Workspace billing owner must retain admin permissions')
  }
}

export function assertWorkspaceBillingOwnerCanBeRemoved(args: {
  billingOwnerType: 'user' | 'organization'
  billingOwnerUserId: string | null
  userId: string
}): void {
  if (args.billingOwnerType !== 'user') {
    return
  }

  if (!args.billingOwnerUserId) {
    throw new Error('Workspace billing owner is missing userId')
  }

  if (args.billingOwnerUserId === args.userId) {
    throw new Error('Cannot remove the workspace billing owner. Please reassign billing first.')
  }
}

export async function updateWorkspaceBillingOwner(args: {
  actingUserId: string
  workspaceId: string
  workspaceOwnerId: string
  sourceOrganizationId: string | null
  billingOwner: WorkspaceBillingOwnerInput
  updates?: { name?: string; allowPersonalApiKeys?: boolean }
}) {
  const { actingUserId, workspaceId, workspaceOwnerId, sourceOrganizationId, billingOwner } = args
  if (
    sourceOrganizationId &&
    (billingOwner.type !== 'user' || billingOwner.userId !== workspaceOwnerId)
  )
    throw new WorkspaceBillingOwnerUpdateError(
      'Only team admins can release a workspace to its original owner'
    )

  const organizationId =
    billingOwner.type === 'organization' ? billingOwner.organizationId : sourceOrganizationId
  return withOrganizationAdmission({ organizationId: organizationId ?? undefined }, async (tx) => {
    const requireTeamAccess = async () => {
      if (!organizationId) return
      const members = await tx
        .select({ userId: member.userId, role: member.role })
        .from(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            inArray(member.userId, [actingUserId, workspaceOwnerId])
          )
        )
      const actor = members.find((row) => row.userId === actingUserId)
      if (!actor || !['owner', 'admin'].includes(actor.role))
        throw new WorkspaceBillingOwnerUpdateError('Team owner or admin access required')
      if (
        billingOwner.type === 'organization' &&
        !members.some((row) => row.userId === workspaceOwnerId)
      )
        throw new WorkspaceBillingOwnerUpdateError(
          'Workspace owner must belong to the billing organization'
        )
    }
    const mutate = async () => {
      const [current] = await tx
        .select()
        .from(workspace)
        .where(eq(workspace.id, workspaceId))
        .for('update')
      if (
        !current ||
        current.ownerId !== workspaceOwnerId ||
        current.billingOwnerOrganizationId !== sourceOrganizationId
      )
        throw new WorkspaceBillingOwnerUpdateError(
          'Workspace ownership changed; retry the operation'
        )
      await requireTeamAccess()
      if (
        !sourceOrganizationId &&
        (await getWorkspacePermission(current, actingUserId, tx)) !== 'admin'
      )
        throw new WorkspaceBillingOwnerUpdateError('Workspace admin access required')
      if (billingOwner.type === 'organization') {
        if (
          !isOrganizationSubscription(
            await getOrganizationSubscription(billingOwner.organizationId, tx)
          )
        )
          throw new WorkspaceBillingOwnerUpdateError(
            'Organization must have an active organization billing tier before workspaces can bill to it'
          )
      } else if (
        !sourceOrganizationId &&
        (await getWorkspacePermission(current, billingOwner.userId, tx)) !== 'admin'
      ) {
        throw new WorkspaceBillingOwnerUpdateError(
          'Workspace billing owner user must have admin access'
        )
      }

      const [updated] = await tx
        .update(workspace)
        .set({
          ...args.updates,
          billingOwnerType: billingOwner.type,
          billingOwnerUserId: billingOwner.type === 'user' ? billingOwner.userId : null,
          billingOwnerOrganizationId:
            billingOwner.type === 'organization' ? billingOwner.organizationId : null,
          updatedAt: new Date(),
        })
        .where(eq(workspace.id, workspaceId))
        .returning()
      return updated
    }
    if (!organizationId) return mutate()
    await requireTeamAccess()
    const { runYjsDrainFencedTransaction } = await import('@/lib/yjs/server/snapshot-bridge')
    return runYjsDrainFencedTransaction({ workspaceIds: [workspaceId] }, mutate, tx)
  })
}
