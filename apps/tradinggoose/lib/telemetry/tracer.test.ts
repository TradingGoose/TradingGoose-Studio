import { trace } from '@opentelemetry/api'
import { afterEach, expect, it, vi } from 'vitest'
import { trackPlatformEvent } from './tracer'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('stops calling an existing tracer after the global opt-out', () => {
  const getTracer = vi.spyOn(trace, 'getTracer')
  vi.stubEnv('NEXT_TELEMETRY_DISABLED', '0')
  trackPlatformEvent('platform.workflow.created', {})
  expect(getTracer).toHaveBeenCalledOnce()
  vi.stubEnv('NEXT_TELEMETRY_DISABLED', '1')
  trackPlatformEvent('platform.workflow.created', {})
  expect(getTracer).toHaveBeenCalledOnce()
})
