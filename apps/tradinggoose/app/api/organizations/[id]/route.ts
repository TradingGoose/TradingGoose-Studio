import { db, member, organization } from '@tradinggoose/db'
import { isAPIError } from 'better-auth/api'
import { and, eq } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { createProfileAuth, getSession } from '@/lib/auth'
import { lockBillingAccount, selectUsageOwner } from '@/lib/billing/core/subscription'
import { billOverage, closeUsagePeriod, type UsageMetadata } from '@/lib/billing/usage-accrual'
import {
  getOrganizationSeatAnalytics,
  getOrganizationSeatInfo,
} from '@/lib/billing/validation/seat-management'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'
import { validateSlug } from '@/lib/organization/utils'
import { profileImageWrite, removeUnusedProfileImage } from '@/lib/uploads/contexts/profile-images'
import { assertOrganizationCanBeDeleted } from '@/lib/workspaces/billing-owner'

const logger = createLogger('OrganizationAPI')

/**
 * GET /api/organizations/[id]
 * Get organization details including settings and seat information
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params
    const url = new URL(request.url)
    const includeSeats = url.searchParams.get('include') === 'seats'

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

    // Get organization data
    const organizationEntry = await db
      .select()
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1)

    if (organizationEntry.length === 0) {
      return NextResponse.json({ error: 'Organization not found' }, { status: 404 })
    }

    const userRole = memberEntry[0].role
    const hasAdminAccess = ['owner', 'admin'].includes(userRole)

    const response: any = {
      success: true,
      data: {
        id: organizationEntry[0].id,
        name: organizationEntry[0].name,
        slug: organizationEntry[0].slug,
        logo: organizationEntry[0].logo,
        metadata: organizationEntry[0].metadata,
        createdAt: organizationEntry[0].createdAt,
        updatedAt: organizationEntry[0].updatedAt,
      },
      userRole,
      hasAdminAccess,
    }

    // Include seat information if requested
    if (includeSeats) {
      const seatInfo = await getOrganizationSeatInfo(organizationId)
      if (seatInfo) {
        response.data.seats = seatInfo
      }

      // Include analytics for admins
      if (hasAdminAccess) {
        const analytics = await getOrganizationSeatAnalytics(organizationId)
        if (analytics) {
          response.data.seatAnalytics = analytics
        }
      }
    }

    return NextResponse.json(response)
  } catch (error) {
    logger.error('Failed to get organization', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * PUT /api/organizations/[id]
 * Update organization settings
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params
    const body = await request.json()
    const { name, slug, logo } = body

    // Verify user has admin access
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

    if (!['owner', 'admin'].includes(memberEntry[0].role)) {
      return NextResponse.json({ error: 'Forbidden - Admin access required' }, { status: 403 })
    }

    // Handle settings update
    if (name !== undefined || slug !== undefined || logo !== undefined) {
      // Validate required fields
      if (name !== undefined && (!name || typeof name !== 'string' || name.trim().length === 0)) {
        return NextResponse.json({ error: 'Organization name is required' }, { status: 400 })
      }

      if (slug !== undefined && (!slug || typeof slug !== 'string' || slug.trim().length === 0)) {
        return NextResponse.json({ error: 'Organization slug is required' }, { status: 400 })
      }

      // Validate slug format
      if (slug !== undefined) {
        if (!validateSlug(slug.trim())) {
          return NextResponse.json(
            {
              error: 'Slug can only contain lowercase letters, numbers, hyphens, and underscores',
            },
            { status: 400 }
          )
        }
      }

      // Build update object with only provided fields
      const updateData: { name?: string; slug?: string; logo?: string | null } = {}
      if (name !== undefined) updateData.name = name.trim()
      if (slug !== undefined) updateData.slug = slug.trim()
      if (logo !== undefined) updateData.logo = logo === '' ? null : logo

      const { updatedOrg, previousLogo } = await withOrganizationAdmission(
        { organizationId, ...(updateData.slug && { slug: updateData.slug }) },
        async (tx) => {
          const [previous] =
            logo !== undefined
              ? await tx
                  .select({ logo: organization.logo })
                  .from(organization)
                  .where(eq(organization.id, organizationId))
                  .limit(1)
              : []
          const updatedOrg = await profileImageWrite.run({ tx, previousLogo: previous?.logo }, () =>
            createProfileAuth(tx).api.updateOrganization({
              headers: request.headers,
              body: { organizationId, data: updateData },
            })
          )
          return { updatedOrg, previousLogo: previous?.logo }
        }
      )

      if (!updatedOrg)
        return NextResponse.json({ error: 'Organization not found' }, { status: 404 })
      if (logo !== undefined && previousLogo !== updatedOrg.logo)
        await removeUnusedProfileImage(previousLogo)

      logger.info('Organization settings updated', {
        organizationId,
        updatedBy: session.user.id,
        changes: { name, slug, logo },
      })

      return NextResponse.json({
        success: true,
        message: 'Organization updated successfully',
        data: {
          id: updatedOrg.id,
          name: updatedOrg.name,
          slug: updatedOrg.slug,
          logo: updatedOrg.logo,
          updatedAt: updatedOrg.updatedAt,
        },
      })
    }

    return NextResponse.json({ error: 'No valid fields provided for update' }, { status: 400 })
  } catch (error) {
    if (isAPIError(error))
      return NextResponse.json(
        { error: error.message, code: error.body?.code },
        { status: error.statusCode }
      )
    logger.error('Failed to update organization', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * DELETE /api/organizations/[id]
 * Delete an organization when it no longer owns any billing responsibilities.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getSession()

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { id: organizationId } = await params

    let current: UsageMetadata['usageSubscription']
    const response = await withOrganizationAdmission({ organizationId }, async (tx) => {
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

      if (!['owner', 'admin'].includes(memberEntry[0].role)) {
        return NextResponse.json({ error: 'Forbidden - Admin access required' }, { status: 403 })
      }

      const payer = { referenceType: 'organization', referenceId: organizationId } as const
      await lockBillingAccount(tx, payer)
      try {
        await assertOrganizationCanBeDeleted(organizationId, tx)
      } catch (error) {
        if (error instanceof Error) {
          return NextResponse.json({ error: error.message }, { status: 409 })
        }
        throw error
      }

      // Native deletion cascades the payer and member ledgers.
      const [owner] = await selectUsageOwner(payer, tx).for('update')
      current = (owner?.metadata as UsageMetadata | undefined)?.usageSubscription
      if (current) await closeUsagePeriod(current, tx)

      await createProfileAuth(tx).api.deleteOrganization({
        headers: request.headers,
        body: { organizationId },
      })

      return NextResponse.json({ success: true })
    })
    if (response.ok) {
      if (current) await billOverage(current)
      logger.info('Organization deleted', {
        organizationId,
        deletedBy: session.user.id,
      })
    }

    return response
  } catch (error) {
    if (isAPIError(error))
      return NextResponse.json({ error: error.message }, { status: error.statusCode })
    logger.error('Failed to delete organization', {
      organizationId: (await params).id,
      error,
    })

    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
