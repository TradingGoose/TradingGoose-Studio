import { db } from '@tradinggoose/db'
import { organization, userStats } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getActiveSubscriptionForReference } from '@/lib/billing/core/subscription'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { type BillingTierRecord, isFreeBillingTier } from '@/lib/billing/tiers'
import { getWorkspaceById } from '@/lib/permissions/utils'
import {
  serializeWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
} from '@/lib/workspaces/billing-owner'

export const UNLIMITED_STORAGE = {
  usedBytes: 0,
  limitBytes: Number.MAX_SAFE_INTEGER,
  percentUsed: 0,
}
const GB = 1024 ** 3

export function storageAccount(owner: WorkspaceBillingOwner) {
  return owner.type === 'organization'
    ? { table: organization, where: eq(organization.id, owner.organizationId) }
    : { table: userStats, where: eq(userStats.userId, owner.userId) }
}

async function storageTier(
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
  return subscription?.tier?.ownerType === owner.type ? subscription.tier : null
}

function tierLimit(tier: BillingTierRecord | null) {
  if (!tier) return 0
  const gb = tier.storageLimitGb
  if (gb === null || !Number.isFinite(gb) || gb < 0)
    throw new Error(`Billing tier ${tier.displayName} is missing storageLimitGb`)
  return gb * GB
}

export function storageMeter(usedBytes: number, tier: BillingTierRecord | null) {
  const limitBytes = tierLimit(tier)
  return { usedBytes, limitBytes, percentUsed: limitBytes > 0 ? (usedBytes / limitBytes) * 100 : 0 }
}

export async function storageLimit(
  owner: WorkspaceBillingOwner,
  store: Pick<typeof db, 'select' | 'insert' | 'update'>
) {
  return tierLimit(await storageTier(owner, store))
}

export async function getStorageDisplay(owner: WorkspaceBillingOwner) {
  if (!(await isBillingEnabledForRuntime())) return { storage: UNLIMITED_STORAGE, tier: null }
  const [usedBytes, tier] = await Promise.all([storageUsage(owner), storageTier(owner, db)])
  return {
    storage: storageMeter(usedBytes, tier),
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

export function storageQuotaError(currentUsage: number, increase: number, limit: number) {
  const used = currentUsage + increase
  if (used <= limit) return
  return `Storage limit exceeded. Used: ${(used / GB).toFixed(2)}GB, Limit: ${limit / GB}GB`
}

export async function checkStorageQuota(workspaceId: string, additionalBytes: number) {
  if (!(await isBillingEnabledForRuntime())) return
  const current = await getWorkspaceById(workspaceId)
  if (!current) throw new Error('Workspace not found')
  const owner = serializeWorkspaceBillingOwner(current)
  const error = storageQuotaError(
    await storageUsage(owner),
    additionalBytes,
    await storageLimit(owner, db)
  )
  if (error) throw new Error(error)
}
