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
import type { Organization } from '@/lib/organization/types'
import { getClientMessages, getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { SettingsModal } from '../settings-modal'
import { UsageHeader } from './shared/usage-header'
import { MemberInvitationCard } from './team-management/components/member-invitation-card/member-invitation-card'
import { TeamSeatsOverview } from './team-management/components/team-seats-overview/team-seats-overview'
import { TeamManagement } from './team-management/team-management'

vi.unmock('next-intl')

const mocks = vi.hoisted(() => ({
  organization: null as Organization | null,
  listPending: false,
  listError: null as Error | null,
  organizations: null as Organization[] | null,
  publicTiers: [] as PublicBillingTierDisplay[],
  billing: null as Record<string, unknown> | null,
  workspaces: [] as any[],
  availableWorkspaces: [] as any[],
  refetch: vi.fn(),
  mutate: vi.fn(),
  nativeUpgrade: false,
  nativeSubscription: null as any,
}))

vi.mock('@/components/ui/select', () => ({
  Select: ({ children, value, onValueChange, disabled }: any) => (
    <select
      value={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
    >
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
      isPending: mocks.listPending,
      error: mocks.listError,
      data: {
        organizations: mocks.organizations ?? (mocks.organization ? [mocks.organization] : []),
        activeOrganization: mocks.organization,
      },
    }),
    useOrganization: () => ({ data: mocks.organization, isLoading: false }),
    useOrganizationBilling: () => ({ data: mocks.billing, isLoading: false }),
    useOrganizationBillingWorkspaces: () => ({ data: mocks.workspaces, isLoading: false }),
    useAvailableOrganizationBillingWorkspaces: () => ({
      data: mocks.availableWorkspaces,
      isLoading: false,
    }),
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
  MemberInvitationCard: (
    await import('./team-management/components/member-invitation-card/member-invitation-card')
  ).MemberInvitationCard,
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
    mocks.listPending = false
    mocks.listError = null
    mocks.billing = null
    mocks.workspaces = []
    mocks.availableWorkspaces = []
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

  async function openTeamActions() {
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click()
    )
  }

  const openTeamTab = (name: string) =>
    act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((tab) => tab.textContent === name)!
        .click()
    )

  it.each([
    ['en', 'Manage team billing', 'Billing'],
    ['es', 'Administrar facturación del equipo', 'Facturación'],
    ['zh', '管理团队账单', '账单'],
  ] as const)('translates team billing and metadata in %s', async (locale, title, role) => {
    mocks.organization = {
      id: 'org-1',
      name: 'Design team',
      stripeCustomerId: 'cus_team',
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

    expect(container.textContent).not.toContain(title)
    expect(container.textContent).toContain(role)
    if (locale !== 'en') {
      expect(container.textContent).not.toContain('Organization plans')
      expect(container.textContent).not.toContain('Team ID:')
      expect(container.textContent).not.toContain('licensed seats')
    }
    await openTeamActions()
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(title)
  })

  it.each(
    [true, false].flatMap((billingEnabled) =>
      [null, 'cus_team'].flatMap((stripeCustomerId) =>
        ['owner', 'admin', 'member'].map((role) => ({ billingEnabled, stripeCustomerId, role }))
      )
    )
  )(
    'A8 scopes team actions without a subscription (billing=$billingEnabled, customer=$stripeCustomerId, role=$role)',
    async ({ billingEnabled, stripeCustomerId, role }) => {
      mocks.organization = {
        id: 'org-1',
        name: 'Team',
        stripeCustomerId,
        slug: 'team',
        createdAt: '2025-01-01',
        members: [
          { id: 'member-1', role, user: { id: 'user-1', email: 'ana@example.com' } },
          { id: 'member-2', role: 'owner', user: { id: 'user-2', email: 'other@example.com' } },
        ],
      }
      mocks.billing = {
        organizationId: 'org-1',
        billingEnabled,
        subscriptionTier: null,
        billingBlocked: true,
      }
      await render('en', <TeamManagement />)
      const tabs = [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
      expect(tabs).toEqual(
        role === 'member' ? ['Members', 'Billing'] : ['Members', 'Workspaces', 'Billing']
      )
      const canManageBilling = billingEnabled && Boolean(stripeCustomerId) && role === 'owner'
      expect(container.textContent).not.toContain('Manage team billing')
      expect(container.textContent?.includes('Resolve payment')).toBe(canManageBilling)
      if (billingEnabled && role === 'owner')
        expect(container.textContent).toContain('Organization plans')
      expect(container.textContent).not.toContain('Add Seat')
      if (role === 'member') {
        expect(container.querySelector('[aria-label="Team actions"]')).toBeNull()
      } else {
        await openTeamActions()
        const menu = document.querySelector('[role="menu"]')!
        expect(menu.textContent?.includes('Manage team billing')).toBe(canManageBilling)
        expect(menu.textContent).not.toMatch(/Manage members|Release workspaces/)
        await act(async () =>
          container.querySelector<HTMLButtonElement>('[aria-label="Team actions"]')!.click()
        )
      }
      await openTeamTab('Members')
      expect(container).toHaveTextContent('ana@example.com')
      const email = [...container.querySelectorAll('input')].find(
        (input) =>
          input.placeholder ===
          getPublicCopy('en').workspace.settingsModal.team.invitation.emailPlaceholder
      )
      if (role === 'member') expect(email).toBeUndefined()
      else expect(email!.disabled).toBe(billingEnabled)
      expect(document.querySelector('[role="dialog"]')).toBeNull()
    }
  )

  const portalTeam = () => {
    const team = {
      id: 'A',
      name: 'Team A',
      stripeCustomerId: 'cus_A',
      slug: 'a',
      createdAt: '2025-01-01',
      members: [
        { id: 'member-1', role: 'owner', user: { id: 'user-1', email: 'ana@example.com' } },
      ],
    } as Organization
    mocks.organization = team
    mocks.organizations = [
      team,
      { ...team, id: 'B', name: 'Team B', slug: 'b', stripeCustomerId: null },
    ]
    mocks.billing = {
      organizationId: 'A',
      billingEnabled: true,
      subscriptionTier: null,
      billingBlocked: true,
    }
  }
  it.each([
    { flow: 'Manage team billing', leave: 'switch' },
    { flow: 'Resolve payment', leave: 'switch' },
    { flow: 'Manage team billing', leave: 'unmount' },
    { flow: 'Resolve payment', leave: 'unmount' },
    { flow: 'Manage team billing', leave: 'stay' },
    { flow: 'checkout', leave: 'switch' },
    { flow: 'checkout', leave: 'unmount' },
    { flow: 'plan change', leave: 'switch' },
    { flow: 'plan change', leave: 'unmount' },
    { flow: 'checkout', leave: 'stay' },
    { flow: 'plan change', leave: 'stay' },
    { flow: 'checkout', leave: 'unsafe URL' },
  ])(
    'L6/C4 $flow navigates only for the mounted selected team ($leave)',
    async ({ flow, leave }) => {
      portalTeam()
      const native = flow === 'checkout' || flow === 'plan change'
      if (native) {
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
      }
      let finish!: (response: Response) => void
      let submitted: Record<string, unknown> | undefined
      let signal: AbortSignal | null | undefined
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url) === '/api/organizations')
            return Response.json({ organizations: ['A', 'B'].map((id) => ({ id, role: 'owner' })) })
          expect(String(url)).toContain(native ? '/subscription/upgrade' : '/api/billing/portal')
          submitted = JSON.parse(init!.body as string)
          signal = init?.signal
          return new Promise<Response>((resolve) => {
            finish = resolve
          })
        })
      )
      if (native) {
        // Exercise Better Auth's real response redirect plugin; mock only its transport.
        mocks.nativeSubscription = createAuthClient({
          baseURL: window.location.origin,
          plugins: [stripeClient({ subscription: true })],
        }).subscription
      }
      await render('en', <TeamManagement />)
      if (flow === 'Manage team billing') await openTeamActions()
      await act(async () => {
        ;[...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')]
          .find((button) => button.textContent === (native ? 'Choose plan' : flow))!
          .click()
        await vi.waitFor(() => expect(submitted).toBeDefined())
      })
      expect(submitted).toEqual(
        native
          ? expect.objectContaining({
              referenceId: 'A',
              customerType: 'organization',
              disableRedirect: true,
            })
          : { organizationId: 'A' }
      )
      if (leave === 'switch') {
        mocks.organization = mocks.organizations![1]
        mocks.billing = { organizationId: 'B', billingEnabled: true, subscriptionTier: null }
        await act(async () => {
          const select = container.querySelector('select')!
          select.value = 'B'
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        expect(container.textContent).not.toContain('Resolve payment')
        await openTeamActions()
        expect(document.querySelector('[role="menu"]')).not.toHaveTextContent('Manage team billing')
      } else if (leave === 'unmount') await render('en', <div>closed</div>)
      if (!native) expect(signal?.aborted).toBe(leave !== 'stay')
      await act(async () => {
        finish(
          Response.json({
            url:
              leave === 'unsafe URL'
                ? 'javascript:void(0)'
                : `${window.location.origin}/#billing-A`,
            redirect: !submitted!.disableRedirect,
          })
        )
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(window.location.hash).toBe(leave === 'stay' ? '#billing-A' : '')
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
  it('L7 role rejection stays visible in the inactive-team Members tab', async () => {
    portalTeam()
    mocks.mutate.mockRejectedValueOnce(new Error('Team must retain an owner'))
    await render('en', <TeamManagement />)
    await openTeamTab('Members')
    await act(async () => {
      const role = container.querySelectorAll('select')[1]!
      role.value = 'member'
      role.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.mutate).toHaveBeenCalledWith(
      { orgId: 'A', userId: 'user-1', role: 'member' },
      expect.anything()
    )
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })
  it.each([true, false])(
    'L8 workspace release stays accessible without a subscription (billing enabled: %s)',
    async (billingEnabled) => {
      portalTeam()
      mocks.billing!.billingEnabled = billingEnabled
      mocks.workspaces = [{ id: 'ws-A', name: 'Workspace A', ownerId: 'user-1' }]
      mocks.availableWorkspaces = [{ id: 'personal', name: 'Personal', ownerId: 'user-1' }]
      mocks.mutate.mockResolvedValueOnce({ success: true })
      await render('en', <TeamManagement />)
      await openTeamTab('Workspaces')
      expect(document.querySelector('[role="dialog"]')).toBeNull()
      expect(
        [...container.querySelectorAll('button')].find(
          (button) => button.textContent === 'Bill to organization'
        )!.disabled
      ).toBe(billingEnabled)
      await act(async () =>
        [...container.querySelectorAll('button')]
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

  it.each(
    ['en', 'es', 'zh'].flatMap((locale) =>
      [false, true].map((hasTeams) => ({ locale: locale as LocaleCode, hasTeams }))
    )
  )(
    'creation keeps its header and focus in one dialog ($locale, existing teams: $hasTeams)',
    async ({ locale, hasTeams }) => {
      if (hasTeams) portalTeam()
      const copy = getPublicCopy(locale).workspace.settingsModal.team
      await render(
        locale,
        <SettingsModal open onOpenChange={vi.fn()} title='Team Management'>
          <TeamManagement />
        </SettingsModal>
      )
      const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
      if (!hasTeams) {
        expect(dialog).toHaveTextContent(copy.empty.title)
        expect(dialog).toHaveTextContent(copy.empty.description)
        expect(dialog.querySelector('select')).toBeNull()
      }
      await act(async () =>
        [...dialog.querySelectorAll('button')]
          .find((b) => b.textContent === copy.profile.create)!
          .click()
      )
      expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1)
      expect(dialog.querySelector('#team-profile-name')).toHaveValue(
        copy.defaultTeamName.replace('{name}', 'Ana')
      )
      expect(dialog.querySelector('#team-profile-name')).toHaveFocus()
      expect(dialog.querySelector('#team-profile-slug')).toBeTruthy()
      expect(dialog.querySelector('select')).toBeDisabled()
      expect(
        [...dialog.querySelectorAll('button')].find((b) => b.textContent === copy.profile.create)
      ).toBeDisabled()
      expect(dialog).not.toHaveTextContent(copy.empty.title)
      await act(async () =>
        [...dialog.querySelectorAll('button')]
          .find((b) => b.textContent === copy.profile.cancel)!
          .click()
      )
      expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1)
      if (!hasTeams) expect(dialog).toHaveTextContent(copy.empty.title)
      expect(dialog.querySelector('#team-profile-name')).toBeNull()
      await vi.waitFor(() =>
        expect(
          [...dialog.querySelectorAll('button')].find((b) => b.textContent === copy.profile.create)
        ).toHaveFocus()
      )
    }
  )

  it.each(['loading', 'error'])('does not present %s teams as an empty account', async (state) => {
    mocks.listPending = state === 'loading'
    mocks.listError = state === 'error' ? new Error('List failed') : null
    await render('en', <TeamManagement />)
    expect(
      container.querySelector(state === 'loading' ? '[role=status]' : '[role=alert]')
    ).toBeTruthy()
    expect(container.textContent).not.toContain('No teams yet')
    expect(container.querySelector('button')).toBeNull()
  })

  it('editing a team replaces its details inside the same dialog and Cancel restores them', async () => {
    portalTeam()
    await render(
      'en',
      <SettingsModal open onOpenChange={vi.fn()} title='Team Management'>
        <TeamManagement />
      </SettingsModal>
    )
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!
    await act(async () =>
      dialog.querySelector<HTMLButtonElement>('button[aria-label="Team actions"]')!.click()
    )
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
        .find((item) => item.textContent === 'Edit team profile')!
        .click()
    )
    expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1)
    expect(dialog.querySelector('#team-profile-name')).toHaveValue(mocks.organization!.name)
    expect(dialog.querySelector('button[aria-label="Team actions"]')).toBeNull()
    await act(async () =>
      [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')!.click()
    )
    expect(document.querySelectorAll('[role=dialog]')).toHaveLength(1)
    expect(dialog.querySelector('#team-profile-name')).toBeNull()
    expect(dialog.querySelector('button[aria-label="Team actions"]')).toBeTruthy()
    await vi.waitFor(() =>
      expect(dialog.querySelector('button[aria-label="Team actions"]')).toHaveFocus()
    )
  })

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
