/** @vitest-environment jsdom */

import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setTelemetryEnabled } from './hooks/queries/general-settings'
import { canCollectClientTelemetry, queueTelemetry, sendTelemetry } from './lib/telemetry/client'
import { useGeneralStore } from './stores/settings/general/store'
import './instrumentation-client'

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(fetch).mockClear()
  document.documentElement.dataset.telemetryDisabled = '0'
  useGeneralStore.setState({
    telemetryEnabled: true,
    telemetryUserId: 'alice',
    pendingTelemetryUserIds: [],
  })
})
afterEach(() => {
  useGeneralStore.setState({ telemetryEnabled: false })
  delete document.documentElement.dataset.telemetryDisabled
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([
  ['0', true],
  ['1', true],
  [undefined, true],
  ['0', false],
] as const)('respects the page flag and preference hydration (%s/%s)', async (flag, hydrated) => {
  if (flag) document.documentElement.dataset.telemetryDisabled = flag
  else delete document.documentElement.dataset.telemetryDisabled
  const readPreference = vi.spyOn(useGeneralStore.persist, 'hasHydrated').mockReturnValue(hydrated)
  queueTelemetry({ category: 'workflow', action: 'workflow_execution_started' })
  await vi.runAllTimersAsync()
  expect(fetch).toHaveBeenCalledTimes(flag === '0' && hydrated ? 1 : 0)
  if (flag !== '0') expect(readPreference).not.toHaveBeenCalled()
})

it('discards queued events when the account opts out', () => {
  queueTelemetry({ category: 'workflow', action: 'workflow_execution_started' })
  useGeneralStore.setState({ telemetryEnabled: false })
  vi.runAllTimers()
  expect(fetch).not.toHaveBeenCalled()
})

it('drops early errors before the current account preference has loaded', async () => {
  useGeneralStore.setState({ telemetryUserId: null })
  window.dispatchEvent(new Event('error'))
  useGeneralStore.setState({ telemetryUserId: 'alice' })
  await vi.runAllTimersAsync()
  expect(fetch).not.toHaveBeenCalled()
})

it('persists only preferences and ignores in-flight mutations and account identity on reload', async () => {
  const preferences = {
    telemetryEnabled: false,
    theme: 'dark',
    isBillingUsageNotificationsEnabled: false,
  } as const
  useGeneralStore.setState({
    ...preferences,
    pendingTelemetryUserIds: ['alice'],
    pendingThemes: new Map([['alice', 'dark']]),
  })
  const saved = vi.mocked(localStorage.setItem).mock.lastCall![1]
  expect(JSON.parse(saved).state).toEqual(preferences)
  vi.mocked(localStorage.getItem).mockReturnValueOnce(
    JSON.stringify({
      state: {
        ...preferences,
        pendingTelemetryUserIds: ['alice'],
        pendingThemes: new Map([['alice', 'dark']]),
        telemetryUserId: 'alice',
      },
      version: 0,
    })
  )
  useGeneralStore.setState(useGeneralStore.getInitialState())
  await useGeneralStore.persist.rehydrate()
  expect(useGeneralStore.getState()).toMatchObject({
    ...preferences,
    pendingTelemetryUserIds: [],
    pendingThemes: new Map(),
    telemetryUserId: null,
  })
})

it.each([200, 500])(
  'enables collection only after a successful preference write (%s)',
  async (status) => {
    useGeneralStore.setState({ telemetryEnabled: false })
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }))
    const write = setTelemetryEnabled(new QueryClient(), 'alice', true)
    expect(canCollectClientTelemetry()).toBe(false)
    queueTelemetry({ category: 'error', action: 'unhandled_error' })
    await write
    await vi.runAllTimersAsync()
    expect(fetch).toHaveBeenCalledOnce()
    expect(canCollectClientTelemetry()).toBe(status === 200)
  }
)

it('reserves the shared keepalive budget only for outstanding exit requests', async () => {
  const event = { category: 'error', action: 'unhandled_error' } as const
  const payload = {
    category: 'batch',
    action: 'client_events',
    events: Array(49).fill(event),
  } as const
  const capacity = Math.floor((64 * 1024) / new Blob([JSON.stringify(payload)]).size)
  const send = vi.mocked(fetch).mockResolvedValue(new Response(null))
  const active = sendTelemetry(payload)
  const exits = Array.from({ length: capacity + 1 }, () => sendTelemetry(payload, true))
  expect(send.mock.calls.map(([, init]) => init?.keepalive)).toEqual([
    false,
    ...Array(capacity).fill(true),
    false,
  ])

  await Promise.all([active, ...exits])
  await sendTelemetry(payload, true)
  expect(send.mock.lastCall?.[1]?.keepalive).toBe(true)
})

it('keeps the final batch alive when a pagehide metric fills it', () => {
  for (let index = 0; index < 49; index++) {
    queueTelemetry({ category: 'error', action: 'unhandled_error' })
  }
  queueTelemetry({ category: 'performance', action: 'web_vital', label: 'CLS', value: 0.2 }, true)
  expect(vi.mocked(fetch).mock.lastCall?.[1]?.keepalive).toBe(true)
})
