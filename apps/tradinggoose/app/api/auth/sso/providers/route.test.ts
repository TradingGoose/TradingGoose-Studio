/**
 * @vitest-environment node
 */

import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockGetSession,
  mockIsOrganizationOwnerOrAdmin,
  mockGetOrganizationSubscription,
  mockGetBillingGateState,
  mockSelect,
  mockLogger,
} = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockIsOrganizationOwnerOrAdmin: vi.fn(),
  mockGetOrganizationSubscription: vi.fn(),
  mockGetBillingGateState: vi.fn(),
  mockSelect: vi.fn(),
  mockLogger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}))

vi.mock('@tradinggoose/db', () => ({
  db: {
    select: (...args: unknown[]) => mockSelect(...args),
  },
  ssoProvider: {
    id: 'sso_provider.id',
    providerId: 'sso_provider.provider_id',
    domain: 'sso_provider.domain',
    issuer: 'sso_provider.issuer',
    oidcConfig: 'sso_provider.oidc_config',
    samlConfig: 'sso_provider.saml_config',
    domainVerified: 'sso_provider.domain_verified',
    organizationId: 'sso_provider.organization_id',
  },
}))

vi.mock('drizzle-orm', () => ({
  eq: (...args: unknown[]) => ({ kind: 'eq', args }),
}))

vi.mock('@/lib/auth', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}))

vi.mock('@/lib/billing/core/organization', () => ({
  isOrganizationOwnerOrAdmin: (...args: unknown[]) => mockIsOrganizationOwnerOrAdmin(...args),
}))

vi.mock('@/lib/billing/core/billing', () => ({
  getOrganizationSubscription: (...args: unknown[]) => mockGetOrganizationSubscription(...args),
}))

vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: (...args: unknown[]) => mockGetBillingGateState(...args),
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => mockLogger,
}))

async function list(organizationId: string | null = 'org-1') {
  const { GET } = await import('./route')
  const request = new NextRequest('http://localhost/api/auth/sso/providers', {
    headers: organizationId ? { 'x-sso-organization-id': organizationId } : {},
  })
  const response = await GET(request)
  expect(mockGetSession).toHaveBeenCalledExactlyOnceWith(request.headers, {
    disableCookieCache: true,
  })
  return response
}

describe('SSO providers route', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    mockGetSession.mockResolvedValue({
      user: { id: 'user-1' },
      session: { activeOrganizationId: 'org-1' },
    })
    mockIsOrganizationOwnerOrAdmin.mockResolvedValue(true)
    mockGetBillingGateState.mockResolvedValue({ billingEnabled: true })
    mockGetOrganizationSubscription.mockResolvedValue({
      tier: {
        ownerType: 'organization',
        canConfigureSso: true,
      },
    })
  })

  it('returns active-organization providers for org admins', async () => {
    const mockWhere = vi.fn().mockResolvedValue([
      {
        id: 'provider-1',
        providerId: 'okta',
        domain: 'example.com',
        issuer: 'https://issuer.example.com',
        domainVerified: true,
        oidcConfig: '{"clientId":"abc"}',
        samlConfig: null,
        organizationId: 'org-1',
      },
    ])

    mockSelect.mockReturnValue({
      from: vi.fn(() => ({
        where: mockWhere,
      })),
    })

    const response = await list()
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload).toEqual({
      providers: [
        {
          id: 'provider-1',
          providerId: 'okta',
          domain: 'example.com',
          issuer: 'https://issuer.example.com',
          organizationId: 'org-1',
          domainVerified: true,
          providerType: 'oidc',
          hasOidcConfig: true,
          hasSamlConfig: false,
        },
      ],
    })
    expect(payload.providers[0]).not.toHaveProperty('oidcConfig')
    expect(payload.providers[0]).not.toHaveProperty('samlConfig')
    expect(mockIsOrganizationOwnerOrAdmin).toHaveBeenCalledWith('user-1', 'org-1')
    expect(mockWhere).toHaveBeenCalledWith({
      kind: 'eq',
      args: ['sso_provider.organization_id', 'org-1'],
    })
  })

  it('keeps org-admin provider management available when billing is disabled', async () => {
    mockGetBillingGateState.mockResolvedValue({ billingEnabled: false })
    mockGetOrganizationSubscription.mockResolvedValue({
      tier: null,
    })
    mockSelect.mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn().mockResolvedValue([]),
      })),
    })

    const response = await list()

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ providers: [] })
    expect(mockGetOrganizationSubscription).not.toHaveBeenCalled()
  })

  it.each([
    [null, 400],
    ['org-2', 409],
  ] as const)(
    'rejects intended organization %s before reading providers',
    async (organizationId, status) => {
      expect((await list(organizationId)).status).toBe(status)
      expect(mockIsOrganizationOwnerOrAdmin).not.toHaveBeenCalled()
      expect(mockSelect).not.toHaveBeenCalled()
    }
  )

  it('requires an active organization for authenticated management requests', async () => {
    mockGetSession.mockResolvedValue({
      user: {
        id: 'user-1',
      },
      session: {
        activeOrganizationId: null,
      },
    })

    const response = await list()

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({
      error: 'Active organization is required',
    })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rejects members who are not org owners or admins', async () => {
    mockIsOrganizationOwnerOrAdmin.mockResolvedValue(false)

    const response = await list()

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Only organization owners and admins can manage SSO',
    })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rejects organizations whose tier cannot configure SSO', async () => {
    mockGetOrganizationSubscription.mockResolvedValue({
      tier: {
        ownerType: 'organization',
        canConfigureSso: false,
      },
    })

    const response = await list()

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      error: 'Single Sign-On is not enabled for this organization',
    })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('keeps unauthenticated requests limited to domain discovery for sign-in', async () => {
    mockGetSession.mockResolvedValue(null)
    mockSelect.mockReturnValue({
      from: vi.fn().mockResolvedValue([
        {
          domain: 'enabled.example.com',
        },
      ]),
    })

    const response = await list(null)

    expect(response.status).toBe(200)
    expect(mockSelect).toHaveBeenCalledExactlyOnceWith({ domain: 'sso_provider.domain' })
    expect(mockGetOrganizationSubscription).not.toHaveBeenCalled()
    expect(mockGetBillingGateState).not.toHaveBeenCalled()
    await expect(response.json()).resolves.toEqual({
      providers: [
        {
          domain: 'enabled.example.com',
        },
      ],
    })
    expect(mockIsOrganizationOwnerOrAdmin).not.toHaveBeenCalled()
  })

  it('classifies saml-only providers correctly for org-owned providers', async () => {
    mockSelect.mockReturnValue({
      from: vi.fn(() => ({
        where: vi.fn().mockResolvedValue([
          {
            id: 'provider-1',
            providerId: 'okta-saml',
            domain: 'example.com',
            issuer: 'https://issuer.example.com',
            oidcConfig: null,
            samlConfig: '{"entryPoint":"https://idp.example.com"}',
            organizationId: 'org-1',
          },
        ]),
      })),
    })

    const response = await list()

    expect(response.status).toBe(200)
    const payload = await response.json()

    expect(payload).toEqual({
      providers: [
        expect.objectContaining({
          providerId: 'okta-saml',
          providerType: 'saml',
          hasOidcConfig: false,
          hasSamlConfig: true,
        }),
      ],
    })
    expect(payload.providers[0]).not.toHaveProperty('oidcConfig')
    expect(payload.providers[0]).not.toHaveProperty('samlConfig')
  })
})
