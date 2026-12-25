import {
  db,
  knowledgeBase,
  permissions,
  workflow,
  workflowExecutionLogs,
  workspace,
} from '@tradinggoose/db'
import { and, eq, isNull, ne, sql } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { compareBillingOwnerLocks, refundWorkspaceStorage } from '@/lib/billing/storage/tracking'
import { PENDING_EXECUTION_CANCELLATION_ERROR } from '@/lib/execution/pending-execution'
import { createLogger } from '@/lib/logs/console/logger'
import { deleteExecutionLogAssets } from '@/lib/logs/execution/cleanup'
import { executionLogger } from '@/lib/logs/execution/logger'
import {
  type ExecutionBilling,
  workflowLogComplete,
  workflowUsageDelta,
} from '@/lib/logs/execution/logging-factory'
import type { WorkflowLogWorkflowSummary } from '@/lib/logs/types'
import { deleteWorkflowMemories } from '@/lib/mastra/workflow-memory'
import {
  buildWorkspaceAccessScope,
  checkWorkspaceAccess,
  getUserEntityPermissions,
  getWorkspaceById,
  getWorkspacePermission,
} from '@/lib/permissions/utils'
import type { WorkflowCheckpointLogData } from '@/lib/workflows/human-in-the-loop/types'
import {
  serializeWorkspaceBillingOwner,
  toWorkspaceApiRecord,
  updateWorkspaceBillingOwner,
  WorkspaceBillingOwnerUpdateError,
  workspaceBillingOwnerSchema,
} from '@/lib/workspaces/billing-owner'
import { getUserWorkspaces } from '@/lib/workspaces/service'
import { lockSavedEntityList, SAVED_ENTITY_LIST_LOCK_KINDS } from '@/lib/yjs/server/entity-loaders'
import { runYjsDrainFencedTransaction } from '@/lib/yjs/server/snapshot-bridge'
import { createSavedEntityErrorResponse } from '@/app/api/saved-entity-error-response'

const logger = createLogger('WorkspaceByIdAPI')

const patchWorkspaceSchema = z.object({
  name: z.string().trim().min(1).optional(),
  allowPersonalApiKeys: z.boolean().optional(),
  billingOwner: workspaceBillingOwnerSchema.optional(),
})

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const workspaceId = id
  const access = await checkWorkspaceAccess(workspaceId, session.user.id)
  if (!access.exists || !access.hasAccess || !access.workspace) {
    return NextResponse.json({ error: 'Workspace not found or access denied' }, { status: 404 })
  }

  const userPermission = await getUserEntityPermissions(session.user.id, 'workspace', workspaceId)
  if (!userPermission) {
    return NextResponse.json({ error: 'Workspace not found or access denied' }, { status: 404 })
  }

  return NextResponse.json({
    workspace: {
      ...toWorkspaceApiRecord(access.workspace),
      permissions: userPermission,
    },
  })
}

export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const workspaceId = id

  // Check if user has admin permissions to update workspace
  const userPermission = await getUserEntityPermissions(session.user.id, 'workspace', workspaceId)
  if (userPermission !== 'admin') {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
  }

  try {
    const { name, allowPersonalApiKeys, billingOwner } = patchWorkspaceSchema.parse(
      await request.json()
    )

    if (name === undefined && allowPersonalApiKeys === undefined && billingOwner === undefined) {
      return NextResponse.json({ error: 'No updates provided' }, { status: 400 })
    }

    const existingWorkspace = await getWorkspaceById(workspaceId)

    if (!existingWorkspace) {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    }

    const updatedWorkspace = billingOwner
      ? await updateWorkspaceBillingOwner({
          actingUserId: session.user.id,
          workspaceId,
          workspaceOwnerId: existingWorkspace.ownerId,
          sourceOrganizationId: existingWorkspace.billingOwnerOrganizationId,
          billingOwner,
          updates: { name, allowPersonalApiKeys },
        })
      : (
          await db
            .update(workspace)
            .set({ name, allowPersonalApiKeys, updatedAt: new Date() })
            .where(eq(workspace.id, workspaceId))
            .returning()
        )[0]
    if (!updatedWorkspace) {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    }

    return NextResponse.json({
      workspace: {
        ...toWorkspaceApiRecord(updatedWorkspace),
        permissions: billingOwner
          ? await getUserEntityPermissions(session.user.id, 'workspace', workspaceId)
          : userPermission,
      },
    })
  } catch (error) {
    const realtimeResponse = createSavedEntityErrorResponse(error)
    if (realtimeResponse) return realtimeResponse
    logger.error('Error updating workspace:', error)
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message ?? 'Invalid workspace update payload' },
        { status: 400 }
      )
    }

    if (error instanceof WorkspaceBillingOwnerUpdateError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json({ error: 'Failed to update workspace' }, { status: 500 })
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const session = await getSession()

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const workspaceId = id
  const userId = session.user.id
  const missing = () => NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
  const denied = () => NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
  const last = () =>
    NextResponse.json({ error: 'Cannot delete your last workspace' }, { status: 400 })
  if (!(await getWorkspaceById(workspaceId))) return missing()
  if ((await getUserEntityPermissions(userId, 'workspace', workspaceId)) !== 'admin')
    return denied()
  if ((await getUserWorkspaces({ userId })).length <= 1) return last()

  try {
    logger.info(`Deleting workspace ${workspaceId} for user ${session.user.id}`)

    const retained = await db
      .select()
      .from(workflowExecutionLogs)
      .where(
        and(
          eq(workflowExecutionLogs.workspaceId, workspaceId),
          isNull(workflowExecutionLogs.workflowId)
        )
      )
    for (const log of retained) {
      const data = log.executionData as WorkflowCheckpointLogData
      // A resumed writer retains its checkpoint but clears pause before running.
      if (!log.endedAt && (!data.pause || !data.checkpoint)) continue
      const workflowId = (log.workflowSummary as WorkflowLogWorkflowSummary).id
      const userId = data.environment?.userId
      if (!workflowId || !userId)
        throw new Error('Retained execution is missing its original scope')
      const { terminalizeWorkflowExecution } = await import('@/background/pending-execution-worker')
      // Terminal retries also finish settlement and notify any waiting parent before log deletion.
      await terminalizeWorkflowExecution(
        {
          id: log.executionId,
          executionType: 'workflow',
          source: 'human_in_the_loop',
          workflowId,
          workspaceId,
          userId,
          payload: { resumeExecutionId: log.executionId },
        },
        0,
        PENDING_EXECUTION_CANCELLATION_ERROR,
        (data.billing as { billable?: boolean } | undefined)?.billable !== false
      )
    }

    const reports: (() => Promise<void>)[] = []
    const response = await runYjsDrainFencedTransaction(
      { workspaceIds: [workspaceId] },
      async (tx) => {
        // The parent lock closes admission through the execution log's workspace foreign key.
        const [current] = await tx
          .select()
          .from(workspace)
          .where(eq(workspace.id, workspaceId))
          .for('update')
        if (!current) return missing()
        // Demotions hold retained grants FOR SHARE. Lock every grant we delete before any payer.
        const grants = and(
          eq(permissions.entityType, 'workspace'),
          eq(permissions.entityId, current.id)
        )
        await tx
          .select({ id: permissions.id })
          .from(permissions)
          .where(grants)
          .orderBy(permissions.id)
          .for('update')
        if ((await getWorkspacePermission(current, userId, tx)) !== 'admin') return denied()
        const scope = buildWorkspaceAccessScope(userId, workspace.id)
        const [other] = await tx
          .select({ id: workspace.id })
          .from(workspace)
          .leftJoin(permissions, scope.permissionJoin)
          .where(and(ne(workspace.id, workspaceId), scope.accessFilter))
          .limit(1)
        if (!other) return last()
        for (const entityKind of SAVED_ENTITY_LIST_LOCK_KINDS) {
          await lockSavedEntityList(tx, entityKind, workspaceId)
        }
        // Standalone settlement locks its log before its payer.
        const logs = await tx
          .select({
            id: workflowExecutionLogs.id,
            workspaceId: workflowExecutionLogs.workspaceId,
            executionId: workflowExecutionLogs.executionId,
            files: workflowExecutionLogs.files,
            billing: sql<ExecutionBilling>`${workflowExecutionLogs.executionData}->'billing'`,
            ready: workflowLogComplete(),
          })
          .from(workflowExecutionLogs)
          .where(eq(workflowExecutionLogs.workspaceId, workspaceId))
          .orderBy(workflowExecutionLogs.id)
          .for('update')
        if (logs.some((log) => !log.ready))
          return NextResponse.json(
            { error: 'Wait for workflows and model requests to finish before deletion' },
            { status: 409 }
          )
        const billingOwner = serializeWorkspaceBillingOwner(current)
        // Lock payers in transfer order, settling each payer's usage before refunding its storage.
        const outstanding = logs.flatMap(({ executionId, billing }) =>
          billing.context && workflowUsageDelta(billing)
            ? [{ executionId, billingOwner: billing.context.billingOwner }]
            : []
        )
        const settlementOrder = [...outstanding, { billingOwner }].sort((a, b) =>
          compareBillingOwnerLocks(a.billingOwner, b.billingOwner)
        )
        for (const entry of settlementOrder) {
          if ('executionId' in entry) {
            const receipt = await executionLogger.settleWorkflowExecutionUsage(
              entry.executionId,
              tx
            )
            if (receipt?.accrued?.report) reports.push(receipt.accrued.report)
          } else await refundWorkspaceStorage(tx, workspaceId, billingOwner)
        }

        // Delete live workflow definitions first. Durable execution logs and snapshots
        // remain workspace-owned until the workspace row is deleted below.
        await tx.delete(workflow).where(eq(workflow.workspaceId, workspaceId))
        await deleteWorkflowMemories(workspaceId)
        for (const log of logs) await deleteExecutionLogAssets(log)

        await tx.delete(knowledgeBase).where(eq(knowledgeBase.workspaceId, workspaceId))

        await tx.delete(permissions).where(grants)

        const [removed] = await tx
          .delete(workspace)
          .where(eq(workspace.id, workspaceId))
          .returning({ id: workspace.id })
        if (removed?.id !== workspaceId) throw new Error('Workspace deletion failed')
        return NextResponse.json({ success: true })
      }
    )
    for (const report of reports) await report()
    return response
  } catch (error) {
    const realtimeResponse = createSavedEntityErrorResponse(error)
    if (realtimeResponse) return realtimeResponse
    logger.error(`Error deleting workspace ${workspaceId}:`, error)
    return NextResponse.json({ error: 'Failed to delete workspace' }, { status: 500 })
  }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  // Reuse the PATCH handler implementation for PUT requests
  return PATCH(request, { params })
}
