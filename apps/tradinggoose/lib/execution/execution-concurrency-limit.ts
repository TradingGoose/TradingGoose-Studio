import { db } from '@tradinggoose/db'
import { AuthType } from '@/lib/auth/hybrid'
import {
  getActiveSubscriptionForReference,
  MissingBillingSubscriptionError,
  resolveUsageSubscription,
} from '@/lib/billing/core/subscription'
import { isBillingEnabledForRuntime } from '@/lib/billing/settings'
import {
  getBillingContextResolutionMessage,
  resolveWorkflowBillingContext,
  resolveWorkspaceBillingContext,
  toRateLimitBillingScope,
} from '@/lib/billing/workspace-billing'
import { isProd } from '@/lib/environment'
import type { TriggerType } from '@/services/queue'

type ExecutionLogger = {
  warn: (message: string, meta?: Record<string, unknown>) => void
}

type ExecutionBillingContext = Awaited<ReturnType<typeof resolveWorkspaceBillingContext>>

export class ExecutionGateError extends Error {
  statusCode: number

  constructor(message: string, statusCode = 402) {
    super(message)
    this.name = 'ExecutionGateError'
    this.statusCode = statusCode
  }
}

export async function resolveServerExecutionBillingContext(
  params: {
    actorUserId: string
    workflowId?: string | null
    workspaceId?: string | null
    logger?: ExecutionLogger
    requestId?: string
    source?: string
  },
  store: Pick<typeof db, 'insert' | 'select' | 'update'> = db
): Promise<ExecutionBillingContext | null> {
  if (!(await isBillingEnabledForRuntime(store))) {
    return null
  }

  try {
    return params.workflowId
      ? await resolveWorkflowBillingContext(
          {
            workflowId: params.workflowId,
            actorUserId: params.actorUserId,
          },
          store
        )
      : await resolveWorkspaceBillingContext(
          {
            workspaceId: params.workspaceId,
            actorUserId: params.actorUserId,
          },
          store
        )
  } catch (error) {
    if (!isProd && error instanceof MissingBillingSubscriptionError) {
      params.logger?.warn(
        `[${params.requestId ?? 'execution'}] Failed to resolve ${params.source ?? 'execution'} billing context; continuing without billing limits in local development`,
        {
          actorUserId: params.actorUserId,
          workflowId: params.workflowId,
          workspaceId: params.workspaceId,
          error,
        }
      )
      return null
    }

    if (!isProd) {
      throw error
    }

    params.logger?.warn(
      `[${params.requestId ?? 'execution'}] Failed to resolve ${params.source ?? 'execution'} billing context`,
      {
        actorUserId: params.actorUserId,
        workflowId: params.workflowId,
        workspaceId: params.workspaceId,
        error,
      }
    )
    throw new ExecutionGateError(getBillingContextResolutionMessage(error))
  }
}

// Queued limits follow the saved scope’s current subscription. Usage keeps the admitted rates.
export async function resolveServerExecutionBillingTierForScope(
  { billingScopeType, billingScopeId }: { billingScopeType: string; billingScopeId: string },
  store: Pick<typeof db, 'insert' | 'select' | 'update'> = db
) {
  if (!(await isBillingEnabledForRuntime(store))) return null
  const member = billingScopeType === 'organization_member'
  const referenceType = member ? 'organization' : billingScopeType
  if (referenceType !== 'user' && referenceType !== 'organization')
    throw new Error(`Unsupported billing scope type: ${billingScopeType}`)
  const [referenceId, actor] = member ? billingScopeId.split(':') : [billingScopeId]
  if (member && (!referenceId || !actor))
    throw new Error(`Invalid organization member billing scope: ${billingScopeId}`)
  const current = await getActiveSubscriptionForReference({ referenceType, referenceId }, store)
  const subscription = await resolveUsageSubscription(current, store)
  if (!subscription && isProd)
    throw new MissingBillingSubscriptionError('No active subscription for queued execution')
  return subscription?.tier ?? null
}

export async function enforceServerExecutionRateLimit(params: {
  actorUserId: string
  authType?: string
  workflowId?: string | null
  workspaceId?: string | null
  isAsync: boolean
  logger: ExecutionLogger
  requestId: string
  source: string
  triggerType?: TriggerType
}) {
  const triggerType =
    params.triggerType ?? (params.authType === AuthType.API_KEY ? 'api' : 'manual')
  if (triggerType === 'manual') {
    return
  }

  const billingContext = await resolveServerExecutionBillingContext(params)
  if (!billingContext) {
    return
  }

  const { ExecutionLimiter, RateLimitError } = await import('@/services/queue')
  const rateLimiter = new ExecutionLimiter()
  const rateLimitCheck = await rateLimiter.checkRateLimitWithSubscription(
    billingContext.billingUserId,
    billingContext.subscription,
    triggerType,
    params.isAsync,
    toRateLimitBillingScope(billingContext)
  )

  if (!rateLimitCheck.allowed) {
    throw new RateLimitError(
      `Rate limit exceeded. You have ${rateLimitCheck.remaining} requests remaining. Resets at ${rateLimitCheck.resetAt.toISOString()}`
    )
  }

  return rateLimitCheck
}
