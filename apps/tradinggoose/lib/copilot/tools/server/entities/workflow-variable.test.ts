import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { WORKFLOW_VARIABLE_DOCUMENT_FORMAT } from '@/lib/copilot/document-formats'
import { ToolResultSchemas } from '@/lib/copilot/registry'
import {
  editWorkflowVariableServerTool,
  listWorkflowsServerTool,
  readWorkflowServerTool,
} from '@/lib/copilot/tools/server/entities/workflow'
import { createWorkflowSnapshot, setVariables, setWorkflowState } from '@/lib/yjs/workflow-session'

const mockDbLimit = vi.hoisted(() => vi.fn())
const mockDbOrderBy = vi.hoisted(() => vi.fn())
const mockReadBootstrappedReviewTargetSnapshot = vi.hoisted(() => vi.fn())
const mockVerifyReviewTargetAccess = vi.hoisted(() => vi.fn())
const mockApplyWorkflowState = vi.hoisted(() => vi.fn())
const mockApplyWorkflowPatchInSocketServer = vi.hoisted(() => vi.fn())

vi.mock('@tradinggoose/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: mockDbLimit,
          orderBy: mockDbOrderBy,
        })),
      })),
    })),
  },
}))

vi.mock('@/lib/copilot/review-sessions/permissions', () => ({
  verifyReviewTargetAccess: (...args: any[]) => mockVerifyReviewTargetAccess(...args),
}))

vi.mock('@/lib/yjs/server/bootstrap-review-target', () => ({
  readBootstrappedReviewTargetSnapshot: (...args: any[]) =>
    mockReadBootstrappedReviewTargetSnapshot(...args),
}))

vi.mock('@/lib/yjs/server/apply-workflow-state', () => ({
  applyWorkflowState: (...args: any[]) => mockApplyWorkflowState(...args),
}))

vi.mock('@/lib/yjs/server/snapshot-bridge', () => ({
  applyWorkflowPatchInSocketServer: (...args: any[]) =>
    mockApplyWorkflowPatchInSocketServer(...args),
}))

function workflowSnapshotBase64(
  variables: Record<string, any>,
  workflowState = createWorkflowSnapshot()
): string {
  const doc = new Y.Doc()
  setWorkflowState(doc, workflowState, 'test')
  setVariables(doc, variables, 'test')
  const encoded = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64')
  doc.destroy()
  return encoded
}

describe('workflow server tools', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    mockDbLimit.mockReset()
    mockDbOrderBy.mockReset()
    mockReadBootstrappedReviewTargetSnapshot.mockReset()
    mockVerifyReviewTargetAccess.mockReset()
    mockApplyWorkflowState.mockReset()
    mockApplyWorkflowPatchInSocketServer.mockReset()
    mockDbLimit.mockResolvedValue([
      {
        id: 'wf-1',
        name: 'Strategy Workflow',
        workspaceId: 'workspace-1',
      },
    ])
    mockVerifyReviewTargetAccess.mockResolvedValue({
      hasAccess: true,
      workspaceId: 'workspace-1',
    })
    mockReadBootstrappedReviewTargetSnapshot.mockResolvedValue({
      snapshotBase64: workflowSnapshotBase64({
        'var-1': {
          id: 'wrong-id',
          workflowId: 'wf-1',
          name: 'riskLimit',
          type: 'number',
          value: 10,
        },
      }),
    })
  })

  it('lists canonical workflow rows without fetching or mutating workflow documents', async () => {
    mockDbLimit.mockResolvedValueOnce([
      { id: 'workspace-1', ownerId: 'user-1', billingOwnerType: 'user' },
    ])
    mockDbOrderBy.mockResolvedValueOnce([
      { id: 'wf-1', name: 'Strategy Workflow', description: 'Analyze prices', folderId: null },
    ])

    const result = await listWorkflowsServerTool.execute(
      { workspaceId: 'workspace-1' },
      { userId: 'user-1' }
    )

    expect(ToolResultSchemas.list_workflows.parse(result)).toEqual({
      entityKind: 'workflow',
      entities: [
        {
          entityId: 'wf-1',
          entityName: 'Strategy Workflow',
          entityDescription: 'Analyze prices',
        },
      ],
      count: 1,
    })
    expect(mockReadBootstrappedReviewTargetSnapshot).not.toHaveBeenCalled()
    expect(mockApplyWorkflowState).not.toHaveBeenCalled()
    expect(mockApplyWorkflowPatchInSocketServer).not.toHaveBeenCalled()
  })

  it('returns workflow variables through read_workflow', async () => {
    const result = await readWorkflowServerTool.execute(
      { entityId: 'wf-1' },
      { userId: 'user-1', accessLevel: 'limited' }
    )

    expect(result.workflowVariableDocumentFormat).toBe(WORKFLOW_VARIABLE_DOCUMENT_FORMAT)
    expect(JSON.parse(result.workflowVariableDocument)).toEqual({
      variables: [{ variableId: 'var-1', name: 'riskLimit', type: 'number', value: 10 }],
    })
  })

  it('prepares a document-diff review while preserving existing variable ids', async () => {
    const result = await editWorkflowVariableServerTool.execute(
      {
        entityId: 'wf-1',
        documentFormat: WORKFLOW_VARIABLE_DOCUMENT_FORMAT,
        entityDocument: JSON.stringify({
          variables: [
            { variableId: 'var-1', name: 'riskLimit', type: 'number', value: 25 },
            { variableId: 'var-2', name: 'enabled', type: 'boolean', value: true },
          ],
        }),
      },
      { userId: 'user-1', accessLevel: 'limited' }
    )

    expect(result).toMatchObject({
      requiresReview: true,
      success: true,
      entityKind: 'workflow',
      entityId: 'wf-1',
      entityName: 'Strategy Workflow',
      workspaceId: 'workspace-1',
      documentFormat: WORKFLOW_VARIABLE_DOCUMENT_FORMAT,
      variables: {
        'var-1': {
          id: 'var-1',
          workflowId: 'wf-1',
          name: 'riskLimit',
          type: 'number',
          value: 25,
        },
        'var-2': {
          id: 'var-2',
          workflowId: 'wf-1',
          name: 'enabled',
          type: 'boolean',
          value: true,
        },
      },
    })
    expect(result.preview.documentDiff.before).toContain('riskLimit')
    expect(result.preview.documentDiff.after).toContain('enabled')
    expect(ToolResultSchemas.edit_workflow_variable.parse(result)).toEqual(result)
  })

  it('applies full-access workflow variable deletion without replaying workflow topology', async () => {
    const result = await editWorkflowVariableServerTool.execute(
      {
        entityId: 'wf-1',
        documentFormat: WORKFLOW_VARIABLE_DOCUMENT_FORMAT,
        entityDocument: JSON.stringify({ variables: [] }),
        removedVariableIds: ['var-1'],
      },
      { userId: 'user-1', accessLevel: 'full' }
    )

    expect(result.requiresReview).toBeUndefined()
    expect(result.preview).toBeUndefined()
    expect(result).toMatchObject({
      success: true,
      entityKind: 'workflow',
      entityId: 'wf-1',
      entityName: 'Strategy Workflow',
      workspaceId: 'workspace-1',
      documentFormat: WORKFLOW_VARIABLE_DOCUMENT_FORMAT,
    })
    expect(result.variables).toEqual({})
    expect(ToolResultSchemas.edit_workflow_variable.parse(result)).toEqual(result)
    expect(mockApplyWorkflowPatchInSocketServer).toHaveBeenCalledWith('wf-1', 'user-1', {
      variables: {},
    })
    expect(mockApplyWorkflowState).not.toHaveBeenCalled()
  })

  it('sends the saved approval base with the variable-only patch', async () => {
    const args = {
      entityId: 'wf-1',
      entityDocument: JSON.stringify({ variables: [] }),
      removedVariableIds: ['var-1'],
    }
    const { reviewBaseStateHash } = await editWorkflowVariableServerTool.execute(args, {
      userId: 'user-1',
      accessLevel: 'limited',
    })
    expect(reviewBaseStateHash).toMatch(/^[a-f0-9]{64}$/)
    await editWorkflowVariableServerTool.execute(args, {
      userId: 'user-1',
      accessLevel: 'full',
      acceptedReviewBaseStateHash: reviewBaseStateHash,
    })
    expect(mockApplyWorkflowPatchInSocketServer).toHaveBeenCalledExactlyOnceWith('wf-1', 'user-1', {
      variables: {},
      expectedReviewBaseStateHash: reviewBaseStateHash,
    })
  })

  it('rejects variable replacements without stable ids or removal intent', async () => {
    await expect(
      editWorkflowVariableServerTool.execute(
        {
          entityId: 'wf-1',
          documentFormat: WORKFLOW_VARIABLE_DOCUMENT_FORMAT,
          entityDocument: JSON.stringify({
            variables: [
              { variableId: 'var-replacement', name: 'riskLimit', type: 'number', value: 25 },
            ],
          }),
        },
        { userId: 'user-1', accessLevel: 'full' }
      )
    ).rejects.toThrow(
      'Existing variable ids omitted from edit_workflow_variable entityDocument without removedVariableIds: var-1'
    )

    await expect(
      editWorkflowVariableServerTool.execute(
        {
          entityId: 'wf-1',
          documentFormat: WORKFLOW_VARIABLE_DOCUMENT_FORMAT,
          entityDocument: JSON.stringify({
            variables: [{ name: 'riskLimit', type: 'number', value: 25 }],
          }),
        },
        { userId: 'user-1', accessLevel: 'full' }
      )
    ).rejects.toThrow()

    expect(mockApplyWorkflowPatchInSocketServer).not.toHaveBeenCalled()
    expect(mockApplyWorkflowState).not.toHaveBeenCalled()
  })
})
