/** @vitest-environment node */
import { NextRequest } from 'next/server'
import { beforeEach, expect, it, vi } from 'vitest'
import { GET } from './route'

const f = vi.hoisted(() => ({
  workspace: {} as any,
  enabled: true,
  access: true,
  auth: true,
  transition: 'release',
  authorize: vi.fn(),
  usage: vi.fn(),
  limit: vi.fn(),
  subscription: vi.fn(),
  personal: vi.fn(),
  personalUsage: vi.fn(),
  personalLimit: vi.fn(),
  rate: vi.fn(),
}))
vi.mock('@/lib/auth/hybrid', () => ({
  checkHybridAuth: async () => ({ success: f.auth, userId: 'viewer', authType: 'session' }),
}))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: f.authorize }))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: async () => f.enabled }))
vi.mock('@/lib/billing/core/subscription', () => ({
  getActiveSubscriptionForReference: f.subscription,
  getPersonalBillingSnapshot: f.personal,
}))
vi.mock('@/lib/billing/storage/tracking', () => ({
  getStorageUsage: f.usage,
  getStorageLimit: f.limit,
}))
vi.mock('@/lib/billing/storage', () => ({
  getUserStorageUsage: f.personalUsage,
  getUserStorageLimit: f.personalLimit,
}))
vi.mock('@/services/queue', () => ({
  ExecutionLimiter: class {
    getRateLimitStatusWithSubscription = f.rate
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  f.auth = true
  f.enabled = true
  f.access = true
  f.workspace = {
    id: 'ws',
    ownerId: 'original',
    billingOwnerType: 'organization',
    billingOwnerOrganizationId: 'team-A',
    billingOwnerUserId: null,
  }
  f.authorize.mockImplementation(async () => ({
    hasAccess: f.access,
    workspace: { ...f.workspace },
  }))
  f.usage.mockImplementation(async () => {
    Object.assign(
      f.workspace,
      f.transition === 'release'
        ? {
            billingOwnerType: 'user',
            billingOwnerUserId: 'original',
            billingOwnerOrganizationId: null,
          }
        : { billingOwnerOrganizationId: 'team-B' }
    )
    return 60
  })
  f.limit.mockResolvedValue(100)
  f.subscription.mockResolvedValue({
    tier: { id: 'team-tier', displayName: 'Team A', monthlyPriceUsd: '30' },
  })
  f.personal.mockResolvedValue({
    subscription: null,
    tier: { displayName: 'Personal' },
    currentPeriodCost: 3,
    limit: 20,
  })
  f.personalUsage.mockResolvedValue(10)
  f.personalLimit.mockResolvedValue(50)
  f.rate.mockResolvedValue({ remaining: 1, limit: 5, resetAt: 100 })
})
const read = (query = '?workspaceId=ws') =>
  GET(new NextRequest(`http://localhost/api/users/me/usage-limits${query}`))

it.each(['release', 'transfer'])(
  'B3.6 captures one authorized team owner before concurrent %s for balance, limit and tier',
  async (transition) => {
    f.transition = transition
    const response = await read()
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      storage: { usedBytes: 60, limitBytes: 100, percentUsed: 60 },
      usage: { tier: { displayName: 'Team A' } },
    })
    expect(f.authorize).toHaveBeenCalledExactlyOnceWith('ws', 'viewer')
    expect(f.usage).toHaveBeenCalledExactlyOnceWith({
      type: 'organization',
      organizationId: 'team-A',
    })
    expect(f.limit).toHaveBeenCalledExactlyOnceWith({
      type: 'organization',
      organizationId: 'team-A',
    })
    expect(f.subscription).toHaveBeenCalledExactlyOnceWith({
      referenceType: 'organization',
      referenceId: 'team-A',
    })
    expect(f.personal).not.toHaveBeenCalled()
    expect(f.rate).not.toHaveBeenCalled()
  }
)
it('B3.6 personal workspace storage belongs to its captured owner rather than the viewing collaborator', async () => {
  Object.assign(f.workspace, {
    billingOwnerType: 'user',
    billingOwnerUserId: 'original',
    billingOwnerOrganizationId: null,
  })
  expect((await read()).status).toBe(200)
  expect(f.usage).toHaveBeenCalledWith({ type: 'user', userId: 'original' })
  expect(f.limit).toHaveBeenCalledWith({ type: 'user', userId: 'original' })
  expect(f.subscription).toHaveBeenCalledWith({ referenceType: 'user', referenceId: 'original' })
})
it('B3.6 disabled billing preserves the authorized fallback without an execution subscription', async () => {
  f.enabled = false
  const response = await read()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    storage: { usedBytes: 0, limitBytes: Number.MAX_SAFE_INTEGER, percentUsed: 0 },
  })
  expect(f.authorize).toHaveBeenCalledOnce()
  for (const call of [f.usage, f.limit, f.subscription, f.personal, f.rate])
    expect(call).not.toHaveBeenCalled()
})
it.each([true, false])(
  'B3.6 unauthorized scoped read fails even with billing enabled=%s',
  async (enabled) => {
    f.enabled = enabled
    f.access = false
    expect((await read()).status).toBe(403)
    expect(f.usage).not.toHaveBeenCalled()
    expect(f.personal).not.toHaveBeenCalled()
  }
)
it('B3.6 unscoped personal usage and rate response remain unchanged', async () => {
  const response = await read('')
  expect(await response.json()).toMatchObject({
    usage: { currentPeriodCost: 3, limit: 20, tier: { displayName: 'Personal' } },
    storage: { usedBytes: 10, limitBytes: 50 },
    rateLimit: { authType: 'manual' },
  })
  expect(f.personal).toHaveBeenCalledExactlyOnceWith('viewer')
  expect(f.personalUsage).toHaveBeenCalledExactlyOnceWith('viewer')
  expect(f.personalLimit).toHaveBeenCalledExactlyOnceWith('viewer')
  expect(f.authorize).not.toHaveBeenCalled()
})
