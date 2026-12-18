/** @vitest-environment jsdom */

import { act, cloneElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { Organization } from '@/lib/organization'
import { useOrganizationBilling } from '@/hooks/queries/organization'
import type { WorkspaceBillingOwner } from '@/hooks/queries/workspace'
import { getClientMessages } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { UsageHeader } from './shared/usage-header'
import { WorkspaceBillingOwnerEditor } from './subscription/components/workspace-billing-owner'
import { MemberInvitationCard } from './team-management/components/member-invitation-card/member-invitation-card'
import { NoOrganizationView } from './team-management/components/no-organization-view/no-organization-view'
import { TeamSeatsOverview } from './team-management/components/team-seats-overview/team-seats-overview'
import { TeamUsage } from './team-management/components/team-usage/team-usage'
import { TeamManagement } from './team-management/team-management'

vi.unmock('next-intl')

const mocks = vi.hoisted(() => ({
  organization: null as Organization | null,
  retainedDetail: null as Organization | null,
  publicTiers: [] as PublicBillingTierDisplay[],
  billing: null as Record<string, unknown> | null,
  refetch: vi.fn(),
  mutate: vi.fn(),
  release: vi.fn(),
}))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: { user: { id: 'user-1', name: 'Ana', email: 'ana@example.com' } },
  }),
}))

vi.mock('@/lib/subscription/upgrade', () => ({
  useSubscriptionUpgrade: () => ({ handleUpgrade: mocks.mutate }),
}))

vi.mock('@/hooks/queries/organization', () => {
  const mutation = () => ({ mutationFn: mocks.mutate })
  return {
    useOrganizations: () => ({ data: { activeOrganization: mocks.organization } }),
    useOrganization: () => ({ data: mocks.retainedDetail ?? mocks.organization, isLoading: false }),
    useOrganizationBilling: vi.fn(() => ({ data: mocks.billing, isLoading: false })),
    useOrganizationBillingWorkspaces: () => ({ data: [], isLoading: false }),
    useAvailableOrganizationBillingWorkspaces: () => ({ data: [], isLoading: false }),
    organizationMutationOptions: {
      inviteMember: mutation,
      removeMember: mutation,
      updateSeats: mutation,
      createOrganization: mutation,
      assignWorkspace: mutation,
      cancelInvitation: mutation,
      releaseWorkspace: () => ({ mutationFn: mocks.release }),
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
  NoOrganizationView: ({ orgName }: { orgName: string }) => (
    <output data-testid='default-team-name'>{orgName}</output>
  ),
  RemoveMemberDialog: () => null,
  TeamMembers: (await import('./team-management/components/team-members/team-members')).TeamMembers,
  TeamSeats: (await import('./team-management/components/team-seats/team-seats')).TeamSeats,
  TeamSeatsOverview: (
    await import('./team-management/components/team-seats-overview/team-seats-overview')
  ).TeamSeatsOverview,
  TeamUsage: () => null,
  WorkspaceBilling: () => null,
}))

describe('settings localization', () => {
  let container: HTMLDivElement
  let root: Root
  let queryClient: QueryClient
  const onIntlError = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.publicTiers = []
    mocks.organization = null
    mocks.retainedDetail = null
    mocks.billing = null
    queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    queryClient.clear()
    vi.unstubAllGlobals()
    window.history.replaceState({}, '', '/')
    container.remove()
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

  function billingEditor(
    billingOwner: WorkspaceBillingOwner = { type: 'organization', organizationId: 'org-1' },
    ownerId = 'creator'
  ) {
    return (
      <WorkspaceBillingOwnerEditor
        isLoading={false}
        workspaceSettings={{
          settings: {
            workspace: { id: 'ws', ownerId, billingOwner, permissions: 'admin' },
          },
          permissions: {
            currentUserPermission: 'admin',
            users: ['Ana', 'Bert'].map((name, index) => ({
              userId: `user-${index + 1}`,
              name,
              email: `${name}@example.com`,
              permissionType: 'admin',
            })),
          },
        }}
      />
    )
  }

  async function chooseBillingOption(expected: string[], index: number) {
    await act(async () => container.querySelector<HTMLElement>('[role="combobox"]')!.click())
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
    expect(options.map((option) => option.textContent)).toEqual(expected)
    await act(async () => {
      options[index].dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      options[index].click()
    })
  }

  it.each([
    ['es', 'Propietario de facturación', 'Organización'],
    ['zh', '账单所有者', '组织'],
  ] as const)('translates the billing owner editor in %s', async (locale, title, organization) => {
    await render(locale, billingEditor())

    expect(container.querySelector('h4')?.textContent).toBe(title)
    expect(container.querySelector('[role="combobox"]')?.textContent).toBe(organization)
    expect(container.querySelector('[role="combobox"]')).toHaveAccessibleName(title)
    expect(container.querySelector('label')).toBeNull()
    expect(container.textContent).not.toContain('Choose which admin account')
    expect(container.textContent).not.toContain('User billing must point')
  })

  it.each([
    [
      'admin',
      [{ userId: 'creator', userName: 'Chris', role: 'member' }],
      'Return to owner billing · Chris',
    ],
    ['owner', [], 'Return to owner billing'],
  ] as const)(
    'lets the billing team %s return only to the original creator',
    async (userRole, members, action) => {
      mocks.organization = { id: 'other', name: 'Other team', slug: 'other', createdAt: new Date() }
      mocks.billing = {
        organizationId: 'org-1',
        organizationName: 'Design',
        userRole,
        members,
      }
      await render('en', billingEditor())
      expect(useOrganizationBilling).toHaveBeenCalledWith('org-1')
      await chooseBillingOption(['Design', action], 1)
      expect(mocks.release.mock.calls[0]?.[0]).toEqual({
        workspaceId: 'ws',
        organizationId: 'org-1',
      })
      expect(mocks.mutate).not.toHaveBeenCalled()
    }
  )

  it.each([
    ['org-1', 'member'],
    ['other', 'owner'],
  ])(
    'does not allow a workspace admin to release with role %s/%s',
    async (organizationId, userRole) => {
      mocks.billing = { organizationId, userRole }
      await render('en', billingEditor())
      expect(container.querySelector('[role="combobox"]')).toBeDisabled()
    }
  )

  it('keeps personal admin reassignment on workspace settings', async () => {
    mocks.organization = { id: 'team', name: 'Design', slug: 'design', createdAt: new Date() }
    mocks.billing = {
      organizationId: 'team',
      userRole: 'admin',
      subscriptionTier: { ownerType: 'organization' },
    }
    await render('en', billingEditor({ type: 'user', userId: 'user-1' }))
    await chooseBillingOption(['Ana', 'Bert'], 1)
    expect(mocks.mutate.mock.calls[0]?.[0]).toEqual({
      workspaceId: 'ws',
      billingOwner: { type: 'user', userId: 'user-2' },
    })
    expect(mocks.release).not.toHaveBeenCalled()
  })

  it('assigns a personal workspace to the active team with a team tier', async () => {
    mocks.organization = { id: 'team', name: 'Design', slug: 'design', createdAt: new Date() }
    mocks.billing = {
      organizationId: 'team',
      userRole: 'admin',
      subscriptionTier: { ownerType: 'organization' },
    }
    await render('en', billingEditor({ type: 'user', userId: 'user-1' }, 'user-1'))
    await chooseBillingOption(['Ana', 'Bert', 'Design'], 2)
    expect(mocks.mutate.mock.calls[0]?.[0]).toEqual({ workspaceId: 'ws', organizationId: 'team' })
    expect(mocks.release).not.toHaveBeenCalled()
  })

  it.each(['owner', 'admin', 'member'])(
    'shows individual ledger attribution as read-only usage for %s',
    async (userRole) => {
      mocks.billing = {
        organizationId: 'A',
        billingEnabled: true,
        userRole,
        subscriptionTier: { ...EMPTY_BILLING_TIER_SUMMARY, usageScope: 'individual' },
        totalSeats: 1,
        totalCurrentUsage: 6,
        totalUsageLimit: 20,
        members: ['Current actor', 'Grant-only actor', 'Former actor'].map((userName, i) => ({
          userId: `actor-${i}`,
          userName,
          userEmail: `actor-${i}@example.com`,
          currentUsage: i + 1,
          role: i === 0 ? 'owner' : null,
        })),
      }
      await render(
        'en',
        <TeamUsage organizationId='A' isOrganizationOwner={userRole === 'owner'} />
      )
      const rows = [...container.querySelectorAll('dl > div')]
      expect(rows).toHaveLength(userRole === 'member' ? 0 : 3)
      rows.forEach((row, i) => {
        expect(row.textContent).toContain(['Current actor', 'Grant-only actor', 'Former actor'][i])
        expect(row.textContent).toContain(`$${i + 1}.00`)
        expect(row.querySelector('button, select, [role="combobox"]')).toBeNull()
      })
      expect(container.textContent).toContain('1 seat')
      await render('en', <TeamUsage organizationId='B' isOrganizationOwner />)
      expect(container.querySelector('dl')).toBeNull()
      mocks.billing = {
        ...mocks.billing,
        subscriptionTier: { ...EMPTY_BILLING_TIER_SUMMARY, usageScope: 'pooled' },
      }
      await render('en', <TeamUsage organizationId='A' isOrganizationOwner />)
      expect(container.querySelector('dl')).toBeNull()
      expect(container.textContent).not.toContain('Grant-only actor')
    }
  )

  const designTeam: Organization = {
    id: 'org-1',
    name: 'Design team',
    slug: 'design-team',
    createdAt: '2025-06-15T12:00:00Z',
    members: [{ id: 'member-1', role: 'owner', user: { email: 'ana@example.com' } }],
  }

  it.each(['en', 'es', 'zh'] as const)('opens the team portal in %s', async (locale) => {
    mocks.organization = { ...designTeam, stripeCustomerId: 'cus_team' }
    mocks.billing = { organizationId: designTeam.id, billingEnabled: true }

    const request = vi.fn(async () =>
      Response.json({ url: `${window.location.origin}/#billing-A` })
    )
    vi.stubGlobal('fetch', request)
    await render(locale, <TeamManagement />)
    const portal = getClientMessages(locale).workspace.settingsModal.team.manageBilling
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === portal)!
    await act(async () => button.click())
    const body = JSON.stringify({ organizationId: 'org-1' })
    expect(request).toHaveBeenCalledWith('/api/billing/portal', expect.objectContaining({ body }))
    expect(window.location.hash).toBe('#billing-A')

    let finish!: (response: Response) => void
    request.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    await act(async () => button.click())
    expect(request).toHaveBeenCalledOnce()
    mocks.retainedDetail = mocks.organization
    mocks.organization = { ...mocks.organization, id: 'org-2', stripeCustomerId: null }
    await render(locale, <TeamManagement />)
    expect(container.textContent).not.toContain(portal)
    window.history.replaceState({}, '', '#team-B')
    await act(async () => finish(Response.json({ url: '#stale-A' })))
    expect(window.location.hash).toBe('#team-B')
    expect(request).toHaveBeenCalledWith(
      '/api/billing/portal',
      expect.objectContaining({ body, signal: expect.objectContaining({ aborted: true }) })
    )
  })

  async function selectSeats(seats: HTMLInputElement, value: number) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
        seats,
        String(value)
      )
      seats.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('only submits the team plan after confirming the chosen seat count', async () => {
    mocks.organization = designTeam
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
    const choosePlan = () =>
      act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((button) => button.textContent?.includes('Design plan'))!
          .click()
      })
    const confirmSeats = (dialog: Element) =>
      Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent === 'Set Up Team Subscription'
      )!
    await choosePlan()
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')
    ).find((button) => button.textContent === 'Cancel')!
    await act(async () => cancel.click())
    expect(mocks.mutate).not.toHaveBeenCalled()

    await choosePlan()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).not.toContain('$')
    const seats = dialog.querySelector('input')!
    expect(seats).toHaveValue(2)
    await selectSeats(seats, 6)
    expect(seats).toHaveValue(5)
    await act(async () => confirmSeats(dialog).click())
    expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'adjustable' }),
      { organizationId: 'org-1', seats: 5, signal: expect.any(AbortSignal) }
    )

    const destination = mocks.publicTiers[0]
    const current = { ...destination, id: 'current', hasStripeMonthlyPriceId: true }
    for (const [purchased, usedSeats, seatCount, seatMaximum, initial, chosen] of [
      [4, 3, 2, 5, 4],
      [2, 2, 5, 8, 5],
      [5, 3, 2, 3, 3],
      [2, 3, 2, 5, 3, 4],
    ]) {
      mocks.mutate.mockClear()
      mocks.publicTiers = [{ ...destination, seatCount, seatMaximum }]
      mocks.billing = {
        ...mocks.billing,
        subscriptionTier: { ...current, seatMaximum: purchased === 2 ? 3 : 5 },
        totalSeats: purchased,
        usedSeats,
      }
      await render('en', <TeamManagement />)
      await choosePlan()
      if (purchased !== initial) {
        expect(mocks.mutate).not.toHaveBeenCalled()
        const picker = document.querySelector('[role="dialog"]')!
        const input = picker.querySelector('input')!
        expect(input).toHaveValue(initial)
        if (chosen) {
          await selectSeats(input, chosen)
          mocks.billing = { ...mocks.billing, usedSeats: 2 }
          await render('en', <TeamManagement />)
          expect(input.min).toBe('2')
          expect(input).toHaveValue(chosen)
        }
        await act(async () => confirmSeats(picker).click())
      }
      expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 'adjustable' }),
        { organizationId: 'org-1', seats: chosen ?? initial, signal: expect.any(AbortSignal) }
      )
    }

    mocks.billing = { ...mocks.billing, usedSeats: 6 }
    await render('en', <TeamManagement />)
    await choosePlan()
    const unavailable = document.querySelector('[role="dialog"]')!
    expect(unavailable).toHaveTextContent(
      'This plan supports up to 5 seats. Your team already uses 6.'
    )
    expect(unavailable.querySelector('input')).toBeDisabled()
    expect(confirmSeats(unavailable)).toBeDisabled()
  })

  it('keeps the open add-seat dialog within the occupied total and the current tier maximum', async () => {
    mocks.organization = {
      ...designTeam,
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
    expect(seats).toHaveValue(6)
    expect(seats.min).toBe('2')
    await selectSeats(seats, 9)
    mocks.billing = { ...mocks.billing, subscriptionTier: { ...tier, seatMaximum: 8 } }
    await render('en', <TeamManagement />)
    expect(seats).toHaveValue(8)
    await selectSeats(seats, 2)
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
      expect(container.querySelector('[data-testid="default-team-name"]')?.textContent).toBe(name)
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

  it.each([
    ['es', 'Creando…'],
    ['zh', '正在创建…'],
  ] as const)('localizes team creation status and seat pricing in %s', async (locale, creating) => {
    await render(
      locale,
      <>
        <NoOrganizationView
          canCreateOrganization
          orgName='Ana'
          orgSlug='ana'
          setOrgSlug={vi.fn()}
          onOrgNameChange={vi.fn()}
          onCreateOrganization={mocks.mutate}
          isCreatingOrg
          error={null}
        />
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

    expect(container.querySelector('[aria-busy="true"]')).toHaveTextContent(creating)
    expect(container.textContent).toContain(
      new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(12.5)
    )
    expect(container.textContent).not.toContain('/month each')
  })
})
