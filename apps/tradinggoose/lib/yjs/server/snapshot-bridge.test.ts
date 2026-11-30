/**
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockDbTransaction, mockFetch, mockInspect, mockSettle, mockLogger } = vi.hoisted(() => ({
  mockDbTransaction: vi.fn(),
  mockFetch: vi.fn(),
  mockInspect: vi.fn(),
  mockSettle: vi.fn(),
  mockLogger: {
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('@tradinggoose/db', () => ({
  db: { transaction: mockDbTransaction },
}))

vi.mock('@/lib/yjs/server/mutation-idempotency', async (original) => ({
  ...(await original<object>()),
  inspectRealtimeMutation: mockInspect,
  settleRealtimeMutation: mockSettle,
}))

vi.mock('@/lib/env', () => ({
  env: { INTERNAL_API_SECRET: 'internal-secret' },
  getInternalRealtimeUrl: () => 'http://socket.test',
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: vi.fn(() => mockLogger),
}))

beforeEach(() => {
  vi.resetModules()
  mockFetch.mockReset()
  mockInspect.mockReset().mockResolvedValue(null)
  mockSettle.mockReset().mockResolvedValue(JSON.stringify({ success: false }))
  mockDbTransaction.mockReset()
  mockLogger.warn.mockReset()
  mockLogger.error.mockReset()
  vi.stubGlobal('fetch', mockFetch)
})

describe('runYjsDrainFencedTransaction', () => {
  it('drains normalized targets inside the shared transaction fence', async () => {
    const events: string[] = []
    const tx = {
      execute: vi.fn(async () => {
        events.push('lock')
        return []
      }),
    }
    mockFetch.mockImplementation(async () => {
      events.push('drain')
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    })
    const { runYjsDrainFencedTransaction } = await import('./snapshot-bridge')

    await runYjsDrainFencedTransaction(
      { sessionIds: ['watchlist-1'] },
      async () => void events.push('mutation'),
      tx as unknown as Parameters<typeof runYjsDrainFencedTransaction>[2]
    )

    expect(mockDbTransaction).not.toHaveBeenCalled()
    expect(events.slice(-2)).toEqual(['drain', 'mutation'])
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(JSON.parse(String(mockFetch.mock.calls[0]?.[1].body))).toEqual({
      sessionIds: ['watchlist-1'],
      workspaceIds: [],
    })
  })

  it('normalizes an unavailable realtime drain to the saved-entity contract', async () => {
    vi.useFakeTimers()
    mockDbTransaction.mockImplementation((run) =>
      run({ execute: vi.fn(async () => [] as unknown[]) })
    )
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    const { runYjsDrainFencedTransaction } = await import('./snapshot-bridge')

    const drained = expect(
      runYjsDrainFencedTransaction({ sessionIds: ['watchlist-1'] }, vi.fn())
    ).rejects.toMatchObject({
      name: 'SavedEntityRealtimeRequiredError',
      status: 503,
    })
    await vi.runAllTimersAsync()

    await drained
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })
})

afterEach(() => {
  vi.useRealTimers()
})

const applyEntityState = async (fields: Record<string, unknown>) =>
  (await import('./snapshot-bridge')).applyEntityStateInSocketServer(
    'watchlist-1',
    'watchlist',
    'workspace-1',
    'user-1',
    fields
  )

describe('applyEntityStateInSocketServer', () => {
  it('posts watchlist entity fields and returns the canonical persisted fields', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal)
    const persistedFields = {
      settings: { showLogo: true, showTicker: true, showDescription: false },
      items: [],
    }
    mockFetch
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 35_000))
        throw new DOMException('Timed out', 'TimeoutError')
      })
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, fields: persistedFields }), { status: 200 })
      )

    const request = expect(applyEntityState(persistedFields)).resolves.toEqual(persistedFields)
    await vi.advanceTimersByTimeAsync(35_000)
    await vi.advanceTimersByTimeAsync(250)
    await request

    expect(timeout).toHaveBeenNthCalledWith(1, 35_000)
    timeout.mockRestore()
    const [url, init] = mockFetch.mock.calls[1]
    expect(url).toBe('http://socket.test/internal/yjs/entities/watchlist-1/apply-state')
    expect(init).toMatchObject({ method: 'POST', signal: expect.any(AbortSignal) })
    const firstHeaders = new Headers(mockFetch.mock.calls[0]![1].headers)
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    expect(headers).toMatchObject({
      'content-type': 'application/json',
      'x-internal-secret': 'internal-secret',
      'x-yjs-actor-user-id': 'user-1',
      'x-yjs-deadline': '1035000',
      'x-yjs-request-id': expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      ),
    })
    expect(firstHeaders.get('x-yjs-request-id')).toBe(headers['x-yjs-request-id'])
    expect(firstHeaders.get('x-yjs-deadline')).toBe(headers['x-yjs-deadline'])
    expect(JSON.parse(String(init.body))).toEqual({
      entityKind: 'watchlist',
      workspaceId: 'workspace-1',
      fields: persistedFields,
    })
  })

  it('preserves structured dashboard mutation errors', async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'Invalid',
          code: 'invalid_dashboard_layout_edit',
          retryable: true,
        }),
        { status: 422 }
      )
    )
    const { applyDashboardStructureMutationInSocketServer } = await import('./snapshot-bridge')
    await expect(
      applyDashboardStructureMutationInSocketServer({
        entityId: 'layout-1',
        workspaceId: 'workspace-1',
        ownerUserId: 'user-1',
        mutation: null,
      })
    ).rejects.toMatchObject({ status: 422, code: 'invalid_dashboard_layout_edit', retryable: true })
  })

  it.each([
    ['missing fields', { success: true }],
    ['null fields', { success: true, fields: null }],
    ['array fields', { success: true, fields: [] }],
    ['primitive fields', { success: true, fields: 'not-an-object' }],
  ])('rejects malformed success responses with %s', async (_label, payload) => {
    mockFetch.mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200 }))

    await expect(applyEntityState({})).rejects.toThrow(
      'Socket server returned malformed entity fields'
    )
  })
})

it.each([
  { kind: 'entity', committed: false },
  { kind: 'dashboard', committed: false },
  { kind: 'entity', committed: true },
  { kind: 'dashboard', committed: true },
])(
  'uses a completed $kind receipt before HTTP backoff (committed: $committed)',
  async ({ kind, committed }) => {
    vi.useFakeTimers()
    const started = Date.now()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal)
    const bridge = await import('./snapshot-bridge')
    const { createDefaultDashboardLayoutProjection } = await import('@/widgets/layout-document')
    const fields = { description: 'Committed', content: 'Saved text' }
    const content = createDefaultDashboardLayoutProjection()
    const raw = kind === 'entity' ? fields : content
    const response = { status: 500, body: { error: 'Write failed' } }
    const receipt = JSON.stringify(committed ? raw : { success: false, response })
    mockFetch.mockImplementation(async () =>
      Response.json(response.body, { status: response.status })
    )
    mockInspect.mockResolvedValue(receipt)
    mockSettle.mockResolvedValue(receipt)
    const operation =
      kind === 'entity'
        ? bridge.applyEntityStateInSocketServer('skill-1', 'skill', 'workspace-1', 'user-1', fields)
        : bridge.applyDashboardLayoutEditInSocketServer({
            entityId: 'layout-1',
            workspaceId: 'workspace-1',
            ownerUserId: 'user-1',
            entityDocument: 'layout',
            removedPanelIds: [],
            expectedReviewBaseStateHash: 'reviewed',
          })
    let outcome: { value?: unknown; error?: unknown } | undefined
    const settled = operation.then(
      (value) => {
        outcome = { value }
      },
      (error) => {
        outcome = { error }
      }
    )
    try {
      await vi.runAllTimersAsync()
      await settled
      expect(Date.now() - started).toBe(0)
      expect(mockFetch).toHaveBeenCalledOnce()
      expect(mockInspect).toHaveBeenCalledOnce()
      expect(mockSettle).toHaveBeenCalledOnce()
      expect(mockInspect).toHaveBeenCalledWith(mockSettle.mock.calls[0]![0])
      if (committed) expect(outcome).toEqual({ value: raw })
      else
        expect(outcome).toMatchObject({
          error: { status: response.status, message: response.body.error },
        })
    } finally {
      timeout.mockRestore()
      await settled
    }
  }
)

describe.each(['entity', 'layout', 'widget', 'structure'] as const)(
  '%s mutation settlement',
  (kind) => {
    it.each([true, false])(
      'waits for confirmation after expiry (committed: %s)',
      async (committed) => {
        vi.useFakeTimers()
        const timeout = vi
          .spyOn(AbortSignal, 'timeout')
          .mockReturnValue(new AbortController().signal)
        const bridge = await import('./snapshot-bridge')
        const { createDefaultDashboardLayoutProjection } = await import('@/widgets/layout-document')
        const content = createDefaultDashboardLayoutProjection()
        const fields = { description: 'Committed', content: 'Saved text' }
        const raw = kind === 'entity' ? fields : kind === 'structure' ? null : content
        let confirm!: () => void
        const receipt = new Promise<void>((resolve) => (confirm = resolve))
        mockFetch.mockRejectedValue(new DOMException('Response expired', 'TimeoutError'))
        mockSettle
          .mockRejectedValueOnce(new Error('Confirmation read failed'))
          .mockImplementationOnce(async () => {
            await receipt
            return JSON.stringify(committed ? raw : { success: false })
          })
        const layout = {
          entityId: 'layout-1',
          workspaceId: 'workspace-1',
          ownerUserId: 'user-1',
          expectedReviewBaseStateHash: 'reviewed',
        }
        const operation =
          kind === 'entity'
            ? bridge.applyEntityStateInSocketServer(
                'skill-1',
                'skill',
                'workspace-1',
                'user-1',
                fields
              )
            : kind === 'layout'
              ? bridge.applyDashboardLayoutEditInSocketServer({
                  ...layout,
                  entityDocument: 'layout',
                  removedPanelIds: [],
                })
              : kind === 'widget'
                ? bridge.applyDashboardWidgetEditInSocketServer({
                    ...layout,
                    panelId: 'panel-1',
                    patch: { params: {} },
                  })
                : bridge.applyDashboardStructureMutationInSocketServer({ ...layout, mutation: {} })
        let outcome: { value?: unknown; error?: unknown } | undefined
        const settled = operation.then(
          (value) => {
            outcome = { value }
          },
          (error) => {
            outcome = { error }
          }
        )
        try {
          await vi.advanceTimersByTimeAsync((kind === 'entity' ? 40_000 : 70_000) + 500)
          expect(outcome).toBeUndefined()
          expect(mockSettle).toHaveBeenCalledTimes(2)
          const headers = mockFetch.mock.calls.map(([, init]) => new Headers(init.headers))
          expect(new Set(headers.map((value) => value.get('x-yjs-request-id'))).size).toBe(1)
          expect(new Set(headers.map((value) => value.get('x-yjs-deadline'))).size).toBe(1)
          const [url, init] = mockFetch.mock.calls[0]!
          const { createRealtimeMutation } = await import('./mutation-idempotency')
          expect(mockSettle).toHaveBeenLastCalledWith(
            createRealtimeMutation({
              requestId: headers[0]!.get('x-yjs-request-id')!,
              deadline: headers[0]!.get('x-yjs-deadline')!,
              method: 'POST',
              pathname: new URL(url).pathname,
              actorUserId: 'user-1',
              body: JSON.parse(init.body),
            }),
            JSON.stringify({ success: false })
          )
          confirm()
          await settled
          if (committed) expect(outcome).toEqual({ value: kind === 'structure' ? undefined : raw })
          else
            expect(outcome).toMatchObject({
              error: expect.objectContaining({ message: 'Response expired' }),
            })
        } finally {
          confirm()
          await settled
          timeout.mockRestore()
        }
      }
    )
  }
)

describe('applyWorkflowPatchInSocketServer', () => {
  it.each([true, false])(
    'confirms a lost response before reporting commit %s',
    async (committed) => {
      mockFetch.mockRejectedValueOnce(new TypeError('response lost'))
      mockSettle.mockResolvedValueOnce(JSON.stringify({ success: committed }))
      const { applyWorkflowPatchInSocketServer } = await import('./snapshot-bridge')
      const patch = { variables: {} }
      const result = applyWorkflowPatchInSocketServer('workflow-1', 'user-1', patch)
      if (committed) await expect(result).resolves.toBeUndefined()
      else await expect(result).rejects.toThrow('response lost')
      expect(mockFetch).toHaveBeenCalledOnce()
      expect(mockSettle).toHaveBeenCalledOnce()
      const headers = new Headers(mockFetch.mock.calls[0]![1].headers)
      const { createRealtimeMutation } = await import('./mutation-idempotency')
      expect(mockSettle).toHaveBeenCalledWith(
        createRealtimeMutation({
          requestId: headers.get('x-yjs-request-id')!,
          deadline: headers.get('x-yjs-deadline')!,
          method: 'POST',
          pathname: '/internal/yjs/workflows/workflow-1/apply-state',
          actorUserId: 'user-1',
          body: patch,
        }),
        JSON.stringify({ success: false })
      )
    }
  )

  it.each(['received', 'lost'] as const)(
    'restores a socket writer’s stale review after a %s response without replaying the patch',
    async (delivery) => {
      const response = {
        status: 409,
        body: {
          error: 'This reviewed Copilot edit is stale because the target changed after review.',
          code: 'stale_server_tool_review',
          hint: 'Ask Copilot to read the current target and prepare the edit again.',
          retryable: true,
        },
      }
      if (delivery === 'received')
        mockFetch.mockResolvedValueOnce(Response.json(response.body, { status: response.status }))
      else mockFetch.mockRejectedValueOnce(new TypeError('Response lost'))
      mockSettle
        .mockRejectedValueOnce(new Error('Confirmation read failed'))
        .mockResolvedValueOnce(JSON.stringify({ success: false, response }))
      const { applyWorkflowPatchInSocketServer } = await import('./snapshot-bridge')
      await expect(
        applyWorkflowPatchInSocketServer('workflow-1', 'user-1', {
          variables: {},
          expectedReviewBaseStateHash: 'reviewed',
        })
      ).rejects.toMatchObject({
        status: response.status,
        message: response.body.error,
        code: response.body.code,
        hint: response.body.hint,
        retryable: response.body.retryable,
      })
      expect(mockFetch).toHaveBeenCalledOnce()
      expect(mockSettle).toHaveBeenCalledTimes(2)
      expect(mockFetch.mock.calls[0]![1].signal).toBeUndefined()
    }
  )

  it.each(['pending', 'absent', 'read failure'] as const)(
    'retries transient admission while its receipt is %s',
    async (receipt) => {
      vi.useFakeTimers()
      if (receipt === 'pending')
        mockInspect.mockRejectedValueOnce(
          Object.assign(new Error('Still running'), { status: 425 })
        )
      else if (receipt === 'read failure')
        mockInspect.mockRejectedValueOnce(new Error('Read failed'))
      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: 'Drain active' }), { status: 425 })
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }))

      const { applyWorkflowPatchInSocketServer } = await import('./snapshot-bridge')
      const applied = applyWorkflowPatchInSocketServer('workflow-1', 'user-1', { variables: {} })
      await vi.runAllTimersAsync()

      await expect(applied).resolves.toBeUndefined()
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(mockInspect).toHaveBeenCalledOnce()
      expect(mockSettle).not.toHaveBeenCalled()
      const first = new Headers(mockFetch.mock.calls[0]![1].headers)
      const second = new Headers(mockFetch.mock.calls[1]![1].headers)
      expect(second.get('x-yjs-request-id')).toBe(first.get('x-yjs-request-id'))
      expect(second.get('x-yjs-deadline')).toBe(first.get('x-yjs-deadline'))
    }
  )

  it('confirms a non-retried transport failure through the existing settlement path', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const { applyWorkflowPatchInSocketServer } = await import('./snapshot-bridge')
    await expect(
      applyWorkflowPatchInSocketServer('workflow-1', 'user-1', { variables: {} })
    ).rejects.toThrow('fetch failed')
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(mockInspect).not.toHaveBeenCalled()
    expect(mockSettle).toHaveBeenCalledOnce()
  })
})

describe('refreshEntityListSession', () => {
  it('keeps entity-list fanout best-effort', async () => {
    vi.useFakeTimers()
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))
    const { refreshEntityListSession } = await import('./snapshot-bridge')
    const refresh = refreshEntityListSession('skill', 'workspace-1')
    await vi.runAllTimersAsync()

    await expect(refresh).resolves.toBeUndefined()
    expect(mockFetch).toHaveBeenCalledTimes(3)
  })
})
