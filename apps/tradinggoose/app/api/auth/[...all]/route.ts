import { getAuthStateVerificationIdentifier, type StateData } from 'better-auth'
import { toNextJsHandler } from 'better-auth/next-js'
import {
  auth,
  createOAuthAuth,
  createOrganizationWithAuth,
  getSession,
  handleStripeWebhookWithAuth,
} from '@/lib/auth'
import { authorizeSubscriptionReference } from '@/lib/billing/authorization'
import { getActiveSubscriptionForReference } from '@/lib/billing/core/subscription'
import { hasPrivateBillingTierAccess } from '@/lib/billing/private-tier-access'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getStoredStripeUserCustomerId } from '@/lib/billing/stripe-customers'
import { ensurePlanChangePortalConfiguration } from '@/lib/billing/stripe-portal'
import { BILLING_ACTIVE_SUBSCRIPTION_STATUSES } from '@/lib/billing/subscriptions/utils'
import { getBillingTierById } from '@/lib/billing/tiers'
import { getOccupiedSeatCount } from '@/lib/billing/validation/seat-management'
import { isSignInOAuthProviderId } from '@/lib/oauth'
import { ROBINHOOD_OAUTH_CALLBACK_PATH } from '@/lib/oauth/robinhood-constants'
import {
  loadSystemOAuthClientCredentials,
  runWithSystemOAuthClientCredentials,
} from '@/lib/oauth/system-managed-config'
import { withOrganizationAdmission } from '@/lib/organization/admission'

export const dynamic = 'force-dynamic'

const SUBSCRIPTION_UPGRADE_PATH = '/api/auth/subscription/upgrade'
const APP_OWNED_AUTH_POST_PATHS = new Set([
  '/api/auth/organization/update',
  '/api/auth/organization/cancel-invitation',
  '/api/auth/subscription/cancel',
  '/api/auth/subscription/billing-portal',
  '/api/auth/organization/invite-member',
  '/api/auth/organization/update-member-role',
  '/api/auth/organization/remove-member',
  '/api/auth/organization/leave',
  '/api/auth/organization/delete',
  '/api/auth/organization/accept-invitation',
])

async function getExplicitLinkContext(providerId: string, state: string | null) {
  if (!state) return null
  const { internalAdapter } = await auth.$context
  const record = await internalAdapter.findVerificationValue(
    getAuthStateVerificationIdentifier(state)
  )
  if (!record) return null
  const stored: StateData = JSON.parse(record.value)
  return stored.link?.userId && stored.serverContext?.providerId === providerId
    ? stored.serverContext
    : null
}

async function prepareSubscriptionUpgrade(request: Request): Promise<Request | Response> {
  const parsedBody = await request
    .clone()
    .json()
    .catch(() => null)
  const body: Record<string, unknown> =
    parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {}
  let preparedBody = { ...body }
  const billingTierId = typeof body.plan === 'string' ? body.plan.trim() : ''
  const referenceId = typeof body.referenceId === 'string' ? body.referenceId.trim() : ''
  const requestedSubscriptionId =
    typeof body.subscriptionId === 'string' ? body.subscriptionId.trim() : ''
  const requestedSeats = typeof body.seats === 'number' ? body.seats : null

  if (!billingTierId) {
    return Response.json({ error: 'Billing tier is required' }, { status: 400 })
  }

  const session = await getSession(request.headers)
  if (!session?.user?.id) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const tier = await getBillingTierById(billingTierId)
  if (!tier || tier.status !== 'active') {
    return Response.json({ error: 'Billing tier is unavailable' }, { status: 403 })
  }

  preparedBody.customerType = tier.ownerType === 'organization' ? 'organization' : 'user'

  if (!referenceId) {
    return Response.json({ error: 'Billing subject does not match the tier' }, { status: 403 })
  }

  const canManageReference = await authorizeSubscriptionReference(session.user.id, {
    referenceType: tier.ownerType,
    referenceId,
  })
  if (!canManageReference) {
    return Response.json({ error: 'Billing subject does not match the tier' }, { status: 403 })
  }

  if (!tier.isPublic && !(await hasPrivateBillingTierAccess(session.user.id, tier.id))) {
    return Response.json({ error: 'Billing tier is unavailable' }, { status: 403 })
  }

  if (tier.ownerType === 'user' && body.seats !== undefined && body.seats !== 1) {
    return Response.json(
      { error: 'Personal subscriptions require exactly one seat' },
      { status: 400 }
    )
  }

  const existingSubscription = await getActiveSubscriptionForReference({
    referenceType: tier.ownerType,
    referenceId,
  })
  if (
    requestedSubscriptionId &&
    requestedSubscriptionId !== existingSubscription?.stripeSubscriptionId
  ) {
    return Response.json(
      { error: 'Subscription does not match the billing subject' },
      { status: 403 }
    )
  }
  const activeStripeSubscriptionId =
    existingSubscription?.stripeSubscriptionId &&
    BILLING_ACTIVE_SUBSCRIPTION_STATUSES.includes(
      existingSubscription.status as (typeof BILLING_ACTIVE_SUBSCRIPTION_STATUSES)[number]
    )
      ? existingSubscription.stripeSubscriptionId
      : null
  if (existingSubscription?.stripeSubscriptionId && !activeStripeSubscriptionId) {
    return Response.json(
      { error: 'Resolve the current subscription before changing plans' },
      { status: 409 }
    )
  }
  if (activeStripeSubscriptionId) {
    if (
      tier.ownerType === 'user' &&
      existingSubscription?.stripeCustomerId !==
        (await getStoredStripeUserCustomerId(session.user.id))
    ) {
      return Response.json(
        { error: 'Subscription billing customer does not match user' },
        { status: 403 }
      )
    }
    preparedBody = { ...preparedBody, subscriptionId: activeStripeSubscriptionId }
  }
  if (tier.ownerType === 'organization') {
    if (!Number.isSafeInteger(requestedSeats) || requestedSeats === null || requestedSeats < 1) {
      return Response.json({ error: 'Organization seat count is required' }, { status: 400 })
    }

    const occupiedSeats = await getOccupiedSeatCount(referenceId)
    const tierMinimumSeats = Math.max(tier.seatCount ?? 1, 1)
    const currentTierLicensedSeats =
      existingSubscription?.tier.id === tier.id
        ? Math.max(existingSubscription.seats ?? existingSubscription.tier.seatCount ?? 1, 1)
        : 0
    const authorizedSeats = Math.max(
      requestedSeats,
      tierMinimumSeats,
      occupiedSeats,
      currentTierLicensedSeats
    )

    const tierMaximumSeats = tier.seatMode === 'fixed' ? tierMinimumSeats : tier.seatMaximum
    if (tierMaximumSeats !== null && authorizedSeats > tierMaximumSeats) {
      return Response.json(
        { error: `Organization plan supports at most ${tierMaximumSeats} seats` },
        { status: 409 }
      )
    }

    if (authorizedSeats !== requestedSeats) {
      preparedBody = { ...preparedBody, seats: authorizedSeats }
    }
  }
  if (activeStripeSubscriptionId) {
    try {
      await ensurePlanChangePortalConfiguration(requireStripeClient())
    } catch {
      return Response.json({ error: 'Stripe Billing Portal is unavailable' }, { status: 503 })
    }
  }

  const headers = new Headers(request.headers)
  headers.delete('content-length')
  headers.set('content-type', 'application/json')
  return new Request(request, {
    headers,
    body: JSON.stringify(preparedBody),
  })
}

export const handleAuthRequest = async (request: Request) => {
  const pathname = new URL(request.url).pathname
  const requestToHandle = request

  if (request.method === 'POST' && APP_OWNED_AUTH_POST_PATHS.has(pathname)) {
    return Response.json({ error: 'Not found' }, { status: 404 })
  }

  if (request.method === 'POST' && pathname === '/api/auth/stripe/webhook') {
    return handleStripeWebhookWithAuth(request)
  }

  if (request.method === 'POST' && pathname === '/api/auth/organization/create') {
    return createOrganizationWithAuth(request)
  }

  if (request.method === 'POST' && pathname === SUBSCRIPTION_UPGRADE_PATH) {
    const body = await request
      .clone()
      .json()
      .catch(() => null)
    const tier = typeof body?.plan === 'string' ? await getBillingTierById(body.plan.trim()) : null
    const dispatch = async () => {
      const prepared = await prepareSubscriptionUpgrade(request)
      return prepared instanceof Response ? prepared : auth.handler(prepared)
    }
    return tier?.ownerType === 'organization' &&
      typeof body?.referenceId === 'string' &&
      body.referenceId.trim()
      ? withOrganizationAdmission({ organizationId: body.referenceId.trim() }, dispatch)
      : dispatch()
  }

  const isCallback = pathname.startsWith('/api/auth/callback/')
  if (
    !isCallback &&
    pathname !== '/api/auth/link-social' &&
    pathname !== '/api/auth/sign-in/social'
  ) {
    return auth.handler(requestToHandle)
  }

  const providerId = isCallback
    ? pathname.split('/').at(-1)
    : (
        await request
          .clone()
          .json()
          .catch(() => null)
      )?.provider
  if (typeof providerId !== 'string' || !providerId) {
    return Response.json({ error: 'OAuth provider is not configured' }, { status: 400 })
  }
  if (isSignInOAuthProviderId(providerId)) return auth.handler(requestToHandle)
  const credentials = await loadSystemOAuthClientCredentials([providerId])
  const providerCredentials = credentials[providerId]
  if (!providerCredentials) {
    return Response.json({ error: 'OAuth provider is not configured' }, { status: 400 })
  }

  const link = isCallback
    ? await getExplicitLinkContext(providerId, new URL(request.url).searchParams.get('state'))
    : null
  if (providerId === 'robinhood') {
    if (request.method === 'GET' && pathname === ROBINHOOD_OAUTH_CALLBACK_PATH) {
      if (typeof link?.robinhoodClientId !== 'string' || !link.robinhoodClientId) {
        return Response.json({ error: 'Robinhood OAuth connection expired' }, { status: 400 })
      }
      providerCredentials.clientId = link.robinhoodClientId
    } else if (request.method !== 'POST' || pathname !== '/api/auth/link-social') {
      return Response.json({ error: 'OAuth provider is not configured' }, { status: 400 })
    }
  }
  return runWithSystemOAuthClientCredentials(
    () => createOAuthAuth(providerId, providerCredentials, Boolean(link)).handler(requestToHandle),
    credentials
  )
}

export const { GET, POST } = toNextJsHandler(handleAuthRequest)
