import { db } from '@tradinggoose/db'
import {
  organizationBillingLedger,
  organizationMemberBillingLedger,
  subscription as subscriptionTable,
  userStats,
} from '@tradinggoose/db/schema'
import { eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { requireStripeClient } from '@/lib/billing/stripe-client'
import { getStripeCustomerDefaultPaymentMethodId } from '@/lib/billing/stripe-customers'
import {
  getSubscriptionUsageAllowanceUsd,
  getTierUsageAllowanceUsd,
  isFreeBillingTier,
  usesIndividualBillingLedger,
} from '@/lib/billing/tiers'
import {
  UnsettledSubscriptionWorkError,
  type UsageMetadata,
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
    description: string
    itemDescription: string
    metadata: Record<string, string>
    invoiceId?: string
  }
): Promise<string> {
  const stripeSub = await stripe.subscriptions.retrieve(params.stripeSubscriptionId)
  const method = stripeSub.default_payment_method
  let defaultPaymentMethod = typeof method === 'string' ? method : method?.id
  if (!defaultPaymentMethod) {
    try {
      const customer = await stripe.customers.retrieve(params.customerId)
      if (customer && !customer.deleted)
        defaultPaymentMethod = getStripeCustomerDefaultPaymentMethodId(customer)
    } catch (error) {
      logger.error('Failed to retrieve customer', { error })
    }
  }

  const customer =
    typeof stripeSub.customer === 'string' ? stripeSub.customer : stripeSub.customer.id
  if (customer !== params.customerId)
    throw new Error('Overage subscription Customer does not match')
  const finish = async (invoice: Stripe.Invoice) => {
    const metadata = invoice.metadata!
    const amount = Number(metadata.amountCents)
    if (
      !invoice.id ||
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      (typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id) !==
        params.customerId
    )
      throw new Error('Overage invoice identity or amount does not match')
    let hasItem = false
    for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 100 })) {
      if (line.metadata?.settlementKey !== metadata.settlementKey) continue
      if (line.amount !== amount) throw new Error('Overage invoice amount does not match')
      hasItem = true
    }
    if (!hasItem)
      await stripe.invoiceItems.create(
        {
          customer: params.customerId,
          invoice: invoice.id,
          amount,
          currency: 'usd',
          description: params.itemDescription,
          metadata,
        },
        { idempotencyKey: metadata.settlementKey }
      )
    if (invoice.status === 'draft')
      invoice = await stripe.invoices.finalizeInvoice(invoice.id, {
        auto_advance: stripeSub.collection_method === 'send_invoice',
      })
    else if (
      invoice.status === 'open' &&
      stripeSub.collection_method === 'send_invoice' &&
      !invoice.auto_advance
    )
      invoice = await stripe.invoices.update(invoice.id, { auto_advance: true })
    if (invoice.status !== 'open' && invoice.status !== 'paid')
      throw new Error('Overage invoice is not finalized')
    if (stripeSub.collection_method !== 'send_invoice') {
      if (invoice.status === 'open')
        invoice = await stripe.invoices.pay(invoice.id!, { payment_method: defaultPaymentMethod })
      if (invoice.status !== 'paid') throw new Error('Overage invoice payment is unresolved')
    }
    return invoice.id!
  }
  // Reconcile every known operation for this period before billing a newer measured total.
  // Native state survives an ambiguous response or a rolled-back local acknowledgement.
  const invoices = new Map<string, Stripe.Invoice>()
  if (params.invoiceId)
    invoices.set(params.invoiceId, await stripe.invoices.retrieve(params.invoiceId))
  for await (const invoice of stripe.invoices.list({ customer: params.customerId, limit: 100 })) {
    if (
      invoice.id &&
      invoice.metadata?.settlementKey &&
      invoice.metadata.subscriptionId === params.stripeSubscriptionId &&
      invoice.metadata.billingPeriod === params.metadata.billingPeriod
    )
      invoices.set(invoice.id, invoice)
  }
  let billed = params.billedCents
  let invoiceId = ''
  for (const invoice of invoices.values()) {
    const cumulative = Number(invoice.metadata?.totalCents)
    if (!Number.isSafeInteger(cumulative) || cumulative < 0)
      throw new Error('Overage invoice total is invalid')
    invoiceId = await finish(invoice)
    billed = Math.max(billed, cumulative)
  }
  if (billed >= params.totalCents) return invoiceId
  const key = `overage:${params.customerId}:${params.metadata.billingPeriod}:${params.totalCents}`
  const metadata = {
    ...params.metadata,
    settlementKey: key,
    amountCents: String(params.totalCents - billed),
    totalCents: String(params.totalCents),
  }
  const invoice = await stripe.invoices.create(
    {
      customer: params.customerId,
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
  return finish(invoice)
}

export async function checkAndBillOverageThreshold(params: {
  userId: string
  workspaceId?: string | null
  workflowId?: string | null
  billingContext?: WorkspaceBillingContext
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
      const [record] = await tx
        .select()
        .from(subscriptionTable)
        .where(eq(subscriptionTable.id, subscription.id))
        .for('update')
      if (!record) throw new Error('Billing subscription disappeared')
      const metadata = (record.metadata ?? {}) as UsageMetadata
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
      const ledger = organizationId ? organizationBillingLedger : userStats
      const owner = organizationId
        ? eq(organizationBillingLedger.organizationId, organizationId)
        : eq(userStats.userId, billingContext.billingUserId)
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
        : getSubscriptionUsageAllowanceUsd({ tier: subscription.tier, seats: record.seats })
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

      if (unbilledOverage <= 0 || unbilledOverage < threshold) {
        return
      }

      const amountToBill = unbilledOverage

      const stripe = requireStripeClient()
      const customerId = subscription.stripeCustomerId
      if (!customerId) throw new Error('Original subscription Customer is missing')

      const periodEnd = subscription.periodEnd
        ? Math.floor(new Date(subscription.periodEnd).getTime() / 1000)
        : Math.floor(Date.now() / 1000)
      const billingPeriod = new Date(periodEnd * 1000).toISOString().slice(0, 7)

      const totalOverageCents = Math.round(currentOverage * 100)

      logger.info('Creating threshold overage invoice', {
        ...scope,
        amountToBill,
        billingPeriod,
      })

      const invoiceId = await createAndFinalizeOverageInvoice(stripe, {
        customerId,
        stripeSubscriptionId,
        totalCents: totalOverageCents,
        billedCents: Math.round(billedOverageThisPeriod * 100),
        description: `Threshold overage billing – ${billingPeriod}`,
        itemDescription: `Usage overage ($${amountToBill.toFixed(2)})`,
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

      await tx
        .update(ledger)
        .set({
          billedOverageThisPeriod: sql`${ledger.billedOverageThisPeriod} + ${amountToBill}`,
          ...(organizationId ? { updatedAt: new Date() } : {}),
        })
        .where(owner)

      logger.info('Successfully created and finalized threshold overage invoice', {
        ...scope,
        amountBilled: amountToBill,
        invoiceId,
        newBilledTotal: billedOverageThisPeriod + amountToBill,
      })
    })
  } catch (error) {
    if (retainedPeriod && !(error instanceof UnsettledSubscriptionWorkError)) throw error
    logger.error('Error in threshold billing check', {
      userId,
      workspaceId,
      workflowId,
      error,
    })
  }
}
