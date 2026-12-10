/** @vitest-environment jsdom */

import { act, type ReactNode } from 'react'
import { stripeClient } from '@better-auth/stripe/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createAuthClient } from 'better-auth/react'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PRIVATE_TIER_ACCESS_ERROR_CODES } from '@/lib/billing/private-tier-access-contract'
import { EMPTY_BILLING_TIER_SUMMARY } from '@/lib/billing/tier-summary'
import {
  generalSettingsKeys,
  setTelemetryEnabled,
  useGeneralSettings,
} from '@/hooks/queries/general-settings'
import { getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { useGeneralStore } from '@/stores/settings/general/store'
import { Subscription } from './subscription'

const mocks = vi.hoisted(() => ({
  organizationBilling: null as Record<string, unknown> | null,
  organizationBillingError: false,
  organizationBillingId: '',
  organizationBillingPlaceholder: false,
  handleUpgrade: vi.fn(),
  nativeUpgrade: vi.fn(),
  useNativeUpgrade: false,
  personalBilling: null as Record<string, unknown> | null,
  privateTiers: [] as Array<Record<string, unknown>>,
  privateTierAccessError: null as Error | null,
  publicTiers: [] as Array<Record<string, unknown>>,
  workspaceId: 'workspace-1',
  userId: 'user-1',
  workspaceSettings: null as Record<string, unknown> | null,
}))

vi.mock('next/navigation', () => ({
  useParams: () => ({ workspaceId: mocks.workspaceId }),
}))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: { user: { id: mocks.userId, email: 'user@example.com' } } }),
  useSubscription: () => ({ upgrade: mocks.nativeUpgrade }),
}))
vi.mock('@/lib/theme-sync', () => ({ syncThemeToNextThemes: vi.fn() }))

vi.mock('@/lib/subscription/upgrade', async (original) => {
  const actual = await original<typeof import('@/lib/subscription/upgrade')>()
  return {
    useSubscriptionUpgrade: () =>
      mocks.useNativeUpgrade
        ? actual.useSubscriptionUpgrade()
        : { handleUpgrade: mocks.handleUpgrade },
  }
})

vi.mock('@/hooks/queries/subscription', () => ({
  useSubscriptionData: () => ({
    data: mocks.personalBilling,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useUsageLimitData: () => ({ data: null, isLoading: false, refetch: vi.fn() }),
}))

vi.mock('@/hooks/queries/workspace', () => ({
  useWorkspaceSettings: () => ({
    data: mocks.workspaceSettings,
    isLoading: false,
    isError: false,
  }),
  workspaceMutationOptions: { updateSettings: vi.fn() },
}))

vi.mock('@/hooks/queries/organization', () => ({
  useOrganizationBilling: (id: string) => {
    mocks.organizationBillingId = id
    return {
      data: mocks.organizationBilling,
      isLoading: false,
      isError: mocks.organizationBillingError,
      isPlaceholderData: mocks.organizationBillingPlaceholder,
    }
  },
  useOrganizations: () => ({ data: { activeOrganization: null }, isLoading: false }),
  organizationMutationOptions: { assignWorkspace: vi.fn() },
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

vi.mock('./components', async () => {
  const { PlanCard } = await import('./components/plan-card/plan-card')
  return {
    PlanCard: (props: Parameters<typeof PlanCard>[0]) =>
      mocks.useNativeUpgrade ? (
        <PlanCard {...props} />
      ) : (
        <button
          type='button'
          data-testid='plan-card'
          data-price={props.price}
          onClick={props.onButtonClick}
        >
          {`${props.name}:${props.buttonText}`}
        </button>
      ),
    UsageLimit: () => null,
    WorkspaceBillingOwnerEditor: () => <div data-testid='billing-owner-editor' />,
  }
})

vi.mock('../shared/usage-header', async (original) => {
  const { UsageHeader } = await original<typeof import('../shared/usage-header')>()
  return {
    UsageHeader: (props: Parameters<typeof UsageHeader>[0]) =>
      mocks.useNativeUpgrade ? <UsageHeader {...props} /> : <h1>{props.title}</h1>,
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
    ...overrides,
  }
}

function personalPayload() {
  return {
    data: {
      isPaid: true,
      status: 'active',
      seats: null,
      stripeSubscriptionId: 'sub-personal',
      periodEnd: null,
      tier: tier('tier-personal', 'Personal Pro', 'user'),
      usage: {
        current: 2,
        limit: 20,
        percentUsed: 10,
        isWarning: false,
        isExceeded: false,
        billingPeriodStart: null,
        billingPeriodEnd: null,
        lastPeriodCost: 0,
      },
    },
  }
}

function organizationPayload() {
  return {
    organizationId: 'org-billing',
    subscriptionTier: tier('tier-org', 'Organization Pro', 'organization', {
      usageScope: 'pooled',
      seatMode: 'adjustable',
      seatCount: 3,
    }),
    subscriptionStatus: 'active',
    totalSeats: 3,
    totalCurrentUsage: 10,
    totalUsageLimit: 100,
    minimumUsageLimit: 100,
    warningThresholdPercent: 80,
    billingPeriodEnd: null,
    billingBlocked: false,
    userRole: 'admin',
  }
}

function catalogTier(
  id: string,
  displayName: string,
  ownerType: 'user' | 'organization',
  displayOrder: number
) {
  return {
    id,
    displayName,
    description: '',
    ownerType,
    usageScope: ownerType === 'organization' ? 'pooled' : 'individual',
    seatMode: ownerType === 'organization' ? 'adjustable' : 'fixed',
    displayOrder,
    monthlyPriceUsd: 12.5,
    yearlyPriceUsd: null,
    seatCount: ownerType === 'organization' ? 2 : null,
    seatMaximum: null,
    canEditUsageLimit: false,
    pricingFeatures: [],
    isDefault: false,
  }
}

function workspaceBillingOwner(
  billingOwner: { type: 'user'; userId: string } | { type: 'organization'; organizationId: string }
) {
  return {
    settings: {
      workspace: {
        id: 'workspace-1',
        ownerId: 'user-1',
        permissions: 'admin',
        billingOwner,
      },
    },
    permissions: { users: [], currentUserPermission: 'admin' },
  }
}

describe('Subscription billing subject', () => {
  let container: HTMLDivElement
  let queryClient: QueryClient
  let root: Root

  beforeEach(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    mocks.organizationBilling = organizationPayload()
    mocks.organizationBillingError = false
    mocks.organizationBillingId = ''
    mocks.organizationBillingPlaceholder = false
    mocks.personalBilling = personalPayload()
    mocks.handleUpgrade.mockReset()
    mocks.useNativeUpgrade = false
    mocks.nativeUpgrade.mockReset()
    mocks.privateTiers = []
    mocks.privateTierAccessError = null
    mocks.publicTiers = []
    mocks.userId = 'user-1'
    mocks.workspaceSettings = workspaceBillingOwner({ type: 'user', userId: 'user-1' })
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

  it.each([false, true])(
    'N8 real badge/card/hook opens native Checkout with saved method=%s',
    async (hasPaymentMethodOnFile) => {
      const current = tier('tier-payg', 'PAYG', 'user', {
        isDefault: true,
        monthlyPriceUsd: 0,
        seatMode: 'fixed',
        usageScope: 'individual',
      })
      mocks.publicTiers = [current]
      mocks.personalBilling = {
        data: {
          ...personalPayload().data,
          isPaid: false,
          tier: current,
          stripeSubscriptionId: null,
          hasPaymentMethodOnFile,
        },
      }
      mocks.useNativeUpgrade = true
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
        expect(action.matches(':disabled')).toBe(false)
        await act(async () => {
          action.click()
          await vi.waitFor(() => expect(mocks.nativeUpgrade).toHaveBeenCalledTimes(index + 1))
          await mocks.nativeUpgrade.mock.results[index].value
        })
      }
      expect(mocks.nativeUpgrade).toHaveBeenCalledTimes(2)
      expect(window.location.hash).toBe('#payg')
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(([url]) => String(url).includes('/api/billing/payg/activate'))
      ).toBe(false)
      expect(
        vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/api/billing/portal'))
      ).toBe(false)
    }
  )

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

  it.each([
    { type: 'user', userId: 'user-1' },
    { type: 'user', userId: 'another-user' },
    { type: 'organization', organizationId: 'org-billing' },
  ] as const)(
    'keeps personal subscriptions independent of workspace payer $type',
    (billingOwner) => {
      mocks.workspaceSettings = workspaceBillingOwner(billingOwner)
      render()
      expect(container.textContent).toContain('Personal Pro')
      expect(container.textContent).not.toContain('Organization Pro')
      expect(mocks.organizationBillingId).toBe('')
      expect(container.querySelector('[data-testid="billing-owner-editor"]')).toBeNull()
      expect(container.querySelector('#private-tier-access-code')).not.toBeNull()
    }
  )

  it('offers only personal public and private tiers even while viewing a team workspace', async () => {
    mocks.workspaceSettings = workspaceBillingOwner({
      type: 'organization',
      organizationId: 'org-billing',
    })
    mocks.publicTiers = [
      catalogTier('personal', 'Personal Public', 'user', 0),
      catalogTier('team', 'Team Public', 'organization', 1),
    ]
    mocks.privateTiers = [
      catalogTier('private-personal', 'Personal Private', 'user', 2),
      catalogTier('private-team', 'Team Private', 'organization', 3),
    ]
    render()
    expect(container.textContent).toContain('Personal Public')
    expect(container.textContent).toContain('Personal Private')
    expect(container.textContent).not.toContain('Team Public')
    expect(container.textContent).not.toContain('Team Private')
    const button = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Personal Private')
    )!
    await act(async () => button.click())
    expect(mocks.handleUpgrade).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'private-personal', ownerType: 'user' })
    )
  })

  it('renders private access errors through locale copy', () => {
    mocks.privateTierAccessError = new Error(PRIVATE_TIER_ACCESS_ERROR_CODES.loadFailed)

    render('es')

    expect(container.textContent).toContain('No se pudo cargar su acceso a niveles privados.')
  })
})
