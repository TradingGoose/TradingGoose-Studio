/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_COPILOT_SETTINGS } from '@/lib/copilot/settings'
import { ADMIN_ERROR_CODES } from '@/app/admin/constants'

const {
  mockBackfillDefaultUserSubscriptions,
  mockGetSystemAdminAccess,
  mockClaimFirstSystemAdmin,
  mockGetBillingGateState,
  mockGetResolvedSystemSettings,
  mockIsBillingConfigurationReady,
  mockIsTriggerConfigurationReady,
  mockUpsertSystemSettings,
  mockLogger,
  MockTriggerExecutionBusyError,
} = vi.hoisted(() => ({
  mockBackfillDefaultUserSubscriptions: vi.fn(),
  mockGetSystemAdminAccess: vi.fn(),
  mockClaimFirstSystemAdmin: vi.fn(),
  mockGetBillingGateState: vi.fn(),
  mockGetResolvedSystemSettings: vi.fn(),
  mockIsBillingConfigurationReady: vi.fn(),
  mockIsTriggerConfigurationReady: vi.fn(),
  mockUpsertSystemSettings: vi.fn(),
  mockLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
  MockTriggerExecutionBusyError: class TriggerExecutionBusyError extends Error {
    code = 'trigger_execution_busy' as const

    constructor() {
      super('Trigger.dev execution mode cannot change while executions are queued or running.')
      this.name = 'TriggerExecutionBusyError'
    }
  },
}))

vi.mock('@/lib/admin/access', () => ({
  claimFirstSystemAdmin: mockClaimFirstSystemAdmin,
  getSystemAdminAccess: mockGetSystemAdminAccess,
}))

vi.mock('@/lib/billing/core/subscription', () => ({
  backfillDefaultUserSubscriptions: mockBackfillDefaultUserSubscriptions,
}))

vi.mock('@/lib/billing/settings', () => ({
  getBillingGateState: mockGetBillingGateState,
  isBillingConfigurationReady: mockIsBillingConfigurationReady,
}))

vi.mock('@/lib/trigger/settings', () => ({
  isTriggerConfigurationReady: mockIsTriggerConfigurationReady,
}))

vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => mockLogger,
}))

vi.mock('@/lib/system-settings/service', () => ({
  getResolvedSystemSettings: mockGetResolvedSystemSettings,
  TriggerExecutionBusyError: MockTriggerExecutionBusyError,
  upsertSystemSettings: mockUpsertSystemSettings,
}))

describe('/api/admin/system-settings route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()

    mockGetSystemAdminAccess.mockResolvedValue({
      session: { activeOrganizationId: null },
      user: { id: 'user-1' },
      userId: 'user-1',
      isAuthenticated: true,
      isSystemAdmin: false,
      canBootstrapSystemAdmin: true,
    })
    mockClaimFirstSystemAdmin.mockResolvedValue(true)
    mockGetBillingGateState.mockResolvedValue({
      billingEnabled: true,
      stripeConfigured: true,
    })
    mockIsBillingConfigurationReady.mockResolvedValue(true)
    mockIsTriggerConfigurationReady.mockResolvedValue(true)
    mockGetResolvedSystemSettings.mockResolvedValue({
      settings: null,
      registrationMode: 'open',
      billingEnabled: true,
      triggerDevEnabled: true,
      allowPromotionCodes: false,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
      copilot: DEFAULT_COPILOT_SETTINGS,
    })
    mockUpsertSystemSettings.mockResolvedValue({
      settings: null,
      registrationMode: 'open',
      billingEnabled: true,
      triggerDevEnabled: true,
      allowPromotionCodes: false,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
      copilot: DEFAULT_COPILOT_SETTINGS,
    })
    mockBackfillDefaultUserSubscriptions.mockResolvedValue(3)
  })

  it('claims bootstrap ownership before returning the system settings snapshot', async () => {
    const { GET } = await import('./route')

    const response = await GET()
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({
      registrationMode: 'open',
      billingEnabled: true,
      stripeConfigured: true,
      triggerDevEnabled: true,
      allowPromotionCodes: false,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
      billingReady: true,
      triggerReady: true,
      copilot: DEFAULT_COPILOT_SETTINGS,
    })
    expect(payload).not.toHaveProperty('stripeSecretKey')
    expect(payload).not.toHaveProperty('stripeWebhookSecret')
    expect(mockClaimFirstSystemAdmin).toHaveBeenCalledWith('user-1')
    expect(mockClaimFirstSystemAdmin.mock.invocationCallOrder[0]).toBeLessThan(
      mockGetResolvedSystemSettings.mock.invocationCallOrder[0]
    )
  })

  it('rejects the request when the bootstrap claim is lost', async () => {
    mockClaimFirstSystemAdmin.mockResolvedValueOnce(false)

    const { GET } = await import('./route')

    const response = await GET()
    const payload = await response.json()

    expect(response.status).toBe(403)
    expect(payload).toMatchObject({ error: 'Forbidden', code: ADMIN_ERROR_CODES.FORBIDDEN })
    expect(mockGetResolvedSystemSettings).not.toHaveBeenCalled()
    expect(mockGetBillingGateState).not.toHaveBeenCalled()
    expect(mockIsBillingConfigurationReady).not.toHaveBeenCalled()
    expect(mockIsTriggerConfigurationReady).not.toHaveBeenCalled()
  })

  it('backfills default subscriptions only after enabling billing is saved', async () => {
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: false,
      triggerDevEnabled: false,
      allowPromotionCodes: false,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
    })

    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          registrationMode: 'open',
          billingEnabled: true,
          triggerDevEnabled: false,
          allowPromotionCodes: false,
        }),
      }) as any
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({
      billingEnabled: true,
      billingReady: true,
      stripeConfigured: true,
      triggerDevEnabled: true,
      triggerReady: true,
    })
    expect(mockBackfillDefaultUserSubscriptions).toHaveBeenCalledTimes(1)
    expect(mockUpsertSystemSettings.mock.invocationCallOrder[0]).toBeLessThan(
      mockBackfillDefaultUserSubscriptions.mock.invocationCallOrder[0]
    )
    expect(mockUpsertSystemSettings).toHaveBeenCalledWith({
      registrationMode: 'open',
      billingEnabled: true,
      triggerDevEnabled: false,
      allowPromotionCodes: false,
    })
  })

  it('does not backfill subscriptions when disabling billing', async () => {
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: true,
      triggerDevEnabled: true,
      allowPromotionCodes: false,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
    })
    mockUpsertSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: false,
      triggerDevEnabled: false,
      allowPromotionCodes: false,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
    })

    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          registrationMode: 'open',
          billingEnabled: false,
          triggerDevEnabled: false,
          allowPromotionCodes: false,
        }),
      }) as any
    )

    expect(response.status).toBe(200)
    expect(mockBackfillDefaultUserSubscriptions).not.toHaveBeenCalled()
  })

  it('rejects enabling billing before billing configuration is ready', async () => {
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: false,
      triggerDevEnabled: false,
      allowPromotionCodes: true,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: '',
    })
    mockIsBillingConfigurationReady.mockResolvedValueOnce(false)

    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          registrationMode: 'open',
          billingEnabled: true,
          triggerDevEnabled: false,
          allowPromotionCodes: true,
        }),
      }) as any
    )
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload).toMatchObject({
      error: 'Billing cannot be enabled until an active public default user tier is configured.',
      code: ADMIN_ERROR_CODES.BILLING_NOT_READY,
    })
    expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
    expect(mockBackfillDefaultUserSubscriptions).not.toHaveBeenCalled()
  })

  it('serializes billing as disabled when Stripe is not configured', async () => {
    mockGetBillingGateState.mockResolvedValueOnce({
      billingEnabled: false,
      stripeConfigured: false,
    })

    const { GET } = await import('./route')

    const response = await GET()
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({
      billingEnabled: false,
      stripeConfigured: false,
    })
  })

  it('rejects enabling billing before Stripe is configured', async () => {
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: false,
      triggerDevEnabled: false,
      allowPromotionCodes: true,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: '',
    })
    mockGetBillingGateState.mockResolvedValueOnce({
      billingEnabled: false,
      stripeConfigured: false,
    })

    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          registrationMode: 'open',
          billingEnabled: true,
          triggerDevEnabled: false,
          allowPromotionCodes: true,
        }),
      }) as any
    )
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload).toMatchObject({
      error: 'Billing cannot be enabled until STRIPE_SECRET_KEY is configured.',
      code: ADMIN_ERROR_CODES.BILLING_NOT_CONFIGURED,
    })
    expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
    expect(mockBackfillDefaultUserSubscriptions).not.toHaveBeenCalled()
  })

  it('rejects enabling Trigger.dev before trigger configuration is ready', async () => {
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: false,
      triggerDevEnabled: false,
      allowPromotionCodes: true,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: '',
    })
    mockIsTriggerConfigurationReady.mockResolvedValueOnce(false)

    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          registrationMode: 'open',
          billingEnabled: false,
          triggerDevEnabled: true,
          allowPromotionCodes: true,
        }),
      }) as any
    )
    const payload = await response.json()

    expect(response.status).toBe(409)
    expect(payload).toMatchObject({
      error:
        'Trigger.dev cannot be enabled until TRIGGER_PROJECT_ID and TRIGGER_SECRET_KEY are configured.',
      code: ADMIN_ERROR_CODES.TRIGGER_NOT_READY,
    })
    expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
  })

  it('rejects changing execution mode while work is queued or running', async () => {
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: false,
      triggerDevEnabled: false,
      allowPromotionCodes: true,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: '',
    })
    mockUpsertSystemSettings.mockRejectedValueOnce(new MockTriggerExecutionBusyError())

    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({ triggerDevEnabled: true }),
      }) as any
    )

    await expect(response.json()).resolves.toMatchObject({ code: 'trigger_execution_busy' })
    expect(response.status).toBe(409)
    expect(mockUpsertSystemSettings).toHaveBeenCalledWith({ triggerDevEnabled: true })
  })

  it('updates only targeted fields when Stripe is not configured', async () => {
    mockGetResolvedSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: true,
      triggerDevEnabled: false,
      allowPromotionCodes: true,
      emailDomain: 'tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
    })
    mockGetBillingGateState.mockResolvedValueOnce({
      billingEnabled: false,
      stripeConfigured: false,
    })
    mockUpsertSystemSettings.mockResolvedValueOnce({
      settings: null,
      registrationMode: 'open',
      billingEnabled: true,
      triggerDevEnabled: false,
      allowPromotionCodes: true,
      emailDomain: 'support.tradinggoose.ai',
      fromEmailAddress: 'TradingGoose <noreply@tradinggoose.ai>',
    })

    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          emailDomain: 'support.tradinggoose.ai',
        }),
      }) as any
    )
    const payload = await response.json()

    expect(response.status).toBe(200)
    expect(payload).toMatchObject({
      billingEnabled: false,
      stripeConfigured: false,
      emailDomain: 'support.tradinggoose.ai',
    })
    expect(mockUpsertSystemSettings).toHaveBeenCalledWith({
      emailDomain: 'support.tradinggoose.ai',
    })
    expect(mockBackfillDefaultUserSubscriptions).not.toHaveBeenCalled()
  })

  it.each(['deepseek', 'mistral'])(
    'rejects unknown model IDs for native provider %s before saving',
    async (provider) => {
      const copilot = {
        models: [{ provider, model: 'future-model' }],
      }
      mockUpsertSystemSettings.mockResolvedValueOnce({ copilot })
      const { PATCH } = await import('./route')

      const response = await PATCH(
        new Request('http://localhost/api/admin/system-settings', {
          method: 'PATCH',
          body: JSON.stringify({ copilot }),
        }) as any
      )

      expect(response.status).toBe(400)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      await expect(response.json()).resolves.toMatchObject({
        details: [{ path: ['copilot', 'models', 0, 'model'] }],
      })
      expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
    }
  )

  it.each(['unknown-provider', 'netlify', 'databricks'])(
    'rejects unsupported provider %s before saving a Copilot model',
    async (provider) => {
      const { PATCH } = await import('./route')
      const response = await PATCH(
        new Request('http://localhost/api/admin/system-settings', {
          method: 'PATCH',
          body: JSON.stringify({
            copilot: {
              models: [{ provider, model: 'model' }],
            },
          }),
        }) as any
      )
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        details: [{ path: ['copilot', 'models', 0, 'provider'] }],
      })
      expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
    }
  )

  it('refuses a catalog model removed from native provider membership', async () => {
    const providers = await import('@/lib/mastra/providers')
    const available = providers.getModelProviders()
    const native = vi.spyOn(providers, 'getModelProviders').mockReturnValueOnce({
      ...available,
      openai: { ...available.openai, models: [] },
    })
    try {
      const { PATCH } = await import('./route')
      const response = await PATCH(
        new Request('http://localhost/api/admin/system-settings', {
          method: 'PATCH',
          body: JSON.stringify({ copilot: { models: [{ provider: 'openai', model: 'gpt-5' }] } }),
        }) as any
      )
      expect(response.status).toBe(400)
      expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
    } finally {
      native.mockRestore()
    }
  })

  it.each([
    ['openai', 'gpt-4o'],
    ['openrouter', 'openai/gpt-audio'],
    ['openai', 'gpt-image-1.5'],
    ['google', 'gemini-embedding-2'],
    ['google', 'lyria-3-clip-preview'],
    ['google', 'lyria-3-pro-preview'],
    ['tinfoil', 'nomic-embed-text'],
    ['xai', 'grok-4.20-multi-agent-0309'],
    ['perplexity', 'sonar-deep-research'],
  ])('rejects incompatible Copilot model %s/%s before saving', async (provider, model) => {
    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          copilot: { models: [{ provider, model }] },
        }),
      }) as any
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      details: [{ path: ['copilot', 'models', 0, 'model'] }],
    })
    expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
  })

  it.each([
    ['openai', 'gpt-5'],
    ['google', 'gemini-2.5-pro'],
    ['deepseek', 'deepseek-v4-pro'],
  ])('accepts published reasoning model %s/%s with an omitted type', async (provider, model) => {
    const copilot = {
      models: [{ provider, model }],
    }
    mockUpsertSystemSettings.mockResolvedValueOnce({ copilot })
    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({ copilot }),
      }) as any
    )
    expect(response.status).toBe(200)
    expect(mockUpsertSystemSettings).toHaveBeenCalledWith({ copilot })
  })

  it.each([
    { isAuthenticated: false, isSystemAdmin: false, status: 401 },
    { isAuthenticated: true, isSystemAdmin: false, status: 403 },
  ])('denies Copilot settings reads and writes without admin access: %j', async (access) => {
    mockGetSystemAdminAccess.mockResolvedValue({
      userId: access.isAuthenticated ? 'ordinary-user' : null,
      canBootstrapSystemAdmin: false,
      ...access,
    })
    const { GET, PATCH } = await import('./route')
    const readResponse = await GET()
    const writeResponse = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({ copilot: DEFAULT_COPILOT_SETTINGS }),
      }) as any
    )

    expect(readResponse.status).toBe(access.status)
    expect(writeResponse.status).toBe(access.status)
    expect(mockGetResolvedSystemSettings).not.toHaveBeenCalled()
    expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
  })

  it('rejects invalid request data', async () => {
    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({
          registrationMode: 'open',
          billingEnabled: true,
          triggerDevEnabled: false,
          allowPromotionCodes: false,
          emailDomain: '   ',
        }),
      }) as any
    )
    const payload = await response.json()

    expect(response.status).toBe(400)
    expect(payload).toMatchObject({
      error: 'Invalid request data',
      code: ADMIN_ERROR_CODES.INVALID_REQUEST_DATA,
    })
    expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
  })

  it('rejects an empty partial update payload', async () => {
    const { PATCH } = await import('./route')
    const response = await PATCH(
      new Request('http://localhost/api/admin/system-settings', {
        method: 'PATCH',
        body: JSON.stringify({}),
      }) as any
    )
    const payload = await response.json()

    expect(response.status).toBe(400)
    expect(payload).toMatchObject({
      error: 'Invalid request data',
      code: ADMIN_ERROR_CODES.INVALID_REQUEST_DATA,
    })
    expect(mockUpsertSystemSettings).not.toHaveBeenCalled()
  })
})
