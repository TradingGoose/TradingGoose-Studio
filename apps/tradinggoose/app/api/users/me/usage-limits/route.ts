import { type NextRequest, NextResponse } from 'next/server'
import { AuthType, checkHybridAuth } from '@/lib/auth/hybrid'
import {
  getActiveSubscriptionForReference,
  getPersonalBillingSnapshot,
} from '@/lib/billing/core/subscription'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import { getUserStorageLimit, getUserStorageUsage } from '@/lib/billing/storage'
import { getStorageLimit, getStorageUsage } from '@/lib/billing/storage/tracking'
import { toBillingTierSummary } from '@/lib/billing/tiers'
import { createLogger } from '@/lib/logs/console/logger'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
import { serializeWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'
import { createErrorResponse } from '@/app/api/workflows/utils'
import { ExecutionLimiter } from '@/services/queue'

const logger = createLogger('UsageLimitsAPI')

export async function GET(request: NextRequest) {
  try {
    const auth = await checkHybridAuth(request, { requireWorkflowId: false })
    if (!auth.success || !auth.userId) {
      return createErrorResponse('Authentication required', 401)
    }
    const authenticatedUserId = auth.userId
    const workspaceId = request.nextUrl.searchParams.get('workspaceId')
    if (workspaceId !== null) {
      if (
        auth.authType === AuthType.API_KEY &&
        auth.apiKeyType === 'workspace' &&
        (!auth.workspaceId || auth.workspaceId !== workspaceId)
      ) {
        return createErrorResponse('Workspace API key cannot access the requested workspace', 403)
      }
      const access = await checkWorkspaceAccess(workspaceId, authenticatedUserId)
      if (!access.hasAccess || !access.workspace) return createErrorResponse('Access denied', 403)
      const owner = serializeWorkspaceBillingOwner(access.workspace)
      const billingEnabled = await isBillingEnabledForRuntime()
      const [usedBytes, limitBytes, subscription] = billingEnabled
        ? await Promise.all([
            getStorageUsage(owner),
            getStorageLimit(owner),
            getActiveSubscriptionForReference(
              owner.type === 'organization'
                ? { referenceType: 'organization', referenceId: owner.organizationId }
                : { referenceType: 'user', referenceId: owner.userId }
            ),
          ])
        : ([0, Number.MAX_SAFE_INTEGER, null] as const)
      return NextResponse.json({
        success: true,
        usage: { tier: toBillingTierSummary(subscription?.tier ?? null) },
        storage: {
          usedBytes,
          limitBytes,
          percentUsed: limitBytes > 0 ? (usedBytes / limitBytes) * 100 : 0,
        },
      })
    }

    // Rate limit info (sync + async), mirroring /users/me/rate-limit
    const billingSnapshot = await getPersonalBillingSnapshot(authenticatedUserId)
    const rateLimiter = new ExecutionLimiter()
    const triggerType = auth.authType === 'api_key' ? 'api' : 'manual'
    const [syncStatus, asyncStatus] = await Promise.all([
      rateLimiter.getRateLimitStatusWithSubscription(
        authenticatedUserId,
        billingSnapshot.subscription,
        triggerType,
        false
      ),
      rateLimiter.getRateLimitStatusWithSubscription(
        authenticatedUserId,
        billingSnapshot.subscription,
        triggerType,
        true
      ),
    ])

    // Usage summary (current period cost + limit + plan)
    const [storageUsage, storageLimit] = await Promise.all([
      getUserStorageUsage(authenticatedUserId),
      getUserStorageLimit(authenticatedUserId),
    ])

    return NextResponse.json({
      success: true,
      rateLimit: {
        sync: {
          isLimited: syncStatus.remaining === 0,
          limit: syncStatus.limit,
          remaining: syncStatus.remaining,
          resetAt: syncStatus.resetAt,
        },
        async: {
          isLimited: asyncStatus.remaining === 0,
          limit: asyncStatus.limit,
          remaining: asyncStatus.remaining,
          resetAt: asyncStatus.resetAt,
        },
        authType: triggerType,
      },
      usage: {
        currentPeriodCost: billingSnapshot.currentPeriodCost,
        limit: billingSnapshot.limit,
        tier: billingSnapshot.tier,
      },
      storage: {
        usedBytes: storageUsage,
        limitBytes: storageLimit,
        percentUsed: storageLimit > 0 ? (storageUsage / storageLimit) * 100 : 0,
      },
    })
  } catch (error: any) {
    logger.error('Error checking usage limits:', error)
    return createErrorResponse(error.message || 'Failed to check usage limits', 500)
  }
}
