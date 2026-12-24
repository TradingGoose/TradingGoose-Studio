/**
 * Storage usage tracking
 * Updates storage_used_bytes for users and organizations
 * Only tracks when billing is enabled
 */

import type { db } from '@tradinggoose/db'
import {
  document,
  knowledgeBase,
  organization,
  userStats,
  workspace,
  workspaceFile,
} from '@tradinggoose/db/schema'
import { eq, sql } from 'drizzle-orm'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { billingOwnerColumns } from '@/lib/billing/workspace-billing'
import type { OrganizationTransaction } from '@/lib/organization/admission'
import {
  serializeWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
} from '@/lib/workspaces/billing-owner'

// Transfers take FOR UPDATE before counting the workspace. Hold its payer through the same commit
// as the file/document write, without serializing unrelated writers on this workspace.
export async function lockStorageWorkspace(tx: OrganizationTransaction, workspaceId: string) {
  const [row] = await tx
    .select(billingOwnerColumns())
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .for('key share')
  if (!row) throw new Error('Workspace not found')
  return async (delta: number) => {
    if (delta && (await isBillingEnabledForRuntime(tx)))
      await adjust(tx, serializeWorkspaceBillingOwner(row), delta)
  }
}

async function adjust(
  store: Pick<typeof db, 'update'>,
  billingOwner: WorkspaceBillingOwner,
  delta: number
) {
  // Individual usage is per actor, but a team's storage is always shared.
  const table = billingOwner.type === 'organization' ? organization : userStats
  const payer =
    billingOwner.type === 'organization'
      ? eq(organization.id, billingOwner.organizationId)
      : eq(userStats.userId, billingOwner.userId)
  const [updated] = await store
    .update(table)
    .set({ storageUsedBytes: sql`GREATEST(0, ${table.storageUsedBytes} + ${delta})` })
    .where(payer)
    .returning({ bytes: table.storageUsedBytes })
  if (!updated) throw new Error('Missing storage account')
}

// Calculate on UPDATE after acquiring the workspace lock, using the same units as each writer.
export function workspaceStorageBytes(workspaceId: string) {
  const files = sql`select coalesce(sum(${workspaceFile.size}), 0) from ${workspaceFile}
    where ${workspaceFile.workspaceId} = ${workspaceId}`
  const documents = sql`select coalesce(sum(${document.fileSize}), 0) from ${document}
    join ${knowledgeBase} on ${knowledgeBase.id} = ${document.knowledgeBaseId}
    where ${knowledgeBase.workspaceId} = ${workspaceId}
      and ${knowledgeBase.deletedAt} is null and ${document.deletedAt} is null`
  return sql`(${files}) + (${documents})`.mapWith(Number)
}

export async function transferWorkspaceStorage(
  tx: OrganizationTransaction,
  bytes: number,
  source: WorkspaceBillingOwner,
  destination: WorkspaceBillingOwner
) {
  const key = (owner: WorkspaceBillingOwner) =>
    owner.type === 'organization' ? `organization:${owner.organizationId}` : `user:${owner.userId}`
  const from = key(source)
  const to = key(destination)
  if (from === to || !bytes || !(await isBillingEnabledForRuntime(tx))) return
  // Opposite transfers must update the same two payer rows in the same order.
  const first = from < to
  await adjust(tx, first ? source : destination, first ? -bytes : bytes)
  await adjust(tx, first ? destination : source, first ? bytes : -bytes)
}
