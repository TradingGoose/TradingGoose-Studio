import { member, organization, permissions, subscription, workspace } from '@tradinggoose/db'
import { and, eq, or } from 'drizzle-orm'
import { z } from 'zod'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getBillingGateState } from '@/lib/billing/settings'
import {
  changeStorageUsage,
  getAccountStorageBytes,
  getStorageLimit,
  getStorageUsage,
  lockStorageAccounts,
} from '@/lib/billing/storage/tracking'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { isOrganizationSubscription } from '@/lib/billing/tiers'
import {
  type OrganizationTransaction,
  withOrganizationAdmission,
} from '@/lib/organization/admission'
import { getWorkspaceById } from '@/lib/permissions/utils'

type WorkspaceBillingOwnerColumns = Pick<
  typeof workspace.$inferInsert,
  'billingOwnerType' | 'billingOwnerUserId' | 'billingOwnerOrganizationId'
>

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

async function hasUnresolvedOrganizationBilling(
  organizationId: string,
  tx: OrganizationTransaction
): Promise<boolean> {
  const [team] = await tx
    .select({ stripeCustomerId: organization.stripeCustomerId })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1)
  if (!team?.stripeCustomerId) return false

  // Native Checkout rows default to user until the completion callback initializes them.
  const records = await tx
    .select({ id: subscription.id, stripeSubscriptionId: subscription.stripeSubscriptionId })
    .from(subscription)
    .where(eq(subscription.referenceId, organizationId))
  const nativeIds = new Set(records.map((row) => row.id))
  const stripeIds = new Set(
    records.flatMap((row) => (row.stripeSubscriptionId ? [row.stripeSubscriptionId] : []))
  )
  const stripe = requireStripeClient()
  for await (const session of stripe.checkout.sessions.list({
    customer: team.stripeCustomerId,
    limit: 100,
  })) {
    if (
      session.mode !== 'subscription' ||
      session.metadata?.referenceId !== organizationId ||
      !nativeIds.has(session.metadata?.subscriptionId ?? '')
    )
      continue
    if (session.status === 'expired') continue
    if (session.status !== 'complete' || !session.subscription) return true
    stripeIds.add(
      typeof session.subscription === 'string' ? session.subscription : session.subscription.id
    )
  }
  for (const id of stripeIds) {
    const remote = await stripe.subscriptions.retrieve(id)
    const customerId = typeof remote.customer === 'string' ? remote.customer : remote.customer.id
    if (
      customerId !== team.stripeCustomerId ||
      !['canceled', 'incomplete_expired'].includes(remote.status)
    )
      return true
  }
  // Native outside-Checkout subscriptions can precede their first webhook and local row.
  for await (const remote of stripe.subscriptions.list({
    customer: team.stripeCustomerId,
    status: 'all',
    limit: 100,
  })) {
    if (!['canceled', 'incomplete_expired'].includes(remote.status)) return true
  }
  return false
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
  let unresolved: boolean
  try {
    unresolved = await hasUnresolvedOrganizationBilling(organizationId, tx)
  } catch {
    throw new Error('Cannot verify organization billing; try deleting again later')
  }
  if (unresolved)
    throw new Error(
      'Cannot delete an organization while Checkout or subscription payment is unresolved'
    )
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
  billingOwner: WorkspaceBillingOwnerInput
  sourceOrganizationId?: string
  updates?: { name?: string; allowPersonalApiKeys?: boolean }
}) {
  const { drainRevokedExecutions, revokeWorkspaceExecutions } = await import(
    '@/lib/workspaces/access-revocation'
  )
  const { runYjsDrainFencedTransaction } = await import('@/lib/yjs/server/snapshot-bridge')
  const initial = await getWorkspaceById(args.workspaceId)
  if (!initial) throw new WorkspaceBillingOwnerUpdateError('Workspace not found')
  const organizationId =
    args.billingOwner.type === 'organization'
      ? args.billingOwner.organizationId
      : (args.sourceOrganizationId ?? initial.billingOwnerOrganizationId)
  const result = await withOrganizationAdmission(
    { organizationId: organizationId ?? undefined },
    async (tx) =>
      runYjsDrainFencedTransaction(
        { workspaceIds: [args.workspaceId] },
        async () => {
          const [row] = await tx
            .select()
            .from(workspace)
            .where(eq(workspace.id, args.workspaceId))
            .for('update')
          if (!row) throw new WorkspaceBillingOwnerUpdateError('Workspace not found')
          if (
            row.billingOwnerType !== initial.billingOwnerType ||
            row.billingOwnerOrganizationId !== initial.billingOwnerOrganizationId ||
            row.billingOwnerUserId !== initial.billingOwnerUserId
          )
            throw new WorkspaceBillingOwnerUpdateError(
              'Workspace ownership changed; retry the operation'
            )
          const source = serializeWorkspaceBillingOwner(row)
          const destination = args.billingOwner
          if (organizationId) {
            const [membership] = await tx
              .select({ role: member.role })
              .from(member)
              .where(
                and(eq(member.organizationId, organizationId), eq(member.userId, args.actingUserId))
              )
              .limit(1)
            if (!membership || !['owner', 'admin'].includes(membership.role))
              throw new WorkspaceBillingOwnerUpdateError('Team owner or admin access required')
          }
          const sameOwner =
            source.type === destination.type &&
            (source.type === 'organization'
              ? source.organizationId === (destination as { organizationId: string }).organizationId
              : source.userId === (destination as { userId: string }).userId)
          if (destination.type === 'organization') {
            if (!sameOwner && (source.type !== 'user' || row.ownerId !== args.actingUserId))
              throw new WorkspaceBillingOwnerUpdateError(
                'Only your own personal workspace can be moved into a team'
              )
            if (
              !sameOwner &&
              (await getBillingGateState(tx)).billingEnabled &&
              !isOrganizationSubscription(
                await getOrganizationSubscription(destination.organizationId, tx)
              )
            )
              throw new WorkspaceBillingOwnerUpdateError('Team must have an active subscription')
          } else {
            if (destination.userId !== row.ownerId)
              throw new WorkspaceBillingOwnerUpdateError(
                'Workspace can only return to its retained owner'
              )
            if (source.type === 'user' && args.actingUserId !== row.ownerId)
              throw new WorkspaceBillingOwnerUpdateError('Workspace owner access required')
            if (
              source.type === 'organization' &&
              args.sourceOrganizationId &&
              source.organizationId !== args.sourceOrganizationId
            )
              throw new WorkspaceBillingOwnerUpdateError('Workspace does not belong to this team')
          }
          const accountForStorage = !sameOwner && (await getBillingGateState(tx)).billingEnabled
          let sourceBytes = 0
          let destinationBytes = 0
          if (accountForStorage) {
            await lockStorageAccounts(tx, [source, destination])
            sourceBytes = await getAccountStorageBytes(tx, source)
            destinationBytes = await getAccountStorageBytes(tx, destination)
          }
          const columns: WorkspaceBillingOwnerColumns =
            destination.type === 'organization'
              ? {
                  billingOwnerType: 'organization',
                  billingOwnerOrganizationId: destination.organizationId,
                  billingOwnerUserId: null,
                }
              : {
                  billingOwnerType: 'user',
                  billingOwnerOrganizationId: null,
                  billingOwnerUserId: destination.userId,
                }
          const [updated] = await tx
            .update(workspace)
            .set({ ...args.updates, ...columns, updatedAt: new Date() })
            .where(eq(workspace.id, row.id))
            .returning()
          if (accountForStorage) {
            const sourceDelta = (await getAccountStorageBytes(tx, source)) - sourceBytes
            const destinationDelta =
              (await getAccountStorageBytes(tx, destination)) - destinationBytes
            if (
              destination.type === 'organization' &&
              (await getStorageUsage(destination, tx)) + destinationDelta >
                (await getStorageLimit(destination, tx))
            )
              throw new WorkspaceBillingOwnerUpdateError('Team storage limit exceeded')
            await changeStorageUsage(tx, source, sourceDelta)
            await changeStorageUsage(tx, destination, destinationDelta)
          }
          if (!sameOwner && destination.type === 'user')
            await tx
              .delete(permissions)
              .where(and(eq(permissions.entityType, 'workspace'), eq(permissions.entityId, row.id)))
          const revoked = sameOwner ? [] : await revokeWorkspaceExecutions(tx, [row.id])
          return { workspace: updated, revoked }
        },
        tx
      )
  )
  await drainRevokedExecutions(result.revoked)
  return result.workspace
}
