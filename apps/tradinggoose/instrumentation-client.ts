import { canCollectClientTelemetry, flushTelemetry, queueTelemetry } from './lib/telemetry/client'
import { useGeneralStore } from './stores/settings/general/store'

let vitalsObserver: PerformanceObserver | undefined
let clsValue = 0
let lcpTracked = false
let pageHidden = false
let sampled = false
let consentStart = canCollectClientTelemetry() ? performance.now() : undefined

function trackVital(label: 'LCP' | 'CLS' | 'FID', value: number) {
  queueTelemetry({ category: 'performance', action: 'web_vital', label, value }, pageHidden)
}

function recordVitals(entries: PerformanceEntry[]) {
  if (consentStart === undefined || !canCollectClientTelemetry()) return
  let lastPaint: PerformanceEntry | undefined
  for (const entry of entries) {
    if (entry.startTime < consentStart) continue
    if (entry.entryType === 'largest-contentful-paint') {
      lastPaint = entry
    } else if (entry.entryType === 'layout-shift') {
      const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number }
      if (!shift.hadRecentInput) clsValue += shift.value
    } else if (entry.entryType === 'first-input') {
      trackVital('FID', (entry as PerformanceEventTiming).processingStart - entry.startTime)
    }
  }
  if (lastPaint && !lcpTracked) {
    lcpTracked = true
    trackVital('LCP', lastPaint.startTime)
  }
}

function observeVitals(buffered: boolean) {
  if (!sampled || pageHidden || !canCollectClientTelemetry()) return
  vitalsObserver ??= new PerformanceObserver((list) => recordVitals(list.getEntries()))
  for (const type of ['largest-contentful-paint', 'layout-shift', 'first-input']) {
    if (PerformanceObserver.supportedEntryTypes.includes(type)) {
      vitalsObserver.observe({ type, buffered })
    }
  }
}

useGeneralStore.subscribe(() => {
  if (canCollectClientTelemetry()) {
    if (consentStart !== undefined) return
    consentStart = performance.now()
    observeVitals(true)
  } else if (consentStart !== undefined) {
    consentStart = undefined
    flushTelemetry()
    clsValue = 0
    vitalsObserver?.disconnect()
  }
})

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushTelemetry(true)
})
window.addEventListener('pagehide', () => {
  pageHidden = true
  if (vitalsObserver) {
    recordVitals(vitalsObserver.takeRecords())
    if (clsValue > 0) trackVital('CLS', clsValue)
    clsValue = 0
    lcpTracked = false
    vitalsObserver.disconnect()
  }
  flushTelemetry(true)
})
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    pageHidden = false
    observeVitals(false)
  }
})

window.addEventListener('error', (event) => {
  if (!event.defaultPrevented) queueTelemetry({ category: 'error', action: 'unhandled_error' })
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
    if (!event.defaultPrevented)
      queueTelemetry({ category: 'error', action: 'unhandled_rejection' })
  },
  { capture: true }
)

window.addEventListener(
  'load',
  () => {
    sampled = typeof PerformanceObserver !== 'undefined' && Math.random() < 0.1
    observeVitals(true)
  },
  { once: true }
)
