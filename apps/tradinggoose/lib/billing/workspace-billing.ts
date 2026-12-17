import { AsyncLocalStorage } from 'node:async_hooks'
import { db } from '@tradinggoose/db'
import { workflow, workflowExecutionLogs, workspace } from '@tradinggoose/db/schema'
import { and, eq, sql } from 'drizzle-orm'
import { getOrganizationSubscription } from '@/lib/billing/core/billing'
import {
  getActiveSubscriptionForReference,
  MissingBillingSubscriptionError,
} from '@/lib/billing/core/subscription'
import { getResolvedBillingSettings, isBillingEnabledForRuntime } from '@/lib/billing/settings'
import {
  type BillingScope,
  type BillingScopeType,
  type BillingTierRecord,
  getSubscriptionBillingScope,
  type SubscriptionWithTier,
} from '@/lib/billing/tiers'
import { createLogger } from '@/lib/logs/console/logger'
import {
  serializeWorkspaceBillingOwner,
  type WorkspaceBillingOwner,
} from '@/lib/workspaces/billing-owner'

const logger = createLogger('WorkspaceBilling')

export interface WorkspaceBillingSettings {
  ownerId: string
  billingOwner: WorkspaceBillingOwner
  allowPersonalApiKeys: boolean
}

export interface WorkspaceBillingContext {
  workspaceId: string | null
  actorUserId: string | null
  billingUserId: string
  billingOwner: WorkspaceBillingOwner
  subscription: SubscriptionWithTier | null
  tier: BillingTierRecord
  scopeId: string
  scopeType: BillingScopeType
  rates: { workflowExecutionChargeUsd: number; functionExecutionChargeUsd: number }
}

export function toRateLimitBillingScope(billingContext: WorkspaceBillingContext): BillingScope {
  return {
    scopeType: billingContext.scopeType,
    scopeId: billingContext.scopeId,
    organizationId:
      billingContext.scopeType === 'organization_member' ||
      billingContext.scopeType === 'organization'
        ? billingContext.billingOwner.type === 'organization'
          ? billingContext.billingOwner.organizationId
          : null
        : null,
    userId:
      billingContext.scopeType === 'organization_member'
        ? billingContext.billingUserId
        : billingContext.scopeType === 'user'
          ? billingContext.billingUserId
          : null,
  }
}

export function getBillingContextResolutionMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : ''

  if (error instanceof MissingBillingSubscriptionError) {
    return 'No active subscription found for this workspace. Please configure billing before executing workflows.'
  }

  if (message.includes('missing billing owner')) {
    return 'Workspace billing is not configured correctly. Please update billing settings before executing workflows.'
  }

  return 'Unable to determine usage limits. Execution blocked until billing is configured correctly.'
}

function getBillingOwnerId(billingOwner: WorkspaceBillingOwner): string {
  return billingOwner.type === 'organization' ? billingOwner.organizationId : billingOwner.userId
}

function resolveBillingUserId(params: {
  actorUserId: string | null
  billingOwner: WorkspaceBillingOwner
}): string {
  if (params.billingOwner.type === 'user') {
    return params.billingOwner.userId
  }

  if (params.actorUserId) return params.actorUserId
  throw new Error('Organization execution requires an actor')
}

export async function getWorkspaceBillingSettings(
  workspaceId: string,
  store: Pick<typeof db, 'select'> = db
): Promise<WorkspaceBillingSettings | null> {
  if (!workspaceId) {
    return null
  }

  const rows = await store
    .select({
      ownerId: workspace.ownerId,
      billingOwnerType: workspace.billingOwnerType,
      billingOwnerUserId: workspace.billingOwnerUserId,
      billingOwnerOrganizationId: workspace.billingOwnerOrganizationId,
      allowPersonalApiKeys: workspace.allowPersonalApiKeys,
    })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .limit(1)

  if (!rows.length) {
    return null
  }

  return {
    ownerId: rows[0].ownerId,
    billingOwner: serializeWorkspaceBillingOwner(rows[0]),
    allowPersonalApiKeys: rows[0].allowPersonalApiKeys ?? false,
  }
}

type ResolveWorkspaceBillingParams = {
  workspaceId?: string | null
  actorUserId?: string | null
}

async function getBillingOwnerSubscription(
  billingOwner: WorkspaceBillingOwner,
  store: Pick<typeof db, 'insert' | 'select' | 'update'>
): Promise<SubscriptionWithTier | null> {
  if (billingOwner.type === 'organization') {
    return getOrganizationSubscription(billingOwner.organizationId, store)
  }

  return getActiveSubscriptionForReference(
    { referenceType: 'user', referenceId: billingOwner.userId },
    store
  )
}

async function hydrateBillingContext(
  params: {
    workspaceId: string | null
    actorUserId: string | null
    billingOwner: WorkspaceBillingOwner
  },
  store: Pick<typeof db, 'insert' | 'select' | 'update'> = db
): Promise<WorkspaceBillingContext> {
  const subscription = await getBillingOwnerSubscription(params.billingOwner, store)
  const billingUserId = resolveBillingUserId({
    actorUserId: params.actorUserId,
    billingOwner: params.billingOwner,
  })
  if (!subscription?.tier) {
    throw new MissingBillingSubscriptionError(
      `No active subscription found for ${params.billingOwner.type} ${getBillingOwnerId(
        params.billingOwner
      )}`
    )
  }

  const scope = getSubscriptionBillingScope(billingUserId, subscription)
  const { workflowExecutionChargeUsd, functionExecutionChargeUsd } =
    await getResolvedBillingSettings(store)

  return {
    workspaceId: params.workspaceId,
    actorUserId: params.actorUserId,
    billingUserId,
    billingOwner: params.billingOwner,
    subscription: { ...subscription, metadata: null },
    tier: subscription.tier,
    scopeId: scope.scopeId,
    scopeType: scope.scopeType,
    rates: { workflowExecutionChargeUsd, functionExecutionChargeUsd },
  }
}

export async function resolveWorkspaceBillingContext(
  params: ResolveWorkspaceBillingParams,
  store: Pick<typeof db, 'insert' | 'select' | 'update'> = db
): Promise<WorkspaceBillingContext> {
  const workspaceId = params.workspaceId ?? null
  const actorUserId = params.actorUserId ?? null

  if (workspaceId) {
    const settings = await getWorkspaceBillingSettings(workspaceId, store)

    if (!settings) {
      throw new Error(`Workspace ${workspaceId} not found`)
    }

    return hydrateBillingContext(
      { workspaceId, actorUserId, billingOwner: settings.billingOwner },
      store
    )
  }

  if (!actorUserId) {
    throw new Error('Cannot resolve billing context without a workspace or actor user')
  }

  return hydrateBillingContext(
    {
      workspaceId: null,
      actorUserId,
      billingOwner: { type: 'user', userId: actorUserId },
    },
    store
  )
}

export async function resolveWorkflowBillingContext(
  params: {
    workflowId: string
    actorUserId?: string | null
  },
  store: Pick<typeof db, 'insert' | 'select' | 'update'> = db
): Promise<WorkspaceBillingContext> {
  const rows = await store
    .select({
      workflowUserId: workflow.userId,
      workspaceId: workflow.workspaceId,
      billingOwnerType: workspace.billingOwnerType,
      billingOwnerUserId: workspace.billingOwnerUserId,
      billingOwnerOrganizationId: workspace.billingOwnerOrganizationId,
    })
    .from(workflow)
    .leftJoin(workspace, eq(workflow.workspaceId, workspace.id))
    .where(eq(workflow.id, params.workflowId))
    .limit(1)

  if (!rows.length) {
    throw new Error(`Workflow ${params.workflowId} not found`)
  }

  const row = rows[0]
  const workspaceId = row.workspaceId ?? null
  const actorUserId =
    params.actorUserId ?? (row.billingOwnerType === 'organization' ? null : row.workflowUserId)

  if (workspaceId && !row.billingOwnerType) {
    logger.error('Workflow workspace is missing billing owner', {
      workflowId: params.workflowId,
      workspaceId,
    })
    throw new Error(`Workspace ${workspaceId} is missing billing owner`)
  }

  return hydrateBillingContext(
    {
      workspaceId,
      actorUserId,
      billingOwner:
        workspaceId && row.billingOwnerType
          ? serializeWorkspaceBillingOwner({
              billingOwnerType: row.billingOwnerType,
              billingOwnerUserId: row.billingOwnerUserId,
              billingOwnerOrganizationId: row.billingOwnerOrganizationId,
            })
          : {
              type: 'user',
              userId: actorUserId ?? row.workflowUserId,
            },
    },
    store
  )
}

/** Restore the admitted terms. Settlement history stays on the subscription row. */
export function restoreBillingContext(
  context: WorkspaceBillingContext | null
): WorkspaceBillingContext | null {
  if (!context?.subscription) return context
  const subscription = { ...context.subscription, metadata: null }
  for (const field of [
    'periodStart',
    'periodEnd',
    'cancelAt',
    'canceledAt',
    'endedAt',
    'trialStart',
    'trialEnd',
  ] as const) {
    const value = subscription[field]
    subscription[field] = value ? new Date(value) : null
  }
  return { ...context, subscription }
}

// Dispatch binds the row once for the matching workflow, including billing-disabled admissions.
export const admittedWorkflow = new AsyncLocalStorage<{
  id: string
  userId: string | null
  context: WorkspaceBillingContext | null
}>()

export async function resolveExecutionBillingContext(params: {
  pendingExecutionId?: string
  actorUserId: string
  workspaceId?: string | null
  workflowId?: string | null
  executionId?: string
}): Promise<WorkspaceBillingContext | null> {
  if (params.executionId) {
    const [row] = await db
      .select({ data: workflowExecutionLogs.executionData })
      .from(workflowExecutionLogs)
      .where(
        and(
          eq(workflowExecutionLogs.executionId, params.executionId),
          params.workspaceId
            ? eq(workflowExecutionLogs.workspaceId, params.workspaceId)
            : undefined,
          sql`${workflowExecutionLogs.executionData}->'environment'->>'userId' = ${params.actorUserId}`
        )
      )
      .limit(1)
    if (!row) throw new Error('Workflow billing receipt not found')
    return restoreBillingContext(
      (row.data as { billing: { context: WorkspaceBillingContext | null } }).billing.context
    )
  }
  const admission = admittedWorkflow.getStore()
  if (admission && admission.id === params.pendingExecutionId) {
    if (admission.userId !== params.actorUserId) throw new Error('Workflow admission actor differs')
    return restoreBillingContext(admission.context)
  }
  if (!(await isBillingEnabledForRuntime())) return null
  return params.workflowId
    ? resolveWorkflowBillingContext({
        workflowId: params.workflowId,
        actorUserId: params.actorUserId,
      })
    : resolveWorkspaceBillingContext(params)
}
