import { isTelemetryDisabled } from '@/lib/environment'
import { sensitiveTelemetryField } from '@/lib/security/redaction'
import { useGeneralStore } from '@/stores/settings/general/store'

const batch: Record<string, unknown>[] = []
let timer: ReturnType<typeof setTimeout> | undefined

export function canCollectClientTelemetry() {
  return (
    typeof window !== 'undefined' &&
    !isTelemetryDisabled() &&
    useGeneralStore.persist?.hasHydrated() &&
    useGeneralStore.getState().telemetryEnabled
  )
}

export function sendTelemetry(event: Record<string, unknown>) {
  if (!canCollectClientTelemetry()) return
  const body = JSON.stringify(event, (key, value) => {
    if (sensitiveTelemetryField.test(key)) return undefined
    return typeof value === 'string' && sensitiveTelemetryField.test(value) ? '[redacted]' : value
  })
  void fetch('/api/telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    // Fetch limits keepalive bodies to 64 KiB.
    keepalive: new Blob([body]).size <= 64 * 1024,
  }).catch(() => {})
}

export function flushTelemetry() {
  clearTimeout(timer)
  timer = undefined
  if (batch.length) {
    sendTelemetry({
      category: 'batch',
      action: 'client_events',
      events: batch.splice(0),
      timestamp: Date.now(),
    })
  }
}

export function queueTelemetry(category: string, action: string, data: Record<string, unknown>) {
  if (!canCollectClientTelemetry()) return
  batch.push({ ...data, category, action, timestamp: Date.now() })
  if (batch.length >= 50) flushTelemetry()
  else if (!timer) timer = setTimeout(flushTelemetry, 10_000)
}
