import { db } from '@tradinggoose/db'
import { workflow, workflowExecutionLogs, workflowFolder } from '@tradinggoose/db/schema'
import { eq, isNotNull, sql } from 'drizzle-orm'
import type { WorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import type { ExecutionEnvironment, ExecutionTrigger } from '@/lib/logs/types'
import type { InferenceFacts } from '@/lib/mastra/result'
import { resultAccounting, sumNativeCosts, sumNativeUsage } from '@/lib/mastra/usage'

export function createTriggerObject(
  type: ExecutionTrigger['type'],
  additionalData?: Record<string, unknown>
): ExecutionTrigger {
  const sourceOverrideRaw =
    typeof additionalData?.source === 'string' ? additionalData.source.trim() : ''
  const source = sourceOverrideRaw || type

  const { source: _source, ...dataWithoutSource } = additionalData ?? {}
  const hasData = Object.keys(dataWithoutSource).length > 0

  return {
    type,
    source,
    timestamp: new Date().toISOString(),
    ...(hasData ? { data: dataWithoutSource } : {}),
  }
}

export function createEnvironmentObject(
  workflowId: string,
  executionId: string,
  userId?: string,
  workspaceId?: string
): ExecutionEnvironment {
  if (!workspaceId) {
    throw new Error('Workflow execution logging requires workspaceId')
  }

  return {
    variables: {},
    workflowId,
    executionId,
    userId: userId || '',
    workspaceId,
  }
}

export async function loadWorkflowSummaryForExecution(workflowId: string) {
  const [row] = await db
    .select({
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      color: workflow.color,
      folderId: workflow.folderId,
      folderName: workflowFolder.name,
      userId: workflow.userId,
      workspaceId: workflow.workspaceId,
      createdAt: workflow.createdAt,
      updatedAt: workflow.updatedAt,
    })
    .from(workflow)
    .leftJoin(workflowFolder, eq(workflow.folderId, workflowFolder.id))
    .where(eq(workflow.id, workflowId))
    .limit(1)

  if (!row?.workspaceId) {
    throw new Error(`Workflow ${workflowId} is missing workspaceId`)
  }

  return {
    id: row.id,
    name: row.name,
    description: row.description,
    color: row.color,
    folderId: row.folderId,
    folderName: row.folderName,
    userId: row.userId,
    workspaceId: row.workspaceId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export function calculateCostSummary(usage: readonly InferenceFacts[]) {
  const components: InferenceFacts[] = []
  const modelComponents = new Map<string, InferenceFacts[]>()
  let unavailableComponents = 0
  const summarize = (facts: InferenceFacts[]) => {
    const usage = sumNativeUsage(
      facts.map(({ tokens }) => ({
        usage: {
          inputTokens: tokens?.prompt,
          outputTokens: tokens?.completion,
          totalTokens: tokens?.total,
        },
      }))
    )
    const cost = sumNativeCosts(
      facts.length ? facts.map((component) => component.cost!) : [{ total: 0, status: 'reported' }]
    )
    return {
      ...cost,
      status: cost.status ?? 'reported',
      availableTotal: cost.total ?? cost.availableTotal,
      tokens: resultAccounting(usage).tokens,
    }
  }
  for (const facts of usage) {
    if (facts.cost || facts.tokens || facts.model) {
      const reference = sumNativeCosts([facts.cost ?? { status: 'unavailable' }])
      // BYOK costs remain on the span. Workflow settlement uses account-funded costs.
      const cost = reference.accountCost ?? reference
      const component = { ...facts, cost }
      components.push(component)
      if (cost.status === 'partial' || cost.status === 'unavailable') unavailableComponents += 1
      if (facts.model) {
        const group = modelComponents.get(facts.model) ?? []
        group.push(component)
        modelComponents.set(facts.model, group)
      }
    }
  }

  const model = summarize(components)
  return {
    totalCost: model.total,
    availableTotal: model.availableTotal,
    totalInputCost: model.input,
    totalOutputCost: model.output,
    totalTokens: model.tokens.total,
    totalPromptTokens: model.tokens.prompt,
    totalCompletionTokens: model.tokens.completion,
    modelCost: model.total ?? model.availableTotal,
    status: model.status,
    unavailableComponents,
    models: Object.fromEntries(
      [...modelComponents].map(([name, facts]) => [name, summarize(facts)])
    ),
  }
}

export type ExecutionBilling = {
  context: WorkspaceBillingContext | null
  billable?: boolean
  quote?: { enabled: boolean; baseCharge: number; modelMultiplier: number }
  accountedCost?: number
  accountedTokens?: number
  counted?: boolean
  nativeUsage?: Record<string, InferenceFacts & { pendingExecutionId?: string }>
}

export function sameModelAttempt(admitted: InferenceFacts, result: InferenceFacts) {
  return (
    admitted.model === result.model &&
    (admitted.cost?.accountCost === null) === (result.cost?.accountCost === null)
  )
}

export function executionCost(billing: ExecutionBilling) {
  const summary = calculateCostSummary(Object.values(billing.nativeUsage ?? {}))
  const quote = billing.quote
  const baseExecutionCharge =
    billing.billable === false && !billing.counted ? 0 : (quote?.baseCharge ?? 0)
  const multiplier = quote?.modelMultiplier ?? 1
  const scale = (value: number | undefined) =>
    value === undefined ? undefined : value * multiplier
  const availableTotal = baseExecutionCharge + (summary.availableTotal ?? 0) * multiplier
  return {
    total:
      summary.totalCost === undefined
        ? undefined
        : baseExecutionCharge + summary.totalCost * multiplier,
    availableTotal:
      summary.availableTotal === undefined && baseExecutionCharge === 0
        ? undefined
        : availableTotal,
    status:
      summary.status === 'unavailable' && baseExecutionCharge > 0
        ? ('partial' as const)
        : summary.status,
    baseExecutionCharge,
    modelCost: scale(summary.modelCost),
    input: scale(summary.totalInputCost),
    output: scale(summary.totalOutputCost),
    tokens: {
      prompt: summary.totalPromptTokens,
      completion: summary.totalCompletionTokens,
      total: summary.totalTokens,
    },
    models: Object.fromEntries(
      Object.entries(summary.models).map(([model, cost]) => [
        model,
        {
          ...cost,
          input: scale(cost.input),
          output: scale(cost.output),
          total: scale(cost.total),
          availableTotal: scale(cost.availableTotal),
        },
      ])
    ),
  }
}

// Completion writes a tokens object even when the model reported no usage.
export function workflowLogComplete() {
  return sql<boolean>`${isNotNull(workflowExecutionLogs.endedAt)} AND NOT EXISTS (
    SELECT 1 FROM jsonb_each(${workflowExecutionLogs.executionData}->'billing'->'nativeUsage') AS attempt
    WHERE NOT (attempt.value ? 'tokens')
  )`
}

export function workflowUsageDelta(billing: ExecutionBilling, cost = executionCost(billing)) {
  if (!billing.context || !billing.quote?.enabled) return
  // Functions settle their own product charges. Only known model amounts and this
  // workflow's configured execution charge belong to its usage ledger.
  const charge = cost.baseExecutionCharge + (cost.modelCost ?? 0)
  const costDelta = Math.max(0, charge - (billing.accountedCost ?? 0))
  const tokenDelta = Math.max(0, (cost.tokens.total ?? 0) - (billing.accountedTokens ?? 0))
  if (costDelta > 0 || tokenDelta > 0 || !billing.counted) return { costDelta, tokenDelta }
}
