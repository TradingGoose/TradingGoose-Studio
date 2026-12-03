/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSaveUsername } from '@/components/auth/username-form'
import { SessionProvider } from '@/lib/session/session-context'
import { canCollectClientTelemetry } from '@/lib/telemetry/client'
import { AppBootstrap } from '@/app/app-bootstrap'
import { useGeneralStore } from '@/stores/settings/general/store'
import { generalSettingsKeys, setTelemetryEnabled } from './general-settings'

const getSession = vi.hoisted(() => vi.fn())
vi.mock('better-auth/react', () => ({
  createAuthClient: () => ({
    getSession,
    isUsernameAvailable: async () => ({ data: { available: true } }),
    updateUser: async () => ({}),
  }),
}))
vi.mock('@/lib/theme-sync', () => ({ syncThemeToNextThemes: vi.fn() }))

const session = (id: string) => ({ data: { user: { id, email: `${id}@example.test` } } })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

let saveUsername: ReturnType<typeof useSaveUsername>
function Account() {
  saveUsername = useSaveUsername()
  return <AppBootstrap />
}
let queryClient: QueryClient
let root: Root

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  document.documentElement.dataset.telemetryDisabled = '0'
  useGeneralStore.setState(useGeneralStore.getInitialState())
  getSession.mockReset().mockResolvedValue(session('alice'))
  queryClient = new QueryClient()
  for (const id of ['alice', 'bob']) {
    queryClient.setQueryData(generalSettingsKeys.settings(id), {
      theme: 'system',
      preferredLocale: 'en',
      telemetryEnabled: true,
      billingUsageNotificationsEnabled: true,
    })
  }
  root = createRoot(document.createElement('div'))
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <SessionProvider>
          <Account />
        </SessionProvider>
      </QueryClientProvider>
    )
  )
  expect(canCollectClientTelemetry()).toBe(true)
})
afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  delete document.documentElement.dataset.telemetryDisabled
  vi.unstubAllGlobals()
})

it.each(['session first', 'PATCH first', 'failed PATCH first'])(
  'keeps collection closed across a username refresh (%s)',
  async (order) => {
    const patch = deferred<Response>()
    vi.mocked(fetch).mockReturnValueOnce(patch.promise)
    const write = setTelemetryEnabled(queryClient, 'alice', false)
    const refresh = deferred<ReturnType<typeof session>>()
    getSession.mockReturnValueOnce(refresh.promise)
    let saved!: ReturnType<typeof saveUsername>
    await act(async () => {
      saved = saveUsername('new-username')
    })
    expect(useGeneralStore.getState().telemetryUserId).toBeNull()
    expect(canCollectClientTelemetry()).toBe(false)

    const finishPatch = async () => {
      patch.resolve(new Response(null, { status: order === 'failed PATCH first' ? 500 : 200 }))
      await write
    }
    if (order !== 'session first') await finishPatch()
    expect(canCollectClientTelemetry()).toBe(false)
    await act(async () => {
      refresh.resolve(session('alice'))
      await saved
    })
    expect(canCollectClientTelemetry()).toBe(order === 'failed PATCH first')
    if (order === 'session first') {
      expect(await setTelemetryEnabled(queryClient, 'alice', true)).toBe(false)
      await finishPatch()
      expect(canCollectClientTelemetry()).toBe(false)
    }
  }
)

it('keeps a pending opt-out with its account when switching away and back', async () => {
  const patch = deferred<Response>()
  vi.mocked(fetch).mockReturnValueOnce(patch.promise)
  const write = setTelemetryEnabled(queryClient, 'alice', false)
  getSession.mockResolvedValueOnce(session('bob'))
  await act(async () => {
    await saveUsername('bob-name')
  })
  expect(canCollectClientTelemetry()).toBe(true)
  getSession.mockResolvedValueOnce(session('alice'))
  await act(async () => {
    await saveUsername('alice-name')
  })
  expect(canCollectClientTelemetry()).toBe(false)
  patch.resolve(new Response())
  await write
  expect(canCollectClientTelemetry()).toBe(false)
})
