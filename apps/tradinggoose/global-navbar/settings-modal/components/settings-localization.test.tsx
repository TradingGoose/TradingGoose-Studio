/** @vitest-environment jsdom */

import { act, cloneElement, type ReactNode } from 'react'
import { stripeClient } from '@better-auth/stripe/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createAuthClient } from 'better-auth/client'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openBillingPortal } from '@/lib/billing/billing-portal'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { Organization } from '@/lib/organization'
import { getClientMessages } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { UsageHeader } from './shared/usage-header'
import { MemberInvitationCard } from './team-management/components/member-invitation-card/member-invitation-card'
import { TeamSeatsOverview } from './team-management/components/team-seats-overview/team-seats-overview'
import { TeamManagement } from './team-management/team-management'

vi.unmock('next-intl')

const mocks = vi.hoisted(() => ({
  organization: null as Organization | null,
  organizations: null as Organization[] | null,
  publicTiers: [] as PublicBillingTierDisplay[],
  billing: null as Record<string, unknown> | null,
  workspaces: [] as any[],
  refetch: vi.fn(),
  mutate: vi.fn(),
  nativeUpgrade: false,
  nativeSubscription: null as any,
}))

vi.mock('@/components/ui/select', () => ({
  Select: ({ children, value, onValueChange }: any) => (
    <select value={value} onChange={(event) => onValueChange(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: any) => children,
  SelectItem: ({ children, value }: any) => <option value={value}>{children}</option>,
}))

vi.mock('@/lib/auth-client', () => ({
  client: { organization: { checkSlug: vi.fn() } },
  useSubscription: () => mocks.nativeSubscription ?? { upgrade: mocks.mutate },
  useSession: () => ({
    data: { user: { id: 'user-1', name: 'Ana', email: 'ana@example.com' } },
  }),
}))

vi.mock('@/lib/subscription/upgrade', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/subscription/upgrade')>()
  return {
    useSubscriptionUpgrade: () => {
      const upgrade = actual.useSubscriptionUpgrade()
      return mocks.nativeUpgrade ? upgrade : { handleUpgrade: mocks.mutate }
    },
  }
})

vi.mock('@/hooks/queries/organization', () => {
  const mutation = () => ({ mutationFn: mocks.mutate })
  return {
    organizationKeys: { lists: () => ['organizations', 'list'] },
    useOrganizations: () => ({
      data: {
        organizations: mocks.organizations ?? (mocks.organization ? [mocks.organization] : []),
        activeOrganization: mocks.organization,
      },
    }),
    useOrganization: () => ({ data: mocks.organization, isLoading: false }),
    useOrganizationBilling: () => ({ data: mocks.billing, isLoading: false }),
    useOrganizationBillingWorkspaces: () => ({ data: mocks.workspaces, isLoading: false }),
    useAvailableOrganizationBillingWorkspaces: () => ({ data: [], isLoading: false }),
    organizationMutationOptions: {
      inviteMember: mutation,
      removeMember: mutation,
      updateSeats: mutation,
      createOrganization: mutation,
      updateRole: mutation,
      updateProfile: mutation,
      assignWorkspace: mutation,
      cancelInvitation: mutation,
      releaseWorkspace: mutation,
    },
  }
})

vi.mock('@/hooks/queries/workspace', () => ({
  useAdminWorkspaces: () => ({ data: [], refetch: mocks.refetch }),
  workspaceMutationOptions: { updateSettings: () => ({ mutationFn: mocks.mutate }) },
}))

vi.mock('@/hooks/queries/subscription', () => ({
  useSubscriptionData: () => ({ data: null, isLoading: false }),
}))

vi.mock('@/hooks/queries/public-billing-catalog', () => ({
  usePublicBillingCatalog: () => ({ data: { publicTiers: mocks.publicTiers }, isLoading: false }),
}))

vi.mock('@/hooks/queries/private-tier-access', () => ({
  usePrivateTierAccessForm: () => ({
    accessCode: '',
    mutation: { isPending: false, isSuccess: false },
    onChange: vi.fn(),
    onSubmit: vi.fn(),
    query: { data: { privateTiers: [] }, isLoading: false },
  }),
}))

vi.mock('./team-management/components', async () => ({
  MemberInvitationCard: () => null,
  RemoveMemberDialog: () => null,
  TeamMembers: (await import('./team-management/components/team-members/team-members')).TeamMembers,
  TeamSeats: (await import('./team-management/components/team-seats/team-seats')).TeamSeats,
  TeamSeatsOverview: (
    await import('./team-management/components/team-seats-overview/team-seats-overview')
  ).TeamSeatsOverview,
  TeamUsage: (await import('./team-management/components/team-usage/team-usage')).TeamUsage,
  WorkspaceBilling: (
    await import('./team-management/components/workspace-billing/workspace-billing')
  ).WorkspaceBilling,
}))

describe('settings localization', () => {
  let container: HTMLDivElement
  let root: Root
  let queryClient: QueryClient
  const onIntlError = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.mutate.mockReset()
    mocks.publicTiers = []
    mocks.organizations = null
    mocks.organization = null
    mocks.billing = null
    mocks.workspaces = []
    mocks.nativeUpgrade = false
    mocks.nativeSubscription = null
    queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    queryClient.clear()
    container.remove()
    vi.unstubAllGlobals()
    window.history.replaceState({}, '', '/')
    expect(onIntlError).not.toHaveBeenCalled()
  })

  async function render(locale: LocaleCode, children: ReactNode) {
    await act(async () => {
      root.render(
        <NextIntlClientProvider
          locale={locale}
          messages={getClientMessages(locale)}
          timeZone='UTC'
          onError={onIntlError}
        >
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </NextIntlClientProvider>
      )
    })
  }

  it.each([
    ['en', 'Manage team billing', 'Billing'],
    ['es', 'Administrar facturación del equipo', 'Facturación'],
    ['zh', '管理团队账单', '账单'],
  ] as const)('translates team billing and metadata in %s', async (locale, title, role) => {
    mocks.organization = {
      id: 'org-1',
      name: 'Design team',
      slug: 'design-team',
      createdAt: '2025-06-15T12:00:00Z',
      members: [{ id: 'member-1', role: 'owner', user: { email: 'ana@example.com' } }],
    }
    mocks.billing = {
      organizationId: 'org-1',
      billingEnabled: true,
      subscriptionTier: {
        ...EMPTY_BILLING_TIER_SUMMARY,
        id: 'org-tier',
        displayName: 'Organization Pro',
        ownerType: 'organization',
        usageScope: 'pooled',
        seatMode: 'adjustable',
        monthlyPriceUsd: 12.5,
      },
      totalSeats: 2,
      totalCurrentUsage: 0,
      totalUsageLimit: 25,
    }

    await render(locale, <TeamManagement />)

    expect(container.textContent).toContain(title)
    expect(container.textContent).toContain(role)
    if (locale !== 'en') {
      expect(container.textContent).not.toContain('Organization plans')
      expect(container.textContent).not.toContain('Team ID:')
      expect(container.textContent).not.toContain('licensed seats')
    }
  })

  it.each([true, false])(
    'A8 keeps maintenance reachable with no subscription (billing enabled: %s)',
    async (billingEnabled) => {
      mocks.organization = {
        id: 'org-1',
        name: 'Team',
        slug: 'team',
        createdAt: '2025-01-01',
        members: [
          { id: 'member-1', role: 'owner', user: { id: 'user-1', email: 'ana@example.com' } },
          { id: 'member-2', role: 'owner', user: { id: 'user-2', email: 'other@example.com' } },
        ],
      }
      mocks.billing = { organizationId: 'org-1', billingEnabled, subscriptionTier: null }
      await render('en', <TeamManagement />)
      const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
      expect(tabs).toEqual(billingEnabled ? ['Billing'] : ['Members', 'Workspaces', 'Billing'])
      expect(container.textContent?.includes('Manage team billing')).toBe(billingEnabled)
      expect(container.textContent).not.toContain('Add Seat')
      const actions = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Team actions"]'
      )!
      expect(actions).toBeTruthy()
      await act(async () => actions.click())
      expect(document.body.textContent).toContain('Manage members')
      expect(document.body.textContent).toContain('Release workspaces')
    }
  )

  const portalTeam = () => {
    const team = {
      id: 'A',
      name: 'Team A',
      slug: 'a',
      createdAt: '2025-01-01',
      members: [
        { id: 'member-1', role: 'owner', user: { id: 'user-1', email: 'ana@example.com' } },
      ],
    } as Organization
    mocks.organization = team
    mocks.organizations = [team, { ...team, id: 'B', name: 'Team B', slug: 'b' }]
    mocks.billing = {
      organizationId: 'A',
      billingEnabled: true,
      subscriptionTier: null,
      billingBlocked: true,
    }
  }
  it.each([
    { entry: 'Manage team billing', leave: 'switch' },
    { entry: 'Resolve payment', leave: 'switch' },
    { entry: 'Manage team billing', leave: 'unmount' },
    { entry: 'Resolve payment', leave: 'unmount' },
  ])(
    'L6 ignores a delayed $entry response after team $leave at the navigation boundary',
    async ({ entry, leave }) => {
      portalTeam()
      let finish!: (response: Response) => void
      const fetch = vi.fn(
        (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            finish = resolve
          })
      )
      vi.stubGlobal('fetch', fetch)
      await render('en', <TeamManagement />)
      await act(async () =>
        [...container.querySelectorAll('button')]
          .find((button) => button.textContent === entry)!
          .click()
      )
      expect(fetch).toHaveBeenCalledOnce()
      const options = fetch.mock.calls[0][1] as RequestInit
      expect(JSON.parse(options.body as string)).toEqual({ organizationId: 'A' })
      if (leave === 'switch') {
        mocks.organization = mocks.organizations![1]
        mocks.billing = { organizationId: 'B', billingEnabled: true, subscriptionTier: null }
        await act(async () => {
          const select = container.querySelector('select')!
          select.value = 'B'
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
      } else await render('en', <div>closed</div>)
      expect(options.signal?.aborted).toBe(true)
      await act(async () => {
        finish(new Response(JSON.stringify({ url: `${window.location.origin}/#portal-A` })))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(window.location.hash).toBe('')
    }
  )
  it.each([
    { flow: 'checkout', leave: 'switch' },
    { flow: 'checkout', leave: 'unmount' },
    { flow: 'plan change', leave: 'switch' },
    { flow: 'plan change', leave: 'unmount' },
    { flow: 'checkout', leave: 'stay' },
    { flow: 'plan change', leave: 'stay' },
    { flow: 'checkout', leave: 'unsafe URL' },
  ])(
    'C4 native $flow navigates only for the mounted selected team ($leave)',
    async ({ flow, leave }) => {
      portalTeam()
      const tier: PublicBillingTierDisplay = {
        ...EMPTY_BILLING_TIER_SUMMARY,
        id: 'new-team-plan',
        displayName: 'New team plan',
        description: '',
        isDefault: false,
        ownerType: 'organization',
        usageScope: 'pooled',
        seatMode: 'fixed',
        seatCount: 2,
        monthlyPriceUsd: 20,
      }
      mocks.publicTiers = [tier]
      mocks.billing = {
        organizationId: 'A',
        billingEnabled: true,
        subscriptionTier:
          flow === 'plan change'
            ? { ...tier, id: 'old-plan', hasStripeMonthlyPriceId: true }
            : null,
        subscriptionStatus: flow === 'plan change' ? 'active' : null,
      }
      mocks.nativeUpgrade = true
      let finish!: (response: Response) => void
      let submitted: Record<string, unknown> | undefined
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url) === '/api/organizations') {
            return Response.json({
              organizations: [
                { id: 'A', role: 'owner' },
                { id: 'B', role: 'owner' },
              ],
            })
          }
          expect(String(url)).toContain('/subscription/upgrade')
          submitted = JSON.parse(init!.body as string)
          return new Promise<Response>((resolve) => {
            finish = resolve
          })
        })
      )
      // Exercise Better Auth's real response redirect plugin; mock only its transport.
      mocks.nativeSubscription = createAuthClient({
        baseURL: window.location.origin,
        plugins: [stripeClient({ subscription: true })],
      }).subscription
      await render('en', <TeamManagement />)
      await act(async () => {
        ;[...container.querySelectorAll('button')]
          .find((button) => button.textContent === 'Choose plan')!
          .click()
        await vi.waitFor(() => expect(submitted).toBeDefined())
      })
      expect(submitted).toMatchObject({
        referenceId: 'A',
        customerType: 'organization',
        disableRedirect: true,
      })
      if (leave === 'switch') {
        mocks.organization = mocks.organizations![1]
        mocks.billing = { organizationId: 'B', billingEnabled: true, subscriptionTier: null }
        await act(async () => {
          const select = container.querySelector('select')!
          select.value = 'B'
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
      } else if (leave === 'unmount') await render('en', <div>closed</div>)
      await act(async () => {
        finish(
          Response.json({
            url:
              leave === 'unsafe URL' ? 'javascript:void(0)' : `${window.location.origin}/#native-A`,
            redirect: !submitted!.disableRedirect,
          })
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(window.location.hash).toBe(leave === 'stay' ? '#native-A' : '')
    }
  )

  it('L6 preserves personal portal navigation', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ url: `${window.location.origin}/#personal` }))
      )
    )
    await openBillingPortal()
    expect(window.location.hash).toBe('#personal')
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string)).toEqual({})
  })
  it('L6 still opens the selected team portal while mounted', async () => {
    portalTeam()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ url: `${window.location.origin}/#portal-A` }))
      )
    )
    await render('en', <TeamManagement />)
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Manage team billing')!
        .click()
    )
    expect(window.location.hash).toBe('#portal-A')
  })
  it('L7 role rejection appears inside the inactive-team maintenance dialog', async () => {
    portalTeam()
    mocks.mutate.mockRejectedValueOnce(new Error('Team must retain an owner'))
    await render('en', <TeamManagement />)
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Team actions"]')!.click()
    )
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((item) => item.textContent === 'Manage members')!
        .click()
    )
    const dialog = document.querySelector('[role="dialog"]')!
    await act(async () => {
      const role = dialog.querySelector('select')!
      role.value = 'member'
      role.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.mutate).toHaveBeenCalledWith(
      { orgId: 'A', userId: 'user-1', role: 'member' },
      expect.anything()
    )
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBeTruthy()
  })
  it.each([true, false])(
    'L8 shared workspace controls release the selected team workspace (active: %s)',
    async (active) => {
      portalTeam()
      mocks.billing!.billingEnabled = !active
      mocks.workspaces = [{ id: 'ws-A', name: 'Workspace A', ownerId: 'user-1' }]
      mocks.mutate.mockResolvedValueOnce({ success: true })
      await render('en', <TeamManagement />)
      if (active)
        await act(async () =>
          [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
            .find((tab) => tab.textContent === 'Workspaces')!
            .click()
        )
      else {
        await act(async () =>
          container.querySelector<HTMLButtonElement>('button[aria-label="Team actions"]')!.click()
        )
        await act(async () =>
          [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
            .find((item) => item.textContent === 'Release workspaces')!
            .click()
        )
      }
      const surface = active ? container : document.querySelector('[role="dialog"]')!
      await act(async () =>
        [...surface.querySelectorAll('button')]
          .find((button) => button.textContent === 'Return to owner billing')!
          .click()
      )
      expect(mocks.mutate).toHaveBeenCalledWith(
        { organizationId: 'A', workspaceId: 'ws-A' },
        expect.anything()
      )
    }
  )

  it('A9 switching to B closes A seat controls and a pending A mutation cannot target B', async () => {
    const teamA = {
      id: 'A',
      name: 'Team A',
      slug: 'a',
      createdAt: '2025-01-01',
      members: [{ id: 'owner', role: 'owner', user: { id: 'user-1', email: 'ana@example.com' } }],
    } as Organization
    const teamB = {
      ...teamA,
      id: 'B',
      name: 'Team B',
      slug: 'b',
      members: [{ id: 'member', role: 'member', user: { id: 'user-1', email: 'ana@example.com' } }],
    } as Organization
    mocks.organizations = [teamA, teamB]
    mocks.organization = teamA
    mocks.billing = {
      organizationId: 'A',
      billingEnabled: true,
      subscriptionTier: {
        ...EMPTY_BILLING_TIER_SUMMARY,
        id: 'tier',
        ownerType: 'organization',
        usageScope: 'pooled',
        seatMode: 'adjustable',
        monthlyPriceUsd: 10,
      },
      totalSeats: 2,
    }
    let finish!: (value: unknown) => void
    mocks.mutate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    await render('en', <TeamManagement />)
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Add Seat')!
        .click()
    )
    await act(async () =>
      [...document.querySelectorAll('[role="dialog"] button')]
        .find((button) => button.textContent === 'Update Seats')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    )
    expect(mocks.mutate.mock.calls[0][0]).toEqual({ orgId: 'A', seats: 3 })
    await act(async () => {
      const select = container.querySelector('select')!
      select.value = 'B'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(container.textContent).not.toContain('Manage team billing')
    mocks.organization = teamB
    mocks.billing = { organizationId: 'B', billingEnabled: true, subscriptionTier: null }
    await render('en', <TeamManagement />)
    await act(async () => finish({ success: true }))
    expect(mocks.mutate).toHaveBeenCalledOnce()
    expect(container.textContent).not.toContain('Add Seat')
    expect(container.textContent).not.toContain('Manage team billing')
  })

  it('only submits the team plan after confirming the chosen seat count', async () => {
    mocks.organization = {
      id: 'org-1',
      name: 'Design team',
      slug: 'design-team',
      createdAt: '2025-06-15T12:00:00Z',
      members: [{ id: 'member-1', role: 'owner', user: { email: 'ana@example.com' } }],
    }
    mocks.billing = { organizationId: 'org-1', billingEnabled: true, subscriptionTier: null }
    mocks.publicTiers = [
      {
        ...EMPTY_BILLING_TIER_SUMMARY,
        id: 'adjustable',
        displayName: 'Design plan',
        description: '',
        isDefault: false,
        ownerType: 'organization',
        usageScope: 'pooled',
        seatMode: 'adjustable',
        monthlyPriceUsd: null,
        yearlyPriceUsd: 120,
        seatCount: 2,
        seatMaximum: 5,
      },
    ]
    await render('en', <TeamManagement />)
    const plan = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Choose plan'
    )!
    await act(async () => plan.click())
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')
    ).find((button) => button.textContent === 'Cancel')!
    await act(async () => cancel.click())
    expect(mocks.mutate).not.toHaveBeenCalled()

    await act(async () => plan.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).not.toContain('$')
    const seats = dialog.querySelector('input')!
    expect(seats).toHaveValue(2)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(seats, '6')
      seats.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(seats).toHaveValue(5)
    const confirm = Array.from(dialog.querySelectorAll('button')).find(
      (button) => button.textContent === 'Set Up Team Subscription'
    )!
    await act(async () => confirm.click())
    expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'adjustable' }),
      expect.objectContaining({
        organizationId: 'org-1',
        seats: 5,
        signal: expect.any(AbortSignal),
      })
    )

    mocks.billing = { ...mocks.billing, usedSeats: 6 }
    await render('en', <TeamManagement />)
    await act(async () => plan.click())
    const unavailable = document.querySelector('[role="dialog"]')!
    expect(unavailable).toHaveTextContent(
      'This plan supports up to 5 seats. Your team already uses 6.'
    )
    expect(unavailable.querySelector('input')).toBeDisabled()
    expect(
      Array.from(unavailable.querySelectorAll('button')).find(
        (button) => button.textContent === 'Set Up Team Subscription'
      )
    ).toBeDisabled()
  })

  it('keeps the open add-seat dialog within the occupied total and the current tier maximum', async () => {
    mocks.organization = {
      id: 'org-1',
      name: 'Design team',
      slug: 'design-team',
      createdAt: '2025-06-15',
      members: [{ id: 'owner', role: 'owner', user: { email: 'ana@example.com' } }],
      invitations: [{ id: 'invite', email: 'pat@example.com', status: 'pending' }],
    }
    const tier = {
      ...EMPTY_BILLING_TIER_SUMMARY,
      id: 'adjustable',
      displayName: 'Design plan',
      ownerType: 'organization',
      seatMode: 'adjustable',
      seatCount: 1,
      seatMaximum: 10,
    }
    mocks.billing = {
      organizationId: 'org-1',
      billingEnabled: true,
      subscriptionTier: tier,
      totalSeats: 5,
    }
    await render('en', <TeamManagement />)
    const add = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Add Seat'
    )!
    await act(async () => add.click())
    const dialog = document.querySelector('[role="dialog"]')!
    const seats = dialog.querySelector('input')!
    const selectSeats = async (value: number) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
          seats,
          String(value)
        )
        seats.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    expect(seats).toHaveValue(6)
    expect(seats.min).toBe('2')
    await selectSeats(9)
    mocks.billing = { ...mocks.billing, subscriptionTier: { ...tier, seatMaximum: 8 } }
    await render('en', <TeamManagement />)
    expect(seats).toHaveValue(8)
    await selectSeats(2)
    mocks.organization = {
      ...mocks.organization,
      invitations: [
        ...mocks.organization.invitations!,
        { id: 'additional', email: 'lee@example.com', status: 'pending' },
      ],
    }
    await render('en', <TeamManagement />)
    expect(seats).toHaveValue(3)
    mocks.billing = { ...mocks.billing, subscriptionTier: { ...tier, seatMaximum: 4 } }
    await render('en', <TeamManagement />)
    expect(seats).toHaveValue(3)
    const confirm = Array.from(dialog.querySelectorAll('button')).find(
      (button) => button.textContent === 'Update Seats'
    )!
    await act(async () => confirm.click())
    expect(mocks.mutate.mock.calls[0]?.[0]).toEqual({ orgId: 'org-1', seats: 3 })
  })

  it.each([
    ['es', 'Equipo de Ana'],
    ['zh', 'Ana 的团队'],
  ] as const)(
    'uses the selected language for the default team name in %s',
    async (locale, name) => {
      await render(locale, <TeamManagement />)
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            `[aria-label="${locale === 'es' ? 'Crear equipo' : '创建团队'}"]`
          )!
          .click()
      )
      expect(document.querySelector<HTMLInputElement>('#team-profile-name')?.value).toBe(name)
    }
  )

  it.each(['es', 'zh'] as const)(
    'localizes shared billing status and currency in %s',
    async (locale) => {
      await render(
        locale,
        <UsageHeader
          title='Organization Pro'
          current={12.5}
          limit={100}
          status='warning'
          percentUsed={75}
        />
      )

      expect(container.textContent).toContain(
        new Intl.NumberFormat(locale, {
          style: 'currency',
          currency: 'USD',
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(12.5)
      )
      expect(container.textContent).not.toContain('of your limit used')

      await render(
        locale,
        <UsageHeader title='Organization Pro' current={0} limit={100} isBlocked />
      )
      expect(container.textContent).not.toContain('Payment required')
      expect(container.textContent).not.toContain('Payment failed')
    }
  )

  it.each([
    [
      'es',
      1,
      '1 espacio de trabajo seleccionado',
      'Invitación enviada con acceso a 1 espacio de trabajo.',
    ],
    [
      'es',
      2,
      '2 espacios de trabajo seleccionados',
      'Invitación enviada con acceso a 2 espacios de trabajo.',
    ],
    ['zh', 1, '已选择 1 个工作区', '邀请已发送，并授予 1 个工作区的访问权限。'],
    ['zh', 2, '已选择 2 个工作区', '邀请已发送，并授予 2 个工作区的访问权限。'],
  ] as const)(
    'localizes invitation counts in %s for %i workspaces',
    async (locale, count, selected, success) => {
      const workspaces = Array.from({ length: count }, (_, index) => ({
        id: `workspace-${index}`,
        name: `Workspace ${index}`,
      }))

      const card = (
        <MemberInvitationCard
          inviteEmail='teammate@example.com'
          setInviteEmail={vi.fn()}
          isInviting={false}
          actionsDisabled={false}
          showWorkspaceInvite
          setShowWorkspaceInvite={vi.fn()}
          selectedWorkspaces={workspaces.map(({ id }) => ({ workspaceId: id, permission: 'read' }))}
          userWorkspaces={workspaces}
          onInviteMember={mocks.mutate}
          onLoadUserWorkspaces={mocks.refetch}
          onWorkspaceToggle={vi.fn()}
          invitedWorkspaceCount={count}
          canInviteMembers
          seatLimited={false}
        />
      )

      await render(locale, card)

      expect(container.textContent).toContain(selected)
      expect(container.textContent).toContain(success)
      expect(container.textContent).not.toContain('selected workspace')
      expect(container.textContent).not.toContain('Invitation sent')

      await render(locale, cloneElement(card, { selectedWorkspaces: [] }))

      expect(container.textContent).not.toContain(selected)
      expect(container.textContent).toContain(success)
    }
  )

  it.each(['es', 'zh'] as const)('localizes seat pricing in %s', async (locale) => {
    await render(
      locale,
      <>
        <TeamSeatsOverview
          subscriptionData={{
            id: 'subscription-1',
            status: 'active',
            seats: 2,
            referenceId: 'org-1',
            tier: {
              displayName: 'Organization Pro',
              ownerType: 'organization',
              seatMode: 'adjustable',
              monthlyPriceUsd: 12.5,
            },
          }}
          isLoadingSubscription={false}
          usedSeats={1}
          isLoading={false}
          actionsDisabled={false}
          isReducing={false}
          onReduceSeats={mocks.mutate}
          onAddSeatDialog={vi.fn()}
        />
      </>
    )

    expect(container.textContent).toContain(
      new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(12.5)
    )
    expect(container.textContent).not.toContain('/month each')
  })
})
