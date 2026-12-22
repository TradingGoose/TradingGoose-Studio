import dns from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
import type { BetterAuthOptions, DBAdapter } from 'better-auth'
import { hashPassword } from 'better-auth/crypto'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import { getBillingGateState } from '@/lib/billing/settings'
import { withSubscriptionAdmission } from '@/lib/organization/admission'
import * as images from '@/lib/uploads/contexts/profile-images'
import { handleAuthRequest } from '@/app/api/auth/[...all]/route'
import { GET as listSso } from '@/app/api/auth/sso/providers/route'
import { POST as registerSso } from '@/app/api/auth/sso/register/route'
import { PUT } from '@/app/api/organizations/[id]/route'
import { auth, createProfileAuth } from './auth'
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
  isOrganizationOwnerOrAdmin: async (userId: string, organizationId: string) =>
    tables.member.some(
      (row) =>
        row.userId === userId &&
        row.organizationId === organizationId &&
        (row.role === 'owner' || row.role === 'admin')
    ),
}))
vi.mock('@/lib/billing/core/billing', async (original) => ({
  ...(await original<typeof import('@/lib/billing/core/billing')>()),
  getOrganizationSubscription: vi.fn(),
}))
vi.mock('@/lib/billing/settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/settings')>()),
  getBillingGateState: vi.fn(async () => ({ billingEnabled: false })),
}))

const { transaction, headers } = vi.hoisted(() => ({ transaction: vi.fn(), headers: vi.fn() }))
vi.mock('next/headers', async (original) => ({
  ...(await original<typeof import('next/headers')>()),
  headers,
}))
vi.mock('@tradinggoose/db', async () => ({
  ...(await import('@tradinggoose/db/schema')),
  organizationAdmissionDb: { $client: { options: { max: 10 } }, transaction },
  db: {
    select: selectRows((id, user) =>
      tables.member.filter((row) => row.organizationId === id && row.userId === user)
    ),
  },
}))
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory')
  return {
    drizzleAdapter: (store: { authAdapter?: unknown }) =>
      store.authAdapter ?? memoryAdapter(tables),
  }
})
vi.mock('@modelcontextprotocol/sdk/client/auth.js', () => ({ registerClient }))
vi.mock('@/lib/billing/plans', () => ({ getBetterAuthPlansConfig: () => [] }))
vi.mock('@/lib/system-integrations/resolver', () => ({
  resolveSystemIntegrationDefinitions: resolveDefinitions,
}))

const password = 'test account password'
function request(path: string, body?: object, cookie = '', intendedId?: string) {
  return handleAuthRequest(
    new Request(`${origin}/api/auth${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        origin,
        cookie,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(intendedId && { 'x-sso-organization-id': intendedId }),
      },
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

function selectRows(read: (id: unknown, user: unknown) => unknown) {
  return () => ({
    from: () => ({
      where(statement: SQL) {
        const [id, user] = new PgDialect().sqlToQuery(statement).params
        return { limit: () => read(id, user) }
      },
    }),
  })
}

const held = new Set<string>()
const lookup = vi.fn()
const commit = vi.fn<(adapter: Pick<DBAdapter, 'findMany'>) => Promise<void>>()
const released = vi.fn()
const insertMember = vi.fn()

// Better Auth's memory transaction isolates writes and merges changed rows on commit.
async function admissionTransaction(write: (tx: object) => Promise<unknown>) {
  const locks: string[] = []
  try {
    return await (await auth.$context).adapter.transaction(async (adapter) => {
      const { findOne, create } = adapter
      adapter.findOne = (input) => {
        if (input.model === 'organization' && input.where[0]?.field === 'slug')
          lookup(input.where[0].value, [...locks])
        return findOne(input)
      }
      adapter.create = (input) => {
        if (input.model === 'member') insertMember(input.data)
        return create(input)
      }
      const result = await write({
        authAdapter: () => adapter,
        select: selectRows((id) => tables.organization.filter((row) => row.id === id)),
        execute(statement: SQL) {
          const key = new PgDialect().sqlToQuery(statement).params.join(':')
          if (held.has(key)) return [{ acquired: false }]
          held.add(key)
          locks.push(key)
          return [{ acquired: true }]
        },
      })
      if (result) await commit(adapter)
      return result
    })
  } finally {
    for (const key of locks) held.delete(key)
    released(locks)
  }
}

describe('Organization and SSO access', () => {
  async function ssoSession(role = 'owner') {
    const userId = 'sso-user'
    const cookie = await signIn(userId)
    tables.session[0].activeOrganizationId = 'org-a'
    tables.member.push({ id: 'member-a', userId, organizationId: 'org-a', role })
    return cookie
  }

  beforeEach(() => {
    for (const table of Object.keys(tables)) tables[table] = []
    transaction.mockReset().mockImplementation(admissionTransaction)
    for (const spy of [headers, lookup, commit, released, insertMember]) spy.mockReset()
  })
  afterEach(() => {
    expect(held.size).toBe(0)
    vi.mocked(getOrganizationSubscription).mockReset()
    vi.mocked(getBillingGateState).mockReset()
    vi.restoreAllMocks()
    syncBuiltinESMExports()
    vi.unstubAllGlobals()
  })

  function put(id: string, cookie: string, body: string) {
    const req = new NextRequest(`${origin}/api/organizations/${id}`, {
      method: 'PUT',
      headers: { cookie, origin, 'content-type': 'application/json' },
      body,
    })
    headers.mockResolvedValueOnce(req.headers)
    return PUT(req, { params: Promise.resolve({ id }) })
  }

  async function claimant(method: string, userId: string) {
    const cookie = await signIn(userId)
    const id = `team-${userId}`
    const role = userId === 'a' ? 'owner' : 'admin'
    const team = { id, slug: id, name: id, logo: `/${id}.png`, updatedAt: new Date(0) }
    tables.organization.push({ ...team, createdAt: new Date(0) })
    tables.member.push({ id, organizationId: id, userId, role })
    vi.mocked(getBillingGateState).mockResolvedValue({
      billingEnabled: true,
      stripeConfigured: true,
    })
    const create = method === 'create'
    const fields = { name: `New ${userId}`, logo: `/new-${userId}.png` }
    return {
      team,
      cookie,
      create,
      fields,
      userId,
      lock: create ? `1910620201:${userId}` : `1910620202:${id}`,
      write: (slug: string) =>
        create
          ? request(
              '/organization/create',
              { ...fields, slug, keepCurrentActiveOrganization: true },
              cookie
            )
          : put(id, cookie, JSON.stringify({ ...fields, slug: ` ${slug} ` })),
    }
  }

  function pauseCommit(fail = false) {
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    commit.mockImplementationOnce(async () => {
      await pending
      if (fail) throw new Error('Commit failed')
    })
    return release
  }

  describe.each([false, true])('shared slug with first commit failure %s', (fail) => {
    it.each([
      ['create', 'a', 'create', 'b'],
      ['create', 'b', 'create', 'a'],
      ['PUT', 'a', 'PUT', 'b'],
      ['PUT', 'b', 'PUT', 'a'],
      ['create', 'a', 'PUT', 'b'],
      ['PUT', 'a', 'create', 'b'],
    ])('%s by %s before %s by %s', async (left, a, right, b) => {
      const first = await claimant(left, a)
      const second = await claimant(right, b)
      const slug = 'same_team-2'
      const key = `1910620204:${slug}`
      const cleanup = vi.spyOn(images, 'removeUnusedProfileImage')
      const release = pauseCommit(fail)
      const pending = first.write(slug)
      await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce())
      const waiting = second.write(slug)
      await vi.waitFor(() => expect(released).toHaveBeenCalledWith([second.lock]))
      expect([...held]).toEqual([first.lock, key])
      expect(lookup.mock.calls).toEqual([[slug, [first.lock, key]]])
      expect(tables.organization.some((row) => row.slug === slug)).toBe(false)
      expect(cleanup).not.toHaveBeenCalled()
      const [adapter] = commit.mock.calls[0]
      const staged = await adapter.findMany<{ id: string }>({
        model: 'organization',
        where: [{ field: 'slug', value: slug }],
      })
      expect(staged).toMatchObject([first.fields])
      if (first.create) {
        expect(
          await adapter.findMany({
            model: 'member',
            where: [{ field: 'organizationId', value: staged[0].id }],
          })
        ).toMatchObject([{ userId: a, role: 'owner' }])
      }
      release()
      if (fail && first.create) await expect(pending).rejects.toThrow('Commit failed')
      else expect((await pending).status).toBe(fail ? 500 : 200)
      const response = await waiting
      expect(response.status).toBe(fail ? 200 : 400)
      if (!fail) {
        expect((await response.json()).code).toBe(
          second.create ? 'ORGANIZATION_ALREADY_EXISTS' : 'ORGANIZATION_SLUG_ALREADY_TAKEN'
        )
      }
      expect(lookup.mock.calls).toEqual([
        [slug, [first.lock, key]],
        [slug, [second.lock, key]],
      ])
      expect(commit).toHaveBeenCalledTimes(fail ? 2 : 1)
      const winner = fail ? second : first
      const claims = tables.organization.filter((row) => row.slug === slug)
      expect(claims).toMatchObject([winner.fields])
      for (const writer of [first, second]) {
        if (writer !== winner || writer.create)
          expect(tables.organization).toContainEqual(expect.objectContaining(writer.team))
      }
      expect(tables.organization).toHaveLength(winner.create ? 3 : 2)
      expect(tables.member).toHaveLength(winner.create ? 3 : 2)
      if (winner.create) {
        expect(tables.member).toContainEqual(
          expect.objectContaining({
            userId: winner.userId,
            organizationId: claims[0].id,
            role: 'owner',
          })
        )
        expect(cleanup).not.toHaveBeenCalled()
      } else {
        expect(claims[0].id).toBe(winner.team.id)
        expect(cleanup).toHaveBeenCalledExactlyOnceWith(winner.team.logo)
      }
    })
  })

  it('allows an advisory check and a different slug to progress before the first commit', async () => {
    const first = await claimant('create', 'a')
    const second = await claimant('PUT', 'b')
    const release = pauseCommit()
    const pending = first.write('claimed')
    await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce())
    const check = await request('/organization/check-slug', { slug: 'claimed' }, second.cookie)
    expect(await check.json()).toEqual({ status: true })
    expect(transaction).toHaveBeenCalledOnce()
    expect((await second.write('different')).status).toBe(200)
    release()
    expect((await pending).status).toBe(200)
    expect(tables.organization.map((row) => row.slug)).toEqual(['team-a', 'different', 'claimed'])
  })

  it('rejects malformed or invalid input before admission and keeps personal updates user-only', async () => {
    const { cookie, team } = await claimant('create', 'a')
    const malformed = () =>
      handleAuthRequest(
        new Request(`${origin}/api/auth/organization/create`, {
          method: 'POST',
          headers: { cookie, origin, 'content-type': 'application/json' },
          body: '{',
        })
      )
    expect((await malformed()).status).toBe(400)
    for (const slug of [undefined, null, 123, ['team'], '', ' team ', 'Team', 'a/b']) {
      expect((await request('/organization/create', { name: 'Test', slug }, cookie)).status).toBe(
        400
      )
    }
    expect((await put(team.id, '', '{}')).status).toBe(401)
    expect((await put(team.id, cookie, '{')).status).toBe(500)
    expect(transaction).not.toHaveBeenCalled()
    expect((await request('/update-user', { name: 'Personal' }, cookie)).status).toBe(200)
    expect(tables.user[0].name).toBe('Personal')
    expect(released).toHaveBeenCalledExactlyOnceWith(['1910620201:a'])
    expect(lookup).not.toHaveBeenCalled()
  })

  it('allows the explicit team to retain its own slug after native authorization', async () => {
    const { team, write, lock } = await claimant('PUT', 'b')
    tables.session[0].activeOrganizationId = 'other'
    expect((await write(team.slug)).status).toBe(200)
    expect(lookup).toHaveBeenCalledExactlyOnceWith(team.slug, [lock, `1910620204:${team.slug}`])
    expect(tables.organization[0]).toMatchObject({ id: team.id, name: 'New b', slug: team.slug })
    expect(tables.organization[0].updatedAt).not.toEqual(team.updatedAt)
    expect(tables.session[0].activeOrganizationId).toBe('other')
  })

  it('rolls back a native owner insertion failure and a failed post-update hook', async () => {
    const creator = await claimant('create', 'a')
    const editor = await claimant('PUT', 'b')
    const original = structuredClone([tables.organization, tables.member])
    const cleanup = vi.spyOn(images, 'removeUnusedProfileImage')
    insertMember.mockImplementationOnce(() => {
      throw new Error('Owner insertion failed')
    })
    expect((await creator.write('available')).status).toBe(500)
    expect(insertMember).toHaveBeenCalledOnce()
    expect([tables.organization, tables.member]).toEqual(original)
    const afterUpdateOrganization = vi.fn().mockRejectedValue(new Error('Update failed'))
    vi.spyOn(images, 'organizationProfileImageHooks').mockReturnValueOnce({
      ...images.organizationProfileImageHooks(),
      afterUpdateOrganization,
    })
    expect((await editor.write('available')).status).toBe(500)
    expect(afterUpdateOrganization).toHaveBeenCalledOnce()
    expect([tables.organization, tables.member]).toEqual(original)
    expect(commit).not.toHaveBeenCalled()
    expect(cleanup).not.toHaveBeenCalled()
  })

  it('checks slug availability and creates a second team with its owner while keeping the active team', async () => {
    expect(auth.options.plugins.find((plugin) => plugin.id === 'organization')).toMatchObject({
      options: { membershipLimit: 50 },
    })
    const cookie = await ssoSession('member')
    const slug = 'example'
    const check = () => request('/organization/check-slug', { slug }, cookie)
    const body = { name: 'Example', slug, keepCurrentActiveOrganization: true }
    const create = (cookie = '') => request('/organization/create', body, cookie)
    expect((await create()).status).toBe(401)
    const gate = vi.mocked(getBillingGateState)
    gate.mockResolvedValueOnce({ billingEnabled: false, stripeConfigured: true })
    expect((await create(cookie)).status).toBe(403)
    gate.mockResolvedValue({ billingEnabled: true, stripeConfigured: true })
    expect(await (await check()).json()).toEqual({ status: true })
    commit.mockImplementationOnce(() => {
      throw new Error('Commit failed')
    })
    await expect(create(cookie)).rejects.toThrow('Commit failed')
    expect(tables.organization).toHaveLength(0)
    expect(tables.member).toHaveLength(1)
    const created = await create(cookie)
    expect(created.status).toBe(200)
    const { id } = await created.json()
    expect(await (await check()).json()).toMatchObject({ code: 'ORGANIZATION_SLUG_ALREADY_TAKEN' })
    expect(await (await create(cookie)).json()).toMatchObject({
      code: 'ORGANIZATION_ALREADY_EXISTS',
    })
    expect(tables.session[0].activeOrganizationId).toBe('org-a')
    expect(tables.organization).toMatchObject([{ id, slug }])
    expect(tables.member).toMatchObject([
      { organizationId: 'org-a', userId: 'sso-user', role: 'member' },
      { organizationId: id, userId: 'sso-user', role: 'owner' },
    ])
  })

  it('lists all 100 memberships and the newly created 101st team without changing active team', async () => {
    const cookie = await signIn('viewer')
    const createdAt = new Date()
    const ids = Array.from({ length: 100 }, (_, i) => `org-${i}`)
    const other = { userId: 'other', role: 'member', createdAt }
    tables.user.push({ ...tables.user[0], id: other.userId, email: 'other@example.test' })
    for (const id of [...ids, 'private']) {
      tables.organization.push({ id, name: id, slug: id, createdAt })
      const userId = id === 'private' ? other.userId : 'viewer'
      tables.member.push({ id, userId, organizationId: id, role: 'member', createdAt })
    }
    tables.session[0].activeOrganizationId = ids[0]
    const get = (path: string) => request(`/organization/${path}`, undefined, cookie)
    const list = async () => {
      const teams: { id: string }[] = await (await get('list')).json()
      return teams.map(({ id }) => id).sort()
    }
    expect(await list()).toEqual([...ids].sort())
    vi.mocked(getBillingGateState).mockResolvedValue({
      billingEnabled: true,
      stripeConfigured: true,
    })
    const created = await request(
      '/organization/create',
      { name: 'New', slug: 'new', keepCurrentActiveOrganization: true },
      cookie
    )
    expect(created.status).toBe(200)
    const { id } = await created.json()
    expect(await list()).toEqual([...ids, id].sort())
    expect(tables.session[0].activeOrganizationId).toBe(ids[0])

    tables.member.push({ ...other, id: 'second', organizationId: id })
    const page = await (await get(`list-members?organizationId=${id}&limit=1`)).json()
    expect(page.total).toBe(2)
    expect(page.members).toHaveLength(1)
    expect((await get('list-members?organizationId=private')).status).toBe(403)
  })

  it('reserves managed OAuth IDs on the native SSO registration endpoint', async () => {
    const cookie = await ssoSession()
    expect((await auth.$context).socialProviders.map(({ id }) => id)).not.toContain('tradier-live')
    const outgoing = vi.fn()
    vi.stubGlobal('fetch', outgoing)
    const result = await request(
      '/sso/register',
      {
        providerId: 'tradier-live',
        organizationId: 'org-a',
        issuer: 'https://idp.example.com',
        domain: 'example.com',
        oidcConfig: { clientId: 'client', clientSecret: 'secret' },
      },
      cookie,
      'org-a'
    )
    expect(result.status).toBe(422)
    expect(outgoing).not.toHaveBeenCalled()
    expect(tables.ssoProvider).toEqual([])
  })

  it('binds native registration to the intended team and enforces provider and domain limits', async () => {
    const cookie = await ssoSession()
    const issuer = 'https://idp.example.com'
    const providerId = 'a'.repeat(44)
    vi.stubGlobal('fetch', vi.fn())
    const register = (
      id: string,
      domain = ' EXAMPLE.com, Example.org,example.com, ',
      organizationId = 'org-a',
      intent = 'org-a'
    ) =>
      request(
        '/sso/register',
        {
          providerId: id,
          organizationId,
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
        cookie,
        intent
      )
    expect((await register(providerId, undefined, 'org-b')).status).toBe(409)
    expect((await register(providerId, undefined, 'org-a', 'org-b')).status).toBe(409)
    expect((await register(providerId, undefined, 'org-a', '')).status).toBe(400)
    expect(tables.ssoProvider).toEqual([])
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

  it('lets a noncreator admin verify a provider only for its eligible active team', async () => {
    const cookie = await ssoSession('admin')
    tables.ssoProvider.push({
      id: 'provider-id',
      providerId: 'okta',
      userId: 'other-creator',
      organizationId: 'org-a',
      domain: 'example.test',
      domainVerified: false,
    })
    tables.member.push({
      id: 'member-b',
      userId: 'sso-user',
      organizationId: 'org-b',
      role: 'admin',
    })
    const txt = vi.spyOn(dns, 'resolveTxt').mockResolvedValue([])
    syncBuiltinESMExports()
    const body = { providerId: 'okta' }
    for (const path of ['/sso/request-domain-verification', '/sso/verify-domain']) {
      const call = () => request(path, body, cookie, 'org-a')
      expect((await request(path, body)).status).toBe(401)
      tables.session[0].activeOrganizationId = null
      expect((await call()).status).toBe(400)
      tables.session[0].activeOrganizationId = 'org-b'
      expect((await call()).status).toBe(409)
      expect((await request(path, body, cookie, 'org-b')).status).toBe(404)
      tables.session[0].activeOrganizationId = 'org-a'
      expect((await request(path, body, cookie)).status).toBe(400)
      tables.member[0].role = 'member'
      expect((await call()).status).toBe(403)
      tables.member[0].role = 'admin'
      vi.mocked(getBillingGateState).mockResolvedValueOnce({
        billingEnabled: true,
        stripeConfigured: true,
      })
      expect((await call()).status).toBe(403)
    }
    expect(txt).not.toHaveBeenCalled()
    expect(tables.verification).toEqual([])
    const token = await request('/sso/request-domain-verification', body, cookie, 'org-a')
    expect(token.status).toBe(201)
    txt.mockResolvedValue([[(await token.json()).domainVerificationToken]])
    expect((await request('/sso/verify-domain', body, cookie, 'org-a')).status).toBe(204)
    expect(txt).toHaveBeenCalledWith('_better-auth-token-okta.example.test')
    expect(tables.ssoProvider[0].domainVerified).toBe(true)
  })

  it('rejects a stale active organization in a real cached session', async () => {
    const cookie = await ssoSession()
    const options: BetterAuthOptions = (await auth.$context).options
    const original = options.session
    options.session = { ...original, cookieCache: { enabled: true } }
    try {
      const cached = `${cookie}; ${cookies(await request('/get-session', undefined, cookie))}`
      tables.session[0].activeOrganizationId = 'org-b'
      const stale = await request('/get-session', undefined, cached)
      expect((await stale.json()).session.activeOrganizationId).toBe('org-a')
      const headers = { cookie: cached, 'x-sso-organization-id': 'org-a' }
      expect((await listSso(new NextRequest(origin, { headers }))).status).toBe(409)
      expect((await registerSso(new NextRequest(origin, { method: 'POST', headers }))).status).toBe(
        409
      )
      for (const path of ['/sso/request-domain-verification', '/sso/verify-domain']) {
        expect((await request(path, { providerId: 'okta' }, cached, 'org-a')).status).toBe(409)
      }
    } finally {
      options.session = original
    }
  })

  it.each(['team', 'role', 'entitlement'])(
    'rechecks the %s after wrapper discovery before native registration',
    async (change) => {
      const cookie = await ssoSession()
      const issuer = 'https://93.184.216.34'
      const discovery = vi.fn(async () => {
        if (change === 'team') tables.session[0].activeOrganizationId = 'org-b'
        if (change === 'role') tables.member[0].role = 'member'
        if (change === 'entitlement')
          vi.mocked(getBillingGateState).mockResolvedValue({
            billingEnabled: true,
            stripeConfigured: true,
          })
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
        })
      })
      vi.spyOn(dns, 'lookup').mockImplementation(
        vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
      )
      syncBuiltinESMExports()
      vi.stubGlobal('fetch', discovery)
      const response = await registerSso(
        new NextRequest(`${origin}/api/auth/sso/register`, {
          method: 'POST',
          headers: {
            origin,
            cookie,
            'content-type': 'application/json',
            'x-sso-organization-id': 'org-a',
          },
          body: JSON.stringify({
            providerId: 'okta',
            providerType: 'oidc',
            domain: 'example.com',
            issuer,
            clientId: 'client',
            clientSecret: 'secret',
          }),
        })
      )
      expect(discovery).toHaveBeenCalledOnce()
      expect(response.status).toBe(change === 'team' ? 409 : 403)
      expect(tables.ssoProvider).toEqual([])
    }
  )

  it('runs native member removal for self-leave without granting removal in the global auth instance', async () => {
    const cookie = await ssoSession('member')
    const organizationId = 'org-a'
    tables.organization.push({ id: organizationId, name: 'SSO', slug: 'sso' })
    const input = {
      headers: new Headers({ cookie, origin }),
      body: { organizationId, memberIdOrEmail: 'member-a' },
    }
    await expect(auth.api.removeMember(input)).rejects.toMatchObject({ status: 'UNAUTHORIZED' })
    await withSubscriptionAdmission({ organizationId }, (tx) =>
      createProfileAuth(tx, true).api.removeMember(input)
    )
    expect(tables.member).toEqual([])
    expect(tables.session[0].activeOrganizationId).toBeNull()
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
      tables.organization.push({ id: organizationId, name: 'SSO', slug: 'sso' })
      if (scenario === 'full') {
        for (let i = 0; i < 50; i++)
          tables.member.push({ id: String(i), organizationId, userId: String(i), role: 'member' })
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
      if (scenario === 'member elsewhere without billing')
        expect(getOrganizationSubscription).not.toHaveBeenCalled()
      else
        expect(getOrganizationSubscription).toHaveBeenCalledExactlyOnceWith(
          organizationId,
          expect.anything(),
          'admission'
        )
      if (scenario === 'ineligible' || scenario === 'full') {
        expect(tables.member).toEqual(previousMembers)
        return
      }
      expect(insertMember).toHaveBeenCalledOnce()
      expect(tables.member).toEqual([
        ...previousMembers,
        expect.objectContaining({ userId, organizationId, role: 'member' }),
      ])
      const memberships = structuredClone(tables.member)
      const repeat = await githubSignIn()
      expect(repeat.status).toBe(302)
      const returningSession = await request('/get-session', undefined, cookies(repeat))
      expect((await returningSession.json()).user.id).toBe(userId)
      expect(tables.member).toEqual(memberships)
      expect(insertMember).toHaveBeenCalledOnce()
    }
  )
})
