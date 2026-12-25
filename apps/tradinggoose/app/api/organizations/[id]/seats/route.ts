import { db } from '@tradinggoose/db'
import { member } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { BILLING_DISABLED_ERROR, getBillingGateState } from '@/lib/billing/settings'
import { getOrganizationSeatInfo } from '@/lib/billing/validation/seat-management'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('OrganizationSeatsAPI')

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

    const data = await getOrganizationSeatInfo(organizationId)
    if (!data) return NextResponse.json({ error: 'No active subscription found' }, { status: 404 })
    return NextResponse.json({ success: true, data })
  } catch (error) {
    const { id: organizationId } = await params
    logger.error('Failed to get organization seats', {
      organizationId,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
