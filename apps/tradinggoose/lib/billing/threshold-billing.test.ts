/** @vitest-environment node */
import { expect, it, vi } from 'vitest'
import { checkAndBillOverageThreshold } from './usage-accrual'
import type { WorkspaceBillingContext } from './workspace-billing'

const transaction = vi.hoisted(() => vi.fn())
vi.mock('@tradinggoose/db', () => ({ db: { transaction } }))

it('an unactivated tier never starts threshold invoicing', async () => {
  const billingContext = { subscription: { stripeSubscriptionId: null } } as WorkspaceBillingContext
  await checkAndBillOverageThreshold({ userId: 'user-1', billingContext })
  expect(transaction).not.toHaveBeenCalled()
})
