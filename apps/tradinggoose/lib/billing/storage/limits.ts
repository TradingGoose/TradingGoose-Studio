import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { getStorageLimit, getStorageUsage, resolveStorageOwner } from './tracking'

export async function getUserStorageLimit(
  userId: string,
  workspaceId?: string | null
): Promise<number> {
  if (!(await isBillingEnabledForRuntime())) return Number.MAX_SAFE_INTEGER
  return getStorageLimit(await resolveStorageOwner(userId, workspaceId))
}

export async function getUserStorageUsage(
  userId: string,
  workspaceId?: string | null
): Promise<number> {
  if (!(await isBillingEnabledForRuntime())) return 0
  return getStorageUsage(await resolveStorageOwner(userId, workspaceId))
}

export async function checkStorageQuota(
  userId: string,
  additionalBytes: number,
  workspaceId?: string | null
) {
  if (!(await isBillingEnabledForRuntime()))
    return { allowed: true, currentUsage: 0, limit: Number.MAX_SAFE_INTEGER }
  const owner = await resolveStorageOwner(userId, workspaceId)
  const [currentUsage, limit] = await Promise.all([getStorageUsage(owner), getStorageLimit(owner)])
  const allowed = currentUsage + additionalBytes <= limit
  return { allowed, currentUsage, limit, error: allowed ? undefined : 'Storage limit exceeded' }
}
