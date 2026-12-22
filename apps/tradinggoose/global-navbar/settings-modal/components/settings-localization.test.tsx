/** @vitest-environment jsdom */

import { act, cloneElement, Profiler, type ReactNode } from 'react'
import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
  QueryObserver,
} from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import type { Organization } from '@/lib/organization'
import { useSubscriptionUpgrade } from '@/lib/subscription/upgrade'
import {
  type OrganizationWorkspaceRecord,
  organizationKeys,
  useOrganization,
  useOrganizationBilling,
} from '@/hooks/queries/organization'
import type { WorkspaceBillingOwner } from '@/hooks/queries/workspace'
import { getClientMessages } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { UsageHeader } from './shared/usage-header'
import { WorkspaceBillingOwnerEditor } from './subscription/components/workspace-billing-owner'
import { MemberInvitationCard } from './team-management/components/member-invitation-card/member-invitation-card'
import { TeamMembers } from './team-management/components/team-members/team-members'
import { TeamUsage } from './team-management/components/team-usage/team-usage'
import { TeamManagement } from './team-management/team-management'
import { TeamManagementSettings } from './team-management/team-management-settings'

vi.unmock('next-intl')

const mocks = vi.hoisted(() => ({
  teams: [] as Organization[],
  active: null as string | null,
  billingEnabled: true,
  list: vi.fn(),
  detail: vi.fn(),
  upgrade: vi.fn(),
  checkSlug: vi.fn(),
  create: vi.fn(),
  retainedDetail: null as Organization | null,
  billed: null as { organizationId: string; workspaces: OrganizationWorkspaceRecord[] } | null,
  available: null as { organizationId: string; workspaces: OrganizationWorkspaceRecord[] } | null,
  setActive: vi.fn(),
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
    subscription: { billingPortal: mocks.portal, upgrade: mocks.upgrade },
    organization: {
      getFullOrganization: mocks.detail,
      setActive: mocks.setActive,
      checkSlug: mocks.checkSlug,
      create: mocks.create,
    },
  },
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
    useOrganization: vi.fn((id: string) => ({
      data: mocks.retainedDetail ?? mocks.teams.find((team) => team.id === id),
      isSuccess: true,
    })),
    useOrganizationBilling: vi.fn(() => ({
      data: mocks.billing && {
        userRole: mocks.teams.find(({ id }) => id === mocks.billing?.organizationId)?.members?.[0]
          ?.role,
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
      saveProfile: original.organizationMutationOptions.saveProfile,
      updateUsageLimit: mutation,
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
  usePublicBillingCatalog: () => ({ data: { publicTiers: mocks.publicTiers }, isLoading: false }),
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
  const navigation = () => ({
    billingEnabled: mocks.billingEnabled,
    organizations: mocks.teams.map(({ id, name, members }) => ({
      id,
      name,
      role: members![0].role,
      canConfigureSso: false,
    })),
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.publicTiers = []
    mocks.privateTiers = []
    mocks.list.mockImplementation(navigation)
    vi.stubGlobal('fetch', async (url: string) =>
      Response.json(url === '/api/billing?context=navigation' ? await mocks.list() : { data: [] })
    )
    mocks.teams = []
    mocks.active = null
    mocks.billingEnabled = true
    mocks.retainedDetail = null
    mocks.billed = null
    mocks.available = null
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
    vi.useRealTimers()
    vi.unstubAllGlobals()
    window.history.replaceState({}, '', '/')
    container.remove()
    expect(onIntlError).not.toHaveBeenCalled()
  })

  async function render(locale: LocaleCode, children: ReactNode) {
    await act(async () => {
      queryClient.setQueryData(organizationKeys.lists(), navigation())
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
    mocks.teams = [{ ...designTeam, id: 'team', members: [{ id: 'me', role: 'admin' }] }]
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

  it.each([null, 'A'])(
    'assigns by team ID even with duplicate names and active %s',
    async (active) => {
      mocks.active = active
      mocks.teams = ['owner', 'admin', 'member'].map((role, index) => ({
        ...designTeam,
        id: ['A', 'B', 'C'][index],
        name: 'Design',
        members: [{ id: 'member', role }],
      }))
      await render('en', billingEditor({ type: 'user', userId: 'user-2' }, 'user-1'))
      await chooseBillingOption(['Ana', 'Bert', 'Design · A', 'Design · B'], 3)
      expect(mocks.assign.mock.calls[0]?.[0]).toEqual({ workspaceId: 'ws', organizationId: 'B' })
      expect(mocks.release).not.toHaveBeenCalled()
      expect(mocks.setActive).not.toHaveBeenCalled()
    }
  )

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
      await render('en', <TeamUsage organizationId='A' viewerRole={userRole} />)
      const rows = [...container.querySelectorAll('dl > div')]
      expect(rows).toHaveLength(userRole === 'member' ? 0 : 3)
      rows.forEach((row, i) => {
        expect(row.textContent).toContain(['Current actor', 'Grant-only actor', 'Former actor'][i])
        expect(row.textContent).toContain(`$${i + 1}.00`)
        expect(row.querySelector('button, select, [role="combobox"]')).toBeNull()
      })
      expect(container.textContent).toContain('1 seat')
      mocks.teams = [{ ...designTeam, id: 'A', members: withRole(userRole) }]
      await render('en', <TeamManagement />)
      expect((await tab('Billing')).querySelectorAll('dl > div')).toHaveLength(rows.length)
      mocks.retainedDetail = mocks.teams[0]
      mocks.teams = [{ ...designTeam, id: 'A', members: withRole('member') }]
      await render('en', <TeamManagement />)
      expect(container).not.toHaveTextContent('Grant-only actor')
      expect(container).toHaveTextContent('1 seat')
      expect(button('Team actions')).toBeUndefined()
      await render('en', <TeamUsage organizationId='B' viewerRole='owner' />)
      expect(container.querySelector('dl')).toBeNull()
      mocks.billing = {
        ...mocks.billing,
        subscriptionTier: { ...EMPTY_BILLING_TIER_SUMMARY, usageScope: 'pooled' },
      }
      await render('en', <TeamUsage organizationId='A' viewerRole='owner' />)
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

  it('binds workspace actions to the displayed team and drops stale rows and failures', async () => {
    const personal: OrganizationWorkspaceRecord = {
      id: 'personal',
      name: 'Personal project',
      ownerId: 'user-1',
      billingOwner: { type: 'user', userId: 'user-2' },
    }
    const teamRow = (id: string): OrganizationWorkspaceRecord => ({
      id,
      name: `Team project ${id}`,
      ownerId: 'user-2',
      billingOwner: { type: 'organization', organizationId: id },
    })
    mocks.teams = [
      { ...designTeam, id: 'A' },
      { ...designTeam, id: 'B', name: 'Other team' },
    ]
    mocks.available = { organizationId: 'A', workspaces: [personal] }
    mocks.billed = { organizationId: 'A', workspaces: [teamRow('A')] }
    let fail!: () => void
    mocks.assign.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error('denied'))
        })
    )
    await render('en', <TeamManagement />)
    await tab('Workspaces')
    const previousRelease = button('Return to owner billing')!
    await act(async () => button('Bill to organization')!.click())
    expect(mocks.assign.mock.calls[0]?.[0]).toEqual({
      workspaceId: 'personal',
      organizationId: 'A',
    })

    mocks.retainedDetail = mocks.teams[0]
    await change(selector(), 'B')
    expect(container.textContent).not.toContain('Workspace Billing')
    expect(container.textContent).not.toContain('Personal project')
    expect(container.textContent).not.toContain('Team project A')
    await act(async () => fail())
    expect(container.textContent).not.toContain(
      getClientMessages('en').workspace.settingsModal.team.errors.actionFailed
    )
    await act(async () => previousRelease.click())
    expect(mocks.release).not.toHaveBeenCalled()

    mocks.retainedDetail = null
    mocks.billed = { organizationId: 'B', workspaces: [teamRow('A'), teamRow('B')] }
    mocks.available = { organizationId: 'B', workspaces: [{ ...personal, ownerId: 'user-2' }] }
    await render('en', <TeamManagement />)
    expect(await tab('Workspaces')).toHaveTextContent('Workspace Billing · Other team')
    expect(button('Bill to organization')).toBeUndefined()
    expect(container.textContent).not.toContain('Team project A')
    await act(async () => button('Return to owner billing')!.click())
    expect(mocks.release.mock.calls[0]?.[0]).toEqual({ workspaceId: 'B', organizationId: 'B' })
    expect(mocks.setActive).not.toHaveBeenCalled()
  })

  it.each(['switch teams', 'lose admin access'])(
    'discards previous and pending member usage when viewers %s',
    async (change) => {
      const switchTeams = change === 'switch teams'
      const frames: string[] = []
      const show = (id: string, admin = true) =>
        render(
          'en',
          <Profiler id='members' onRender={() => frames.push(container.textContent!)}>
            <TeamMembers
              organization={{ ...designTeam, id }}
              currentUserEmail='ana@example.com'
              isAdminOrOwner={admin}
              actionsDisabled={false}
              onRemoveMember={vi.fn()}
              onCancelInvitation={vi.fn()}
            />
          </Profiler>
        )
      const individual = (currentPeriodCost?: number) =>
        Response.json({ usageScope: 'individual', data: [{ userId: 'user-1', currentPeriodCost }] })
      const pending = deferred<Response>()
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ usageScope: 'pooled', sharedCurrentPeriodCost: 31, data: [] })
        )
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(individual(switchTeams ? 7 : 0))
        .mockResolvedValueOnce(individual())
      vi.stubGlobal('fetch', fetch)

      await show('pool')
      expect(container.textContent).toContain('$31.00')
      expect(container.textContent).toContain('Shared pool')
      frames.length = 0
      await show('A')
      expect(fetch).toHaveBeenLastCalledWith('/api/organizations/A/members?include=usage')
      await show(switchTeams ? 'B' : 'A', switchTeams)
      if (switchTeams) {
        expect(fetch).toHaveBeenLastCalledWith('/api/organizations/B/members?include=usage')
      } else {
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(container.querySelector('.tabular-nums')).toBeNull()
        expect(container.textContent).toContain('ana@example.com')
      }
      await act(async () => pending.resolve(individual(42)))
      if (!switchTeams) await show('A')
      expect(container.textContent).toContain(switchTeams ? '$7.00' : '$0.00')
      expect(frames.join('')).not.toMatch(/\$(31|42)\.00/)
      await show('missing')
      expect(container.querySelector('.tabular-nums .font-medium')?.textContent).toBe('-')
    }
  )

  it.each(['owner', 'admin', 'member'])(
    'keeps the blocked team warning visible for %s and restricts portal access to owners',
    async (role) => {
      mocks.teams[0] = {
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
      expect(await tab('Billing')).toHaveTextContent('Payment required')
      expect(button('Manage team billing')).toBeUndefined()
      if (role !== 'owner') {
        if (role === 'admin') {
          await click('Team actions')
          expect(menuItem('Manage team billing')).toBeUndefined()
        } else expect(button('Team actions')).toBeUndefined()
        return
      }
      const returnUrl = window.location.href
      await teamAction('Manage team billing')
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
      await click('Team actions')
      expect(menuItem('Manage team billing')).toBeVisible()
    }
  )

  it.each(['en', 'es', 'zh'] as const)('opens the team portal in %s', async (locale) => {
    mocks.teams[0] = { ...designTeam, stripeCustomerId: 'cus_team' }
    mocks.billing = { organizationId: designTeam.id, billingEnabled: true }

    const request = mocks.portal.mockResolvedValue({ data: { url: '#billing-A' } })
    await render(locale, <TeamManagement />)
    const { manageBilling: portal, actions } =
      getClientMessages(locale).workspace.settingsModal.team
    const returnUrl = window.location.href
    await teamAction(portal, actions)
    expect(request).toHaveBeenCalledExactlyOnceWith({
      customerType: 'organization',
      referenceId: 'org-1',
      returnUrl,
      disableRedirect: true,
    })
    expect(window.location.hash).toBe('#billing-A')

    const pending = deferred<unknown>()
    request.mockClear().mockReturnValueOnce(pending.promise)
    await teamAction(portal, actions)
    expect(request).toHaveBeenCalledOnce()
    mocks.retainedDetail = mocks.teams[0]
    mocks.teams[0] = { ...mocks.teams[0], id: 'org-2', stripeCustomerId: null }
    await render(locale, <TeamManagement />)
    expect(container.textContent).not.toContain(portal)
    window.history.replaceState({}, '', '#team-B')
    await act(async () => pending.resolve({ data: { url: '#stale-A' } }))
    expect(window.location.hash).toBe('#team-B')
  })

  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent === label)
  const selector = () => container.querySelector('select')!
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
  const plus = () => container.querySelector<HTMLButtonElement>('[aria-label="Create team"]')
  const create = () => act(async () => plus()!.click())
  const submit = () => click('Create team')
  async function tab(label: string) {
    await click(label)
    const trigger = button(label)!
    expect(trigger).toHaveAttribute('aria-selected', 'true')
    const panel = document.getElementById(trigger.getAttribute('aria-controls')!)!
    expect(panel).toBeVisible()
    return panel
  }
  function menuItem(label: string) {
    const matches = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(
      (item) => item.textContent === label
    )
    expect(matches.length).toBeLessThanOrEqual(1)
    return matches[0]
  }
  async function teamAction(label: string, trigger = 'Team actions') {
    await click(trigger)
    await act(async () => menuItem(label).click())
  }
  const memberTeam = {
    ...designTeam,
    id: 'B',
    members: withRole('member'),
  }

  it.each([true, false])(
    'keeps all tabs for a team without a subscription (billing %s)',
    async (billingEnabled) => {
      mocks.teams = [{ ...designTeam, stripeCustomerId: billingEnabled ? null : 'cus_team' }]
      mocks.billingEnabled = billingEnabled
      mocks.billing = { organizationId: designTeam.id, billingEnabled }
      await render('en', <TeamManagement />)
      expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(
        ['Members', 'Workspaces', 'Billing']
      )
      expect(button('Members')).toHaveAttribute('aria-selected', 'true')
      expect(await tab('Members')).toHaveTextContent('Team members')
      expect(await tab('Workspaces')).toHaveTextContent('Workspace Billing')
      const billing = await tab('Billing')
      expect(billing).not.toHaveTextContent('Team members')
      expect(selector()).toBeVisible()
      expect(!!plus()).toBe(billingEnabled)
      await click('Team actions')
      expect(menuItem('Manage team billing')).toBeUndefined()
      expect(menuItem('Edit team profile')).toBeVisible()
    }
  )

  const presign = '/api/files/presigned?type=profile-pictures'
  const direct = 'https://storage.example/direct'
  const logoPath = (name: string) => `/api/files/serve/${name}?context=profile-pictures`
  const logo = () => container.querySelector('button[aria-label="Team logo"] img')
  function profileTransport(directUpload?: Promise<void>) {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = () => 'blob:preview'
        static revokeObjectURL = vi.fn()
      }
    )
    const put = vi.fn().mockResolvedValue(new Response())
    const discarded: string[] = []
    const read = fetch
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === presign) {
          const { fileName } = JSON.parse(String(init?.body))
          return Response.json(
            fileName === 'direct.png'
              ? {
                  directUploadSupported: true,
                  presignedUrl: direct,
                  storageProvider: 's3',
                  fileInfo: { path: logoPath(fileName) },
                  clientUploadAuthorization: fileName,
                }
              : { storageProvider: 'local' }
          )
        }
        if (url === direct) {
          await directUpload
          return new Response()
        }
        if (url === '/api/files/upload?type=profile-pictures') {
          const file = (init?.body as FormData).get('file') as File
          return Response.json({ path: logoPath(file.name), clientUploadAuthorization: file.name })
        }
        if (url === '/api/files/upload' && init?.method === 'DELETE') {
          discarded.push(JSON.parse(String(init.body)).clientUploadAuthorization)
          return new Response()
        }
        if (init?.method === 'PUT') return put(url, init)
        return read(url, init)
      })
    )
    return { put, discarded }
  }

  function upload(name: string, type = 'image/png') {
    const file = input('input[type=file]')
    Object.defineProperty(file, 'files', {
      configurable: true,
      value: [new File(['image'], name, { type })],
    })
    return act(async () => {
      file.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('uses the account layout and releases only superseded and abandoned team logos', async () => {
    const { discarded } = profileTransport()
    await render('en', <TeamManagement />)
    expect(logo()).toHaveAttribute('src', '/profile/avatar.png')
    expect(input('#orgName')).toHaveFocus()
    expect(logo()?.closest('.grid')).toHaveClass('grid-cols-1', 'gap-6', 'p-6')
    const fields = input('#orgName').closest('.grid')
    expect(fields).toHaveClass('items-end')
    expect(input('#orgSlug').closest('.grid')).toBe(fields)
    expect(input('#orgName')).toBeRequired()
    expect(input('#orgSlug')).toBeRequired()
    await upload('bad.txt', 'text/plain')
    expect(container.querySelector('[role=alert]')).toHaveTextContent('bad.txt')
    expect(fetch).not.toHaveBeenCalledWith(presign, expect.anything())
    await upload('local.png')
    expect(logo()).toHaveAttribute('src', logoPath('local.png'))
    await upload('direct.png')
    expect(fetch).toHaveBeenCalledWith(direct, expect.objectContaining({ method: 'PUT' }))
    expect(logo()).toHaveAttribute('src', logoPath('direct.png'))
    expect(discarded).toEqual(['local.png'])
    await render('en', null)
    expect(discarded).toEqual(['local.png', 'direct.png'])
  })

  it('releases a direct upload that finishes after the editor closes', async () => {
    const pending = deferred<void>()
    const { discarded } = profileTransport(pending.promise)
    await render('en', <TeamManagement />)
    await upload('direct.png')
    expect(logo()?.closest('button')).toHaveAttribute('aria-busy', 'true')
    await render('en', null)
    await act(async () => pending.resolve())
    expect(discarded).toEqual(['direct.png'])
  })

  async function editProfile(team = designTeam) {
    const transport = profileTransport()
    mocks.teams = [team, memberTeam]
    await render('en', <TeamManagement />)
    await teamAction('Edit team profile')
    return transport
  }

  it('lets admins save only the changed name and preserves the slug and logo', async () => {
    mocks.active = 'B'
    const { put, discarded } = await editProfile({
      ...designTeam,
      logo: logoPath('saved.png'),
      members: withRole('admin'),
    })
    expect(document.querySelector('[role=dialog]')).toBeNull()
    expect(selector()).toHaveValue('org-1')
    expect(plus()).toBeVisible()
    expect(logo()).toHaveAttribute('src', logoPath('saved.png'))
    await change(input('#orgName'), '  Renamed  ')
    await click('Save changes')
    expect(put).toHaveBeenCalledExactlyOnceWith(
      '/api/organizations/org-1',
      expect.objectContaining({ body: JSON.stringify({ name: 'Renamed' }) })
    )
    expect(mocks.checkSlug).not.toHaveBeenCalled()
    expect(mocks.setActive).not.toHaveBeenCalled()
    expect(discarded).toEqual([])
    await change(selector(), 'B')
    expect(button('Team actions')).toBeUndefined()
  })

  it('keeps an edit and its upload through refresh and native conflict, then retries', async () => {
    const { put, discarded } = await editProfile()
    await upload('logo.png')
    await change(input('#orgName'), 'New name')
    await change(input('#orgSlug'), 'new-slug')
    mocks.teams = [{ ...designTeam, name: 'Background' }]
    await render('en', <TeamManagement />)
    mocks.checkSlug.mockResolvedValue({ data: { status: true } })
    put.mockResolvedValueOnce(
      Response.json({ code: 'ORGANIZATION_SLUG_ALREADY_TAKEN' }, { status: 400 })
    )
    await click('Save changes')
    expect(mocks.checkSlug).toHaveBeenCalledExactlyOnceWith({ slug: 'new-slug' })
    expect(container.querySelector('[role=alert]')).toHaveTextContent(
      getClientMessages('en').workspace.settingsModal.team.errors.slugCollision
    )
    expect(input('#orgName')).toHaveValue('New name')
    expect(input('#orgSlug')).toHaveValue('new-slug')
    expect(logo()).toHaveAttribute('src', logoPath('logo.png'))
    await click('Save changes')
    expect(put).toHaveBeenCalledTimes(2)
    expect(put.mock.calls[1]).toEqual(put.mock.calls[0])
    expect(put.mock.calls[1][1].headers['x-profile-upload']).toBe('logo.png')
    expect(JSON.parse(put.mock.calls[1][1].body)).toEqual({
      name: 'New name',
      slug: 'new-slug',
      logo: logoPath('logo.png'),
    })
    expect(input('#orgSlug')).toBeNull()
    expect(discarded).toEqual([])
  })

  it.each(['success', 'refused', 'uncertain'])(
    'protects a submitted logo after leaving the editor (%s)',
    async (outcome) => {
      const { put, discarded } = await editProfile()
      const pending = deferred<void>()
      put.mockImplementationOnce(async () => {
        await pending.promise
        if (outcome === 'uncertain') throw new TypeError('Disconnected')
        return outcome === 'refused'
          ? Response.json({ code: 'FORBIDDEN' }, { status: 403 })
          : new Response()
      })
      await upload('pending.png')
      await click('Save changes')
      expect(put).toHaveBeenCalledExactlyOnceWith(
        '/api/organizations/org-1',
        expect.objectContaining({ body: JSON.stringify({ logo: logoPath('pending.png') }) })
      )
      expect(mocks.checkSlug).not.toHaveBeenCalled()
      if (outcome === 'uncertain') await render('en', null)
      else {
        await change(selector(), 'B')
        await change(selector(), 'org-1')
        await teamAction('Edit team profile')
        await change(input('#orgName'), 'Fresh draft')
      }
      expect(discarded).toEqual([])
      await act(async () => pending.resolve())
      expect(discarded).toEqual(outcome === 'refused' ? ['pending.png'] : [])
      if (outcome !== 'uncertain') expect(input('#orgName')).toHaveValue('Fresh draft')
    }
  )

  it.each(['cancel', 'demote', 'switch'])('abandons a pending edit check on %s', async (reason) => {
    const { put, discarded } = await editProfile()
    const pending = deferred<unknown>()
    mocks.checkSlug.mockReturnValueOnce(pending.promise)
    await upload('draft.png')
    await change(input('#orgSlug'), 'different')
    await click('Save changes')
    expect(mocks.checkSlug).toHaveBeenCalledExactlyOnceWith({ slug: 'different' })
    if (reason === 'cancel') await click('Cancel')
    else if (reason === 'switch') await change(selector(), 'B')
    else {
      mocks.teams[0] = { ...memberTeam, id: designTeam.id }
      await render('en', <TeamManagement />)
    }
    await act(async () => pending.resolve({ data: { status: true } }))
    expect(put).not.toHaveBeenCalled()
    expect(discarded).toEqual(['draft.png'])
    expect(input('#orgSlug')).toBeNull()
    expect(button('Members')).toBeVisible()
  })

  it('selects inactive and ordinary memberships by ID and retires removed selections', async () => {
    mocks.teams = [designTeam, memberTeam]
    mocks.active = 'B'
    await render('en', <TeamManagement />)
    expect(selector()).toHaveAccessibleName('Select team')
    expect(selector()).toHaveValue('org-1')
    expect([...selector().options].map((option) => option.text)).toEqual([
      'Design team · org-1',
      'Design team · B',
    ])
    expect(button('Invite unavailable')).toBeDisabled()
    await change(selector(), 'B')
    expect(button('Invite unavailable')).toBeUndefined()
    expect(useOrganizationBilling).toHaveBeenLastCalledWith('B')
    await click('Leave organization')
    expect(document.querySelector('[role="dialog"]')).toHaveTextContent('Leave Organization')
    mocks.teams = [designTeam]
    await render('en', <TeamManagement />)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(selector()).toHaveValue('org-1')
    mocks.teams = []
    await render('en', <TeamManagement />)
    expect(selector()).toBeNull()
    expect(input('#orgSlug')).toHaveValue('')
    expect(mocks.setActive).not.toHaveBeenCalled()
  })

  it('checks the current slug only and keeps both drafts through native collisions', async () => {
    const { discarded } = profileTransport()
    mocks.teams = [designTeam]
    await render('en', <TeamManagement />)
    await create()
    expect(plus()).toBeVisible()
    expect(selector()).toBeEnabled()
    const name = input('#orgName')
    const slug = input('#orgSlug')
    const { errors } = getClientMessages('en').workspace.settingsModal.team
    await change(name, '  ')
    await change(slug, 'team')
    await submit()
    expect(container).toHaveTextContent(errors.nameRequired)
    await change(name, ' Another ')
    expect(slug).toHaveValue('team')
    await change(slug, 'bad slug')
    await submit()
    expect(container).toHaveTextContent(errors.invalidSlug)
    expect(mocks.checkSlug).not.toHaveBeenCalled()

    const pending = deferred<unknown>()
    mocks.checkSlug.mockReturnValueOnce(pending.promise)
    await change(slug, ' new-team ')
    await submit()
    await click('Creating…')
    expect(mocks.checkSlug).toHaveBeenCalledExactlyOnceWith({ slug: 'new-team' })
    await change(slug, 'temporary')
    await change(slug, ' new-team ')
    const available = { data: { status: true } }
    await act(async () => pending.resolve(available))
    mocks.checkSlug.mockResolvedValueOnce({ error: { code: 'ORGANIZATION_SLUG_ALREADY_TAKEN' } })
    await submit()
    expect(container).toHaveTextContent(errors.slugTaken)
    mocks.checkSlug.mockRejectedValueOnce(new Error('offline'))
    await submit()
    expect(container).toHaveTextContent(errors.slugCheckFailed)
    expect(mocks.create).not.toHaveBeenCalled()
    mocks.checkSlug.mockResolvedValue(available)
    await upload('create.png')
    mocks.create.mockResolvedValueOnce({ error: { code: 'ORGANIZATION_ALREADY_EXISTS' } })
    await submit()
    expect(container).toHaveTextContent(errors.slugCollision)
    expect(name).toHaveValue(' Another ')
    expect(slug).toHaveValue(' new-team ')
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({
      name: 'Another',
      slug: 'new-team',
      keepCurrentActiveOrganization: true,
      logo: logoPath('create.png'),
      fetchOptions: { headers: { 'x-profile-upload': 'create.png' } },
    })
    expect(logo()).toHaveAttribute('src', logoPath('create.png'))
    expect(mocks.setActive).not.toHaveBeenCalled()
    expect(discarded).toEqual([])
    await click('Cancel')
    expect(discarded).toEqual(['create.png'])
  })

  it.each([false, true])('retains team 101 on refresh (left form %s)', async (left) => {
    mocks.teams = [designTeam, memberTeam]
    for (let i = 2; i < 100; i++) mocks.teams.push({ ...memberTeam, id: `team-${i}` })
    const { discarded } = profileTransport()
    const pending = deferred<unknown>()
    const refresh = deferred<unknown>()
    mocks.list.mockReturnValueOnce(refresh.promise)
    mocks.checkSlug.mockResolvedValue({ data: { status: true } })
    mocks.create.mockReturnValueOnce(pending.promise)
    await render('en', <TeamManagement />)
    await create()
    await change(input('#orgSlug'), 'new-team')
    await upload('created.png')
    await submit()
    expect(input('#orgSlug')).toBeDisabled()
    expect(mocks.create).toHaveBeenCalledOnce()
    if (left) await change(selector(), 'B')
    const team = { ...designTeam, id: 'new', slug: 'new-team' }
    mocks.teams = [...mocks.teams, { ...team, name: 'Refreshed' }]
    await act(async () => pending.resolve({ data: team }))
    expect(mocks.list).toHaveBeenCalledOnce()
    expect(selector()).toHaveValue(left ? 'B' : 'new')
    if (left) await change(selector(), 'org-1')
    await act(async () => refresh.resolve(navigation()))
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    expect(discarded).toEqual([])
    expect(selector().options).toHaveLength(101)
    expect(selector().options[100].text).toBe('Refreshed')
    expect(selector()).toHaveValue(left ? 'org-1' : 'new')
    expect(mocks.setActive).not.toHaveBeenCalled()
  })

  it('isolates drafts, pending actions and invitation feedback across A → B → A', async () => {
    mocks.teams = [designTeam, memberTeam]
    mocks.billingEnabled = false
    mocks.billing = { organizationId: designTeam.id, billingEnabled: false }
    const old = deferred<void>()
    const current = deferred<void>()
    mocks.mutate.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    await render('en', <TeamManagement />)
    expect(plus()).toBeNull()
    const email = () => input('[placeholder="Enter email address"]')
    expect(container).not.toHaveTextContent('billed seat')
    await change(email(), 'first@example.com')
    await tab('Billing')
    await tab('Members')
    expect(email()).toHaveValue('first@example.com')
    await click('Invite')
    expect(mocks.mutate.mock.calls[0][0]).toMatchObject({
      orgId: 'org-1',
      email: 'first@example.com',
    })
    await change(selector(), 'B')
    expect(email()).toBeNull()
    await change(selector(), 'org-1')
    expect(email()).toHaveValue('')
    await change(email(), 'next@example.com')
    await click('Invite')
    await act(async () => old.resolve())
    expect(email()).toHaveValue('next@example.com')
    expect(email()).toBeDisabled()
    expect(container).not.toHaveTextContent('Invitation sent.')
    vi.useFakeTimers()
    await act(async () => current.resolve())
    expect(container).toHaveTextContent('Invitation sent.')
    await change(selector(), 'B')
    await change(selector(), 'org-1')
    expect(container).not.toHaveTextContent('Invitation sent.')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(email()).toBeEnabled()
  })

  it.each(['close', 'reselect'])('discards a pending portal redirect after %s', async (action) => {
    mocks.teams = [{ ...designTeam, stripeCustomerId: 'cus_team' }, memberTeam]
    mocks.billing = { organizationId: designTeam.id, billingEnabled: true }
    const pending = deferred<unknown>()
    mocks.portal.mockReturnValueOnce(pending.promise)
    await render('en', <TeamManagementSettings isActive />)
    await teamAction('Manage team billing')
    expect(mocks.portal).toHaveBeenCalledOnce()
    if (action === 'close') {
      await render('en', <TeamManagementSettings isActive={false} />)
    } else {
      await change(selector(), 'B')
      await change(selector(), designTeam.id)
      await click('Team actions')
      expect(menuItem('Manage team billing')).toBeVisible()
    }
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
      mocks.teams = [designTeam]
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
      const billing = await tab(getClientMessages(locale).workspace.settingsModal.team.tabs.billing)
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
    mocks.teams = [
      {
        ...designTeam,
        invitations: [{ id: 'pending', email: 'pat@example.com', status: 'pending' }],
      },
    ]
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
    const billing = await tab('Billing')
    expect(billing).toHaveTextContent('1 seat')
    expect(button('Remove Seat')).toBeUndefined()
    expect(button('Add Seat')).toBeUndefined()
  })

  it('keeps a private team plan pending across tabs, then shows the purchase error', async () => {
    mocks.teams = [designTeam]
    mocks.billing = { organizationId: designTeam.id, billingEnabled: true }
    mocks.privateTiers = [
      {
        ...EMPTY_BILLING_TIER_SUMMARY,
        id: 'private',
        displayName: 'Private team',
        ownerType: 'organization',
        description: '',
        isDefault: false,
      },
    ]
    const pending = deferred<void>()
    mocks.mutate.mockImplementationOnce(async () => {
      await pending.promise
      throw new Error('Purchase refused')
    })
    await render('en', <TeamManagement />)
    const billing = await tab('Billing')
    expect(billing.querySelector('article h3')).toHaveTextContent('Private team')
    const buy = billing.querySelector<HTMLButtonElement>('article button')!
    await act(async () => buy.click())
    await tab('Members')
    await tab('Billing')
    expect(buy).toBeDisabled()
    await act(async () => pending.resolve())
    expect(buy).toBeEnabled()
    expect(buy).toHaveTextContent(
      getClientMessages('en').workspace.settingsModal.subscription.planCard.error
    )
    expect(billing.querySelector('[role=alert]')).toHaveTextContent('Purchase refused')
  })

  describe('purchase lifetime', () => {
    const billing = organizationKeys.billing(designTeam.id)
    let pending: ReturnType<typeof deferred<string>>
    let stop: () => void
    const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

    beforeEach(async () => {
      const upgrade = await vi.importActual<typeof import('@/lib/subscription/upgrade')>(
        '@/lib/subscription/upgrade'
      )
      const queries = await vi.importActual<typeof import('@/hooks/queries/organization')>(
        '@/hooks/queries/organization'
      )
      vi.mocked(useSubscriptionUpgrade).mockImplementation(upgrade.useSubscriptionUpgrade)
      vi.mocked(useOrganization).mockImplementation(queries.useOrganization)
      mocks.teams = [designTeam, memberTeam]
      mocks.billing = {
        organizationId: designTeam.id,
        billingEnabled: true,
        subscriptionTier: { ...plan, id: 'current', hasStripeMonthlyPriceId: true },
      }
      mocks.publicTiers = [plan]
      mocks.detail.mockImplementation(async ({ query }) => ({
        data: mocks.teams.find((team) => team.id === query.organizationId),
      }))
      mocks.upgrade.mockResolvedValue({ data: { url: '#checkout' } })
      const read = fetch
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
        url === '/api/organizations'
          ? Response.json({ organizations: [{ id: designTeam.id, role: 'owner' }] })
          : read(url, init)
      )
      queryClient.setQueryDefaults(organizationKeys.lists(), { retry: false })
      for (const team of mocks.teams) {
        queryClient.setQueryData(organizationKeys.detail(team.id), team)
      }
      pending = deferred<string>()
      queryClient.setQueryData(billing, 'old')
      const observer = new QueryObserver(queryClient, {
        queryKey: billing,
        queryFn: () => pending.promise,
        staleTime: Number.POSITIVE_INFINITY,
      })
      stop = observer.subscribe(() => {})
      await render('en', <TeamManagementSettings isActive />)
      await tab('Billing')
    })

    afterEach(() => {
      stop()
      vi.mocked(useOrganization).mockReset()
      vi.mocked(useSubscriptionUpgrade).mockReset()
    })

    it.each([
      ['list', 'stay'],
      ['detail', 'stay'],
      ['list', 'recover'],
      ['detail', 'recover'],
      ['list', 'close'],
      ['detail', 'switch'],
      ['detail', 'reselect'],
      ['list', 'removed'],
    ])('handles %s refresh failure then %s', async (failed, action) => {
      const list = failed === 'list'
      const queryKey: QueryKey = list
        ? organizationKeys.lists()
        : organizationKeys.detail(designTeam.id)
      const read = list ? mocks.list : mocks.detail
      read.mockRejectedValueOnce(new Error('Temporary refresh error'))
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
      } else if (action === 'switch' || action === 'reselect') {
        await change(selector(), 'B')
        if (action === 'reselect') await change(selector(), designTeam.id)
      } else if (action !== 'stay') {
        if (action === 'removed') mocks.teams = [memberTeam]
        await act(async () => queryClient.refetchQueries({ queryKey, exact: true }))
      }
      await flush()
      if (['recover', 'reselect', 'close'].includes(action)) await tab('Billing')
      if (['recover', 'reselect', 'close'].includes(action))
        expect(button('Change to Design plan')).toBeEnabled()
      await act(async () => pending.resolve('fresh'))
      await flush()
      expect(queryClient.getQueryData(billing)).toBe('fresh')
      const current = action === 'stay' || action === 'recover'
      expect(window.location.hash).toBe(current ? '#checkout' : '')
      if (action === 'removed' || action === 'switch') expect(selector()).toHaveValue('B')
      if (action !== 'stay') expect(container.querySelector('[role="alert"]')).toBeNull()
      expect(mocks.setActive).not.toHaveBeenCalled()
    })

    it.each(['success', 'error'])('isolates late %s during a new plan change', async (outcome) => {
      const old = deferred<unknown>()
      const current = deferred<unknown>()
      mocks.upgrade.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
      await click('Change to Design plan')
      await change(selector(), 'B')
      await change(selector(), designTeam.id)
      await tab('Billing')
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
      expect(selector()).toBeNull()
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

    mocks.checkSlug.mockReturnValueOnce(deferred<unknown>().promise)
    await change(input('#orgSlug'), 'create-team')
    const team = getClientMessages(locale).workspace.settingsModal.team
    expect(input('#orgName')).toHaveAccessibleName(team.teamName)
    expect(input('#orgSlug')).toHaveAccessibleName(team.teamSlug)
    expect(container.querySelector('img')).toHaveAccessibleName(team.logo)
    await click(team.createTeam)
    expect(container.querySelector('button[aria-busy="true"]')).toHaveTextContent(creating)
  })
})
