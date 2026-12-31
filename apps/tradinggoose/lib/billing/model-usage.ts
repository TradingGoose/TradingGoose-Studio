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
  admittedWorkflow,
  resolveExecutionBillingContext,
  restoreBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { sameModelAttempt } from '@/lib/logs/execution/logging-factory'
import type { InferenceFacts } from '@/lib/mastra/result'
import { type NativeCost, type NativeUsage, resultAccounting } from '@/lib/mastra/usage'

const copilotPurposes = new Set(['copilot', 'title', 'wand'])
const attemptOwners = Symbol('workflow attempt owners')

export interface ModelUsageScope {
  [attemptOwners]?: Map<string, NonNullable<ReturnType<typeof admittedWorkflow.getStore>>>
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
  claimUsage?: (tx: UsageTransaction, attemptId: string) => Promise<boolean>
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
  completed?: { usage: NativeUsage; cost: NativeCost }
) {
  const { workflowId, workspaceId, executionId } = scope
  if (copilotPurposes.has(scope.purpose) || !workflowId || !workspaceId || !executionId) return
  // Provider callbacks can finish outside the admitting worker's async context.
  const owner = completed ? scope[attemptOwners]?.get(attemptId) : admittedWorkflow.getStore()
  const cost: NativeCost = {
    ...(completed?.cost ?? { status: 'unavailable' }),
    ...(scope.funding === 'byok' ? { accountCost: null } : {}),
  }
  const facts: InferenceFacts = {
    model: scope.model,
    cost,
    ...(completed
      ? { tokens: resultAccounting(completed.usage).tokens }
      : { pendingExecutionId: owner?.id }),
    generatedFields: completed ? ['model', 'tokens', 'cost'] : ['model', 'cost'],
  }
  // Keep the measurement with its worker until the observation commits.
  if (completed && owner?.userId === scope.actorUserId)
    (owner.uncommittedUsage ??= new Map()).set(attemptId, { workspaceId, executionId, facts })
  const observation = await db.transaction(async (tx) => {
    const [execution] = await tx
      .select()
      .from(workflowExecutionLogs)
      .where(
        and(
          // Deletion clears the FK, but an admitted attempt still owns its completion.
          completed ? undefined : eq(workflowExecutionLogs.workflowId, workflowId),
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
    const nativeUsage: Record<string, InferenceFacts> = billing.nativeUsage ?? {}
    const previous = Object.hasOwn(nativeUsage, attemptId) ? nativeUsage[attemptId] : undefined
    // Completion can upgrade an owned attempt after cancellation, but cannot admit new work then.
    if (!previous && (completed || execution.endedAt)) return
    if (previous && !sameModelAttempt(previous, facts))
      throw new Error('Native workflow usage identity changed')
    if (previous && (!completed || Object.hasOwn(previous, 'tokens')))
      return { cost: previous.cost!, needsSettlement: Boolean(execution.endedAt || data.pause) }
    await tx
      .update(workflowExecutionLogs)
      .set({
        executionData: {
          ...data,
          billing: { ...billing, nativeUsage: { ...nativeUsage, [attemptId]: facts } },
        },
      })
      .where(eq(workflowExecutionLogs.id, execution.id))
    return { cost, needsSettlement: Boolean(execution.endedAt || data.pause) }
  })
  if (!observation) throw new Error('Workflow execution is not accepting model requests')
  if (completed) {
    owner?.uncommittedUsage?.delete(attemptId)
    scope[attemptOwners]?.delete(attemptId)
  } else if (owner) (scope[attemptOwners] ??= new Map()).set(attemptId, owner)
  // Commit observations before billing: a ledger outage must not erase completed usage.
  if (observation.needsSettlement) {
    const { executionLogger } = await import('@/lib/logs/execution/logger')
    await executionLogger.settleWorkflowExecutionUsage(executionId)
  }
  return observation
}

/** Refused workflow admissions throw; unscoped requests return false. */
export async function beginWorkflowModelUsage(scope: ModelUsageScope, attemptId: string) {
  return Boolean(await writeWorkflowModelUsage(scope, attemptId))
}

/** Owned workflow observations settle through their log; other calls accrue directly. */
export async function recordModelUsage(
  scope: ModelUsageScope,
  usage: NativeUsage,
  cost: NativeCost,
  attemptId = scope.runId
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
  const accrued = await db.transaction(async (tx) => {
    if (scope.claimUsage && !(await scope.claimUsage(tx, attemptId))) return
    return accrueUserUsageCost(
      {
        userId: scope.actorUserId,
        workspaceId: scope.workspaceId,
        workflowId: scope.workflowId,
        billingContext,
        cost: chargedCost,
        reason: scope.purpose,
        isCopilotCharge: copilot && usdCost !== undefined,
        extraUpdates: {
          ...(tokens !== undefined && { totalTokensUsed: sql`total_tokens_used + ${tokens}` }),
          ...(copilot && { totalCopilotCalls: sql`total_copilot_calls + 1` }),
          ...(copilot &&
            tokens !== undefined && { totalCopilotTokens: sql`total_copilot_tokens + ${tokens}` }),
        },
      },
      tx
    )
  })
  await accrued?.report?.()
  if (usdCost === undefined) return cost
  const reportedCost = { ...cost, total: chargedCost }
  for (const field of ['input', 'output', 'availableTotal'] as const) {
    const amount = cost[field]
    if (amount !== undefined) reportedCost[field] = amount * multiplier
  }
  return reportedCost
}
