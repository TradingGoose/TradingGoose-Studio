import { db } from '@tradinggoose/db'
import { member, user, userStats } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { getSimplifiedBillingSummary } from '@/lib/billing/core/billing'
import { getOrganizationBillingData } from '@/lib/billing/core/organization'
import { getBillingGateState } from '@/lib/billing/settings'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import {
  getStripeCustomerDefaultPaymentMethodId,
  isDeletedStripeCustomer,
} from '@/lib/billing/stripe-customers'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('UnifiedBillingAPI')

type OrganizationBillingPayload = NonNullable<
  Awaited<ReturnType<typeof getOrganizationBillingData>>
>

async function getOrganizationMemberRole(organizationId: string, userId: string) {
  const memberRecord = await db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)))
    .limit(1)

  return memberRecord[0]?.role ?? null
}

async function getPersonalHasPaymentMethodOnFile(params: {
  stripeConfigured: boolean
  stripeCustomerId: string | null | undefined
  stripeSubscriptionId: string | null | undefined
  userId: string
}) {
  if (!params.stripeConfigured || !params.stripeCustomerId) {
    return false
  }

  try {
    const stripe = requireStripeClient()
    if (params.stripeSubscriptionId) {
      try {
        const { customer, default_payment_method: method } = await stripe.subscriptions.retrieve(
          params.stripeSubscriptionId
        )
        const customerId = typeof customer === 'string' ? customer : customer.id
        if (
          customerId === params.stripeCustomerId &&
          (typeof method === 'string' ? method : method?.id)
        )
          return true
      } catch (error) {
        logger.warn('Failed to resolve subscription payment method', {
          userId: params.userId,
          error,
        })
      }
    }
    const customer = await stripe.customers.retrieve(params.stripeCustomerId)

    if (isDeletedStripeCustomer(customer)) {
      return false
    }

    return Boolean(getStripeCustomerDefaultPaymentMethodId(customer))
  } catch (error) {
    logger.warn('Failed to resolve Stripe payment method state for personal billing payload', {
      userId: params.userId,
      stripeCustomerId: params.stripeCustomerId,
      error,
    })
    return false
  }
}

function toOrganizationBillingPayload(
  rawBillingData: OrganizationBillingPayload,
  billingEnabled: boolean,
  userRole: string
) {
  const members = ['owner', 'admin'].includes(userRole)
    ? rawBillingData.members
    : rawBillingData.members.filter((row) => row.role !== null)
  return {
    organizationId: rawBillingData.organizationId,
    organizationName: rawBillingData.organizationName,
    billingEnabled,
    subscriptionTier: rawBillingData.subscriptionTier,
    subscriptionStatus: rawBillingData.subscriptionStatus,
    seatPriceUsd: rawBillingData.seatPriceUsd,
    seatCount: rawBillingData.seatCount,
    seatMaximum: rawBillingData.seatMaximum,
    seatMode: rawBillingData.seatMode,
    totalSeats: rawBillingData.totalSeats,
    usedSeats: rawBillingData.usedSeats,
    totalCurrentUsage: rawBillingData.totalCurrentUsage,
    totalUsageLimit: rawBillingData.totalUsageLimit,
    warningThresholdPercent: rawBillingData.warningThresholdPercent,
    minimumUsageLimit: rawBillingData.minimumUsageLimit,
    averageUsagePerMember: rawBillingData.averageUsagePerMember,
    billingPeriodStart: rawBillingData.billingPeriodStart?.toISOString() || null,
    billingPeriodEnd: rawBillingData.billingPeriodEnd?.toISOString() || null,
    members: members.map((member) => ({
      ...member,
      joinedAt: member.joinedAt?.toISOString() ?? null,
      lastActive: member.lastActive?.toISOString() || null,
    })),
    billingBlocked: rawBillingData.billingBlocked,
  }
}

/**
 * Unified Billing Endpoint
 */
export async function GET(request: NextRequest) {
  const session = await getSession()

  try {
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const context = searchParams.get('context') || 'user'
    const contextId = searchParams.get('id')

    // Validate context parameter
    if (!['user', 'organization'].includes(context)) {
      return NextResponse.json(
        { error: 'Invalid context. Must be "user" or "organization"' },
        { status: 400 }
      )
    }

    // For organization context, require contextId
    if (context === 'organization' && !contextId) {
      return NextResponse.json(
        { error: 'Organization ID is required when context=organization' },
        { status: 400 }
      )
    }

    const billingGate = await getBillingGateState()
    let billingData

    if (context === 'user') {
      // `context=user` must always preserve the personal billing contract used by the
      // existing subscription hooks and stores. Organization billing is exposed only
      // through the explicit organization context endpoint.
      const [summary, stats, userRows] = await Promise.all([
        getSimplifiedBillingSummary(session.user.id),
        db
          .select({ blocked: userStats.billingBlocked })
          .from(userStats)
          .where(eq(userStats.userId, session.user.id))
          .limit(1),
        db
          .select({ stripeCustomerId: user.stripeCustomerId })
          .from(user)
          .where(eq(user.id, session.user.id))
          .limit(1),
      ])
      const hasPaymentMethodOnFile =
        summary.tier.hasStripeMonthlyPriceId || summary.tier.canEditUsageLimit
          ? await getPersonalHasPaymentMethodOnFile({
              stripeConfigured: billingGate.stripeConfigured,
              stripeCustomerId: userRows[0]?.stripeCustomerId ?? null,
              stripeSubscriptionId: summary.stripeSubscriptionId,
              userId: session.user.id,
            })
          : false

      billingData = {
        ...summary,
        billingEnabled: billingGate.billingEnabled,
        billingBlocked: stats.length > 0 ? !!stats[0].blocked : false,
        hasPaymentMethodOnFile,
      }
    } else {
      const userRole = await getOrganizationMemberRole(contextId!, session.user.id)

      if (!userRole) {
        return NextResponse.json(
          { error: 'Access denied - not a member of this organization' },
          { status: 403 }
        )
      }

      // Get organization-specific billing
      const rawBillingData = await getOrganizationBillingData(contextId!)

      if (!rawBillingData) {
        return NextResponse.json(
          { error: 'Organization not found or access denied' },
          { status: 404 }
        )
      }

      billingData = toOrganizationBillingPayload(
        rawBillingData,
        billingGate.billingEnabled,
        userRole
      )

      return NextResponse.json({
        success: true,
        context,
        billingEnabled: billingGate.billingEnabled,
        data: billingData,
        userRole,
        billingBlocked: billingData.billingBlocked,
      })
    }

    return NextResponse.json({
      success: true,
      context,
      billingEnabled: billingGate.billingEnabled,
      data: billingData,
    })
  } catch (error) {
    logger.error('Failed to get billing data', {
      userId: session?.user?.id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
