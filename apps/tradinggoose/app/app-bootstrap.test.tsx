/** @vitest-environment jsdom */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useModelRegistry } from '@/stores/model-registry'
import { AppBootstrap } from './app-bootstrap'

const route = vi.hoisted(() => ({ pathname: '/', userId: null as string | null }))
vi.mock('@/i18n/navigation', () => ({ usePathname: () => route.pathname }))
vi.mock('@/lib/auth-client', () => ({
  useSession: () => ({
    data: route.userId ? { user: { id: route.userId } } : null,
    isPending: false,
  }),
}))
vi.mock('@/hooks/queries/general-settings', () => ({ useGeneralSettings: () => ({}) }))

it('loads the catalog once across signed-in app routes and refreshes for a different user', () => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const load = vi.spyOn(useModelRegistry.getState(), 'load').mockResolvedValue()
  function visit(pathname: string, userId: string | null) {
    Object.assign(route, { pathname, userId })
    act(() => root.render(<AppBootstrap />))
  }
  try {
    visit('/workspace/one', null)
    vi.runOnlyPendingTimers()
    expect(load).not.toHaveBeenCalled()
    visit('/workspace/one', 'alice')
    visit('/', 'alice')
    vi.runOnlyPendingTimers()
    expect(load).not.toHaveBeenCalled()
    visit('/admin/settings', 'alice')
    vi.runOnlyPendingTimers()
    expect(load).toHaveBeenCalledTimes(1)
    for (const path of ['/admin/services', '/workspace/two', '/chat']) {
      visit(path, 'alice')
      vi.runOnlyPendingTimers()
    }
    expect(load).toHaveBeenCalledTimes(1)
    visit('/workspace/two', 'bob')
    vi.runOnlyPendingTimers()
    expect(load).toHaveBeenCalledTimes(2)
    useModelRegistry.setState({ status: 'failed' })
    window.dispatchEvent(new Event('online'))
    expect(load).toHaveBeenCalledTimes(3)
    visit('/workspace/two', null)
    window.dispatchEvent(new Event('online'))
    expect(load).toHaveBeenCalledTimes(3)
  } finally {
    act(() => root.unmount())
    load.mockRestore()
    useModelRegistry.setState(useModelRegistry.getInitialState())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
