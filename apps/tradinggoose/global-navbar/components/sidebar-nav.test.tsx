/**
 * @vitest-environment jsdom
 */

import type React from 'react'
import { act } from 'react'
import { Notebook, Waypoints } from 'lucide-react'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SidebarProvider } from '@/components/ui/sidebar'
import { getPublicCopy } from '@/i18n/public-copy'
import { locales } from '@/i18n/utils'
import type { NavSection } from '../types'
import { SidebarNav, SidebarUsageIndicator } from './sidebar-nav'

const portal = vi.hoisted(() => vi.fn().mockResolvedValue({}))
const billing = {
  status: 'active',
  billingBlocked: false,
  isPaid: false,
  tier: { displayName: 'Personal' },
  usage: { current: 3, limit: 10 },
}
vi.mock('@/lib/auth-client', () => ({
  client: { subscription: { billingPortal: portal } },
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
}))
vi.mock('@/hooks/queries/subscription', () => ({
  useSubscriptionData: () => ({ data: { data: billing } }),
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
}))

const matchMedia = vi.fn().mockImplementation((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  addListener: vi.fn(),
  removeListener: vi.fn(),
  dispatchEvent: vi.fn(),
}))

describe('SidebarNav', () => {
  let container: HTMLDivElement
  let root: Root
  const reactActEnvironment = globalThis as typeof globalThis & {
    IS_REACT_ACT_ENVIRONMENT?: boolean
  }
  const originalMatchMedia = window.matchMedia
  const originalInnerWidth = window.innerWidth

  beforeEach(() => {
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    window.matchMedia = matchMedia
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: 1280,
      writable: true,
    })
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    window.matchMedia = originalMatchMedia
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      value: originalInnerWidth,
      writable: true,
    })
    reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false
  })

  it.each([
    { status: 'past_due', billingBlocked: false, isPaid: true },
    { status: 'active', billingBlocked: true, isPaid: false },
    { status: 'active', billingBlocked: true, isPaid: true },
  ])('resolves personal payments for $status, paid tier $isPaid', async (state) => {
    Object.assign(billing, state)
    portal.mockClear()
    const open = vi.fn()
    const render = () =>
      act(async () =>
        root.render(
          <NextIntlClientProvider locale='en' messages={getPublicCopy('en')}>
            <SidebarProvider>
              <SidebarUsageIndicator onOpenSubscriptionSettings={open} />
            </SidebarProvider>
          </NextIntlClientProvider>
        )
      )
    await render()
    expect(container.textContent).toContain('$3.00')
    expect(container.textContent).toContain('$10.00')
    expect(container.querySelector('button')?.textContent).toBe('Resolve payment')
    await act(async () => container.querySelector('button')!.click())
    expect(portal).toHaveBeenCalledExactlyOnceWith({
      customerType: 'user',
      referenceId: 'user-1',
      returnUrl: window.location.href,
    })
    expect(open).not.toHaveBeenCalled()
    await render()
    expect(container.textContent).toContain('Resolve payment')
    billing.status = 'active'
    billing.billingBlocked = false
    await render()
    expect(container.textContent).not.toContain('Resolve payment')
    await act(async () => container.querySelector<HTMLElement>('[role="button"]')!.click())
    expect(open).toHaveBeenCalledOnce()
  })

  it.each(locales)('adds the explicit %s docs link after integrations', async (locale) => {
    const navItems: NavSection[] = [
      {
        key: 'usage',
        title: 'Usage',
        url: '/workspace/demo/usage',
        icon: Notebook,
        section: 'workspace',
      },
      {
        key: 'integrations',
        title: 'Integrations',
        url: '/workspace/demo/integrations',
        icon: Waypoints,
        section: 'more',
      },
    ]
    const docsLabel = getPublicCopy(locale).nav.docs

    await act(async () => {
      root.render(
        <NextIntlClientProvider locale={locale} messages={getPublicCopy(locale)}>
          <SidebarProvider>
            <SidebarNav navItems={navItems} />
          </SidebarProvider>
        </NextIntlClientProvider>
      )
    })

    const links = Array.from(container.querySelectorAll('a'))
    const docsLink = links.find((link) => link.textContent?.includes(docsLabel))

    if (!(docsLink instanceof HTMLAnchorElement)) {
      throw new Error('Expected localized documentation link to render')
    }

    expect(docsLink.getAttribute('href')).toBe(`https://docs.tradinggoose.ai/${locale}`)
    expect(links.map((link) => link.textContent?.trim())).toEqual([
      'Usage',
      'Integrations',
      docsLabel,
    ])
  })
})
