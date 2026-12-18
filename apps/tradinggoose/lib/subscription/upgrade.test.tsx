/** @vitest-environment jsdom */

import { act } from 'react'
import { stripeClient } from '@better-auth/stripe/client'
import { createAuthClient } from 'better-auth/client'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BillingUpgradeTarget } from './upgrade'
import { useSubscriptionUpgrade } from './upgrade'

const { mockInvalidateQueries, mockUpgrade } = vi.hoisted(() => ({
  mockInvalidateQueries: vi.fn(),
  mockUpgrade: vi.fn(),
}))

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: (...args: unknown[]) => mockInvalidateQueries(...args),
  }),
}))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
  useSubscription: () => ({
    upgrade: (...args: unknown[]) => mockUpgrade(...args),
  }),
}))

vi.mock('@/hooks/queries/organization', () => ({
  organizationKeys: {
    lists: () => ['organizations', 'list'],
  },
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  }),
}))

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean
}
const previousActEnvironment = reactActEnvironment.IS_REACT_ACT_ENVIRONMENT
const organizationTarget: BillingUpgradeTarget = {
  id: 'team-new',
  displayName: 'New Team',
  ownerType: 'organization',
  usageScope: 'pooled',
  seatMode: 'adjustable',
  seatCount: 2,
}

let container: HTMLDivElement | null = null
let root: Root | null = null
let handleUpgrade: ReturnType<typeof useSubscriptionUpgrade>['handleUpgrade'] | null = null
let originalFetch: typeof globalThis.fetch

function UpgradeHarness() {
  handleUpgrade = useSubscriptionUpgrade().handleUpgrade
  return null
}

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true
})

afterAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

describe('useSubscriptionUpgrade', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    handleUpgrade = null
    originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () =>
      Response.json({ organizations: [{ id: 'org-1', role: 'owner' }] })
    )
    mockUpgrade.mockResolvedValue({ data: {}, error: null })
    mockInvalidateQueries.mockResolvedValue(undefined)

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root?.render(<UpgradeHarness />)
    })
  })

  afterEach(async () => {
    await act(async () => {
      root?.unmount()
    })
    root = null
    container?.remove()
    container = null
    globalThis.fetch = originalFetch
    window.history.replaceState({}, '', '/')
  })

  it('throws Better Auth upgrade result errors', async () => {
    mockUpgrade.mockResolvedValue({
      data: null,
      error: { message: 'Plan change denied' },
    })

    await expect(
      handleUpgrade?.(organizationTarget, { organizationId: 'org-1', seats: 7 })
    ).rejects.toThrow('Failed to upgrade New Team: Plan change denied')
    expect(mockUpgrade.mock.calls[0]?.[0]).toMatchObject({
      plan: 'team-new',
      referenceId: 'org-1',
      seats: 7,
    })
    expect(mockUpgrade.mock.calls[0]?.[0]).toHaveProperty('customerType', 'organization')
    expect(mockInvalidateQueries).not.toHaveBeenCalled()
  })

  it.each(['user', 'organization'] as const)(
    'opens the replacement %s Checkout URL',
    async (ownerType) => {
      const team = ownerType === 'organization'
      const referenceId = team ? 'org-1' : 'user-1'
      const original = globalThis.fetch
      const checkout = vi.fn(async (init?: RequestInit) => {
        const body = JSON.parse(init!.body as string)
        expect(body).toMatchObject({ referenceId, customerType: ownerType })
        if (team) expect(body).toMatchObject({ disableRedirect: true, seats: 5 })
        else expect(body).not.toHaveProperty('disableRedirect')
        return Response.json({
          url: `${window.location.origin}/#checkout-${checkout.mock.calls.length}`,
          redirect: !team,
        })
      })
      globalThis.fetch = async (url, init) =>
        String(url).includes('/subscription/upgrade') ? checkout(init) : original(url, init)
      const client = createAuthClient({
        baseURL: window.location.origin,
        plugins: [stripeClient({ subscription: true })],
      })
      mockUpgrade.mockImplementation((params) => client.subscription.upgrade(params))
      for (const attempt of [1, 2]) {
        window.history.replaceState({}, '', '/')
        await handleUpgrade!(
          {
            ...organizationTarget,
            ownerType,
            usageScope: team ? 'pooled' : 'individual',
            seatMode: team ? 'adjustable' : 'fixed',
          },
          team ? { organizationId: referenceId, seats: 5 } : undefined
        )
        expect(window.location.hash).toBe(`#checkout-${attempt}`)
      }
      expect(checkout).toHaveBeenCalledTimes(2)
      expect(mockInvalidateQueries).toHaveBeenCalledTimes(team ? 2 : 0)
    }
  )
})
