import { db } from '@tradinggoose/db'
import { organization, user as userTable, workflowExecutionLogs } from '@tradinggoose/db/schema'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'
import { getUserUsageLimit, maybeSendUsageThresholdEmail } from '@/lib/billing/core/usage'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import {
  getTierDisplayName,
  getTierUsageAllowanceUsd,
  getTierWorkflowExecutionMultiplier,
  getTierWorkflowModelCostMultiplier,
  isFreeBillingTier,
} from '@/lib/billing/tiers'
import {
  accrueUserUsageCost,
  type UsageAccrual,
  type UsageTransaction,
} from '@/lib/billing/usage-accrual'
import {
  resolveExecutionBillingContext,
  restoreBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { createLogger } from '@/lib/logs/console/logger'
import { emitWorkflowExecutionCompleted } from '@/lib/logs/events'
import { type ExecutionBilling, executionCost } from '@/lib/logs/execution/logging-factory'
import { snapshotService } from '@/lib/logs/execution/snapshot/service'
import type {
  BlockOutputData,
  ExecutionEnvironment,
  ExecutionTrigger,
  TraceSpan,
  WorkflowExecutionLog,
  WorkflowExecutionSnapshot,
  WorkflowState,
} from '@/lib/logs/types'
import { extractExecutionFiles } from '@/lib/uploads/contexts/execution/execution-file-helpers'

const logger = createLogger('ExecutionLogger')

type UsageReceipt = {
  context: WorkspaceBillingContext
  workflowId: string | null
  accrued?: UsageAccrual & { costDelta: number }
}

function readExecutionActorUserId(executionData: Record<string, unknown>): string | null {
  const environment = executionData.environment
  if (!environment || typeof environment !== 'object' || Array.isArray(environment)) {
    return null
  }

  const userId = (environment as { userId?: unknown }).userId
  return typeof userId === 'string' && userId.length > 0 ? userId : null
}

export class ExecutionLogger {
  async startWorkflowExecution(params: {
    workflowId: string
    executionId: string
    trigger: ExecutionTrigger
    environment: ExecutionEnvironment
    workflowState: WorkflowState
    workflowSummary: WorkflowExecutionLog['workflowSummary']
    billable?: boolean
    billingContext?: WorkspaceBillingContext | null
  }): Promise<{
    workflowLog: WorkflowExecutionLog
    snapshot: WorkflowExecutionSnapshot
  }> {
    const { workflowId, executionId, trigger, environment, workflowState, workflowSummary } = params

    logger.debug(`Starting workflow execution ${executionId} for workflow ${workflowId}`)

    const context =
      params.billingContext === undefined
        ? await resolveExecutionBillingContext({
            workspaceId: environment.workspaceId,
            actorUserId: environment.userId!,
          })
        : restoreBillingContext(params.billingContext)
    const billing: ExecutionBilling = {
      billable: params.billable ?? true,
      context,
      quote: {
        enabled: Boolean(context),
        baseCharge:
          context && params.billable !== false
            ? context.rates.workflowExecutionChargeUsd *
              getTierWorkflowExecutionMultiplier(context.tier)
            : 0,
        modelMultiplier: context ? getTierWorkflowModelCostMultiplier(context.tier) : 1,
      },
    }

    const snapshotResult = await snapshotService.createSnapshotWithDeduplication({
      workflowId,
      workspaceId: environment.workspaceId,
      state: workflowState,
    })

    const startTime = new Date()
    const workflowLogValues = {
      workflowId,
      workspaceId: environment.workspaceId,
      executionId,
      stateSnapshotId: snapshotResult.snapshot.id,
      workflowSummary,
      trigger: trigger.type,
      startedAt: startTime,
    }

    const readWorkflowLog = async () => {
      const [row] = await db
        .select()
        .from(workflowExecutionLogs)
        .where(eq(workflowExecutionLogs.executionId, executionId))
        .limit(1)
      return row
    }
    const writeStartFailureLog = async (error: unknown) => {
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Workflow execution log could not be started'

      await db
        .insert(workflowExecutionLogs)
        .values({
          id: uuidv4(),
          ...workflowLogValues,
          level: 'error',
          endedAt: startTime,
          totalDurationMs: 0,
          executionData: {
            environment,
            trigger,
            billing,
            traceSpans: [],
            finalOutput: {},
            errorMessage: message,
          },
        })
        .onConflictDoNothing({
          target: workflowExecutionLogs.executionId,
        })
    }

    let workflowLog: typeof workflowExecutionLogs.$inferSelect | undefined
    try {
      ;[workflowLog] = await db
        .insert(workflowExecutionLogs)
        .values({
          id: uuidv4(),
          ...workflowLogValues,
          level: 'info',
          endedAt: null,
          totalDurationMs: null,
          executionData: {
            environment,
            trigger,
            billing,
          },
        })
        .onConflictDoNothing({
          target: workflowExecutionLogs.executionId,
        })
        .returning()
    } catch (error) {
      workflowLog = await readWorkflowLog()
      if (!workflowLog) {
        await writeStartFailureLog(error)
        throw error
      }
    }

    if (!workflowLog) {
      workflowLog = await readWorkflowLog()
    }

    if (!workflowLog) {
      throw new Error(`Workflow execution log ${executionId} could not be started`)
    }

    if (workflowLog.endedAt) {
      throw new Error(`Workflow execution log ${executionId} is already completed`)
    }

    logger.debug(`Created workflow log ${workflowLog.id} for execution ${executionId}`)

    return {
      workflowLog: {
        id: workflowLog.id,
        workflowId: workflowLog.workflowId,
        workspaceId: workflowLog.workspaceId,
        executionId: workflowLog.executionId,
        stateSnapshotId: workflowLog.stateSnapshotId,
        workflowSummary: workflowLog.workflowSummary as WorkflowExecutionLog['workflowSummary'],
        level: workflowLog.level as 'info' | 'error',
        trigger: workflowLog.trigger as ExecutionTrigger['type'],
        startedAt: workflowLog.startedAt.toISOString(),
        endedAt: workflowLog.startedAt.toISOString(),
        totalDurationMs: workflowLog.totalDurationMs || 0,
        executionData: workflowLog.executionData as WorkflowExecutionLog['executionData'],
        createdAt: workflowLog.createdAt.toISOString(),
      },
      snapshot: snapshotResult.snapshot,
    }
  }

  async completeWorkflowExecution(params: {
    executionId: string
    workflowLogId: string
    workspaceId: string
    endedAt: string
    totalDurationMs: number
    finalOutput: BlockOutputData
    success: boolean
    failureReason?: string
    traceSpans?: TraceSpan[]
    workflowInput?: any
    hasResponseBlock?: boolean
    variables?: Record<string, string>
    billable?: boolean
  }): Promise<WorkflowExecutionLog & { cost: ReturnType<typeof executionCost> }> {
    const {
      executionId,
      workflowLogId,
      workspaceId,
      endedAt,
      totalDurationMs,
      finalOutput,
      success,
      failureReason,
      traceSpans = [],
      workflowInput,
      hasResponseBlock,
      variables,
      billable = true,
    } = params
    const workflowLogWhere = and(
      eq(workflowExecutionLogs.id, workflowLogId),
      eq(workflowExecutionLogs.executionId, executionId),
      eq(workflowExecutionLogs.workspaceId, workspaceId)
    )
    const [existingLog] = await db
      .select()
      .from(workflowExecutionLogs)
      .where(workflowLogWhere)
      .limit(1)
    if (!existingLog) throw new Error(`Workflow log not found for execution ${executionId}`)

    const existingData = existingLog.executionData as Record<string, any>
    const cost = executionCost(existingData.billing ?? {})
    const executionFiles = extractExecutionFiles(traceSpans, finalOutput, workflowInput)
    const completedExecutionData = {
      ...(variables ? { environment: { ...existingData.environment, variables } } : {}),
      traceSpans,
      finalOutput,
      ...(hasResponseBlock ? { hasResponseBlock: true } : {}),
      ...(failureReason ? { errorMessage: failureReason } : {}),
      tokenBreakdown: cost.tokens,
      models: cost.models,
    }

    // Keep terminal state and resumed capacity identity for settlement after marker retirement.
    const [updatedLog] = await db
      .update(workflowExecutionLogs)
      .set({
        level: success ? 'info' : 'error',
        endedAt: new Date(endedAt),
        totalDurationMs,
        files: executionFiles.length > 0 ? executionFiles : null,
        executionData: sql`(coalesce(${workflowExecutionLogs.executionData}, '{}'::jsonb) || ${JSON.stringify(completedExecutionData)}::jsonb || jsonb_build_object('billing', coalesce(${workflowExecutionLogs.executionData}->'billing', '{}'::jsonb) || ${JSON.stringify({ billable, pendingExecutionId: existingData.checkpoint?.activeJobId ?? executionId })}::jsonb)) - 'checkpoint' - 'pause'`,
        cost,
      })
      .where(and(workflowLogWhere, isNull(workflowExecutionLogs.endedAt)))
      .returning()

    let settlementFailure: { error: unknown } | undefined
    try {
      await this.settleWorkflowExecutionUsage(executionId)
    } catch (error) {
      settlementFailure = { error }
    }
    const [completedRow] = await db
      .select()
      .from(workflowExecutionLogs)
      .where(workflowLogWhere)
      .limit(1)
    if (!completedRow?.endedAt)
      throw new Error(`Workflow log not found for execution ${executionId}`)

    const completedLog = {
      id: completedRow.id,
      workflowId: completedRow.workflowId,
      workspaceId: completedRow.workspaceId,
      executionId: completedRow.executionId,
      stateSnapshotId: completedRow.stateSnapshotId,
      workflowSummary: completedRow.workflowSummary as WorkflowExecutionLog['workflowSummary'],
      level: completedRow.level as 'info' | 'error',
      trigger: completedRow.trigger as ExecutionTrigger['type'],
      startedAt: completedRow.startedAt.toISOString(),
      endedAt: completedRow.endedAt.toISOString(),
      totalDurationMs: completedRow.totalDurationMs!,
      executionData: completedRow.executionData as WorkflowExecutionLog['executionData'],
      cost: completedRow.cost as ReturnType<typeof executionCost>,
      createdAt: completedRow.createdAt.toISOString(),
    }
    if (updatedLog) {
      emitWorkflowExecutionCompleted(completedLog).catch((error) => {
        logger.error('Failed to emit workflow execution completed event', { error, executionId })
      })
    }
    if (settlementFailure) throw settlementFailure.error
    return completedLog
  }

  async recordWorkflowFunctionUsage(
    executionId: string,
    actorUserId: string,
    requestId: string,
    cost: number
  ) {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(workflowExecutionLogs)
        .where(
          and(
            eq(workflowExecutionLogs.executionId, executionId),
            sql`${workflowExecutionLogs.executionData}->'environment'->>'userId' = ${actorUserId}`
          )
        )
        .for('update')
      if (!row) throw new Error('Workflow function billing receipt not found')
      const data = row.executionData as Record<string, any>
      const billing = data.billing as ExecutionBilling
      const previous = billing.functionUsage?.[requestId]
      if (previous !== undefined && previous !== cost)
        throw new Error('Function charge identity changed')
      await tx
        .update(workflowExecutionLogs)
        .set({
          executionData: {
            ...data,
            billing: {
              ...billing,
              functionUsage: { ...billing.functionUsage, [requestId]: cost },
            },
          },
        })
        .where(eq(workflowExecutionLogs.id, row.id))
    })
    await this.settleWorkflowExecutionUsage(executionId)
  }

  /** Settle cumulative work, never execution state. Caller-owned transactions notify after commit. */
  async settleWorkflowExecutionUsage(
    executionId: string,
    transaction?: UsageTransaction
  ): Promise<UsageReceipt | undefined> {
    const settle = async (tx: UsageTransaction): Promise<UsageReceipt | undefined> => {
      const [row] = await tx
        .select()
        .from(workflowExecutionLogs)
        .where(eq(workflowExecutionLogs.executionId, executionId))
        .limit(1)
        .for('update')
      if (!row) throw new Error(`Workflow log not found for execution ${executionId}`)
      const data = row.executionData as Record<string, any>
      const billing: ExecutionBilling = data.billing
      const context = restoreBillingContext(billing.context)
      const quote = billing.quote!
      const cost = executionCost({ ...billing, quote })
      // Functions settle their own product charges. Only known model amounts and this
      // workflow's configured execution charge belong to its usage ledger.
      const charge = cost.baseExecutionCharge + (cost.modelCost ?? 0)
      const costDelta = Math.max(0, charge - (billing.accountedCost ?? 0))
      const tokenDelta = Math.max(0, (cost.tokens.total ?? 0) - (billing.accountedTokens ?? 0))
      const functionCost = Object.values(billing.functionUsage ?? {}).reduce(
        (sum, value) => sum + value,
        0
      )
      const functionDelta = Math.max(0, functionCost - (billing.accountedFunctionCost ?? 0))
      let receipt: UsageReceipt | undefined = context
        ? { context, workflowId: row.workflowId }
        : undefined
      if (
        context &&
        quote.enabled &&
        (costDelta > 0 || functionDelta > 0 || tokenDelta > 0 || !billing.counted)
      ) {
        const counters = {
          manual: ['totalManualExecutions', 'total_manual_executions'],
          api: ['totalApiCalls', 'total_api_calls'],
          webhook: ['totalWebhookTriggers', 'total_webhook_triggers'],
          schedule: ['totalScheduledExecutions', 'total_scheduled_executions'],
          chat: ['totalChatExecutions', 'total_chat_executions'],
        } as const
        const [counter, column] = counters[row.trigger as ExecutionTrigger['type']]
        const accrued = await accrueUserUsageCost(
          {
            userId: readExecutionActorUserId(data) ?? context.billingUserId,
            workspaceId: row.workspaceId,
            workflowId: row.workflowId,
            billingContext: context,
            cost: costDelta,
            extraUpdates: {
              totalTokensUsed: sql`total_tokens_used + ${tokenDelta}`,
              ...(!billing.counted
                ? {
                    [counter]: sql`${sql.raw(column)} + 1`,
                  }
                : {}),
            },
            skipThresholdBilling: true,
            reason: 'workflow_execution',
          },
          tx
        )
        if (!accrued) throw new Error('Workflow usage billing ledger is missing')
        if (functionDelta > 0) {
          const functionUsage = await accrueUserUsageCost(
            {
              userId: context.actorUserId!,
              workspaceId: row.workspaceId,
              workflowId: row.workflowId,
              billingContext: context,
              cost: functionDelta,
              skipThresholdBilling: true,
              reason: 'function_execution',
            },
            tx
          )
          if (!functionUsage) throw new Error('Function usage billing ledger is missing')
          accrued.currentUsageAfter = functionUsage.currentUsageAfter
          billing.accountedFunctionCost = functionCost
        }
        billing.accountedCost = (billing.accountedCost ?? 0) + costDelta
        billing.accountedTokens = (billing.accountedTokens ?? 0) + tokenDelta
        billing.counted = true
        receipt = {
          context,
          workflowId: row.workflowId,
          accrued: { costDelta: costDelta + functionDelta, ...accrued },
        }
      }
      await tx
        .update(workflowExecutionLogs)
        .set({
          cost,
          executionData: {
            ...data,
            billing: { ...billing, quote },
            tokenBreakdown: cost.tokens,
            models: cost.models,
          },
        })
        .where(eq(workflowExecutionLogs.id, row.id))
      return receipt
    }
    if (transaction) return settle(transaction)
    const receipt = await db.transaction(settle)
    await this.notifyWorkflowUsage(receipt)
    return receipt
  }

  async notifyWorkflowUsage(receipt?: UsageReceipt): Promise<void> {
    if (!receipt) return
    const { context, workflowId, accrued } = receipt
    if ((accrued?.costDelta ?? 0) > 0 || context.subscription?.stripeSubscriptionId)
      await checkAndBillOverageThreshold({
        userId: context.actorUserId ?? context.billingUserId,
        workspaceId: context.workspaceId,
        workflowId,
        billingContext: context,
      })
    if (!accrued || accrued.costDelta <= 0) return
    const { currentUsageBefore, currentUsageAfter } = accrued
    try {
      const [billingUser] = await db
        .select({ email: userTable.email, name: userTable.name })
        .from(userTable)
        .where(eq(userTable.id, context.billingUserId))
        .limit(1)
      let limit: number
      if (context.scopeType === 'organization') {
        const [org] = await db
          .select({ orgUsageLimit: organization.orgUsageLimit })
          .from(organization)
          .where(eq(organization.id, context.scopeId))
          .limit(1)
        const { getBillingTierPricing } = await import('@/lib/billing/core/billing')
        const { usageAllowance } = getBillingTierPricing(context.subscription)
        limit = Math.max(Number(org?.orgUsageLimit ?? 0), usageAllowance)
      } else if (context.scopeType === 'organization_member') {
        limit = getTierUsageAllowanceUsd(context.subscription?.tier ?? context.tier)
      } else {
        limit = await getUserUsageLimit(context.billingUserId)
      }
      if (context.scopeType !== 'organization' && !billingUser?.email) return
      await maybeSendUsageThresholdEmail({
        ...(context.scopeType === 'organization'
          ? { scope: 'organization' as const, organizationId: context.scopeId }
          : {
              scope: 'user' as const,
              userId: context.billingUserId,
              userEmail: billingUser!.email,
              userName: billingUser!.name || undefined,
            }),
        planName: getTierDisplayName(context.tier),
        isFreeTier: context.scopeType !== 'organization' && isFreeBillingTier(context.tier),
        percentBefore: limit > 0 ? Math.min(100, (currentUsageBefore / limit) * 100) : 0,
        percentAfter: limit > 0 ? Math.min(100, (currentUsageAfter / limit) * 100) : 0,
        currentUsageAfter,
        limit,
      })
    } catch (error) {
      logger.warn('Usage threshold notification check failed (non-fatal)', { error })
    }
  }
}

export const executionLogger = new ExecutionLogger()
