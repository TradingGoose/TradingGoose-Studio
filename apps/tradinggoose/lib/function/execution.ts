import { db } from '@tradinggoose/db'
import { idempotencyKey } from '@tradinggoose/db/schema'
import { and, eq } from 'drizzle-orm'
import { checkServerSideUsageLimits } from '@/lib/billing'
import { getTierFunctionExecutionMultiplier } from '@/lib/billing/tiers'
import { accrueUserUsageCost } from '@/lib/billing/usage-accrual'
import {
  resolveExecutionBillingContext,
  restoreBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { DEFAULT_EXECUTION_TIMEOUT_MS } from '@/lib/execution/constants'
import {
  getLocalVmSaturationLimitMessage,
  isLocalVmSaturationLimitError,
} from '@/lib/execution/local-saturation-limit'
import { listCustomIndicatorRuntimeEntries } from '@/lib/indicators/custom/operations'
import { DEFAULT_INDICATOR_RUNTIME_ENTRIES } from '@/lib/indicators/default/runtime'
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
const FUNCTION_NAMESPACE = 'function-execution'

type FunctionExecutionPayload = {
  userId: string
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
  success: boolean
  output: {
    result: unknown
    stdout: string
    executionTime: number
  }
  error?: string
  debug?: Record<string, unknown>
}

type FunctionExecutionResponse = {
  statusCode: number
  body: FunctionExecutionResponseBody
}

type FunctionMeasurement = Pick<
  FunctionExecutionPayload,
  'userId' | 'workspaceId' | 'workflowId' | 'executionId'
> & {
  billingContext: WorkspaceBillingContext
  executionTime: number
  rate: number
  multiplier: number
  cost: number
  accounted: boolean
}

export async function settleFunctionUsage(key: string) {
  const where = and(eq(idempotencyKey.namespace, FUNCTION_NAMESPACE), eq(idempotencyKey.key, key))
  const report = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(idempotencyKey).where(where).for('update')
    if (!row) return
    const measurement = row.result as FunctionMeasurement
    if (measurement.accounted) return
    const { userId, workspaceId, workflowId, billingContext, cost } = measurement
    const accrued = await accrueUserUsageCost(
      {
        userId,
        workspaceId,
        workflowId,
        billingContext: restoreBillingContext(billingContext)!,
        cost,
        reason: 'function_execution',
      },
      tx
    )
    await tx
      .update(idempotencyKey)
      .set({ result: { ...measurement, accounted: true } })
      .where(where)
    return accrued?.report
  })
  await report?.()
}

export async function executeFunctionRequest(
  payload: FunctionExecutionPayload
): Promise<FunctionExecutionResponse> {
  const key = crypto.randomUUID()
  const requestId = key.slice(0, 8)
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
      success: false,
      error,
      output: { result: null, stdout, executionTime },
      ...(debug ? { debug } : {}),
    },
  })

  const executionFailure = (error: unknown, executionTime: number, includeStack = false) => {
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
    const {
      userId,
      executionId,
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
    const scope = { workspaceId, workflowId }
    const billingContext = await resolveExecutionBillingContext({
      actorUserId: userId,
      executionId,
      ...scope,
    })
    const usageCheck = await checkServerSideUsageLimits({ userId, billingContext, ...scope })

    if (usageCheck.isExceeded) {
      logger.warn(`[${requestId}] Function execution blocked by usage limits`, {
        userId,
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

    const executionParams = { ...params, _context: undefined }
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
      ...scope,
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
      e2bUserScope: userId,
      executionParams,
      envVars,
      contextVariables,
      indicatorRuntimeManifest,
      onImportExtractionError: (error) =>
        logger.error('Failed to extract JavaScript imports', { error }),
      onSandboxResult: (result) => logger.info(`[${requestId}] E2B JS sandbox`, result),
      onStdout: (chunk) => {
        stdout += chunk
      },
      onWarn: (message, meta) => logger.warn(message, meta),
      onError: (message) => logger.error(`[${requestId}] Code Console Error: ${message}`),
    })

    stdout = runtimeExecution.stdout || stdout
    userCodeStartLine = runtimeExecution.userCodeStartLine
    if (
      'rawError' in runtimeExecution &&
      isLocalVmSaturationLimitError(runtimeExecution.rawError)
    ) {
      const { rawError } = runtimeExecution
      return respondFailure(
        getLocalVmSaturationLimitMessage(rawError),
        Date.now() - startTime,
        rawError.statusCode
      )
    }
    try {
      if (billingContext) {
        const { executionTime } = runtimeExecution
        const seconds = Math.max(executionTime, 0) / 1000
        const rate = Math.max(billingContext.rates.functionExecutionChargeUsd, 0)
        const multiplier = Math.max(getTierFunctionExecutionMultiplier(billingContext.tier), 0)
        const cost = Number((rate * seconds * multiplier).toFixed(6))
        if (cost > 0) {
          const result: FunctionMeasurement = {
            ...scope,
            userId,
            executionId,
            billingContext,
            executionTime,
            rate,
            multiplier,
            cost,
            accounted: false,
          }
          // Commit the measurement first so a rolled-back charge can be retried without running code.
          const persist = () =>
            db
              .insert(idempotencyKey)
              .values({ namespace: FUNCTION_NAMESPACE, key, result })
              .onConflictDoNothing()
          await persist().catch(persist)
          await settleFunctionUsage(key)
        }
      }
    } catch (error) {
      logger.error(`[${requestId}] Failed to record function execution billing`, {
        error,
        userId,
        ...scope,
        executionTime: runtimeExecution.executionTime,
        runtimeSuccess: runtimeExecution.success,
      })
    }

    if (!runtimeExecution.success)
      return 'rawError' in runtimeExecution
        ? executionFailure(runtimeExecution.rawError, runtimeExecution.executionTime)
        : respondFailure(
            runtimeExecution.error || 'Function execution failed',
            runtimeExecution.executionTime
          )
    return {
      statusCode: 200,
      body: {
        success: true,
        output: { result: runtimeExecution.result, stdout, executionTime: Date.now() - startTime },
      },
    }
  } catch (error: any) {
    const executionTime = Date.now() - startTime
    logger.error(`[${requestId}] Function execution failed`, {
      error: error.message || 'Unknown error',
      stack: error.stack,
      executionTime,
    })
    return executionFailure(error, executionTime, true)
  }
}
