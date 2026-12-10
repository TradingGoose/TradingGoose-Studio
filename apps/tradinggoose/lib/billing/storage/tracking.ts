import { db } from '@tradinggoose/db'
import {
  document,
  knowledgeBase,
  organization,
  userStats,
  workspace,
  workspaceFile,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import {
  getActiveSubscriptionForReference,
  getPersonalEffectiveSubscription,
} from '@/lib/billing/core/subscription'
import { getBillingGateState } from '@/lib/billing/settings'
import { getDefaultBillingTier } from '@/lib/billing/tiers'
import {
  serializeWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
} from '@/lib/workspaces/billing-owner'

export type StorageTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
type StorageStore = Pick<typeof db, 'select' | 'insert'>

export function storageAccount(owner: WorkspaceBillingOwner) {
  return owner.type === 'organization'
    ? {
        table: organization,
        where: eq(organization.id, owner.organizationId),
        key: `organization:${owner.organizationId}`,
      }
    : { table: userStats, where: eq(userStats.userId, owner.userId), key: `user:${owner.userId}` }
}

export async function resolveStorageOwner(
  userId: string,
  workspaceId?: string | null,
  store: Pick<typeof db, 'select'> = db
): Promise<WorkspaceBillingOwner> {
  if (!workspaceId) return { type: 'user', userId }
  const [row] = await store.select().from(workspace).where(eq(workspace.id, workspaceId)).limit(1)
  if (!row) throw new Error('Workspace not found')
  return serializeWorkspaceBillingOwner(row)
}

export async function getStorageUsage(
  owner: WorkspaceBillingOwner,
  store: Pick<typeof db, 'select'> = db
) {
  const { table, where } = storageAccount(owner)
  const [row] = await store
    .select({ bytes: table.storageUsedBytes })
    .from(table)
    .where(where)
    .limit(1)
  return row?.bytes ?? 0
}

export async function getStorageLimit(owner: WorkspaceBillingOwner, store: StorageStore = db) {
  // Quota reads can hold stats locks; subscription repair would reverse cancellation's order.
  const tier =
    owner.type === 'organization'
      ? (
          await getActiveSubscriptionForReference(
            { referenceType: 'organization', referenceId: owner.organizationId },
            store
          )
        )?.tier
      : ((await getPersonalEffectiveSubscription(owner.userId, store))?.tier ??
        (await getDefaultBillingTier(store)))
  const limit = tier?.storageLimitGb
  if (limit === null || limit === undefined || !Number.isFinite(Number(limit)) || Number(limit) < 0)
    return 0
  return Number(limit) * 1024 * 1024 * 1024
}

export async function lockStorageAccounts(tx: StorageTransaction, owners: WorkspaceBillingOwner[]) {
  const accounts = new Map(
    owners.map((owner) => {
      const account = storageAccount(owner)
      return [account.key, account]
    })
  )
  for (const [, { table, where }] of [...accounts].sort(([a], [b]) => a.localeCompare(b))) {
    const rows = await tx
      .select({ bytes: table.storageUsedBytes })
      .from(table)
      .where(where)
      .for('update')
    if (!rows.length) throw new Error('Storage account not found')
  }
}

export async function changeStorageUsage(
  tx: StorageTransaction,
  owner: WorkspaceBillingOwner,
  bytes: number
) {
  if (!bytes) return
  const { table, where } = storageAccount(owner)
  await tx
    .update(table)
    .set({ storageUsedBytes: sql`greatest(0, ${table.storageUsedBytes} + ${bytes})` })
    .where(where)
}

export async function getAccountStorageBytes(
  tx: Pick<typeof db, 'select'>,
  owner: WorkspaceBillingOwner
) {
  const scope =
    owner.type === 'organization'
      ? and(
          eq(workspace.billingOwnerType, 'organization'),
          eq(workspace.billingOwnerOrganizationId, owner.organizationId)
        )
      : and(eq(workspace.billingOwnerType, 'user'), eq(workspace.billingOwnerUserId, owner.userId))
  const [files] = await tx
    .select({ bytes: sql<number>`coalesce(sum(${workspaceFile.size}), 0)` })
    .from(workspaceFile)
    .innerJoin(workspace, eq(workspaceFile.workspaceId, workspace.id))
    .where(scope)
  const references = tx
    .select({
      fileUrl: document.fileUrl,
      bytes: sql<number>`max(${document.fileSize})`.as('bytes'),
    })
    .from(document)
    .innerJoin(knowledgeBase, eq(document.knowledgeBaseId, knowledgeBase.id))
    .innerJoin(workspace, eq(knowledgeBase.workspaceId, workspace.id))
    .where(
      and(
        scope,
        isNull(knowledgeBase.deletedAt),
        isNull(document.deletedAt),
        or(
          sql`${document.fileUrl} like '%/api/files/serve/%'`,
          sql`${document.fileUrl} like 'data:%'`
        )
      )
    )
    .groupBy(
      document.fileUrl,
      sql`case when ${document.fileUrl} like 'data:%' then ${document.id} end`
    )
    .as('stored_documents')
  const [documents] = await tx
    .select({ bytes: sql<number>`coalesce(sum(${references.bytes}), 0)` })
    .from(references)
  return Number(files?.bytes ?? 0) + Number(documents?.bytes ?? 0)
}

/** Records and their current-account delta commit together, including shared file references. */
export function withWorkspaceStorage<T>(
  workspaceIds: string[],
  mutate: (tx: StorageTransaction) => Promise<T>,
  transaction?: StorageTransaction
): Promise<T> {
  const write = async (tx: StorageTransaction) => {
    const ids = [...new Set(workspaceIds)].sort()
    if (!ids.length) return mutate(tx)
    const rows = await tx
      .select()
      .from(workspace)
      .where(inArray(workspace.id, ids))
      .orderBy(workspace.id)
      .for('update')
    if (rows.length !== ids.length) throw new Error('Workspace not found')
    if (!(await getBillingGateState(tx)).billingEnabled) return mutate(tx)
    const owners = [
      ...new Map(
        rows.map((row) => {
          const owner = serializeWorkspaceBillingOwner(row)
          return [storageAccount(owner).key, owner]
        })
      ).values(),
    ]
    await lockStorageAccounts(tx, owners)
    const before = await Promise.all(owners.map((owner) => getAccountStorageBytes(tx, owner)))
    const result = await mutate(tx)
    for (const [index, owner] of owners.entries()) {
      const bytes = (await getAccountStorageBytes(tx, owner)) - before[index]
      if (
        bytes > 0 &&
        (await getStorageUsage(owner, tx)) + bytes > (await getStorageLimit(owner, tx))
      )
        throw new Error('Storage limit exceeded')
      await changeStorageUsage(tx, owner, bytes)
    }
    return result
  }
  return transaction ? write(transaction) : db.transaction(write)
}
