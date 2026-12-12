/** @vitest-environment node */
import { member, organizationBillingLedger, user } from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { beforeEach, expect, it, vi } from 'vitest'
import { handleInvoicePaymentFailed } from './invoices'

const f = vi.hoisted(() => ({
  lookup: vi.fn(),
  mail: vi.fn(),
  reads: [] as any[],
  writes: [] as any[],
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async (condition: any) => {
          const params = new PgDialect().sqlToQuery(condition).params
          f.reads.push({ table, params })
          if (table === member)
            return [
              { userId: 'current-B', role: 'owner' },
              { userId: 'admin-C', role: 'admin' },
            ]
          return [{ id: 'current-B', name: 'B', email: 'b@example.com' }]
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (values: any) => ({
        where: async (condition: any) => {
          f.writes.push({ table, values, params: new PgDialect().sqlToQuery(condition).params })
        },
      }),
    }),
  },
}))
vi.mock('@/lib/billing/core/subscription', () => ({
  getSubscriptionByStripeSubscriptionId: f.lookup,
}))
vi.mock('@/lib/billing/stripe-client', () => ({
  requireStripeClient: () => ({ customers: { retrieve: async () => ({ id: 'cus_team' }) } }),
}))
vi.mock('@/lib/email/locale', () => ({ resolveEmailLocale: async () => 'en' }))
vi.mock('@/lib/email/mailer', () => ({ sendEmail: f.mail }))
vi.mock('@/components/emails/render-email', () => ({
  getEmailSubject: () => 'Payment failed',
  renderPaymentFailedEmail: async () => '<p>Payment failed</p>',
}))
beforeEach(() => {
  vi.clearAllMocks()
  f.reads = []
  f.writes = []
  f.lookup.mockResolvedValue({
    id: 'local-sub',
    referenceId: 'team',
    referenceType: 'organization',
    tier: { ownerType: 'organization', usageScope: 'individual' },
  })
  f.mail.mockResolvedValue({ success: true })
})
it('A3 invoice failure correlates by subscription and notifies current team owners, with no repeat mail on payment retry', async () => {
  const invoice = {
    id: 'invoice',
    customer: 'cus_team',
    customer_email: 'departed-A@example.com',
    parent: { subscription_details: { subscription: 'sub_team' } },
    amount_due: 500,
    hosted_invoice_url: 'https://invoice.stripe.test/fixture',
  }
  for (const attempt_count of [1, 2])
    await handleInvoicePaymentFailed({ data: { object: { ...invoice, attempt_count } } } as any)
  expect(f.lookup).toHaveBeenCalledWith('sub_team')
  expect(f.reads).toEqual([
    { table: member, params: ['team'] },
    { table: user, params: ['current-B'] },
  ])
  expect(f.mail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: 'b@example.com' }))
  expect(f.writes).toHaveLength(2)
  for (const write of f.writes)
    expect(write).toMatchObject({
      table: organizationBillingLedger,
      params: ['team'],
      values: { billingBlocked: true },
    })
})
