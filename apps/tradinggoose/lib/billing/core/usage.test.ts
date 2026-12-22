/** @vitest-environment node */
import { db } from '@tradinggoose/db'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  decrementGrantedOnboardingAllowanceByCurrentPeriodUsage as consume,
  handleNewUser,
  resetUserDefaultUsageToOnboardingAllowanceBalance as restore,
} from './usage'

const f = vi.hoisted(() => ({
  stats: {} as Record<string, any>,
  writes: [] as any[],
  inserted: vi.fn(),
  conflict: vi.fn(),
  settings: vi.fn(),
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [f.stats] }) }) }),
    update: () => ({
      set: (value: any) => ({
        where: async () => {
          if (value.grantedOnboardingAllowanceUsd) {
            expect(new PgDialect().sqlToQuery(value.grantedOnboardingAllowanceUsd).sql).toContain(
              '"granted_onboarding_allowance_usd" - "user_stats"."current_period_cost"'
            )
            value.grantedOnboardingAllowanceUsd = String(
              Math.max(
                0,
                Number(f.stats.grantedOnboardingAllowanceUsd) - Number(f.stats.currentPeriodCost)
              )
            )
          }
          f.writes.push(value)
          Object.assign(f.stats, value)
        },
      }),
    }),
    insert: () => ({ values: f.inserted }),
  },
}))
vi.mock('@/components/emails/render-email', () => ({ getEmailSubject: vi.fn() }))
vi.mock('@/lib/billing/settings', () => ({ getResolvedBillingSettings: f.settings }))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: vi.fn() }))
vi.mock('@/lib/email/unsubscribe', () => ({ getEmailPreferences: vi.fn() }))
vi.mock('@/lib/urls/utils', () => ({ getBaseUrl: vi.fn() }))
beforeEach(() => {
  vi.clearAllMocks()
  f.writes = []
  f.stats = {
    currentPeriodCost: '7',
    currentPeriodCopilotCost: '0.75',
    grantedOnboardingAllowanceUsd: '25',
    customUsageLimit: '100',
  }
  f.settings.mockResolvedValue({ onboardingAllowanceUsd: 40 })
  f.inserted.mockReturnValue({ onConflictDoNothing: f.conflict })
})
it.each([0, 10, 25, 40])(
  'consumes the stored grant, ignoring configured default %s',
  async (onboardingAllowanceUsd) => {
    f.settings.mockResolvedValue({ onboardingAllowanceUsd })
    Object.assign(f.stats, {
      currentPeriodCost: '12.50',
      currentPeriodCopilotCost: '1.25',
      customUsageLimit: '25',
    })
    await consume('user-1')
    expect(f.writes).toEqual([
      {
        billedOverageThisPeriod: '0',
        currentPeriodCopilotCost: '0',
        currentPeriodCost: '0',
        grantedOnboardingAllowanceUsd: '12.5',
        lastPeriodCopilotCost: '1.25',
        lastPeriodCost: '12.50',
      },
    ])
    expect(f.settings).not.toHaveBeenCalled()
  }
)
it('restores the exact grant returned by the ledger', async () => {
  f.stats.grantedOnboardingAllowanceUsd = '1.005000000000000001'
  await restore('user-1')
  expect(f.stats.customUsageLimit).toBe(f.stats.grantedOnboardingAllowanceUsd)
})
it.each([0, 2, 18, 30])(
  'cancellation/reactivation preserves credit with %s new free usage',
  async (additionalUsage) => {
    await consume('user-1')
    expect(f.stats).toMatchObject({
      grantedOnboardingAllowanceUsd: '18',
      customUsageLimit: '100',
      lastPeriodCost: '7',
      lastPeriodCopilotCost: '0.75',
    })
    await restore('user-1')
    expect(f.stats.customUsageLimit).toBe('18')
    f.stats.currentPeriodCost = String(additionalUsage)
    await consume('user-1')
    const remaining = Math.max(0, 18 - additionalUsage)
    expect(f.stats).toMatchObject({
      grantedOnboardingAllowanceUsd: String(remaining),
      currentPeriodCost: '0',
      currentPeriodCopilotCost: '0',
      customUsageLimit: '18',
    })
    const writes = f.writes.length
    await consume('user-1')
    expect(f.writes).toHaveLength(writes)
    await restore('user-1')
    expect(f.stats).toMatchObject({
      customUsageLimit: String(remaining),
      customUsageLimitUpdatedAt: expect.any(Date),
      billedOverageThisPeriod: '0',
      currentPeriodCost: '0',
      currentPeriodCopilotCost: '0',
    })
    expect(f.settings).not.toHaveBeenCalled()
  }
)
it('uses the configured grant only for a new user', async () => {
  const tx = { select: db.select, insert: db.insert }
  await handleNewUser('new-user', tx)
  expect(f.settings).toHaveBeenCalledWith(tx)
  expect(f.inserted).toHaveBeenCalledWith({
    id: expect.any(String),
    userId: 'new-user',
    grantedOnboardingAllowanceUsd: '40',
    customUsageLimit: '40',
  })
  const { userStats } = await import('@tradinggoose/db/schema')
  expect(f.conflict).toHaveBeenCalledWith({ target: userStats.userId })
})
