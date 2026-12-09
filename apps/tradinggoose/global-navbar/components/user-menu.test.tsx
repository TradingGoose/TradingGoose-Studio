/** @vitest-environment jsdom */

import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidebarProvider } from '@/components/ui/sidebar'
import { getPublicCopy } from '@/i18n/public-copy'
import type { LocaleCode } from '@/i18n/utils'
import { UserMenu } from './user-menu'

const mockPush = vi.fn()
const mockReplace = vi.fn()
const mockRefresh = vi.fn()
const mockReplaceLocaleDocument = vi.fn()
const queryClient = new QueryClient()
const mockOpenSettings = vi.fn()
const userMenuCopy = getPublicCopy('en').workspace.userMenu
let mockPathname = '/workspace/ws-1/dashboard'
let mockSearchParams = ''

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const previousActEnvironment = reactActEnvironment.IS_REACT_ACT_ENVIRONMENT
const originalMatchMedia = window.matchMedia

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({
    toString: () => mockSearchParams,
  }),
}))

vi.mock('@/i18n/navigation', () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  replaceLocaleDocument: (...args: Parameters<typeof mockReplaceLocaleDocument>) =>
    mockReplaceLocaleDocument(...args),
}))

vi.mock('@/lib/auth-client', () => ({
  signOut: vi.fn(),
}))

vi.mock('@/lib/billing/billing-portal', () => ({
  openBillingPortal: vi.fn(),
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

function renderUserMenu(
  root: Root,
  locale: LocaleCode,
  options: {
    billingEnabled?: boolean
    canAccessSystemAdmin?: boolean
    canConfigureSso?: boolean
    canOpenTeamSettings?: boolean
    sidebarTrigger?: boolean
    userAvatar?: string
  } = {}
) {
  const userMenu = (
    <UserMenu
      userName='Ada Lovelace'
      userEmail='ada@example.com'
      userId='user-1'
      userAvatar={options.userAvatar}
      onOpenSettings={mockOpenSettings}
      billingEnabled={options.billingEnabled ?? false}
      canAccessSystemAdmin={options.canAccessSystemAdmin}
      canConfigureSso={options.canConfigureSso ?? false}
      canOpenTeamSettings={options.canOpenTeamSettings ?? false}
      sidebarTrigger={options.sidebarTrigger}
    />
  )

  root.render(
    <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)}>
      <QueryClientProvider client={queryClient}>
        {options.sidebarTrigger ? <SidebarProvider>{userMenu}</SidebarProvider> : userMenu}
      </QueryClientProvider>
    </NextIntlClientProvider>
  )
}

async function openMenu(button: HTMLButtonElement) {
  button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
  button.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flush()
}

function getUserMenuButton(container: HTMLElement) {
  const button = Array.from(container.querySelectorAll('button')).find((candidate) =>
    candidate.getAttribute('aria-label')?.startsWith('Ada Lovelace ')
  )
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error('Expected user menu trigger to render')
  }

  return button
}

function getLanguageButton(localeDisplayName: string) {
  const button = Array.from(document.body.querySelectorAll('button')).find((candidate) =>
    candidate.getAttribute('aria-label')?.endsWith(`: ${localeDisplayName}`)
  )

  if (!(button instanceof HTMLButtonElement)) {
    throw new Error('Expected language menu trigger to render')
  }

  return button
}

function getThemeButton(themeLabel: string) {
  const button = Array.from(document.body.querySelectorAll('button')).find(
    (candidate) => candidate.getAttribute('aria-label') === themeLabel
  )

  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Expected ${themeLabel} theme button to render`)
  }

  return button
}

async function selectLanguage(label: string) {
  const menuItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((item) =>
    item.textContent?.includes(label)
  )

  if (!(menuItem instanceof HTMLElement)) {
    throw new Error(`Expected ${label} menu item to render`)
  }

  menuItem.click()
  await flush()
}

describe('UserMenu', () => {
  let container: HTMLDivElement
  let root: Root

  beforeAll(() => {
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
  })

  beforeEach(() => {
    mockPush.mockReset()
    mockReplace.mockReset()
    mockRefresh.mockReset()
    mockReplaceLocaleDocument.mockReset()
    vi.mocked(fetch).mockClear()
    mockOpenSettings.mockReset()
    mockPathname = '/workspace/ws-1/dashboard'
    mockSearchParams = ''
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    vi.restoreAllMocks()
  })

  afterAll(() => {
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    window.matchMedia = originalMatchMedia
  })

  it('renders visible focus styles for the localized theme and language triggers', async () => {
    await act(async () => {
      renderUserMenu(root, 'zh')
      await flush()
    })

    await act(async () => {
      await openMenu(getUserMenuButton(container))
    })

    expect(getThemeButton('主题：系统')).toHaveClass('focus-visible:ring-2')
    expect(getLanguageButton('简体中文')).toHaveClass('focus-visible:ring-2')
  })

  it('renders the compact avatar trigger outside a sidebar context', async () => {
    await act(async () => {
      renderUserMenu(root, 'en')
      await flush()
    })

    const button = getUserMenuButton(container)
    expect(button.textContent).toBe('AL')
    expect(container.querySelector('[data-sidebar="menu"]')).toBeNull()
    expect(container.querySelector('button[data-sidebar="menu-button"]')).toBeNull()
  })

  it.each([
    ['workspace', true],
    ['landing', false],
  ] as const)(
    'honors picture removal immediately and on remount in the %s navbar',
    async (_, sidebarTrigger) => {
      const userAvatar = 'https://avatars.githubusercontent.com/u/1'
      const urlKey = 'user-avatar-url-user-1'
      let storedUrl: string | null = null
      vi.spyOn(window.localStorage, 'getItem').mockImplementation((key) =>
        key === urlKey ? storedUrl : null
      )
      vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true)
      vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(32)
      vi.mocked(fetch).mockClear()
      const mount = () =>
        act(async () => renderUserMenu(root, 'en', { userAvatar, sidebarTrigger }))
      const image = () => getUserMenuButton(container).querySelector('img')
      const update = (detail: { url?: string | null; version: number }) =>
        act(async () => {
          window.dispatchEvent(new CustomEvent('user-avatar-updated', { detail }))
        })

      await mount()
      expect(image()).toHaveAttribute('src', userAvatar)
      await update({ url: null, version: 1 })
      expect.soft(image()).toHaveAttribute('src', '/profile/avatar.png')
      await update({ version: 2 })
      expect.soft(image()).toHaveAttribute('src', '/profile/avatar.png')

      await act(async () => root.render(null))
      storedUrl = ''
      await mount()
      expect.soft(image()).toHaveAttribute('src', '/profile/avatar.png')

      storedUrl = null
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: urlKey }))
      })
      expect(image()).toHaveAttribute('src', userAvatar)
      await update({ url: '/replacement.png', version: 3 })
      expect(image()).toHaveAttribute('src', '/replacement.png?v=3')
      expect(fetch).not.toHaveBeenCalled()
      expect(mockRefresh).not.toHaveBeenCalled()
    }
  )

  it('renders the sidebar trigger with user details inside the global navbar sidebar', async () => {
    await act(async () => {
      renderUserMenu(root, 'en', { sidebarTrigger: true })
      await flush()
    })

    const button = getUserMenuButton(container)
    expect(button.getAttribute('data-sidebar')).toBe('menu-button')
    expect(button.textContent).toContain('Ada Lovelace')
    expect(button.textContent).toContain('ada@example.com')

    await act(async () => {
      await openMenu(button)
    })

    const menu = document.body.querySelector('[role="menu"]')
    expect(menu?.className).toContain('w-[var(--anchor-width)]')
  })

  it.each([
    [userMenuCopy.accountDetail, 'account'],
    [userMenuCopy.profile, 'profile'],
  ])('opens %s settings', async (label, section) => {
    await act(async () => renderUserMenu(root, 'en'))
    await act(async () => openMenu(getUserMenuButton(container)))
    const item = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
      (el) => el.textContent === label
    )!
    await act(async () => item.click())
    expect(mockOpenSettings).toHaveBeenCalledWith(section)
  })

  it('owns the system admin menu item for authorized users', async () => {
    await act(async () => {
      renderUserMenu(root, 'en', { canAccessSystemAdmin: true })
      await flush()
    })

    await act(async () => {
      await openMenu(getUserMenuButton(container))
    })

    const systemAdminItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (item) => item.textContent?.includes(getPublicCopy('en').workspace.nav.systemAdmin)
    )
    if (!(systemAdminItem instanceof HTMLElement)) {
      throw new Error('Expected system admin menu item to render')
    }

    await act(async () => {
      systemAdminItem.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flush()
    })

    expect(mockPush).toHaveBeenCalledWith('/admin')
  })

  it.each([
    ['billing', { billingEnabled: true }, [userMenuCopy.subscription, userMenuCopy.manageBilling]],
    ['team', { billingEnabled: false, canOpenTeamSettings: true }, [userMenuCopy.teamManagement]],
    ['SSO', { billingEnabled: false, canConfigureSso: true }, [userMenuCopy.singleSignOn]],
  ] as const)('shows only enabled %s capabilities', async (_name, options, visibleLabels) => {
    await act(async () => {
      renderUserMenu(root, 'en', options)
      await flush()
    })

    await act(async () => {
      await openMenu(getUserMenuButton(container))
    })

    const menuText = Array.from(document.body.querySelectorAll('[role="menuitem"]')).map(
      (item) => item.textContent
    )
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

  it('switches to zh without dropping the workspace path or query string', async () => {
    mockSearchParams = 'layout=main'

    await act(async () => {
      renderUserMenu(root, 'en')
      await flush()
    })

    await act(async () => {
      await openMenu(getUserMenuButton(container))
      await openMenu(getLanguageButton('English'))
      await selectLanguage('简体中文')
    })

    expect(mockReplaceLocaleDocument).toHaveBeenCalledWith(
      'zh',
      '/workspace/ws-1/dashboard?layout=main'
    )
    expect(mockReplace).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledWith(
      '/api/users/me/settings?userId=user-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ preferredLocale: 'zh' }),
      })
    )
    expect(mockRefresh).not.toHaveBeenCalled()

    mockPathname = '/workspace/ws-1/dashboard'

    await act(async () => {
      renderUserMenu(root, 'en')
      await flush()
    })

    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it('switches from zh to the default locale path', async () => {
    mockPathname = '/workspace/ws-1/dashboard'

    await act(async () => {
      renderUserMenu(root, 'zh')
      await flush()
    })

    await act(async () => {
      await openMenu(getUserMenuButton(container))
      await openMenu(getLanguageButton('简体中文'))
      await selectLanguage('English')
    })

    expect(mockReplaceLocaleDocument).toHaveBeenCalledWith('en', '/workspace/ws-1/dashboard')
    expect(mockReplace).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledWith(
      '/api/users/me/settings?userId=user-1',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ preferredLocale: 'en' }),
      })
    )
  })
})
