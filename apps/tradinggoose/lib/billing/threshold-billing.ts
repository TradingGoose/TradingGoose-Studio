import { db } from '@tradinggoose/db'
import { organizationBillingLedger, organizationMemberBillingLedger } from '@tradinggoose/db/schema'
import { eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getStripeCustomerDefaultPaymentMethodId } from '@/lib/billing/stripe-customers'
import { stripeId } from '@/lib/billing/subscriptions/utils'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierUsageAllowanceUsd,
  isFreeBillingTier,
  usesIndividualBillingLedger,
} from '@/lib/billing/tiers'
import {
  lockUsageSubscription,
  payerLedger,
  UnsettledSubscriptionWorkError,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import {
  resolveWorkflowBillingContext,
  resolveWorkspaceBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('ThresholdBilling')

function parseDecimal(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0
  return Number.parseFloat(value.toString())
}

export async function createAndFinalizeOverageInvoice(
  stripe: ReturnType<typeof requireStripeClient>,
  params: {
    customerId: string
    stripeSubscriptionId: string
    totalCents: number
    billedCents: number
    thresholdCents?: number
    description: string
    itemDescription: string
    metadata: Record<string, string>
    invoiceId?: string
  }
) {
  // Standalone invoices can be created long after the captured usage period ends.
  const { billingPeriod } = params.metadata
  const [, subscriptionId, start] = /^([^:]+):([^Z]+Z):/.exec(billingPeriod) ?? []
  const gte = Math.floor(Date.parse(start) / 1000)
  if (subscriptionId !== params.stripeSubscriptionId || !Number.isFinite(gte))
    throw new Error('Invalid overage billing period')
  const stripeSub = await stripe.subscriptions.retrieve(subscriptionId)
  let defaultPaymentMethod = stripeId(stripeSub.default_payment_method)
  if (!defaultPaymentMethod) {
    try {
      const customer = await stripe.customers.retrieve(params.customerId)
      if (customer && !customer.deleted)
        defaultPaymentMethod = getStripeCustomerDefaultPaymentMethodId(customer)
    } catch (error) {
      logger.error('Failed to retrieve customer', { error })
    }
  }

  const customer = stripeId(stripeSub.customer)
  if (customer !== params.customerId)
    throw new Error('Overage subscription Customer does not match')
  const prefix = `overage:${customer}:${billingPeriod}:`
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
  if (remaining <= 0 || remaining < (params.thresholdCents ?? 0))
    return { invoiceId, billedCents: billed }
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

export async function checkAndBillOverageThreshold(params: {
  userId: string
  workspaceId?: string | null
  workflowId?: string | null
  billingContext?: WorkspaceBillingContext
  strict?: boolean
}): Promise<void> {
  const { userId, workspaceId, workflowId } = params
  let retainedPeriod = false
  try {
    const { overageThresholdDollars: threshold } = await getResolvedBillingSettings()
    const billingContext =
      params.billingContext ??
      (workflowId
        ? await resolveWorkflowBillingContext({ workflowId, actorUserId: userId })
        : await resolveWorkspaceBillingContext({ workspaceId, actorUserId: userId }))
    const { subscription, tier: billingTier } = billingContext

    if (!subscription) {
      logger.debug('No active subscription for threshold billing', {
        userId,
        workspaceId,
        workflowId,
      })
      return
    }

    if (!subscription.stripeSubscriptionId) {
      const logPayload = {
        billingTier: billingTier.displayName,
        billingUserId: billingContext.billingUserId,
        workspaceId,
        workflowId,
      }

      if (isFreeBillingTier(billingTier)) {
        logger.debug('Threshold billing skipped for inactive free/PAYG subscription', logPayload)
      } else {
        logger.error('No Stripe subscription ID found', logPayload)
      }
      return
    }
    const stripeSubscriptionId = subscription.stripeSubscriptionId

    await db.transaction(async (tx) => {
      const { metadata, seats } = await lockUsageSubscription(tx, subscription.id)
      const periodKey = usagePeriodKey(subscription)
      const retained = metadata.usageSettlements?.[periodKey]
      if (retained) {
        retainedPeriod = true
        const { handleSubscriptionDeleted } = await import('@/lib/billing/webhooks/subscription')
        await handleSubscriptionDeleted(retained.subscription, 'final_overage_billing', tx)
        return
      }
      if (!metadata.usageSubscription || usagePeriodKey(metadata.usageSubscription) !== periodKey)
        throw new Error('Billing period changed before threshold settlement')

      const scope = {
        actorUserId: userId,
        billingUserId: billingContext.billingUserId,
        billingScopeType: billingContext.scopeType,
        billingScopeId: billingContext.scopeId,
      }
      const organizationId =
        billingContext.billingOwner.type === 'organization'
          ? billingContext.billingOwner.organizationId
          : null
      const { table: ledger, where: owner } = payerLedger(
        organizationId ?? billingContext.billingUserId,
        organizationId !== null
      )
      const readLedger = () => tx.select().from(ledger).where(owner).limit(1).for('update')
      let [statsRecord] = await readLedger()
      if (!statsRecord && organizationId) {
        await tx.insert(organizationBillingLedger).values({ organizationId }).onConflictDoNothing({
          target: organizationBillingLedger.organizationId,
        })
        ;[statsRecord] = await readLedger()
      }
      if (!statsRecord) {
        logger.warn('Billing ledger not found for threshold billing', {
          ...scope,
          workspaceId,
          workflowId,
        })
        return
      }

      const billedOverageThisPeriod = parseDecimal(statsRecord.billedOverageThisPeriod)
      const members =
        organizationId && usesIndividualBillingLedger(subscription.tier)
          ? await tx
              .select({ currentPeriodCost: organizationMemberBillingLedger.currentPeriodCost })
              .from(organizationMemberBillingLedger)
              .where(eq(organizationMemberBillingLedger.organizationId, organizationId))
          : null
      // The locked subscription has the live pool size, even for work admitted before a seat edit.
      const usageAllowance = members
        ? getTierUsageAllowanceUsd(subscription.tier)
        : getSubscriptionUsageAllowanceUsd({ tier: subscription.tier, seats })
      const currentPeriodCost = members
        ? members.reduce((total, row) => total + parseDecimal(row.currentPeriodCost), 0)
        : parseDecimal(statsRecord.currentPeriodCost)
      const currentOverage = members
        ? members.reduce(
            (total, row) =>
              total + Math.max(0, parseDecimal(row.currentPeriodCost) - usageAllowance),
            0
          )
        : Math.max(0, currentPeriodCost - usageAllowance)
      const unbilledOverage = Math.max(0, currentOverage - billedOverageThisPeriod)

      logger.debug('Threshold billing check', {
        ...scope,
        billingTier: billingContext.tier.displayName,
        currentPeriodCost,
        usageAllowance,
        currentOverage,
        billedOverageThisPeriod,
        unbilledOverage,
        threshold,
      })

      if (unbilledOverage <= 0 || unbilledOverage < threshold) return

      const stripe = requireStripeClient()
      const customerId = subscription.stripeCustomerId
      if (!customerId) throw new Error('Original subscription Customer is missing')

      const billingPeriod = new Date(subscription.periodEnd ?? Date.now()).toISOString().slice(0, 7)

      const totalCents = Math.round(currentOverage * 100)
      const { invoiceId, billedCents } = await createAndFinalizeOverageInvoice(stripe, {
        customerId,
        stripeSubscriptionId,
        totalCents,
        thresholdCents: Math.round(threshold * 100),
        billedCents: Math.round(billedOverageThisPeriod * 100),
        description: `Threshold overage billing – ${billingPeriod}`,
        itemDescription: `Usage overage ($${unbilledOverage.toFixed(2)})`,
        metadata: {
          type: 'overage_threshold_billing',
          ...scope,
          workspaceId: workspaceId ?? '',
          workflowId: workflowId ?? '',
          subscriptionId: stripeSubscriptionId,
          billingPeriod: periodKey,
          currentPeriodCost: currentPeriodCost.toFixed(2),
          usageAllowance: usageAllowance.toFixed(2),
          currentOverage: currentOverage.toFixed(2),
        },
      })

      const amountBilled =
        billedCents === totalCents ? unbilledOverage : billedCents / 100 - billedOverageThisPeriod
      await tx
        .update(ledger)
        .set({
          billedOverageThisPeriod: sql`${ledger.billedOverageThisPeriod} + ${amountBilled}`,
          ...(organizationId ? { updatedAt: new Date() } : {}),
        })
        .where(owner)

      if (invoiceId)
        logger.info('Successfully created and finalized threshold overage invoice', {
          ...scope,
          amountBilled,
          invoiceId,
          newBilledTotal: billedOverageThisPeriod + amountBilled,
        })
    })
  } catch (error) {
    if ((params.strict || retainedPeriod) && !(error instanceof UnsettledSubscriptionWorkError))
      throw error
    logger.error('Error in threshold billing check', {
      userId,
      workspaceId,
      workflowId,
      error,
    })
  }
}
