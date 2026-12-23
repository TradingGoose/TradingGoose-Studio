/** @vitest-environment jsdom */

import { act, type ComponentProps } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidebarProvider } from '@/components/ui/sidebar'
import { getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { UserMenu } from './user-menu'

const mockPush = vi.fn()
const mockReplace = vi.fn()
const mockRefresh = vi.fn()
const mockReplaceLocaleDocument = vi.hoisted(() => vi.fn())
const queryClient = new QueryClient()
const userMenuCopy = getPublicCopy('en').workspace.userMenu
let mockSearchParams = ''

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({
    toString: () => mockSearchParams,
  }),
}))

vi.mock('@/i18n/navigation', () => ({
  usePathname: () => '/workspace/ws-1/dashboard',
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  replaceLocaleDocument: mockReplaceLocaleDocument,
}))

const portal = vi.hoisted(() => vi.fn().mockResolvedValue({}))
vi.mock('@/lib/auth-client', () => ({
  client: { subscription: { billingPortal: portal } },
  signOut: vi.fn(),
}))

vi.mock('@/lib/environment', () => ({
  isHosted: false,
}))

vi.mock('@/stores', () => ({
  clearUserData: vi.fn(),
}))

vi.mock('@/global-navbar/settings-modal/components/help/help-modal', () => ({
  HelpModal: () => null,
}))

async function openMenu(button: HTMLButtonElement) {
  button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
  button.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flush()
}

const languageButton = (language: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label$=": ${language}"]`)!

describe('UserMenu language selector', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('matchMedia', () => new EventTarget())
    mockSearchParams = ''
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
    vi.unstubAllGlobals()
  })

  async function renderMenu(
    locale: LocaleCode,
    options: Partial<ComponentProps<typeof UserMenu>> = {}
  ) {
    const menu = (
      <UserMenu
        userName='Ada Lovelace'
        userEmail='ada@example.com'
        userId='user-1'
        onOpenSettings={vi.fn()}
        billingEnabled={false}
        canConfigureSso={false}
        canOpenTeamSettings={false}
        {...options}
      />
    )
    await act(async () => {
      root.render(
        <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)}>
          <QueryClientProvider client={queryClient}>
            {options.sidebarTrigger ? <SidebarProvider>{menu}</SidebarProvider> : menu}
          </QueryClientProvider>
        </NextIntlClientProvider>
      )
      await flush()
    })
    return container.querySelector<HTMLButtonElement>('button[aria-label^="Ada Lovelace "]')!
  }

  async function showMenu(...args: Parameters<typeof renderMenu>) {
    const button = await renderMenu(...args)
    await act(async () => openMenu(button))
  }

  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]

  it('renders visible focus styles for the localized theme and language triggers', async () => {
    await showMenu('zh')
    expect(document.querySelector('button[aria-label="主题：系统"]')).toHaveClass(
      'focus-visible:ring-2'
    )
    expect(languageButton('简体中文')).toHaveClass('focus-visible:ring-2')
  })

  it('renders the compact avatar trigger outside a sidebar context', async () => {
    const button = await renderMenu('en')
    expect(button.textContent).toBe('AL')
    expect(container.querySelector('[data-sidebar="menu"]')).toBeNull()
    expect(container.querySelector('button[data-sidebar="menu-button"]')).toBeNull()
  })

  it('renders the sidebar trigger with user details inside the global navbar sidebar', async () => {
    const button = await renderMenu('en', { sidebarTrigger: true })
    expect(button.getAttribute('data-sidebar')).toBe('menu-button')
    expect(button.textContent).toContain('Ada Lovelace')
    expect(button.textContent).toContain('ada@example.com')

    await act(async () => openMenu(button))

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu?.className).toContain('w-[var(--anchor-width)]')
  })

  it('opens the personal billing portal from the menu', async () => {
    await showMenu('en', { billingEnabled: true })
    const manage = () => items().find((item) => item.textContent === userMenuCopy.manageBilling)!
    const alert = vi.fn()
    vi.stubGlobal('alert', alert)
    portal.mockRejectedValueOnce(new Error('Portal unavailable'))
    await act(async () => manage().click())
    expect(alert).toHaveBeenCalledExactlyOnceWith('Portal unavailable')
    expect(portal).toHaveBeenCalledOnce()
    await act(async () => manage().click())
    expect(portal).toHaveBeenCalledTimes(2)
    for (const [params] of portal.mock.calls)
      expect(params).toEqual({
        customerType: 'user',
        referenceId: 'user-1',
        returnUrl: window.location.href,
      })
    expect(alert).toHaveBeenCalledOnce()
  })

  it('owns the system admin menu item for authorized users', async () => {
    await showMenu('en', { canAccessSystemAdmin: true })
    const admin = items().find((item) =>
      item.textContent?.includes(getPublicCopy('en').workspace.nav.systemAdmin)
    )!
    await act(async () => admin.click())
    expect(mockPush).toHaveBeenCalledWith('/admin')
  })

  it.each([
    ['billing', { billingEnabled: true }, [userMenuCopy.subscription, userMenuCopy.manageBilling]],
    ['team', { billingEnabled: false, canOpenTeamSettings: true }, [userMenuCopy.teamManagement]],
    ['SSO', { billingEnabled: false, canConfigureSso: true }, [userMenuCopy.singleSignOn]],
  ] as const)('shows only enabled %s capabilities', async (_name, options, visibleLabels) => {
    await showMenu('en', options)
    const menuText = items().map((item) => item.textContent)
    const capabilityLabels = [
      userMenuCopy.subscription,
      userMenuCopy.manageBilling,
      userMenuCopy.teamManagement,
      userMenuCopy.singleSignOn,
    ]
    for (const label of capabilityLabels) {
      expect(menuText.some((text) => text?.includes(label))).toBe(
        visibleLabels.some((visibleLabel) => visibleLabel === label)
      )
    }
  })

  it.each([
    [
      'switches to zh without dropping the workspace path or query string',
      'en',
      'zh',
      'English',
      '简体中文',
      'layout=main',
    ],
    ['switches from zh to the default locale path', 'zh', 'en', '简体中文', 'English', ''],
  ] as const)('%s', async (_name, from, to, current, next, search) => {
    mockSearchParams = search
    await showMenu(from)
    await act(async () => {
      await openMenu(languageButton(current))
      items()
        .find((item) => item.textContent?.includes(next))!
        .click()
      await flush()
    })
    expect(mockReplaceLocaleDocument).toHaveBeenCalledWith(
      to,
      search ? '/workspace/ws-1/dashboard?layout=main' : '/workspace/ws-1/dashboard'
    )
    expect(mockReplace).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledWith(
      '/api/users/me/settings?userId=user-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ preferredLocale: to }),
      })
    )
    expect(mockRefresh).not.toHaveBeenCalled()
    await renderMenu(from)
    expect(mockRefresh).not.toHaveBeenCalled()
  })
})
