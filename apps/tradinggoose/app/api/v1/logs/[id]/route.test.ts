import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { expectWorkspaceJoin, query } from '@/app/api/__test-utils__/log-query'

vi.mock('@/app/api/v1/logs/filters', () => ({
  buildLogFilters: vi.fn(),
  getOrderBy: () => [],
}))

describe('v1 log detail route', () => {
  const row = {
    id: 'log-1',
    workflowId: null,
    executionId: 'execution-1',
    stateSnapshotId: 'snapshot-1',
    level: 'info',
    trigger: 'manual',
    startedAt: new Date('2026-04-23T00:00:00.000Z'),
    endedAt: null,
    totalDurationMs: null,
    executionData: {
      checkpoint: {
        revision: 2,
        encryptedSnapshot: 'secret-checkpoint-ciphertext',
        pausePoints: [{ id: 'internal-pause-point' }],
        activeJobId: null,
      },
      pause: { url: '/review/execution-1', revision: 2 },
      environment: { userId: 'user-1', variables: { TOKEN: 'internal-variable' } },
      finalOutput: { visible: 'output' },
      traceSpans: [],
    },
    cost: null,
    files: null,
    createdAt: new Date('2026-04-23T00:00:00.000Z'),
    workspaceId: 'workspace-1',
    workflowSummary: {
      id: 'deleted-workflow-1',
      name: 'Deleted workflow',
      workspaceId: 'workspace-1',
    },
    workflowName: null,
    workflowDescription: null,
    workflowColor: null,
    workflowFolderId: null,
    workflowUserId: null,
    workflowWorkspaceId: null,
    workflowCreatedAt: null,
    workflowUpdatedAt: null,
  }
  beforeEach(() => {
    query.limit.mockResolvedValue([row])
  })

  it('uses log workspace permission and persisted workflow summary for detached logs', async () => {
    const { GET } = await import('./route')

    const response = await GET(new NextRequest('http://localhost/api/v1/logs/log-1'), {
      params: Promise.resolve({ id: 'log-1' }),
    })

    expect(response.status).toBe(200)
    expectWorkspaceJoin(false)
    expect(await response.json()).toMatchObject({
      data: {
        workflowId: 'deleted-workflow-1',
        workflow: {
          id: 'deleted-workflow-1',
          name: 'Deleted workflow',
          workspaceId: 'workspace-1',
        },
      },
    })
  })

  it('never returns stored checkpoint secrets or private execution state', async () => {
    const { GET } = await import('./route')
    const response = await GET(new NextRequest('http://localhost/api/v1/logs/log-1'), {
      params: Promise.resolve({ id: 'log-1' }),
    })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data.executionData).toEqual({
      finalOutput: { visible: 'output' },
      traceSpans: [],
    })
    expect(JSON.stringify(body)).not.toMatch(
      /secret-checkpoint-ciphertext|internal-variable|internal-pause-point/
    )
    expect(body.data.executionData).not.toHaveProperty('checkpoint')
    expect(body.data.executionData).not.toHaveProperty('environment')
  })

  it.each([
    ['full', '', false],
    ['full', 'includeFinalOutput=false&includeTraceSpans=false', false],
    ['full', 'includeFinalOutput=true', true],
    ['full', 'includeTraceSpans=true', true],
    ['basic', 'includeFinalOutput=true&includeTraceSpans=true', false],
  ])('keeps list error details gated for %s/%s', async (details, flags, visible) => {
    query.limit.mockResolvedValueOnce([
      {
        ...row,
        level: 'error',
        executionData: { ...row.executionData, errorMessage: 'Private failure details' },
      },
    ])
    const { GET } = await import('../route')
    const response = await GET(
      new NextRequest(
        `http://localhost/api/v1/logs?workspaceId=workspace-1&details=${details}&${flags}`
      )
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data[0].level).toBe('error')
    expect(body.data[0].errorMessage).toBe(visible ? 'Private failure details' : undefined)
    if (!visible) {
      expect(body.data[0]).not.toHaveProperty('finalOutput')
      expect(body.data[0]).not.toHaveProperty('traceSpans')
    }
    expect(JSON.stringify(body)).not.toMatch(/secret-checkpoint-ciphertext|internal-variable/)
  })

  it.each(['includeFinalOutput', 'includeTraceSpans'])(
    'rejects noncanonical boolean %s',
    async (flag) => {
      const { GET } = await import('../route')
      const response = await GET(
        new NextRequest(`http://localhost/api/v1/logs?workspaceId=workspace-1&${flag}=yes`)
      )
      expect(response.status).toBe(400)
      expect(query.select).not.toHaveBeenCalled()
    }
  )
})
