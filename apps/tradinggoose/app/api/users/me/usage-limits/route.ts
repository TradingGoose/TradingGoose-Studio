import { type NextRequest, NextResponse } from 'next/server'
import { checkHybridAuth } from '@/lib/auth/hybrid'
import { getPersonalBillingSnapshot } from '@/lib/billing/core/subscription'
import { getStorageDisplay, getUserStorageLimit, getUserStorageUsage } from '@/lib/billing/storage'
import { createLogger } from '@/lib/logs/console/logger'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
import { serializeWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'
import { createErrorResponse } from '@/app/api/workflows/utils'
import { ExecutionLimiter } from '@/services/queue'

const logger = createLogger('UsageLimitsAPI')

export async function GET(request: NextRequest) {
  const workspaceIds = request.nextUrl.searchParams.getAll('workspaceId')
  try {
    const auth = await checkHybridAuth(request, { requireWorkflowId: false })
    if (!auth.success || !auth.userId) {
      return createErrorResponse('Authentication required', 401)
    }
    const authenticatedUserId = auth.userId

    if (workspaceIds.length) {
      const [workspaceId] = workspaceIds
      if (workspaceIds.length !== 1 || !workspaceId.trim()) {
        return createErrorResponse('Invalid workspaceId', 400)
      }
      if (auth.apiKeyType === 'workspace' && auth.workspaceId !== workspaceId) {
        return createErrorResponse('Insufficient permissions', 403)
      }
      const { hasAccess, workspace } = await checkWorkspaceAccess(workspaceId, authenticatedUserId)
      if (
        !hasAccess ||
        !workspace ||
        (auth.apiKeyType === 'personal' && !workspace.allowPersonalApiKeys)
      ) {
        return createErrorResponse('Insufficient permissions', 403)
      }
      const display = await getStorageDisplay(serializeWorkspaceBillingOwner(workspace))
      return NextResponse.json({ success: true, ...display })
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
    if (workspaceIds.length) return createErrorResponse('Failed to load workspace storage', 500)
    return createErrorResponse(error.message || 'Failed to check usage limits', 500)
  }
}
