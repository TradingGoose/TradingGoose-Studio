import { db } from '@tradinggoose/db'
import { member, subscription } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { BILLING_DISABLED_ERROR, getBillingGateState } from '@/lib/billing/settings'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getSeatOccupancy } from '@/lib/billing/validation/seat-management'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'

const logger = createLogger('OrganizationSeatsAPI')

const updateSeatsSchema = z.object({
  seats: z.number().int().min(1, 'Minimum 1 seat required'),
})

/**
 * PUT /api/organizations/[id]/seats
 * Update organization seat count using Stripe's subscription.update API.
 * This is the recommended approach for per-seat billing changes.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (!(await getBillingGateState()).billingEnabled) {
      return NextResponse.json({ error: BILLING_DISABLED_ERROR }, { status: 409 })
    }

    const { id: organizationId } = await params
    const body = await request.json()

    const validation = updateSeatsSchema.safeParse(body)
    if (!validation.success) {
      const firstError = validation.error.issues[0]
      return NextResponse.json({ error: firstError.message }, { status: 400 })
    }

    const { seats: newSeatCount } = validation.data

    return await withOrganizationAdmission({ organizationId }, async (tx) => {
      const memberEntry = await tx
        .select()
        .from(member)
        .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
        .limit(1)

      if (memberEntry.length === 0) {
        return NextResponse.json(
          { error: 'Forbidden - Not a member of this organization' },
          { status: 403 }
        )
      }

      if (memberEntry[0].role !== 'owner') {
        return NextResponse.json(
          { error: 'Forbidden - Organization owner access required' },
          { status: 403 }
        )
      }

      // Get the organization's subscription
      const orgSubscription = await getOrganizationSubscription(organizationId, tx)

      if (!orgSubscription) {
        return NextResponse.json({ error: 'No active subscription found' }, { status: 404 })
      }

      if (
        orgSubscription.tier.ownerType !== 'organization' ||
        orgSubscription.tier.seatMode !== 'adjustable'
      ) {
        return NextResponse.json(
          { error: 'Seat changes are only available for adjustable-seat billing tiers' },
          { status: 400 }
        )
      }

      const seatCount = orgSubscription.tier.seatCount ?? 1
      const seatMaximum = orgSubscription.tier.seatMaximum

      if (newSeatCount < seatCount) {
        return NextResponse.json(
          { error: `Minimum ${seatCount} seat${seatCount === 1 ? '' : 's'} required` },
          { status: 400 }
        )
      }

      if (seatMaximum !== null && newSeatCount > seatMaximum) {
        return NextResponse.json(
          { error: `Maximum ${seatMaximum} seats allowed for this tier` },
          { status: 400 }
        )
      }

      if (!orgSubscription.stripeSubscriptionId) {
        return NextResponse.json(
          { error: 'No Stripe subscription found for this organization' },
          { status: 400 }
        )
      }

      const occupiedSeats = (await getSeatOccupancy(organizationId, tx)).occupied

      if (newSeatCount < occupiedSeats) {
        return NextResponse.json(
          {
            error: `Cannot reduce seats below current occupied seat count (${occupiedSeats})`,
            occupiedSeats,
          },
          { status: 400 }
        )
      }

      const currentSeats = Math.max(orgSubscription.seats || seatCount || 1, 1)

      // If no change, return early
      if (newSeatCount === currentSeats) {
        return NextResponse.json({
          success: true,
          message: 'No change in seat count',
          data: {
            seats: currentSeats,
            stripeSubscriptionId: orgSubscription.stripeSubscriptionId,
          },
        })
      }

      const stripe = requireStripeClient()

      // Get the Stripe subscription to find the subscription item ID
      const stripeSubscription = await stripe.subscriptions.retrieve(
        orgSubscription.stripeSubscriptionId
      )

      if (stripeSubscription.status !== 'active') {
        return NextResponse.json({ error: 'Stripe subscription is not active' }, { status: 400 })
      }

      // Find the single Stripe subscription item that represents this adjustable-seat tier.
      const subscriptionItem = stripeSubscription.items.data[0]

      if (!subscriptionItem) {
        return NextResponse.json(
          { error: 'No subscription item found in Stripe subscription' },
          { status: 500 }
        )
      }

      logger.info('Updating Stripe subscription quantity', {
        organizationId,
        stripeSubscriptionId: orgSubscription.stripeSubscriptionId,
        subscriptionItemId: subscriptionItem.id,
        currentSeats,
        newSeatCount,
        userId: session.user.id,
      })

      // Update the subscription item quantity using Stripe's recommended approach
      // This will automatically prorate the billing
      const updatedSubscription = await stripe.subscriptions.update(
        orgSubscription.stripeSubscriptionId,
        {
          items: [
            {
              id: subscriptionItem.id,
              quantity: newSeatCount,
            },
          ],
          proration_behavior: 'create_prorations', // Stripe's default - charge/credit immediately
        }
      )

      // Update our local database to reflect the change
      // Note: This will also be updated via webhook, but we update immediately for UX
      await tx
        .update(subscription)
        .set({
          seats: newSeatCount,
        })
        .where(eq(subscription.id, orgSubscription.id))

      logger.info('Successfully updated seat count', {
        organizationId,
        stripeSubscriptionId: orgSubscription.stripeSubscriptionId,
        oldSeats: currentSeats,
        newSeats: newSeatCount,
        updatedBy: session.user.id,
        prorationBehavior: 'create_prorations',
      })

      return NextResponse.json({
        success: true,
        message:
          newSeatCount > currentSeats
            ? `Added ${newSeatCount - currentSeats} seat(s). Your billing has been adjusted.`
            : `Removed ${currentSeats - newSeatCount} seat(s). You'll receive a prorated credit.`,
        data: {
          seats: newSeatCount,
          previousSeats: currentSeats,
          stripeSubscriptionId: updatedSubscription.id,
          stripeStatus: updatedSubscription.status,
        },
      })
    })
  } catch (error) {
    const { id: organizationId } = await params

    // Handle Stripe-specific errors
    if (error instanceof Error && 'type' in error) {
      const stripeError = error as any
      logger.error('Stripe error updating seats', {
        organizationId,
        type: stripeError.type,
        code: stripeError.code,
        message: stripeError.message,
      })

      return NextResponse.json(
        {
          error: stripeError.message || 'Failed to update seats in Stripe',
          code: stripeError.code,
        },
        { status: 400 }
      )
    }

    logger.error('Failed to update organization seats', {
      organizationId,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * GET /api/organizations/[id]/seats
 * Get current seat information for an organization
 */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    if (!(await getBillingGateState()).billingEnabled) {
      return NextResponse.json({ error: BILLING_DISABLED_ERROR }, { status: 409 })
    }

    const { id: organizationId } = await params

    // Verify user has access to this organization
    const memberEntry = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, organizationId), eq(member.userId, session.user.id)))
      .limit(1)

    if (memberEntry.length === 0) {
      return NextResponse.json(
        { error: 'Forbidden - Not a member of this organization' },
        { status: 403 }
      )
    }

    const orgSubscription = await getOrganizationSubscription(organizationId)

    if (!orgSubscription) {
      return NextResponse.json({ error: 'No active subscription found' }, { status: 404 })
    }

    const maxSeats = Math.max(orgSubscription.seats || orgSubscription.tier.seatCount || 1, 1)
    const seatOccupancy = await getSeatOccupancy(organizationId)
    const usedSeats = seatOccupancy.occupied
    const availableSeats = Math.max(0, maxSeats - usedSeats)

    return NextResponse.json({
      success: true,
      data: {
        maxSeats,
        usedSeats,
        memberSeats: seatOccupancy.members,
        pendingInvitations: seatOccupancy.pending,
        availableSeats,
        tier: orgSubscription.tier.displayName,
        canModifySeats:
          orgSubscription.tier.ownerType === 'organization' &&
          orgSubscription.tier.seatMode === 'adjustable',
        seatMode: orgSubscription.tier.seatMode,
        seatMaximum: orgSubscription.tier.seatMaximum,
      },
    })
  } catch (error) {
    const { id: organizationId } = await params
    logger.error('Failed to get organization seats', {
      organizationId,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
