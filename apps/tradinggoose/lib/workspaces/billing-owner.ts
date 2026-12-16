import {
  idempotencyKey,
  member,
  organization,
  pendingExecution,
  subscription,
  workflowExecutionLogs,
  workspace,
} from '@tradinggoose/db'
import { and, eq, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { isOrganizationSubscription } from '@/lib/billing/tiers'
import type { UsageMetadata } from '@/lib/billing/usage-accrual'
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

export type WorkspaceBillingOwner = z.infer<typeof workspaceBillingOwnerSchema>

export class WorkspaceBillingOwnerUpdateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkspaceBillingOwnerUpdateError'
  }
}

export type WorkspacePermissionUpdate = {
  userId: string
  permissions: 'admin' | 'write' | 'read'
}

export function serializeWorkspaceBillingOwner(
  record: WorkspaceBillingOwnerRecord
): WorkspaceBillingOwner {
  if (record.billingOwnerType === 'organization') {
    if (!record.billingOwnerOrganizationId)
      throw new Error('Workspace billing owner is missing organizationId')
    return { type: 'organization', organizationId: record.billingOwnerOrganizationId }
  }
  if (!record.billingOwnerUserId) throw new Error('Workspace billing owner is missing userId')
  return { type: 'user', userId: record.billingOwnerUserId }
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

  return { ...rest, billingOwner: serializeWorkspaceBillingOwner(record) }
}

async function hasUnresolvedOrganizationBilling(
  organizationId: string,
  customer: string,
  nativeIds: Set<string>,
  stripeIds: Set<string>
): Promise<boolean> {
  const stripe = requireStripeClient()
  const page = { customer, limit: 100 }
  for await (const session of stripe.checkout.sessions.list(page)) {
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
    if (customerId !== customer || !['canceled', 'incomplete_expired'].includes(remote.status))
      return true
  }
  // Native outside-Checkout subscriptions can precede their first webhook and local row.
  for await (const remote of stripe.subscriptions.list({ ...page, status: 'all' })) {
    if (!['canceled', 'incomplete_expired'].includes(remote.status)) return true
  }
  for await (const invoice of stripe.invoices.list(page)) {
    if (
      invoice.status === 'open' ||
      invoice.status === 'uncollectible' ||
      (invoice.status === 'draft' && invoice.metadata?.settlementKey)
    )
      return true
  }
  return false
}

export async function assertOrganizationCanBeDeleted(
  organizationId: string,
  tx: OrganizationTransaction
): Promise<void> {
  const [billedWorkspace] = await tx
    .select({ id: workspace.id })
    .from(workspace)
    .where(
      and(
        eq(workspace.billingOwnerType, 'organization'),
        eq(workspace.billingOwnerOrganizationId, organizationId)
      )
    )
    .limit(1)
  if (billedWorkspace) {
    throw new Error('Cannot delete an organization while workspaces are billed to it')
  }

  // Use cancellation's account-before-subscription order, including pending native Checkout rows.
  const [team] = await tx
    .select({ stripeCustomerId: organization.stripeCustomerId })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .for('no key update')
  const records = await tx
    .select({
      id: subscription.id,
      stripeCustomerId: subscription.stripeCustomerId,
      stripeSubscriptionId: subscription.stripeSubscriptionId,
      referenceType: subscription.referenceType,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      metadata: subscription.metadata,
    })
    .from(subscription)
    .where(eq(subscription.referenceId, organizationId))
    .orderBy(subscription.id)
    .for('update')
  if (
    records.some(
      (row) =>
        row.referenceType === 'organization' &&
        (row.status === 'active' || row.status === 'trialing' || row.cancelAtPeriodEnd)
    )
  ) {
    throw new Error('Cannot delete an organization while it still has a billing subscription')
  }
  const [pending] = await tx
    .select({ id: pendingExecution.id })
    .from(pendingExecution)
    .where(
      sql`${pendingExecution.payload}->'billingContext'->'billingOwner'->>'organizationId' = ${organizationId}`
    )
    .limit(1)
  const logs = await tx
    .select({
      endedAt: workflowExecutionLogs.endedAt,
      executionData: workflowExecutionLogs.executionData,
    })
    .from(workflowExecutionLogs)
    .where(
      sql`${workflowExecutionLogs.executionData}->'billing'->'context'->'billingOwner'->>'organizationId' = ${organizationId}`
    )
  const { hasUnsettledWorkflowUsage } = await import('@/lib/logs/execution/logging-factory')
  const { unaccountedUsage, usagePeriodKey } = await import('@/lib/billing/usage-accrual')
  // Check ownership before measurements so a finishing request cannot fall between reads.
  const { hasLiveCopilotUsage } = await import('@/lib/copilot/agent/receipts')
  const liveCopilot = await hasLiveCopilotUsage(organizationId, tx)
  const { activeFunctions, liveFunctionAdmission } = await import(
    '@/lib/execution/pending-execution'
  )
  const payer = sql`${idempotencyKey.result}->'billingContext'->'billingOwner'->>'organizationId' = ${organizationId}`
  // One snapshot sees the Function admission or its replacement measurement.
  const [pendingCharge] = await tx
    .select({ key: idempotencyKey.key })
    .from(idempotencyKey)
    .where(
      and(
        payer,
        or(
          liveFunctionAdmission(),
          unaccountedUsage(),
          sql`${idempotencyKey.namespace} = 'function-execution' and ${idempotencyKey.result}->>'settled' = 'false'`
        )
      )
    )
    .limit(1)
  if (
    pending ||
    liveCopilot ||
    pendingCharge ||
    [...activeFunctions.values()].includes(organizationId) ||
    logs.some(hasUnsettledWorkflowUsage) ||
    records.some((row) => {
      const { usageSubscription, usageSettlements = {} } = (row.metadata ?? {}) as UsageMetadata
      // Native cancellation can commit before Studio captures the current balance.
      return (
        (usageSubscription?.stripeSubscriptionId &&
          !usageSettlements[usagePeriodKey(usageSubscription)]?.settled) ||
        Object.values(usageSettlements).some((receipt) => !receipt.settled)
      )
    })
  )
    throw new Error('Cannot delete an organization with unfinished work or charges')

  // Native recovery can replace the Customer and reuse a row with retained periods.
  const nativeIds = new Set(records.map((row) => row.id))
  const customers = new Map<string, Set<string>>()
  if (team?.stripeCustomerId) customers.set(team.stripeCustomerId, new Set())
  for (const row of records) {
    const { usageSettlements = {} } = (row.metadata ?? {}) as UsageMetadata
    const history = Object.values(usageSettlements).map((receipt) => receipt.subscription)
    for (const { stripeCustomerId, stripeSubscriptionId } of [row, ...history]) {
      if (!stripeCustomerId) {
        if (stripeSubscriptionId) throw new Error('Cannot verify subscription Customer')
        continue
      }
      const ids = customers.get(stripeCustomerId) ?? new Set<string>()
      if (stripeSubscriptionId) ids.add(stripeSubscriptionId)
      customers.set(stripeCustomerId, ids)
    }
  }
  for (const [customer, ids] of customers) {
    let unresolved: boolean
    try {
      unresolved = await hasUnresolvedOrganizationBilling(organizationId, customer, nativeIds, ids)
    } catch {
      throw new Error('Cannot verify organization billing; try deleting again later')
    }
    if (unresolved)
      throw new Error(
        'Cannot delete an organization while Checkout or subscription payment is unresolved'
      )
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
  billingOwner: WorkspaceBillingOwner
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

  if (billingOwner.type === 'organization' && workspaceOwnerId !== actingUserId)
    throw new WorkspaceBillingOwnerUpdateError(
      'Only your own personal workspace can be moved into a team'
    )

  const organizationId =
    billingOwner.type === 'organization' ? billingOwner.organizationId : sourceOrganizationId
  return withOrganizationAdmission({ organizationId: organizationId ?? undefined }, async (tx) => {
    const requireTeamAccess = async () => {
      if (!organizationId) return
      const [actor] = await tx
        .select({ role: member.role })
        .from(member)
        .where(and(eq(member.organizationId, organizationId), eq(member.userId, actingUserId)))
        .limit(1)
      if (!actor || !['owner', 'admin'].includes(actor.role))
        throw new WorkspaceBillingOwnerUpdateError('Team owner or admin access required')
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
        current.billingOwnerType !== (sourceOrganizationId ? 'organization' : 'user') ||
        current.billingOwnerOrganizationId !== sourceOrganizationId
      )
        throw new WorkspaceBillingOwnerUpdateError(
          'Workspace ownership changed; retry the operation'
        )
      await requireTeamAccess()
      if (billingOwner.type === 'organization') {
        if (
          !isOrganizationSubscription(
            await getOrganizationSubscription(billingOwner.organizationId, tx)
          )
        )
          throw new WorkspaceBillingOwnerUpdateError(
            'Organization must have an active organization billing tier before workspaces can bill to it'
          )
      } else if (!sourceOrganizationId) {
        if ((await getWorkspacePermission(current, actingUserId, tx)) !== 'admin')
          throw new WorkspaceBillingOwnerUpdateError('Workspace admin access required')
        if ((await getWorkspacePermission(current, billingOwner.userId, tx)) !== 'admin')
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
