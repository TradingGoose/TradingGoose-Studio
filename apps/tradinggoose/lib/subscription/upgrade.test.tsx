/** @vitest-environment jsdom */

import { act } from 'react'
import { stripeClient } from '@better-auth/stripe/client'
import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
  QueryObserver,
} from '@tanstack/react-query'
import { createAuthClient } from 'better-auth/client'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { organizationKeys } from '@/hooks/queries/organization'
import type { BillingUpgradeTarget } from './upgrade'
import { useSubscriptionUpgrade } from './upgrade'

const { mockUpgrade, warn } = vi.hoisted(() => ({ mockUpgrade: vi.fn(), warn: vi.fn() }))

vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({ data: { user: { id: 'user-1' } } }),
  client: { subscription: { upgrade: mockUpgrade } },
}))

vi.mock('@/lib/logs/console/logger', () => ({ createLogger: () => ({ warn }) }))

const organizationTarget: BillingUpgradeTarget = {
  id: 'team-new',
  displayName: 'New Team',
  ownerType: 'organization',
}

const list = organizationKeys.lists()
const targets = [organizationKeys.billing('org-1'), organizationKeys.detail('org-1'), list]
let queryClient: QueryClient
let root: Root
let handleUpgrade: ReturnType<typeof useSubscriptionUpgrade>['handleUpgrade']
const subscriptions: (() => void)[] = []

function UpgradeHarness() {
  handleUpgrade = useSubscriptionUpgrade().handleUpgrade
  return null
}

function observe(queryKey: QueryKey, queryFn = vi.fn(async () => 'fresh')) {
  const observer = new QueryObserver(queryClient, { queryKey, queryFn })
  subscriptions.push(observer.subscribe(() => {}))
  return queryFn
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function render(id: string) {
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <UpgradeHarness key={id} />
      </QueryClientProvider>
    )
  )
}

function upgrade(signal?: AbortSignal) {
  return handleUpgrade(organizationTarget, { organizationId: 'org-1', signal })
}

describe('useSubscriptionUpgrade', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ organizations: ['B', 'org-1'].map((id) => ({ id, role: 'owner' })) })
      )
    )
    mockUpgrade.mockResolvedValue({ data: {}, error: null })
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    })
    for (const key of targets) queryClient.setQueryData(key, 'old')
    root = createRoot(document.createElement('div'))
    render('org-1')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    root.unmount()
    for (const stop of subscriptions.splice(0)) stop()
    queryClient.clear()
    window.history.replaceState({}, '', '/')
  })

  it('stops before dispatch when cancelled during authorization', async () => {
    const controller = new AbortController()
    const result = upgrade(controller.signal)
    controller.abort()
    await result
    expect(mockUpgrade).not.toHaveBeenCalled()
    for (const key of targets) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false)
  })

  it.each([false, true])('preserves native failure handling (cancelled %s)', async (cancelled) => {
    const controller = new AbortController()
    mockUpgrade.mockImplementationOnce(async () => {
      if (cancelled) controller.abort()
      return { data: null, error: { message: 'Plan change denied' } }
    })

    const result = upgrade(controller.signal)
    if (cancelled) await expect(result).resolves.toBeUndefined()
    else await expect(result).rejects.toThrow('Failed to upgrade New Team: Plan change denied')
    expect(mockUpgrade.mock.calls[0]?.[0]).toMatchObject({
      plan: 'team-new',
      referenceId: 'org-1',
      customerType: 'organization',
    })
    expect(mockUpgrade.mock.calls[0]?.[0]).not.toHaveProperty('seats')
    const network = new Error('Disconnected')
    const next = new AbortController()
    mockUpgrade.mockImplementationOnce(async () => {
      if (cancelled) next.abort()
      throw network
    })
    await expect(upgrade(next.signal)).rejects.toBe(network)
    for (const key of targets) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false)
  })

  it.each(['close', 'B', 'B then A'])('refreshes only the original team after %s', async (next) => {
    const unrelated = [
      organizationKeys.billing('B'),
      organizationKeys.detail('B'),
      organizationKeys.members('org-1'),
      organizationKeys.memberUsage('org-1'),
      organizationKeys.workspaces('org-1'),
      organizationKeys.availableWorkspaces('org-1'),
    ]
    for (const key of unrelated) queryClient.setQueryData(key, 'unchanged')
    const pending = deferred<{ data: { url: string } }>()
    mockUpgrade.mockReturnValueOnce(pending.promise)
    const controller = new AbortController()
    const result = upgrade(controller.signal)
    await vi.waitFor(() => expect(mockUpgrade).toHaveBeenCalledOnce())
    controller.abort()
    act(() => root.render(null))
    const loadB = vi.fn(async () => 'unexpected')
    if (next !== 'close') {
      render('B')
      observe(organizationKeys.billing('B'), loadB)
      observe(organizationKeys.detail('B'), loadB)
      observe(list)
    }
    if (next === 'B then A') {
      render('org-1')
      observe(organizationKeys.billing('org-1'))
      observe(organizationKeys.detail('org-1'))
    }
    pending.resolve({ data: { url: '#stale' } })
    await result
    expect(window.location.hash).toBe('')
    expect(loadB).not.toHaveBeenCalled()
    for (const key of unrelated) {
      expect(queryClient.getQueryState(key)).toMatchObject({
        data: 'unchanged',
        isInvalidated: false,
      })
    }
    for (const key of targets) {
      if (next === 'B then A' || (next === 'B' && key === list)) {
        expect(queryClient.getQueryData(key)).toBe('fresh')
      } else {
        expect(queryClient.getQueryState(key)).toMatchObject({ data: 'old', isInvalidated: true })
        expect(observe(key)).toHaveBeenCalledOnce()
      }
    }
  })

  it('supersedes pending first reads before they return pre-upgrade data', async () => {
    queryClient.clear()
    const old = deferred<string>()
    const reads = targets.map((key) =>
      observe(key, vi.fn(async () => 'fresh').mockReturnValueOnce(old.promise))
    )
    const result = upgrade()
    await vi.waitFor(() => {
      for (const read of reads) expect(read).toHaveBeenCalledTimes(2)
    })
    await result
    old.resolve('late')
    await old.promise
    for (const key of targets) expect(queryClient.getQueryData(key)).toBe('fresh')
  })

  it.each([0, 1, 2])('warns on refresh failure %i and completes all other reads', async (index) => {
    const error = new Error('Refresh failed')
    const reads = targets.map((key) => observe(key))
    reads[index].mockRejectedValueOnce(error)
    mockUpgrade.mockResolvedValueOnce({ data: { url: '#checkout' } })
    await upgrade()
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Failed to refresh organization data after upgrade',
      error
    )
    expect(window.location.hash).toBe('#checkout')
    for (const [i, key] of targets.entries()) {
      expect(reads[i]).toHaveBeenCalledOnce()
      expect(queryClient.getQueryData(key)).toBe(i === index ? 'old' : 'fresh')
    }
  })

  it('finishes refresh without navigating when cancelled during a read', async () => {
    const controller = new AbortController()
    const pending = deferred<string>()
    const read = vi.fn(() => pending.promise)
    observe(organizationKeys.billing('org-1'), read)
    const refreshList = observe(list)
    mockUpgrade.mockResolvedValueOnce({ data: { url: '#checkout' } })
    const result = upgrade(controller.signal)
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    expect(refreshList).toHaveBeenCalledOnce()
    expect(window.location.hash).toBe('')
    controller.abort()
    pending.resolve('fresh')
    await result
    expect(queryClient.getQueryData(organizationKeys.billing('org-1'))).toBe('fresh')
    expect(window.location.hash).toBe('')
  })

  it.each([undefined, 'data:text/plain,unsafe'])(
    'refreshes without navigating to %s',
    async (url) => {
      const location = { origin: window.location.origin, pathname: '/', href: '/' }
      vi.stubGlobal('window', { location })
      mockUpgrade.mockResolvedValueOnce({ data: { url } })
      await upgrade()
      expect(location.href).toBe('/')
      for (const key of targets) expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true)
    }
  )

  it.each(['user', 'organization'] as const)(
    'opens native %s Checkout with the current workspace as the confirmation return URL',
    async (ownerType) => {
      const workspaceUrl = `${window.location.origin}/workspace/ws-1/records`
      window.history.replaceState({}, '', workspaceUrl)
      const team = ownerType === 'organization'
      const reads = targets.map((key) => observe(key))
      const referenceId = team ? 'org-1' : 'user-1'
      const original = globalThis.fetch
      const checkout = vi.fn(async (init?: RequestInit) => {
        const body = JSON.parse(init!.body as string)
        expect(body).toEqual({
          plan: organizationTarget.id,
          referenceId,
          customerType: ownerType,
          successUrl: workspaceUrl,
          cancelUrl: workspaceUrl,
          returnUrl: workspaceUrl,
          ...(team && { disableRedirect: true, annual: true }),
        })
        return Response.json({
          url: `${workspaceUrl}#checkout`,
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
      await handleUpgrade(
        { ...organizationTarget, ownerType },
        team ? { organizationId: referenceId, annual: true } : undefined
      )
      expect(window.location.hash).toBe('#checkout')
      expect(checkout).toHaveBeenCalledOnce()
      for (const read of reads) expect(read).toHaveBeenCalledTimes(team ? 1 : 0)
    }
  )
})
