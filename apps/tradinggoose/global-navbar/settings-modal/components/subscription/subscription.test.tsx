/** @vitest-environment jsdom */

import { act, type ReactNode } from 'react'
import { stripeClient } from '@better-auth/stripe/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createAuthClient } from 'better-auth/react'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidebarProvider } from '@/components/ui/sidebar'
import { toBillingTierDisplay } from '@/lib/billing/catalog'
import { PRIVATE_TIER_ACCESS_ERROR_CODES } from '@/lib/billing/private-tier-access-contract'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import { SidebarUsageIndicator } from '@/global-navbar/components/sidebar-nav'
import {
  generalSettingsKeys,
  setTelemetryEnabled,
  useGeneralSettings,
} from '@/hooks/queries/general-settings'
import { getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { useGeneralStore } from '@/stores/settings/general/store'
import { Subscription } from './subscription'

type DisplayTier = ReturnType<typeof toBillingTierDisplay> | ReturnType<typeof tier>

const mocks = vi.hoisted(() => ({
  nativeUpgrade: vi.fn(),
  portal: vi.fn(),
  workspace: null as Record<string, unknown> | null,
  personalBilling: null as Record<string, unknown> | null,
  privateTiers: [] as DisplayTier[],
  privateTierAccessError: null as Error | null,
  publicTiers: [] as DisplayTier[],
  userId: 'user-1',
}))

vi.mock('next/navigation', () => ({ useParams: () => ({ workspaceId: 'ws' }) }))
vi.mock('@/hooks/queries/workspace', () => ({
  useWorkspaceSettings: () => ({ data: { settings: { workspace: mocks.workspace } } }),
  workspaceMutationOptions: { updateSettings: () => ({}) },
}))
vi.mock('@/hooks/queries/organization', () => ({
  useOrganizations: () => ({ data: { activeOrganization: null } }),
  useOrganizationBilling: () => ({ data: { organizationId: 'team', userRole: 'admin' } }),
  organizationMutationOptions: {
    releaseWorkspace: () => ({}),
    assignWorkspace: () => ({}),
    updateUsageLimit: () => ({}),
  },
}))
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: { user: { id: mocks.userId, email: 'user@example.com' } } }),
  useSubscription: () => ({ upgrade: mocks.nativeUpgrade }),
  client: { subscription: { billingPortal: mocks.portal } },
}))
vi.mock('@/lib/theme-sync', () => ({ syncThemeToNextThemes: vi.fn() }))

vi.mock('@/hooks/queries/subscription', () => ({
  useSubscriptionData: () => ({
    data: mocks.personalBilling,
    isError: !mocks.personalBilling,
  }),
  useUsageLimitData: () => ({}),
  subscriptionMutationOptions: { updateUsageLimit: () => ({}) },
}))

vi.mock('@/hooks/queries/public-billing-catalog', () => ({
  usePublicBillingCatalog: () => ({
    data: {
      publicTiers: mocks.publicTiers,
      enterprisePlaceholder: null,
      enterpriseContactUrl: null,
    },
    isLoading: false,
  }),
}))

vi.mock('@/hooks/queries/private-tier-access', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/hooks/queries/private-tier-access')>()
  return {
    ...original,
    usePrivateTierAccessForm: () => ({
      accessCode: '',
      errorCode: mocks.privateTierAccessError
        ? (original.getPrivateTierAccessErrorCode(mocks.privateTierAccessError) ??
          PRIVATE_TIER_ACCESS_ERROR_CODES.loadFailed)
        : null,
      mutation: { isPending: false, isSuccess: false },
      onChange: vi.fn(),
      onSubmit: vi.fn(),
      query: {
        data: { privateTiers: mocks.privateTiers },
        isLoading: false,
      },
    }),
  }
})

function SettingsSync({ userId }: { userId: string }) {
  useGeneralSettings({ userId })
  return null
}

function tier(
  id: string,
  displayName: string,
  ownerType: 'user' | 'organization',
  overrides: Record<string, unknown> = {}
) {
  return {
    ...EMPTY_BILLING_TIER_SUMMARY,
    id,
    displayName,
    status: 'active',
    ownerType,
    isPublic: true,
    hasStripeMonthlyPriceId: true,
    monthlyPriceUsd: 12.5,
    usageScope: ownerType === 'organization' ? 'pooled' : 'individual',
    ...overrides,
  }
}

const personal = {
  billingBlocked: false,
  isPaid: true,
  status: 'active',
  stripeSubscriptionId: 'sub-personal',
  tier: tier('tier-personal', 'Personal Pro', 'user'),
  usage: { current: 2, limit: 20, percentUsed: 10 },
}

describe('Subscription billing subject', () => {
  let container: HTMLDivElement
  let queryClient: QueryClient
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    mocks.personalBilling = { data: personal }
    mocks.workspace = null
    mocks.nativeUpgrade.mockReset().mockResolvedValue({})
    mocks.privateTiers = []
    mocks.privateTierAccessError = null
    mocks.publicTiers = []
    mocks.userId = 'user-1'
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    queryClient.clear()
    container.remove()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    window.history.replaceState({}, '', '/')
  })

  function render(locale: LocaleCode = 'en', onOpenChange = vi.fn(), children?: ReactNode) {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)}>
            {children}
            <Subscription onOpenChange={onOpenChange} />
          </NextIntlClientProvider>
        </QueryClientProvider>
      )
    })
    return onOpenChange
  }

  function renderPaymentSurfaces(open = vi.fn()) {
    vi.stubGlobal('matchMedia', () => new EventTarget())
    render(
      'en',
      undefined,
      <SidebarProvider>
        <SidebarUsageIndicator onOpenSubscriptionSettings={open} />
      </SidebarProvider>
    )
    return open
  }

  async function resolvePayment(open: ReturnType<typeof vi.fn>) {
    const badge = [...container.querySelectorAll('div')].find(
      (element) => element.textContent === 'Resolve payment'
    )
    const sidebar = container.querySelector<HTMLElement>('[role="button"]')!
    expect(sidebar).toHaveTextContent('Resolve payment')
    expect(sidebar).toHaveTextContent('$20.00')
    for (const action of [sidebar.querySelector('button')!, badge!]) {
      mocks.portal.mockClear()
      await act(async () => action.click())
      expect(mocks.portal).toHaveBeenCalledExactlyOnceWith({
        customerType: 'user',
        returnUrl: window.location.href,
      })
    }
    expect(open).not.toHaveBeenCalled()
  }

  it.each(['current', 'private', 'archived'])('activates PAYG from a %s grant', async (grant) => {
    mocks.publicTiers = [
      toBillingTierDisplay({
        ...EMPTY_BILLING_TIER_SUMMARY,
        id: 'tier-payg',
        displayName: 'PAYG',
        description: '',
        isDefault: true,
        monthlyPriceUsd: '0',
        yearlyPriceUsd: null,
        stripeMonthlyPriceId: 'price_payg',
        stripeYearlyPriceId: null,
      }),
    ]
    mocks.personalBilling = {
      data: {
        ...personal,
        isPaid: false,
        tier: tier(grant === 'current' ? 'tier-payg' : 'former', 'PAYG', 'user', {
          monthlyPriceUsd: 0,
          status: grant === 'archived' ? 'archived' : 'active',
          isPublic: grant === 'current',
          hasStripeMonthlyPriceId: grant !== 'archived',
        }),
        stripeSubscriptionId: null,
      },
    }
    const client = createAuthClient({
      baseURL: window.location.origin,
      plugins: [stripeClient({ subscription: true })],
    })
    mocks.nativeUpgrade.mockImplementation((params) => client.subscription.upgrade(params))
    const originalFetch = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (!String(url).includes('/subscription/upgrade')) return originalFetch(url, init)
      expect(JSON.parse(String(init?.body))).toMatchObject({
        plan: 'tier-payg',
        referenceId: 'user-1',
        customerType: 'user',
      })
      return Response.json({ url: `${window.location.origin}/#payg`, redirect: true })
    })
    render()
    const actions = [...container.querySelectorAll<HTMLElement>('button, div')].filter(
      (element) =>
        element.textContent === 'Activate PAYG' &&
        (element.tagName === 'BUTTON' || element.childElementCount === 0)
    )
    expect(actions).toHaveLength(2)
    expect(actions.map((action) => action.tagName).sort()).toEqual(['BUTTON', 'DIV'])
    for (const [index, action] of actions.entries()) {
      window.history.replaceState({}, '', '/')
      expect(action.matches(':disabled')).toBe(false)
      await act(async () => {
        action.click()
        await vi.waitFor(() => expect(mocks.nativeUpgrade).toHaveBeenCalledTimes(index + 1))
        await mocks.nativeUpgrade.mock.results[index].value
      })
      expect(window.location.hash).toBe('#payg')
    }
    expect(mocks.nativeUpgrade).toHaveBeenCalledTimes(2)
  })

  it('does not offer activation on an editable default without a Price', () => {
    const current = tier('tier-default', 'Default', 'user', {
      isDefault: true,
      monthlyPriceUsd: 0,
      hasStripeMonthlyPriceId: false,
      canEditUsageLimit: true,
    })
    mocks.publicTiers = [current]
    const data = {
      ...personal,
      isPaid: false,
      tier: { ...current, id: 'former', hasStripeMonthlyPriceId: true },
    }
    mocks.personalBilling = { data: { ...data, stripeSubscriptionId: null } }
    render()
    expect(container.textContent).toContain('Default')
    expect(container.textContent).not.toContain('Activate PAYG')
  })
  it('keeps the subscribed PAYG plan when the catalog default changes', () => {
    mocks.publicTiers = [tier('new', 'New default', 'user', { isDefault: true })]
    mocks.personalBilling = {
      data: {
        ...personal,
        isPaid: false,
        tier: tier('former', 'Subscribed PAYG', 'user', { monthlyPriceUsd: 0, isPublic: false }),
      },
    }
    render()
    expect(container.textContent).toContain('Subscribed PAYG')
    expect(container.textContent).not.toContain('Activate PAYG')
  })
  it.each([false, true])(
    'prioritizes payment until refreshed billing clears the block on an active plan (paid tier %s)',
    async (isPaid) => {
      const active = {
        ...personal,
        isPaid,
        usage: { current: 20, limit: 20, percentUsed: 100, isExceeded: true },
        tier: tier('current', isPaid ? 'Pro' : 'PAYG', 'user', {
          isDefault: !isPaid,
          monthlyPriceUsd: isPaid ? 12.5 : 0,
          canEditUsageLimit: true,
        }),
      }
      mocks.personalBilling = { data: { ...active, billingBlocked: true } }
      mocks.portal.mockResolvedValue({})
      const open = renderPaymentSurfaces()
      expect(container.textContent).toContain('$20.00/$20.00')
      expect(container.textContent).not.toContain('Increase Limit')
      expect(container.textContent).not.toContain('Increase your limit')
      await resolvePayment(open)
      renderPaymentSurfaces(open)
      expect(container.textContent).toContain('Resolve payment')
      mocks.personalBilling = { data: active }
      renderPaymentSurfaces(open)
      await act(async () => container.querySelector<HTMLElement>('[role="button"]')!.click())
      expect(open).toHaveBeenCalledOnce()
      expect(container.textContent).not.toContain('Resolve payment')
      expect(container.textContent).toContain('Increase Limit')
      expect(container.textContent).toContain('Increase your limit')
    }
  )
  it('resolves a past-due personal plan through the native portal and surfaces its error', async () => {
    mocks.personalBilling = { data: { ...personal, status: 'past_due' } }
    const alert = vi.fn()
    vi.stubGlobal('alert', alert)
    mocks.portal.mockResolvedValue({ error: { message: 'Customer not found' } })
    await resolvePayment(renderPaymentSurfaces())
    expect(alert).toHaveBeenCalledWith('Customer not found')
    expect(container.textContent).toContain('$2.00')
  })

  it.each([
    { type: 'organization', organizationId: 'team' },
    { type: 'user', userId: 'other' },
  ])('keeps the $type payer editor on personal billing failure', (billingOwner) => {
    mocks.personalBilling = null
    mocks.workspace = { id: 'ws', permissions: 'admin', billingOwner }
    expect(render()).not.toHaveBeenCalled()
    expect(container.querySelector('#workspace-billing-owner')).toBeEnabled()
    expect(container.querySelector('#private-tier-access-code')).toBeNull()
    for (const change of [
      { id: 'other' },
      { permissions: 'write' },
      { billingOwner: { type: 'user', userId: 'user-1' } },
    ]) {
      mocks.workspace = { id: 'ws', permissions: 'admin', billingOwner, ...change }
      expect(render()).toHaveBeenCalledExactlyOnceWith(false)
      expect(container.querySelector('#workspace-billing-owner')).toBeNull()
    }
  })

  it('keeps billing notification changes independent of a saved telemetry opt-out', async () => {
    const userId = 'user-1'
    const queryKey = generalSettingsKeys.settings(userId)
    const settings = {
      theme: 'system',
      preferredLocale: 'en',
      billingUsageNotificationsEnabled: true,
      telemetryEnabled: true,
    }
    queryClient.setQueryData(queryKey, { ...settings })
    render('en', undefined, <SettingsSync userId={userId} />)

    const requests = vi.mocked(fetch)
    requests.mockImplementation(async (_input, init) => {
      if (init?.method === 'PATCH') Object.assign(settings, JSON.parse(String(init.body)))
      return Response.json({ data: settings })
    })
    await act(async () => {
      expect(await setTelemetryEnabled(queryClient, userId, false)).toBe(true)
    })

    const preferences: boolean[] = []
    const unsubscribe = useGeneralStore.subscribe((state) =>
      preferences.push(state.telemetryEnabled)
    )
    vi.stubGlobal('PointerEvent', MouseEvent)
    try {
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[role="switch"]')!.click()
        await vi.waitFor(() => expect(settings.billingUsageNotificationsEnabled).toBe(false))
      })
      const patches = requests.mock.calls.filter(([, init]) => init?.method === 'PATCH')
      expect(patches.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
        { telemetryEnabled: false },
        { billingUsageNotificationsEnabled: false },
      ])
      expect(queryClient.getQueryData(queryKey)).toMatchObject({
        telemetryEnabled: false,
        billingUsageNotificationsEnabled: false,
      })
      expect(useGeneralStore.getState().telemetryEnabled).toBe(false)
      expect(preferences).not.toContain(true)
    } finally {
      unsubscribe()
    }
  })

  it.each(['user-1', 'user-2'])(
    'rolls back a failed billing opt-in with %s active',
    async (active) => {
      let finish!: (response: Response) => void
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              finish = resolve
            })
        )
      )
      vi.stubGlobal('PointerEvent', MouseEvent)
      const key = generalSettingsKeys.settings('user-1')
      const settings = { theme: 'system', preferredLocale: 'en', telemetryEnabled: false }
      queryClient.setQueryData(key, { ...settings, billingUsageNotificationsEnabled: false })
      queryClient.setQueryData(generalSettingsKeys.settings('user-2'), {
        ...settings,
        billingUsageNotificationsEnabled: true,
      })
      render('en', undefined, <SettingsSync userId={mocks.userId} />)
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[role="switch"]')!.click()
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
      })
      expect(queryClient.getQueryData(key)).toMatchObject({
        billingUsageNotificationsEnabled: true,
      })
      mocks.userId = active
      render('en', undefined, <SettingsSync userId={active} />)
      await act(async () => finish(new Response(null, { status: 500 })))
      expect(queryClient.getQueryData(key)).toMatchObject({
        billingUsageNotificationsEnabled: false,
      })
      expect(useGeneralStore.getState().isBillingUsageNotificationsEnabled).toBe(
        active === 'user-2'
      )
    }
  )

  it('shows personal billing without workspace or team billing controls', () => {
    render()
    expect(container.textContent).toContain('Personal Pro')
    expect(container.textContent).not.toContain('Organization Pro')
    expect(container.querySelector('#private-tier-access-code')).not.toBeNull()
  })

  it.each(['month', 'year'])(
    'keeps the personal %s interval on both cards and the native change',
    async (billingInterval) => {
      const annual = billingInterval === 'year'
      const prices = { monthlyPriceUsd: 49, yearlyPriceUsd: 490 }
      mocks.personalBilling = {
        data: { ...personal, billingInterval, tier: { ...personal.tier, ...prices } },
      }
      mocks.publicTiers = [tier('next', 'Next tier', 'user', prices)]
      render()
      const cards = [...container.querySelectorAll('article')]
      expect(cards).toHaveLength(2)
      for (const card of cards) expect(card).toHaveTextContent(annual ? '$490.00/yr' : '$49.00/mo')
      await act(async () => cards[1].querySelector('button')!.click())
      expect(mocks.nativeUpgrade).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ plan: 'next', annual })
      )
    }
  )

  it.each([true, false])(
    'offers personal tiers with a configured annual Price (%s)',
    async (annual) => {
      mocks.publicTiers = [
        tier('personal', 'Personal Public', 'user'),
        tier('team', 'Team Public', 'organization', { displayOrder: 1 }),
      ]
      const privateTier = {
        ...EMPTY_BILLING_TIER_SUMMARY,
        id: 'private-personal',
        displayName: 'Personal Private',
        description: '',
        isDefault: false,
        displayOrder: 2,
        monthlyPriceUsd: null,
        yearlyPriceUsd: '120',
        stripeMonthlyPriceId: 'price_month',
        stripeYearlyPriceId: annual ? 'price_year' : null,
      }
      mocks.privateTiers = [
        toBillingTierDisplay(privateTier),
        tier('private-team', 'Team Private', 'organization', { displayOrder: 3, isPublic: false }),
      ]
      render()
      expect(container.textContent).toContain('Personal Public')
      expect(container.textContent).toContain('Personal Private')
      expect(container.textContent).not.toContain('Team Public')
      expect(container.textContent).not.toContain('Team Private')
      const card = [...container.querySelectorAll('article')].find((entry) =>
        entry.textContent?.includes('Personal Private')
      )!
      expect(card.textContent?.includes('/yr')).toBe(annual)
      expect(card).toHaveTextContent(annual ? '$120.00' : '$0.00')
      await act(async () => card.querySelector('button')!.click())
      expect(mocks.nativeUpgrade).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ plan: 'private-personal', customerType: 'user', annual })
      )
    }
  )

  it('renders private access errors through locale copy', () => {
    mocks.privateTierAccessError = new Error(PRIVATE_TIER_ACCESS_ERROR_CODES.loadFailed)

    render('es')

    expect(container.textContent).toContain('No se pudo cargar su acceso a niveles privados.')
  })
})
