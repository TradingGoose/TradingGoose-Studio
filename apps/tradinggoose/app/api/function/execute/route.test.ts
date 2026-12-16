/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { jsonRoute } from '@/app/api/__test-utils__/utils'
import { POST } from './route'

const f = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  execute: vi.fn(),
  recover: vi.fn(),
  workflow: vi.fn(),
}))
vi.mock('@/lib/auth/hybrid', () => ({ checkInternalAuth: f.auth }))
vi.mock('@/lib/permissions/utils', () => ({ checkWorkspaceAccess: f.access }))
vi.mock('@/lib/function/execution', () => ({
  executeFunctionRequest: f.execute,
  recoverFunctionRequest: f.recover,
}))
vi.mock('@/lib/workflows/utils', () => ({ readWorkflowById: f.workflow }))

describe('Function Execute API Route', () => {
  const request = jsonRoute({ POST }, {})
  const workflow = { code: 'return "ok"', workflowId: 'workflow-1' }
  const workspace = { code: workflow.code, workspaceId: 'workspace-1' }
  const success = {
    statusCode: 200,
    body: { success: true, output: { result: 'ok', stdout: 'stdout', executionTime: 2400 } },
  }
  beforeEach(() => {
    vi.resetAllMocks()
    f.auth.mockResolvedValue({ success: true, userId: 'user-1' })
    f.access.mockResolvedValue({ hasAccess: true, canWrite: true })
    f.workflow.mockResolvedValue({ id: workflow.workflowId, workspaceId: workspace.workspaceId })
    f.execute.mockResolvedValue(success)
  })

  it.each([workspace, workflow])(
    'executes %j with authenticated scope and no unsigned parent',
    async (scope) => {
      const workflowId = 'workflowId' in scope ? scope.workflowId : undefined
      const body = { ...scope, executionId: 'unsigned-parent' }
      expect(await request('POST', 200, body)).toEqual(success.body)
      expect(f.workflow).toHaveBeenCalledTimes(workflowId ? 1 : 0)
      expect(f.access).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId, 'user-1')
      expect(f.execute).toHaveBeenCalledExactlyOnceWith({
        ...workspace,
        workflowId,
        executionId: undefined,
        userId: 'user-1',
        requestId: expect.any(String),
      })
    }
  )

  it.each([
    [401, workflow, 'Unauthorized'],
    [
      400,
      { ...workflow, ...workspace },
      'Function execution accepts either workflow or workspace context, not both',
    ],
    [400, { ...workflow, requestId: 1 }, 'Invalid Function request ID'],
    [403, workflow, 'Access denied'],
    [403, workspace, 'Access denied'],
  ] as const)('rejects %i for %j before execution or recovery', async (status, body, error) => {
    if (status === 401) f.auth.mockResolvedValueOnce({ success: false })
    f.access.mockResolvedValueOnce({ hasAccess: body === workspace, canWrite: false })
    expect(await request('POST', status, body)).toMatchObject({ success: false, error })
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.recover).not.toHaveBeenCalled()
  })

  it.each([
    [402, 'Usage limit exceeded', '', 10],
    [500, 'Boom', 'failure stdout', 500],
  ] as const)(
    'forwards execution service failures (%i)',
    async (statusCode, error, stdout, executionTime) => {
      const body = { success: false, error, output: { result: null, stdout, executionTime } }
      f.execute.mockResolvedValueOnce({ statusCode, body })
      expect(await request('POST', statusCode, workflow)).toEqual(body)
      expect(f.execute).toHaveBeenCalledOnce()
    }
  )
})
