import { db } from '@tradinggoose/db'
import { apiKey, permissions, workflow as workflowTable, workspace } from '@tradinggoose/db/schema'
import type { InferSelectModel } from 'drizzle-orm'
import { and, eq } from 'drizzle-orm'
import { createLogger } from '@/lib/logs/console/logger'
import { buildWorkspaceAccessScope, type PermissionType } from '@/lib/permissions/utils'
import { getBaseUrl } from '@/lib/urls/utils'
import type { ExecutionResult } from '@/executor/types'
import { getToolParameterFieldPrefix } from '@/stores/workflows/utils'
import type { WorkflowState } from '@/stores/workflows/workflow/types'

const logger = createLogger('WorkflowUtils')

type WorkflowComparisonState = WorkflowState & {
  variables?: Record<string, any>
}

const WORKFLOW_BASE_SELECTION = {
  id: workflowTable.id,
  userId: workflowTable.userId,
  workspaceId: workflowTable.workspaceId,
  folderId: workflowTable.folderId,
  name: workflowTable.name,
  description: workflowTable.description,
  color: workflowTable.color,
  lastSynced: workflowTable.lastSynced,
  createdAt: workflowTable.createdAt,
  updatedAt: workflowTable.updatedAt,
  isDeployed: workflowTable.isDeployed,
  deployedState: workflowTable.deployedState,
  deployedAt: workflowTable.deployedAt,
  pinnedApiKeyId: workflowTable.pinnedApiKeyId,
  collaborators: workflowTable.collaborators,
  runCount: workflowTable.runCount,
  lastRunAt: workflowTable.lastRunAt,
  variables: workflowTable.variables,
  pinnedApiKeyKey: apiKey.key,
  pinnedApiKeyName: apiKey.name,
  pinnedApiKeyType: apiKey.type,
  pinnedApiKeyWorkspaceId: apiKey.workspaceId,
  pinnedApiKeyUserId: apiKey.userId,
}

type WorkflowSelection = InferSelectModel<typeof workflowTable>
type ApiKeySelection = InferSelectModel<typeof apiKey>

type WorkflowRow = WorkflowSelection & {
  pinnedApiKeyKey: ApiKeySelection['key'] | null
  pinnedApiKeyName: ApiKeySelection['name'] | null
  pinnedApiKeyType: ApiKeySelection['type'] | null
  pinnedApiKeyWorkspaceId: ApiKeySelection['workspaceId'] | null
  pinnedApiKeyUserId: ApiKeySelection['userId'] | null
}

type WorkflowWithPinnedKey = WorkflowSelection & {
  pinnedApiKey: Pick<
    ApiKeySelection,
    'id' | 'name' | 'key' | 'type' | 'workspaceId' | 'userId'
  > | null
}

function mapWorkflowRow(row: WorkflowRow | undefined): WorkflowWithPinnedKey | undefined {
  if (!row) {
    return undefined
  }

  const {
    pinnedApiKeyKey,
    pinnedApiKeyName,
    pinnedApiKeyType,
    pinnedApiKeyWorkspaceId,
    pinnedApiKeyUserId,
    ...workflowWithoutDerived
  } = row

  const pinnedApiKey =
    workflowWithoutDerived.pinnedApiKeyId &&
    pinnedApiKeyKey &&
    pinnedApiKeyName &&
    pinnedApiKeyType &&
    pinnedApiKeyUserId
      ? {
          id: workflowWithoutDerived.pinnedApiKeyId,
          name: pinnedApiKeyName,
          key: pinnedApiKeyKey,
          type: pinnedApiKeyType,
          workspaceId: pinnedApiKeyWorkspaceId,
          userId: pinnedApiKeyUserId,
        }
      : null

  return {
    ...workflowWithoutDerived,
    pinnedApiKey,
  }
}

export async function readWorkflowById(id: string) {
  const rows = await db
    .select(WORKFLOW_BASE_SELECTION)
    .from(workflowTable)
    .leftJoin(apiKey, eq(workflowTable.pinnedApiKeyId, apiKey.id))
    .where(eq(workflowTable.id, id))
    .limit(1)

  return mapWorkflowRow(rows[0] as WorkflowRow | undefined)
}

type WorkflowRecord = ReturnType<typeof readWorkflowById> extends Promise<infer R>
  ? NonNullable<R>
  : never

export interface WorkflowAccessContext {
  workflow: WorkflowRecord
  workspaceOwnerId: string | null
  workspaceBillingOwnerType: 'user' | 'organization' | null
  workspacePermission: PermissionType | null
  isOwner: boolean
  isWorkspaceOwner: boolean
}

type WorkflowAccessReadStore = Pick<typeof db, 'select'>

export function hasWorkflowWriteAccess(context: WorkflowAccessContext) {
  return (
    context.isWorkspaceOwner ||
    context.workspacePermission === 'write' ||
    context.workspacePermission === 'admin'
  )
}

export async function readWorkflowAccessContext(
  workflowId: string,
  userId?: string,
  readStore: WorkflowAccessReadStore = db
): Promise<WorkflowAccessContext | null> {
  const scope = buildWorkspaceAccessScope(userId ?? '', workflowTable.workspaceId)
  const rows = await readStore
    .select({
      ...WORKFLOW_BASE_SELECTION,
      workspaceOwnerId: workspace.ownerId,
      workspaceBillingOwnerType: workspace.billingOwnerType,
      workspacePermission: scope.permissionType,
    })
    .from(workflowTable)
    .leftJoin(apiKey, eq(workflowTable.pinnedApiKeyId, apiKey.id))
    .leftJoin(workspace, eq(workspace.id, workflowTable.workspaceId))
    .leftJoin(
      permissions,
      and(
        eq(permissions.entityType, 'workspace'),
        eq(permissions.entityId, workflowTable.workspaceId),
        userId ? eq(permissions.userId, userId) : eq(permissions.userId, '' as unknown as string)
      )
    )
    .where(eq(workflowTable.id, workflowId))
    .limit(1)

  const row = rows[0] as
    | (WorkflowRow & {
        workspaceOwnerId: string | null
        workspaceBillingOwnerType: WorkflowAccessContext['workspaceBillingOwnerType']
        workspacePermission: PermissionType | null
      })
    | undefined

  if (!row) {
    return null
  }

  const workflow = mapWorkflowRow(row as WorkflowRow)

  if (!workflow) {
    return null
  }

  const resolvedWorkspaceOwner = row.workspaceOwnerId ?? null
  const resolvedWorkspacePermission = row.workspacePermission ?? null

  const resolvedUserId = userId ?? null

  const isOwner = Boolean(resolvedWorkspacePermission && workflow.userId === resolvedUserId)
  const isWorkspaceOwner = resolvedWorkspacePermission === 'admin'

  return {
    workflow,
    workspaceOwnerId: resolvedWorkspaceOwner,
    workspaceBillingOwnerType: row.workspaceBillingOwnerType ?? null,
    workspacePermission: resolvedWorkspacePermission,
    isOwner,
    isWorkspaceOwner,
  }
}

export async function updateWorkflowRunCounts(workflowId: string, runs = 1) {
  try {
    const workflow = await readWorkflowById(workflowId)
    if (!workflow) {
      logger.error(`Workflow ${workflowId} not found`)
      throw new Error(`Workflow ${workflowId} not found`)
    }

    // Use the API to update stats
    const response = await fetch(`${getBaseUrl()}/api/workflows/${workflowId}/stats?runs=${runs}`, {
      method: 'POST',
    })

    if (!response.ok) {
      const error = await response.json()
      throw new Error(error.error || 'Failed to update workflow stats')
    }

    return response.json()
  } catch (error) {
    logger.error(`Error updating workflow stats for ${workflowId}`, error)
    throw error
  }
}

/**
 * Sanitize tools array by removing UI-only fields
 * @param tools - The tools array to sanitize
 * @returns A sanitized tools array
 */
function sanitizeToolsForComparison(tools: any[]): any[] {
  return tools.map(({ isExpanded, instanceId, ...tool }) => tool)
}

/**
 * Sanitize inputFormat array by removing test-only value fields
 * @param inputFormat - The inputFormat array to sanitize
 * @returns A sanitized inputFormat array without test values
 */
function sanitizeInputFormatForComparison(inputFormat: any[] | undefined): any[] {
  if (!Array.isArray(inputFormat)) {
    return []
  }

  return inputFormat.map((field) => {
    // Remove test-only field: value (used only for manual testing)
    const { value, collapsed, ...cleanField } = field
    return cleanField
  })
}

/**
 * Normalize a value for consistent comparison by sorting object keys
 * @param value - The value to normalize
 * @returns A normalized version of the value
 */
function normalizeValue(value: any): any {
  // If not an object or array, return as is
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }

  // Handle arrays by normalizing each element
  if (Array.isArray(value)) {
    return value.map(normalizeValue)
  }

  // For objects, sort keys and normalize each value
  const sortedObj: Record<string, any> = {}

  // Get all keys and sort them
  const sortedKeys = Object.keys(value).sort()

  // Reconstruct object with sorted keys and normalized values
  for (const key of sortedKeys) {
    sortedObj[key] = normalizeValue(value[key])
  }

  return sortedObj
}

/**
 * Generate a normalized JSON string for comparison
 * @param value - The value to normalize and stringify
 * @returns A normalized JSON string
 */
function normalizedStringify(value: any): string {
  return JSON.stringify(normalizeValue(value))
}

/**
 * Compare the current workflow state with the deployed state to detect meaningful changes
 * @param currentState - The current workflow state
 * @param deployedState - The deployed workflow state
 * @returns True if there are meaningful changes, false if only position changes or no changes
 */
export function hasWorkflowChanged(
  currentState: WorkflowComparisonState,
  deployedState: WorkflowComparisonState | null
): boolean {
  // If no deployed state exists, then the workflow has changed
  if (!deployedState) return true

  // 1. Compare edges (connections between blocks)
  // First check length
  const currentEdges = currentState.edges || []
  const deployedEdges = deployedState.edges || []

  // Create sorted, normalized representations of the edges for more reliable comparison
  const normalizedCurrentEdges = currentEdges
    .map((edge) => ({
      source: edge.source,
      sourceHandle: edge.sourceHandle,
      target: edge.target,
      targetHandle: edge.targetHandle,
    }))
    .sort((a, b) =>
      `${a.source}-${a.sourceHandle}-${a.target}-${a.targetHandle}`.localeCompare(
        `${b.source}-${b.sourceHandle}-${b.target}-${b.targetHandle}`
      )
    )

  const normalizedDeployedEdges = deployedEdges
    .map((edge) => ({
      source: edge.source,
      sourceHandle: edge.sourceHandle,
      target: edge.target,
      targetHandle: edge.targetHandle,
    }))
    .sort((a, b) =>
      `${a.source}-${a.sourceHandle}-${a.target}-${a.targetHandle}`.localeCompare(
        `${b.source}-${b.sourceHandle}-${b.target}-${b.targetHandle}`
      )
    )

  // Compare the normalized edge arrays
  if (
    normalizedStringify(normalizedCurrentEdges) !== normalizedStringify(normalizedDeployedEdges)
  ) {
    return true
  }

  // 2. Compare blocks and their configurations
  const currentBlockIds = Object.keys(currentState.blocks || {}).sort()
  const deployedBlockIds = Object.keys(deployedState.blocks || {}).sort()

  // Check if the block IDs are different
  if (
    currentBlockIds.length !== deployedBlockIds.length ||
    normalizedStringify(currentBlockIds) !== normalizedStringify(deployedBlockIds)
  ) {
    return true
  }

  // 3. Build normalized representations of blocks for comparison
  const normalizedCurrentBlocks: Record<string, any> = {}
  const normalizedDeployedBlocks: Record<string, any> = {}

  for (const blockId of currentBlockIds) {
    const currentBlock = currentState.blocks[blockId]
    const deployedBlock = deployedState.blocks[blockId]

    // Destructure and exclude non-functional fields
    const { position: _currentPos, subBlocks: currentSubBlocks = {}, ...currentRest } = currentBlock

    const {
      position: _deployedPos,
      subBlocks: deployedSubBlocks = {},
      ...deployedRest
    } = deployedBlock

    normalizedCurrentBlocks[blockId] = {
      ...currentRest,
      data: { ...currentBlock.data, instanceId: undefined },
      subBlocks: undefined,
    }

    normalizedDeployedBlocks[blockId] = {
      ...deployedRest,
      data: { ...deployedBlock.data, instanceId: undefined },
      subBlocks: undefined,
    }

    const currentIds = Object.keys(currentSubBlocks)
    const toolInputIds = currentIds.filter(
      (id) => id === 'tools' || currentSubBlocks[id]?.type === 'tool-input'
    )
    const toolParameterPrefixes = toolInputIds.map(getToolParameterFieldPrefix)
    const allSubBlockIds = new Set([...currentIds, ...Object.keys(deployedSubBlocks)])

    // Normalize and compare each subBlock
    for (const subBlockId of allSubBlockIds) {
      // Tool parameters are compared in their owning tool array.
      if (toolParameterPrefixes.some((prefix) => subBlockId.startsWith(prefix))) continue
      // If the subBlock doesn't exist in either state, there's a difference
      if (!currentSubBlocks[subBlockId] || !deployedSubBlocks[subBlockId]) {
        return true
      }

      // Get values with special handling for null/undefined
      let currentValue = currentSubBlocks[subBlockId].value ?? null
      let deployedValue = deployedSubBlocks[subBlockId].value ?? null

      if (
        toolInputIds.includes(subBlockId) &&
        Array.isArray(currentValue) &&
        Array.isArray(deployedValue)
      ) {
        currentValue = sanitizeToolsForComparison(currentValue)
        deployedValue = sanitizeToolsForComparison(deployedValue)
      }

      // Special handling for 'inputFormat' subBlock - sanitize UI-only fields (collapsed state)
      if (
        subBlockId === 'inputFormat' &&
        Array.isArray(currentValue) &&
        Array.isArray(deployedValue)
      ) {
        currentValue = sanitizeInputFormatForComparison(currentValue)
        deployedValue = sanitizeInputFormatForComparison(deployedValue)
      }

      // For string values, compare directly to catch even small text changes
      if (typeof currentValue === 'string' && typeof deployedValue === 'string') {
        if (currentValue !== deployedValue) {
          return true
        }
      } else {
        // For other types, use normalized comparison
        const normalizedCurrentValue = normalizeValue(currentValue)
        const normalizedDeployedValue = normalizeValue(deployedValue)

        if (
          normalizedStringify(normalizedCurrentValue) !==
          normalizedStringify(normalizedDeployedValue)
        ) {
          return true
        }
      }

      // Compare type and other properties
      const currentSubBlockWithoutValue = { ...currentSubBlocks[subBlockId], value: undefined }
      const deployedSubBlockWithoutValue = { ...deployedSubBlocks[subBlockId], value: undefined }

      if (
        normalizedStringify(currentSubBlockWithoutValue) !==
        normalizedStringify(deployedSubBlockWithoutValue)
      ) {
        return true
      }
    }

    // Skip the normalization of subBlocks since we've already done detailed comparison above
    const blocksEqual =
      normalizedStringify(normalizedCurrentBlocks[blockId]) ===
      normalizedStringify(normalizedDeployedBlocks[blockId])

    // We've already compared subBlocks in detail
    if (!blocksEqual) {
      return true
    }
  }

  // 4. Compare loops
  const currentLoops = currentState.loops || {}
  const deployedLoops = deployedState.loops || {}

  const currentLoopIds = Object.keys(currentLoops).sort()
  const deployedLoopIds = Object.keys(deployedLoops).sort()

  if (
    currentLoopIds.length !== deployedLoopIds.length ||
    normalizedStringify(currentLoopIds) !== normalizedStringify(deployedLoopIds)
  ) {
    return true
  }

  // Compare each loop with normalized values
  for (const loopId of currentLoopIds) {
    const normalizedCurrentLoop = normalizeValue(currentLoops[loopId])
    const normalizedDeployedLoop = normalizeValue(deployedLoops[loopId])

    if (
      normalizedStringify(normalizedCurrentLoop) !== normalizedStringify(normalizedDeployedLoop)
    ) {
      return true
    }
  }

  // 5. Compare parallels
  const currentParallels = currentState.parallels || {}
  const deployedParallels = deployedState.parallels || {}

  const currentParallelIds = Object.keys(currentParallels).sort()
  const deployedParallelIds = Object.keys(deployedParallels).sort()

  if (
    currentParallelIds.length !== deployedParallelIds.length ||
    normalizedStringify(currentParallelIds) !== normalizedStringify(deployedParallelIds)
  ) {
    return true
  }

  // Compare each parallel with normalized values
  for (const parallelId of currentParallelIds) {
    const normalizedCurrentParallel = normalizeValue(currentParallels[parallelId])
    const normalizedDeployedParallel = normalizeValue(deployedParallels[parallelId])

    if (
      normalizedStringify(normalizedCurrentParallel) !==
      normalizedStringify(normalizedDeployedParallel)
    ) {
      return true
    }
  }

  // 6. Compare global workflow variables
  if (
    normalizedStringify(currentState.variables || {}) !==
    normalizedStringify(deployedState.variables || {})
  ) {
    return true
  }

  return false
}

export const workflowHasResponseBlock = (executionResult: ExecutionResult): boolean => {
  const hasResponseBlockLog =
    executionResult.logs?.some((log) => log.success && log.blockType === 'response') === true
  return Boolean(
    executionResult?.success &&
      executionResult.output.response &&
      (executionResult.metadata?.hasResponseBlock === true || hasResponseBlockLog)
  )
}

// Create a HTTP response from response block
export const createHttpResponseFromBlock = (executionResult: ExecutionResult): Response => {
  const output = executionResult.output.response
  const { data = {}, status = 200, headers = {} } = output

  const responseHeaders = new Headers({
    'Content-Type': 'application/json',
    ...headers,
  })

  return Response.json(data, {
    status: status,
    headers: responseHeaders,
  })
}

/**
 * Validates that the current user has permission to access/modify a workflow
 * Returns session and workflow info if authorized, or error response if not
 */
export async function validateWorkflowPermissions(
  workflowId: string,
  requestId: string,
  action: 'read' | 'write' | 'admin' = 'read'
) {
  const { getSession } = await import('@/lib/auth')
  const session = await getSession()
  if (!session?.user?.id) {
    logger.warn(`[${requestId}] No authenticated user session for workflow ${action}`)
    return {
      error: { message: 'Unauthorized', status: 401 },
      session: null,
      workflow: null,
    }
  }

  const accessContext = await readWorkflowAccessContext(workflowId, session.user.id)
  if (!accessContext) {
    logger.warn(`[${requestId}] Workflow ${workflowId} not found`)
    return {
      error: { message: 'Workflow not found', status: 404 },
      session: null,
      workflow: null,
    }
  }

  const { workflow, workspacePermission, isWorkspaceOwner } = accessContext

  if (isWorkspaceOwner) {
    return {
      error: null,
      session,
      workflow,
    }
  }

  if (workflow.workspaceId) {
    let hasPermission = false

    if (action === 'read') {
      // Any workspace permission allows read
      hasPermission = workspacePermission !== null
    } else if (action === 'write') {
      hasPermission = hasWorkflowWriteAccess(accessContext)
    } else if (action === 'admin') {
      // Only admin permission allows admin actions
      hasPermission = workspacePermission === 'admin'
    }

    if (!hasPermission) {
      logger.warn(
        `[${requestId}] User ${session.user.id} unauthorized to ${action} workflow ${workflowId} in workspace ${workflow.workspaceId}`
      )
      return {
        error: { message: `Unauthorized: Access denied to ${action} this workflow`, status: 403 },
        session: null,
        workflow: null,
      }
    }
  } else {
    logger.warn(
      `[${requestId}] User ${session.user.id} unauthorized to ${action} workflow ${workflowId} owned by ${workflow.userId}`
    )
    return {
      error: { message: `Unauthorized: Access denied to ${action} this workflow`, status: 403 },
      session: null,
      workflow: null,
    }
  }

  return {
    error: null,
    session,
    workflow,
  }
}
