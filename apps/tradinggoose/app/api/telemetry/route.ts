import { randomBytes } from 'node:crypto'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { isTelemetryDisabled } from '@/lib/environment'
import { createLogger } from '@/lib/logs/console/logger'
import { sensitiveTelemetryField } from '@/lib/security/redaction'
import { telemetryResource } from '@/lib/telemetry/tracer'

const logger = createLogger('TelemetryAPI')
const telemetrySchema = z.looseObject({
  category: z.enum([
    'page_view',
    'feature_usage',
    'performance',
    'error',
    'workflow',
    'consent',
    'batch',
  ]),
  action: z.string().min(1),
})

function createAttributes(data: Record<string, unknown>) {
  return Object.entries(data)
    .filter(([key, value]) => key && value !== undefined && value !== null)
    .map(([key, value]) => ({
      key,
      value: { stringValue: typeof value === 'string' ? value : JSON.stringify(value) },
    }))
}

async function forwardToCollector(data: z.infer<typeof telemetrySchema>) {
  const endpoint = process.env.TELEMETRY_ENDPOINT
  if (!endpoint) return false

  try {
    const timestamp = (BigInt(Date.now()) * 1_000_000n).toString()
    const resource = { attributes: createAttributes(telemetryResource) }
    const span = {
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      name: `${data.category}.${data.action}`,
      kind: 1,
      startTimeUnixNano: timestamp,
      endTimeUnixNano: timestamp,
      attributes: createAttributes(data),
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] }),
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      logger.error('Telemetry collector returned error', {
        status: response.status,
        statusText: response.statusText,
      })
    }
    return response.ok
  } catch (error) {
    logger.error('Failed to send telemetry to collector', error)
    return false
  }
}

export async function POST(req: NextRequest) {
  if (isTelemetryDisabled()) {
    return NextResponse.json({ success: true, forwarded: false })
  }

  try {
    let eventData
    try {
      eventData = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON in request body' }, { status: 400 })
    }

    const event = telemetrySchema.safeParse(eventData)
    if (!event.success || sensitiveTelemetryField.test(JSON.stringify(eventData))) {
      return NextResponse.json(
        { error: 'Invalid telemetry data format or contains sensitive information' },
        { status: 400 }
      )
    }

    const forwarded = await forwardToCollector(event.data)
    return NextResponse.json({ success: true, forwarded })
  } catch (error) {
    logger.error('Error processing telemetry event', error)
    return NextResponse.json({ error: 'Failed to process telemetry event' }, { status: 500 })
  }
}
