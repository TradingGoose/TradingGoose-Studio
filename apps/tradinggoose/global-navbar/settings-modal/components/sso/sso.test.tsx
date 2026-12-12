/** @vitest-environment jsdom */

import { act, type ComponentProps, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const verification = vi.hoisted(() => ({
  requestDomainVerification: vi.fn(),
  verifyDomain: vi.fn(),
  setActive: vi.fn(),
}))
const mockUseSession = vi.fn()
const mockUseOrganizations = vi.fn()
const mockUseOrganizationAccess = vi.fn()

vi.mock('@/components/ui', () => ({
  Alert: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Button: (props: ComponentProps<'button'>) => <button {...props} />,
  Input: (props: ComponentProps<'input'>) => <input {...props} />,
  Label: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}))

vi.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => <div>loading</div>,
}))

vi.mock('@/lib/auth-client', () => ({
  client: { sso: verification, organization: { setActive: verification.setActive } },
  useSession: () => mockUseSession(),
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }),
}))

vi.mock('@/lib/urls/utils', () => ({
  getBaseUrl: () => 'https://example.com',
}))

vi.mock('@/hooks/queries/organization', () => ({
  organizationKeys: { all: ['organizations'] },
  useOrganizations: () => {
    const result = mockUseOrganizations()
    return {
      ...result,
      data: {
        ...result.data,
        organizations:
          result.data.organizations ??
          (result.data.activeOrganization ? [result.data.activeOrganization] : []),
      },
    }
  },
  useCurrentOrganizationAccessState: () => mockUseOrganizationAccess(),
}))

vi.mock('@/components/ui/select', () => ({
  Select: ({ children, value, onValueChange, disabled }: any) => (
    <select
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      disabled={disabled}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => children,
  SelectItem: ({ children, value }: any) => <option value={value}>{children}</option>,
}))

describe('SSO access guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    mockUseSession.mockReturnValue({
      data: {
        user: {
          id: 'user-1',
          email: 'member@example.com',
        },
      },
    })
    mockUseOrganizations.mockReturnValue({
      data: {
        activeOrganization: {
          id: 'org-1',
          members: [
            {
              role: 'member',
              user: {
                email: 'member@example.com',
              },
            },
          ],
        },
      },
    })
    mockUseOrganizationAccess.mockReturnValue({ ssoOrganizations: [{ id: 'org-1', name: 'Team' }] })
  })

  it.each([null, 'A', 'ineligible'])(
    'A20 explicitly activates B for SSO and refreshes providers (previous: %s)',
    async (previous) => {
      const teams = ['A', 'B', 'ineligible'].map((id) => ({
        id,
        name: id,
        members: [{ role: 'owner', user: { email: 'member@example.com' } }],
      }))
      mockUseOrganizationAccess.mockReturnValue({ ssoOrganizations: teams.slice(0, 2) })
      let current = previous
      const refetch = vi.fn().mockResolvedValue(undefined)
      mockUseSession.mockReturnValue({
        data: { user: { id: 'user-1', email: 'member@example.com' } },
        refetch,
      })
      mockUseOrganizations.mockImplementation(() => ({
        data: {
          organizations: teams,
          activeOrganization: teams.find((team) => team.id === current) ?? null,
        },
      }))
      verification.setActive.mockImplementation(async ({ organizationId }) => {
        current = organizationId
        return {}
      })
      const fetch = vi.fn(async () =>
        Response.json({
          providers: [
            {
              id: `provider-${current}`,
              providerId: `provider-${current}`,
              domain: `${current}.test`,
              issuer: 'https://idp.test',
              providerType: 'oidc',
              domainVerified: true,
            },
          ],
        })
      )
      vi.stubGlobal('fetch', fetch)
      const node = document.createElement('div')
      const root = createRoot(node)
      const queryClient = new QueryClient()
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
      const { SSO } = await import('./sso')
      try {
        await act(async () =>
          root.render(
            <QueryClientProvider client={queryClient}>
              <SSO />
            </QueryClientProvider>
          )
        )
        expect(verification.setActive).not.toHaveBeenCalled()
        const select = node.querySelector('select')!
        expect([...select.options].map((option) => option.value)).toEqual(['A', 'B'])
        await act(async () => {
          select.value = 'B'
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        expect(verification.setActive).not.toHaveBeenCalled()
        expect(node.textContent).not.toContain('provider-A')
        const activate = [...node.querySelectorAll('button')].find(
          (button) => button.textContent === 'Use for SSO'
        )!
        await act(async () => activate.click())
        expect(verification.setActive).toHaveBeenCalledExactlyOnceWith({ organizationId: 'B' })
        expect(refetch).toHaveBeenCalledOnce()
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['organizations'] })
        expect(node.textContent).toContain('provider-B')
        expect(node.textContent).not.toContain('provider-A')
        expect(fetch).toHaveBeenCalledTimes(previous === 'A' ? 2 : 1)
      } finally {
        await act(async () => root.unmount())
        queryClient.clear()
        vi.unstubAllGlobals()
      }
    }
  )

  it.each(['ineligible', 'loading', 'error'])(
    'offers no activation or configuration controls when access is %s',
    async (state) => {
      mockUseOrganizationAccess.mockReturnValue({
        ssoOrganizations: [],
        isPending: state === 'loading',
        error: state === 'error' ? new Error('Access lookup failed') : null,
      })
      const fetch = vi.fn()
      vi.stubGlobal('fetch', fetch)
      const node = document.createElement('div')
      const root = createRoot(node)
      const queryClient = new QueryClient()
      const { SSO } = await import('./sso')
      try {
        await act(async () =>
          root.render(
            <QueryClientProvider client={queryClient}>
              <SSO />
            </QueryClientProvider>
          )
        )
        expect(node.querySelector('button, select, input, form')).toBeNull()
        expect(node.innerHTML === '').toBe(state === 'ineligible')
        expect(fetch).not.toHaveBeenCalled()
        expect(verification.setActive).not.toHaveBeenCalled()
      } finally {
        await act(async () => root.unmount())
        queryClient.clear()
        vi.unstubAllGlobals()
      }
    }
  )

  it('lets an owner retrieve the TXT value for every pending domain and verify the connection', async () => {
    mockUseOrganizations.mockReturnValue({
      data: {
        activeOrganization: {
          id: 'org-1',
          members: [{ role: 'owner', user: { email: 'member@example.com' } }],
        },
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          providers: [
            {
              id: 'connection',
              providerId: 'okta',
              domain: 'example.com,example.org',
              issuer: 'https://idp.example.com',
              providerType: 'oidc',
              domainVerified: false,
            },
          ],
        })
      )
    )
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    verification.requestDomainVerification.mockResolvedValue({
      data: { domainVerificationToken: 'fixture-dns-token' },
    })
    verification.verifyDomain.mockResolvedValue({ error: null })
    const container = document.createElement('div')
    const root = createRoot(container)
    const { SSO } = await import('./sso')
    const click = async (name: string) => {
      const button = [...container.querySelectorAll('button')].find(
        (item) => item.textContent === name
      )
      expect(button).toBeDefined()
      await act(async () => button!.click())
    }
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <SSO />
          </QueryClientProvider>
        )
      )
      expect(container.textContent).toContain('Domain verification required')
      expect(container.textContent).toContain('_better-auth-token-okta.example.com')
      expect(container.textContent).toContain('_better-auth-token-okta.example.org')
      await click('Get verification token')
      expect(container.textContent).toContain('fixture-dns-token')
      expect(verification.requestDomainVerification).toHaveBeenCalledWith({ providerId: 'okta' })
      await click('Verify domain')
      expect(verification.verifyDomain).toHaveBeenCalledWith({ providerId: 'okta' })
      expect(container.textContent).toContain('Domain verified')
      expect(container.textContent).not.toContain('fixture-dns-token')
    } finally {
      await act(async () => root.unmount())
      vi.unstubAllGlobals()
    }
  })
})
