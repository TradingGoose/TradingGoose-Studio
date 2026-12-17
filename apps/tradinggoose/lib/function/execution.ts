import { checkServerSideUsageLimits } from '@/lib/billing'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import { getTierFunctionExecutionMultiplier } from '@/lib/billing/tiers'
import { accrueUserUsageCost } from '@/lib/billing/usage-accrual'
import { resolveExecutionBillingContext } from '@/lib/billing/workspace-billing'
import { DEFAULT_EXECUTION_TIMEOUT_MS } from '@/lib/execution/constants'
import {
  getLocalVmSaturationLimitMessage,
  isLocalVmSaturationLimitError,
} from '@/lib/execution/local-saturation-limit'
import { listCustomIndicatorRuntimeEntries } from '@/lib/indicators/custom/operations'
import { DEFAULT_INDICATOR_RUNTIME_ENTRIES } from '@/lib/indicators/default/runtime'
import { createLogger } from '@/lib/logs/console/logger'
import { executionLogger } from '@/lib/logs/execution/logger'
import { generateRequestId } from '@/lib/utils'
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

export async function executeFunctionRequest(
  payload: FunctionExecutionPayload
): Promise<FunctionExecutionResponse> {
  const requestId = generateRequestId()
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
    try {
      const seconds = Math.max(runtimeExecution.executionTime, 0) / 1000
      const cost = billingContext
        ? Math.max(billingContext.rates.functionExecutionChargeUsd, 0) *
          seconds *
          Math.max(getTierFunctionExecutionMultiplier(billingContext.tier), 0)
        : 0
      const functionExecutionCost = Number(cost.toFixed(6))
      if (billingContext && functionExecutionCost > 0) {
        const accrued = await accrueUserUsageCost({
          ...scope,
          userId,
          billingContext,
          cost: functionExecutionCost,
          reason: 'function_execution',
          skipThresholdBilling: true,
        })
        if (!accrued) throw new Error('Function usage billing ledger is missing')
        if (executionId) {
          await executionLogger.notifyWorkflowUsage({
            context: billingContext,
            workflowId: workflowId ?? null,
            accrued: { ...accrued, costDelta: functionExecutionCost },
            strict: true,
          })
        } else {
          await checkAndBillOverageThreshold({ ...scope, userId, billingContext, strict: true })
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
        : respondFailure(runtimeExecution.error, runtimeExecution.executionTime)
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
