import {
  apiKey,
  pendingExecution,
  workflow,
  workflowDeploymentVersion,
  workflowExecutionLogs,
  workflowSchedule,
  workspace,
} from '@tradinggoose/db/schema'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { removePublishedChatsForWorkflowTx } from '@/lib/chat/published-deployment'
import { pendingExecutionCancellationUpdate } from '@/lib/execution/pending-execution'
import { createLogger } from '@/lib/logs/console/logger'
import {
  type OrganizationTransaction,
  withOrganizationAdmission,
} from '@/lib/organization/admission'
import { checkWorkspaceAccess, getWorkspaceById } from '@/lib/permissions/utils'
import {
  cancelPendingWorkflowExecution,
  waitForPendingWorkflowExecutionDrain,
} from '@/lib/workflows/queued-execution-cancellation'
import { runYjsDrainFencedTransaction } from '@/lib/yjs/server/snapshot-bridge'
import { notifyMonitorsReconcile } from '@/app/api/monitors/reconcile'

const logger = createLogger('WorkspaceRevocation')
export type RevokedExecution = {
  pendingExecutionId: string
  workflowId: string
  workspaceId: string
  userId: string
}

/** Called after an authorized authority mutation, inside its transaction. */
export async function revokeWorkspaceExecutions(
  tx: OrganizationTransaction,
  workspaceIds: string[],
  userIds?: string[]
): Promise<RevokedExecution[]> {
  if (!workspaceIds.length) return []
  const deployments = await tx
    .select({ id: workflow.id, workspaceId: workflow.workspaceId, userId: apiKey.userId })
    .from(workflow)
    .innerJoin(apiKey, eq(workflow.pinnedApiKeyId, apiKey.id))
    .where(and(inArray(workflow.workspaceId, workspaceIds), eq(workflow.isDeployed, true)))
  const pending = await tx
    .select()
    .from(pendingExecution)
    .where(inArray(pendingExecution.workspaceId, workspaceIds))
  const logs = await tx
    .select()
    .from(workflowExecutionLogs)
    .where(
      and(
        inArray(workflowExecutionLogs.workspaceId, workspaceIds),
        isNull(workflowExecutionLogs.endedAt)
      )
    )
  const lostAccess = async (workspaceId: string, userId: string) =>
    (!userIds || userIds.includes(userId)) &&
    !(await checkWorkspaceAccess(workspaceId, userId, tx)).canWrite
  for (const row of deployments) {
    if (!row.workspaceId || !(await lostAccess(row.workspaceId, row.userId))) continue
    await removePublishedChatsForWorkflowTx(tx, row.id)
    await tx
      .update(workflowDeploymentVersion)
      .set({ isActive: false })
      .where(eq(workflowDeploymentVersion.workflowId, row.id))
    await tx.delete(workflowSchedule).where(eq(workflowSchedule.workflowId, row.id))
    await tx
      .update(workflow)
      .set({ isDeployed: false, deployedAt: null, deployedState: null, pinnedApiKeyId: null })
      .where(eq(workflow.id, row.id))
  }
  const executions = new Map<string, RevokedExecution>()
  for (const row of pending) {
    if (!row.workflowId || !row.workspaceId || !(await lostAccess(row.workspaceId, row.userId)))
      continue
    await tx
      .update(pendingExecution)
      .set(pendingExecutionCancellationUpdate())
      .where(eq(pendingExecution.id, row.id))
    executions.set(row.id, {
      pendingExecutionId: row.id,
      workflowId: row.workflowId,
      workspaceId: row.workspaceId,
      userId: row.userId,
    })
  }
  for (const row of logs) {
    const data = row.executionData as { environment?: { userId?: string } }
    const userId = data.environment?.userId
    const workflowId = row.workflowId ?? (row.workflowSummary as { id?: string }).id
    if (!workflowId || !row.workspaceId || !userId || !(await lostAccess(row.workspaceId, userId)))
      continue
    executions.set(row.executionId, {
      pendingExecutionId: row.executionId,
      workflowId,
      workspaceId: row.workspaceId,
      userId,
    })
  }
  return [...executions.values()]
}

export async function drainRevokedExecutions(executions: RevokedExecution[]) {
  for (const execution of executions) {
    const target = { ...execution, descendantCancellation: true, wake: false }
    const result = await cancelPendingWorkflowExecution(target)
    if (result.status === 'not_found') continue
    await waitForPendingWorkflowExecutionDrain(target, result, new AbortController().signal)
  }
  await notifyMonitorsReconcile({ requestId: crypto.randomUUID(), logger })
}

export async function withWorkspaceAccessMutation<T>(
  workspaceId: string,
  mutate: (tx: OrganizationTransaction) => Promise<T>
): Promise<T> {
  const initial = await getWorkspaceById(workspaceId)
  if (!initial) throw new Error('Workspace not found')
  const result = await withOrganizationAdmission(
    { organizationId: initial.billingOwnerOrganizationId ?? undefined },
    (tx) =>
      runYjsDrainFencedTransaction(
        { workspaceIds: [workspaceId] },
        async () => {
          const [current] = await tx
            .select()
            .from(workspace)
            .where(eq(workspace.id, workspaceId))
            .for('update')
          if (!current || current.billingOwnerOrganizationId !== initial.billingOwnerOrganizationId)
            throw new Error('Workspace ownership changed')
          const value = await mutate(tx)
          const revoked = await revokeWorkspaceExecutions(tx, [workspaceId])
          return { value, revoked }
        },
        tx
      )
  )
  await drainRevokedExecutions(result.revoked)
  return result.value
}
