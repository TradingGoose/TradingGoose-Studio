import { NextRequest } from 'next/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { POST } from './route'

const send = vi.mocked(fetch)
const event = { category: 'batch', action: 'client_events', events: [{ duration: 42 }] }
const request = (body = JSON.stringify(event)) =>
  new NextRequest('http://localhost/api/telemetry', { method: 'POST', body })
beforeEach(() => {
  send.mockReset()
  vi.stubEnv('TELEMETRY_ENDPOINT', 'http://collector.test/v1/traces')
  vi.stubEnv('NEXT_TELEMETRY_DISABLED', '0')
})
afterEach(() => vi.unstubAllEnvs())

it('ignores telemetry before reading the body when globally disabled', async () => {
  vi.stubEnv('NEXT_TELEMETRY_DISABLED', '1')
  const req = request()
  expect(await (await POST(req)).json()).toEqual({ success: true, forwarded: false })
  expect(req.bodyUsed).toBe(false)
  expect(send).not.toHaveBeenCalled()
})

it.each([200, 503, new DOMException('timed out', 'TimeoutError')])(
  'reports one collector attempt: %s',
  async (outcome) => {
    vi.stubEnv('NEXT_PUBLIC_POSTHOG_DISABLED', '1')
    if (outcome instanceof Error) send.mockRejectedValueOnce(outcome)
    else send.mockResolvedValueOnce(new Response(null, { status: outcome }))
    const response = await POST(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ success: true, forwarded: outcome === 200 })
    expect(send).toHaveBeenCalledOnce()
    const span = JSON.parse(send.mock.calls[0][1]!.body as string).resourceSpans[0].scopeSpans[0]
      .spans[0]
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(span.name).toBe('batch.client_events')
    expect(span.endTimeUnixNano).toBe(span.startTimeUnixNano)
    expect(span.attributes).toContainEqual({
      key: 'events',
      value: { stringValue: '[{"duration":42}]' },
    })
  }
)

it('skips export when no collector is configured', async () => {
  vi.stubEnv('TELEMETRY_ENDPOINT', undefined)
  expect(await (await POST(request())).json()).toEqual({ success: true, forwarded: false })
  expect(send).not.toHaveBeenCalled()
})

it.each(['{', '{}', '{"category":"consent","action":"secret"}'])(
  'rejects malformed or sensitive telemetry: %s',
  async (body) => {
    expect((await POST(request(body))).status).toBe(400)
    expect(send).not.toHaveBeenCalled()
  }
)
