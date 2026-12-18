import { type NextRequest, NextResponse } from 'next/server'
import { checkInternalAuth } from '@/lib/auth/hybrid'
import { executeFunctionRequest } from '@/lib/function/execution'
import { createLogger } from '@/lib/logs/console/logger'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
import { readWorkflowById } from '@/lib/workflows/utils'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 210

const logger = createLogger('FunctionExecuteAPI')

export async function POST(req: NextRequest) {
  const startTime = Date.now()
  const respondFailure = (error: string, status: number) =>
    NextResponse.json(
      {
        success: false,
        error,
        output: { result: null, stdout: '', executionTime: Date.now() - startTime },
      },
      { status }
    )

  try {
    const auth = await checkInternalAuth(req)
    if (!auth.success || !auth.userId) return respondFailure('Unauthorized', 401)

    const body = await req.json()
    const workflowId = typeof body.workflowId === 'string' ? body.workflowId.trim() : ''
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''

    if (!workflowId && !workspaceId) {
      return respondFailure('Function execution requires workflow or workspace context', 400)
    }
    if (workflowId && workspaceId) {
      return respondFailure(
        'Function execution accepts either workflow or workspace context, not both',
        400
      )
    }

    const parent =
      workflowId && auth.internalWorkflowExecution?.parentWorkflowId === workflowId
        ? auth.internalWorkflowExecution
        : undefined
    const payload = {
      ...body,
      workflowId: workflowId || undefined,
      executionId: parent?.parentExecutionId,
      pendingExecutionId: parent?.parentPendingExecutionId,
      workspaceId,
      userId: auth.userId,
    }
    if (workflowId) {
      const workflow = await readWorkflowById(workflowId)
      if (!workflow?.workspaceId) return respondFailure('Workflow not found', 404)
      payload.workspaceId = workflow.workspaceId
    }
    const access = await checkWorkspaceAccess(payload.workspaceId, auth.userId)
    if (!access.canWrite) return respondFailure('Access denied', 403)

    const result = await executeFunctionRequest(payload)

    return NextResponse.json(result.body, { status: result.statusCode })
  } catch (error: any) {
    logger.error('Function execution failed', {
      error: error.message || 'Unknown error',
      stack: error.stack,
      executionTime: Date.now() - startTime,
    })

    return respondFailure(error.message || 'Function execution failed', error.status ?? 500)
  }
}
