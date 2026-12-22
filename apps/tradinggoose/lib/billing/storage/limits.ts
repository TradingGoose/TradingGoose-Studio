import { db } from '@tradinggoose/db'
import { organization, userStats } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getActiveSubscriptionForReference } from '@/lib/billing/core/subscription'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { isFreeBillingTier } from '@/lib/billing/tiers'
import { createLogger } from '@/lib/logs/console/logger'
import { getWorkspaceById } from '@/lib/permissions/utils'
import {
  serializeWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
} from '@/lib/workspaces/billing-owner'

const logger = createLogger('StorageLimits')
const GB = 1024 ** 3

export function storageAccount(owner: WorkspaceBillingOwner) {
  return owner.type === 'organization'
    ? { table: organization, where: eq(organization.id, owner.organizationId) }
    : { table: userStats, where: eq(userStats.userId, owner.userId) }
}

async function storageCapacity(
  owner: WorkspaceBillingOwner,
  store: Pick<typeof db, 'select' | 'insert' | 'update'>
) {
  const subscription =
    owner.type === 'organization'
      ? await getOrganizationSubscription(owner.organizationId, store)
      : await getActiveSubscriptionForReference(
          { referenceType: 'user', referenceId: owner.userId },
          store
        )
  const tier = subscription?.tier
  if (tier?.ownerType !== owner.type) return { tier: null, limitBytes: 0 }
  const gb = tier.storageLimitGb
  if (gb === null || !Number.isFinite(gb) || gb < 0)
    throw new Error(`Billing tier ${tier.displayName} is missing storageLimitGb`)
  return { tier, limitBytes: gb * GB }
}

export async function storageLimit(
  owner: WorkspaceBillingOwner,
  store: Pick<typeof db, 'select' | 'insert' | 'update'>
) {
  return (await storageCapacity(owner, store)).limitBytes
}

export async function getStorageDisplay(owner: WorkspaceBillingOwner) {
  if (!(await isBillingEnabledForRuntime())) {
    return {
      storage: { usedBytes: 0, limitBytes: Number.MAX_SAFE_INTEGER, percentUsed: 0 },
      tier: null,
    }
  }
  const [usedBytes, { tier, limitBytes }] = await Promise.all([
    storageUsage(owner),
    storageCapacity(owner, db),
  ])
  return {
    storage: {
      usedBytes,
      limitBytes,
      percentUsed: limitBytes > 0 ? (usedBytes / limitBytes) * 100 : 0,
    },
    tier: tier && { displayName: tier.displayName, isPaid: !isFreeBillingTier(tier) },
  }
}

export async function storageUsage(owner: WorkspaceBillingOwner, tx?: Pick<typeof db, 'select'>) {
  const { table, where } = storageAccount(owner)
  const query = (tx ?? db).select({ bytes: table.storageUsedBytes }).from(table).where(where)
  const [row] = await (tx ? query.for('no key update') : query)
  if (!row) throw new Error('Missing storage account')
  return row.bytes
}

async function storageOwner(
  userId: string,
  workspaceId?: string | null
): Promise<WorkspaceBillingOwner> {
  if (!workspaceId) return { type: 'user', userId }
  const current = await getWorkspaceById(workspaceId)
  if (!current) throw new Error('Workspace not found')
  return serializeWorkspaceBillingOwner(current)
}

export async function getUserStorageLimit(userId: string, workspaceId?: string | null) {
  if (!(await isBillingEnabledForRuntime())) return Number.MAX_SAFE_INTEGER
  try {
    return await storageLimit(await storageOwner(userId, workspaceId), db)
  } catch (error) {
    logger.error('Error getting user storage limit:', error)
    return 0
  }
}

export async function getUserStorageUsage(userId: string, workspaceId?: string | null) {
  if (!(await isBillingEnabledForRuntime())) return 0
  try {
    return await storageUsage(await storageOwner(userId, workspaceId))
  } catch (error) {
    logger.error('Error getting user storage usage:', error)
    return 0
  }
}

export function storageQuota(currentUsage: number, increase: number, limit: number) {
  const used = currentUsage + increase
  const allowed = used <= limit
  return {
    allowed,
    currentUsage,
    limit,
    error: allowed
      ? undefined
      : `Storage limit exceeded. Used: ${(used / GB).toFixed(2)}GB, Limit: ${limit / GB}GB`,
  }
}

export async function checkStorageQuota(
  userId: string,
  additionalBytes: number,
  workspaceId: string
) {
  if (!(await isBillingEnabledForRuntime())) return storageQuota(0, 0, Number.MAX_SAFE_INTEGER)
  const owner = await storageOwner(userId, workspaceId)
  return storageQuota(await storageUsage(owner), additionalBytes, await storageLimit(owner, db))
}
