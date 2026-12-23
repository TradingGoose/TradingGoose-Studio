/**
 * Storage usage tracking
 * Updates storage_used_bytes for users and organizations
 * Only tracks when billing is enabled
 */

import { db } from '@tradinggoose/db'
import { organization, userStats } from '@tradinggoose/db/schema'
import { eq, sql } from 'drizzle-orm'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { resolveWorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StorageTracking')

export function incrementStorageUsage(userId: string, bytes: number, workspaceId?: string | null) {
  return changeStorageUsage(userId, bytes, workspaceId)
}

export function decrementStorageUsage(userId: string, bytes: number, workspaceId?: string | null) {
  return changeStorageUsage(userId, -bytes, workspaceId)
}

async function changeStorageUsage(userId: string, delta: number, workspaceId?: string | null) {
  if (!(await isBillingEnabledForRuntime())) return

  const { billingOwner } = await resolveWorkspaceBillingContext({
    workspaceId,
    actorUserId: userId,
  })
  // Individual usage is per actor, but a team's storage is always shared.
  const table = billingOwner.type === 'organization' ? organization : userStats
  const payer =
    billingOwner.type === 'organization'
      ? eq(organization.id, billingOwner.organizationId)
      : eq(userStats.userId, billingOwner.userId)
  await db
    .update(table)
    .set({ storageUsedBytes: sql`GREATEST(0, ${table.storageUsedBytes} + ${delta})` })
    .where(payer)
  logger.info('Updated storage usage', { billingOwner, delta })
}
