import { isTelemetryDisabled } from '@/lib/environment'
import type { ClientTelemetryEvent, ClientTelemetryPayload } from '@/lib/telemetry/events'
import { useGeneralStore } from '@/stores/settings/general/store'

const batch: ClientTelemetryEvent[] = []
let timer: ReturnType<typeof setTimeout> | undefined
let inFlightKeepaliveBytes = 0

export function canCollectClientTelemetry() {
  if (
    typeof window === 'undefined' ||
    isTelemetryDisabled() ||
    !useGeneralStore.persist?.hasHydrated()
  ) {
    return false
  }
  const { telemetryUserId, telemetryEnabled } = useGeneralStore.getState()
  return !!telemetryUserId && telemetryEnabled
}

export async function sendTelemetry(event: ClientTelemetryPayload, exiting = false) {
  if (!canCollectClientTelemetry()) return
  const body = JSON.stringify(event)
  const bytes = exiting ? new Blob([body]).size : 0
  const keepalive = exiting && inFlightKeepaliveBytes + bytes <= 64 * 1024
  if (keepalive) inFlightKeepaliveBytes += bytes
  try {
    const response = await fetch('/api/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive,
    })
    if (keepalive) await response.arrayBuffer()
  } catch {
    // Telemetry delivery is best effort.
  } finally {
    if (keepalive) inFlightKeepaliveBytes -= bytes
  }
}

export function flushTelemetry(exiting = false) {
  clearTimeout(timer)
  timer = undefined
  if (batch.length) {
    void sendTelemetry(
      { category: 'batch', action: 'client_events', events: batch, timestamp: Date.now() },
      exiting
    )
    batch.length = 0
  }
}

export function queueTelemetry(event: ClientTelemetryEvent, exiting = false) {
  if (!canCollectClientTelemetry()) return
  batch.push({ ...event, timestamp: Date.now() })
  if (batch.length >= 50) flushTelemetry(exiting)
  else if (!timer) timer = setTimeout(flushTelemetry, 10_000)
}
