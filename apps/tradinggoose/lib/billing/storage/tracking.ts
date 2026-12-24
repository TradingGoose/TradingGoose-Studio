import { document, knowledgeBase, workspace, workspaceFile } from '@tradinggoose/db/schema'
import { eq, sql } from 'drizzle-orm'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { billingOwnerColumns, getBillingOwnerSubscription } from '@/lib/billing/workspace-billing'
import type { OrganizationTransaction } from '@/lib/organization/admission'
import {
  serializeWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
  WorkspaceBillingOwnerUpdateError,
} from '@/lib/workspaces/billing-owner'
import { getTierStorageLimitBytes, storageAccount, storageQuotaError } from './limits'

// Transfers take FOR UPDATE before counting the workspace. Hold its payer through the same commit
// as the file/document write, without serializing unrelated writers on this workspace.
export async function lockStorageWorkspace(tx: OrganizationTransaction, workspaceId: string) {
  const [row] = await tx
    .select(billingOwnerColumns())
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .for('key share')
  if (!row) throw new Error('Workspace not found')
  const owner = serializeWorkspaceBillingOwner(row)
  return (delta: number) => adjust(tx, owner, delta)
}

async function adjust(
  tx: OrganizationTransaction,
  owner: WorkspaceBillingOwner,
  delta: number,
  transfer = false
) {
  if (!delta) return
  // Keep counters continuous across toggles. A release to a personal owner is always allowed.
  const check =
    delta > 0 &&
    (!transfer || owner.type === 'organization') &&
    (await isBillingEnabledForRuntime(tx))
  // Restoring a personal default may write a subscription. Resolve it before locking stats.
  const personal =
    check && owner.type === 'user' ? await getBillingOwnerSubscription(owner, tx) : null
  const { table, where } = storageAccount(owner)
  const [updated] = await tx
    .update(table)
    .set({ storageUsedBytes: sql`GREATEST(0, ${table.storageUsedBytes} + ${delta})` })
    .where(where)
    .returning({ bytes: table.storageUsedBytes })
  if (!updated) throw new Error('Missing storage account')
  if (check) {
    const sub = owner.type === 'user' ? personal : await getBillingOwnerSubscription(owner, tx)
    if (!sub) throw new Error('No active subscription for storage')
    const error = storageQuotaError(updated.bytes, getTierStorageLimitBytes(sub.tier))
    if (error) throw new WorkspaceBillingOwnerUpdateError(error)
  }
}

// Count after acquiring the workspace lock, using the same units as each writer.
export function workspaceStorageBytes(workspaceId: string) {
  const files = sql`select coalesce(sum(${workspaceFile.size}), 0) from ${workspaceFile}
    where ${workspaceFile.workspaceId} = ${workspaceId}`
  const documents = sql`select coalesce(sum(${document.fileSize}), 0) from ${document}
    join ${knowledgeBase} on ${knowledgeBase.id} = ${document.knowledgeBaseId}
    where ${knowledgeBase.workspaceId} = ${workspaceId}
      and ${knowledgeBase.deletedAt} is null and ${document.deletedAt} is null`
  return sql`(${files}) + (${documents})`.mapWith(Number)
}

export async function refundWorkspaceStorage(
  tx: OrganizationTransaction,
  workspaceId: string,
  owner: WorkspaceBillingOwner
) {
  const [{ bytes }] = await tx
    .select({ bytes: workspaceStorageBytes(workspaceId) })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
  await adjust(tx, owner, -bytes)
}

// Use the same payer order when workspace deletion also settles historical executions.
export function compareBillingOwnerLocks(
  a: WorkspaceBillingOwner | null,
  b: WorkspaceBillingOwner | null
) {
  const key = (owner: WorkspaceBillingOwner | null) =>
    !owner
      ? ''
      : owner.type === 'organization'
        ? `organization:${owner.organizationId}`
        : `user:${owner.userId}`
  const left = key(a)
  const right = key(b)
  return left < right ? -1 : left > right ? 1 : 0
}

export async function transferWorkspaceStorage(
  tx: OrganizationTransaction,
  bytes: number,
  source: WorkspaceBillingOwner,
  destination: WorkspaceBillingOwner
) {
  const order = compareBillingOwnerLocks(source, destination)
  if (!order || !bytes) return
  if (order < 0) await adjust(tx, source, -bytes)
  await adjust(tx, destination, bytes, true)
  if (order > 0) await adjust(tx, source, -bytes)
}
