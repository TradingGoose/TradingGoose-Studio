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

  it('rejects requests without internal auth', async () => {
    f.auth.mockResolvedValueOnce({ success: false })
    expect(await request('POST', 401, workflow)).toMatchObject({
      success: false,
      error: 'Unauthorized',
    })
    expect(f.execute).not.toHaveBeenCalled()
  })

  it('accepts exactly one execution scope', async () => {
    await request('POST', 200, workspace)
    expect(f.workflow).not.toHaveBeenCalled()
    expect(f.execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...workspace,
        workflowId: undefined,
        userId: 'user-1',
        requestId: expect.any(String),
      })
    )
    const mixed = await request('POST', 400, { ...workflow, ...workspace })
    expect(mixed.error).toBe(
      'Function execution accepts either workflow or workspace context, not both'
    )
    expect(f.execute).toHaveBeenCalledOnce()
  })

  it('executes under workflow context and ignores an unsigned parent execution ID', async () => {
    expect(await request('POST', 200, { ...workflow, executionId: 'unsigned-parent' })).toEqual(
      success.body
    )
    expect(f.access).toHaveBeenCalledWith('workspace-1', 'user-1')
    expect(f.execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ...workflow,
        workspaceId: workspace.workspaceId,
        executionId: undefined,
        userId: 'user-1',
        requestId: expect.any(String),
      })
    )
  })

  it.each([
    [workflow, false],
    [workspace, true],
  ] as const)('denies execution without write access for %j', async (scope, hasAccess) => {
    f.access.mockResolvedValueOnce({ hasAccess, canWrite: false })
    expect(await request('POST', 403, scope)).toMatchObject({
      success: false,
      error: 'Access denied',
    })
    expect(f.execute).not.toHaveBeenCalled()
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

  it('recovers only known measured IDs without new execution and retains authenticated identity', async () => {
    f.access.mockResolvedValue({ canWrite: false })
    f.recover.mockResolvedValueOnce(success).mockResolvedValue(null)
    const measured = { ...workflow, requestId: 'measured' }
    expect(await request('POST', 200, { ...measured, userId: 'forged' })).toEqual(success.body)
    expect(f.recover).toHaveBeenCalledWith(
      expect.objectContaining({ ...measured, userId: 'user-1' })
    )
    await request('POST', 404, { ...workflow, requestId: 'unknown' })
    await request('POST', 400, { ...workflow, requestId: 1 })
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.access).not.toHaveBeenCalled()
    expect(f.workflow).not.toHaveBeenCalled()
    await request('POST', 403, workflow)
  })
})
