/** @vitest-environment jsdom */
import { expect, it, vi } from 'vitest'
import { canCollectClientTelemetry, flushTelemetry, queueTelemetry } from './lib/telemetry/client'
import { useGeneralStore } from './stores/settings/general/store'

vi.mock('./lib/telemetry/client', () => ({
  canCollectClientTelemetry: vi.fn(() => false),
  flushTelemetry: vi.fn(),
  queueTelemetry: vi.fn(),
}))

it('drains pending shifts and resumes only permitted cached views without sampling again', async () => {
  const observe = vi.fn()
  const disconnect = vi.fn()
  const takeRecords = vi.fn(() => [] as object[])
  let deliver!: (entries: object[]) => void
  vi.stubGlobal(
    'PerformanceObserver',
    class {
      static supportedEntryTypes = ['layout-shift']
      observe = observe
      disconnect = disconnect
      takeRecords = takeRecords
      constructor(callback: (list: { getEntries: () => object[] }) => void) {
        deliver = (entries) => callback({ getEntries: () => entries })
      }
    }
  )
  const sample = vi.spyOn(Math, 'random').mockReturnValue(0)
  const grant = (allowed: boolean) => {
    vi.mocked(canCollectClientTelemetry).mockReturnValue(allowed)
    useGeneralStore.setState({ telemetryEnabled: allowed })
  }
  const shift = (value: number, hadRecentInput = false) => ({
    entryType: 'layout-shift',
    value,
    hadRecentInput,
  })
  const restore = () =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await import('./instrumentation-client')
  grant(true)
  window.dispatchEvent(new Event('load'))
  expect(observe).toHaveBeenCalledWith({ type: 'layout-shift', buffered: true })
  deliver([shift(0.25)])
  takeRecords.mockReturnValueOnce([shift(0.125), shift(1, true)])
  window.dispatchEvent(new Event('pagehide'))
  expect(queueTelemetry).toHaveBeenLastCalledWith(
    expect.objectContaining({ label: 'CLS', value: 0.375 }),
    true
  )
  expect(flushTelemetry).toHaveBeenLastCalledWith(true)
  expect(disconnect).toHaveBeenCalledOnce()
  window.dispatchEvent(new Event('pageshow'))
  expect(observe).toHaveBeenCalledTimes(1)
  restore()
  expect(observe).toHaveBeenCalledTimes(2)
  expect(observe).toHaveBeenLastCalledWith({ type: 'layout-shift', buffered: false })
  takeRecords.mockReturnValueOnce([shift(0.5)])
  window.dispatchEvent(new Event('pagehide'))
  expect(queueTelemetry).toHaveBeenLastCalledWith(
    expect.objectContaining({ label: 'CLS', value: 0.5 }),
    true
  )
  grant(false)
  restore()
  expect(observe).toHaveBeenCalledTimes(2)
  expect(sample).toHaveBeenCalledOnce()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
