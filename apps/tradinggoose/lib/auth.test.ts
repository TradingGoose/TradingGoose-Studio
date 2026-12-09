import { betterAuth } from 'better-auth'
import { hashPassword } from 'better-auth/crypto'
import { parseAdditionalUserInputFromProviderProfile } from 'better-auth/db'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getBillingGateState } from '@/lib/billing/settings'
import { validateSeatAvailability } from '@/lib/billing/validation/seat-management'
import { handleAuthRequest } from '@/app/api/auth/[...all]/route'
import { auth } from './auth'
import { defaultProfile, profileSchema } from './auth/profile'
import { isHosted } from './environment'
import { getRobinhoodOAuthRedirectUri } from './oauth/robinhood-constants'

const { tables, resolveDefinitions, registerClient, origin } = vi.hoisted(() => {
  const origin = 'http://localhost:3000'
  vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  vi.stubEnv('SSO_ENABLED', 'true')
  vi.stubEnv('GITHUB_CLIENT_ID', 'fixture-client')
  vi.stubEnv('GITHUB_CLIENT_SECRET', 'fixture-secret')
  vi.stubEnv('BETTER_AUTH_SECRET', 'test-secret-for-managed-oauth-fixture-only')
  return {
    origin,
    tables: {
      user: [],
      account: [],
      session: [],
      verification: [],
      organization: [],
      member: [],
      invitation: [],
      ssoProvider: [],
    } as Record<string, Record<string, unknown>[]>,
    resolveDefinitions: vi.fn(),
    registerClient: vi.fn(),
  }
})

vi.mock('@/lib/billing/core/organization', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/core/organization')>()),
  hasOrganizationMembership: vi.fn(async (userId: string) =>
    tables.member.some((row) => row.userId === userId)
  ),
  isOrganizationOwnerOrAdmin: vi.fn(async () => true),
}))
vi.mock('@/lib/billing/validation/seat-management', async (original) => ({
  ...(await original<typeof import('@/lib/billing/validation/seat-management')>()),
  validateSeatAvailability: vi.fn(),
}))
vi.mock('@/lib/billing/core/billing', async (original) => ({
  ...(await original<typeof import('@/lib/billing/core/billing')>()),
  getOrganizationSubscription: vi.fn(),
}))
vi.mock('@/lib/billing/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/settings')>()),
  getBillingGateState: vi.fn(async () => ({ billingEnabled: false })),
}))

vi.mock('@/lib/organization/admission', () => ({
  withOrganizationAdmission: (target: unknown, callback: (tx: object) => unknown) => callback({}),
}))
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory')
  return { drizzleAdapter: () => memoryAdapter(tables) }
})
vi.mock('@modelcontextprotocol/sdk/client/auth.js', () => ({ registerClient }))
vi.mock('@/lib/registration/service', () => ({
  getRegistrationEligibility: async () => ({ allowed: true }),
  markWaitlistEntrySignedUp: vi.fn(),
}))
vi.mock('@/lib/workspaces/service', () => ({ createDefaultWorkspaceForUser: vi.fn() }))
vi.mock('@/lib/billing/plans', () => ({ getBetterAuthPlansConfig: () => [] }))
vi.mock('@/lib/system-integrations/resolver', () => ({
  resolveSystemIntegrationDefinitions: resolveDefinitions,
}))

const password = 'test account password'
function request(path: string, body?: object, cookie = '') {
  return handleAuthRequest(
    new Request(`${origin}/api/auth${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { origin, cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
  )
}

function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
}

async function signIn(userId: string) {
  const email = `${userId}@example.test`
  const date = new Date()
  tables.user.push({
    id: userId,
    email,
    name: userId,
    profile: defaultProfile,
    emailVerified: true,
    createdAt: date,
    updatedAt: date,
  })
  tables.account.push({
    id: `password-${userId}`,
    accountId: userId,
    userId,
    providerId: 'credential',
    password: await hashPassword(password),
    createdAt: date,
    updatedAt: date,
  })
  const response = await request('/sign-in/email', { email, password })
  expect(response.status).toBe(200)
  return cookies(response)
}

async function startLink(provider: string, session: string, destination: string) {
  const response = await request(
    '/link-social',
    { provider, callbackURL: destination, errorCallbackURL: destination },
    session
  )
  expect(response.status).toBe(200)
  return {
    url: new URL((await response.json()).url),
    cookie: [session, cookies(response)].join('; '),
  }
}

function completeLink(provider: string, link: Awaited<ReturnType<typeof startLink>>, code: string) {
  return request(
    `/callback/${provider}?code=${code}&state=${link.url.searchParams.get('state')}`,
    undefined,
    link.cookie
  )
}

describe('managed OAuth through the auth handler', () => {
  beforeEach(() => {
    for (const table of Object.keys(tables)) tables[table] = []
    registerClient.mockReset()
    resolveDefinitions.mockReset().mockResolvedValue({})
  })
  afterEach(() => vi.unstubAllGlobals())

  it('normalizes native signup and update, preserves omitted profiles and clears both fields', async () => {
    const signup = { email: 'native@example.com', username: 'nativeuser', name: 'Native', password }
    const draft = {
      about: '  First\nSecond  ',
      profileLinks: [' https://z.test ', ' ', 'http://a.test', 'https://z.test'],
    }
    const normalized = {
      about: 'First\nSecond',
      profileLinks: ['https://z.test', 'http://a.test', 'https://z.test'],
    }
    const parseProvider = (data: Record<string, unknown>, action: 'create' | 'update') =>
      parseAdditionalUserInputFromProviderProfile(auth.options, data, action)
    expect(parseProvider({}, 'create').profile).toEqual(defaultProfile)
    expect(parseProvider({}, 'update')).not.toHaveProperty('profile')
    for (const action of ['create', 'update'] as const) {
      expect(parseProvider({ profile: draft }, action).profile).toEqual(normalized)
    }
    const created = await request('/sign-up/email', { ...signup, profile: draft })
    expect(created.status).toBe(200)
    expect((await created.json()).user.profile).toEqual(normalized)
    const cookie = cookies(created)
    const { adapter } = await auth.$context
    const stored = () =>
      adapter.findOne({ model: 'user', where: [{ field: 'email', value: signup.email }] })
    const update = (body: object) => request('/update-user', body, cookie)
    const other = { ...signup, username: 'seconduser', email: 'second@example.com' }
    for (const invalid of [
      null,
      { about: 'Partial' },
      { profileLinks: [] },
      { about: 42, profileLinks: [] },
      { about: null, profileLinks: 'https://one.test' },
      { ...draft, extra: true },
      ...['mailto:a@b.test', '/relative', 'https:relative', 'ftp://bad.test', 'https://'].map(
        (url) => ({ about: null, profileLinks: [url] })
      ),
    ]) {
      expect(profileSchema.safeParse(invalid).success).toBe(false)
      for (const action of ['create', 'update'] as const) {
        expect(() => parseProvider({ profile: invalid }, action)).toThrow()
      }
      expect((await request('/sign-up/email', { ...other, profile: invalid })).status).toBe(400)
      expect((await update({ profile: invalid })).status).toBe(400)
    }
    expect(tables.user).toHaveLength(1)
    expect(await stored()).toMatchObject({ profile: normalized })
    expect((await update({ name: 'Renamed', image: 'https://example.com/me.png' })).status).toBe(
      200
    )
    expect(await stored()).toMatchObject({
      name: 'Renamed',
      image: 'https://example.com/me.png',
      profile: normalized,
    })
    const replacement = { about: '  Replacement  ', profileLinks: [' http://x.test ', ''] }
    expect((await update({ profile: replacement })).status).toBe(200)
    expect(await stored()).toMatchObject({
      profile: { about: 'Replacement', profileLinks: ['http://x.test'] },
    })
    expect((await update({ profile: draft })).status).toBe(200)
    expect(await stored()).toMatchObject({ profile: normalized })
    expect((await update({ profile: { about: '  ', profileLinks: [] } })).status).toBe(200)
    expect(await stored()).toMatchObject({ profile: defaultProfile })
    const withDefault = await request('/sign-up/email', other)
    expect(withDefault.status).toBe(200)
    expect((await withDefault.json()).user.profile).toEqual(defaultProfile)
  })

  it('validates mapped GitHub data on account creation and returning sign-in', async () => {
    const email = 'mapped@example.com'
    let blog = ' https://first.test '
    const oauth = betterAuth({
      ...auth.options,
      socialProviders: {
        github: {
          clientId: 'fixture',
          clientSecret: 'fixture',
          overrideUserInfoOnSignIn: true,
          mapProfileToUser: ({ bio, blog }) => ({ profile: { about: bio, profileLinks: [blog] } }),
        },
      },
    })
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      switch (new URL(new Request(input).url).pathname) {
        case '/login/oauth/access_token':
          return Response.json({ access_token: 'fixture', token_type: 'bearer' })
        case '/user':
          return Response.json({ id: 42, login: 'mapped', email, bio: '  From GitHub  ', blog })
        case '/user/emails':
          return Response.json([{ email, primary: true, verified: true }])
        default:
          throw new Error('Unexpected GitHub fixture request')
      }
    })
    const signIn = async () => {
      const start = await oauth.api.signInSocial({
        body: { provider: 'github', callbackURL: '/workspace' },
        asResponse: true,
      })
      const state = new URL((await start.json()).url).searchParams.get('state')
      return oauth.handler(
        new Request(`${origin}/api/auth/callback/github?code=fixture&state=${state}`, {
          headers: { cookie: cookies(start) },
        })
      )
    }
    const { adapter } = await oauth.$context
    const stored = () =>
      adapter.findOne({ model: 'user', where: [{ field: 'email', value: email }] })
    expect((await signIn()).headers.get('location')).toBe('/workspace')
    expect(await stored()).toMatchObject({
      profile: { about: 'From GitHub', profileLinks: ['https://first.test'] },
    })
    blog = ' https://second.test '
    expect((await signIn()).headers.get('location')).toBe('/workspace')
    const before = await stored()
    expect(before).toMatchObject({
      profile: { about: 'From GitHub', profileLinks: ['https://second.test'] },
    })
    blog = 'ftp://invalid.test'
    expect((await signIn()).headers.get('location')).not.toBe('/workspace')
    expect(await stored()).toEqual(before)
  })

  it('starts with optional providers unconfigured and reads a password session from its cookie', async () => {
    const session = await signIn('password-user')
    const response = await request('/get-session', undefined, session)
    expect((await response.json()).user.id).toBe('password-user')
    expect(resolveDefinitions).not.toHaveBeenCalled()
  })

  it('keeps concurrent Robinhood registrations, token exchanges and saved accounts with their initiating users', async () => {
    resolveDefinitions.mockResolvedValue({ robinhood: { isEnabled: true, secrets: {} } })
    let registrations = 0
    registerClient.mockImplementation(async (_resource, { clientMetadata }) => ({
      ...clientMetadata,
      client_id: `registration-${++registrations}`,
    }))
    const exchanges: Record<string, string | null> = {}
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const outgoing = new Request(input, init)
      expect(outgoing.url).toBe('https://api.robinhood.com/oauth2/token/')
      const body = new URLSearchParams(await outgoing.text())
      const code = body.get('code')!
      exchanges[code] = body.get('client_id')
      expect(body.get('redirect_uri')).toBe(getRobinhoodOAuthRedirectUri(origin, isHosted))
      return Response.json({
        access_token: `access-${code}`,
        refresh_token: `refresh-${code}`,
        token_type: 'Bearer',
        user_uuid: code,
      })
    })

    expect((await request('/link-social', { provider: 'robinhood' })).status).toBe(401)
    expect(registerClient).not.toHaveBeenCalled()
    const users = ['alice', 'bob']
    const sessions = await Promise.all(users.map(signIn))
    const links = await Promise.all(
      sessions.map((session, index) =>
        startLink('robinhood', session, `/workspace/${users[index]}`)
      )
    )
    const ids = links.map(({ url }) => url.searchParams.get('client_id'))
    expect(new Set(ids)).toEqual(new Set(['registration-1', 'registration-2']))
    const callbacks = await Promise.all(
      links.map((link, index) => completeLink('robinhood', link, users[index]))
    )
    for (const [index, userId] of users.entries()) {
      expect(callbacks[index].headers.get('location')).toBe(`/workspace/${userId}`)
      expect(exchanges[userId]).toBe(ids[index])
      expect(tables.account).toContainEqual(
        expect.objectContaining({
          providerId: 'robinhood',
          userId,
          accountId: userId,
          oauthClientId: ids[index],
          refreshToken: `refresh-${userId}`,
        })
      )
    }
  })

  const googleServices = [
    'google-calendar',
    'google-email',
    'google-drive',
    'google-docs',
    'google-sheets',
    'google-forms',
    'google-vault',
  ]
  it.each(googleServices)('links %s with the managed client and callback', async (provider) => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwk = await exportJWK(publicKey)
    const issuer = 'https://accounts.google.com'
    let clientId = 'first-client'
    let nonce: string | null = null
    resolveDefinitions.mockImplementation(async () => ({
      [provider]: {
        isEnabled: true,
        secrets: { client_id: clientId, client_secret: 'configured-secret' },
      },
    }))
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const outgoing = new Request(input, init)
      switch (new URL(outgoing.url).pathname) {
        case '/.well-known/openid-configuration':
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/keys`,
            id_token_signing_alg_values_supported: ['RS256'],
          })
        case '/keys':
          return Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] })
        case '/token': {
          const body = new URLSearchParams(await outgoing.text())
          expect(body.get('client_id')).toBe(clientId)
          expect(body.get('client_secret')).toBe('configured-secret')
          expect(body.get('redirect_uri')).toBe(`${origin}/api/auth/callback/${provider}`)
          const idToken = await new SignJWT({
            nonce,
            email: 'owner@example.test',
            email_verified: true,
            name: 'Owner',
          })
            .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
            .setIssuer(issuer)
            .setSubject('google-user')
            .setAudience(clientId)
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(privateKey)
          return Response.json({
            id_token: idToken,
            access_token: 'access',
            token_type: 'Bearer',
          })
        }
        default:
          throw new Error(`Unexpected fixture URL ${outgoing.url}`)
      }
    })
    const session = await signIn('owner')
    for (const id of ['first-client', 'rotated-client']) {
      clientId = id
      const link = await startLink(provider, session, '/workspace')
      expect(link.url.searchParams.get('client_id')).toBe(id)
      expect(link.url.searchParams.get('redirect_uri')).toBe(
        `${origin}/api/auth/callback/${provider}`
      )
      nonce = link.url.searchParams.get('nonce')
      expect(nonce).toBeTruthy()
      const response = await completeLink(provider, link, 'code')
      expect(response.headers.get('location')).toBe('/workspace')
    }
    expect(tables.account.filter((account) => account.providerId === provider)).toEqual([
      expect.objectContaining({ userId: 'owner', accountId: 'google-user' }),
    ])
  })

  it('preserves the client registration until a replacement refresh token is available', async () => {
    const { runWithSystemOAuthClientCredentials } = await import('./oauth/system-managed-config')
    const update = auth.options.databaseHooks.account.update.before
    await runWithSystemOAuthClientCredentials(
      async () => {
        expect(await update({ accessToken: 'new-access' })).toBeUndefined()
        expect(await update({ refreshToken: 'new-refresh' })).toEqual({
          data: { refreshToken: 'new-refresh', oauthClientId: 'new-client' },
        })
      },
      { robinhood: { clientId: 'new-client', clientSecret: '', fields: {} } }
    )
  })

  it('returns a declined consent to the initiating workspace with query and fragment intact', async () => {
    resolveDefinitions.mockResolvedValue({ robinhood: { isEnabled: true, secrets: {} } })
    registerClient.mockImplementation(async (_resource, { clientMetadata }) => ({
      ...clientMetadata,
      client_id: 'registered-client',
    }))
    const destination = '/workspace/one/integrations?oauth_connected=robinhood#node=2'
    const link = await startLink('robinhood', await signIn('owner'), destination)
    const result = await request(
      `/callback/robinhood?error=access_denied&error_description=User+denied+access&state=${link.url.searchParams.get('state')}`,
      undefined,
      link.cookie
    )
    expect(result.headers.get('location')).toBe(
      '/workspace/one/integrations?oauth_connected=robinhood&error=access_denied&error_description=User+denied+access#node=2'
    )
    expect(tables.account.filter((account) => account.providerId === 'robinhood')).toHaveLength(0)
  })
})

describe('Organization and SSO access', () => {
  beforeEach(() => {
    for (const table of Object.keys(tables)) tables[table] = []
  })
  afterEach(() => {
    vi.mocked(getOrganizationSubscription).mockReset()
    vi.mocked(getBillingGateState).mockReset()
    vi.mocked(validateSeatAvailability).mockReset()
    vi.unstubAllGlobals()
  })

  it('refuses organization creation after another membership is admitted and creates its owner together otherwise', async () => {
    vi.mocked(getBillingGateState).mockResolvedValue({
      billingEnabled: true,
      stripeConfigured: true,
    })
    const create = (cookie = '') =>
      request('/organization/create', { name: 'Example', slug: 'example' }, cookie)
    expect((await create()).status).toBe(401)
    const cookie = await signIn('candidate')
    tables.member.push({ userId: 'candidate', organizationId: 'first' })
    expect((await create(cookie)).status).toBe(403)
    expect(tables.organization).toHaveLength(0)
    tables.member.length = 0
    const created = await create(cookie)
    expect(created.status).toBe(200)
    const { id } = await created.json()
    expect(tables.organization).toMatchObject([{ id, slug: 'example' }])
    expect(tables.member).toMatchObject([
      { organizationId: id, userId: 'candidate', role: 'owner' },
    ])
  })

  it('reserves managed OAuth IDs on the native SSO registration endpoint', async () => {
    const cookie = await signIn('managed-provider-owner')
    expect((await auth.$context).socialProviders.map(({ id }) => id)).not.toContain('tradier-live')
    const outgoing = vi.fn()
    vi.stubGlobal('fetch', outgoing)
    const result = await request(
      '/sso/register',
      {
        providerId: 'tradier-live',
        issuer: 'https://idp.example.com',
        domain: 'example.com',
        oidcConfig: { clientId: 'client', clientSecret: 'secret' },
      },
      cookie
    )
    expect(result.status).toBe(422)
    expect(outgoing).not.toHaveBeenCalled()
    expect(tables.ssoProvider).toEqual([])
  })

  it('accepts 44-character provider IDs and rejects 45 on native SSO registration', async () => {
    const cookie = await signIn('sso-owner')
    const issuer = 'https://idp.example.com'
    const providerId = 'a'.repeat(44)
    vi.stubGlobal('fetch', vi.fn())
    const register = (id: string, domain = ' EXAMPLE.com, Example.org,example.com, ') =>
      request(
        '/sso/register',
        {
          providerId: id,
          issuer,
          domain,
          oidcConfig: {
            clientId: 'client',
            clientSecret: 'secret',
            authorizationEndpoint: `${issuer}/authorize`,
            tokenEndpoint: `${issuer}/token`,
            jwksEndpoint: `${issuer}/keys`,
            skipDiscovery: true,
          },
        },
        cookie
      )
    expect((await register(providerId)).status).toBe(200)
    expect(tables.ssoProvider[0].domain).toBe('example.com,example.org')
    expect((await register('empty-domains', ' , , ')).status).toBe(400)
    const rejected = await register(`${providerId}a`)
    expect(rejected.status).toBe(422)
    expect(await rejected.json()).toMatchObject({
      message: 'SSO provider IDs must be 44 characters or fewer',
    })
    expect(tables.ssoProvider.map((provider) => provider.providerId)).toEqual([providerId])
  })

  it('requires an eligible active organization that owns the provider', async () => {
    const cookie = await signIn('sso-owner')
    tables.ssoProvider.push({
      id: 'provider-id',
      providerId: 'okta',
      userId: 'sso-owner',
      organizationId: 'org-b',
      domain: 'example.test',
    })
    tables.member.push({
      id: 'member-id',
      userId: 'sso-owner',
      organizationId: 'org-b',
      role: 'owner',
      createdAt: new Date(),
    })
    for (const path of ['/sso/request-domain-verification', '/sso/verify-domain']) {
      const call = () => request(path, { providerId: 'okta' }, cookie)
      expect((await request(path, { providerId: 'okta' })).status).toBe(401)
      tables.session[0].activeOrganizationId = 'org-a'
      expect((await call()).status).toBe(404)
      tables.session[0].activeOrganizationId = 'org-b'
      vi.mocked(getBillingGateState).mockResolvedValueOnce({
        billingEnabled: true,
        stripeConfigured: true,
      })
      expect((await call()).status).toBe(403)
    }
    expect(
      (await request('/sso/request-domain-verification', { providerId: 'okta' }, cookie)).status
    ).toBe(201)
  })

  it.each([
    'ineligible',
    'full',
    'member elsewhere',
    'member elsewhere without billing',
    'eligible',
  ] as const)(
    'applies organization provisioning policy on a verified GitHub sign-in (%s)',
    async (scenario) => {
      const userId = 'social-user'
      const email = `${userId}@example.test`
      const organizationId = 'org-a'
      await signIn(userId)
      tables.account.push({ id: 'github-link', providerId: 'github', accountId: '42', userId })
      tables.ssoProvider.push({
        id: 'sso-a',
        providerId: 'okta',
        organizationId,
        domain: 'example.test',
        domainVerified: true,
      })
      if (scenario.startsWith('member elsewhere')) {
        tables.member.push({ id: 'member-b', organizationId: 'org-b', userId, role: 'admin' })
      }
      const previousMembers = [...tables.member]
      vi.mocked(getBillingGateState).mockResolvedValue({
        billingEnabled: scenario !== 'member elsewhere without billing',
        stripeConfigured: true,
      })
      vi.mocked(getOrganizationSubscription, { partial: true, deep: true }).mockResolvedValue({
        tier: {
          ownerType: 'organization',
          canConfigureSso: scenario !== 'ineligible',
        },
      })
      const seats = vi.mocked(validateSeatAvailability).mockResolvedValue({
        canInvite: scenario !== 'full',
        availableSeats: scenario === 'full' ? 0 : 1,
        currentSeats: scenario === 'full' ? 2 : 1,
        maxSeats: 2,
      })
      vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
        switch (new URL(new Request(input).url).pathname) {
          case '/login/oauth/access_token':
            return Response.json({ access_token: 'fixture-token', token_type: 'bearer' })
          case '/user':
            return Response.json({ id: 42, login: userId, email })
          case '/user/emails':
            return Response.json([{ email, primary: true, verified: true }])
          default:
            throw new Error('Unexpected GitHub fixture request')
        }
      })
      const githubSignIn = async () => {
        const start = await request('/sign-in/social', {
          provider: 'github',
          callbackURL: '/workspace',
        })
        expect(start.status).toBe(200)
        const url = new URL((await start.json()).url)
        return completeLink('github', { url, cookie: cookies(start) }, 'fixture-code')
      }
      const callback = await githubSignIn()
      expect(callback.status).toBe(302)
      expect(callback.headers.get('location')).toBe('/workspace')
      const session = await request('/get-session', undefined, cookies(callback))
      expect((await session.json()).user.id).toBe(userId)
      if (scenario !== 'eligible') {
        expect(tables.member).toEqual(previousMembers)
        return
      }
      expect(seats).toHaveBeenCalledWith(organizationId, 1, expect.anything())
      expect(tables.member).toEqual([
        expect.objectContaining({ userId, organizationId, role: 'member' }),
      ])
      const membership = { ...tables.member[0] }
      seats
        .mockClear()
        .mockResolvedValue({ canInvite: false, currentSeats: 2, availableSeats: 0, maxSeats: 2 })
      const repeat = await githubSignIn()
      expect(repeat.status).toBe(302)
      const returningSession = await request('/get-session', undefined, cookies(repeat))
      expect((await returningSession.json()).user.id).toBe(userId)
      expect(tables.member).toEqual([membership])
      expect(seats).not.toHaveBeenCalled()
    }
  )
})
