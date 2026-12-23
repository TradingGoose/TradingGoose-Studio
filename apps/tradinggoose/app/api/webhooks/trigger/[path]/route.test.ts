// @vitest-environment node
import { NextResponse } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockRequest } from '@/app/api/__test-utils__/utils'

let webhook: Record<string, unknown> | undefined
const workflow = {
  id: 'test-workflow-id',
  userId: 'test-user-id',
  pinnedApiKeyId: 'test-pinned-api-key-id',
}
const closeRedisConnectionMock = vi.fn().mockResolvedValue(undefined)
const acquireLockMock = vi.fn().mockResolvedValue(true)
const handleWhatsAppVerificationMock = vi.fn().mockResolvedValue(null)
const handleSlackChallengeMock = vi.fn().mockReturnValue(null)
const enqueuePendingExecutionMock = vi.fn().mockResolvedValue({
  pendingExecutionId: 'pending-webhook-1',
  billingScopeId: 'billing-scope-1',
})

const createWebhookProcessorMock = (findWebhookAndWorkflow: ReturnType<typeof vi.fn>) => ({
  checkUsageLimits: vi.fn(),
  findWebhookAndWorkflow,
  handleProviderChallenges: vi.fn(),
  mapDispatchGateResultToHttpResponse: vi.fn(),
  parseWebhookBody: vi.fn(),
  queueWebhookExecution: vi.fn(),
  verifyProviderAuth: vi.fn(),
})

vi.mock('@/lib/redis', () => ({
  closeRedisConnection: closeRedisConnectionMock,
  acquireLock: acquireLockMock,
  getRedisClient: vi.fn().mockReturnValue(null),
}))

vi.mock('@/lib/webhooks/utils', () => ({
  handleWhatsAppVerification: handleWhatsAppVerificationMock,
  handleSlackChallenge: handleSlackChallengeMock,
  verifyProviderWebhook: vi.fn().mockReturnValue(null),
}))

describe('Webhook Trigger API Route', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.doUnmock('@/lib/webhooks/processor')

    webhook = undefined

    vi.doMock('@tradinggoose/db', async () => {
      const query = {
        from: () => query,
        where: () => query,
        innerJoin: () => query,
        limit: () => {
          return webhook ? [{ webhook, workflow }] : []
        },
      }
      return { ...(await import('@tradinggoose/db/schema')), db: { select: () => query } }
    })
    vi.doMock('@/lib/trigger/settings', () => ({
      TriggerExecutionUnavailableError: class TriggerExecutionUnavailableError extends Error {
        constructor(
          message: string,
          public statusCode = 503
        ) {
          super(message)
          this.name = 'TriggerExecutionUnavailableError'
        }
      },
    }))

    vi.doMock('@/lib/api-key/service', () => ({
      getApiKeyOwnerUserId: vi
        .fn()
        .mockImplementation(async (pinnedApiKeyId: string | null | undefined) =>
          pinnedApiKeyId ? 'test-user-id' : null
        ),
    }))

    vi.doMock('@/lib/billing/settings', () => ({
      isBillingEnabledForRuntime: vi.fn().mockResolvedValue(false),
    }))

    vi.doMock('@/lib/execution/pending-execution', () => ({
      enqueuePendingExecution: (...args: any[]) => enqueuePendingExecutionMock(...args),
      isPendingExecutionLimitError: vi.fn(() => false),
    }))

    vi.doMock('@/lib/billing/workspace-billing', () => ({
      resolveWorkspaceBillingContext: vi.fn(),
    }))

    vi.doMock('@/lib/workflows/db-helpers', () => ({
      loadWorkflowFromNormalizedTables: vi.fn().mockResolvedValue({
        blocks: {},
        edges: [],
        loops: {},
        parallels: {},
        isFromNormalizedTables: true,
      }),
      blockExistsInDeployment: vi.fn().mockResolvedValue(true),
    }))

    acquireLockMock.mockResolvedValue(true)
    handleWhatsAppVerificationMock.mockResolvedValue(null)
    enqueuePendingExecutionMock.mockReset()
    enqueuePendingExecutionMock.mockResolvedValue({
      pendingExecutionId: 'pending-webhook-1',
      billingScopeId: 'billing-scope-1',
    })

    vi.spyOn(crypto, 'randomUUID').mockReturnValue('mock-uuid-12345')
  })

  const found = (provider: string, triggerId?: string) => ({
    webhook: { id: `${provider}-webhook`, provider, providerConfig: { triggerId } },
    workflow: { id: 'workflow-1' },
  })
  const callbackPath = 'microsoftteams-00000000-0000-4000-8000-000000000000'

  it.each([
    ['uncommitted Graph callback', 'POST', callbackPath, null, 200, false],
    [
      'committed Graph callback',
      'POST',
      'teams-path',
      found('microsoftteams', 'microsoftteams_chat_subscription'),
      200,
      false,
    ],
    ['generic webhook collision', 'POST', 'generic-path', found('generic'), 418, true],
    [
      'Teams outgoing webhook collision',
      'POST',
      'teams-outgoing-path',
      found('microsoftteams', 'microsoftteams_webhook'),
      418,
      true,
    ],
    ['monitor collision', 'POST', 'monitor-path', found('indicator'), 403, false],
    ['unknown path collision', 'POST', 'unknown-path', null, 404, false],
    ['GET callback collision', 'GET', callbackPath, null, 404, false],
  ] as const)(
    '%s follows its provider-specific route',
    { timeout: 10_000 },
    async (_name, method, path, findResult, status, parses) => {
      const findWebhookAndWorkflowMock = vi.fn().mockResolvedValue(findResult)
      const processor = createWebhookProcessorMock(findWebhookAndWorkflowMock)
      processor.parseWebhookBody.mockResolvedValue(new NextResponse('Parsed', { status: 418 }))
      vi.doMock('@/lib/webhooks/processor', () => processor)

      const req = createMockRequest(method)
      Object.defineProperty(req, 'url', {
        value: `http://localhost:3000/api/webhooks/trigger/${path}?validationToken=token%2Bvalue`,
      })
      const route = await import('@/app/api/webhooks/trigger/[path]/route')
      const response = await route[method](req, { params: Promise.resolve({ path }) })

      expect(response.status).toBe(status)
      expect(findWebhookAndWorkflowMock).toHaveBeenCalledOnce()
      expect(processor.parseWebhookBody).toHaveBeenCalledTimes(parses ? 1 : 0)
      if (status === 200) {
        expect(response.headers.get('content-type')).toBe('text/plain')
        await expect(response.text()).resolves.toBe('token+value')
      }
    }
  )

  describe('Microsoft Teams chat notification authentication', () => {
    const webhookId = 'teams-chat-webhook-id'

    beforeEach(() => {
      vi.doMock('@/lib/billing', () => ({
        checkServerSideUsageLimits: vi.fn().mockResolvedValue({ isExceeded: false }),
      }))

      webhook = {
        id: webhookId,
        provider: 'microsoftteams',
        path: 'teams-chat-path',
        isActive: true,
        providerConfig: { triggerId: 'microsoftteams_chat_subscription' },
        workflowId: 'test-workflow-id',
        blockId: 'teams-chat-trigger-id',
      }
    })

    it('queues a notification batch owned by the stored subscription', async () => {
      const body = {
        value: [
          { clientState: webhookId, subscriptionId: 'subscription-1', id: 'notification-1' },
          { clientState: webhookId, subscriptionId: 'subscription-1', id: 'notification-2' },
        ],
      }
      const request = createMockRequest('POST', body)
      const { POST } = await import('@/app/api/webhooks/trigger/[path]/route')

      const response = await POST(request, {
        params: Promise.resolve({ path: 'teams-chat-path' }),
      })

      expect(response.status).toBe(202)
      expect(enqueuePendingExecutionMock).toHaveBeenCalledOnce()
    })

    it.each([
      ['missing batch', { value: null }],
      ['empty batch', { value: [] }],
      ['missing client state', { value: [{ subscriptionId: 'subscription-1' }] }],
      ['non-string client state', { value: [{ clientState: { id: webhookId } }] }],
      ['forged client state', { value: [{ clientState: 'forged-webhook-id' }] }],
      [
        'mixed ownership',
        { value: [{ clientState: webhookId }, { clientState: 'forged-webhook-id' }] },
      ],
    ])('rejects a %s without queueing it', async (_name, body) => {
      const request = createMockRequest('POST', body)
      const { POST } = await import('@/app/api/webhooks/trigger/[path]/route')

      const response = await POST(request, {
        params: Promise.resolve({ path: 'teams-chat-path' }),
      })

      expect(response.status).toBe(401)
      await expect(response.text()).resolves.toBe('Unauthorized - Invalid client state')
      expect(enqueuePendingExecutionMock).not.toHaveBeenCalled()
    })
  })

  it('should handle 404 for non-existent webhooks', async () => {
    vi.doMock('@/lib/webhooks/processor', () =>
      createWebhookProcessorMock(vi.fn().mockResolvedValue(null))
    )

    const req = createMockRequest('POST', { event: 'test' })
    const params = Promise.resolve({ path: 'non-existent-path' })
    const { POST } = await import('@/app/api/webhooks/trigger/[path]/route')
    const response = await POST(req, { params })
    expect(response.status).toBe(404)
    const text = await response.text()
    expect(text).toMatch(/not found/i)
  }, 10000)

  describe('Generic Webhook Authentication', () => {
    // Mock billing and rate limiting dependencies
    beforeEach(() => {
      vi.doMock('@/lib/billing/core/subscription', () => ({
        getEffectiveSubscription: vi.fn().mockResolvedValue({
          billingTierId: 'tier_user_fixed',
          status: 'active',
          tier: {
            id: 'tier_user_fixed',
            ownerType: 'user',
          },
        }),
      }))

      vi.doMock('@/lib/billing', () => ({
        checkServerSideUsageLimits: vi.fn().mockResolvedValue(null),
      }))
    })

    async function post(
      providerConfig: { requireAuth: boolean; token?: string; secretHeaderName?: string },
      headers: Record<string, string> = {}
    ) {
      webhook = {
        id: 'generic-webhook-id',
        provider: 'generic',
        path: 'test-path',
        isActive: true,
        providerConfig,
        workflowId: workflow.id,
        blockId: 'generic-trigger-id',
        rateLimitCount: 100,
        rateLimitPeriod: 60,
      }
      const req = createMockRequest(
        'POST',
        { event: 'test', id: 'test-123' },
        { 'Content-Type': 'application/json', ...headers }
      )
      if (headers.Authorization)
        Object.defineProperty(req, 'url', {
          value: 'http://localhost:3000/api/webhooks/trigger/test-path?validationToken=collision',
        })
      const { POST } = await import('./route')
      return POST(req, { params: Promise.resolve({ path: 'test-path' }) })
    }

    it('should process generic webhook without authentication', { timeout: 10_000 }, async () => {
      const response = await post({ requireAuth: false })
      expect(response.status).toBe(200)
      expect((await response.json()).message).toBe('Webhook processed')
    })

    it('returns 503 when execution admission fails', async () => {
      enqueuePendingExecutionMock.mockRejectedValueOnce(new Error('Trigger admission failed'))
      const response = await post({ requireAuth: false })
      expect(response.status).toBe(503)
      await expect(response.json()).resolves.toEqual({ message: 'Internal server error' })
    })

    it('should authenticate with Bearer token when no custom header is configured', async () => {
      const response = await post(
        { requireAuth: true, token: 'test-token-123' },
        { Authorization: 'Bearer test-token-123' }
      )
      expect(response.status).toBe(200)
      expect(enqueuePendingExecutionMock).toHaveBeenCalledOnce()
    })

    it('should authenticate with custom header when configured', async () => {
      const response = await post(
        { requireAuth: true, token: 'secret-token-456', secretHeaderName: 'X-Custom-Auth' },
        { 'X-Custom-Auth': 'secret-token-456' }
      )
      expect(response.status).toBe(200)
    })

    it('should handle case insensitive Bearer token authentication', async () => {
      for (const scheme of ['Bearer', 'bearer', 'BEARER', 'BeArEr']) {
        const response = await post(
          { requireAuth: true, token: 'case-test-token' },
          { Authorization: `${scheme} case-test-token` }
        )
        expect(response.status).toBe(200)
      }
    })

    it('should handle case insensitive custom header authentication', async () => {
      for (const header of ['X-Secret-Key', 'x-secret-key', 'X-SECRET-KEY', 'x-Secret-Key']) {
        const response = await post(
          { requireAuth: true, token: 'custom-token-789', secretHeaderName: 'X-Secret-Key' },
          { [header]: 'custom-token-789' }
        )
        expect(response.status).toBe(200)
      }
    })

    it.each([
      ['wrong Bearer token', undefined, { Authorization: 'Bearer wrong-token' }],
      ['wrong custom header token', 'X-Auth-Key', { 'X-Auth-Key': 'wrong-token' }],
      ['missing authentication when required', undefined, {}],
      [
        'Bearer token when custom header is configured',
        'X-Only-Header',
        { Authorization: 'Bearer correct-token' },
      ],
      ['wrong custom header name', 'X-Expected-Header', { 'X-Wrong-Header': 'correct-token' }],
    ] satisfies [string, string | undefined, Record<string, string>][])(
      'should reject %s',
      async (_, secretHeaderName, headers) => {
        const response = await post(
          { requireAuth: true, token: 'correct-token', secretHeaderName },
          headers
        )
        expect(response.status).toBe(401)
        expect(await response.text()).toContain('Unauthorized - Invalid authentication token')
        expect(enqueuePendingExecutionMock).not.toHaveBeenCalled()
      }
    )

    it('should reject when auth is required but no token is configured', async () => {
      const response = await post({ requireAuth: true }, { Authorization: 'Bearer any-token' })
      expect(response.status).toBe(401)
      expect(await response.text()).toContain(
        'Unauthorized - Authentication required but not configured'
      )
      expect(enqueuePendingExecutionMock).not.toHaveBeenCalled()
    })
  })
})
