import { NextRequest } from 'next/server'
import { describe, expect, it } from 'vitest'
import { expectWorkspaceJoin, query, whereSql } from '@/app/api/__test-utils__/log-query'

describe('v1 execution route', () => {
  it('uses detached log workspace permission and scopes snapshot lookup to the log workspace', async () => {
    query.limit.mockResolvedValueOnce([
      {
        log: {
          workflowId: null,
          workflowSummary: { id: 'deleted-workflow-1' },
          workspaceId: 'workspace-1',
          stateSnapshotId: 'snapshot-1',
          trigger: 'manual',
          startedAt: new Date('2026-04-23T00:00:00.000Z'),
          endedAt: null,
          totalDurationMs: null,
          cost: null,
        },
        workflow: null,
      },
    ])
    query.limit.mockResolvedValueOnce([{ stateData: { blocks: {} } }])
    const { GET } = await import('./route')

    const response = await GET(new NextRequest('http://localhost/api/v1/logs/executions/exec-1'), {
      params: Promise.resolve({ executionId: 'exec-1' }),
    })

    expect(response.status).toBe(200)
    expectWorkspaceJoin(false)
    expect(whereSql()).toContain('"workflow_execution_snapshots"."workspace_id" = "workspace-1"')
    expect(await response.json()).toMatchObject({
      workflowId: 'deleted-workflow-1',
      workflowState: { blocks: {} },
    })
  })
})
