import type Stripe from 'stripe'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getStripeCustomerDefaultPaymentMethodId } from '@/lib/billing/stripe-customers'
import { stripeId } from '@/lib/billing/subscriptions/utils'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierUsageAllowanceUsd,
  usesIndividualBillingLedger,
} from '@/lib/billing/tiers'
import type { UsageSettlement } from '@/lib/billing/usage-accrual'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('ThresholdBilling')

type SettlementTrigger =
  | 'overage_billing'
  | 'final_overage_billing'
  | {
      threshold: number
      scope: Record<string, string>
    }

// A ranking handover carries only the amount above the incoming account's opening balance.
export function getSettlementAmounts(receipt: UsageSettlement) {
  const { subscription: sub, memberCosts, opening } = receipt
  const individual = sub.referenceType === 'organization' && usesIndividualBillingLedger(sub.tier)
  const usageAllowance = individual
    ? getTierUsageAllowanceUsd(sub.tier)
    : getSubscriptionUsageAllowanceUsd(sub)
  let currentPeriodCost = receipt.currentPeriodCost
  let currentOverage = opening?.overage ?? 0
  if (individual) {
    currentPeriodCost = 0
    for (const [id, member] of Object.entries(memberCosts)) {
      currentPeriodCost += member.currentPeriodCost
      currentOverage += Math.max(
        0,
        member.currentPeriodCost - Math.max(usageAllowance, opening?.members[id] ?? 0)
      )
    }
  } else {
    currentOverage += Math.max(0, currentPeriodCost - Math.max(usageAllowance, opening?.cost ?? 0))
  }
  return { currentPeriodCost, usageAllowance, currentOverage }
}

/** Reconcile one cumulative invoice chain, whether usage crossed a threshold or the period closed. */
export async function settleOverage(
  receipt: UsageSettlement,
  billingPeriod: string,
  trigger: SettlementTrigger
) {
  const { subscription: sub, billedOverage } = receipt
  const { currentPeriodCost, usageAllowance, currentOverage } = getSettlementAmounts(receipt)
  const unbilled = currentOverage - billedOverage
  const live = typeof trigger === 'object'
  const threshold = live ? trigger.threshold : 0
  const totalCents = Math.round(currentOverage * 100)
  const previousCents = Math.round(billedOverage * 100)
  if (
    ![totalCents, previousCents].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    !Number.isFinite(threshold) ||
    threshold < 0
  )
    throw new Error('Invalid overage amount')
  // A seat or allowance increase can hide an unacknowledged invoice at close.
  const reconcile = !live && !receipt.invoiceId && receipt.currentPeriodCost > billedOverage
  if (!reconcile && (unbilled <= 0 || unbilled < threshold)) return
  const { stripeCustomerId: customerId, stripeSubscriptionId } = sub
  if (!customerId || !stripeSubscriptionId)
    throw new Error('Original subscription Customer is missing')
  const details: Record<string, string> = live
    ? {
        ...trigger.scope,
        currentPeriodCost: currentPeriodCost.toFixed(2),
        usageAllowance: usageAllowance.toFixed(2),
        currentOverage: currentOverage.toFixed(2),
      }
    : {}
  const { invoiceId, billedCents } = await createAndFinalizeOverageInvoice(requireStripeClient(), {
    customerId,
    stripeSubscriptionId,
    totalCents,
    billedCents: previousCents,
    thresholdCents: Math.round(threshold * 100),
    invoiceId: receipt.invoiceId,
    description: live
      ? `Threshold overage billing – ${new Date(sub.periodEnd ?? Date.now()).toISOString().slice(0, 7)}`
      : `Final overage charges for ${sub.tier.displayName}`,
    itemDescription: live ? `Usage overage ($${unbilled.toFixed(2)})` : 'Final usage overage',
    metadata: {
      ...details,
      type: live ? 'overage_threshold_billing' : trigger,
      subscriptionId: stripeSubscriptionId,
      billingPeriod,
    },
  })
  if (invoiceId) receipt.invoiceId = invoiceId
  if (unbilled > 0 || billedCents > previousCents)
    receipt.billedOverage = billedCents === totalCents ? currentOverage : billedCents / 100
}

async function createAndFinalizeOverageInvoice(
  stripe: ReturnType<typeof requireStripeClient>,
  params: {
    customerId: string
    stripeSubscriptionId: string
    totalCents: number
    billedCents: number
    thresholdCents: number
    description: string
    itemDescription: string
    metadata: Record<string, string>
    invoiceId?: string
  }
) {
  // Standalone invoices can be created long after the captured usage period ends.
  const { billingPeriod } = params.metadata
  const [, subscriptionId, start] = /^([^:]+):(?:pooled|individual):(.+)$/.exec(billingPeriod) ?? []
  const gte = Math.floor(Date.parse(start) / 1000)
  if (subscriptionId !== params.stripeSubscriptionId || !Number.isFinite(gte))
    throw new Error('Invalid overage billing period')
  const customer = params.customerId
  const prefix = `overage:${customer}:${billingPeriod}:`
  // Reconcile every known operation for this period before billing a newer measured total.
  // Native state survives an ambiguous response or a rolled-back local acknowledgement.
  const invoices = new Map<string, Stripe.Invoice>()
  for await (const invoice of stripe.invoices.list({ customer, created: { gte }, limit: 100 })) {
    if (
      invoice.id &&
      (invoice.metadata?.billingPeriod === billingPeriod ||
        invoice.metadata?.settlementKey?.startsWith(prefix))
    )
      invoices.set(invoice.id, invoice)
  }
  if (params.invoiceId && !invoices.has(params.invoiceId))
    invoices.set(params.invoiceId, await stripe.invoices.retrieve(params.invoiceId))
  if (!invoices.size && params.totalCents <= params.billedCents)
    return { invoiceId: '', billedCents: params.billedCents }

  const stripeSub = await stripe.subscriptions.retrieve(subscriptionId)
  if (stripeId(stripeSub.customer) !== customer)
    throw new Error('Overage subscription Customer does not match')
  let defaultPaymentMethod = stripeId(stripeSub.default_payment_method)
  if (!defaultPaymentMethod) {
    try {
      const record = await stripe.customers.retrieve(customer)
      if (record && !record.deleted)
        defaultPaymentMethod = getStripeCustomerDefaultPaymentMethodId(record)
    } catch (error) {
      logger.error('Failed to retrieve customer', { error })
    }
  }

  let billed = params.billedCents
  const finish = async (invoice: Stripe.Invoice, cumulative: number) => {
    const metadata = invoice.metadata
    const amount = Number(metadata?.amountCents)
    if (
      !invoice.id ||
      stripeId(invoice.customer) !== customer ||
      metadata?.subscriptionId !== subscriptionId ||
      metadata.billingPeriod !== billingPeriod ||
      metadata.settlementKey !== prefix + cumulative ||
      metadata.totalCents !== String(cumulative) ||
      !Number.isSafeInteger(amount) ||
      amount <= 0 ||
      amount > cumulative ||
      (cumulative > billed && amount !== cumulative - billed)
    )
      throw new Error('Overage invoice identity or amount does not match')
    let hasItem = false
    for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 100 })) {
      if (line.metadata?.settlementKey !== metadata.settlementKey) continue
      if (hasItem || line.invoice !== invoice.id || line.amount !== amount)
        throw new Error('Overage invoice line does not match')
      hasItem = true
    }
    if (!hasItem) {
      if (invoice.status !== 'draft')
        throw new Error('Finalized overage invoice is missing its line')
      await stripe.invoiceItems.create(
        {
          customer,
          invoice: invoice.id,
          amount,
          currency: 'usd',
          description: params.itemDescription,
          metadata,
        },
        { idempotencyKey: metadata.settlementKey }
      )
    }
    // Keep drafts under our control until the item is attached, then allow native retries.
    if (invoice.status === 'draft')
      invoice = await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: true })
    else if (invoice.status === 'open' && !invoice.auto_advance)
      invoice = await stripe.invoices.update(invoice.id, { auto_advance: true })
    // Only finalized invoices can be voided. Automatic collection still requires payment.
    if (invoice.status !== 'open' && invoice.status !== 'paid' && invoice.status !== 'void')
      throw new Error('Overage invoice is not finalized')
    if (invoice.collection_method !== 'send_invoice') {
      if (invoice.status === 'open')
        invoice = await stripe.invoices.pay(invoice.id!, { payment_method: defaultPaymentMethod })
      if (invoice.status !== 'paid') throw new Error('Overage invoice payment is unresolved')
    }
    return invoice.id!
  }
  let invoiceId = params.invoiceId ?? ''
  const total = (invoice: Stripe.Invoice) => Number(invoice.metadata?.totalCents)
  // Stripe lists newest first. Verify each recovered delta against the preceding balance.
  for (const [id, invoice] of [...invoices].sort((a, b) => total(a[1]) - total(b[1]))) {
    const cumulative = total(invoice)
    if (invoice.id !== id || !Number.isSafeInteger(cumulative) || cumulative <= 0)
      throw new Error('Overage invoice total is invalid')
    if (cumulative > params.billedCents || (invoice.status !== 'paid' && invoice.status !== 'void'))
      await finish(invoice, cumulative)
    if (cumulative >= billed) invoiceId = id
    billed = Math.max(billed, cumulative)
  }
  const remaining = params.totalCents - billed
  if (remaining <= 0 || remaining < params.thresholdCents) return { invoiceId, billedCents: billed }
  const key = prefix + params.totalCents
  const metadata = {
    ...params.metadata,
    settlementKey: key,
    amountCents: String(remaining),
    totalCents: String(params.totalCents),
  }
  const invoice = await stripe.invoices.create(
    {
      customer,
      collection_method: stripeSub.collection_method,
      ...(stripeSub.collection_method === 'send_invoice'
        ? { days_until_due: stripeSub.days_until_due! }
        : {}),
      auto_advance: false,
      description: params.description,
      metadata,
      ...(defaultPaymentMethod ? { default_payment_method: defaultPaymentMethod } : {}),
    },
    { idempotencyKey: `${key}-invoice` }
  )
  return { invoiceId: await finish(invoice, params.totalCents), billedCents: params.totalCents }
}
