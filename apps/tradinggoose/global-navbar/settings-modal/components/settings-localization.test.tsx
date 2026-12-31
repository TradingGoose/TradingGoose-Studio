/** @vitest-environment jsdom */

import { act, cloneElement, type ReactNode } from 'react'
import {
  focusManager,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toBillingTierDisplay } from '@/lib/billing/catalog'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { Organization } from '@/lib/organization'
import { useSubscriptionUpgrade } from '@/lib/subscription/upgrade'
import {
  type OrganizationWorkspaceRecord,
  organizationKeys,
  organizationMutationOptions,
  useCurrentOrganizationAccessState,
  useOrganizationBilling,
} from '@/hooks/queries/organization'
import type { WorkspaceBillingOwner } from '@/hooks/queries/workspace'
import { getClientMessages } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { UsageHeader } from './shared/usage-header'
import { WorkspaceBillingOwnerEditor } from './subscription/components/workspace-billing-owner'
import { MemberInvitationCard } from './team-management/components/member-invitation-card/member-invitation-card'
import { TeamUsage } from './team-management/components/team-usage/team-usage'
import { TeamManagement } from './team-management/team-management'
import { TeamManagementSettings } from './team-management/team-management-settings'

vi.unmock('next-intl')

const mocks = vi.hoisted(() => ({
  team: null as Organization | null,
  active: null as string | null,
  billingEnabled: true,
  detail: vi.fn(),
  list: vi.fn(),
  setActive: vi.fn(),
  upgrade: vi.fn(),
  create: vi.fn(),
  billed: null as { organizationId: string; workspaces: OrganizationWorkspaceRecord[] } | null,
  available: null as { organizationId: string; workspaces: OrganizationWorkspaceRecord[] } | null,
  assign: vi.fn(),
  publicTiers: [] as PublicBillingTierDisplay[],
  privateTiers: [] as PublicBillingTierDisplay[],
  billing: null as Record<string, unknown> | null,
  refetch: vi.fn(),
  mutate: vi.fn(),
  portal: vi.fn(),
  release: vi.fn(),
}))

vi.mock('@/lib/auth-client', () => ({
  client: {
    subscription: { billingPortal: mocks.portal },
    organization: {
      getFullOrganization: mocks.detail,
      list: mocks.list,
      setActive: mocks.setActive,
      create: mocks.create,
    },
  },
  useSubscription: () => ({ upgrade: mocks.upgrade }),
  useSession: () => ({
    data: {
      user: { id: 'user-1', name: 'Ana', email: 'ana@example.com' },
      session: { activeOrganizationId: mocks.active },
    },
  }),
}))

vi.mock('@/lib/subscription/upgrade', () => ({
  useSubscriptionUpgrade: vi.fn(() => ({ handleUpgrade: mocks.mutate })),
}))

vi.mock('@/hooks/queries/organization', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/hooks/queries/organization')>()
  const mutation = () => ({ mutationFn: mocks.mutate })
  return {
    ...original,
    useOrganizationBilling: vi.fn(() => ({
      data: mocks.billing && {
        userRole: mocks.team?.members?.[0]?.role,
        members: [],
        totalSeats: 0,
        totalCurrentUsage: 0,
        totalUsageLimit: 0,
        ...mocks.billing,
      },
      isSuccess: !!mocks.billing,
    })),
    useOrganizationBillingWorkspaces: () => ({ data: mocks.billed, isSuccess: !!mocks.billed }),
    useAvailableOrganizationBillingWorkspaces: () => ({
      data: mocks.available,
      isSuccess: !!mocks.available,
    }),
    organizationMutationOptions: {
      inviteMember: mutation,
      removeMember: mutation,
      createOrganization: original.organizationMutationOptions.createOrganization,
      updateUsageLimit: original.organizationMutationOptions.updateUsageLimit,
      assignWorkspace: () => ({ mutationFn: mocks.assign }),
      cancelInvitation: mutation,
      releaseWorkspace: () => ({ mutationFn: mocks.release }),
    },
  }
})

vi.mock('@/hooks/queries/workspace', () => ({
  useAdminWorkspaces: () => ({ data: [], refetch: mocks.refetch }),
  workspaceMutationOptions: { updateSettings: () => ({ mutationFn: mocks.mutate }) },
}))

vi.mock('@/hooks/queries/public-billing-catalog', () => ({
  usePublicBillingCatalog: () => ({
    data: { publicTiers: mocks.publicTiers, billingEnabled: mocks.billingEnabled },
    isLoading: false,
  }),
}))

vi.mock('@/hooks/queries/private-tier-access', () => ({
  usePrivateTierAccessForm: () => ({
    accessCode: '',
    mutation: { isPending: false, isSuccess: false },
    onChange: vi.fn(),
    onSubmit: vi.fn(),
    query: { data: { privateTiers: mocks.privateTiers }, isLoading: false },
  }),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('settings localization', () => {
  let container: HTMLDivElement
  let root: Root
  let queryClient: QueryClient
  const onIntlError = vi.fn()
  const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.publicTiers = []
    mocks.privateTiers = []
    mocks.detail.mockImplementation(async () => ({ data: mocks.team }))
    mocks.list.mockImplementation(async () => ({ data: mocks.team ? [mocks.team] : [] }))
    mocks.setActive.mockImplementation(async ({ organizationId }) => {
      mocks.active = organizationId
      return { data: mocks.team }
    })
    vi.stubGlobal('fetch', async () => Response.json({ data: [] }))
    mocks.team = null
    mocks.active = null
    mocks.billingEnabled = true
    mocks.billed = null
    mocks.available = null
    mocks.billing = null
    queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    queryClient.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    window.history.replaceState({}, '', '/')
    container.remove()
    expect(onIntlError).not.toHaveBeenCalled()
  })

  async function render(locale: LocaleCode, children: ReactNode) {
    await act(async () => {
      queryClient.setQueryData(organizationKeys.lists(), { activeOrganization: mocks.team })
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
      mocks.active = 'other'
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
    mocks.team = { ...designTeam, id: 'team', members: [{ id: 'me', role: 'admin' }] }
    mocks.active = 'team'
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
    mocks.team = { id: 'team', name: 'Design', slug: 'design', createdAt: new Date() }
    mocks.billing = {
      organizationId: 'team',
      userRole: 'admin',
      subscriptionTier: { ownerType: 'organization' },
    }
    await render('en', billingEditor({ type: 'user', userId: 'user-1' }, 'user-1'))
    await chooseBillingOption(['Ana', 'Bert', 'Design'], 2)
    expect(mocks.assign.mock.calls[0]?.[0]).toEqual({ workspaceId: 'ws', organizationId: 'team' })
    expect(mocks.release).not.toHaveBeenCalled()
  })

  it.each(['owner', 'admin', 'member'])(
    'shows individual ledger attribution as read-only usage for %s',
    async (userRole) => {
      mocks.billing = {
        organizationId: 'A',
        billingEnabled: true,
        userRole,
        subscriptionTier: { ...plan, usageScope: 'individual', canEditUsageLimit: true },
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
      await render('en', <TeamUsage organizationId='A' viewerRole={userRole} />)
      expect(container).not.toHaveTextContent('Increase Limit')
      const rows = [...container.querySelectorAll('dl > div')]
      expect(rows).toHaveLength(userRole === 'member' ? 0 : 3)
      rows.forEach((row, i) => {
        expect(row.textContent).toContain(['Current actor', 'Grant-only actor', 'Former actor'][i])
        expect(row.textContent).toContain(`$${i + 1}.00`)
        expect(row.querySelector('button, select, [role="combobox"]')).toBeNull()
      })
      expect(container.textContent).toContain('1 seat')
      mocks.team = { ...designTeam, id: 'A', members: withRole(userRole) }
      await render('en', <TeamManagement />)
      expect(container.querySelectorAll('dl > div')).toHaveLength(rows.length)
      mocks.team = { ...designTeam, id: 'A', members: withRole('member') }
      await render('en', <TeamManagement />)
      expect(container).not.toHaveTextContent('Grant-only actor')
      expect(container).toHaveTextContent('1 seat')
      expect(button('Manage team billing')).toBeUndefined()
      await render('en', <TeamUsage organizationId='B' viewerRole='owner' />)
      expect(container.querySelector('dl')).toBeNull()
      mocks.billing = {
        ...mocks.billing,
        subscriptionTier: { ...plan, canEditUsageLimit: true },
      }
      await render('en', <TeamUsage organizationId='A' viewerRole='owner' />)
      expect(container.textContent?.includes('Increase Limit')).toBe(userRole === 'owner')
      expect(container.querySelector('dl')).toBeNull()
      expect(container.textContent).not.toContain('Grant-only actor')
    }
  )

  const designTeam: Organization = {
    id: 'org-1',
    name: 'Design team',
    slug: 'design-team',
    createdAt: '2025-06-15T12:00:00Z',
    members: [{ id: 'member-1', role: 'owner', user: { id: 'user-1', email: 'ana@example.com' } }],
  }

  const withRole = (role: string) => designTeam.members!.map((member) => ({ ...member, role }))

  it.each(['success', 'activation denied', 'team changed'])(
    'discovers a membership created in another session (%s)',
    async (outcome) => {
      const queryKey = organizationKeys.lists()
      queryClient.setQueryDefaults(queryKey, { retry: false, refetchOnWindowFocus: false })
      await render('en', <TeamManagement />)
      const create = getClientMessages('en').workspace.settingsModal.team.createTeamWorkspace
      expect(button(create)).toBeDefined()
      mocks.team = designTeam
      mocks.detail.mockImplementation(async () => ({
        data: mocks.active
          ? { ...designTeam, id: outcome === 'team changed' ? 'other' : mocks.active }
          : null,
      }))
      if (outcome === 'activation denied')
        mocks.setActive.mockResolvedValueOnce({ error: { status: 403 } })
      await act(async () => {
        focusManager.setFocused(false)
        focusManager.setFocused(undefined)
      })
      await flush()
      expect(button(create)).toBeUndefined()
      if (outcome === 'success') {
        expect(container).toHaveTextContent(designTeam.name)
        expect(useOrganizationBilling).toHaveBeenCalledWith(designTeam.id)
        await act(async () => queryClient.invalidateQueries({ queryKey }))
      } else {
        expect(container.querySelector('[role="alert"]')).toBeVisible()
        expect(useOrganizationBilling).not.toHaveBeenCalled()
      }
      expect(mocks.setActive).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ organizationId: designTeam.id })
      )
      expect(mocks.create).not.toHaveBeenCalled()
    }
  )

  it('keeps team billing independent of the personal usage summary', async () => {
    mocks.team = { ...designTeam, stripeCustomerId: 'cus_team' }
    mocks.billingEnabled = false
    mocks.billing = { organizationId: designTeam.id, billingEnabled: true, userRole: 'owner' }
    queryClient.setQueryData(organizationKeys.billing(designTeam.id), mocks.billing)
    const access = vi.fn()
    function Settings() {
      access(useCurrentOrganizationAccessState())
      return <TeamManagement />
    }
    const request = vi.fn(async () => new Response(null, { status: 500 }))
    vi.stubGlobal('fetch', request)
    const queryKey = organizationKeys.lists()
    queryClient.setQueryDefaults(queryKey, { retry: false })
    await render('en', <Settings />)
    await act(async () => queryClient.invalidateQueries({ queryKey }))
    await flush()
    expect(mocks.detail).toHaveBeenCalled()
    expect(access).toHaveBeenLastCalledWith(
      expect.objectContaining({
        canOpenTeamSettings: true,
        canManageOrganization: true,
        canConfigureSso: false,
      })
    )
    expect(request).not.toHaveBeenCalledWith('/api/billing?context=user', expect.anything())
    expect(button('Manage team billing')).toBeVisible()
  })

  it.each(['owner', 'admin', 'member'])(
    'keeps the blocked team warning visible for %s and restricts portal access to owners',
    async (role) => {
      mocks.team = {
        ...designTeam,
        stripeCustomerId: 'cus_team',
        members: withRole(role),
      }
      mocks.billing = {
        organizationId: designTeam.id,
        userRole: role,
        billingEnabled: true,
        billingBlocked: true,
        subscriptionStatus: 'active',
        subscriptionTier: {
          ...EMPTY_BILLING_TIER_SUMMARY,
          ownerType: 'organization',
          usageScope: 'pooled',
          canEditUsageLimit: true,
        },
        totalSeats: 1,
        totalCurrentUsage: 4,
        totalUsageLimit: 5.25,
      }
      await render('en', <TeamUsage organizationId={designTeam.id} viewerRole={role} />)
      expect(container.textContent).toContain('Payment required')
      expect(container.textContent).toContain('$4.00')
      expect(container.textContent).toContain('$5.25')
      expect(container.textContent).not.toContain('Increase Limit')
      await render('en', <TeamUsage organizationId='org-2' viewerRole='owner' />)
      expect(container.textContent).not.toContain('Payment required')

      mocks.portal.mockResolvedValue({ data: { url: '#billing-A' } })
      await render('en', <TeamManagement />)
      expect(container).toHaveTextContent('Payment required')
      if (role !== 'owner') {
        expect(button('Manage team billing')).toBeUndefined()
        return
      }
      const returnUrl = window.location.href
      await click('Manage team billing')
      expect(mocks.portal).toHaveBeenCalledExactlyOnceWith({
        customerType: 'organization',
        referenceId: designTeam.id,
        returnUrl,
        disableRedirect: true,
      })
      await render('en', <TeamManagement />)
      expect(container).toHaveTextContent('Payment required')
      mocks.billing = { ...mocks.billing, billingBlocked: false }
      await render('en', <TeamManagement />)
      expect(container).not.toHaveTextContent('Payment required')
      expect(button('Manage team billing')).toBeVisible()
    }
  )

  it.each(['en', 'es', 'zh'] as const)('opens the team portal in %s', async (locale) => {
    mocks.team = { ...designTeam, stripeCustomerId: 'cus_team' }
    mocks.billing = { organizationId: designTeam.id, billingEnabled: true }

    const request = mocks.portal.mockResolvedValue({ data: { url: '#billing-A' } })
    await render(locale, <TeamManagement />)
    const { manageBilling: portal } = getClientMessages(locale).workspace.settingsModal.team
    const returnUrl = window.location.href
    await click(portal)
    expect(request).toHaveBeenCalledExactlyOnceWith({
      customerType: 'organization',
      referenceId: 'org-1',
      returnUrl,
      disableRedirect: true,
    })
    expect(window.location.hash).toBe('#billing-A')

    const pending = deferred<unknown>()
    request.mockClear().mockReturnValueOnce(pending.promise)
    await click(portal)
    expect(request).toHaveBeenCalledOnce()
    mocks.team = { ...mocks.team, id: 'org-2', stripeCustomerId: null }
    await render(locale, <TeamManagement />)
    expect(container.textContent).not.toContain(portal)
    window.history.replaceState({}, '', '#team-B')
    await act(async () => pending.resolve({ data: { url: '#stale-A' } }))
    expect(window.location.hash).toBe('#team-B')
  })

  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent === label)
  const input = (query: string) => container.querySelector<HTMLInputElement>(query)!

  async function change(field: HTMLInputElement | HTMLSelectElement, value: string | number) {
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!
      set.call(field, String(value))
      const event = field instanceof HTMLSelectElement ? 'change' : 'input'
      field.dispatchEvent(new Event(event, { bubbles: true }))
    })
  }

  const click = (label: string) => act(async () => button(label)!.click())

  it.each([true, false])(
    'keeps team management available without an active plan (billing %s)',
    async (billingEnabled) => {
      mocks.team = designTeam
      mocks.billingEnabled = billingEnabled
      mocks.billing = { organizationId: designTeam.id, billingEnabled, warningThresholdPercent: 0 }
      await render('en', <TeamManagement />)
      expect(container).toHaveTextContent(designTeam.name)
      expect(container).not.toHaveTextContent('0% of your limit used')
      expect(button('Manage team billing')).toBeUndefined()
      expect(input('[placeholder="Enter email address"]').disabled).toBe(billingEnabled)
    }
  )

  it('refreshes the team limit without creating a second billing payload', async () => {
    const team = organizationKeys.billing(designTeam.id)
    const billing = { totalCurrentUsage: 6, totalUsageLimit: 10, userRole: 'owner' }
    queryClient.setQueryData(team, billing)
    await queryClient
      .getMutationCache()
      .build(queryClient, organizationMutationOptions.updateUsageLimit(queryClient))
      .execute({ organizationId: designTeam.id, limit: 20 })
    expect(queryClient.getQueryData(team)).toEqual(billing)
    expect(queryClient.getQueryState(team)?.isInvalidated).toBe(true)
  })

  it('discards a pending portal redirect after close', async () => {
    mocks.team = { ...designTeam, stripeCustomerId: 'cus_team' }
    mocks.billing = { organizationId: designTeam.id, billingEnabled: true }
    const pending = deferred<unknown>()
    mocks.portal.mockReturnValueOnce(pending.promise)
    await render('en', <TeamManagementSettings isActive />)
    await click('Manage team billing')
    expect(mocks.portal).toHaveBeenCalledOnce()
    await render('en', <TeamManagementSettings isActive={false} />)
    await act(async () => pending.resolve({ data: { url: '#stale' } }))
    expect(window.location.hash).toBe('')
  })

  const plan: PublicBillingTierDisplay = {
    ...EMPTY_BILLING_TIER_SUMMARY,
    id: 'design',
    displayName: 'Design plan',
    description: '',
    isDefault: false,
    ownerType: 'organization',
    usageScope: 'pooled',
    monthlyPriceUsd: 12.5,
    yearlyPriceUsd: 120,
  }

  it.each([
    ['en', 'month', 'per member / mo'],
    ['es', 'year', 'por miembro al año'],
    ['zh', 'month', '每位成员/月'],
  ] as const)(
    'displays the native member price and submits only the team and interval (%s)',
    async (locale, interval, label) => {
      mocks.team = designTeam
      const annual = interval === 'year'
      mocks.billing = {
        organizationId: designTeam.id,
        billingEnabled: true,
        billingInterval: interval,
        subscriptionTier: annual ? { ...plan, id: 'current', hasStripeMonthlyPriceId: true } : null,
      }
      mocks.publicTiers = [
        plan,
        { ...plan, id: 'personal', ownerType: 'user', displayName: 'Personal plan' },
      ]
      await render(locale, <TeamManagement />)
      const billing = container
      const card = billing.querySelector('article:not([aria-current])')!
      expect(card.querySelector('h3')).toHaveTextContent(plan.displayName)
      expect(card).toHaveTextContent(label)
      expect(card.textContent).toContain(
        new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(
          annual ? 120 : 12.5
        )
      )
      expect(billing).not.toHaveTextContent('Personal plan')
      await act(async () => card.querySelector('button')!.click())
      expect(document.querySelector('[role=dialog]')).toBeNull()
      expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(plan, {
        organizationId: designTeam.id,
        annual,
        signal: expect.any(AbortSignal),
      })
    }
  )

  it('allows invitations when membership already fills the synced quantity', async () => {
    mocks.team = {
      ...designTeam,
      invitations: [{ id: 'pending', email: 'pat@example.com', status: 'pending' }],
    }
    mocks.billing = {
      organizationId: designTeam.id,
      billingEnabled: true,
      subscriptionTier: plan,
      totalSeats: 1,
    }
    await render('en', <TeamManagement />)
    expect(container).toHaveTextContent('Each new member adds a billed seat when they accept.')
    await change(input('[placeholder="Enter email address"]'), 'new@example.com')
    await click('Invite')
    expect(mocks.mutate.mock.calls[0][0]).toMatchObject({
      orgId: designTeam.id,
      email: 'new@example.com',
    })
    expect(container).toHaveTextContent('1 seat')
    expect(button('Remove Seat')).toBeUndefined()
    expect(button('Add Seat')).toBeUndefined()
  })

  it('keeps a private team plan pending, then shows the purchase error', async () => {
    mocks.team = designTeam
    mocks.billing = {
      organizationId: designTeam.id,
      billingEnabled: true,
      billingInterval: 'year',
      subscriptionTier: { ...plan, hasStripeMonthlyPriceId: true },
    }
    const privateTier = {
      ...plan,
      id: 'private',
      displayName: 'Private team',
      monthlyPriceUsd: null,
      yearlyPriceUsd: '120',
      stripeMonthlyPriceId: 'price_month',
      stripeYearlyPriceId: null,
    }
    mocks.privateTiers = [toBillingTierDisplay(privateTier)]
    const pending = deferred<void>()
    mocks.mutate.mockImplementationOnce(async () => {
      await pending.promise
      throw new Error('Purchase refused')
    })
    await render('en', <TeamManagement />)
    const card = container.querySelector('article:not([aria-current])')!
    expect(card.querySelector('h3')).toHaveTextContent('Private team')
    expect(card.querySelector('header')).toHaveTextContent('$0.00')
    const buy = card.querySelector('button')!
    await act(async () => buy.click())
    expect(mocks.mutate).toHaveBeenCalledWith(
      mocks.privateTiers[0],
      expect.objectContaining({ annual: false })
    )
    expect(buy).toBeDisabled()
    await act(async () => pending.resolve())
    expect(buy).toBeEnabled()
    expect(buy).toHaveTextContent(
      getClientMessages('en').workspace.settingsModal.subscription.planCard.error
    )
    expect(container.querySelector('[role=alert]')).toHaveTextContent('Purchase refused')
  })

  describe('purchase lifetime', () => {
    const billing = organizationKeys.billing(designTeam.id)
    let pending: ReturnType<typeof deferred<string>>
    let stop: () => void

    beforeEach(async () => {
      const upgrade = await vi.importActual<typeof import('@/lib/subscription/upgrade')>(
        '@/lib/subscription/upgrade'
      )
      vi.mocked(useSubscriptionUpgrade).mockImplementation(upgrade.useSubscriptionUpgrade)
      mocks.team = designTeam
      mocks.billing = {
        organizationId: designTeam.id,
        billingEnabled: true,
        subscriptionTier: { ...plan, id: 'current', hasStripeMonthlyPriceId: true },
      }
      mocks.publicTiers = [plan]
      mocks.upgrade.mockResolvedValue({ data: { url: '#checkout' } })
      queryClient.setQueryDefaults(organizationKeys.lists(), { retry: false })
      pending = deferred<string>()
      queryClient.setQueryData(billing, 'old')
      const observer = new QueryObserver(queryClient, {
        queryKey: billing,
        queryFn: () => pending.promise,
        staleTime: Number.POSITIVE_INFINITY,
      })
      stop = observer.subscribe(() => {})
      await render('en', <TeamManagementSettings isActive />)
    })

    afterEach(() => {
      stop()
      vi.mocked(useSubscriptionUpgrade).mockReset()
    })

    it.each(['stay', 'recover', 'close', 'removed'])(
      'handles refresh failure then %s',
      async (action) => {
        const queryKey = organizationKeys.lists()
        mocks.detail.mockRejectedValueOnce(new Error('Temporary refresh error'))
        await click('Change to Design plan')
        await flush()
        expect(mocks.upgrade).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            referenceId: designTeam.id,
            plan: plan.id,
            disableRedirect: true,
          })
        )
        expect(queryClient.getQueryState(queryKey)?.status).toBe('error')
        expect(container.querySelector('[role="alert"]')).not.toBeNull()
        expect(button('Change to Design plan')).toBeUndefined()
        expect(window.location.hash).toBe('')

        if (action === 'close') {
          await render('en', <TeamManagementSettings isActive={false} />)
          await render('en', <TeamManagementSettings isActive />)
        } else if (action !== 'stay') {
          if (action === 'removed') mocks.team = null
          await act(async () => queryClient.refetchQueries({ queryKey, exact: true }))
        }
        await flush()
        await act(async () => pending.resolve('fresh'))
        await flush()
        expect(queryClient.getQueryData(billing)).toBe('fresh')
        const current = action === 'stay' || action === 'recover'
        expect(window.location.hash).toBe(current ? '#checkout' : '')
        if (action !== 'stay') expect(container.querySelector('[role="alert"]')).toBeNull()
      }
    )

    it.each(['success', 'error'])('isolates late %s during a new plan change', async (outcome) => {
      const old = deferred<unknown>()
      const current = deferred<unknown>()
      mocks.upgrade.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
      await click('Change to Design plan')
      await render('en', <TeamManagementSettings isActive={false} />)
      await render('en', <TeamManagementSettings isActive />)
      await click('Change to Design plan')
      expect(mocks.upgrade).toHaveBeenCalledTimes(2)
      await act(async () => {
        const denied = { error: { message: 'Old error' } }
        old.resolve(outcome === 'success' ? { data: { url: '#stale' } } : denied)
        pending.resolve('fresh')
      })
      await flush()
      expect(window.location.hash).toBe('')
      expect(queryClient.getQueryData(billing)).toBe(outcome === 'success' ? 'fresh' : 'old')
      expect(button('Change to Design plan')).toBeDisabled()
      expect(document.querySelector('[role="alert"]')).toBeNull()
      await act(async () => current.resolve({ data: { url: '#current' } }))
      expect(window.location.hash).toBe('#current')
      expect(button('Change to Design plan')).toBeEnabled()
    })
  })

  it.each([
    ['es', 'Equipo de Ana'],
    ['zh', 'Ana 的团队'],
  ] as const)(
    'uses the selected language for the default team name in %s',
    async (locale, name) => {
      await render(locale, <TeamManagement />)
      expect(input('#orgName')).toHaveValue(name)
      expect(input('#orgSlug')).toHaveValue('')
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
        <UsageHeader title='Organization Pro' current={0} limit={100} onResolvePayment={vi.fn()} />
      )
      expect(container.textContent).toContain(
        getClientMessages(locale).workspace.settingsModal.subscription.usageHeader.resolvePayment
      )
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
          billingEnabled={false}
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
  ] as const)('localizes team creation status in %s', async (locale, creating) => {
    await render(locale, <TeamManagement />)

    mocks.create.mockReturnValueOnce(deferred<unknown>().promise)
    await change(input('#orgSlug'), 'create-team')
    const team = getClientMessages(locale).workspace.settingsModal.team
    expect(input('#orgName')).toHaveAccessibleName(team.teamName)
    expect(input('#orgSlug')).toHaveAccessibleName(team.teamUrl)
    await click(team.createTeamWorkspace)
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      name: input('#orgName').value,
      slug: 'create-team',
    })
    expect(container.querySelector('button[aria-busy="true"]')).toHaveTextContent(creating)
  })
})
