import { randomUUID } from 'node:crypto'
import { type NextRequest, NextResponse } from 'next/server'
import { checkInternalAuth } from '@/lib/auth/hybrid'
import { executeFunctionRequest, recoverFunctionRequest } from '@/lib/function/execution'
import { createLogger } from '@/lib/logs/console/logger'
import { checkWorkspaceAccess } from '@/lib/permissions/utils'
import { readWorkflowById } from '@/lib/workflows/utils'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 210

const logger = createLogger('FunctionExecuteAPI')

export async function POST(req: NextRequest) {
  let requestId: string = randomUUID()
  const startTime = Date.now()
  const respondFailure = (error: string, status: number) =>
    NextResponse.json(
      {
        requestId,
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

    const payload = {
      ...body,
      workflowId: workflowId || undefined,
      executionId:
        auth.internalWorkflowExecution?.parentWorkflowId === workflowId
          ? auth.internalWorkflowExecution?.parentExecutionId
          : undefined,
      workspaceId,
      userId: auth.userId,
      requestId,
    }
    if (body.requestId !== undefined) {
      if (typeof body.requestId !== 'string' || !body.requestId.trim())
        return respondFailure('Invalid Function request ID', 400)
      requestId = body.requestId
      const recovered = await recoverFunctionRequest({ ...payload, requestId })
      return recovered
        ? NextResponse.json(recovered.body, { status: recovered.statusCode })
        : respondFailure('Measured Function invocation not found', 404)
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
    logger.error(`[${requestId}] Function execution failed`, {
      error: error.message || 'Unknown error',
      stack: error.stack,
      executionTime: Date.now() - startTime,
    })

    return respondFailure(error.message || 'Function execution failed', error.status ?? 500)
  }
}
