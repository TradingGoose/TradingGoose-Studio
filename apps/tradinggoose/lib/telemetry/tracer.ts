import { SpanStatusCode, trace } from '@opentelemetry/api'
import { version } from '../../package.json'
import { isTelemetryDisabled } from '../environment'

export const telemetryResource = {
  'service.name': 'tradinggoose-studio',
  'service.version': version,
  'deployment.environment': process.env.NODE_ENV,
}

export function trackPlatformEvent(
  eventName: string,
  attributes: Record<string, string | number | boolean>
): void {
  if (isTelemetryDisabled()) return

  try {
    const span = trace.getTracer('tradinggoose-ai-platform', '1.0.0').startSpan(eventName, {
      attributes: {
        ...attributes,
        'event.name': eventName,
        'event.timestamp': Date.now(),
      },
    })
    span.setStatus({ code: SpanStatusCode.OK })
    span.end()
  } catch {}
}
