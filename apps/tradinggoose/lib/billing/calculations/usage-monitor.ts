import { db } from '@tradinggoose/db'
import { organization, subscription, userStats } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import {
  getOrganizationBillingLedger,
  getOrganizationMemberBillingLedger,
} from '@/lib/billing/core/organization'
import { getUserUsageData } from '@/lib/billing/core/usage'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { getSubscriptionUsageAllowanceUsd, getTierUsageAllowanceUsd } from '@/lib/billing/tiers'
import { type UsageMetadata, usagePeriodKey } from '@/lib/billing/usage-accrual'
import {
  resolveWorkflowBillingContext,
  resolveWorkspaceBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('UsageMonitor')

function usageStatus(currentUsage: number, limit: number, billingBlocked?: boolean) {
  if (billingBlocked) {
    return {
      isExceeded: true,
      currentUsage,
      limit: 0,
      message: 'Billing issue detected. Please update your payment method to continue.',
    }
  }

  const isExceeded = currentUsage >= limit
  return {
    isExceeded,
    currentUsage,
    limit,
    message: isExceeded
      ? `Usage limit exceeded: ${currentUsage.toFixed(2)}$ used of ${limit.toFixed(2)}$ limit. Please upgrade your billing tier to continue.`
      : undefined,
  }
}

export async function checkServerSideUsageLimits(params: {
  billingContext?: WorkspaceBillingContext | null
  userId: string
  workspaceId?: string | null
  workflowId?: string | null
}): Promise<{
  isExceeded: boolean
  currentUsage: number
  limit: number
  message?: string
}> {
  const { userId, workspaceId = null, workflowId = null } = params

  try {
    const { billingEnabled } = await getResolvedBillingSettings()

    if (params.billingContext === null || (!params.billingContext && !billingEnabled)) {
      return {
        isExceeded: false,
        currentUsage: 0,
        limit: Number.MAX_SAFE_INTEGER,
      }
    }

    logger.info('Server-side checking usage limits for user', {
      userId,
      workspaceId,
      workflowId,
    })

    const billingContext =
      params.billingContext ??
      (workflowId
        ? await resolveWorkflowBillingContext({ workflowId, actorUserId: userId })
        : workspaceId
          ? await resolveWorkspaceBillingContext({
              workspaceId,
              actorUserId: userId,
            })
          : null)

    const [record] = billingContext?.subscription
      ? await db
          .select({ metadata: subscription.metadata, seats: subscription.seats })
          .from(subscription)
          .where(eq(subscription.id, billingContext.subscription.id))
          .limit(1)
      : []
    const retained = billingContext?.subscription
      ? (record?.metadata as UsageMetadata | undefined)?.usageSettlements?.[
          usagePeriodKey(billingContext.subscription)
        ]
      : undefined

    if (billingContext?.scopeType === 'organization' && billingContext.scopeId) {
      const [billingLedger, orgRows] = await Promise.all([
        getOrganizationBillingLedger(billingContext.scopeId),
        db
          .select({ orgUsageLimit: organization.orgUsageLimit })
          .from(organization)
          .where(eq(organization.id, billingContext.scopeId))
          .limit(1),
      ])

      const currentUsage = retained?.currentPeriodCost ?? billingLedger?.currentPeriodCost ?? 0
      const minimumLimit = getSubscriptionUsageAllowanceUsd(
        retained?.subscription ?? { tier: billingContext.tier, seats: record?.seats }
      )
      const limit = Math.max(Number(orgRows[0]?.orgUsageLimit ?? 0), minimumLimit)
      return usageStatus(currentUsage, limit, billingLedger?.billingBlocked)
    }

    if (
      billingContext?.scopeType === 'organization_member' &&
      billingContext.billingOwner.type === 'organization'
    ) {
      const organizationId = billingContext.billingOwner.organizationId
      const [billingLedger, memberLedger] = await Promise.all([
        getOrganizationBillingLedger(organizationId),
        getOrganizationMemberBillingLedger(organizationId, billingContext.billingUserId),
      ])

      const currentUsage = retained
        ? (retained.memberCosts[billingContext.billingUserId]?.currentPeriodCost ?? 0)
        : (memberLedger?.currentPeriodCost ?? 0)
      const limit = getTierUsageAllowanceUsd(
        billingContext.subscription?.tier ?? billingContext.tier
      )

      return usageStatus(currentUsage, limit, billingLedger?.billingBlocked)
    }

    const payer = billingContext?.billingUserId ?? userId
    const admitted = billingContext?.subscription
      ? {
          subscription: billingContext.subscription,
          currentUsage: retained?.currentPeriodCost,
          onboardingAllowanceUsd: retained?.onboardingAllowanceUsd,
        }
      : undefined
    const [usage, [stats]] = await Promise.all([
      getUserUsageData(payer, admitted),
      db
        .select({ billingBlocked: userStats.billingBlocked })
        .from(userStats)
        .where(eq(userStats.userId, payer))
        .limit(1),
    ])
    return usageStatus(usage.currentUsage, usage.limit, stats?.billingBlocked)
  } catch (error) {
    logger.error('Cannot determine usage limits - blocking execution', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    })

    return {
      isExceeded: true, // Block execution when we can't determine limits
      currentUsage: 0,
      limit: 0, // Zero limit forces blocking
      message:
        error instanceof Error && error.message.includes('No user stats record found')
          ? 'User account not properly initialized. Please contact support.'
          : 'Unable to determine usage limits. Execution blocked for security. Please contact support.',
    }
  }
}
