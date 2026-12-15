import { db } from '@tradinggoose/db'
import {
  member,
  organizationBillingLedger,
  organizationMemberBillingLedger,
  subscription as subscriptionTable,
  user,
  userStats,
} from '@tradinggoose/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { getEmailSubject, renderPaymentFailedEmail } from '@/components/emails/render-email'
import {
  getActiveSubscriptionForReference,
  getPersonalEffectiveSubscription,
  getSubscriptionByStripeSubscriptionId,
} from '@/lib/billing/core/subscription'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import {
  type BillingTierRecord,
  isOrganizationSubscription,
  type SubscriptionWithTier,
} from '@/lib/billing/tiers'
import {
  getSubscriptionUsagePeriods,
  type UsageMetadata,
  type UsageSettlement,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { resolveEmailLocale } from '@/lib/email/locale'
import { sendEmail } from '@/lib/email/mailer'
import { quickValidateEmail } from '@/lib/email/validation'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeInvoiceWebhooks')

const OVERAGE_INVOICE_TYPES = new Set<string>([
  'overage_billing',
  'overage_threshold_billing',
  'overage_threshold_billing_org',
  'final_overage_billing',
])

function invoiceSubscriptionId(invoice: Stripe.Invoice) {
  const native = invoice.parent?.subscription_details?.subscription
  return OVERAGE_INVOICE_TYPES.has(invoice.metadata?.type ?? '')
    ? invoice.metadata?.subscriptionId
    : typeof native === 'string'
      ? native
      : native?.id
}

async function updateInvoiceBlocking(stripeSubscriptionId: string, billingBlocked: boolean) {
  const sub = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)
  if (!sub) return null
  await db.transaction(async (tx) => {
    if (sub.referenceType === 'organization' && sub.stripeCustomerId) {
      const { lockOrganizationBillingAccount } = await import('./subscription')
      await lockOrganizationBillingAccount(sub.stripeCustomerId, tx)
    }
    await tx.select().from(subscriptionTable).where(eq(subscriptionTable.id, sub.id)).for('update')
    const current =
      sub.referenceType === 'organization'
        ? await getActiveSubscriptionForReference(
            { referenceType: 'organization', referenceId: sub.referenceId },
            tx
          )
        : await getPersonalEffectiveSubscription(sub.referenceId, tx)
    if (current?.stripeSubscriptionId !== stripeSubscriptionId) return
    await updateSubscriptionInvoiceBlocking(current, billingBlocked, tx)
  })
  return sub
}

export async function updateSubscriptionInvoiceBlocking(
  sub: SubscriptionWithTier,
  billingBlocked: boolean,
  tx: UsageTransaction
) {
  if (!billingBlocked) {
    const table = sub.referenceType === 'organization' ? organizationBillingLedger : userStats
    const [ledger] = await tx
      .select({ billingBlocked: table.billingBlocked })
      .from(table)
      .where(
        sub.referenceType === 'organization'
          ? eq(organizationBillingLedger.organizationId, sub.referenceId)
          : eq(userStats.userId, sub.referenceId)
      )
      .for('update')
    if (!ledger?.billingBlocked) return
    if (!sub.stripeCustomerId) throw new Error('Billing subscription Customer is missing')
    for await (const invoice of requireStripeClient().invoices.list({
      customer: sub.stripeCustomerId,
      limit: 100,
    })) {
      if (
        invoiceSubscriptionId(invoice) === sub.stripeSubscriptionId &&
        (invoice.status === 'open' || invoice.status === 'uncollectible') &&
        invoice.attempt_count > 0 &&
        invoice.amount_remaining > 0
      )
        return
    }
  }
  if (sub.referenceType === 'organization')
    await tx
      .update(organizationBillingLedger)
      .set({ billingBlocked, updatedAt: new Date() })
      .where(eq(organizationBillingLedger.organizationId, sub.referenceId))
  else
    await tx.update(userStats).set({ billingBlocked }).where(eq(userStats.userId, sub.referenceId))
}

type SubscriptionUsageScope = {
  referenceId: string
  tier?: BillingTierRecord | null
}

/**
 * Get payment method details from Stripe invoice
 */
async function getPaymentMethodDetails(
  invoice: Stripe.Invoice
): Promise<{ lastFourDigits?: string; failureReason?: string }> {
  let lastFourDigits: string | undefined
  let failureReason = invoice.last_finalization_error?.message || undefined

  try {
    const stripe = requireStripeClient()
    const last4 = async (method: Stripe.Invoice['default_payment_method']) =>
      typeof method === 'string' && method
        ? (await stripe.paymentMethods.retrieve(method)).card?.last4
        : undefined
    lastFourDigits = await last4(invoice.default_payment_method)
    if (!lastFourDigits && invoice.customer && typeof invoice.customer === 'string') {
      const customer = await stripe.customers.retrieve(invoice.customer)
      if (!customer.deleted)
        lastFourDigits = await last4(customer.invoice_settings?.default_payment_method)
    }
  } catch (error) {
    logger.warn('Failed to retrieve payment method details', { error, invoiceId: invoice.id })
  }

  if (!failureReason && invoice.payments?.data) {
    const defaultPayment = invoice.payments.data.find((p) => p.is_default)
    const payment = defaultPayment || invoice.payments.data[0]

    if (payment?.payment) {
      try {
        const stripe = requireStripeClient()

        if (payment.payment.type === 'payment_intent' && payment.payment.payment_intent) {
          const piId =
            typeof payment.payment.payment_intent === 'string'
              ? payment.payment.payment_intent
              : payment.payment.payment_intent.id

          const paymentIntent = await stripe.paymentIntents.retrieve(piId)
          if (paymentIntent.last_payment_error?.message) {
            failureReason = paymentIntent.last_payment_error.message
          }
        } else if (payment.payment.type === 'charge' && payment.payment.charge) {
          const chargeId =
            typeof payment.payment.charge === 'string'
              ? payment.payment.charge
              : payment.payment.charge.id

          const charge = await stripe.charges.retrieve(chargeId)
          if (charge.failure_message) {
            failureReason = charge.failure_message
          }
        }
      } catch (error) {
        logger.warn('Failed to retrieve payment details for failure reason', {
          error,
          invoiceId: invoice.id,
        })
      }
    }
  }

  return { lastFourDigits, failureReason }
}

/**
 * Send payment failure notification emails to affected users
 */
async function sendPaymentFailureEmails(
  sub: SubscriptionUsageScope,
  invoice: Stripe.Invoice
): Promise<void> {
  try {
    const paymentUrl = invoice.hosted_invoice_url
    if (!paymentUrl) {
      logger.warn('Failed invoice has no hosted payment URL', { invoiceId: invoice.id })
      return
    }
    const amountDue = invoice.amount_due / 100 // Convert cents to dollars
    const { lastFourDigits, failureReason } = await getPaymentMethodDetails(invoice)

    const fields = { id: user.id, email: user.email, name: user.name }
    const recipients = isOrganizationSubscription(sub)
      ? await db
          .select(fields)
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(and(eq(member.organizationId, sub.referenceId), eq(member.role, 'owner')))
      : await db.select(fields).from(user).where(eq(user.id, sub.referenceId)).limit(1)

    for (const userToNotify of recipients) {
      if (!userToNotify.email || !quickValidateEmail(userToNotify.email).isValid) continue
      try {
        const locale = await resolveEmailLocale({
          userId: userToNotify.id,
          email: userToNotify.email,
        })
        const emailHtml = await renderPaymentFailedEmail({
          userName: userToNotify.name || undefined,
          amountDue,
          lastFourDigits,
          paymentUrl,
          failureReason,
          locale,
        })

        await sendEmail({
          to: userToNotify.email,
          subject: getEmailSubject('payment-failed', locale),
          html: emailHtml,
          emailType: 'transactional',
        })

        logger.info('Payment failure email sent', {
          email: userToNotify.email,
          invoiceId: invoice.id,
        })
      } catch (emailError) {
        logger.error('Failed to send payment failure email', {
          error: emailError,
          email: userToNotify.email,
        })
      }
    }
  } catch (error) {
    logger.error('Failed to send payment failure emails', { error })
  }
}

export async function resetUsageForSubscription(
  sub: SubscriptionUsageScope,
  tx: UsageTransaction,
  receipt?: UsageSettlement
) {
  // Late charges can reopen settlement, but the closing ledger only rotates once.
  if (receipt?.ledgerReset) return
  if (receipt) receipt.ledgerReset = true
  const reset = (
    table:
      | typeof userStats
      | typeof organizationBillingLedger
      | typeof organizationMemberBillingLedger
  ) => ({
    lastPeriodCost: sql`${table.currentPeriodCost}`,
    lastPeriodCopilotCost: sql`${table.currentPeriodCopilotCost}`,
    currentPeriodCost: '0',
    currentPeriodCopilotCost: '0',
  })
  if (!isOrganizationSubscription(sub)) {
    await tx
      .update(userStats)
      .set({ ...reset(userStats), billedOverageThisPeriod: '0' })
      .where(eq(userStats.userId, sub.referenceId))
    return
  }
  const [ledger] = await tx
    .update(organizationBillingLedger)
    .set({
      ...reset(organizationBillingLedger),
      billedOverageThisPeriod: '0',
      updatedAt: new Date(),
    })
    .where(eq(organizationBillingLedger.organizationId, sub.referenceId))
    .returning({ id: organizationBillingLedger.organizationId })
  if (ledger)
    await tx
      .update(organizationMemberBillingLedger)
      .set({ ...reset(organizationMemberBillingLedger), updatedAt: new Date() })
      .where(eq(organizationMemberBillingLedger.organizationId, sub.referenceId))
}

export async function handleInvoicePaymentSucceeded(event: Stripe.Event) {
  const invoice = event.data.object as Stripe.Invoice
  const stripeSubscriptionId = invoiceSubscriptionId(invoice)
  if (!stripeSubscriptionId) return
  await updateInvoiceBlocking(stripeSubscriptionId, false)
  const billingPeriod = invoice.metadata?.billingPeriod
  if (!billingPeriod || !OVERAGE_INVOICE_TYPES.has(invoice.metadata?.type ?? '')) return
  const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
  const retained = (await getSubscriptionUsagePeriods(stripeSubscriptionId)).find(
    (sub) => usagePeriodKey(sub) === billingPeriod && sub.stripeCustomerId === customerId
  )
  if (!retained) return
  const { handleSubscriptionDeleted, lockOrganizationBillingAccount } = await import(
    './subscription'
  )
  await db.transaction(async (tx) => {
    if (retained.referenceType === 'organization')
      await lockOrganizationBillingAccount(retained.stripeCustomerId!, tx)
    const [row] = await tx
      .select()
      .from(subscriptionTable)
      .where(eq(subscriptionTable.id, retained.id))
      .for('update')
    const receipt = (row?.metadata as UsageMetadata | undefined)?.usageSettlements?.[billingPeriod]
    if (receipt) await handleSubscriptionDeleted(receipt.subscription, 'final_overage_billing', tx)
  })
}

export async function handleInvoicePaymentFailed(event: Stripe.Event) {
  const invoice = event.data.object as Stripe.Invoice
  const stripeSubscriptionId = invoiceSubscriptionId(invoice)
  if (!stripeSubscriptionId) return
  const customerId = invoice.customer
  if (!customerId || typeof customerId !== 'string') {
    logger.error('Invalid customer ID on invoice', { invoiceId: invoice.id, customer: customerId })
    return
  }
  const attemptCount = invoice.attempt_count ?? 1
  logger.warn('Invoice payment failed', {
    invoiceId: invoice.id,
    customerId,
    stripeSubscriptionId,
    failedAmount: invoice.amount_due / 100,
    billingPeriod: invoice.metadata?.billingPeriod,
    attemptCount,
  })
  if (attemptCount < 1) return
  const sub = await updateInvoiceBlocking(stripeSubscriptionId, true)
  if (attemptCount !== 1) return

  // A retained contract still identifies the recipient after a replacement.
  const recipient = sub ?? (await getSubscriptionUsagePeriods(stripeSubscriptionId))[0]
  if (recipient) await sendPaymentFailureEmails(recipient, invoice)
  else
    logger.warn('Subscription not found for failed payment', {
      stripeSubscriptionId,
      invoiceId: invoice.id,
    })
}

/**
 * Handle base invoice finalized → create a separate overage-only invoice
 */
export async function handleInvoiceFinalized(event: Stripe.Event) {
  const invoice = event.data.object as Stripe.Invoice
  const native = invoice.parent?.subscription_details?.subscription
  const stripeSubscriptionId = typeof native === 'string' ? native : native?.id
  if (!stripeSubscriptionId) return
  if (invoice.billing_reason === 'subscription_update') {
    const current = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)
    if (current) {
      const { settleChangedPeriods } = await import('./subscription')
      await settleChangedPeriods(current)
    }
    return
  }
  if (invoice.billing_reason && invoice.billing_reason !== 'subscription_cycle') return
  const recurring = (line: Stripe.InvoiceLineItem) => {
    const details = line.parent?.subscription_item_details
    return details?.subscription === stripeSubscriptionId && !details.proration
  }
  let renewal = invoice.lines.data.find(recurring)
  if (!renewal && invoice.lines.has_more) {
    for await (const line of requireStripeClient().invoices.listLineItems(invoice.id!, {
      limit: 100,
      starting_after: invoice.lines.data.at(-1)?.id,
    })) {
      if (recurring(line)) {
        renewal = line
        break
      }
    }
  }
  if (!renewal) return
  const boundary = renewal.period.start
  const periods = await getSubscriptionUsagePeriods(stripeSubscriptionId)
  const starts = new Set(
    periods
      .filter((value) => value.periodEnd && new Date(value.periodEnd).getTime() === boundary * 1000)
      .map((value) => new Date(value.periodStart!).getTime())
  )
  const { handleSubscriptionDeleted } = await import('@/lib/billing/webhooks/subscription')
  for (const sub of periods)
    if (starts.has(new Date(sub.periodStart!).getTime()))
      await handleSubscriptionDeleted(sub, 'overage_billing')
}
