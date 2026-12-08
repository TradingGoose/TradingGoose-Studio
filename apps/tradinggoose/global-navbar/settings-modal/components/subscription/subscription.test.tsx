/** @vitest-environment jsdom */

import { act, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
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
}))
vi.mock('@/lib/theme-sync', () => ({ syncThemeToNextThemes: vi.fn() }))

vi.mock('@/lib/subscription/upgrade', () => ({
  useSubscriptionUpgrade: () => ({ handleUpgrade: mocks.handleUpgrade }),
}))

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

vi.mock('./components', () => ({
  PlanCard: ({
    name,
    price,
    buttonText,
    onButtonClick,
  }: {
    name: string
    price: string
    buttonText: string
    onButtonClick: () => void
  }) => (
    <button type='button' data-testid='plan-card' data-price={price} onClick={onButtonClick}>
      {`${name}:${buttonText}`}
    </button>
  ),
  UsageLimit: () => null,
  WorkspaceBillingOwnerEditor: () => <div data-testid='billing-owner-editor' />,
}))

vi.mock('../shared/usage-header', () => ({
  UsageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}))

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

  it('uses the exact workspace billing organization while keeping redemption user-scoped', () => {
    mocks.workspaceSettings = workspaceBillingOwner({
      type: 'organization',
      organizationId: 'org-billing',
    })

    render()

    expect(mocks.organizationBillingId).toBe('org-billing')
    expect(container.textContent).toContain('Organization Pro')
    expect(container.textContent).not.toContain('Personal Pro')
    expect(container.querySelector('#private-tier-access-code')).not.toBeNull()
  })

  it('uses personal billing when the workspace billing owner is the session user', () => {
    render()

    expect(container.textContent).toContain('Personal Pro')
    expect(container.textContent).not.toContain('Organization Pro')
    expect(container.querySelector('#private-tier-access-code')).not.toBeNull()
  })

  it('does not render keep-previous billing data while the organization owner changes', () => {
    mocks.workspaceSettings = workspaceBillingOwner({
      type: 'organization',
      organizationId: 'org-billing',
    })
    mocks.organizationBilling = {
      ...organizationPayload(),
      organizationId: 'org-previous',
      subscriptionTier: tier('tier-previous', 'Previous Organization', 'organization'),
    }
    mocks.organizationBillingPlaceholder = true

    render()

    expect(container.textContent).not.toContain('Previous Organization')
    expect(container.textContent).not.toContain('Personal Pro')
  })

  it('does not substitute viewer billing when another user owns billing', () => {
    mocks.workspaceSettings = workspaceBillingOwner({ type: 'user', userId: 'user-2' })

    render()

    expect(container.textContent).toContain(
      "This workspace's billing is managed by another workspace administrator."
    )
    expect(container.textContent).not.toContain('Personal Pro')
    expect(container.querySelector('[data-testid="billing-owner-editor"]')).not.toBeNull()
  })

  it('keeps an inaccessible organization workspace open in repair-only mode', () => {
    mocks.workspaceSettings = workspaceBillingOwner({
      type: 'organization',
      organizationId: 'org-billing',
    })
    mocks.organizationBilling = null
    mocks.organizationBillingError = true
    const onOpenChange = render()

    expect(container.textContent).toContain('You cannot access this billing organization.')
    expect(container.querySelector('[data-testid="billing-owner-editor"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Personal Pro')
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('offers public and granted-private organization tiers to an unsubscribed organization owner', async () => {
    mocks.workspaceSettings = workspaceBillingOwner({
      type: 'organization',
      organizationId: 'org-billing',
    })
    mocks.organizationBilling = {
      organizationId: 'org-billing',
      billingEnabled: true,
      subscriptionTier: null,
      subscriptionStatus: null,
      usedSeats: 3,
      userRole: 'owner',
    }
    mocks.publicTiers = [
      catalogTier('tier-personal-public', 'Personal Public', 'user', 0),
      {
        ...catalogTier('tier-org-public', 'Organization Public', 'organization', 1),
        seatMode: 'fixed',
      },
    ]
    mocks.privateTiers = [
      {
        ...catalogTier('tier-org-private', 'Organization Private', 'organization', 2),
        seatMaximum: 8,
      },
    ]

    render()

    expect(container.textContent).toContain('Organization Public:Change to Organization Public')
    expect(container.textContent).toContain('Organization Private:Change to Organization Private')
    expect(container.textContent).not.toContain('Personal Public')
    expect(container.querySelector('#private-tier-access-code')).not.toBeNull()

    const privatePlan = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Organization Private')
    )
    expect(privatePlan).toHaveAttribute('data-price', '$12.50')
    await act(async () => privatePlan?.click())
    expect(mocks.handleUpgrade).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="dialog"]')!
    const seats = dialog.querySelector('input')!
    expect(seats).toHaveValue(3)
    expect(seats).toHaveAttribute('max', '8')
    expect(dialog).toHaveTextContent('Choose between 3 and 8 seats')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(seats, '7')
      seats.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const confirm = Array.from(dialog.querySelectorAll('button')).find(
      (button) => button.textContent === 'Set Up Team Subscription'
    )
    await act(async () => confirm?.click())
    expect(mocks.handleUpgrade).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tier-org-private', ownerType: 'organization' }),
      { organizationId: 'org-billing', seats: 7 }
    )
    const fixedPlan = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Organization Public')
    )
    await act(async () => fixedPlan?.click())
    expect(mocks.handleUpgrade).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'tier-org-public' }),
      { organizationId: 'org-billing', seats: undefined }
    )
  })

  it('renders private access errors through locale copy', () => {
    mocks.privateTierAccessError = new Error(PRIVATE_TIER_ACCESS_ERROR_CODES.loadFailed)

    render('es')

    expect(container.textContent).toContain('No se pudo cargar su acceso a niveles privados.')
  })
})
