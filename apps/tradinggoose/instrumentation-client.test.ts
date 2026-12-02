/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { queueTelemetry } from './lib/telemetry/client'
import { useGeneralStore } from './stores/settings/general/store'
import './instrumentation-client'

beforeEach(() => {
  vi.useFakeTimers()
  vi.mocked(fetch).mockClear()
  document.documentElement.dataset.telemetryDisabled = '0'
  useGeneralStore.setState({ telemetryEnabled: true })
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
  vi.spyOn(useGeneralStore.persist, 'hasHydrated').mockReturnValue(hydrated)
  queueTelemetry('workflow', 'workflow_execution', {})
  await vi.runAllTimersAsync()
  expect(fetch).toHaveBeenCalledTimes(flag === '0' && hydrated ? 1 : 0)
})

it('discards queued events when the account opts out', () => {
  queueTelemetry('workflow', 'workflow_execution', {})
  useGeneralStore.setState({ telemetryEnabled: false })
  vi.runAllTimers()
  expect(fetch).not.toHaveBeenCalled()
})

it('redacts nested data and handles an oversized failed send without retries', async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Network unavailable'))
  queueTelemetry('workflow', 'workflow_execution', {
    nested: { token: 'hidden', message: 'private data' },
    details: 'x'.repeat(70 * 1024),
  })
  await vi.runAllTimersAsync()
  expect(fetch).toHaveBeenCalledOnce()
  const request = vi.mocked(fetch).mock.calls[0][1]!
  expect(request.keepalive).toBe(false)
  expect(JSON.parse(request.body as string).events[0].nested).toEqual({ message: '[redacted]' })
})
