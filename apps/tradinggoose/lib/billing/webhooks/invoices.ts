import { db } from '@tradinggoose/db'
import { member, subscription, user } from '@tradinggoose/db/schema'
import { and, eq, or, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { getEmailSubject, renderPaymentFailedEmail } from '@/components/emails/render-email'
import { getOrganizationBillingLedger, lockBillingAccount } from '@/lib/billing/core/subscription'
import {
  isEntitled,
  isTerminalSubscription,
  retrieveSubscription,
  stripeId,
} from '@/lib/billing/subscriptions/utils'
import type { SubscriptionRecord } from '@/lib/billing/tiers'
import { findSubscriptionTiers } from '@/lib/billing/tiers/persistence'
import {
  type InvoicePayment,
  lockUsageSubscription,
  payerLedger,
  retainedStripeSubscription,
  retryPeriodCollection,
  type UsageMetadata,
  type UsageTransaction,
} from '@/lib/billing/usage-accrual'
import {
  applySubscriptionSnapshot,
  type SubscriptionDelivery,
} from '@/lib/billing/webhooks/subscription'
import { resolveEmailLocale } from '@/lib/email/locale'
import { resolveEmailClients, sendEmail } from '@/lib/email/mailer'
import { getFromEmailAddress } from '@/lib/email/utils'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('StripeInvoiceWebhooks')

async function savePayments(tx: UsageTransaction, id: string, metadata: UsageMetadata) {
  const [saved] = await tx
    .update(subscription)
    .set({ metadata })
    .where(eq(subscription.id, id))
    .returning({ id: subscription.id })
  if (!saved) throw new Error('Invoice outcome was not saved')
}

export async function handleInvoicePayment(event: Stripe.Event, delivery: SubscriptionDelivery) {
  const { tx, client } = delivery
  if (
    event.type !== 'invoice.payment_failed' &&
    event.type !== 'invoice.paid' &&
    event.type !== 'invoice.payment_succeeded' &&
    event.type !== 'invoice.voided' &&
    event.type !== 'customer.subscription.updated'
  )
    return
  const pending = event.type === 'customer.subscription.updated'
  if (pending) {
    const { status, pending_update } = event.data.object
    if (!pending_update?.expires_at || !isEntitled(status)) return
  }
  const invoice = pending ? undefined : event.data.object
  const invoiceId = stripeId(pending ? event.data.object.latest_invoice : invoice)
  const parent = pending
    ? event.data.object.id
    : stripeId(invoice?.parent?.subscription_details?.subscription)
  const customer = stripeId(event.data.object.customer)
  const failed = event.type === 'invoice.payment_failed'
  const voided = event.type === 'invoice.voided'
  const change = invoice?.billing_reason === 'subscription_update'
  const evidence = pending ? 'pending' : voided && change ? 'voided' : undefined
  if (!invoiceId || !customer || !parent) return
  if (failed) {
    if (!(event.data.object.attempt_count >= 1)) return
  } else if (!pending && invoice?.status !== (voided ? 'void' : 'paid')) return

  const contains = (fields: Record<string, string>) =>
    sql`(${subscription.metadata}->'invoicePayments')::jsonb @> ${JSON.stringify([fields])}::jsonb`
  // Resolve the indexed contract first. A restored default still owns its Customer's history.
  const [bound] = await tx
    .select({
      referenceType: subscription.referenceType,
      referenceId: subscription.referenceId,
      billingTierId: subscription.billingTierId,
    })
    .from(subscription)
    .where(eq(subscription.stripeSubscriptionId, parent))
    .limit(1)
  const account = await lockBillingAccount(tx, bound?.billingTierId ? bound : customer)
  if (!account) return
  const candidates = await tx
    .select()
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, account.referenceType),
        eq(subscription.referenceId, account.referenceId),
        or(
          eq(subscription.stripeSubscriptionId, parent),
          retainedStripeSubscription(parent),
          contains({ invoiceId })
        )
      )
    )
    .limit(2)
  if (candidates.length > 1) return
  const [payer] = candidates
  if (!payer?.billingTierId) {
    // Stripe can send the invoice before Checkout or native creation binds its contract.
    if (!pending) {
      const remote = await retrieveSubscription(client, parent, customer)
      if (isTerminalSubscription(remote.status)) return
      if ((await findSubscriptionTiers(remote, tx)).length)
        throw new Error('Waiting for native subscription binding')
    }
    return
  }

  const match = (row: SubscriptionRecord): InvoicePayment | undefined => {
    if (row.referenceType !== payer.referenceType || row.referenceId !== payer.referenceId) return
    const metadata = (row.metadata ?? {}) as UsageMetadata
    const payments = metadata.invoicePayments ?? []
    const known = payments.find((p) => p.invoiceId === invoiceId)
    if (known)
      return known.stripeCustomerId === customer && known.stripeSubscriptionId === parent
        ? known
        : undefined
    const contracts = [
      row,
      ...Object.values(metadata.usageSettlements ?? {}).map((r) => r.subscription),
    ]
    if (
      contracts.some(
        (sub) =>
          sub.id === row.id &&
          sub.referenceType === row.referenceType &&
          sub.referenceId === row.referenceId &&
          sub.stripeCustomerId === customer &&
          sub.stripeSubscriptionId === parent
      )
    ) {
      return { stripeCustomerId: customer, stripeSubscriptionId: parent, invoiceId }
    }
  }

  if (!match(payer)) return
  const row = await lockUsageSubscription(tx, payer.id)
  const payment = match(row)
  if (!payment || payment.outcome === 'void') return
  if (payment.outcome === 'paid') return retryPeriodCollection(tx, row, event.id)
  if (evidence && payment.changeEvidence === evidence) return
  // A void resolves ordinary debt. Plan changes also need proof the change stayed pending.
  if (voided && !change && payment.changeEvidence) return
  if (failed && !payment.outcome) {
    const { status } = await client.invoices.retrieve(invoiceId)
    if (status === 'paid' || (status === 'void' && !change)) return
  }
  if (!failed || !payment.outcome) {
    const payments = (row.metadata.invoicePayments ??= [])
    if (!payments.includes(payment)) payments.push(payment)
    // Stripe can deliver the pending snapshot and its invoice void in either order.
    if (evidence && !payment.changeEvidence) {
      payment.changeEvidence = evidence
      await savePayments(tx, row.id, row.metadata)
      return
    }
    if (!failed) payment.changeEvidence = undefined
    payment.outcome = failed ? 'failed' : pending || voided ? 'void' : 'paid'
    await savePayments(tx, row.id, row.metadata)
    const team = row.referenceType === 'organization'
    if (team && !row.metadata.usageSubscription)
      await getOrganizationBillingLedger(row.referenceId, tx)
    const { table, where } = payerLedger(row.referenceId, team)
    const [unresolved] = failed
      ? []
      : await tx
          .select({ id: subscription.id })
          .from(subscription)
          .where(
            and(
              eq(subscription.referenceType, row.referenceType),
              eq(subscription.referenceId, row.referenceId),
              contains({ outcome: 'failed' })
            )
          )
          .limit(1)
    const billingBlocked = failed || Boolean(unresolved)
    const [updated] = await tx
      .update(table)
      .set({ billingBlocked, ...(team && { updatedAt: new Date() }) })
      .where(where)
      .returning({ billingBlocked: table.billingBlocked })
    if (!updated) throw new Error('Invoice payment ledger was not updated')
  }

  // A paid cycle can arrive before its subscription update. Only advance an established contract.
  if (
    payment.outcome === 'paid' &&
    invoice?.billing_reason === 'subscription_cycle' &&
    row.stripeSubscriptionId === parent &&
    row.stripeCustomerId === customer &&
    row.metadata.usageSubscription?.stripeSubscriptionId === parent
  ) {
    const remote = await retrieveSubscription(client, parent, customer)
    if (remote.status === 'active') await applySubscriptionSnapshot(row, remote, event, delivery)
  }

  if (!failed || invoice?.attempt_count !== 1 || payment.noticeAttempted) return
  return async () => {
    // Prepare DB-backed mail settings before locking the invoice across dispatch.
    const [clients, from] = await Promise.all([resolveEmailClients(), getFromEmailAddress()])
    await db.transaction(async (noticeTx) => {
      const locked = await lockUsageSubscription(noticeTx, payer.id)
      const current = match(locked)
      if (current?.outcome !== 'failed' || current.noticeAttempted) return
      const fields = { id: user.id, name: user.name, email: user.email }
      const recipients =
        payer.referenceType === 'organization'
          ? await noticeTx
              .select(fields)
              .from(member)
              .innerJoin(user, eq(user.id, member.userId))
              .where(and(eq(member.organizationId, payer.referenceId), eq(member.role, 'owner')))
          : await noticeTx.select(fields).from(user).where(eq(user.id, payer.referenceId))
      for (const recipient of recipients) {
        const locale = await resolveEmailLocale(
          { userId: recipient.id, email: recipient.email },
          noticeTx
        )
        const html = await renderPaymentFailedEmail({
          locale,
          userName: recipient.name,
          amountDue: invoice.amount_due / 100,
          paymentUrl: invoice.hosted_invoice_url,
        })
        const subject = getEmailSubject('payment-failed', locale)
        const result = await sendEmail(
          { to: recipient.email, from, html, subject, emailType: 'transactional' },
          clients
        )
        if (!result.success)
          logger.error('Payment failure notice failed', { invoiceId, message: result.message })
        current.noticeAttempted = true
      }
      if (current.noticeAttempted) await savePayments(noticeTx, locked.id, locked.metadata)
    })
  }
}
