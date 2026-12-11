import { db } from '@tradinggoose/db'
import { chat, permissions, workflow, workspace } from '@tradinggoose/db/schema'
import { eq, getTableColumns } from 'drizzle-orm'
import type { NextRequest } from 'next/server'
import { getSession } from '@/lib/auth'
import { createLogger } from '@/lib/logs/console/logger'
import { buildWorkspaceAccessScope } from '@/lib/permissions/utils'
import { createErrorResponse, createSuccessResponse } from '@/app/api/workflows/utils'

const logger = createLogger('ChatAPI')

export async function GET(_request: NextRequest) {
  try {
    const session = await getSession()

    if (!session) {
      return createErrorResponse('Unauthorized', 401)
    }

    const scope = buildWorkspaceAccessScope(session.user.id, workflow.workspaceId)
    const deployments = await db
      .select(getTableColumns(chat))
      .from(chat)
      .innerJoin(workflow, eq(chat.workflowId, workflow.id))
      .innerJoin(workspace, scope.workspaceJoin)
      .leftJoin(permissions, scope.permissionJoin)
      .where(eq(scope.permissionType, 'admin'))
    return createSuccessResponse({ deployments })
  } catch (error: any) {
    logger.error('Error fetching chat deployments:', error)
    return createErrorResponse(error.message || 'Failed to fetch chat deployments', 500)
  }
}

export async function POST(_request: NextRequest) {
  return createErrorResponse(
    'Chat publishing is managed from workflow deployment. Configure the Chat trigger and deploy the workflow instead.',
    400
  )
}
