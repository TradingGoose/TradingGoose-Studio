import { DiagConsoleLogger, DiagLogLevel, diag } from '@opentelemetry/api'
import { drainCopilotWork } from './lib/copilot/agent/lifecycle'
import { isTelemetryDisabled } from './lib/environment'
import { createLogger } from './lib/logs/console/logger'
import { telemetryResource } from './lib/telemetry/tracer'

const logger = createLogger('OTelInstrumentation')

const SAMPLE_RATE = 0.1

const telemetryState = globalThis as typeof globalThis & {
  __TRADINGGOOSE_OTEL__?: {
    initialized: boolean
    shutdownRegistered: boolean
    shutdown?: () => Promise<void>
  }
}

export async function register() {
  const state = (telemetryState.__TRADINGGOOSE_OTEL__ ??= {
    initialized: false,
    shutdownRegistered: false,
  })

  if (process.env.NODE_ENV === 'production' && !state.shutdownRegistered) {
    let stopping = false
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const listeners = process.listeners(signal)
      if (!listeners.length) continue
      // Next closes its listener and drains HTTP requests and after() callbacks on this signal.
      for (const listener of listeners) process.off(signal, listener)
      process.on(signal, async () => {
        if (stopping) return
        stopping = true
        await drainCopilotWork()
        await state.shutdown?.()
        for (const listener of listeners) listener.call(process, signal)
      })
      state.shutdownRegistered = true
    }
  }
  const endpoint = process.env.TELEMETRY_ENDPOINT
  if (isTelemetryDisabled() || !endpoint || state.initialized) return

  try {
    diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.ERROR)

    const [
      { OTLPTraceExporter },
      { resourceFromAttributes },
      { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler },
      { NodeTracerProvider },
    ] = await Promise.all([
      import('@opentelemetry/exporter-trace-otlp-http'),
      import('@opentelemetry/resources'),
      import('@opentelemetry/sdk-trace-base'),
      import('@opentelemetry/sdk-trace-node'),
    ])

    const exporter = new OTLPTraceExporter({
      url: endpoint,
      // Fail before the batch deadline and avoid stale sockets after serverless suspension.
      timeoutMillis: 5000,
      keepAlive: false,
    })

    const provider = new NodeTracerProvider({
      resource: resourceFromAttributes({
        ...telemetryResource,
        'service.namespace': 'tradinggoose-ai-platform',
        'telemetry.sdk.name': 'opentelemetry',
        'telemetry.sdk.language': 'nodejs',
      }),
      sampler: new ParentBasedSampler({
        root: new TraceIdRatioBasedSampler(SAMPLE_RATE),
      }),
      spanProcessors: [new BatchSpanProcessor(exporter, { exportTimeoutMillis: 10000 })],
    })

    provider.register()

    state.initialized = true
    state.shutdown = async () => {
      try {
        await provider.shutdown()
        logger.info('OpenTelemetry SDK shut down successfully')
      } catch (error) {
        logger.error('Error shutting down OpenTelemetry SDK', error)
      } finally {
        state.initialized = false
      }
    }

    if (!state.shutdownRegistered) {
      process.once('SIGTERM', () => void state.shutdown?.())
      process.once('SIGINT', () => void state.shutdown?.())
      state.shutdownRegistered = true
    }

    logger.info('OpenTelemetry instrumentation initialized')
  } catch (error) {
    logger.error('Failed to initialize OpenTelemetry instrumentation', error)
  }
}
