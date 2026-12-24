import { createHash } from 'node:crypto'
import { db } from '@tradinggoose/db'
import {
  idempotencyKey,
  organization,
  organizationBillingLedger,
  organizationMemberBillingLedger,
  subscription,
  userStats,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, ne, type SQL, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import {
  compareUsage,
  lockBillingAccount,
  readEffectiveSubscription,
  selectUsageOwner,
} from '@/lib/billing/core/subscription'
import { decrementGrantedOnboardingAllowanceByCurrentPeriodUsage } from '@/lib/billing/core/usage'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import {
  requireBillingLedger,
  retrieveSubscription,
  stripeId,
} from '@/lib/billing/subscriptions/utils'
import {
  type BillingReference,
  getBillingTierById,
  isOnboardingSubscription,
  type SubscriptionWithTier,
  usesIndividualBillingLedger,
} from '@/lib/billing/tiers'
import type { WorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { overageNamespace } from '@/lib/idempotency/cleanup'
import { createLogger } from '@/lib/logs/console/logger'
import { stripeClient } from '@/lib/system-services/stripe-runtime'

const logger = createLogger('UsageAccrual')

export type UsageTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
export type UsageAccrual = {
  currentUsageBefore: number
  currentUsageAfter: number
  report?: () => Promise<void>
}

function periodBalance(
  row: Pick<typeof userStats.$inferSelect, 'currentPeriodCost' | 'currentPeriodCopilotCost'>
) {
  return {
    currentPeriodCost: String(row.currentPeriodCost),
    currentPeriodCopilotCost: String(row.currentPeriodCopilotCost),
  }
}
type PeriodBalance = ReturnType<typeof periodBalance>
export const payerLedger = (id: string, team: boolean) =>
  team
    ? { table: organizationBillingLedger, where: eq(organizationBillingLedger.organizationId, id) }
    : { table: userStats, where: eq(userStats.userId, id) }
export const memberWhere = (organizationId: string, userId: string) =>
  and(
    eq(organizationMemberBillingLedger.organizationId, organizationId),
    eq(organizationMemberBillingLedger.userId, userId)
  )

export async function lockUsageSubscription(tx: Pick<UsageTransaction, 'select'>, id: string) {
  const [row] = await tx.select().from(subscription).where(eq(subscription.id, id)).for('update')
  if (!row) throw new Error('Billing subscription disappeared')
  return { ...row, metadata: (row.metadata ?? {}) as UsageMetadata }
}

// Rates belong to the admitted work. Allowances follow the catalog until the period closes.
export async function readUsageTier(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select'>
) {
  if (isOnboardingSubscription(sub)) return sub.tier
  const tier = await getBillingTierById(sub.tier.id, tx)
  if (!tier) throw new Error('Missing billing tier for usage')
  return tier
}

export async function readPooledUsageLimit(
  tx: Pick<UsageTransaction, 'select'>,
  organizationId: string,
  terms: Pick<SubscriptionWithTier, 'tier' | 'seats'>
) {
  const [team] = await tx
    .select({
      cap: sql<string>`greatest(${organization.orgUsageLimit}, ${terms.tier.includedUsageLimitUsd ?? 0}::numeric * ${Math.max(terms.seats ?? 1, 1)}::numeric)::text`,
    })
    .from(organization)
    .where(eq(organization.id, organizationId))
  return requireBillingLedger(team, 'pooled allowance').cap
}

// A retained contract can still spend from the current owner's shared balance.
export async function isUsagePeriodLive(
  tx: Pick<UsageTransaction, 'select'>,
  retained: UsageSettlement | null | undefined
) {
  if (!retained) return true
  if (!retained.sharedPeriod) return false
  const [owner] = await selectUsageOwner(retained.subscription, tx)
  return (owner?.metadata as UsageMetadata | undefined)?.sharedPeriod === retained.sharedPeriod
}

// Match the admitted account and period before writing to either balance.
async function lockAdmittedPeriod(tx: UsageTransaction, sub: SubscriptionWithTier) {
  const account = await lockBillingAccount(tx, sub)
  // After team deletion there is no account row to serialize late sibling writes.
  if (!account && sub.referenceType === 'organization')
    await tx
      .select({ id: subscription.id })
      .from(subscription)
      .where(
        and(
          eq(subscription.referenceType, 'organization'),
          eq(subscription.referenceId, sub.referenceId)
        )
      )
      .orderBy(subscription.id)
      .limit(1)
      .for('update')
  const row = await lockUsageSubscription(tx, sub.id)
  const key = usagePeriodKey(sub)
  const retained = row.metadata.usageSettlements?.[key]
  const captured = retained ? retained.subscription : row.metadata.usageSubscription
  if (
    !captured ||
    usagePeriodKey(captured) !== key ||
    captured.id !== sub.id ||
    captured.referenceType !== sub.referenceType ||
    captured.referenceId !== sub.referenceId ||
    (sub.stripeSubscriptionId && captured.stripeCustomerId !== sub.stripeCustomerId)
  )
    throw new Error('Admitted billing period has no settlement receipt')
  return { row, retained, account, key }
}

type UsageSource = {
  userId: string
  workspaceId?: string | null
  workflowId?: string | null
  billingContext: WorkspaceBillingContext
}

export async function accrueUserUsageCost(
  params: UsageSource & {
    cost: number
    isCopilotCharge?: boolean
    extraUpdates?: Partial<Record<`total${string}`, SQL>>
    reason: string
  },
  transaction?: UsageTransaction
): Promise<UsageAccrual | undefined> {
  const { billingContext: context, cost, extraUpdates = {} } = params
  if (!Number.isFinite(cost) || cost < 0) throw new Error('Invalid usage cost')
  if (cost === 0 && Object.keys(extraUpdates).length === 0) return
  const { billingUserId, billingOwner, subscription: sub } = context
  const organizationId = billingOwner.type === 'organization' ? billingOwner.organizationId : null
  const payerId = organizationId ?? billingUserId
  if (
    !billingUserId ||
    (billingOwner.type === 'user' ? billingOwner.userId !== billingUserId : !organizationId) ||
    (sub && (sub.referenceType !== billingOwner.type || sub.referenceId !== payerId))
  )
    throw new Error('Invalid admitted billing owner')
  const individual = organizationId !== null && context.scopeType === 'organization_member'
  const payer = payerLedger(payerId, organizationId !== null)
  const member = individual && {
    table: organizationMemberBillingLedger,
    where: memberWhere(organizationId, billingUserId),
  }

  const accrue = async (tx: UsageTransaction): Promise<UsageAccrual> => {
    const period = sub && (await lockAdmittedPeriod(tx, sub))
    const retained = period?.retained
    const live = await isUsagePeriodLive(tx, retained)
    const siblings =
      !live && period && retained?.sharedPeriod
        ? await lockSharedReceipts(tx, retained.subscription, retained.sharedPeriod, period.row)
        : []
    const targets = []
    const usage: UsageAccrual = {
      currentUsageBefore: 0,
      currentUsageAfter: 0,
    }
    // Lock the payer before creating an individual ledger, then use the last scope's balance.
    for (const target of member ? [payer, member] : [payer]) {
      if (target === member && organizationId)
        await tx
          .insert(organizationMemberBillingLedger)
          .values({ organizationId, userId: billingUserId })
          .onConflictDoNothing()
      const [row] = await tx
        .select({ currentPeriodCost: target.table.currentPeriodCost })
        .from(target.table)
        .where(target.where)
        .for('update')
      // Team deletion cascades both ledgers but leaves the subscription's retained periods.
      if (!row && target === payer && retained && organizationId && !period?.account) break
      usage.currentUsageBefore = Number(requireBillingLedger(row, params.reason).currentPeriodCost)
      targets.push(target)
    }
    const grant = retained?.onboardingAllowanceUsd
    const debit =
      retained &&
      grant !== undefined &&
      cost > 0 &&
      !(await compareUsage(tx, retained.currentPeriodCost, grant)).isExceeded
    const remaining = sql`greatest(0, ${userStats.grantedOnboardingAllowanceUsd} -
      least(${cost}::numeric, greatest(0, ${grant}::numeric - ${retained?.currentPeriodCost}::numeric)))`
    const updateDefaultLimit =
      debit &&
      isOnboardingSubscription(
        await readEffectiveSubscription({ referenceType: 'user', referenceId: billingUserId }, tx)
      )
    for (const target of targets) {
      const [updated] = await tx
        .update(target.table)
        .set({
          totalCost: sql`total_cost + ${cost}`,
          ...(debit && { grantedOnboardingAllowanceUsd: remaining }),
          ...(updateDefaultLimit && {
            customUsageLimit: remaining,
            customUsageLimitUpdatedAt: new Date(),
          }),
          ...(live && { currentPeriodCost: sql`current_period_cost + ${cost}` }),
          ...(params.isCopilotCharge && { totalCopilotCost: sql`total_copilot_cost + ${cost}` }),
          ...(params.isCopilotCharge &&
            live && { currentPeriodCopilotCost: sql`current_period_copilot_cost + ${cost}` }),
          lastActive: new Date(),
          ...(organizationId && { updatedAt: new Date() }),
          ...extraUpdates,
        })
        .where(target.where)
        .returning({ currentPeriodCost: target.table.currentPeriodCost })
      usage.currentUsageAfter = Number(updated.currentPeriodCost)
    }
    if (period && retained) {
      const actor = individual
        ? (retained.memberCosts[billingUserId] ??= {
            currentPeriodCost: '0',
            currentPeriodCopilotCost: '0',
          })
        : retained
      if (!live) usage.currentUsageBefore = Number(actor.currentPeriodCost)
      if (cost)
        for (const balance of individual ? [retained, actor] : [retained]) {
          const [next] = await tx.execute<PeriodBalance>(sql`select
          trim_scale(${balance.currentPeriodCost}::numeric + ${cost}::numeric)::text as "currentPeriodCost",
          trim_scale(${balance.currentPeriodCopilotCost}::numeric + ${params.isCopilotCharge ? cost : 0}::numeric)::text as "currentPeriodCopilotCost"`)
          balance.currentPeriodCost = next.currentPeriodCost
          balance.currentPeriodCopilotCost = next.currentPeriodCopilotCost
        }
      if (!live) usage.currentUsageAfter = Number(actor.currentPeriodCost)
      if (!cost) return usage
      // The closing webhook may have succeeded before this work finished.
      if (!live && retained.subscription.stripeSubscriptionId)
        await queueOverage(tx, retained.subscription)
      await syncSharedBalance(tx, siblings, retained)
      await tx
        .update(subscription)
        .set({ metadata: period.row.metadata })
        .where(eq(subscription.id, period.row.id))
    }
    if (cost && sub?.stripeSubscriptionId) usage.report = () => billOverage(sub)
    return usage
  }
  if (transaction) return accrue(transaction)
  const { report, ...usage } = await db.transaction(accrue)
  await report?.()
  return usage
}

type UsageSettlement = PeriodBalance & {
  subscription: SubscriptionWithTier
  sharedPeriod?: string
  closesSharedPeriod?: boolean
  closedBy?: string
  memberCosts: Record<string, PeriodBalance>
  billedOverage: string
  onboardingAllowanceUsd?: string
  customUsageLimit?: string
  pooledUsageLimit?: string
}

export type InvoicePayment = {
  stripeCustomerId: string
  stripeSubscriptionId: string
  invoiceId: string
  outcome?: 'failed' | 'paid' | 'void'
  changeEvidence?: 'pending' | 'voided'
  noticeAttempted?: boolean
}

export type UsageMetadata = Record<string, unknown> & {
  pendingSeatSync?: boolean
  seatSyncEventId?: string
  invoicePayments?: InvoicePayment[]
  usageSubscription?: SubscriptionWithTier
  sharedPeriod?: string
  usageSettlements?: Record<string, UsageSettlement>
}
export const usagePeriodKey = (
  sub: Pick<SubscriptionWithTier, 'stripeSubscriptionId' | 'periodStart' | 'tier'>
) =>
  `${sub.stripeSubscriptionId}:${sub.tier.usageScope}:${sub.periodStart ? new Date(sub.periodStart).toISOString() : ''}`

export const retainedStripeSubscription = (id: string) =>
  sql`(${subscription.metadata}->'usageSettlements')::jsonb @? ${`$.* ? (@.subscription.stripeSubscriptionId == ${JSON.stringify(id)})`}::jsonpath`

function periodReceipts(
  tx: Pick<UsageTransaction, 'select'>,
  payer: BillingReference,
  path: string,
  excludeId?: string
) {
  return tx
    .select({ id: subscription.id, metadata: subscription.metadata })
    .from(subscription)
    .where(
      and(
        eq(subscription.referenceType, payer.referenceType),
        eq(subscription.referenceId, payer.referenceId),
        excludeId ? ne(subscription.id, excludeId) : undefined,
        sql`(${subscription.metadata}->'usageSettlements')::jsonb @? ${path}::jsonpath`
      )
    )
}

// A replacement can close a different subscription belonging to the same payer.
export async function retryPeriodCollection(
  tx: UsageTransaction,
  payer: BillingReference,
  eventId: string
) {
  const path = `$.* ? (@.closedBy == ${JSON.stringify(eventId)})`
  const [row] = await periodReceipts(tx, payer, path).limit(1)
  const receipts = (row?.metadata as UsageMetadata | undefined)?.usageSettlements
  const closed = Object.values(receipts ?? {}).find((r) => r.closedBy === eventId)
  if (closed) return () => billOverage(closed.subscription, 'webhook')
}

async function lockSharedReceipts(
  tx: Pick<UsageTransaction, 'select'>,
  payer: BillingReference,
  sharedPeriod: string,
  held?: Awaited<ReturnType<typeof lockUsageSubscription>>,
  options?: { noWait: true }
) {
  const path = `$.* ? (@.sharedPeriod == ${JSON.stringify(sharedPeriod)})`
  const others = await periodReceipts(tx, payer, path, held?.id)
    .orderBy(subscription.id)
    .for('update', options)
  // A returning subscription can hold multiple receipts for the same shared period.
  return held ? [held, ...others] : others
}

// Confirmed payments are cumulative across the shared period, including on resumption.
async function periodBalances(
  tx: Pick<UsageTransaction, 'select'>,
  balance: UsageSettlement,
  held?: Awaited<ReturnType<typeof lockUsageSubscription>>
) {
  const balances = [balance]
  const { sharedPeriod, subscription } = balance
  if (!sharedPeriod) return balances
  const rows = await lockSharedReceipts(
    tx,
    subscription,
    sharedPeriod,
    held,
    held ? undefined : { noWait: true }
  )
  for (const row of rows) {
    const receipts = (row.metadata as UsageMetadata).usageSettlements
    for (const other of Object.values(receipts ?? {}))
      if (other !== balance && other.sharedPeriod === sharedPeriod) balances.push(other)
  }
  return balances
}

const maximumReported = (balances: UsageSettlement[]) =>
  sql`(select max(amount::numeric) from jsonb_array_elements_text(${JSON.stringify(balances.map((row) => row.billedOverage))}::jsonb) as totals(amount))`

// Admissions keep their original terms. The last effective contract prices the shared spending.
async function syncSharedBalance(
  tx: Pick<UsageTransaction, 'update'>,
  rows: Awaited<ReturnType<typeof lockSharedReceipts>>,
  balance: UsageSettlement,
  closing = false
) {
  for (const row of rows) {
    const metadata = row.metadata as UsageMetadata
    for (const receipt of Object.values(metadata.usageSettlements ?? {})) {
      if (receipt.sharedPeriod !== balance.sharedPeriod) continue
      if (closing) receipt.closesSharedPeriod = receipt === balance || undefined
      receipt.currentPeriodCost = balance.currentPeriodCost
      receipt.currentPeriodCopilotCost = balance.currentPeriodCopilotCost
      receipt.memberCosts = balance.memberCosts
    }
    if (row.id !== balance.subscription.id)
      await tx.update(subscription).set({ metadata }).where(eq(subscription.id, row.id))
  }
}

export async function resetUsageForSubscription(
  sub: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select' | 'update'>,
  resumed?: UsageSettlement
) {
  const members = organizationMemberBillingLedger
  const reset = (table: typeof userStats | typeof organizationBillingLedger | typeof members) => {
    // Rotate all actors in one update, including members with no usage in the returning scope.
    const costs = resumed && table === members ? JSON.stringify(resumed.memberCosts) : null
    const amount = (field: 'currentPeriodCost' | 'currentPeriodCopilotCost') =>
      costs
        ? sql`coalesce((${costs}::jsonb -> ${members.userId} ->> ${field}::text)::numeric, 0)`
        : (resumed?.[field] ?? '0')
    return {
      lastPeriodCost: sql`${table.currentPeriodCost}`,
      lastPeriodCopilotCost: sql`${table.currentPeriodCopilotCost}`,
      currentPeriodCost: amount('currentPeriodCost'),
      currentPeriodCopilotCost: amount('currentPeriodCopilotCost'),
    }
  }
  const billedOverageThisPeriod = resumed?.sharedPeriod
    ? maximumReported(await periodBalances(tx, resumed))
    : (resumed?.billedOverage ?? '0')
  if (isOnboardingSubscription(sub))
    return decrementGrantedOnboardingAllowanceByCurrentPeriodUsage(
      sub.referenceId,
      tx,
      resumed && {
        ...periodBalance(resumed),
        billedOverageThisPeriod,
        customUsageLimit: resumed.customUsageLimit,
      }
    )
  const team = sub.referenceType === 'organization'
  const { table, where } = payerLedger(sub.referenceId, team)
  const [ledger] = await tx
    .update(table)
    .set({ ...reset(table), billedOverageThisPeriod, ...(team && { updatedAt: new Date() }) })
    .where(where)
    .returning({ updated: sql`true` })
  if (team && ledger)
    await tx
      .update(members)
      .set({ ...reset(members), updatedAt: new Date() })
      .where(eq(members.organizationId, sub.referenceId))
}

export async function closeUsagePeriod(
  previous: SubscriptionWithTier,
  tx: Pick<UsageTransaction, 'select' | 'update' | 'insert'>,
  eventId?: string,
  resumed?: UsageSettlement,
  sharedPeriod?: string
) {
  const row = await lockUsageSubscription(tx, previous.id)
  const { metadata } = row
  const key = usagePeriodKey(previous)
  if (!metadata.usageSettlements?.[key]) {
    // Native writes already hold a subscription that late accrual may be waiting for.
    const siblings =
      !sharedPeriod && metadata.sharedPeriod
        ? await lockSharedReceipts(tx, previous, metadata.sharedPeriod, row, { noWait: true })
        : []
    const receipt = await readPeriodBalance(previous, row, tx)
    metadata.usageSettlements = { ...metadata.usageSettlements, [key]: receipt }
    receipt.sharedPeriod = sharedPeriod ?? metadata.sharedPeriod
    if (!sharedPeriod) {
      if (previous.stripeSubscriptionId) {
        receipt.closedBy = eventId
        await queueOverage(tx, previous)
      }
      await syncSharedBalance(tx, siblings, receipt, true)
      await resetUsageForSubscription(previous, tx, resumed)
    }
  }
  metadata.usageSubscription = undefined
  metadata.sharedPeriod = undefined
  await tx.update(subscription).set({ metadata }).where(eq(subscription.id, row.id))
  return metadata
}

async function readPeriodBalance(
  sub: SubscriptionWithTier,
  row: Pick<
    SubscriptionWithTier,
    'billingTierId' | 'stripeSubscriptionId' | 'periodStart' | 'seats'
  >,
  tx: Pick<UsageTransaction, 'select'>
) {
  const team = sub.referenceType === 'organization'
  const pooled = team && sub.tier.usageScope === 'pooled'
  const { table, where } = payerLedger(sub.referenceId, team)
  const [payer] = await tx.select().from(table).where(where).for('update')
  const ledger = requireBillingLedger(payer, 'period settlement')
  const members =
    team && usesIndividualBillingLedger(sub.tier)
      ? await tx
          .select()
          .from(organizationMemberBillingLedger)
          .where(eq(organizationMemberBillingLedger.organizationId, sub.referenceId))
          .orderBy(organizationMemberBillingLedger.userId)
          .for('update')
      : []
  const defaultPeriod = isOnboardingSubscription(sub)
  const captured = { ...sub, tier: await readUsageTier(sub, tx), metadata: null }
  // Never borrow seats from a later period or plan.
  if (
    pooled &&
    row.billingTierId === sub.billingTierId &&
    usagePeriodKey({ ...row, tier: sub.tier }) === usagePeriodKey(sub)
  )
    captured.seats = row.seats
  const receipt: UsageSettlement = {
    subscription: captured,
    ...periodBalance(ledger),
    memberCosts: Object.fromEntries(
      members.map((member) => [member.userId, periodBalance(member)])
    ),
    billedOverage: ledger.billedOverageThisPeriod,
  }
  if ('grantedOnboardingAllowanceUsd' in ledger) {
    receipt.customUsageLimit = ledger.customUsageLimit ?? '0'
    if (defaultPeriod) receipt.onboardingAllowanceUsd = ledger.grantedOnboardingAllowanceUsd
  } else if (pooled) {
    receipt.pooledUsageLimit = await readPooledUsageLimit(tx, sub.referenceId, captured)
  }
  return receipt
}

async function createOverageInvoice(
  client: Stripe,
  customer: string,
  subscriptionId: string,
  key: string
) {
  const contract = await retrieveSubscription(client, subscriptionId, customer)
  const manual = contract.collection_method === 'send_invoice'
  if (manual && contract.days_until_due == null) throw new Error('Missing invoice payment terms')
  return client.invoices.create(
    {
      customer,
      subscription: subscriptionId,
      metadata: { tradinggoose_purpose: overageNamespace },
      collection_method: contract.collection_method,
      ...(manual && { days_until_due: contract.days_until_due! }),
      pending_invoice_items_behavior: 'exclude',
      auto_advance: false,
    },
    { idempotencyKey: `${key}-invoice` }
  )
}

// Stripe disables collection and reminders on open invoices when a subscription ends.
export async function resumeOverageInvoices(client: Stripe, sub: Stripe.Subscription) {
  const customer = stripeId(sub.customer)
  if (!customer) return
  const params = { customer, subscription: sub.id, status: 'open', limit: 100 } as const
  for await (const { id, auto_advance, metadata } of client.invoices.list(params)) {
    if (id && auto_advance === false && metadata?.tradinggoose_purpose === overageNamespace)
      await client.invoices.update(id, { auto_advance: true }, { idempotencyKey: `${id}-resume` })
  }
}

async function confirmOverageInvoice(
  client: Stripe,
  customer: string,
  invoice: Stripe.Invoice,
  cents: number
) {
  const { id } = invoice
  if (!id) throw new Error('Missing overage invoice ID')
  const line = invoice.lines.data[0]
  if (invoice.lines.has_more || invoice.lines.data.length > 1 || (line && line.amount <= 0))
    throw new Error('Invalid overage invoice lines')
  if (invoice.status === 'draft') {
    if (line && line.amount > cents) {
      // The allowance may have increased while this draft was waiting for collection.
      await client.invoices.updateLineItem(id, line.id, { amount: cents })
    } else if (!line)
      await client.invoiceItems.create(
        {
          invoice: id,
          customer,
          currency: 'usd',
          amount: cents,
          description: 'Usage above included allowance',
        },
        { idempotencyKey: `${id}-usage-${cents}` }
      )
    await client.invoices.finalizeInvoice(
      id,
      { auto_advance: true },
      { idempotencyKey: `${id}-finalize` }
    )
    return Math.min(line?.amount ?? cents, cents)
  }
  if (!line || (invoice.status !== 'open' && invoice.status !== 'paid')) {
    throw new Error('Unconfirmed overage invoice')
  }
  return line.amount
}

type PendingOverage = { id: string; invoiceId?: string }

// Closing and late accrual commit the same retry record, even while collection is disabled.
async function queueOverage(tx: Pick<UsageTransaction, 'insert'>, sub: SubscriptionWithTier) {
  await tx
    .insert(idempotencyKey)
    .values({ namespace: overageNamespace, key: usagePeriodKey(sub), result: { id: sub.id } })
    .onConflictDoNothing()
}

export async function retryOverage({
  result,
  key,
}: Pick<typeof idempotencyKey.$inferSelect, 'result' | 'key'>) {
  const { id } = result as PendingOverage
  const [row] = await db
    .select({ metadata: subscription.metadata })
    .from(subscription)
    .where(eq(subscription.id, id))
  const metadata = row?.metadata as UsageMetadata | undefined
  const sub = metadata?.usageSettlements?.[key]?.subscription ?? metadata?.usageSubscription
  if (!sub || sub.id !== id || usagePeriodKey(sub) !== key)
    throw new Error('Missing overage period')
  await billOverage(sub, 'cleanup')
}

// After commit, lock the payer again so concurrent completions invoice each cent once.
export async function billOverage(
  sub: SubscriptionWithTier,
  source?: 'webhook' | 'cleanup'
): Promise<void> {
  const client = stripeClient
  if (!client || !sub.stripeSubscriptionId) return
  const team = sub.referenceType === 'organization'
  let target = sub
  try {
    const collect = async (tx: UsageTransaction) => {
      const { billingEnabled, overageThresholdDollars } = await getResolvedBillingSettings(tx)
      if (!billingEnabled) return
      const { row, retained, key } = await lockAdmittedPeriod(tx, target)
      const closed = (await isUsagePeriodLive(tx, retained)) ? undefined : retained
      const current = retained && !closed ? await readEffectiveSubscription(target, tx) : null
      const terms = retained ? (closed?.subscription ?? current) : row.metadata.usageSubscription
      if (!terms?.stripeCustomerId || !terms.stripeSubscriptionId)
        throw new Error('Missing overage billing terms')
      const { stripeCustomerId: customer, stripeSubscriptionId } = terms
      const balance = closed ?? (await readPeriodBalance(terms, current ?? row, tx))
      if (!closed) balance.sharedPeriod = (retained ?? row.metadata).sharedPeriod
      const reported = await periodBalances(tx, balance, row)
      const captured = closed?.sharedPeriod
        ? reported.find((r) => r.closesSharedPeriod)?.subscription
        : balance.subscription
      if (!captured) throw new Error('Missing closing shared period')
      const individual = team && usesIndividualBillingLedger(captured.tier)
      const costs = individual
        ? Object.values(balance.memberCosts).map((member) => member.currentPeriodCost)
        : [balance.currentPeriodCost]
      const seats = team && !individual ? captured.seats : 1
      if (!seats || seats < 1) throw new Error('Missing native seat quantity')
      const [due] = await tx.execute<{ cents: string; delta: string; amount: string }>(sql`
          select reported::text as cents, (total - reported)::text as delta, trim_scale(total / 100)::text as amount
          from (select round(${maximumReported(reported)} * 100) as reported,
            round(sum(greatest(0, cost::numeric - ${captured.tier.includedUsageLimitUsd ?? 0}::numeric * ${seats}::numeric)) * 100) as total
            from jsonb_array_elements_text(${JSON.stringify(costs)}::jsonb) as costs(cost)) usage
          where (total > reported and total - reported >= ${overageThresholdDollars}::numeric * 100) or ${!!closed}`)
      // Below threshold, leave any shared draft pending without switching collection targets.
      if (!due) return
      const namespace = eq(idempotencyKey.namespace, overageNamespace)
      if (reported.length > 1) {
        // Resolve the original draft before a sibling invoices the same shared spending.
        const keys = reported.map((r) => usagePeriodKey(r.subscription))
        const receipts = await tx
          .select()
          .from(idempotencyKey)
          .where(and(namespace, inArray(idempotencyKey.key, keys)))
        const earlier = receipts.find((r) => (r.result as PendingOverage).invoiceId)
        if (earlier && earlier.key !== key) return reported[keys.indexOf(earlier.key)].subscription
      }
      const [pending] = await tx
        .delete(idempotencyKey)
        .where(and(namespace, eq(idempotencyKey.key, key)))
        .returning()
      const invoiceId = (pending?.result as PendingOverage | undefined)?.invoiceId
      const delta = Number(due.delta)
      if (!pending && (source === 'cleanup' || target !== sub)) return
      if (!invoiceId) {
        if (delta <= 0) return
        const period = balance.sharedPeriod ?? usagePeriodKey(captured)
        const invoiceKey = createHash('sha256')
          .update(`${sub.referenceId}:${period}:${due.cents}`)
          .digest('hex')
        const { id } = await createOverageInvoice(
          client,
          customer,
          stripeSubscriptionId,
          invoiceKey
        )
        if (!id) throw new Error('Missing overage invoice ID')
        // Commit the ID before adding an item. Stripe's idempotency key can expire.
        await tx.insert(idempotencyKey).values({
          namespace: overageNamespace,
          key,
          result: { id: target.id, invoiceId: id },
        })
        return target
      }
      const invoice = await client.invoices.retrieve(invoiceId)
      // A higher allowance can erase the debt, but not an invoice Stripe already finalized.
      if (delta <= 0 && invoice.status === 'draft') return
      const issued = await confirmOverageInvoice(client, customer, invoice, delta)
      let billed = due.amount
      if (issued !== delta) {
        const [confirmed] = await tx.execute<{ billed: string }>(sql`
          select trim_scale((${due.cents}::numeric + ${issued}::numeric) / 100)::text as billed`)
        billed = confirmed.billed
        if (pending && issued < delta && target === sub)
          await tx.insert(idempotencyKey).values({ ...pending, result: { id: sub.id } })
      }
      if (closed) {
        closed.billedOverage = billed
        await tx
          .update(subscription)
          .set({ metadata: row.metadata })
          .where(eq(subscription.id, row.id))
      } else {
        const { table, where } = payerLedger(sub.referenceId, team)
        await tx.update(table).set({ billedOverageThisPeriod: billed }).where(where)
      }
      if (issued < delta) return sub
    }
    for (;;) {
      const next = await db.transaction(collect)
      if (!next && target === sub) return
      target = next ?? sub
    }
  } catch (error) {
    if (source) throw error
    logger.error('Failed to invoice overage', { subscriptionId: sub.id, error })
  }
}
