import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { authorizeSubscriptionReference } from '@/lib/billing/authorization'
import { BILLING_DISABLED_ERROR, getBillingGateState } from '@/lib/billing/settings'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { resolveBillingCustomer } from '@/lib/billing/stripe-customers'
import { createBillingManagementPortalSession } from '@/lib/billing/stripe-portal'
import { createLogger } from '@/lib/logs/console/logger'
import { withOrganizationAdmission } from '@/lib/organization/admission'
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

    const team = body.organizationId !== undefined
    const reference = team
      ? { referenceType: 'organization' as const, referenceId: body.organizationId }
      : { referenceType: 'user' as const, referenceId: session.user.id }
    const forbidden = () =>
      NextResponse.json({ error: 'Team owner access required' }, { status: 403 })
    if (
      team &&
      (typeof reference.referenceId !== 'string' ||
        !reference.referenceId ||
        !(await authorizeSubscriptionReference(session.user.id, reference)))
    )
      return forbidden()

    const stripe = requireStripeClient()
    const { customerId } = await resolveBillingCustomer(stripe, reference)
    if (!customerId)
      return NextResponse.json({ error: 'Billing customer not found' }, { status: 404 })

    const issue = async () => {
      const portal = await createBillingManagementPortalSession(stripe, {
        customer: customerId,
        return_url: `${getBaseUrl()}/workspace`,
      })
      return NextResponse.json({ url: portal.url })
    }
    if (!team) return await issue()
    return await withOrganizationAdmission({ organizationId: reference.referenceId }, async (tx) =>
      (await authorizeSubscriptionReference(session.user.id, reference, tx)) ? issue() : forbidden()
    )
  } catch (error) {
    logger.error('Failed to create billing portal session', { error })
    return NextResponse.json({ error: 'Failed to create billing portal session' }, { status: 500 })
  }
}
