/**
 * @vitest-environment node
 */

import { subscription, systemBillingTier, userRateLimits } from '@tradinggoose/db/schema'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkRateLimit, createRateLimitResponse } from './middleware'

const f = vi.hoisted(() => ({
  auth: vi.fn(),
  enabled: true,
  from: vi.fn(),
  rows: new Map<unknown, unknown[]>(),
}))

vi.mock('./auth', () => ({ authenticateV1Request: f.auth }))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => f.enabled,
  getResolvedBillingSettings: async () => ({ billingEnabled: f.enabled }),
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn() }),
}))
vi.mock('@tradinggoose/db', () => {
  const db = {
    select: () => ({ from: f.from }),
    insert: (table: unknown) => ({
      values: (row: unknown) => {
        const save = () => {
          f.rows.set(table, [row])
          return [row]
        }
        return { onConflictDoNothing: save, onConflictDoUpdate: () => ({ returning: save }) }
      },
    }),
  }
  return { db: { ...db, transaction: (run: (tx: typeof db) => unknown) => run(db) } }
})

function createRequest() {
  return new NextRequest('http://localhost:3000/api/v1/logs')
}

describe('v1 rate-limit middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    f.auth.mockResolvedValue({ authenticated: true, userId: 'user-1' })
    f.enabled = true
    f.rows.clear()
    f.rows.set(systemBillingTier, [
      { id: 'base', ownerType: 'user', isDefault: true, apiEndpointRateLimitPerMinute: 10 },
    ])
    f.from.mockImplementation((table) => {
      const query: any = Promise.resolve(f.rows.get(table) ?? [])
      query.where = query.limit = query.orderBy = query.for = () => query
      return query
    })
  })

  it('applies the default tier on the first request after billing is enabled', async () => {
    f.enabled = false
    expect(await checkRateLimit(createRequest())).toMatchObject({
      allowed: true,
      limit: Number.MAX_SAFE_INTEGER,
    })
    expect(f.from).not.toHaveBeenCalled()

    f.enabled = true
    expect(await checkRateLimit(createRequest())).toMatchObject({
      allowed: true,
      limit: 10,
      remaining: 9,
    })
    expect(f.rows.get(subscription)).toMatchObject([
      { referenceType: 'user', referenceId: 'user-1', billingTierId: 'base' },
    ])
    expect(f.rows.get(userRateLimits)).toMatchObject([
      { referenceId: 'user-1:logs', apiEndpointRequests: 1 },
    ])
  })

  it('preserves the limiter’s permissive result when there is no personal tier', async () => {
    f.rows.delete(systemBillingTier)
    expect(await checkRateLimit(createRequest())).toMatchObject({
      allowed: true,
      limit: Number.MAX_SAFE_INTEGER,
      remaining: Number.MAX_SAFE_INTEGER,
    })
    expect(f.rows.has(userRateLimits)).toBe(false)
  })

  it('fails closed with a 503 on a subscription lookup error', async () => {
    f.from.mockImplementationOnce(() => {
      throw new Error('subscription lookup failed')
    })

    const result = await checkRateLimit(createRequest())
    expect(result).toMatchObject({
      allowed: false,
      failureKind: 'dependency',
      limit: 0,
      remaining: 0,
      userId: 'user-1',
      error: 'Rate limit service unavailable',
    })
    expect(f.rows.has(userRateLimits)).toBe(false)
    const response = createRateLimitResponse(result)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBeTruthy()
  })

  it('still rejects unauthenticated requests', async () => {
    f.auth.mockResolvedValueOnce({
      authenticated: false,
      error: 'Unauthorized',
    })

    const result = await checkRateLimit(createRequest(), 'logs')

    expect(result.allowed).toBe(false)
    expect(result.failureKind).toBe('auth')
    expect(result.error).toBe('Unauthorized')

    const response = createRateLimitResponse(result)
    expect(response.status).toBe(401)
  })

  it('returns 429 for exhausted rate limits', async () => {
    const response = createRateLimitResponse({
      allowed: false,
      remaining: 0,
      limit: 10,
      resetAt: new Date('2026-04-12T00:01:00.000Z'),
      userId: 'user-1',
    })

    expect(response.status).toBe(429)
    await expect(response.json()).resolves.toMatchObject({
      error: 'Rate limit exceeded',
    })
  })
})
