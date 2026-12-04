/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSaveUsername } from '@/components/auth/username-form'
import { SessionProvider } from '@/lib/session/session-context'
import { canCollectClientTelemetry } from '@/lib/telemetry/client'
import { GET, PATCH } from '@/app/api/users/me/settings/route'
import { AppBootstrap } from '@/app/app-bootstrap'
import { useGeneralStore } from '@/stores/settings/general/store'
import {
  type GeneralSettings,
  generalSettingsKeys,
  setAccountTheme,
  setTelemetryEnabled,
} from './general-settings'

const getSession = vi.hoisted(() => vi.fn())
const saveSettings = vi.hoisted(() => vi.fn(() => ({ onConflictDoUpdate: vi.fn() })))
vi.mock('@tradinggoose/db', () => ({ db: { insert: () => ({ values: saveSettings }) } }))
vi.mock('@/lib/auth', () => ({ getSession: async () => ({ user: { id: 'bob' } }) }))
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
async function refreshSession(id: string, whilePending?: () => Promise<void>) {
  const refresh = deferred<ReturnType<typeof session>>()
  getSession.mockReturnValueOnce(refresh.promise)
  let saved!: ReturnType<typeof saveUsername>
  await act(async () => {
    saved = saveUsername('renamed')
  })
  await whilePending?.()
  await act(async () => {
    refresh.resolve(session(id))
    await saved
  })
}
let queryClient: QueryClient
let root: Root

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  document.documentElement.dataset.telemetryDisabled = '0'
  useGeneralStore.setState(useGeneralStore.getInitialState())
  getSession.mockReset().mockResolvedValue(session('alice'))
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
    const finishPatch = async () => {
      patch.resolve(new Response(null, { status: order === 'failed PATCH first' ? 500 : 200 }))
      await write
    }
    await refreshSession('alice', async () => {
      expect(canCollectClientTelemetry()).toBe(false)
      if (order !== 'session first') await finishPatch()
      expect(canCollectClientTelemetry()).toBe(false)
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
  await refreshSession('bob')
  expect(canCollectClientTelemetry()).toBe(true)
  await refreshSession('alice')
  expect(canCollectClientTelemetry()).toBe(false)
  patch.resolve(new Response())
  await write
  expect(canCollectClientTelemetry()).toBe(false)
})

it('keeps the consent returned by a settings read when a pending opt-out fails', async () => {
  const patch = deferred<Response>()
  vi.mocked(fetch)
    .mockReturnValueOnce(patch.promise)
    .mockResolvedValueOnce(Response.json({ data: { telemetryEnabled: false } }))
  const write = setTelemetryEnabled(queryClient, 'alice', false)
  const queryKey = generalSettingsKeys.settings('alice')
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey })
  })
  expect(queryClient.getQueryData(queryKey)).toMatchObject({ telemetryEnabled: false })
  patch.resolve(new Response(null, { status: 500 }))
  expect(await write).toBe(false)
  expect(canCollectClientTelemetry()).toBe(false)
})

it.each(['telemetry', 'username'])('keeps the saved theme after changing %s', async (next) => {
  vi.mocked(fetch).mockResolvedValue(new Response())
  await act(async () => setAccountTheme(queryClient, 'alice', 'dark'))
  if (next === 'telemetry') {
    await act(async () => {
      await setTelemetryEnabled(queryClient, 'alice', false)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  } else {
    await refreshSession('alice')
  }
  expect(useGeneralStore.getState().theme).toBe('dark')
  expect(queryClient.getQueryData(generalSettingsKeys.settings('alice'))).toMatchObject({
    theme: 'dark',
  })
})

it('discards a settings read started before a saved opt-out and accepts a subsequent read', async () => {
  const read = deferred<Response>()
  vi.mocked(fetch).mockReturnValueOnce(read.promise).mockResolvedValueOnce(new Response())
  const queryKey = generalSettingsKeys.settings('alice')
  const stale = queryClient.refetchQueries({ queryKey })
  const signal = vi.mocked(fetch).mock.lastCall?.[1]?.signal
  await act(async () => {
    await setTelemetryEnabled(queryClient, 'alice', false)
    read.resolve(Response.json({ data: { telemetryEnabled: true } }))
    await stale
  })
  expect(signal?.aborted).toBe(true)
  expect(queryClient.getQueryData(queryKey)).toMatchObject({ telemetryEnabled: false })
  expect(canCollectClientTelemetry()).toBe(false)
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: { telemetryEnabled: true } }))
  await act(async () => {
    await queryClient.refetchQueries({ queryKey })
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(canCollectClientTelemetry()).toBe(true)
})

it('loads the complete account settings when the theme is saved during the initial read', async () => {
  const read = deferred<Response>()
  vi.mocked(fetch).mockReturnValueOnce(read.promise)
  await refreshSession('new-account')
  const queryKey = generalSettingsKeys.settings('new-account')
  expect(queryClient.getQueryData(queryKey)).toBeUndefined()
  const signal = vi.mocked(fetch).mock.lastCall?.[1]?.signal
  vi.mocked(fetch)
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(
      Response.json({ data: { theme: 'dark', preferredLocale: 'es', telemetryEnabled: false } })
    )
  await act(async () => setAccountTheme(queryClient, 'new-account', 'dark'))
  expect(signal?.aborted).toBe(true)
  read.resolve(Response.json({ data: { theme: 'system', telemetryEnabled: true } }))
  expect(queryClient.getQueryData(queryKey)).toMatchObject({
    theme: 'dark',
    preferredLocale: 'es',
    telemetryEnabled: false,
  })
})

it.each(['alice', 'bob'])(
  'rolls back a failed theme write only for its owner while refreshing %s',
  async (active) => {
    const patch = deferred<Response>()
    vi.mocked(fetch).mockReturnValueOnce(patch.promise)
    const write = setAccountTheme(queryClient, 'alice', 'dark')
    expect(useGeneralStore.getState().theme).toBe('dark')
    if (active === 'bob') {
      queryClient.setQueryData<GeneralSettings>(
        generalSettingsKeys.settings('bob'),
        (cached) => cached && { ...cached, theme: 'light' }
      )
    }
    await refreshSession(active)
    expect(useGeneralStore.getState().theme).toBe(active === 'alice' ? 'dark' : 'light')
    await refreshSession(active, async () => {
      patch.resolve(new Response(null, { status: 500 }))
      await expect(write).rejects.toThrow()
      expect(useGeneralStore.getState().theme).toBe(active === 'alice' ? 'system' : 'light')
    })
    expect(queryClient.getQueryData(generalSettingsKeys.settings('alice'))).toMatchObject({
      theme: 'system',
    })
  }
)

it('keeps settings reads and theme writes with their expected account when the session cookie changes', async () => {
  const statuses: number[] = []
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const request = new Request(new URL(String(input), 'http://localhost'), init)
    const response = await (request.method === 'PATCH' ? PATCH(request) : GET(request))
    statuses.push(response.status)
    return response
  })
  const alice = generalSettingsKeys.settings('alice')
  const bob = generalSettingsKeys.settings('bob')
  await expect(
    queryClient.refetchQueries({ queryKey: alice }, { throwOnError: true })
  ).rejects.toThrow()
  act(() => root.render(null))
  await expect(setAccountTheme(queryClient, 'alice', 'dark')).rejects.toThrow()
  expect(saveSettings).not.toHaveBeenCalled()
  expect(queryClient.getQueryData(alice)).toMatchObject({ theme: 'system' })
  expect(queryClient.getQueryData(bob)).toMatchObject({ theme: 'system' })
  expect(useGeneralStore.getState().theme).toBe('system')

  await setAccountTheme(queryClient, 'bob', 'light')
  expect(saveSettings).toHaveBeenCalledWith(
    expect.objectContaining({ userId: 'bob', theme: 'light' })
  )
  expect(queryClient.getQueryData(bob)).toMatchObject({ theme: 'light' })
  expect(statuses).toEqual([409, 409, 200])
})
