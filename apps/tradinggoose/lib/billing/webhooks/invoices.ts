import { db } from '@tradinggoose/db'
import {
  member,
  organizationBillingLedger,
  organizationMemberBillingLedger,
  user,
  userStats,
} from '@tradinggoose/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { getEmailSubject, renderPaymentFailedEmail } from '@/components/emails/render-email'
import {
  getSubscriptionByStripeSubscriptionId,
  readEffectiveSubscription,
} from '@/lib/billing/core/subscription'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { isOrganizationSubscription, type SubscriptionWithTier } from '@/lib/billing/tiers'
import {
  getSubscriptionUsagePeriods,
  payerLedger,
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

const stripeId = (value: string | { id: string } | null | undefined) =>
  typeof value === 'string' ? value : value?.id

function invoiceSubscriptionId(invoice: Stripe.Invoice) {
  return OVERAGE_INVOICE_TYPES.has(invoice.metadata?.type ?? '')
    ? invoice.metadata?.subscriptionId
    : stripeId(invoice.parent?.subscription_details?.subscription)
}

async function updateInvoiceBlocking(stripeSubscriptionId: string, action: 'failed' | 'recover') {
  const sub = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)
  if (!sub) return null
  await db.transaction(async (tx) => {
    const { lockOrganizationBillingAccount, lockSubscription } = await import('./subscription')
    if (sub.referenceType === 'organization' && sub.stripeCustomerId)
      await lockOrganizationBillingAccount(sub.stripeCustomerId, tx)
    await lockSubscription(tx, sub.id)
    const current = await readEffectiveSubscription(sub, tx)
    if (current?.id === sub.id && current.stripeSubscriptionId === stripeSubscriptionId)
      await updateSubscriptionInvoiceBlocking(current, action, tx)
  })
  return sub
}

async function hasUnpaidInvoice(sub: SubscriptionWithTier) {
  if (!sub.stripeCustomerId) throw new Error('Billing subscription Customer is missing')
  const { invoices } = requireStripeClient()
  for (const status of ['open', 'uncollectible'] as const) {
    for await (const invoice of invoices.list({
      customer: sub.stripeCustomerId,
      status,
      limit: 100,
    })) {
      if (
        invoiceSubscriptionId(invoice) === sub.stripeSubscriptionId &&
        invoice.attempt_count > 0 &&
        invoice.amount_remaining > 0
      )
        return true
    }
  }
  return false
}

export async function updateSubscriptionInvoiceBlocking(
  sub: SubscriptionWithTier,
  action: 'failed' | 'recover' | 'reconcile',
  tx: UsageTransaction
) {
  const team = sub.referenceType === 'organization'
  const { table, where } = payerLedger(sub.referenceId, team)
  const [ledger] = await tx
    .select({ billingBlocked: table.billingBlocked })
    .from(table)
    .where(where)
    .for('update')
  if (!ledger && team)
    await tx
      .insert(organizationBillingLedger)
      .values({ organizationId: sub.referenceId })
      .onConflictDoNothing()
  if (action === 'recover' && !ledger?.billingBlocked) return
  const billingBlocked = action === 'failed' || (await hasUnpaidInvoice(sub))
  if (Boolean(ledger?.billingBlocked) === billingBlocked) return
  await tx
    .update(table)
    .set({ billingBlocked, ...(team && { updatedAt: new Date() }) })
    .where(where)
}

async function getPaymentMethodDetails(invoice: Stripe.Invoice) {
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

  const payments = invoice.payments?.data
  const payment = (payments?.find((item) => item.is_default) ?? payments?.[0])?.payment
  if (!failureReason && payment) {
    try {
      const stripe = requireStripeClient()
      if (payment.type === 'payment_intent' && payment.payment_intent) {
        const intent = await stripe.paymentIntents.retrieve(stripeId(payment.payment_intent)!)
        failureReason = intent.last_payment_error?.message || undefined
      } else if (payment.type === 'charge' && payment.charge) {
        const charge = await stripe.charges.retrieve(stripeId(payment.charge)!)
        failureReason = charge.failure_message || undefined
      }
    } catch (error) {
      logger.warn('Failed to retrieve payment details for failure reason', {
        error,
        invoiceId: invoice.id,
      })
    }
  }

  return { lastFourDigits, failureReason }
}

async function sendPaymentFailureEmails(sub: SubscriptionWithTier, invoice: Stripe.Invoice) {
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

    for (const { id, email, name } of recipients) {
      if (!email || !quickValidateEmail(email).isValid) continue
      try {
        const locale = await resolveEmailLocale({ userId: id, email })
        const html = await renderPaymentFailedEmail({
          userName: name || undefined,
          amountDue,
          lastFourDigits,
          paymentUrl,
          failureReason,
          locale,
        })
        await sendEmail({
          to: email,
          subject: getEmailSubject('payment-failed', locale),
          html,
          emailType: 'transactional',
        })
        logger.info('Payment failure email sent', { email, invoiceId: invoice.id })
      } catch (error) {
        logger.error('Failed to send payment failure email', { error, email })
      }
    }
  } catch (error) {
    logger.error('Failed to send payment failure emails', { error })
  }
}

export async function resetUsageForSubscription(
  sub: SubscriptionWithTier,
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
  await updateInvoiceBlocking(stripeSubscriptionId, 'recover')
  const billingPeriod = invoice.metadata?.billingPeriod
  if (!billingPeriod || !OVERAGE_INVOICE_TYPES.has(invoice.metadata?.type ?? '')) return
  const customerId = stripeId(invoice.customer)
  const retained = (await getSubscriptionUsagePeriods(stripeSubscriptionId)).find(
    (sub) => usagePeriodKey(sub) === billingPeriod && sub.stripeCustomerId === customerId
  )
  if (!retained) return
  const { handleSubscriptionDeleted, lockOrganizationBillingAccount, lockSubscription } =
    await import('./subscription')
  await db.transaction(async (tx) => {
    if (retained.referenceType === 'organization')
      await lockOrganizationBillingAccount(retained.stripeCustomerId!, tx)
    const row = await lockSubscription(tx, retained.id)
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
  const sub = await updateInvoiceBlocking(stripeSubscriptionId, 'failed')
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
  const stripeSubscriptionId = stripeId(invoice.parent?.subscription_details?.subscription)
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
  const { settleUsagePeriods } = await import('./subscription')
  await settleUsagePeriods(
    periods.filter((sub) => starts.has(new Date(sub.periodStart!).getTime())),
    'overage_billing'
  )
}
