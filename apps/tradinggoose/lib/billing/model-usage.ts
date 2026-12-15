import { db } from '@tradinggoose/db'
import { workflowExecutionLogs } from '@tradinggoose/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { checkServerSideUsageLimits } from '@/lib/billing/calculations/usage-monitor'
import {
  getTierCopilotCostMultiplier,
  getTierWorkflowModelCostMultiplier,
} from '@/lib/billing/tiers'
import { accrueUserUsageCost, type UsageTransaction } from '@/lib/billing/usage-accrual'
import {
  resolveExecutionBillingContext,
  restoreBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import type { ExecutionBilling } from '@/lib/logs/execution/logging-factory'
import { type NativeCost, type NativeUsage, resultAccounting } from '@/lib/mastra/usage'

// Renew every 30s and abort one interval before the 90s crash expiry.
const REQUEST_RENEWAL_MS = 30_000
const copilotPurposes = new Set(['copilot', 'title', 'wand'])

export interface ModelUsageScope {
  requestLease?: AbortController & { stop?: (attemptId?: string) => void }
  billingContext?: WorkspaceBillingContext | null
  actorUserId: string
  funding: 'byok' | 'account'
  workspaceId?: string | null
  workflowId?: string | null
  executionId?: string
  runId: string
  model: string
  purpose: string
  signal?: AbortSignal
}

export async function assertModelUsageAllowed(scope: ModelUsageScope) {
  scope.signal?.throwIfAborted()
  if (scope.funding === 'byok') return
  scope.billingContext =
    scope.billingContext === undefined
      ? await resolveExecutionBillingContext({
          ...scope,
          executionId: copilotPurposes.has(scope.purpose) ? undefined : scope.executionId,
        })
      : restoreBillingContext(scope.billingContext)
  const billingContext = scope.billingContext
  scope.signal?.throwIfAborted()
  if (!billingContext) return
  const status = await checkServerSideUsageLimits({
    userId: billingContext.billingUserId,
    workspaceId: scope.workspaceId,
    workflowId: scope.workflowId,
    billingContext,
  })
  if (status.isExceeded)
    throw Object.assign(new Error(status.message ?? 'Usage allowance exhausted'), { status: 402 })
  scope.signal?.throwIfAborted()
}

/** The existing execution log owns native attempts independently of an HTTP response. */
async function writeWorkflowModelUsage(
  scope: ModelUsageScope,
  attemptId: string,
  result?: { usage: NativeUsage; cost: NativeCost } | 'renew'
) {
  const { workflowId, workspaceId, executionId } = scope
  if (copilotPurposes.has(scope.purpose) || !workflowId || !workspaceId || !executionId) return
  const observation = await db.transaction(async (tx) => {
    const [execution] = await tx
      .select()
      .from(workflowExecutionLogs)
      .where(
        and(
          // Deletion clears the FK, but an admitted attempt still owns its completion.
          result ? undefined : eq(workflowExecutionLogs.workflowId, workflowId),
          eq(workflowExecutionLogs.workspaceId, workspaceId),
          eq(workflowExecutionLogs.executionId, executionId),
          sql`${workflowExecutionLogs.executionData}->'environment'->>'userId' = ${scope.actorUserId}`
        )
      )
      .limit(1)
      .for('update')
    if (!execution) return
    const data = (execution.executionData ?? {}) as Record<string, any>
    const billing = data.billing ?? {}
    const nativeUsage: NonNullable<ExecutionBilling['nativeUsage']> = billing.nativeUsage ?? {}
    const previous = Object.hasOwn(nativeUsage, attemptId) ? nativeUsage[attemptId] : undefined
    // Completion can upgrade an owned attempt after cancellation, but cannot admit new work then.
    if (!previous && (result || execution.endedAt)) return
    if (
      previous &&
      (previous.model !== scope.model ||
        (previous.cost?.accountCost === null) !== (scope.funding === 'byok'))
    )
      throw new Error('Native workflow usage identity changed')
    if (previous && Object.hasOwn(previous, 'tokens')) {
      // Renewal can see committed tokens before the completion caller receives its acknowledgement.
      if (result === 'renew') scope.requestLease?.stop?.(attemptId)
      return { cost: previous.cost!, needsSettlement: Boolean(execution.endedAt || data.pause) }
    }
    if (result === 'renew' && (previous?.pendingUntil ?? 0) <= Date.now()) return
    const completed = result === 'renew' ? undefined : result
    const cost: NativeCost = {
      ...(completed?.cost ?? { status: 'unavailable' }),
      ...(scope.funding === 'byok' ? { accountCost: null } : {}),
    }
    const pendingUntil = completed ? undefined : Date.now() + 3 * REQUEST_RENEWAL_MS
    const facts = {
      model: scope.model,
      cost,
      ...(completed ? { tokens: resultAccounting(completed.usage).tokens } : { pendingUntil }),
      generatedFields: completed ? ['model', 'tokens', 'cost'] : ['model', 'cost'],
    }
    await tx
      .update(workflowExecutionLogs)
      .set({
        executionData: {
          ...data,
          billing: { ...billing, nativeUsage: { ...nativeUsage, [attemptId]: facts } },
        },
      })
      .where(eq(workflowExecutionLogs.id, execution.id))
    return { cost, pendingUntil, needsSettlement: Boolean(execution.endedAt || data.pause) }
  })
  if (result === 'renew') return observation
  if (result) scope.requestLease?.stop?.(attemptId)
  if (!result && !observation) throw new Error('Workflow execution is not accepting model requests')
  // Commit observations before billing: a ledger outage must not erase completed usage.
  if (observation?.needsSettlement) {
    const { executionLogger } = await import('@/lib/logs/execution/logger')
    await executionLogger.settleWorkflowExecutionUsage(executionId)
  }
  return observation
}

/** Refused workflow admissions throw; unscoped requests return false. */
export async function beginWorkflowModelUsage(scope: ModelUsageScope, attemptId: string) {
  const lease = scope.requestLease
  lease?.signal.throwIfAborted()
  lease?.stop?.()
  const receipt = await writeWorkflowModelUsage(scope, attemptId)
  if (!receipt || !lease) return Boolean(receipt)
  let renewal: ReturnType<typeof setTimeout>
  let deadline: ReturnType<typeof setTimeout>
  const stop = (id = attemptId) => {
    if (id !== attemptId) return
    clearTimeout(renewal)
    clearTimeout(deadline)
    lease.stop = undefined
  }
  const lost = (cause?: unknown) => {
    if (lease.stop !== stop) return
    stop()
    lease.abort(new Error('Workflow model request lease lost', { cause }))
  }
  const arm = (until = 0) => {
    if (lease.stop !== stop) return
    const abortAt = until - REQUEST_RENEWAL_MS
    if (Date.now() >= abortAt) return lost()
    clearTimeout(deadline)
    deadline = setTimeout(lost, abortAt - Date.now()).unref()
    renewal = setTimeout(() => {
      writeWorkflowModelUsage(scope, attemptId, 'renew').then(
        (row) => (Date.now() < abortAt ? arm(row?.pendingUntil) : lost()),
        lost
      )
    }, REQUEST_RENEWAL_MS).unref()
  }
  lease.stop = stop
  arm(receipt.pendingUntil)
  lease.signal.throwIfAborted()
  return true
}

/** Owned workflow observations settle through their log; other calls accrue directly. */
export async function recordModelUsage(
  scope: ModelUsageScope,
  usage: NativeUsage,
  cost: NativeCost,
  attemptId = scope.runId,
  transaction?: UsageTransaction
): Promise<NativeCost> {
  const observation = await writeWorkflowModelUsage(scope, attemptId, { usage, cost })
  if (observation) return observation.cost
  if (scope.funding === 'byok') return { ...cost, accountCost: null }
  const copilot = copilotPurposes.has(scope.purpose)
  const billingContext = scope.billingContext
  if (billingContext === undefined) throw new Error('Model billing context was not admitted')
  if (!billingContext) return cost
  if (cost.total !== undefined && (!Number.isFinite(cost.total) || cost.total < 0))
    throw new Error(`Model cost is unavailable for ${scope.model}`)
  const usdCost =
    cost.status !== 'partial' &&
    cost.status !== 'unavailable' &&
    (cost.currency === undefined || cost.currency === 'USD')
      ? cost.total
      : undefined
  if (usdCost === undefined && !copilot)
    throw new Error(`Model cost is unavailable for ${scope.model}`)
  const tokens =
    usage.totalTokens ??
    (usage.inputTokens !== undefined && usage.outputTokens !== undefined
      ? usage.inputTokens + usage.outputTokens
      : undefined)
  if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 0))
    throw new Error('Model token usage must be a nonnegative safe integer')
  const multiplier = copilot
    ? getTierCopilotCostMultiplier(billingContext.tier)
    : getTierWorkflowModelCostMultiplier(billingContext.tier)
  // Unknown model costs remain unknown; a zero ledger delta records only the usage counters.
  const chargedCost = usdCost === undefined ? 0 : usdCost * multiplier
  if (!Number.isFinite(chargedCost) || chargedCost < 0)
    throw new Error('Model charge must be finite and nonnegative')
  const accrued = await accrueUserUsageCost(
    {
      userId: scope.actorUserId,
      workspaceId: scope.workspaceId,
      workflowId: scope.workflowId,
      billingContext,
      cost: chargedCost,
      reason: scope.purpose,
      skipThresholdBilling: Boolean(transaction) || usdCost === undefined,
      extraUpdates: {
        ...(tokens !== undefined ? { totalTokensUsed: sql`total_tokens_used + ${tokens}` } : {}),
        ...(copilot
          ? {
              ...(usdCost !== undefined
                ? {
                    totalCopilotCost: sql`total_copilot_cost + ${chargedCost}`,
                    currentPeriodCopilotCost: sql`current_period_copilot_cost + ${chargedCost}`,
                  }
                : {}),
              totalCopilotCalls: sql`total_copilot_calls + 1`,
              ...(tokens !== undefined
                ? { totalCopilotTokens: sql`total_copilot_tokens + ${tokens}` }
                : {}),
            }
          : {}),
      },
    },
    transaction
  )
  if (!accrued) throw new Error('Model usage billing ledger is missing')
  if (usdCost === undefined) return cost
  const reportedCost = { ...cost, total: chargedCost }
  for (const field of ['input', 'output', 'availableTotal'] as const) {
    const amount = cost[field]
    if (amount !== undefined) reportedCost[field] = amount * multiplier
  }
  return reportedCost
}
