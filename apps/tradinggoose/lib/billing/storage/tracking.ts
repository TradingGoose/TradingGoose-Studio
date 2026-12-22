import { document, knowledgeBase, workspace, workspaceFile } from '@tradinggoose/db/schema'
import { and, eq, isNull, like, max, ne, or, sql } from 'drizzle-orm'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { stageWorkspaceFileDeletions } from '@/lib/idempotency/cleanup'
import type { OrganizationTransaction } from '@/lib/organization/admission'
import { getWorkspacePermission } from '@/lib/permissions/utils'
import { StorageAccessError } from '@/lib/uploads/utils/file-utils'
import {
  compareBillingOwnerLocks,
  serializeWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
  WorkspaceBillingOwnerUpdateError,
} from '@/lib/workspaces/billing-owner'
import { storageAccount, storageLimit, storageQuotaError, storageUsage } from './limits'

export async function lockStorageWorkspace(
  tx: OrganizationTransaction,
  workspaceId: string,
  userId: string,
  access: 'read' | 'write' = 'write'
) {
  const [current] = await tx
    .select()
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .for('update')
  const role = current && userId && (await getWorkspacePermission(current, userId, tx))
  if (!role || (access === 'write' && role === 'read')) throw new StorageAccessError()
  return serializeWorkspaceBillingOwner(current)
}

// A workspace contributes only the increase over the payer's other live references per URL.
async function knowledgeBytes(
  tx: OrganizationTransaction,
  workspaceId: string,
  owner: WorkspaceBillingOwner
) {
  const live = and(isNull(document.deletedAt), isNull(knowledgeBase.deletedAt))
  const here = eq(workspace.id, workspaceId)
  const payer =
    owner.type === 'organization'
      ? eq(workspace.billingOwnerOrganizationId, owner.organizationId)
      : eq(workspace.billingOwnerUserId, owner.userId)
  const inline = like(document.fileUrl, 'data:%')
  const stored = like(document.fileUrl, '%/api/files/serve/%')
  const largest = max(document.fileSize)
  const elsewhere = sql`${largest} filter (where ${ne(workspace.id, workspaceId)})`
  const files = tx
    .select({ size: sql`${largest} - coalesce(${elsewhere}, 0)`.as('size') })
    .from(document)
    .innerJoin(knowledgeBase, eq(document.knowledgeBaseId, knowledgeBase.id))
    .innerJoin(workspace, eq(knowledgeBase.workspaceId, workspace.id))
    .where(and(live, or(and(here, inline), and(stored, or(here, payer)))))
    .groupBy(sql`case when ${inline} then ${document.id} else ${document.fileUrl} end`)
    .as('files')
  const [row] = await tx
    .select({ bytes: sql`coalesce(sum(${files.size}), 0)`.mapWith(Number) })
    .from(files)
  return row.bytes
}

async function adjust(tx: OrganizationTransaction, owner: WorkspaceBillingOwner, delta: number) {
  if (!delta) return
  const { table, where } = storageAccount(owner)
  const [updated] = await tx
    .update(table)
    .set({ storageUsedBytes: sql`greatest(0, ${table.storageUsedBytes} + ${delta})` })
    .where(where)
    .returning({ bytes: table.storageUsedBytes })
  if (!updated) throw new Error('Missing storage account')
}

async function lockAccount(
  tx: OrganizationTransaction,
  owner: WorkspaceBillingOwner,
  adding: boolean
) {
  // Personal default restoration can write subscriptions. It must precede the stats lock.
  const personalLimit = adding && owner.type === 'user' ? await storageLimit(owner, tx) : undefined
  const usage = await storageUsage(owner, tx)
  const limit = adding ? (personalLimit ?? (await storageLimit(owner, tx))) : undefined
  return async (delta: number) => {
    if (limit !== undefined && delta > 0) {
      const error = storageQuotaError(usage, delta, limit)
      if (error) throw new Error(error)
    }
    await adjust(tx, owner, delta)
  }
}

export async function changeFileStorage(
  tx: OrganizationTransaction,
  owner: WorkspaceBillingOwner,
  delta: number
) {
  if (!(await isBillingEnabledForRuntime(tx))) return
  const change = await lockAccount(tx, owner, delta > 0)
  await change(delta)
}

export async function withKnowledgeStorage<T>(
  tx: OrganizationTransaction,
  workspaceId: string,
  owner: WorkspaceBillingOwner,
  mode: 'add' | 'remove',
  write: () => Promise<T>
) {
  if (!(await isBillingEnabledForRuntime(tx))) return write()
  const change = await lockAccount(tx, owner, mode === 'add')
  const before = await knowledgeBytes(tx, workspaceId, owner)
  const result = await write()
  await change((await knowledgeBytes(tx, workspaceId, owner)) - before)
  return result
}

async function workspaceFileBytes(tx: OrganizationTransaction, workspaceId: string) {
  const [files] = await tx
    .select({ bytes: sql`coalesce(sum(${workspaceFile.size}), 0)`.mapWith(Number) })
    .from(workspaceFile)
    .where(eq(workspaceFile.workspaceId, workspaceId))
  return files.bytes
}

// The caller holds the workspace lock and runs the returned cleanup only after commit.
export async function deleteWorkspaceFiles(
  tx: OrganizationTransaction,
  workspaceId: string,
  owner: WorkspaceBillingOwner,
  target: 'workspace' | { fileId: string }
) {
  const all = target === 'workspace'
  const { id, key, size } = workspaceFile
  const files = await tx
    .delete(workspaceFile)
    .where(and(all ? undefined : eq(id, target.fileId), eq(workspaceFile.workspaceId, workspaceId)))
    .returning({ id, workspaceId: workspaceFile.workspaceId, key, size })
  if (files.some((file) => file.workspaceId !== workspaceId || (!all && file.id !== target.fileId)))
    throw new StorageAccessError()

  if ((all || files.length) && (await isBillingEnabledForRuntime(tx))) {
    await storageUsage(owner, tx)
    const documents = all ? await knowledgeBytes(tx, workspaceId, owner) : 0
    await adjust(tx, owner, -files.reduce((bytes, file) => bytes + file.size, documents))
  }
  return stageWorkspaceFileDeletions(tx, workspaceId, files, target)
}

export async function transferWorkspaceStorage(
  tx: OrganizationTransaction,
  workspaceId: string,
  source: WorkspaceBillingOwner,
  destination: WorkspaceBillingOwner
) {
  const order = compareBillingOwnerLocks(source, destination)
  if (order === 0 || !(await isBillingEnabledForRuntime(tx))) return

  const sourceFirst = order < 0
  const first = await storageUsage(sourceFirst ? source : destination, tx)
  const second = await storageUsage(sourceFirst ? destination : source, tx)
  const bytes = await workspaceFileBytes(tx, workspaceId)
  const debit = bytes + (await knowledgeBytes(tx, workspaceId, source))
  const credit = bytes + (await knowledgeBytes(tx, workspaceId, destination))
  if (destination.type === 'organization') {
    const error = storageQuotaError(
      sourceFirst ? second : first,
      credit,
      await storageLimit(destination, tx)
    )
    if (error) throw new WorkspaceBillingOwnerUpdateError(error)
  }
  await adjust(tx, source, -debit)
  await adjust(tx, destination, credit)
}
