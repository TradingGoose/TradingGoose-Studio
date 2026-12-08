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
      static supportedEntryTypes = ['layout-shift', 'largest-contentful-paint', 'first-input']
      observe = observe
      disconnect = disconnect
      takeRecords = takeRecords
      constructor(callback: (list: { getEntries: () => object[] }) => void) {
        deliver = (entries) => callback({ getEntries: () => entries })
      }
    }
  )
  const sample = vi.spyOn(Math, 'random').mockReturnValue(0)
  vi.spyOn(performance, 'now').mockReturnValue(100)
  const grant = (allowed: boolean) => {
    vi.mocked(canCollectClientTelemetry).mockReturnValue(allowed)
    useGeneralStore.setState({ telemetryEnabled: allowed })
  }
  const shift = (value: number, hadRecentInput = false, startTime = 100) => ({
    entryType: 'layout-shift',
    startTime,
    value,
    hadRecentInput,
  })
  const restore = () =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  await import('./instrumentation-client')
  window.dispatchEvent(new Event('load'))
  expect(observe).not.toHaveBeenCalled()
  grant(true)
  expect(observe).toHaveBeenCalledWith({ type: 'layout-shift', buffered: true })
  deliver([
    shift(1, false, 99),
    { entryType: 'largest-contentful-paint', startTime: 99 },
    { entryType: 'first-input', startTime: 99, processingStart: 104 },
  ])
  expect(queueTelemetry).not.toHaveBeenCalled()
  deliver([
    shift(0.25),
    { entryType: 'largest-contentful-paint', startTime: 101 },
    { entryType: 'first-input', startTime: 102, processingStart: 105 },
  ])
  expect(queueTelemetry).toHaveBeenCalledWith(
    expect.objectContaining({ label: 'FID', value: 3 }),
    false
  )
  expect(queueTelemetry).toHaveBeenCalledWith(
    expect.objectContaining({ label: 'LCP', value: 101 }),
    false
  )
  takeRecords.mockReturnValueOnce([shift(0.125), shift(1, true), shift(1, false, 99)])
  window.dispatchEvent(new Event('pagehide'))
  expect(queueTelemetry).toHaveBeenLastCalledWith(
    expect.objectContaining({ label: 'CLS', value: 0.375 }),
    true
  )
  expect(flushTelemetry).toHaveBeenLastCalledWith(true)
  expect(disconnect).toHaveBeenCalledOnce()
  window.dispatchEvent(new Event('pageshow'))
  expect(observe).toHaveBeenCalledTimes(3)
  restore()
  expect(observe).toHaveBeenCalledTimes(6)
  expect(observe).toHaveBeenCalledWith({ type: 'layout-shift', buffered: false })
  takeRecords.mockReturnValueOnce([shift(0.5)])
  window.dispatchEvent(new Event('pagehide'))
  expect(queueTelemetry).toHaveBeenLastCalledWith(
    expect.objectContaining({ label: 'CLS', value: 0.5 }),
    true
  )
  grant(false)
  restore()
  expect(observe).toHaveBeenCalledTimes(6)
  expect(sample).toHaveBeenCalledOnce()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
