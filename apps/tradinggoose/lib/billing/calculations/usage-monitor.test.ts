/**
 * @vitest-environment node
 */

import { expect, it, vi } from 'vitest'
import { getUserUsageData } from '@/lib/billing/core/usage'
import { checkServerSideUsageLimits } from './usage-monitor'

vi.mock('@/lib/billing/core/usage', () => ({ getUserUsageData: vi.fn() }))
vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: async () => ({ billingEnabled: true }),
}))
vi.mock('@/lib/billing/workspace-billing', () => ({}))

it.each([
  [12.5, false],
  [100, true],
  [100, false],
] as const)(
  'uses the exact personal decision when displayed usage is %s and exceeded is %s',
  async (currentUsage, isExceeded) => {
    const usage = { currentUsage, limit: 100, isExceeded }
    vi.mocked(getUserUsageData, { partial: true }).mockResolvedValueOnce(usage)
    await expect(checkServerSideUsageLimits({ userId: 'user-1' })).resolves.toMatchObject(usage)
  }
)
