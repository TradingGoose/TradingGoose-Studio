import { db } from '@tradinggoose/db'
import { organization, userStats } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import type { BillingTierRecord } from '@/lib/billing/tiers'
import { resolveWorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'
import type { WorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'

const logger = createLogger('StorageLimits')

const GiB = 1024 ** 3

export function getTierStorageLimitBytes(tier: BillingTierRecord) {
  const gb = tier.storageLimitGb
  if (gb === null || !Number.isSafeInteger(gb) || gb < 0)
    throw new Error(`Billing tier ${tier.displayName} is missing storageLimitGb`)
  return gb * GiB
}

export function storageQuotaError(bytes: number, limit: number) {
  if (bytes > limit)
    return `Storage limit exceeded. Used: ${(bytes / GiB).toFixed(2)}GB, Limit: ${limit / GiB}GB`
}

// Team storage is shared even on a tier with individual usage limits.
export function storageAccount(owner: WorkspaceBillingOwner) {
  return owner.type === 'organization'
    ? { table: organization, where: eq(organization.id, owner.organizationId) }
    : { table: userStats, where: eq(userStats.userId, owner.userId) }
}

async function readStorageUsage(owner: WorkspaceBillingOwner) {
  const { table, where } = storageAccount(owner)
  const [row] = await db
    .select({ storageUsedBytes: table.storageUsedBytes })
    .from(table)
    .where(where)
    .limit(1)
  return row?.storageUsedBytes ?? 0
}

export async function getUserStorageLimit(
  userId: string,
  workspaceId?: string | null
): Promise<number> {
  if (!(await isBillingEnabledForRuntime())) {
    return Number.MAX_SAFE_INTEGER
  }

  try {
    const billingContext = await resolveWorkspaceBillingContext({
      workspaceId,
      actorUserId: userId,
    })
    return getTierStorageLimitBytes(billingContext.tier)
  } catch (error) {
    logger.error('Error getting user storage limit:', error)
    return 0
  }
}

/**
 * Get current storage usage for a user
 * Returns usage in bytes
 */
export async function getUserStorageUsage(
  userId: string,
  workspaceId?: string | null
): Promise<number> {
  if (!(await isBillingEnabledForRuntime())) {
    return 0
  }

  try {
    const { billingOwner } = await resolveWorkspaceBillingContext({
      workspaceId,
      actorUserId: userId,
    })
    return await readStorageUsage(billingOwner)
  } catch (error) {
    logger.error('Error getting user storage usage:', error)
    return 0
  }
}

/**
 * Check if user has storage quota available
 * Always allows uploads when billing is disabled
 */
export async function checkStorageQuota(
  userId: string,
  additionalBytes: number,
  workspaceId?: string | null
): Promise<{ allowed: boolean; currentUsage: number; limit: number; error?: string }> {
  if (!(await isBillingEnabledForRuntime())) {
    return {
      allowed: true,
      currentUsage: 0,
      limit: Number.MAX_SAFE_INTEGER,
    }
  }

  try {
    const { billingOwner, tier } = await resolveWorkspaceBillingContext({
      workspaceId,
      actorUserId: userId,
    })
    const currentUsage = await readStorageUsage(billingOwner)
    const limit = getTierStorageLimitBytes(tier)
    const error = storageQuotaError(currentUsage + additionalBytes, limit)
    return { allowed: !error, currentUsage, limit, error }
  } catch (error) {
    logger.error('Error checking storage quota:', error)
    return {
      allowed: false,
      currentUsage: 0,
      limit: 0,
      error: 'Failed to check storage quota',
    }
  }
}
