import { canCollectClientTelemetry, flushTelemetry, queueTelemetry } from './lib/telemetry/client'
import { useGeneralStore } from './stores/settings/general/store'

let vitalsObserver: PerformanceObserver | undefined
let clsValue = 0

function trackError(action: string, message: string) {
  queueTelemetry('error', action, { message, url: window.location.pathname })
}

function trackVital(label: string, value: number, entryType: string) {
  queueTelemetry('performance', 'web_vital', { label, value, entryType })
}

useGeneralStore.subscribe(({ telemetryEnabled }) => {
  if (!telemetryEnabled) {
    flushTelemetry()
    clsValue = 0
    vitalsObserver?.takeRecords()
  }
})

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushTelemetry()
})
window.addEventListener('pagehide', () => {
  if (clsValue > 0) {
    trackVital('CLS', clsValue, 'layout-shift')
    clsValue = 0
  }
  vitalsObserver?.disconnect()
  flushTelemetry()
})

window.addEventListener('error', (event) => {
  if (!event.defaultPrevented) trackError('unhandled_error', event.message)
})
window.addEventListener(
  'unhandledrejection',
  (event) => {
    const error = event.reason
    if (
      error instanceof Error &&
      (error.name === 'Canceled' ||
        error.message === 'Canceled' ||
        error.message === 'Canceled: Canceled') &&
      error.stack?.includes('monaco-editor')
    ) {
      event.stopImmediatePropagation()
      event.preventDefault()
      return
    }
    if (!event.defaultPrevented) {
      trackError('unhandled_rejection', error instanceof Error ? error.message : String(error))
    }
  },
  { capture: true }
)

window.addEventListener(
  'load',
  () => {
    if (
      !canCollectClientTelemetry() ||
      typeof PerformanceObserver === 'undefined' ||
      Math.random() >= 0.1
    )
      return
    let lcpTracked = false
    vitalsObserver = new PerformanceObserver((list) => {
      if (!canCollectClientTelemetry()) return
      const lcp = list.getEntriesByType('largest-contentful-paint').at(-1)
      if (lcp && !lcpTracked) {
        lcpTracked = true
        trackVital('LCP', lcp.startTime, lcp.entryType)
      }
      for (const entry of list.getEntries()) {
        if (entry.entryType === 'layout-shift') {
          const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number }
          if (!shift.hadRecentInput) clsValue += shift.value
        } else if (entry.entryType === 'first-input') {
          trackVital(
            'FID',
            (entry as PerformanceEventTiming).processingStart - entry.startTime,
            entry.entryType
          )
        }
      }
    })
    for (const type of ['largest-contentful-paint', 'layout-shift', 'first-input']) {
      if (PerformanceObserver.supportedEntryTypes.includes(type)) {
        vitalsObserver.observe({ type, buffered: true })
      }
    }
  },
  { once: true }
)
