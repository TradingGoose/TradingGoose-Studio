import { db } from '@tradinggoose/db'
import { member, subscription, user } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import type Stripe from 'stripe'
import { getEmailSubject, renderPaymentFailedEmail } from '@/components/emails/render-email'
import {
  getSubscriptionByStripeSubscriptionId,
  readEffectiveSubscription,
} from '@/lib/billing/core/subscription'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { requireBillingLedger, stripeId } from '@/lib/billing/subscriptions/utils'
import {
  getResolvableStripeBillingTiers,
  isOrganizationSubscription,
  type SubscriptionRecord,
  type SubscriptionWithTier,
} from '@/lib/billing/tiers'
import {
  getSubscriptionUsagePeriods,
  payerLedger,
  settleClosedPeriod,
  type UsageMetadata,
  type UsageTransaction,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import { resolveEmailLocale } from '@/lib/email/locale'
import { type EmailClients, resolveEmailClients, sendEmail } from '@/lib/email/mailer'
import { getFromEmailAddress } from '@/lib/email/utils'
import { quickValidateEmail } from '@/lib/email/validation'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeInvoiceWebhooks')

const OVERAGE_INVOICE_TYPES = new Set<string>([
  'overage_billing',
  'overage_threshold_billing',
  'final_overage_billing',
])

function invoiceSubscriptionId(invoice: Stripe.Invoice) {
  return OVERAGE_INVOICE_TYPES.has(invoice.metadata?.type ?? '')
    ? invoice.metadata?.subscriptionId
    : stripeId(invoice.parent?.subscription_details?.subscription)
}

async function updateInvoiceBlocking(
  stripeSubscriptionId: string,
  customerId: string,
  failure?: Stripe.Invoice
) {
  const noticeId = failure?.attempt_count === 1 ? failure.id : undefined
  const direct = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)
  // A retained contract still identifies the recipient after a replacement.
  const sub =
    direct?.stripeCustomerId === customerId
      ? direct
      : noticeId &&
        (await getSubscriptionUsagePeriods(stripeSubscriptionId)).find(
          (period) => period.stripeCustomerId === customerId
        )
  if (!sub) return
  const { lockOrganizationBillingAccount, lockSubscription } = await import('./subscription')
  const matches = (value: SubscriptionRecord) =>
    value.stripeSubscriptionId === stripeSubscriptionId && value.stripeCustomerId === customerId
  const lockInvoiceSubscription = async (tx: UsageTransaction) => {
    const row = await lockSubscription(tx, sub.id)
    if (!row || row.referenceId !== sub.referenceId || row.referenceType !== sub.referenceType)
      return
    const metadata = (row.metadata ?? {}) as UsageMetadata
    if (noticeId && metadata.paymentFailureNotices?.includes(noticeId)) return
    const directMatch = matches(row)
    if (
      !directMatch &&
      !Object.values(metadata.usageSettlements ?? {}).some((r) => matches(r.subscription))
    )
      return
    // Delivery order is not guaranteed. Check the invoice after locking the contract.
    if (failure) {
      if (!failure.id) return
      const live = await requireStripeClient().invoices.retrieve(failure.id)
      if (stripeId(live.customer) !== customerId || !isUnpaidInvoice(live, stripeSubscriptionId))
        return
    }
    return { metadata, directMatch }
  }

  const invoiceId = await db.transaction(async (tx) => {
    if (sub.referenceType === 'organization') await lockOrganizationBillingAccount(customerId, tx)
    const locked = await lockInvoiceSubscription(tx)
    if (!locked) return
    if (locked.directMatch) {
      const current = await readEffectiveSubscription(sub, tx)
      if (current?.id === sub.id && matches(current))
        await updateSubscriptionInvoiceBlocking(current, failure ? 'unpaid' : 'recover', tx)
    }
    return noticeId
  })
  if (!invoiceId || !failure) return
  const paymentUrl = failure.hosted_invoice_url
  if (!paymentUrl) {
    logger.warn('Failed invoice has no hosted payment URL', { invoiceId })
    return
  }

  // Load DB-backed mail settings before holding the subscription lock across dispatch.
  const [clients, from] = await Promise.all([resolveEmailClients(), getFromEmailAddress()])
  await db.transaction(async (tx) => {
    const locked = await lockInvoiceSubscription(tx)
    if (!locked) return
    const attempted = await sendPaymentFailureEmails(sub, failure, tx, {
      clients,
      from,
      paymentUrl,
    })
    if (!attempted) return
    const { metadata } = locked
    metadata.paymentFailureNotices = [...(metadata.paymentFailureNotices ?? []), invoiceId]
    await tx.update(subscription).set({ metadata }).where(eq(subscription.id, sub.id))
  })
}

function isUnpaidInvoice(invoice: Stripe.Invoice, subscriptionId: string | null) {
  return (
    (invoice.status === 'open' || invoice.status === 'uncollectible') &&
    invoiceSubscriptionId(invoice) === subscriptionId &&
    invoice.attempt_count > 0 &&
    invoice.amount_remaining > 0
  )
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
      if (isUnpaidInvoice(invoice, sub.stripeSubscriptionId)) return true
    }
  }
  return false
}

export async function updateSubscriptionInvoiceBlocking(
  sub: SubscriptionWithTier,
  action: 'unpaid' | 'recover' | 'reconcile',
  tx: UsageTransaction
) {
  const team = sub.referenceType === 'organization'
  const { table, where } = payerLedger(sub.referenceId, team)
  const [row] = await tx
    .select({ billingBlocked: table.billingBlocked })
    .from(table)
    .where(where)
    .for('update')
  const ledger = requireBillingLedger(row, 'invoice payment status')
  if (action === 'recover' && !ledger.billingBlocked) return
  const billingBlocked = action === 'unpaid' || (await hasUnpaidInvoice(sub))
  if (Boolean(ledger.billingBlocked) === billingBlocked) return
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

async function sendPaymentFailureEmails(
  sub: SubscriptionWithTier,
  invoice: Stripe.Invoice,
  tx: UsageTransaction,
  { clients, from, paymentUrl }: { clients: EmailClients; from: string; paymentUrl: string }
) {
  let attempted = false
  try {
    const amountDue = invoice.amount_due / 100 // Convert cents to dollars
    const { lastFourDigits, failureReason } = await getPaymentMethodDetails(invoice)

    const fields = { id: user.id, email: user.email, name: user.name }
    const recipients = isOrganizationSubscription(sub)
      ? await tx
          .select(fields)
          .from(member)
          .innerJoin(user, eq(member.userId, user.id))
          .where(and(eq(member.organizationId, sub.referenceId), eq(member.role, 'owner')))
      : await tx.select(fields).from(user).where(eq(user.id, sub.referenceId)).limit(1)

    for (const { id, email, name } of recipients) {
      if (!email || !quickValidateEmail(email).isValid) continue
      try {
        const locale = await resolveEmailLocale({ userId: id, email }, tx)
        const html = await renderPaymentFailedEmail({
          userName: name || undefined,
          amountDue,
          lastFourDigits,
          paymentUrl,
          failureReason,
          locale,
        })
        const subject = getEmailSubject('payment-failed', locale)
        attempted = true
        const result = await sendEmail(
          { to: email, from, subject, html, emailType: 'transactional' },
          clients
        )
        if (!result.success) throw new Error(result.message)
        logger.info('Payment failure email sent', { email, invoiceId: invoice.id })
      } catch (error) {
        logger.error('Failed to send payment failure email', { error, email })
      }
    }
  } catch (error) {
    logger.error('Failed to send payment failure emails', { error })
  }
  return attempted
}

export async function handleInvoicePaymentSucceeded(event: Stripe.Event) {
  const invoice = event.data.object as Stripe.Invoice
  const stripeSubscriptionId = invoiceSubscriptionId(invoice)
  const customerId = stripeId(invoice.customer)
  if (!stripeSubscriptionId || !customerId) return
  await updateInvoiceBlocking(stripeSubscriptionId, customerId)
  const billingPeriod = invoice.metadata?.billingPeriod
  if (!billingPeriod || !OVERAGE_INVOICE_TYPES.has(invoice.metadata?.type ?? '')) return
  const retained = (await getSubscriptionUsagePeriods(stripeSubscriptionId)).find(
    (sub) => usagePeriodKey(sub) === billingPeriod && sub.stripeCustomerId === customerId
  )
  if (!retained) return
  const { lockOrganizationBillingAccount, lockSubscription } = await import('./subscription')
  await db.transaction(async (tx) => {
    if (retained.referenceType === 'organization')
      await lockOrganizationBillingAccount(customerId, tx)
    const row = await lockSubscription(tx, retained.id)
    const metadata = row?.metadata as UsageMetadata | undefined
    const receipt = metadata?.usageSettlements?.[billingPeriod]
    if (metadata && receipt?.subscription.stripeCustomerId === customerId)
      await settleClosedPeriod(metadata, receipt, tx)
  })
}

export async function handleInvoicePaymentFailed(event: Stripe.Event) {
  const invoice = event.data.object as Stripe.Invoice
  const stripeSubscriptionId = invoiceSubscriptionId(invoice)
  const customerId = stripeId(invoice.customer)
  if (!stripeSubscriptionId || !customerId || invoice.attempt_count < 1) return
  logger.warn('Invoice payment failed', {
    invoiceId: invoice.id,
    customerId,
    stripeSubscriptionId,
    failedAmount: invoice.amount_due / 100,
    billingPeriod: invoice.metadata?.billingPeriod,
    attemptCount: invoice.attempt_count,
  })
  await updateInvoiceBlocking(stripeSubscriptionId, customerId, invoice)
}

/**
 * Handle base invoice finalized → create a separate overage-only invoice
 */
export async function handleInvoiceFinalized(event: Stripe.Event) {
  const invoice = event.data.object as Stripe.Invoice
  const stripeSubscriptionId = stripeId(invoice.parent?.subscription_details?.subscription)
  const customerId = stripeId(invoice.customer)
  if (!stripeSubscriptionId || !customerId) return
  if (invoice.billing_reason === 'subscription_update') {
    const current = await getSubscriptionByStripeSubscriptionId(stripeSubscriptionId)
    if (current?.stripeCustomerId === customerId) {
      const { settleChangedPeriods } = await import('./subscription')
      await settleChangedPeriods(current)
    }
    return
  }
  if (invoice.billing_reason && invoice.billing_reason !== 'subscription_cycle') return
  const periods = (await getSubscriptionUsagePeriods(stripeSubscriptionId)).filter(
    (sub) => sub.stripeCustomerId === customerId
  )
  if (!periods.length) return
  // A scheduled plan change puts the incoming tier's Price on the renewal line.
  const tiers = await getResolvableStripeBillingTiers()
  const tierPeriod = (line: Stripe.InvoiceLineItem) => {
    const details = line.parent?.subscription_item_details
    const price = line.pricing?.price_details?.price
    if (!price || details?.subscription !== stripeSubscriptionId || details.proration) return
    const incoming = tiers.find(
      (tier) => price === tier.stripeMonthlyPriceId || price === tier.stripeYearlyPriceId
    )
    if (!incoming) return
    return periods.find(
      ({ referenceType, periodEnd }) =>
        referenceType === incoming.ownerType &&
        periodEnd &&
        new Date(periodEnd).getTime() === line.period.start * 1000
    )
  }
  let renewal = invoice.lines.data.map(tierPeriod).find(Boolean)
  if (!renewal && invoice.lines.has_more) {
    for await (const line of requireStripeClient().invoices.listLineItems(invoice.id!, {
      limit: 100,
      starting_after: invoice.lines.data.at(-1)?.id,
    })) {
      renewal = tierPeriod(line)
      if (renewal) break
    }
  }
  if (!renewal) return
  const { settleRenewal } = await import('./subscription')
  await settleRenewal(renewal)
}
