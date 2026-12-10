import {
  db,
  document,
  knowledgeBase,
  permissions,
  workflow,
  workflowExecutionLogs,
  workspace,
  workspaceFile,
} from '@tradinggoose/db'
import { and, eq, isNull } from 'drizzle-orm'
import { type NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { getSession } from '@/lib/auth'
import { withWorkspaceStorage } from '@/lib/billing/storage'
import { PENDING_EXECUTION_CANCELLATION_ERROR } from '@/lib/execution/pending-execution'
import { createLogger } from '@/lib/logs/console/logger'
import { deleteExecutionLogAssets } from '@/lib/logs/execution/cleanup'
import { executionLogger } from '@/lib/logs/execution/logger'
import type { WorkflowLogWorkflowSummary } from '@/lib/logs/types'
import { deleteWorkflowMemories } from '@/lib/mastra/workflow-memory'
import {
  checkWorkspaceAccess,
  getUserEntityPermissions,
  getWorkspaceById,
} from '@/lib/permissions/utils'
import type { WorkflowCheckpointLogData } from '@/lib/workflows/human-in-the-loop/types'
import { withWorkspaceAccessMutation } from '@/lib/workspaces/access-revocation'
import {
  toWorkspaceApiRecord,
  updateWorkspaceBillingOwner,
  WorkspaceBillingOwnerUpdateError,
  workspaceBillingOwnerSchema,
} from '@/lib/workspaces/billing-owner'
import { getUserWorkspaces } from '@/lib/workspaces/service'
import { lockSavedEntityList, SAVED_ENTITY_LIST_LOCK_KINDS } from '@/lib/yjs/server/entity-loaders'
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

    const updateData: Record<string, unknown> = {}

    if (name !== undefined) {
      updateData.name = name
    }

    if (allowPersonalApiKeys !== undefined) {
      updateData.allowPersonalApiKeys = allowPersonalApiKeys
    }

    if (billingOwner !== undefined) {
      await updateWorkspaceBillingOwner({
        actingUserId: session.user.id,
        workspaceId,
        billingOwner,
        updates: updateData,
      })
    } else {
      await db
        .update(workspace)
        .set({ ...updateData, updatedAt: new Date() })
        .where(eq(workspace.id, workspaceId))
    }

    const updatedWorkspace = await getWorkspaceById(workspaceId)
    if (!updatedWorkspace) {
      return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
    }

    return NextResponse.json({
      workspace: {
        ...toWorkspaceApiRecord(updatedWorkspace),
        permissions: await getUserEntityPermissions(session.user.id, 'workspace', workspaceId),
      },
    })
  } catch (error) {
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
  const existingWorkspace = await getWorkspaceById(workspaceId)
  if (!existingWorkspace) {
    return NextResponse.json({ error: 'Workspace not found' }, { status: 404 })
  }

  const userPermission = await getUserEntityPermissions(session.user.id, 'workspace', workspaceId)
  if (userPermission !== 'admin') {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
  }

  const userWorkspaces = await getUserWorkspaces({ userId: session.user.id })
  if (userWorkspaces.length <= 1) {
    return NextResponse.json({ error: 'Cannot delete your last workspace' }, { status: 400 })
  }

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

    const deleted = await withWorkspaceAccessMutation(workspaceId, async (tx) => {
      if (
        (await getUserEntityPermissions(session.user.id, 'workspace', workspaceId, tx)) !== 'admin'
      )
        throw new Error('Workspace admin access required')
      // The parent lock closes admission through the execution log's workspace foreign key.
      await tx
        .select({ id: workspace.id })
        .from(workspace)
        .where(eq(workspace.id, workspaceId))
        .for('update')
      const active = await tx
        .select({ id: workflowExecutionLogs.id })
        .from(workflowExecutionLogs)
        .where(
          and(
            eq(workflowExecutionLogs.workspaceId, workspaceId),
            isNull(workflowExecutionLogs.endedAt)
          )
        )
        .limit(1)
      if (active.length) return false
      const logs = await tx
        .select({
          id: workflowExecutionLogs.id,
          workspaceId: workflowExecutionLogs.workspaceId,
          executionId: workflowExecutionLogs.executionId,
          files: workflowExecutionLogs.files,
        })
        .from(workflowExecutionLogs)
        .where(eq(workflowExecutionLogs.workspaceId, workspaceId))
      for (const log of logs)
        await executionLogger.settleWorkflowExecutionUsage(log.executionId, tx)
      await deleteWorkflowMemories(workspaceId)
      for (const log of logs) await deleteExecutionLogAssets(log)
      return withWorkspaceStorage(
        [workspaceId],
        async () => {
          for (const entityKind of SAVED_ENTITY_LIST_LOCK_KINDS) {
            await lockSavedEntityList(tx, entityKind, workspaceId)
          }

          // Delete live workflow definitions first. Durable execution logs and snapshots
          // remain workspace-owned until the workspace row is deleted below.
          await tx.delete(workflow).where(eq(workflow.workspaceId, workspaceId))

          const files = await tx
            .select({ key: workspaceFile.key })
            .from(workspaceFile)
            .where(eq(workspaceFile.workspaceId, workspaceId))
          const documents = await tx
            .select({
              id: document.id,
              knowledgeBaseId: document.knowledgeBaseId,
              fileUrl: document.fileUrl,
              fileSize: document.fileSize,
            })
            .from(document)
            .innerJoin(knowledgeBase, eq(document.knowledgeBaseId, knowledgeBase.id))
            .where(eq(knowledgeBase.workspaceId, workspaceId))
          const { deleteDocumentRecordsInTransaction } = await import(
            '@/lib/knowledge/documents/service'
          )
          const { fileUrls } = await deleteDocumentRecordsInTransaction(documents, tx)
          await tx.delete(knowledgeBase).where(eq(knowledgeBase.workspaceId, workspaceId))

          await tx
            .delete(permissions)
            .where(
              and(eq(permissions.entityType, 'workspace'), eq(permissions.entityId, workspaceId))
            )

          await tx.delete(workspace).where(eq(workspace.id, workspaceId))
          return { workspaceKeys: [...new Set(files.map((file) => file.key))], fileUrls }
        },
        tx
      )
    })
    if (!deleted)
      return NextResponse.json(
        { error: 'Stop active workflow executions before deleting the workspace' },
        { status: 409 }
      )
    const { deleteFile } = await import('@/lib/uploads/core/storage-service')
    await Promise.all(
      deleted.workspaceKeys.map(async (key) => {
        try {
          await deleteFile({ key, context: 'workspace' })
        } catch (error) {
          logger.error(`Failed to delete workspace file ${key}:`, error)
        }
      })
    )
    const { deleteKnowledgeDocumentFiles } = await import('@/lib/knowledge/documents/storage')
    await deleteKnowledgeDocumentFiles(deleted.fileUrls)
    return NextResponse.json({ success: true })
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
