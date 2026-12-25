import { createHash } from 'node:crypto'
import { toUSVString } from 'node:util'
import { sso } from '@better-auth/sso'
import { stripe } from '@better-auth/stripe'
import { db } from '@tradinggoose/db'
import * as schema from '@tradinggoose/db/schema'
import { betterAuth, parseState } from 'better-auth'
import {
  APIError,
  createAuthMiddleware,
  getAuthoritativeSessionFromCtx,
  getOAuthState,
} from 'better-auth/api'
import { nextCookies } from 'better-auth/next-js'
import { emailOTP, genericOAuth, oneTimeToken, organization, username } from 'better-auth/plugins'
import type { GenericOAuthConfig } from 'better-auth/plugins/generic-oauth'

/** OAuth2 token type extracted from better-auth's GenericOAuthConfig */
type OAuthTokens = Parameters<NonNullable<GenericOAuthConfig['getUserInfo']>>[0]

import { adminAc, defaultAc, defaultRoles } from 'better-auth/plugins/organization/access'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import { headers } from 'next/headers'
import type Stripe from 'stripe'
import {
  getEmailSubject,
  renderInvitationEmail,
  renderOTPEmail,
  renderPasswordResetEmail,
} from '@/components/emails/render-email'
import { authDatabase, nativeAuthDatabase } from '@/lib/auth/database'
import { emailChangeDeliveryFailed, hashEmailChangeIdentifier } from '@/lib/auth/email-change'
import { authorizeSubscriptionReference } from '@/lib/billing/authorization'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { hasOrganizationMembership } from '@/lib/billing/core/organization'
import {
  ensureDefaultUserSubscription,
  getActiveSubscriptionForReference,
} from '@/lib/billing/core/subscription'
import { getBetterAuthPlansConfig, teamPlan } from '@/lib/billing/plans'
import { hasPrivateBillingTierAccess } from '@/lib/billing/private-tier-access'
import { BILLING_DISABLED_ERROR, getBillingGateState } from '@/lib/billing/settings'
import { withPortalConfiguration } from '@/lib/billing/stripe-portal'
import {
  isActiveOrTrialing,
  isTerminalSubscription,
  retrieveSubscription,
  stripeId,
} from '@/lib/billing/subscriptions/utils'
import {
  type BillingTierRecord,
  getBillingTierById,
  getResolvableStripeBillingTiers,
} from '@/lib/billing/tiers'
import {
  lockUsageSubscription,
  resumeOverageInvoices,
  retainedStripeSubscription,
  retryPeriodCollection,
} from '@/lib/billing/usage-accrual'
import { handleInvoicePayment } from '@/lib/billing/webhooks/invoices'
import {
  handleSubscriptionChange,
  isRosterUpdate,
  type SubscriptionDelivery,
  syncOrganizationSeats,
} from '@/lib/billing/webhooks/subscription'
import { resolveEmailLocale } from '@/lib/email/locale'
import { addVerifiedUserEmailToAudience, sendEmail } from '@/lib/email/mailer'
import { quickValidateEmail } from '@/lib/email/validation'
import { env, getEnv } from '@/lib/env'
import {
  isEmailVerificationEnabled,
  isHosted,
  needsSignupEmailVerification,
} from '@/lib/environment'
import { createLogger } from '@/lib/logs/console/logger'
import {
  getCanonicalScopesForProvider,
  getMicrosoftRefreshTokenExpiry,
  HUBSPOT_OAUTH_SCOPES,
  isMicrosoftProvider,
  MICROSOFT_PROVIDERS,
  OAUTH_PROVIDERS,
} from '@/lib/oauth'
import { registerRobinhoodOAuthClient } from '@/lib/oauth/robinhood'
import {
  getRobinhoodOAuthRedirectUri,
  ROBINHOOD_OAUTH_RESOURCE,
} from '@/lib/oauth/robinhood-constants'
import {
  getSystemOAuthClientCredentialsForRequest,
  type SystemOAuthClientCredentials,
  setSystemOAuthClientIdForRequest,
} from '@/lib/oauth/system-managed-config'
import { getOrganizationAccessState } from '@/lib/organization/access'
import {
  ORGANIZATION_MEMBERSHIP_LIMIT,
  type OrganizationTransaction,
  withOrganizationAdmission,
  withSubscriptionAdmission,
} from '@/lib/organization/admission'
import { validateSlug } from '@/lib/organization/utils'
import { getRegistrationEligibility, markWaitlistEntrySignedUp } from '@/lib/registration/service'
import {
  REGISTRATION_DISABLED_REASON,
  REGISTRATION_WAITLIST_REASON,
} from '@/lib/registration/shared'
import { requireSsoOrganization, requireSsoRegistrationDomains } from '@/lib/sso/management'
import { ssoOptions } from '@/lib/sso/options'
import { assertSsoProviderIdAllowed } from '@/lib/sso/provider-id'
import { getStripeWebhookSecret, stripeClient } from '@/lib/system-services/stripe-runtime'
import { getResolvedSystemSettings } from '@/lib/system-settings/service'
import {
  organizationProfileImageHooks,
  profileImageWrite,
  validateNativeProfileImage,
} from '@/lib/uploads/contexts/profile-images'
import { getBaseUrl } from '@/lib/urls/utils'
import { createDefaultWorkspaceForUser } from '@/lib/workspaces/service'
import { localizeUrl } from '@/i18n/utils'
import { resolveAlpacaTradingBaseUrl } from '@/providers/trading/alpaca/config'
import { resolveTradierBaseUrl } from '@/providers/trading/tradier/client'

const logger = createLogger('Auth')

const BASE_TRUSTED_OAUTH_PROVIDERS = [
  'google',
  'github',
  'email-password',
  'confluence',
  'supabase',
  'x',
  'notion',
  'microsoft',
  'slack',
  'reddit',
  'webflow',
  'hubspot',
]

const TRUSTED_OAUTH_PROVIDER_IDS = Array.from(
  new Set([
    ...BASE_TRUSTED_OAUTH_PROVIDERS,
    ...Object.entries(OAUTH_PROVIDERS).flatMap(([baseProvider, providerConfig]) =>
      BASE_TRUSTED_OAUTH_PROVIDERS.includes(baseProvider)
        ? Object.values(providerConfig.services).map((service) => service.providerId)
        : []
    ),
  ])
)

type SystemManagedGenericOAuthConfig = Omit<GenericOAuthConfig, 'clientId' | 'clientSecret'>
type EnvBackedSocialProviderConfig = {
  clientId: string
  clientSecret: string
}

function createRobinhoodOAuthConfig(): SystemManagedGenericOAuthConfig {
  const providerId = 'robinhood'
  const redirectUri = getRobinhoodOAuthRedirectUri(getBaseUrl(), isHosted)
  return {
    providerId,
    authorizationUrl: 'https://robinhood.com/oauth',
    tokenUrl: 'https://api.robinhood.com/oauth2/token/',
    authorizationUrlParams: { resource: ROBINHOOD_OAUTH_RESOURCE },
    tokenUrlParams: { resource: ROBINHOOD_OAUTH_RESOURCE },
    authentication: 'post',
    pkce: true,
    scopes: getCanonicalScopesForProvider(providerId),
    redirectURI: redirectUri,
    disableSignUp: true,
    getUserInfo: async (tokens) => {
      const linkUserId = (await getOAuthState())?.link?.userId
      if (typeof linkUserId !== 'string' || !linkUserId.trim()) {
        throw new Error('Robinhood OAuth requires an authenticated link')
      }
      if (!tokens.accessToken?.trim()) throw new Error('Robinhood access token is required')
      const userUuid = typeof tokens.raw?.user_uuid === 'string' ? tokens.raw.user_uuid.trim() : ''
      if (!userUuid) throw new Error('Robinhood token response is missing the user identity')
      return {
        id: userUuid,
        name: 'Robinhood',
        email: `${userUuid}@robinhood.account`,
        image: '',
        emailVerified: false,
      }
    },
  }
}

function createAlpacaOAuthConfig(
  providerId: 'alpaca-live' | 'alpaca-paper',
  environment: 'live' | 'paper'
): SystemManagedGenericOAuthConfig {
  return {
    providerId,
    authorizationUrl: 'https://app.alpaca.markets/oauth/authorize',
    authorizationUrlParams: { env: environment },
    tokenUrl: 'https://api.alpaca.markets/oauth/token',
    authentication: 'post',
    scopes: getCanonicalScopesForProvider(providerId),
    getUserInfo: async (tokens) => {
      const response = await fetch(`${resolveAlpacaTradingBaseUrl(environment)}/v2/account`, {
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
        },
      })
      const data = await response.json()
      return {
        id: data.id,
        name: data.account_number,
        email: data.account_number,
        image: '',
        emailVerified: false,
      }
    },
    responseType: 'code',
  }
}

function createTradierOAuthConfig(): SystemManagedGenericOAuthConfig {
  const providerId = 'tradier-live'
  return {
    providerId,
    authorizationUrl: 'https://api.tradier.com/v1/oauth/authorize',
    tokenUrl: 'https://api.tradier.com/v1/oauth/accesstoken',
    authentication: 'basic',
    scopes: getCanonicalScopesForProvider(providerId),
    getUserInfo: async (tokens) => {
      const response = await fetch(`${resolveTradierBaseUrl()}/user/profile`, {
        headers: {
          Authorization: `Bearer ${tokens.accessToken}`,
          Accept: 'application/json',
        },
      })
      const data = await response.json()
      const account = Array.isArray(data?.profile?.account)
        ? data.profile.account[0]
        : data?.profile?.account
      const accountNumber =
        typeof account?.account_number === 'string' && account.account_number.trim()
          ? account.account_number.trim()
          : providerId
      const classification =
        typeof account?.classification === 'string' && account.classification.trim()
          ? account.classification.trim()
          : ''

      return {
        id: `${providerId}:${accountNumber}`,
        name: classification ? `${classification} (${accountNumber})` : accountNumber,
        email: `${accountNumber}@tradier.account`,
        image: '',
        emailVerified: false,
      }
    },
    responseType: 'code',
  }
}

function toEnvBackedSocialProviderConfig<T extends EnvBackedSocialProviderConfig>(
  envKeys: {
    clientId: string
    clientSecret: string
  },
  config: Omit<T, 'clientId' | 'clientSecret'>
): T
function toEnvBackedSocialProviderConfig<T extends Record<string, unknown>>(
  envKeys: {
    clientId: string
    clientSecret: string
  },
  config: T
): T & EnvBackedSocialProviderConfig
function toEnvBackedSocialProviderConfig(
  envKeys: {
    clientId: string
    clientSecret: string
  },
  config: Record<string, unknown>
) {
  const providerConfig = {
    ...config,
    clientId: '',
    clientSecret: '',
  }

  Object.defineProperties(providerConfig, {
    clientId: {
      enumerable: true,
      configurable: true,
      get() {
        return getEnv(envKeys.clientId)?.trim() ?? ''
      },
    },
    clientSecret: {
      enumerable: true,
      configurable: true,
      get() {
        return getEnv(envKeys.clientSecret)?.trim() ?? ''
      },
    },
  })

  return providerConfig
}

function hasEnvBackedSocialProviderCredentials(envKeys: {
  clientId: string
  clientSecret: string
}) {
  return Boolean(getEnv(envKeys.clientId)?.trim() && getEnv(envKeys.clientSecret)?.trim())
}

function buildSocialProviders() {
  const socialProviders: Record<string, Record<string, unknown>> = {}

  if (
    hasEnvBackedSocialProviderCredentials({
      clientId: 'GITHUB_CLIENT_ID',
      clientSecret: 'GITHUB_CLIENT_SECRET',
    })
  ) {
    socialProviders.github = toEnvBackedSocialProviderConfig(
      {
        clientId: 'GITHUB_CLIENT_ID',
        clientSecret: 'GITHUB_CLIENT_SECRET',
      },
      {
        scopes: ['user:email', 'repo'],
      }
    )
  }

  if (
    hasEnvBackedSocialProviderCredentials({
      clientId: 'GOOGLE_CLIENT_ID',
      clientSecret: 'GOOGLE_CLIENT_SECRET',
    })
  ) {
    socialProviders.google = toEnvBackedSocialProviderConfig(
      {
        clientId: 'GOOGLE_CLIENT_ID',
        clientSecret: 'GOOGLE_CLIENT_SECRET',
      },
      {
        scopes: [
          'https://www.googleapis.com/auth/userinfo.email',
          'https://www.googleapis.com/auth/userinfo.profile',
        ],
      }
    )
  }

  return socialProviders
}

const MICROSOFT_OAUTH_BASE_CONFIG = {
  authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  userInfoUrl: 'https://graph.microsoft.com/v1.0/me',
  responseType: 'code' as const,
  accessType: 'offline' as const,
  authentication: 'basic' as const,
  pkce: true,
}

function createMicrosoftOAuthProvider(providerId: string) {
  return {
    ...MICROSOFT_OAUTH_BASE_CONFIG,
    providerId,
    scopes: getCanonicalScopesForProvider(providerId),

    getUserInfo: async (tokens: OAuthTokens) => getMicrosoftUserInfoFromIdToken(tokens, providerId),
  }
}

function getMicrosoftUserInfoFromIdToken(tokens: OAuthTokens, providerId: string) {
  const idToken = tokens.idToken
  if (!idToken) {
    logger.error(`Microsoft ${providerId} OAuth: no ID token received`)
    throw new Error(`Microsoft ${providerId} OAuth requires an ID token`)
  }

  const parts = idToken.split('.')
  if (parts.length !== 3) {
    throw new Error(`Microsoft ${providerId} OAuth: malformed ID token`)
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'))
  } catch {
    throw new Error(`Microsoft ${providerId} OAuth: failed to decode ID token payload`)
  }

  const email =
    (payload.email as string) || (payload.preferred_username as string) || (payload.upn as string)
  if (!email) {
    throw new Error(
      `Microsoft ${providerId} OAuth: ID token contains no email, preferred_username, or upn claim`
    )
  }

  const tenantId = typeof payload.tid === 'string' ? payload.tid.trim() : ''
  const objectId = typeof payload.oid === 'string' ? payload.oid.trim() : ''
  const subject = typeof payload.sub === 'string' ? payload.sub.trim() : ''
  const identity = tenantId && objectId ? `${tenantId}:${objectId}` : subject
  if (!identity) {
    throw new Error(`Microsoft ${providerId} OAuth: ID token contains no stable identity claim`)
  }

  const now = new Date()
  return {
    id: identity,
    name: (payload.name as string) || 'Microsoft User',
    email,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  }
}

function stripeCustomerOptions(client: Stripe) {
  return {
    stripeClient: withPortalConfiguration(client),
    stripeWebhookSecret: getStripeWebhookSecret() ?? '',
    createCustomerOnSignUp: true,
    organization: { enabled: true as const },
  }
}

// Stripe 18.5 exposes Checkout.SessionCreateParams.Locale only as a type.
const checkoutLocales = new Set(
  'auto bg cs da de el en en-GB es es-419 et fi fil fr fr-CA hr hu id it ja ko lt lv ms mt nb nl pl pt pt-BR ro ru sk sl sv th tr vi zh zh-HK zh-TW'.split(
    ' '
  )
)

function validCheckoutMetadata(metadata: Record<string, unknown>) {
  const fields = Object.entries(metadata)
  if (fields.length > 50) return false
  return fields.every(([key, value]) => {
    if (toUSVString(key) !== key || !/^[^[\]]{1,40}$/u.test(key)) return false
    if (value === null || typeof value === 'number') return true
    return typeof value === 'string' && toUSVString(value) === value && [...value].length <= 500
  })
}

async function openCheckout(client: Stripe, customer: string, referenceId: string) {
  let open: Stripe.Checkout.Session | undefined
  for await (const session of client.checkout.sessions.list({
    customer,
    status: 'open',
    limit: 100,
  })) {
    if (session.mode !== 'subscription' || session.client_reference_id !== referenceId) continue
    if (open) throw new APIError('CONFLICT', { message: 'Another Checkout is already open.' })
    open = session
  }
  return open
}

function stripePlugin(client: Stripe, delivery?: SubscriptionDelivery) {
  const store = delivery?.tx
  const options = stripeCustomerOptions(client)
  if (delivery) {
    // Better Auth can update by Customer when no ID matches. Read the binding after
    // signature verification, before that write changes the ID seen by the callback.
    const webhooks: Stripe['webhooks'] = Object.create(client.webhooks)
    webhooks.constructEventAsync = async (...args) => {
      const event = await client.webhooks.constructEventAsync(...args)
      if (event.type === 'customer.subscription.updated') {
        const { id, metadata } = event.data.object
        const table = schema.subscription
        const [row] = await delivery.tx
          .select({ id: table.id, periodStart: table.periodStart })
          .from(table)
          .where(
            or(
              eq(table.stripeSubscriptionId, id),
              metadata.subscriptionId
                ? and(eq(table.id, metadata.subscriptionId), isNull(table.stripeSubscriptionId))
                : undefined
            )
          )
          .limit(1)
        delivery.updateTarget = row
      }
      return event
    }
    options.stripeClient.webhooks = webhooks
  }
  // A scheduled cancellation triggers both cancel and update for the same snapshot.
  const initialize =
    delivery &&
    ((input: Parameters<typeof handleSubscriptionChange>[0]) =>
      (delivery.pending ??= handleSubscriptionChange(input, delivery)))
  return stripe({
    ...options,
    subscription: {
      enabled: true,
      plans: getBetterAuthPlansConfig(store),
      authorizeReference: async ({ user, referenceId }, context) => {
        const target = context.body ?? context.query
        if (target?.customerType === 'organization' && !target.referenceId) return false
        return authorizeSubscriptionReference(
          user.id,
          {
            referenceType: target?.customerType === 'organization' ? 'organization' : 'user',
            referenceId,
          },
          store
        )
      },
      getCheckoutSessionParams: async ({ plan, subscription, user }, _, ctx) => {
        const { id, referenceId, seats } = subscription
        const { customerType, annual, successUrl, cancelUrl, locale, metadata } = ctx.body
        const customer = await billingCustomerId(customerType, referenceId)
        if (!customer) throw new APIError('CONFLICT', { message: 'Billing customer is missing' })

        // Read open sessions first under the payer lock. If Checkout has completed,
        // the subscription can already be live before Better Auth knows its ID.
        const price = annual ? plan.annualDiscountPriceId : plan.priceId
        const { allowPromotionCodes } = await getResolvedSystemSettings()
        const request = { successUrl, cancelUrl, locale, metadata, allowPromotionCodes }
        const prefix = createHash('sha256')
          .update(JSON.stringify([user.id, id, price, seats, request]))
          .digest('hex')
        let checkoutKey: string | undefined
        let replace: string | undefined
        const session = await openCheckout(client, customer, referenceId)
        if (session) {
          const { userId, subscriptionId, checkoutKey: key } = session.metadata ?? {}
          if (userId !== user.id || subscriptionId !== id || !key)
            throw new APIError('CONFLICT', { message: 'Another Checkout is already open.' })
          if (key.startsWith(prefix)) checkoutKey = key
          // Only the Session overrides checkoutKey. Subscription metadata retains the caller's value.
          else if (
            toUSVString(successUrl) !== successUrl ||
            toUSVString(cancelUrl) !== cancelUrl ||
            (locale && !checkoutLocales.has(locale)) ||
            !validCheckoutMetadata({
              checkoutKey: key,
              ...metadata,
              userId,
              subscriptionId,
              referenceId,
            })
          )
            throw new APIError('BAD_REQUEST', { message: 'Invalid Checkout replacement options.' })
          else replace = session.id
        }
        let prices: Set<string | null> | undefined
        for await (const sub of client.subscriptions.list({ customer, limit: 100 })) {
          if (isTerminalSubscription(sub.status)) continue
          const linked =
            sub.id === subscription.stripeSubscriptionId ||
            sub.metadata.referenceId === referenceId ||
            sub.metadata.subscriptionId === id
          if (!linked) {
            // Dashboard subscriptions can have no Studio metadata.
            prices ??= new Set(
              (await getResolvableStripeBillingTiers())
                .filter((t) => t.ownerType === customerType)
                .flatMap((t) => [t.stripeMonthlyPriceId, t.stripeYearlyPriceId])
            )
            if (!sub.items.data.some(({ price }) => prices?.has(price.id))) continue
          }
          throw new APIError('CONFLICT', {
            message: 'This account already has a subscription. Manage it in billing settings.',
          })
        }
        // Stripe's Back button leaves the original session payable until expiry.
        if (replace) {
          const expired = await client.checkout.sessions.expire(replace).catch(() => null)
          if (expired?.status !== 'expired')
            throw new APIError('CONFLICT', { message: 'The previous Checkout is still pending.' })
        }
        checkoutKey ??= prefix + crypto.randomUUID()
        return {
          params: { allow_promotion_codes: allowPromotionCodes, metadata: { checkoutKey } },
          options: { idempotencyKey: checkoutKey },
        }
      },
      onSubscriptionComplete: initialize,
      onSubscriptionCreated: initialize,
      onSubscriptionUpdate: initialize,
      onSubscriptionCancel: initialize,
      onSubscriptionDeleted: initialize,
    },
    // The plugin catches lifecycle errors, then awaits onEvent for the verified event.
    onEvent: async (event) => {
      if (!delivery) return
      await delivery.pending
      if (delivery.nativeError) throw delivery.nativeError
      const { stale, send } = delivery
      if (stale) {
        // Discard the obsolete native write, then handle independent evidence on committed state.
        if (event.type === 'customer.subscription.updated') {
          const { pending_update, customer } = event.data.object
          const roster = stale.referenceType === 'organization' && isRosterUpdate(event)
          if (pending_update || roster)
            delivery.send = async () => {
              if (pending_update)
                await db.transaction((tx) => handleInvoicePayment(event, { tx, client }))
              if (roster)
                await withSubscriptionAdmission({ organizationId: stale.referenceId }, (tx) =>
                  syncTeamRoster(
                    tx,
                    { id: stale.referenceId, stripeCustomerId: stripeId(customer) },
                    event
                  )
                )
              await send?.()
            }
        }
        return
      }
      // Native redelivery skips existing creations and deletions whose default was restored.
      const deleted = event.type === 'customer.subscription.deleted'
      if (!delivery.pending && (deleted || event.type === 'customer.subscription.created')) {
        const table = schema.subscription
        const id = event.data.object.id
        const [payer] = await delivery.tx
          .select({ referenceType: table.referenceType, referenceId: table.referenceId })
          .from(table)
          .where(deleted ? retainedStripeSubscription(id) : eq(table.stripeSubscriptionId, id))
          .limit(1)
        if (!payer) return
        delivery.send = await retryPeriodCollection(delivery.tx, payer, event.id)
      } else {
        const send = await handleInvoicePayment(event, delivery)
        if (send) delivery.send = send
      }
      if (deleted) {
        const close = delivery.send
        delivery.send = async () => {
          await close?.()
          await resumeOverageInvoices(client, event.data.object)
        }
      }
    },
  })
}

type OrganizationBillingEvent = {
  organization: { id: string; stripeCustomerId?: string | null }
}

function organizationPlugin(
  store: Pick<typeof db, 'select'> = db,
  leaving = false,
  onMemberChange?: (data: OrganizationBillingEvent) => Promise<void>
) {
  return organization({
    roles: {
      ...defaultRoles,
      // Native removeMember runs the seat hook. Only the self-leave handler grants this permission.
      ...(leaving && { member: defaultAc.newRole({ member: ['delete'] }) }),
      admin: defaultAc.newRole({ ...adminAc.statements, organization: ['update', 'delete'] }),
    },
    schema: {
      organization: {
        additionalFields: {
          updatedAt: { type: 'date', input: false, required: false, onUpdate: () => new Date() },
        },
      },
    },
    allowUserToCreateOrganization: async (user) => {
      const [{ billingEnabled }, hasOrganization] = await Promise.all([
        getBillingGateState(store),
        hasOrganizationMembership(user.id, store),
      ])

      return getOrganizationAccessState({
        billingEnabled,
        hasOrganization,
        isOrganizationAdmin: false,
      }).canCreateOrganization
    },
    organizationHooks: {
      ...organizationProfileImageHooks(),
      beforeDeleteOrganization: async ({ organization }: OrganizationBillingEvent) => {
        const { id, stripeCustomerId } = organization
        if (!stripeClient || !stripeCustomerId) return
        if (await openCheckout(stripeClient, stripeCustomerId, id))
          throw new APIError('CONFLICT', {
            message: 'Cannot delete a team while Checkout is open.',
          })
        // Better Auth permits incomplete subscriptions, but their first invoice is still payable.
        const { data } = await stripeClient.subscriptions.list({
          customer: stripeCustomerId,
          status: 'incomplete',
          limit: 1,
        })
        if (data.length)
          throw new APIError('CONFLICT', {
            message: 'Cannot delete a team while its first payment is pending.',
          })
      },
      afterAddMember: onMemberChange,
      afterRemoveMember: onMemberChange,
    },
    membershipLimit: ORGANIZATION_MEMBERSHIP_LIMIT,
    sendInvitationEmail: async (data: any) => {
      try {
        const { invitation, organization, inviter } = data

        const inviterName = inviter.user?.name || 'A team member'
        const locale = await resolveEmailLocale({ email: invitation.email })
        const inviteUrl = localizeUrl(getBaseUrl(), locale, `/invite/${invitation.id}`)

        const html = await renderInvitationEmail(
          inviterName,
          organization.name,
          inviteUrl,
          invitation.email,
          locale
        )

        const result = await sendEmail({
          to: invitation.email,
          subject: getEmailSubject('invitation', locale, {
            organizationName: organization.name,
          }),
          html,
          emailType: 'transactional',
        })

        if (!result.success) {
          logger.error('Failed to send organization invitation email:', result.message)
        }
      } catch (error) {
        logger.error('Error sending invitation email', { error })
      }
    },
    organizationCreation: {
      afterCreate: async ({
        organization,
        user,
      }: {
        organization: { id: string }
        user: { id: string }
      }) => {
        logger.info('[organizationCreation.afterCreate] Organization created', {
          organizationId: organization.id,
          creatorId: user.id,
        })
      },
    },
  })
}

const reject = (status: number, error: string) => Response.json({ error }, { status })

async function billingCustomerId(ownerType: BillingTierRecord['ownerType'], referenceId: string) {
  const account = ownerType === 'organization' ? schema.organization : schema.user
  const [owner] = await db
    .select({ stripeCustomerId: account.stripeCustomerId })
    .from(account)
    .where(eq(account.id, referenceId))
    .limit(1)
  return owner?.stripeCustomerId
}

export async function authorizeUpgradeTier(
  userId: string | undefined,
  body: {
    plan?: string
    referenceId?: string
    customerType?: string
  }
) {
  if (!userId) return reject(401, 'Unauthorized')
  if (typeof body?.plan !== 'string' || !body.plan) return reject(400, 'Billing tier is required')
  const tier = await getBillingTierById(body.plan)
  if (tier?.status !== 'active') return reject(403, 'Billing tier is unavailable')
  const referenceId = body.referenceId ?? (tier.ownerType === 'user' ? userId : undefined)
  if (
    typeof referenceId !== 'string' ||
    !referenceId ||
    (body.customerType ?? 'user') !== tier.ownerType
  )
    return reject(403, 'Billing subject does not match the tier')

  const reference = { referenceType: tier.ownerType, referenceId }
  if (!(await authorizeSubscriptionReference(userId, reference)))
    return reject(403, 'Billing subject does not match the tier')
  if (!tier.isPublic && !(await hasPrivateBillingTierAccess(userId, tier.id)))
    return reject(403, 'Billing tier is unavailable')
  return { tier, reference }
}

async function validateUpgrade(ctx: Parameters<typeof getAuthoritativeSessionFromCtx>[0]) {
  const session = await getAuthoritativeSessionFromCtx(ctx)
  const body = ctx.body
  const target = await authorizeUpgradeTier(session?.user.id, body)
  if (target instanceof Response) return target
  const { tier, reference } = target
  const { referenceId } = reference
  if (tier.ownerType === 'user' && body.seats !== undefined && body.seats !== 1)
    return reject(400, 'Personal subscriptions require exactly one seat')
  if (!(await getBillingGateState()).billingEnabled) return reject(409, BILLING_DISABLED_ERROR)
  if (!getStripeWebhookSecret()) return reject(503, 'Stripe webhooks are not configured')

  const current = await getActiveSubscriptionForReference(reference)
  if (body.subscriptionId && body.subscriptionId !== current?.stripeSubscriptionId)
    return reject(403, 'Subscription does not match the billing subject')

  if (current?.stripeSubscriptionId) {
    if (!isActiveOrTrialing(current.status))
      return reject(409, 'Resolve the current subscription before changing plans')
    const customer = await billingCustomerId(tier.ownerType, referenceId)
    if (!customer || current.stripeCustomerId !== customer)
      return reject(403, 'Subscription billing customer does not match the billing subject')
    if (tier.ownerType === 'organization') {
      // Better Auth maps the existing seat item by local plan name before replacing its Price.
      const live = await retrieveSubscription(stripeClient!, current.stripeSubscriptionId, customer)
      const source = teamPlan(current.tier, current.billingInterval === 'year')
      if (
        !isActiveOrTrialing(live.status) ||
        source.name !== current.plan ||
        !live.items.data.some((item) => item.price.id === source.seatPriceId)
      )
        return reject(409, 'Wait for the current subscription change to finish')
    }
    body.subscriptionId = current.stripeSubscriptionId
  }
  if (tier.ownerType === 'organization') {
    const plan = teamPlan(tier, body.annual)
    if (!plan.priceId) return reject(400, 'Team seat price is not configured for this interval')
    body.plan = plan.name
    if (body.annual === true) body.annual = false
  }
  return { context: { body: { ...body, referenceId, customerType: tier.ownerType } } }
}

export const auth = betterAuth({
  baseURL: getBaseUrl(),
  disabledPaths: ['/sign-in/email-otp', '/sign-in/username'],
  verification: {
    storeIdentifier: {
      default: 'plain',
      overrides: { 'change-email-otp-': { hash: hashEmailChangeIdentifier } },
    },
  },
  trustedOrigins: [
    getBaseUrl(),
    ...(env.NEXT_PUBLIC_SOCKET_URL ? [env.NEXT_PUBLIC_SOCKET_URL] : []),
  ],
  advanced: {
    crossSubDomainCookies: { enabled: false },
  },
  database: authDatabase,
  session: {
    expiresIn: 30 * 24 * 60 * 60, // 30 days (how long a session can last overall)
    updateAge: 24 * 60 * 60, // 24 hours (how often to refresh the expiry)
    freshAge: 60 * 60, // 1 hour (or set to 0 to disable completely)
  },
  databaseHooks: {
    user: {
      create: {
        before: async (user) => {
          await validateNativeProfileImage(user)
          const eligibility = await getRegistrationEligibility(user.email)
          if (eligibility.allowed) {
            return
          }

          throw new APIError('BAD_REQUEST', {
            message:
              eligibility.reason === 'disabled'
                ? REGISTRATION_DISABLED_REASON
                : REGISTRATION_WAITLIST_REASON,
          })
        },
        after: async (user) => {
          await createDefaultWorkspaceForUser(user.id, user.name)

          try {
            await markWaitlistEntrySignedUp(user.email, user.id)
          } catch (error) {
            logger.error('[databaseHooks.user.create.after] Failed to mark waitlist signup', {
              userId: user.id,
              email: user.email,
              error,
            })
          }

          try {
            const { billingEnabled } = await getBillingGateState()
            if (billingEnabled) {
              await ensureDefaultUserSubscription(user.id)
            }
          } catch (error) {
            logger.error(
              '[databaseHooks.user.create.after] Failed to initialize default subscription',
              {
                userId: user.id,
                error,
              }
            )
          }

          if (user.emailVerified) {
            await addVerifiedUserEmailToAudience(user)
          }
        },
      },
      update: { before: validateNativeProfileImage },
    },
    account: {
      create: {
        before: async (account) => {
          if (account.providerId !== 'robinhood') return
          const oauthClientId = getSystemOAuthClientCredentialsForRequest('robinhood').clientId
          if (!oauthClientId) throw new Error('Robinhood OAuth client registration is missing')
          return { data: { ...account, oauthClientId } }
        },
        after: async (account) => {
          if (!isMicrosoftProvider(account.providerId)) {
            return
          }

          try {
            await db
              .update(schema.account)
              .set({ refreshTokenExpiresAt: getMicrosoftRefreshTokenExpiry() })
              .where(eq(schema.account.id, account.id))
          } catch (error) {
            logger.error(
              '[databaseHooks.account.create.after] Failed to set Microsoft refresh token expiry',
              {
                accountId: account.id,
                providerId: account.providerId,
                error,
              }
            )
          }
        },
      },
      update: {
        before: async (account) => {
          if (typeof account.refreshToken !== 'string' || !account.refreshToken.trim()) return
          const oauthClientId = getSystemOAuthClientCredentialsForRequest('robinhood').clientId
          return oauthClientId ? { data: { ...account, oauthClientId } } : undefined
        },
      },
    },
    verification: {
      create: {
        before: async (verification, context) => {
          if (context?.path !== '/link-social') return
          const providerId = context.body?.provider
          const state = JSON.parse(verification.value)
          if (!state.link?.userId) return
          const serverContext = { ...state.serverContext, providerId }
          if (providerId === 'robinhood') {
            try {
              const clientId = await registerRobinhoodOAuthClient(
                getRobinhoodOAuthRedirectUri(getBaseUrl(), isHosted)
              )
              setSystemOAuthClientIdForRequest('robinhood', clientId)
              serverContext.robinhoodClientId = clientId
            } catch (error) {
              logger.error('Robinhood OAuth client registration failed', { error })
              throw new APIError('BAD_GATEWAY', {
                message: 'Could not register the Robinhood connection',
              })
            }
          }
          return {
            data: {
              ...verification,
              value: JSON.stringify({ ...state, serverContext }),
            },
          }
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          try {
            // Find the first organization this user is a member of
            const members = await db
              .select()
              .from(schema.member)
              .where(eq(schema.member.userId, session.userId))
              .limit(1)

            if (members.length > 0) {
              logger.info('Found organization for user', {
                userId: session.userId,
                organizationId: members[0].organizationId,
              })

              return {
                data: {
                  ...session,
                  activeOrganizationId: members[0].organizationId,
                },
              }
            }
            logger.info('No organizations found for user', {
              userId: session.userId,
            })
            return { data: session }
          } catch (error) {
            logger.error('Error setting active organization', {
              error,
              userId: session.userId,
            })
            return { data: session }
          }
        },
      },
    },
  },
  account: {
    additionalFields: {
      oauthClientId: {
        type: 'string',
        required: false,
        input: false,
        returned: false,
      },
    },
    accountLinking: {
      enabled: true,
      allowDifferentEmails: true,
      trustedProviders: TRUSTED_OAUTH_PROVIDER_IDS,
    },
  },
  socialProviders: buildSocialProviders(),
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: isEmailVerificationEnabled,
    throwOnMissingCredentials: true,
    throwOnInvalidCredentials: true,
    onExistingUserSignUp: async ({ user }): Promise<void> => {
      if (needsSignupEmailVerification(user)) {
        await auth.api.sendVerificationOTP({
          body: { email: user.email, type: 'email-verification' },
        })
      }
    },
    sendResetPassword: async ({ user, url, token }, request) => {
      const username = user.name || ''
      const locale = await resolveEmailLocale({ userId: user.id, email: user.email })

      const html = await renderPasswordResetEmail(username, url, locale)

      const result = await sendEmail({
        to: user.email,
        subject: getEmailSubject('reset-password', locale),
        html,
        emailType: 'transactional',
      })

      if (!result.success) {
        throw new Error(`Failed to send reset password email: ${result.message}`)
      }
    },
  },
  emailVerification: {
    sendOnSignUp: isEmailVerificationEnabled,
    sendOnSignIn: isEmailVerificationEnabled,
    autoSignInAfterVerification: isEmailVerificationEnabled,
    afterEmailVerification: async (user) => {
      await addVerifiedUserEmailToAudience(user)
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === '/subscription/upgrade' && ctx.request) return validateUpgrade(ctx)

      if (
        ctx.path === '/sign-up/email' &&
        (typeof ctx.body?.username !== 'string' || !ctx.body.username)
      ) {
        throw new APIError('BAD_REQUEST', {
          code: 'INVALID_USERNAME',
          message: 'Username is required',
        })
      }
      if (
        ctx.path === '/sso/register' ||
        ctx.path === '/sso/request-domain-verification' ||
        ctx.path === '/sso/verify-domain'
      ) {
        const organizationId = await requireSsoOrganization(
          await getAuthoritativeSessionFromCtx(ctx)
        )
        if (ctx.path === '/sso/register') {
          if (ctx.body?.organizationId !== organizationId) {
            throw new APIError('CONFLICT', { message: 'SSO registration organization mismatch' })
          }
          assertSsoProviderIdAllowed(ctx.body?.providerId)
          const domain = requireSsoRegistrationDomains(ctx.body?.domain)
          return { context: { ...ctx, body: { ...ctx.body, domain } } }
        }
        const provider = await ctx.context.adapter.findOne({
          model: 'ssoProvider',
          where: [
            { field: 'providerId', value: ctx.body?.providerId },
            { field: 'organizationId', value: organizationId },
          ],
        })
        if (!provider) {
          throw new APIError('NOT_FOUND', {
            message: 'Provider not found in the active organization',
          })
        }
      }

      if (
        ctx.path === '/callback/:id' &&
        ctx.params?.id === 'robinhood' &&
        typeof ctx.query?.error === 'string'
      ) {
        const { errorURL = '/error' } = await parseState(ctx)
        const redirectURL = new URL(errorURL, getBaseUrl())
        redirectURL.searchParams.set('error', ctx.query.error)
        if (typeof ctx.query.error_description === 'string') {
          redirectURL.searchParams.set('error_description', ctx.query.error_description)
        }
        const redirectPath = `/${redirectURL.pathname.replace(/^\/+/, '')}`
        throw ctx.redirect(`${redirectPath}${redirectURL.search}${redirectURL.hash}`)
      }

      const isEmailChange =
        ctx.path === '/email-otp/request-email-change' || ctx.path === '/email-otp/change-email'
      if (env.ALLOWED_LOGIN_EMAILS || env.ALLOWED_LOGIN_DOMAINS) {
        const isLogin =
          ctx.path.startsWith('/sign-in') ||
          ctx.path.startsWith('/sign-up') ||
          ctx.path === '/email-otp/verify-email'
        const email = isEmailChange ? ctx.body?.newEmail : isLogin && ctx.body?.email
        const requestEmail = typeof email === 'string' && email.toLowerCase()

        if (requestEmail) {
          let isAllowed = false

          if (env.ALLOWED_LOGIN_EMAILS) {
            const allowedEmails = env.ALLOWED_LOGIN_EMAILS.split(',').map((email: string) =>
              email.trim().toLowerCase()
            )
            isAllowed = allowedEmails.includes(requestEmail)
          }

          if (!isAllowed && env.ALLOWED_LOGIN_DOMAINS) {
            const allowedDomains = env.ALLOWED_LOGIN_DOMAINS.split(',').map((domain: string) =>
              domain.trim().toLowerCase()
            )
            const emailDomain = requestEmail.split('@')[1]
            isAllowed = emailDomain && allowedDomains.includes(emailDomain)
          }

          if (!isAllowed) {
            throw new APIError('FORBIDDEN', {
              message: 'Access restricted. Please contact your administrator.',
            })
          }
        }
      }

      // Signup and change-email use the same native current-mailbox proof.
      const isSignupConfirmation = ctx.path === '/email-otp/verify-email'
      const isSignupResend =
        ctx.path === '/email-otp/send-verification-otp' && ctx.body?.type === 'email-verification'
      if ((isSignupConfirmation || isSignupResend) && typeof ctx.body?.email === 'string') {
        const account = isEmailVerificationEnabled
          ? await ctx.context.internalAdapter.findUserByEmail(ctx.body.email.toLowerCase())
          : null
        if (!account || !needsSignupEmailVerification(account.user)) {
          if (isSignupResend) return ctx.json({ success: true })
          throw new APIError('BAD_REQUEST', { code: 'INVALID_OTP', message: 'Invalid OTP' })
        }
      }
      if (ctx.path === '/send-verification-email' && !isEmailVerificationEnabled) {
        return ctx.json({ status: true })
      }
      if (isEmailChange && isEmailVerificationEnabled) {
        const session = await getAuthoritativeSessionFromCtx(ctx)
        if (session && needsSignupEmailVerification(session.user)) {
          throw new APIError('FORBIDDEN', {
            code: 'EMAIL_NOT_VERIFIED',
            message: 'Verify your current email before changing it.',
          })
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (
        ctx.path === '/email-otp/request-email-change' &&
        (await emailChangeDeliveryFailed.get())
      ) {
        throw new APIError('BAD_GATEWAY', {
          code: 'EMAIL_CHANGE_CODE_DELIVERY_FAILED',
          message: 'Could not send the code to your new email. Request a fresh link.',
        })
      }
    }),
  },
  plugins: [
    oneTimeToken({
      expiresIn: 24 * 60 * 60, // 24 hours - Socket.IO handles connection persistence with heartbeats
    }),
    username({ displayUsername: false }),
    emailOTP({
      overrideDefaultEmailVerification: true,
      changeEmail: { enabled: true, verifyCurrentEmail: true },
      sendVerificationOTP: async (data, ctx) => {
        if (!isEmailVerificationEnabled && data.type !== 'change-email') {
          logger.info('Skipping email verification')
          return
        }
        try {
          if (!data.email) {
            throw new Error('Email is required')
          }

          const validation = quickValidateEmail(data.email)
          if (!validation.isValid) {
            logger.warn('Email validation failed', {
              email: data.email,
              reason: validation.reason,
              checks: validation.checks,
            })
            throw new Error(
              validation.reason ||
                "We are unable to deliver the verification email to that address. Please make sure it's valid and able to receive emails."
            )
          }

          const locale = await resolveEmailLocale({
            userId: data.type === 'change-email' ? ctx?.context.session?.user.id : undefined,
            email: data.email,
          })
          const html = await renderOTPEmail(data.otp, data.email, data.type, undefined, locale)

          const result = await sendEmail({
            to: data.email,
            subject: getEmailSubject(data.type, locale),
            html,
            text: `${getEmailSubject(data.type, locale)}\n\n${data.otp}`,
            logTextWhenUnconfigured: data.type !== 'change-email',
            emailType: 'transactional',
          })

          if (!result.success) {
            throw new Error(`Failed to send verification code: ${result.message}`)
          }
        } catch (error) {
          if (data.type === 'change-email') await emailChangeDeliveryFailed.set(true)
          logger.error('Error sending verification code:', {
            error,
            email: data.email,
          })
          throw error
        }
      },
      otpLength: 6, // Explicitly set the OTP length
      expiresIn: 15 * 60, // 15 minutes in seconds
    }),
    // Include SSO plugin when enabled
    ...(env.SSO_ENABLED ? [sso(ssoOptions)] : []),
    ...(stripeClient ? [stripePlugin(stripeClient)] : []),
    organizationPlugin(),
    nextCookies(),
  ],
  onAPIError: {
    errorURL: '/error',
  },
  pages: {
    signIn: '/login',
    signUp: '/signup',
    error: '/error',
    verify: '/verify',
  },
})

async function syncTeamRoster(
  tx: OrganizationTransaction,
  organization: OrganizationBillingEvent['organization'],
  event?: Stripe.CustomerSubscriptionUpdatedEvent
) {
  if (!stripeClient || !organization.stripeCustomerId) return
  const current = await getOrganizationSubscription(organization.id, tx)
  if (
    !current?.stripeSubscriptionId ||
    (event && event.data.object.id !== current.stripeSubscriptionId)
  )
    return
  const { metadata } = await lockUsageSubscription(tx, current.id)
  if (event && metadata.seatSyncEventId === event.id) return
  try {
    if (current.stripeCustomerId !== organization.stripeCustomerId)
      throw new Error('Seat subscription Customer mismatch')
    const changes = await syncOrganizationSeats(
      { tx, client: stripeClient },
      current,
      metadata,
      event?.id
    )
    const table = schema.subscription
    await tx.update(table).set(changes).where(eq(table.id, current.id))
  } catch (error) {
    logger.error('Team seat synchronization failed', { organizationId: organization.id, error })
    throw new APIError('BAD_GATEWAY', { message: 'Could not synchronize team seats' })
  }
}

export function createProfileAuth(tx: OrganizationTransaction, leaving = false) {
  // The plugin's automatic member hook picks the first active row, regardless of tier rank.
  const onMemberChange = ({ organization }: OrganizationBillingEvent) =>
    syncTeamRoster(tx, organization)
  return betterAuth({
    ...auth.options,
    database: nativeAuthDatabase(tx),
    plugins: auth.options.plugins.map((plugin) => {
      if (plugin.id === 'organization') return organizationPlugin(tx, leaving, onMemberChange)
      if (plugin.id === 'stripe' && stripeClient) return stripe(stripeCustomerOptions(stripeClient))
      return plugin
    }),
  })
}

// The organization plugin creates the organization and its first owner in separate calls.
export async function handleProfileWriteWithAuth(request: Request) {
  const session = await getSession(request.headers)
  if (!session?.user.id) return Response.json({ message: 'Unauthorized' }, { status: 401 })
  const target: { userId: string; slug?: string } = { userId: session.user.id }
  if (new URL(request.url).pathname === '/api/auth/organization/create') {
    const body = await request
      .clone()
      .json()
      .catch(() => null)
    if (typeof body?.slug !== 'string' || !validateSlug(body.slug))
      return Response.json({ message: 'Invalid organization slug' }, { status: 400 })
    target.slug = body.slug
  }
  try {
    return await withOrganizationAdmission(target, async (tx) => {
      const response = await profileImageWrite.run({ tx }, () =>
        createProfileAuth(tx).handler(request)
      )
      if (!response.ok) throw response
      return response
    })
  } catch (error) {
    if (error instanceof Response) return error
    throw error
  }
}

// The native return reads the subscription before retrieving Stripe's snapshot and updating by ID.
export async function handleBillingWriteWithAuth(request: Request) {
  const client = stripeClient
  if (!client) return auth.handler(request)
  const checkoutReturn = request.method === 'GET'
  let queryError: unknown
  let send: SubscriptionDelivery['send']
  const write = () =>
    db.transaction(
      async (tx) => {
        const delivery: SubscriptionDelivery = { tx, client }
        const scoped = betterAuth({
          ...auth.options,
          database: nativeAuthDatabase(tx),
          onAPIError: checkoutReturn
            ? {
                ...auth.options.onAPIError,
                onError(error) {
                  queryError = error
                },
              }
            : auth.options.onAPIError,
          // The Stripe plugin reports some failed writes only through this logger.
          logger: {
            log(level, message, ...args) {
              if (level === 'error') delivery.nativeError = new Error(message)
              logger[level](message, ...args)
            },
          },
          plugins: auth.options.plugins.map((plugin) => {
            if (plugin.id === 'organization') return organizationPlugin(tx)
            if (plugin.id === 'stripe') return stripePlugin(client, delivery)
            return plugin
          }),
        })
        const response = await scoped.handler(request)
        if (checkoutReturn && response.status === 302) {
          // A browser return cannot replace the paid contract recorded by a signed delivery.
          const [conflict] = await tx.execute(sql`
            select 1 from ${schema.subscription}
            where pg_current_xact_id_if_assigned() is not null
              and xmin = pg_current_xact_id_if_assigned()::xid
              and metadata->'usageSubscription'->>'stripeSubscriptionId' is not null
            limit 1`)
          if (conflict) throw response
        } else if (!response.ok) throw response
        send = delivery.send
        if (delivery.stale) throw response
        return response
      },
      { isolationLevel: 'serializable' }
    )
  try {
    const response = await write().catch((error) => {
      // A replay can still owe collection on the already committed period.
      if (error instanceof Response && error.ok) return error
      // Retry the complete GET once on a statement or commit serialization failure.
      let cause = error instanceof Response ? queryError : error
      while (checkoutReturn && cause instanceof Error) {
        if ('code' in cause && cause.code === '40001') return write()
        cause = cause.cause
      }
      throw error
    })
    if (send) await send()
    return response
  } catch (error) {
    if (error instanceof Response) return error
    logger.error('Native subscription write failed', { error })
    return Response.json({ error: 'Subscription update failed' }, { status: 500 })
  }
}

export function createOAuthAuth(
  providerId: string,
  credentials: SystemOAuthClientCredentials,
  explicitLink: boolean
) {
  const plugin = genericOAuth({
    config: (
      [
        createRobinhoodOAuthConfig(),
        createAlpacaOAuthConfig('alpaca-live', 'live'),
        createAlpacaOAuthConfig('alpaca-paper', 'paper'),
        createTradierOAuthConfig(),
        {
          providerId: 'github-repo',
          authorizationUrl: 'https://github.com/login/oauth/authorize',
          accessType: 'offline',
          prompt: 'consent',
          tokenUrl: 'https://github.com/login/oauth/access_token',
          userInfoUrl: 'https://api.github.com/user',
          scopes: ['user:email', 'repo', 'read:user', 'workflow'],

          getUserInfo: async (tokens) => {
            try {
              const profileResponse = await fetch('https://api.github.com/user', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                  'User-Agent': 'tradinggoose-studio',
                },
              })

              if (!profileResponse.ok) {
                logger.error('Failed to fetch GitHub profile', {
                  status: profileResponse.status,
                  statusText: profileResponse.statusText,
                })
                throw new Error(`Failed to fetch GitHub profile: ${profileResponse.statusText}`)
              }

              const profile = await profileResponse.json()

              if (!profile.email) {
                const emailsResponse = await fetch('https://api.github.com/user/emails', {
                  headers: {
                    Authorization: `Bearer ${tokens.accessToken}`,
                    'User-Agent': 'tradinggoose-studio',
                  },
                })

                if (emailsResponse.ok) {
                  const emails = await emailsResponse.json()

                  const primaryEmail =
                    emails.find(
                      (email: { primary: boolean; email: string; verified: boolean }) =>
                        email.primary
                    ) || emails[0]
                  if (primaryEmail) {
                    profile.email = primaryEmail.email
                    profile.emailVerified = primaryEmail.verified || false
                  }
                } else {
                  logger.warn('Failed to fetch GitHub emails', {
                    status: emailsResponse.status,
                    statusText: emailsResponse.statusText,
                  })
                }
              }

              const now = new Date()

              return {
                id: profile.id.toString(),
                name: profile.name || profile.login,
                email: profile.email,
                image: profile.avatar_url,
                emailVerified: profile.emailVerified || false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in GitHub getUserInfo', { error })
              throw error
            }
          },
        },

        // Google providers
        {
          providerId: 'google-email',
          discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration',
          accessType: 'offline',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/userinfo.profile',
            'https://www.googleapis.com/auth/gmail.send',
            'https://www.googleapis.com/auth/gmail.modify',
            'https://www.googleapis.com/auth/gmail.labels',
          ],
          prompt: 'consent',
        },
        {
          providerId: 'google-calendar',
          discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration',
          accessType: 'offline',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/userinfo.profile',
            'https://www.googleapis.com/auth/calendar',
          ],
          prompt: 'consent',
        },
        {
          providerId: 'google-drive',
          discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration',
          accessType: 'offline',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/userinfo.profile',
            'https://www.googleapis.com/auth/drive.readonly',
            'https://www.googleapis.com/auth/drive.file',
          ],
          prompt: 'consent',
        },
        {
          providerId: 'google-docs',
          discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration',
          accessType: 'offline',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/userinfo.profile',
            'https://www.googleapis.com/auth/drive.readonly',
            'https://www.googleapis.com/auth/drive.file',
          ],
          prompt: 'consent',
        },
        {
          providerId: 'google-sheets',
          discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration',
          accessType: 'offline',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/userinfo.profile',
            'https://www.googleapis.com/auth/drive.readonly',
            'https://www.googleapis.com/auth/drive.file',
          ],
          prompt: 'consent',
        },

        {
          providerId: 'google-forms',
          discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration',
          accessType: 'offline',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/userinfo.profile',
            'https://www.googleapis.com/auth/forms.responses.readonly',
          ],
          prompt: 'consent',
        },

        {
          providerId: 'google-vault',
          discoveryUrl: 'https://accounts.google.com/.well-known/openid-configuration',
          accessType: 'offline',
          scopes: [
            'https://www.googleapis.com/auth/userinfo.email',
            'https://www.googleapis.com/auth/userinfo.profile',
            'https://www.googleapis.com/auth/ediscovery',
            'https://www.googleapis.com/auth/devstorage.read_only',
          ],
          prompt: 'consent',
        },

        ...[...MICROSOFT_PROVIDERS].map(createMicrosoftOAuthProvider),

        {
          providerId: 'wealthbox',
          authorizationUrl: 'https://app.crmworkspace.com/oauth/authorize',
          tokenUrl: 'https://app.crmworkspace.com/oauth/token',
          userInfoUrl: 'https://dummy-not-used.wealthbox.com', // Dummy URL since no user info endpoint exists
          scopes: ['login', 'data'],
          responseType: 'code',

          getUserInfo: async (tokens) => {
            try {
              logger.info('Creating Wealthbox user profile from token data')

              const uniqueId = `wealthbox-${Date.now()}`
              const now = new Date()

              return {
                id: uniqueId,
                name: 'Wealthbox User',
                email: `${uniqueId.replace(/[^a-zA-Z0-9]/g, '')}@wealthbox.user`,
                emailVerified: false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error creating Wealthbox user profile:', { error })
              return null
            }
          },
        },

        // Supabase provider
        {
          providerId: 'supabase',
          authorizationUrl: 'https://api.supabase.com/v1/oauth/authorize',
          tokenUrl: 'https://api.supabase.com/v1/oauth/token',
          userInfoUrl: 'https://dummy-not-used.supabase.co',
          scopes: ['database.read', 'database.write', 'projects.read'],
          responseType: 'code',
          pkce: true,

          getUserInfo: async (tokens) => {
            try {
              logger.info('Creating Supabase user profile from token data')

              let userId = 'supabase-user'
              if (tokens.idToken) {
                try {
                  const decodedToken = JSON.parse(
                    Buffer.from(tokens.idToken.split('.')[1], 'base64').toString()
                  )
                  if (decodedToken.sub) {
                    userId = decodedToken.sub
                  }
                } catch (e) {
                  logger.warn('Failed to decode Supabase ID token', {
                    error: e,
                  })
                }
              }

              const uniqueId = `${userId}-${Date.now()}`
              const now = new Date()

              return {
                id: uniqueId,
                name: 'Supabase User',
                email: `${uniqueId.replace(/[^a-zA-Z0-9]/g, '')}@supabase.user`,
                emailVerified: false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error creating Supabase user profile:', { error })
              return null
            }
          },
        },

        // X provider
        {
          providerId: 'x',
          authorizationUrl: 'https://x.com/i/oauth2/authorize',
          tokenUrl: 'https://api.x.com/2/oauth2/token',
          userInfoUrl: 'https://api.x.com/2/users/me',
          accessType: 'offline',
          scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'],
          pkce: true,
          responseType: 'code',
          prompt: 'consent',
          authentication: 'basic',

          getUserInfo: async (tokens) => {
            try {
              const response = await fetch(
                'https://api.x.com/2/users/me?user.fields=profile_image_url,username,name,verified',
                {
                  headers: {
                    Authorization: `Bearer ${tokens.accessToken}`,
                  },
                }
              )

              if (!response.ok) {
                logger.error('Error fetching X user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const profile = await response.json()

              if (!profile.data) {
                logger.error('Invalid X profile response:', profile)
                return null
              }

              const now = new Date()

              return {
                id: profile.data.id,
                name: profile.data.name || 'X User',
                email: `${profile.data.username}@x.com`,
                image: profile.data.profile_image_url,
                emailVerified: profile.data.verified || false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in X getUserInfo:', { error })
              return null
            }
          },
        },

        // Confluence provider
        {
          providerId: 'confluence',
          authorizationUrl: 'https://auth.atlassian.com/authorize',
          tokenUrl: 'https://auth.atlassian.com/oauth/token',
          userInfoUrl: 'https://api.atlassian.com/me',
          scopes: ['read:page:confluence', 'write:page:confluence', 'read:me', 'offline_access'],
          responseType: 'code',
          pkce: true,
          accessType: 'offline',
          authentication: 'basic',
          prompt: 'consent',

          getUserInfo: async (tokens) => {
            try {
              const response = await fetch('https://api.atlassian.com/me', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                },
              })

              if (!response.ok) {
                logger.error('Error fetching Confluence user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const profile = await response.json()

              const now = new Date()

              return {
                id: profile.account_id,
                name: profile.name || profile.display_name || 'Confluence User',
                email: profile.email || `${profile.account_id}@atlassian.com`,
                image: profile.picture || undefined,
                emailVerified: true,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in Confluence getUserInfo:', { error })
              return null
            }
          },
        },

        // Discord provider
        {
          providerId: 'discord',
          authorizationUrl: 'https://discord.com/api/oauth2/authorize',
          tokenUrl: 'https://discord.com/api/oauth2/token',
          userInfoUrl: 'https://discord.com/api/users/@me',
          scopes: ['identify', 'bot', 'messages.read', 'guilds', 'guilds.members.read'],
          responseType: 'code',
          accessType: 'offline',
          authentication: 'basic',
          prompt: 'consent',

          getUserInfo: async (tokens) => {
            try {
              const response = await fetch('https://discord.com/api/users/@me', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                },
              })

              if (!response.ok) {
                logger.error('Error fetching Discord user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const profile = await response.json()
              const now = new Date()

              return {
                id: profile.id,
                name: profile.username || 'Discord User',
                email: profile.email || `${profile.id}@discord.user`,
                image: profile.avatar
                  ? `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.png`
                  : undefined,
                emailVerified: profile.verified || false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in Discord getUserInfo:', { error })
              return null
            }
          },
        },

        // Jira provider
        {
          providerId: 'jira',
          authorizationUrl: 'https://auth.atlassian.com/authorize',
          tokenUrl: 'https://auth.atlassian.com/oauth/token',
          userInfoUrl: 'https://api.atlassian.com/me',
          scopes: [
            'read:jira-user',
            'read:jira-work',
            'write:jira-work',
            'write:issue:jira',
            'read:project:jira',
            'read:issue-type:jira',
            'read:me',
            'offline_access',
            'read:issue-meta:jira',
            'read:issue-security-level:jira',
            'read:issue.vote:jira',
            'read:issue.changelog:jira',
            'read:avatar:jira',
            'read:issue:jira',
            'read:status:jira',
            'read:user:jira',
            'read:field-configuration:jira',
            'read:issue-details:jira',
          ],
          responseType: 'code',
          pkce: true,
          accessType: 'offline',
          authentication: 'basic',
          prompt: 'consent',

          getUserInfo: async (tokens) => {
            try {
              const response = await fetch('https://api.atlassian.com/me', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                },
              })

              if (!response.ok) {
                logger.error('Error fetching Jira user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const profile = await response.json()

              const now = new Date()

              return {
                id: profile.account_id,
                name: profile.name || profile.display_name || 'Jira User',
                email: profile.email || `${profile.account_id}@atlassian.com`,
                image: profile.picture || undefined,
                emailVerified: true,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in Jira getUserInfo:', { error })
              return null
            }
          },
        },

        // Airtable provider
        {
          providerId: 'airtable',
          authorizationUrl: 'https://airtable.com/oauth2/v1/authorize',
          tokenUrl: 'https://airtable.com/oauth2/v1/token',
          userInfoUrl: 'https://api.airtable.com/v0/meta/whoami',
          scopes: ['data.records:read', 'data.records:write', 'user.email:read', 'webhook:manage'],
          responseType: 'code',
          pkce: true,
          accessType: 'offline',
          authentication: 'basic',
          prompt: 'consent',

          getUserInfo: async (tokens) => {
            try {
              const response = await fetch('https://api.airtable.com/v0/meta/whoami', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                },
              })

              if (!response.ok) {
                logger.error('Error fetching Airtable user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const data = await response.json()
              const now = new Date()

              return {
                id: data.id,
                name: data.email ? data.email.split('@')[0] : 'Airtable User',
                email: data.email || `${data.id}@airtable.user`,
                emailVerified: !!data.email,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in Airtable getUserInfo:', { error })
              return null
            }
          },
        },

        // Notion provider
        {
          providerId: 'notion',
          authorizationUrl: 'https://api.notion.com/v1/oauth/authorize',
          tokenUrl: 'https://api.notion.com/v1/oauth/token',
          userInfoUrl: 'https://api.notion.com/v1/users/me',
          scopes: ['workspace.content', 'workspace.name', 'page.read', 'page.write'],
          responseType: 'code',
          pkce: false,
          accessType: 'offline',
          authentication: 'basic',
          prompt: 'consent',

          getUserInfo: async (tokens) => {
            try {
              const response = await fetch('https://api.notion.com/v1/users/me', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                  'Notion-Version': '2022-06-28',
                },
              })

              if (!response.ok) {
                logger.error('Error fetching Notion user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const profile = await response.json()
              const now = new Date()

              return {
                id: profile.bot?.owner?.user?.id || profile.id,
                name: profile.name || profile.bot?.owner?.user?.name || 'Notion User',
                email: profile.person?.email || `${profile.id}@notion.user`,
                emailVerified: !!profile.person?.email,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in Notion getUserInfo:', { error })
              return null
            }
          },
        },

        // Reddit provider
        {
          providerId: 'reddit',
          authorizationUrl: 'https://www.reddit.com/api/v1/authorize?duration=permanent',
          tokenUrl: 'https://www.reddit.com/api/v1/access_token',
          userInfoUrl: 'https://oauth.reddit.com/api/v1/me',
          scopes: ['identity', 'read'],
          responseType: 'code',
          pkce: false,
          accessType: 'offline',
          authentication: 'basic',
          prompt: 'consent',

          getUserInfo: async (tokens) => {
            try {
              const response = await fetch('https://oauth.reddit.com/api/v1/me', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                  'User-Agent': 'tradinggoose-studio/1.0',
                },
              })

              if (!response.ok) {
                logger.error('Error fetching Reddit user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const data = await response.json()
              const now = new Date()

              return {
                id: data.id,
                name: data.name || 'Reddit User',
                email: `${data.name}@reddit.user`,
                image: data.icon_img || undefined,
                emailVerified: false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in Reddit getUserInfo:', { error })
              return null
            }
          },
        },

        {
          providerId: 'linear',
          authorizationUrl: 'https://linear.app/oauth/authorize',
          tokenUrl: 'https://api.linear.app/oauth/token',
          scopes: ['read', 'write'],
          responseType: 'code',

          pkce: true,
          prompt: 'consent',
          accessType: 'offline',
          getUserInfo: async (tokens) => {
            try {
              const response = await fetch('https://api.linear.app/graphql', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${tokens.accessToken}`,
                },
                body: JSON.stringify({
                  query: `{
                    viewer {
                      id
                      email
                      name
                      avatarUrl
                    }
                  }`,
                }),
              })

              if (!response.ok) {
                const errorText = await response.text()
                logger.error('Linear API error:', {
                  status: response.status,
                  statusText: response.statusText,
                  body: errorText,
                })
                throw new Error(`Linear API error: ${response.status} ${response.statusText}`)
              }

              const { data, errors } = await response.json()

              if (errors) {
                logger.error('GraphQL errors:', errors)
                throw new Error(`GraphQL errors: ${JSON.stringify(errors)}`)
              }

              if (!data?.viewer) {
                logger.error('No viewer data in response:', data)
                throw new Error('No viewer data in response')
              }

              const viewer = data.viewer

              return {
                id: viewer.id,
                email: viewer.email,
                name: viewer.name,
                emailVerified: true,
                createdAt: new Date(),
                updatedAt: new Date(),
                image: viewer.avatarUrl || undefined,
              }
            } catch (error) {
              logger.error('Error in getUserInfo:', error)
              throw error
            }
          },
        },

        // Slack provider
        {
          providerId: 'slack',
          authorizationUrl: 'https://slack.com/oauth/v2/authorize',
          tokenUrl: 'https://slack.com/api/oauth.v2.access',
          userInfoUrl: 'https://slack.com/api/users.identity',
          scopes: [
            // Bot token scopes only - app acts as a bot user
            'channels:read',
            'channels:history',
            'groups:read',
            'groups:history',
            'chat:write',
            'chat:write.public',
            'users:read',
            'files:write',
            'canvases:write',
          ],
          responseType: 'code',
          accessType: 'offline',
          prompt: 'consent',

          getUserInfo: async (tokens) => {
            try {
              logger.info('Creating Slack bot profile from token data')

              // Extract user identifier from tokens if possible
              let userId = 'slack-bot'
              if (tokens.idToken) {
                try {
                  const decodedToken = JSON.parse(
                    Buffer.from(tokens.idToken.split('.')[1], 'base64').toString()
                  )
                  if (decodedToken.sub) {
                    userId = decodedToken.sub
                  }
                } catch (e) {
                  logger.warn('Failed to decode Slack ID token', { error: e })
                }
              }

              const uniqueId = `${userId}-${Date.now()}`
              const now = new Date()

              return {
                id: uniqueId,
                name: 'Slack Bot',
                email: `${uniqueId.replace(/[^a-zA-Z0-9]/g, '')}@slack.bot`,
                emailVerified: false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error creating Slack bot profile:', { error })
              return null
            }
          },
        },

        // Webflow provider
        {
          providerId: 'webflow',
          authorizationUrl: 'https://webflow.com/oauth/authorize',
          tokenUrl: 'https://api.webflow.com/oauth/access_token',
          userInfoUrl: 'https://api.webflow.com/v2/token/introspect',
          scopes: ['sites:read', 'sites:write', 'cms:read', 'cms:write'],
          responseType: 'code',

          getUserInfo: async (tokens) => {
            try {
              logger.info('Fetching Webflow user info')

              const response = await fetch('https://api.webflow.com/v2/token/introspect', {
                headers: {
                  Authorization: `Bearer ${tokens.accessToken}`,
                },
              })

              if (!response.ok) {
                logger.error('Error fetching Webflow user info:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const data = await response.json()
              const now = new Date()

              const userIds = Array.isArray(data.authorization?.authorizedTo?.userIds)
                ? [
                    ...new Set(
                      data.authorization.authorizedTo.userIds
                        .filter((id: unknown): id is string => typeof id === 'string')
                        .map((id: string) => id.trim())
                        .filter(Boolean)
                    ),
                  ].sort()
                : []
              if (!userIds.length) {
                logger.error('Webflow token introspection returned no stable user identity')
                return null
              }
              const uniqueId = `webflow-${userIds.join(':')}`

              return {
                id: uniqueId,
                name: data.user_name || 'Webflow User',
                email: `${uniqueId.replace(/[^a-zA-Z0-9]/g, '')}@webflow.user`,
                emailVerified: false,
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in Webflow getUserInfo:', { error })
              return null
            }
          },
        },

        {
          providerId: 'hubspot',
          authorizationUrl: 'https://app.hubspot.com/oauth/authorize',
          tokenUrl: 'https://api.hubspot.com/oauth/v3/token',
          scopes: HUBSPOT_OAUTH_SCOPES,
          responseType: 'code',

          getUserInfo: async (tokens) => {
            try {
              const credentials = getSystemOAuthClientCredentialsForRequest('hubspot')
              const response = await fetch('https://api.hubspot.com/oauth/v3/token/introspect', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({
                  client_id: credentials.clientId,
                  client_secret: credentials.clientSecret,
                  token_type_hint: 'access_token',
                  access_token: tokens.accessToken ?? '',
                }).toString(),
              })

              if (!response.ok) {
                logger.error('Error fetching HubSpot token metadata:', {
                  status: response.status,
                  statusText: response.statusText,
                })
                return null
              }

              const profile = await response.json()
              const hubId = String(profile.hub_id ?? 'hubspot')
              const userId = String(profile.user_id ?? profile.user ?? crypto.randomUUID())
              const email = profile.user || `${userId}@hubspot.user`
              const now = new Date()

              return {
                id: `${hubId}-${userId}`,
                name: profile.user || profile.hub_domain || 'HubSpot User',
                email,
                emailVerified: Boolean(profile.user),
                createdAt: now,
                updatedAt: now,
              }
            } catch (error) {
              logger.error('Error in HubSpot getUserInfo:', { error })
              return null
            }
          },
        },
      ] satisfies SystemManagedGenericOAuthConfig[]
    )
      .filter((config) => config.providerId === providerId)
      .map((config) => ({
        ...config,
        // Robinhood assigns its client ID when the authenticated link state is saved.
        get clientId() {
          return credentials.clientId
        },
        clientSecret: credentials.clientSecret,
      })),
  })
  return betterAuth({
    ...auth.options,
    account: {
      ...auth.options.account,
      accountLinking: {
        ...auth.options.account.accountLinking,
        trustedProviders: explicitLink
          ? [...auth.options.account.accountLinking.trustedProviders, providerId]
          : auth.options.account.accountLinking.trustedProviders,
      },
    },
    plugins: [
      ...auth.options.plugins.map((plugin) =>
        plugin.id === 'organization' ? organizationPlugin() : plugin
      ),
      plugin,
    ],
  })
}

export async function getSession(
  headersOverride?: Headers,
  query?: { disableCookieCache: boolean }
) {
  const hdrs = headersOverride ?? (await headers())
  try {
    return await auth.api.getSession({
      headers: hdrs,
      query,
    })
  } catch (error) {
    logger.warn('Failed to fetch session', { error })
    return null
  }
}

export const signIn = auth.api.signInEmail
export const signUp = auth.api.signUpEmail
