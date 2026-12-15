import { getAuthStateVerificationIdentifier, type StateData } from 'better-auth'
import { toNextJsHandler } from 'better-auth/next-js'
import {
  auth,
  createOAuthAuth,
  handleProfileWriteWithAuth,
  handleStripeWebhookWithAuth,
} from '@/lib/auth'
import { getBillingTierById } from '@/lib/billing/tiers'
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

export const handleAuthRequest = async (request: Request) => {
  const pathname = new URL(request.url).pathname

  if (request.method === 'POST' && APP_OWNED_AUTH_POST_PATHS.has(pathname)) {
    return Response.json({ error: 'Not found' }, { status: 404 })
  }

  if (request.method === 'POST' && pathname === '/api/auth/stripe/webhook') {
    return handleStripeWebhookWithAuth(request)
  }

  if (
    request.method === 'POST' &&
    (pathname === '/api/auth/organization/create' || pathname === '/api/auth/update-user')
  ) {
    return handleProfileWriteWithAuth(request)
  }

  if (request.method === 'POST' && pathname === SUBSCRIPTION_UPGRADE_PATH) {
    const body = await request
      .clone()
      .json()
      .catch(() => null)
    const id = typeof body?.referenceId === 'string' && body.referenceId.trim()
    if (!id || typeof body.plan !== 'string') return auth.handler(request)
    const tier = await getBillingTierById(body.plan.trim())
    // Only activated tiers have immutable owners. Drafts can activate before native dispatch.
    const owner = tier?.status === 'active' ? tier.ownerType : undefined
    return withOrganizationAdmission(
      {
        userId: owner === 'organization' ? undefined : id,
        organizationId: owner === 'user' ? undefined : id,
      },
      () => auth.handler(request)
    )
  }

  const isCallback = pathname.startsWith('/api/auth/callback/')
  if (
    !isCallback &&
    pathname !== '/api/auth/link-social' &&
    pathname !== '/api/auth/sign-in/social'
  ) {
    return auth.handler(request)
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
  if (isSignInOAuthProviderId(providerId)) return auth.handler(request)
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
    () => createOAuthAuth(providerId, providerCredentials, Boolean(link)).handler(request),
    credentials
  )
}

export const { GET, POST } = toNextJsHandler(handleAuthRequest)
