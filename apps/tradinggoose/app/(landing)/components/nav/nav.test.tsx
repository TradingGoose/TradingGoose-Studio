/**
 * @vitest-environment jsdom
 */

import type React from 'react'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getRegistrationModeForRender } from '@/lib/registration/service'
import { getPublicCopy } from '@/i18n/public-copy'
import Nav from './nav'
import PublicNav from './public-nav'

const mockPush = vi.fn()
const mockReplace = vi.fn()
const mockRefresh = vi.fn()
const mockReplaceLocaleDocument = vi.fn()
const queryClient = new QueryClient()
let mockSessionUser: {
  id: string
  email: string
  name?: string | null
  image?: string | null
  updatedAt?: Date
} | null = null
let mockPathname = '/'
let mockSearchParams = ''
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

vi.mock('@/lib/registration/service', () => ({
  getRegistrationModeForRender: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({
    toString: () => mockSearchParams,
  }),
}))

vi.mock('next/image', () => ({
  default: ({
    alt,
    priority: _priority,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean }) => (
    <img alt={alt ?? ''} {...props} />
  ),
}))

vi.mock('@/i18n/navigation', () => ({
  Link: ({
    children,
    href,
    prefetch: _prefetch,
    ...props
  }: Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & {
    children?: React.ReactNode
    href: string | { pathname?: string }
    prefetch?: boolean
  }) => (
    <a href={typeof href === 'string' ? href : (href.pathname ?? '')} {...props}>
      {children}
    </a>
  ),
  usePathname: () => mockPathname,
  useRouter: () => ({
    push: mockPush,
    replace: mockReplace,
    refresh: mockRefresh,
  }),
  replaceLocaleDocument: (...args: Parameters<typeof mockReplaceLocaleDocument>) =>
    mockReplaceLocaleDocument(...args),
}))

vi.mock('@/app/fonts/soehne/soehne', () => ({
  soehne: { className: '' },
}))

vi.mock('@/app/(landing)/actions/github', () => ({
  getFormattedGitHubStars: vi.fn(async () => '0'),
}))

vi.mock('@/lib/branding/branding', () => ({
  useBrandConfig: () => ({
    name: 'TradingGoose',
  }),
}))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: mockSessionUser ? { user: mockSessionUser } : null,
    isPending: false,
    error: null,
    refetch: vi.fn(),
  }),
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

vi.mock('@/global-navbar/settings-modal/settings-dialog', () => ({
  SettingsDialog: ({
    open,
    section,
  }: {
    open: boolean
    section: string
    onOpenChange: (open: boolean) => void
  }) => (open ? <div data-testid='settings-dialog'>{section}</div> : null),
}))

describe('landing nav registration mode', () => {
  let container: HTMLDivElement
  let root: Root

  const reactActEnvironment = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }

  beforeEach(() => {
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          billingEnabled: true,
          organizations: [{ id: 'a', name: 'Team', role: 'admin', canConfigureSso: true }],
        })
      )
    )
    vi.mocked(getRegistrationModeForRender).mockReset()
    mockSessionUser = null
    mockPathname = '/'
    mockSearchParams = ''
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    queryClient.clear()
    vi.unstubAllGlobals()
    container.remove()
    vi.restoreAllMocks()
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false
  })

  async function render(nav: React.ReactNode, locale: 'en' | 'es' = 'en') {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)}>
            {nav}
          </NextIntlClientProvider>
        </QueryClientProvider>
      )
    })
    await act(flush)
  }

  it('uses the shared landing nav for public pages via PublicNav', async () => {
    vi.mocked(getRegistrationModeForRender).mockResolvedValue('waitlist')

    await render(await PublicNav())

    expect(fetch).not.toHaveBeenCalled()
    expect(getRegistrationModeForRender).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Docs')
    expect(container.textContent).toContain('Blog')
    expect(container.textContent).toContain('Login')
    expect(container.textContent).toContain(getPublicCopy('en').registration.waitlist.primary)
  })

  it('reuses an already resolved registration mode when provided', async () => {
    await render(await PublicNav({ registrationMode: 'disabled' }))

    expect(getRegistrationModeForRender).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Docs')
    expect(container.textContent).toContain('Blog')
    expect(container.textContent).toContain('Coming soon')
    expect(container.textContent).not.toContain('Login')
  })

  it('renders public nav from scoped nav and registration messages', async () => {
    await render(<Nav registrationMode='open' />)

    expect(container.textContent).toContain(getPublicCopy('en').nav.docs)
    expect(container.textContent).toContain(getPublicCopy('en').nav.blog)
    expect(container.textContent).toContain(getPublicCopy('en').registration.open.primary)
  })

  it('routes ordinary login navigation without reauth cleanup', async () => {
    await render(<Nav registrationMode='open' />)

    const loginButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === getPublicCopy('en').nav.login
    )
    if (!(loginButton instanceof HTMLButtonElement)) {
      throw new Error('Expected login button to render')
    }

    await act(async () => {
      loginButton.click()
    })

    expect(mockPush).toHaveBeenCalledWith('/login')
  })

  it('replaces login and registration controls with profile and dashboard actions for authenticated users', async () => {
    mockSessionUser = {
      id: 'user-1',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
      image: '/avatar.png',
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    }

    await render(<Nav registrationMode='open' />)

    expect(container.textContent).not.toContain(getPublicCopy('en').nav.login)
    expect(container.textContent).not.toContain(getPublicCopy('en').registration.open.primary)
    expect(container.textContent).toContain(getPublicCopy('en').nav.goToDashboard)
    expect(
      Array.from(container.querySelectorAll('button')).some((button) =>
        button.textContent?.includes('English')
      )
    ).toBe(false)

    const profileButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Ada Lovelace Account Detail'
    )
    expect(profileButton).toBeInstanceOf(HTMLButtonElement)

    const dashboardLinks = Array.from(container.querySelectorAll('a')).filter(
      (link) => link.textContent === getPublicCopy('en').nav.goToDashboard
    )
    expect(dashboardLinks.some((link) => link.getAttribute('href') === '/workspace')).toBe(true)
  })

  it('opens account settings from the authenticated landing profile menu', async () => {
    mockSessionUser = {
      id: 'user-1',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    }

    await render(<Nav registrationMode='open' />)

    const profileButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.getAttribute('aria-label') === 'Ada Lovelace Account Detail'
    )
    if (!(profileButton instanceof HTMLButtonElement)) {
      throw new Error('Expected authenticated profile menu trigger')
    }

    await act(async () => {
      profileButton.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      profileButton.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      profileButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flush()
    })

    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/billing?context=navigation', {
      signal: expect.any(AbortSignal),
    })
    expect(document.body).toHaveTextContent('Team Management')
    expect(document.body).toHaveTextContent('Single Sign-On')
    const accountItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (item) => item.textContent?.includes('Account Detail')
    )
    if (!(accountItem instanceof HTMLElement)) {
      throw new Error('Expected account menu item')
    }

    await act(async () => {
      accountItem.click()
      await flush()
    })

    expect(container.querySelector('[data-testid="settings-dialog"]')?.textContent).toBe('account')
  })

  it('does not render auth controls when auth buttons are hidden', async () => {
    await render(<Nav variant='auth' hideAuthButtons />)

    expect(container.textContent).not.toContain('Login')
    expect(container.textContent).not.toContain('Sign up')
    expect(container.textContent).not.toContain(getPublicCopy('en').registration.waitlist.primary)
  })

  it('shows locale names in their native language on the landing switcher', async () => {
    await render(<Nav variant='auth' hideAuthButtons />, 'es')

    const languageButton = container.querySelector('button')
    if (!(languageButton instanceof HTMLButtonElement)) {
      throw new Error('Expected language switcher button to render')
    }

    expect(languageButton.textContent).toBe('Español')
  })

  it('switches locales without dropping the current path or query string', async () => {
    mockPathname = '/blog/trading-signals'
    mockSearchParams = 'from=nav&campaign=i18n'

    await render(<Nav variant='auth' hideAuthButtons />, 'es')

    const languageButton = container.querySelector('button')
    if (!(languageButton instanceof HTMLButtonElement)) {
      throw new Error('Expected language switcher button to render')
    }

    await act(async () => {
      languageButton.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }))
      languageButton.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      languageButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const menuItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('简体中文')
    )

    if (!(menuItem instanceof HTMLElement)) {
      throw new Error('Expected Chinese locale menu item to render')
    }

    await act(async () => {
      menuItem.click()
      await flush()
    })

    expect(fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/users/me/settings'),
      expect.anything()
    )
    expect(mockReplaceLocaleDocument).toHaveBeenCalledWith(
      'zh',
      '/blog/trading-signals?from=nav&campaign=i18n'
    )
    expect(mockReplace).not.toHaveBeenCalled()
    expect(mockRefresh).not.toHaveBeenCalled()

    mockPathname = '/blog/trading-signals'

    await render(<Nav variant='auth' hideAuthButtons />, 'es')

    expect(mockRefresh).not.toHaveBeenCalled()
  })
})
