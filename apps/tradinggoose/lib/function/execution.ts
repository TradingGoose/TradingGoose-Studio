import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { db } from '@tradinggoose/db'
import { idempotencyKey, organization } from '@tradinggoose/db/schema'
import { and, eq, type SQL, sql } from 'drizzle-orm'
import { checkServerSideUsageLimits } from '@/lib/billing'
import { checkAndBillOverageThreshold } from '@/lib/billing/threshold-billing'
import { getTierFunctionExecutionMultiplier } from '@/lib/billing/tiers'
import { accrueUserUsageCost, lockUsageSubscription } from '@/lib/billing/usage-accrual'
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
import {
  activeFunctions,
  FUNCTION_RENEWAL_MS,
  withPendingWorkflowExecution,
} from '@/lib/execution/pending-execution'
import { listCustomIndicatorRuntimeEntries } from '@/lib/indicators/custom/operations'
import { DEFAULT_INDICATOR_RUNTIME_ENTRIES } from '@/lib/indicators/default/runtime'
import { stableStringifyJsonValue } from '@/lib/json/stable'
import { createLogger } from '@/lib/logs/console/logger'
import { executionLogger } from '@/lib/logs/execution/logger'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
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
  executionId?: string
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

const receiptWhere = (key: string, namespace = 'function-execution') =>
  and(eq(idempotencyKey.namespace, namespace), eq(idempotencyKey.key, key))
const utcNow = sql`(clock_timestamp() at time zone 'UTC')`

// A disconnected owner can only protect its existing calls. New admissions need a fresh lock.
function startFunctionOwner() {
  const id = `function:${randomUUID()}`
  let release!: () => void
  const idle = new Promise<void>((resolve) => {
    release = resolve
  })
  const retire = () => {
    if (functionOwner?.id === id) functionOwner = undefined
  }
  let reconnect: NodeJS.Timeout | undefined
  const ready = new Promise<void>((resolve, reject) => {
    function hold() {
      resolve()
      return idle
    }
    function closed() {
      retire()
      if (owner.active) reconnect = setTimeout(protect, FUNCTION_RENEWAL_MS).unref()
    }
    function protect() {
      withPendingWorkflowExecution(id, hold, closed).catch(reject)
    }
    protect()
  })
  const admissions = and(
    eq(idempotencyKey.namespace, 'function-admission'),
    sql`${idempotencyKey.result}->>'ownerId' = ${id}`
  )
  async function renew() {
    try {
      await db.update(idempotencyKey).set({ createdAt: utcNow }).where(admissions)
    } catch (error) {
      logger.error('Function admission renewal failed', { error })
    }
    if (owner.active) timer = setTimeout(renew, FUNCTION_RENEWAL_MS).unref()
  }
  let timer = setTimeout(renew, FUNCTION_RENEWAL_MS).unref()
  const owner = {
    id,
    ready,
    active: 0,
    release() {
      retire()
      clearTimeout(timer)
      clearTimeout(reconnect)
      release()
    },
  }
  return owner
}
let functionOwner: ReturnType<typeof startFunctionOwner> | undefined

// A retry after a lost commit acknowledgement verifies the first measurement on conflict.
async function saveFunctionReceipt(key: string, result: FunctionReceipt, admission?: SQL) {
  const { billingContext, cost, fingerprint } = result
  for (;;) {
    try {
      return await db.transaction(async (tx) => {
        if (admission) await lockUsageSubscription(tx, billingContext.subscription!.id)
        const [inserted] = await tx
          .insert(idempotencyKey)
          .values({ namespace: 'function-execution', key, result })
          .onConflictDoNothing()
          .returning({ key: idempotencyKey.key })
        let receipt = result
        if (!inserted) {
          const [row] = await tx.select().from(idempotencyKey).where(receiptWhere(key))
          if (!row) throw new Error('Missing Function receipt')
          receipt = row.result as FunctionReceipt
          if (
            receipt.cost !== cost ||
            receipt.fingerprint !== fingerprint ||
            stableStringifyJsonValue(receipt.billingContext) !==
              stableStringifyJsonValue(billingContext)
          )
            return null
        }
        if (admission) await tx.delete(idempotencyKey).where(admission)
        return receipt
      })
    } catch (error) {
      logger.error('Retrying Function receipt write', { key, error })
      await delay(1000)
    }
  }
}

async function deliverFunctionResult(key: string, receipt: FunctionReceipt) {
  if (!receipt.settled) {
    try {
      await settleFunctionUsage(key)
    } catch (error) {
      if (!receipt.executionId) throw error
      // The scheduled retry owns outstanding billing. The block must not repeat its side effects.
      logger.error('Workflow Function settlement pending', {
        requestId: receipt.response.body.requestId,
        error,
      })
    }
  }
  return receipt.response
}

export async function recoverFunctionRequest(payload: FunctionExecutionPayload) {
  const key = receiptKey(payload)
  const [row] = await db.select().from(idempotencyKey).where(receiptWhere(key)).limit(1)
  if (!row) return null
  const receipt = row.result as FunctionReceipt
  if (payload.workflowId && !payload.workspaceId) {
    if (!receipt.billingContext.workspaceId) return null
    payload = { ...payload, workspaceId: receipt.billingContext.workspaceId }
  }
  if (receipt.fingerprint !== invocationFingerprint(payload))
    throw Object.assign(new Error('Function request ID belongs to another invocation'), {
      status: 409,
    })
  if (!(await checkWorkspaceAccess(payload.workspaceId, payload.userId)).canWrite)
    throw Object.assign(new Error('Access denied'), { status: 403 })
  return deliverFunctionResult(key, receipt)
}

export async function settleFunctionUsage(key: string) {
  const where = receiptWhere(key)
  const receipt = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(idempotencyKey).where(where).for('update')
    if (!row) return
    const recorded = row.result as FunctionReceipt
    if (recorded.settled) return
    const billingContext = restoreBillingContext(recorded.billingContext)!
    const scope = {
      userId: billingContext.actorUserId ?? billingContext.billingUserId,
      workspaceId: billingContext.workspaceId,
      workflowId: recorded.workflowId,
      billingContext,
    }
    if (recorded.accounted) return { result: recorded, scope }
    const parent = recorded.executionId
      ? await executionLogger.settleWorkflowExecutionUsage(recorded.executionId, tx, scope.userId)
      : undefined
    const accrued = await accrueUserUsageCost(
      { ...scope, cost: recorded.cost, reason: 'function_execution', skipThresholdBilling: true },
      tx
    )
    if (!accrued) throw new Error('Function usage billing ledger is missing')
    const result = { ...recorded, accounted: true }
    await tx.update(idempotencyKey).set({ result }).where(where)
    return {
      result,
      scope,
      accrued: {
        ...accrued,
        currentUsageBefore: parent?.accrued?.currentUsageBefore ?? accrued.currentUsageBefore,
        costDelta: (parent?.accrued?.costDelta ?? 0) + recorded.cost,
      },
    }
  })
  if (!receipt) return
  const { result, scope, accrued } = receipt
  if (result.executionId && accrued)
    await executionLogger.notifyWorkflowUsage({
      context: scope.billingContext,
      strict: true,
      workflowId: scope.workflowId ?? null,
      accrued,
    })
  else await checkAndBillOverageThreshold({ ...scope, strict: true })
  await db
    .update(idempotencyKey)
    .set({ result: { ...result, settled: true } })
    .where(where)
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
  let owner: typeof functionOwner
  const key = receiptKey(payload)
  let admission: SQL | undefined
  let beforeRun: (() => Promise<void>) | undefined
  let mayHaveRun = false
  let registered = false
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
    if (billingContext?.billingOwner.type === 'organization') {
      const { billingOwner, subscription } = billingContext
      owner = functionOwner ??= startFunctionOwner()
      owner.active++
      await owner.ready
      if (activeFunctions.has(key)) throw new Error('Function already running')
      activeFunctions.set(key, billingOwner.organizationId)
      registered = true
      const ownerId = owner.id
      const result = {
        ownerId,
        billingContext: { billingOwner, subscription: { ...subscription, metadata: null } },
      }
      // Publish under the team lock, then let cancellation proceed during execution.
      const admitted = await db.transaction(async (tx) => {
        const [team] = await tx
          .select({ id: organization.id })
          .from(organization)
          .where(eq(organization.id, billingOwner.organizationId))
          .for('share')
        if (!team) return false
        await tx.insert(idempotencyKey).values({
          namespace: 'function-admission',
          key,
          createdAt: utcNow,
          result,
        })
        return true
      })
      if (!admitted)
        return respondFailure('Function billing team no longer exists', Date.now() - startTime, 409)
      const owned = and(
        receiptWhere(key, 'function-admission'),
        sql`${idempotencyKey.result}->>'ownerId' = ${ownerId}`
      )
      const started = randomUUID()
      const unstarted = sql`${idempotencyKey.result}->>'started' is null`
      admission = and(
        owned,
        sql`(${unstarted} or ${idempotencyKey.result}->>'started' = ${started})`
      )
      if (owner !== functionOwner) throw new Error('Function workload lock closed during admission')
      const verifyStart = async () => {
        const [row] = await db.select().from(idempotencyKey).where(owned)
        return (row?.result as { started?: string })?.started === started
      }
      beforeRun = async () => {
        // Only this caller can verify a lost acknowledgement or recheck a replacement sandbox.
        const replacing = mayHaveRun
        mayHaveRun = false
        mayHaveRun = replacing
          ? await verifyStart()
          : await db
              .update(idempotencyKey)
              .set({ createdAt: utcNow, result: { ...result, started } })
              .where(and(owned, unstarted))
              .returning({ key: idempotencyKey.key })
              .then((rows) => rows.length === 1, verifyStart)
        if (!mayHaveRun) throw new Error('Function admission withdrawn')
      }
    }
    const runtimeExecution = await executeFunctionWithRuntimeGate({
      beforeRun,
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
    const seconds = Math.max(runtimeExecution.executionTime, 0) / 1000
    const cost = billingContext
      ? Math.max(billingContext.rates.functionExecutionChargeUsd, 0) *
        seconds *
        Math.max(getTierFunctionExecutionMultiplier(billingContext.tier), 0)
      : 0
    const functionExecutionCost = Number(cost.toFixed(6))
    let response: FunctionExecutionResponse = runtimeExecution.success
      ? {
          statusCode: 200,
          body: {
            requestId,
            success: true,
            output: {
              result: runtimeExecution.result,
              stdout,
              executionTime: Date.now() - startTime,
            },
          },
        }
      : 'rawError' in runtimeExecution
        ? executionFailure(runtimeExecution.rawError, runtimeExecution.executionTime)
        : respondFailure(
            runtimeExecution.error || 'Function execution failed',
            runtimeExecution.executionTime
          )
    if (!billingContext || functionExecutionCost <= 0) {
      mayHaveRun = false
      return response
    }
    // Snapshot VM output once, before any retryable database work.
    try {
      response = JSON.parse(JSON.stringify(response))
    } catch {
      response = respondFailure(
        'Function output is not JSON serializable',
        runtimeExecution.executionTime
      )
    }
    const receipt = await saveFunctionReceipt(
      key,
      {
        fingerprint: invocationFingerprint(payload),
        executionId,
        workflowId,
        billingContext,
        cost: functionExecutionCost,
        response,
        accounted: false,
        settled: false,
      },
      admission
    )
    if (!receipt) throw new Error('Conflicting Function receipt')
    return await deliverFunctionResult(key, receipt)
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
  } finally {
    if (registered) activeFunctions.delete(key)
    if (owner && --owner.active === 0) owner.release()
    if (admission && !mayHaveRun) {
      try {
        await db.delete(idempotencyKey).where(admission)
      } catch (error) {
        logger.warn('Function admission cleanup pending', { requestId, error })
      }
    }
  }
}
