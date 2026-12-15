import { db, organization } from '@tradinggoose/db'
import { eq } from 'drizzle-orm'
import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { authorizeSubscriptionReference } from '@/lib/billing/authorization'
import { BILLING_DISABLED_ERROR, getBillingGateState } from '@/lib/billing/settings'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getStoredStripeUserCustomerId } from '@/lib/billing/stripe-customers'
import { createBillingManagementPortalSession } from '@/lib/billing/stripe-portal'
import { createLogger } from '@/lib/logs/console/logger'
import { getBaseUrl } from '@/lib/urls/utils'

const logger = createLogger('BillingPortal')

export async function POST(request: Request) {
  const session = await getSession()

  try {
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { billingEnabled } = await getBillingGateState()

    if (!billingEnabled) {
      return NextResponse.json({ error: BILLING_DISABLED_ERROR }, { status: 409 })
    }

    const body = await request
      .text()
      .then((text) => JSON.parse(text || '{}'))
      .catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return NextResponse.json({ error: 'Invalid billing portal request' }, { status: 400 })

    const stripe = requireStripeClient()
    let customerId: string | null | undefined
    if (body.organizationId !== undefined) {
      if (
        typeof body.organizationId !== 'string' ||
        !body.organizationId ||
        !(await authorizeSubscriptionReference(session.user.id, {
          referenceType: 'organization',
          referenceId: body.organizationId,
        }))
      )
        return NextResponse.json({ error: 'Team owner access required' }, { status: 403 })
      const [team] = await db
        .select({ stripeCustomerId: organization.stripeCustomerId })
        .from(organization)
        .where(eq(organization.id, body.organizationId))
        .limit(1)
      customerId = team?.stripeCustomerId
    } else {
      customerId = await getStoredStripeUserCustomerId(session.user.id)
    }
    if (!customerId)
      return NextResponse.json({ error: 'Billing customer not found' }, { status: 404 })

    const portal = await createBillingManagementPortalSession(stripe, {
      customer: customerId,
      return_url: `${getBaseUrl()}/workspace`,
    })

    return NextResponse.json({ url: portal.url })
  } catch (error) {
    logger.error('Failed to create billing portal session', { error })
    return NextResponse.json({ error: 'Failed to create billing portal session' }, { status: 500 })
  }
}
