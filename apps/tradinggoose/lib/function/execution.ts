import { createHash, randomUUID } from 'node:crypto'
import { db } from '@tradinggoose/db'
import { idempotencyKey } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { checkServerSideUsageLimits } from '@/lib/billing'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import { getTierFunctionExecutionMultiplier } from '@/lib/billing/tiers'
import { accrueUserUsageCost } from '@/lib/billing/usage-accrual'
import {
  resolveExecutionBillingContext,
  restoreBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import {
  getLocalVmSaturationLimitMessage,
  isLocalVmSaturationLimitError,
} from '@/lib/execution/local-saturation-limit'
import { listCustomIndicatorRuntimeEntries } from '@/lib/indicators/custom/operations'
import { DEFAULT_INDICATOR_RUNTIME_ENTRIES } from '@/lib/indicators/default/runtime'
import { stableStringifyJsonValue } from '@/lib/json/stable'
import { createLogger } from '@/lib/logs/console/logger'
import { resolveCodeVariables } from '@/app/api/function/code-resolution'
import { executeFunctionWithRuntimeGate } from '@/app/api/function/e2b-execution'
import {
  createUserFriendlyErrorMessage,
  extractEnhancedError,
} from '@/app/api/function/error-formatting'
import {
  findFunctionPineDisallowedReason,
  transpileTypeScriptCode,
} from '@/app/api/function/typescript-utils'

const logger = createLogger('FunctionExecuteAPI')

export type FunctionExecutionPayload = {
  userId: string
  requestId?: string
  executionId?: string
  code: string
  params?: Record<string, unknown>
  timeout?: number
  envVars?: Record<string, string>
  blockData?: Record<string, unknown>
  blockNameMapping?: Record<string, string>
  workflowVariables?: Record<string, unknown>
  workflowId?: string | null
  workspaceId: string
  isCustomTool?: boolean
  isDeployedContext?: boolean
}

type FunctionExecutionResponseBody = {
  requestId: string
  success: boolean
  output: {
    result: unknown
    stdout: string
    executionTime: number
  }
  error?: string
  debug?: Record<string, unknown>
}

export type FunctionExecutionResponse = {
  statusCode: number
  body: FunctionExecutionResponseBody
}

type FunctionReceipt = {
  fingerprint: string
  workflowId?: string | null
  billingContext: WorkspaceBillingContext
  cost: number
  response: FunctionExecutionResponse
  accounted: boolean
  settled: boolean
}

// A workflow can disappear between measurement and settlement.
function receiptKey({ userId, workflowId, workspaceId, requestId }: FunctionExecutionPayload) {
  const scope = workflowId ? { workflowId } : workspaceId
  return createHash('sha256')
    .update(JSON.stringify([userId, scope, requestId]))
    .digest('hex')
}

function invocationFingerprint({
  requestId: _requestId,
  params,
  ...payload
}: FunctionExecutionPayload) {
  return createHash('sha256')
    .update(
      stableStringifyJsonValue({
        ...payload,
        ...(params ? { params: { ...params, _context: undefined } } : {}),
      })
    )
    .digest('hex')
}

export function recoverFunctionRequest(payload: FunctionExecutionPayload) {
  return settleFunctionUsage(receiptKey(payload), payload)
}

/** Scheduled recovery has only the receipt key. Client replays must also match the invocation. */
export async function settleFunctionUsage(key: string, payload?: FunctionExecutionPayload) {
  const where = and(eq(idempotencyKey.namespace, 'function-execution'), eq(idempotencyKey.key, key))
  const receipt = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(idempotencyKey).where(where).for('update')
    if (!row) return null
    const recorded = row.result as FunctionReceipt
    const billingContext = restoreBillingContext(recorded.billingContext)!
    if (payload?.workflowId && !payload.workspaceId) {
      if (!billingContext.workspaceId) return null
      payload = { ...payload, workspaceId: billingContext.workspaceId }
    }
    if (payload && recorded.fingerprint !== invocationFingerprint(payload))
      throw Object.assign(new Error('Function request ID belongs to another invocation'), {
        status: 409,
      })
    const scope = {
      userId: billingContext.actorUserId ?? billingContext.billingUserId,
      workspaceId: billingContext.workspaceId,
      workflowId: recorded.workflowId,
      billingContext,
    }
    if (recorded.accounted) return { result: recorded, scope }
    const accrued = await accrueUserUsageCost(
      { ...scope, cost: recorded.cost, reason: 'function_execution', skipThresholdBilling: true },
      tx
    )
    if (!accrued) throw new Error('Function usage billing ledger is missing')
    const result = { ...recorded, accounted: true }
    await tx.update(idempotencyKey).set({ result }).where(where)
    return { result, scope }
  })
  if (!receipt) return null
  const { result, scope } = receipt
  if (!result.settled) {
    await checkAndBillOverageThreshold(scope)
    await db
      .update(idempotencyKey)
      .set({ result: { ...result, settled: true } })
      .where(where)
  }
  return result.response
}

function calculateFunctionExecutionCost(params: {
  executionTimeMs: number
  functionExecutionChargeUsd: number
  functionExecutionMultiplier: number
}): number {
  const executionSeconds = Math.max(params.executionTimeMs, 0) / 1000
  const totalCost =
    Math.max(params.functionExecutionChargeUsd, 0) *
    executionSeconds *
    Math.max(params.functionExecutionMultiplier, 0)

  return Number(totalCost.toFixed(6))
}

export async function executeFunctionRequest(
  payload: FunctionExecutionPayload
): Promise<FunctionExecutionResponse> {
  const requestId = payload.requestId ?? randomUUID()
  payload = { ...payload, requestId }
  const startTime = Date.now()
  let stdout = ''
  let userCodeStartLine = 3
  let resolvedCode = ''
  const respondFailure = (
    error: string,
    executionTime: number,
    status = 500,
    debug?: Record<string, unknown>
  ): FunctionExecutionResponse => ({
    statusCode: status,
    body: {
      requestId,
      success: false,
      error,
      output: { result: null, stdout, executionTime },
      ...(debug ? { debug } : {}),
    },
  })

  const executionFailure = (error: unknown, executionTime: number, includeStack = false) => {
    if (isLocalVmSaturationLimitError(error))
      return respondFailure(
        getLocalVmSaturationLimitMessage(error),
        executionTime,
        error.statusCode
      )
    const enhanced = extractEnhancedError(error, userCodeStartLine, resolvedCode)
    const message = createUserFriendlyErrorMessage(enhanced, resolvedCode)
    const { line, column, lineContent, name: errorType } = enhanced
    const details = { line, column, lineContent, errorType }
    logger.error(`[${requestId}] Enhanced error details`, {
      originalMessage: enhanced.message,
      enhancedMessage: message,
      userCodeStartLine,
      ...details,
    })
    return respondFailure(
      message,
      executionTime,
      500,
      includeStack ? { ...details, stack: enhanced.stack } : details
    )
  }

  try {
    const { DEFAULT_EXECUTION_TIMEOUT_MS } = await import('@/lib/execution/constants')

    const {
      code,
      params = {},
      timeout = DEFAULT_EXECUTION_TIMEOUT_MS,
      envVars = {},
      blockData = {},
      blockNameMapping = {},
      workflowVariables = {},
      workflowId,
      workspaceId,
      isCustomTool = false,
      isDeployedContext = true,
    } = payload
    const e2bUserScope = payload.userId

    const billingContext = await resolveExecutionBillingContext({
      actorUserId: payload.userId,
      workspaceId,
      workflowId,
      executionId: payload.executionId,
    })
    const usageCheck = await checkServerSideUsageLimits({
      userId: payload.userId,
      workspaceId,
      workflowId,
      billingContext,
    })

    if (usageCheck.isExceeded) {
      logger.warn(`[${requestId}] Function execution blocked by usage limits`, {
        userId: payload.userId,
        workflowId,
        currentUsage: usageCheck.currentUsage,
        limit: usageCheck.limit,
      })
      return respondFailure(
        usageCheck.message || 'Usage limit exceeded. Please upgrade your billing tier to continue.',
        Date.now() - startTime,
        402
      )
    }

    const executionParams = { ...params }
    executionParams._context = undefined
    const indicatorRuntimeManifest = {
      indicators: [
        ...DEFAULT_INDICATOR_RUNTIME_ENTRIES.map(({ id, pineCode, inputMeta }) => ({
          id,
          pineCode,
          inputMeta,
        })),
        ...(await listCustomIndicatorRuntimeEntries(workspaceId, isDeployedContext)),
      ],
    }

    logger.info(`[${requestId}] Function execution request`, {
      hasCode: !!code,
      paramsCount: Object.keys(executionParams).length,
      timeout,
      workflowId,
      workspaceId,
      isCustomTool,
    })

    const { resolvedCode: nextResolvedCode, contextVariables } = resolveCodeVariables(
      code,
      executionParams,
      envVars,
      blockData,
      blockNameMapping,
      workflowVariables
    )
    resolvedCode = nextResolvedCode

    const disallowedPineUsageReason = await findFunctionPineDisallowedReason(resolvedCode)
    if (disallowedPineUsageReason) {
      return respondFailure(disallowedPineUsageReason, Date.now() - startTime, 400)
    }

    const transpiledCode = await transpileTypeScriptCode(resolvedCode)
    const runtimeExecution = await executeFunctionWithRuntimeGate({
      requestId,
      transpiledCode,
      resolvedCode,
      timeout,
      isCustomTool,
      e2bUserScope,
      executionParams,
      envVars,
      contextVariables,
      indicatorRuntimeManifest,
      onImportExtractionError: (error) => {
        logger.error('Failed to extract JavaScript imports', { error })
      },
      onSandboxResult: ({ sandboxId, stdoutPreview, error }) => {
        logger.info(`[${requestId}] E2B JS sandbox`, {
          sandboxId,
          stdoutPreview,
          error,
        })
      },
      onStdout: (chunk) => {
        stdout += chunk
      },
      onWarn: (message, meta) => {
        logger.warn(message, meta)
      },
      onError: (message) => {
        logger.error(`[${requestId}] Code Console Error: ${message}`)
      },
    })

    stdout = runtimeExecution.stdout || stdout
    userCodeStartLine = runtimeExecution.userCodeStartLine
    let functionExecutionCost = 0

    if (billingContext) {
      functionExecutionCost = calculateFunctionExecutionCost({
        executionTimeMs: runtimeExecution.executionTime,
        functionExecutionChargeUsd: billingContext.rates.functionExecutionChargeUsd,
        functionExecutionMultiplier: getTierFunctionExecutionMultiplier(billingContext.tier),
      })
    }
    const complete = async (response: FunctionExecutionResponse) => {
      if (billingContext && functionExecutionCost > 0) {
        if (payload.executionId) {
          const { executionLogger } = await import('@/lib/logs/execution/logger')
          await executionLogger.recordWorkflowFunctionUsage(
            payload.executionId,
            payload.userId,
            requestId,
            functionExecutionCost
          )
        } else {
          await db.insert(idempotencyKey).values({
            namespace: 'function-execution',
            key: receiptKey(payload),
            result: {
              fingerprint: invocationFingerprint(payload),
              workflowId,
              billingContext,
              cost: functionExecutionCost,
              response,
              accounted: false,
              settled: false,
            } satisfies FunctionReceipt,
          })
          await recoverFunctionRequest(payload)
        }
      }
      return response
    }

    if (!runtimeExecution.success) {
      logger.warn(`[${requestId}] Function execution failed after runtime attempt`, {
        engine: runtimeExecution.engine,
        executionTime: runtimeExecution.executionTime,
        functionExecutionCost,
        error: runtimeExecution.error,
      })

      const { executionTime, error } = runtimeExecution
      return await complete(
        'rawError' in runtimeExecution
          ? executionFailure(runtimeExecution.rawError, executionTime)
          : respondFailure(error || 'Function execution failed', executionTime)
      )
    }

    const executionTime = Date.now() - startTime
    logger.info(`[${requestId}] Function executed successfully`, {
      executionTime,
      engine: runtimeExecution.engine,
      functionExecutionCost,
    })

    return await complete({
      statusCode: 200,
      body: {
        requestId,
        success: true,
        output: { result: runtimeExecution.result, stdout, executionTime },
      },
    })
  } catch (error: any) {
    const executionTime = Date.now() - startTime
    if (typeof error?.__userCodeStartLine === 'number')
      userCodeStartLine = error.__userCodeStartLine
    logger.error(`[${requestId}] Function execution failed`, {
      error: error.message || 'Unknown error',
      stack: error.stack,
      executionTime,
    })
    return executionFailure(error, executionTime, true)
  }
}
