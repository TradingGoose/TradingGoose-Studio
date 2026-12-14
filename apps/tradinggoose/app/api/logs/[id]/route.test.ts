import { NextRequest } from 'next/server'
import { describe, expect, it } from 'vitest'
import { buildRow, expectWorkspaceJoin, query } from '@/app/api/__test-utils__/log-query'
import { GET } from './route'

function read(startedAt?: Date | null) {
  query.limit.mockResolvedValue([
    buildRow({ id: 'log-1', folderName: 'Alpha Desk', workflowName: 'Workflow Alpha', startedAt }),
  ])
  return GET(new NextRequest('http://localhost/api/logs/log-1'), {
    params: Promise.resolve({ id: 'log-1' }),
  })
}
describe('log detail route', () => {
  it('rejects unauthorized access', async () => {
    query.session.mockResolvedValue(null)
    const response = await read()

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })

  it('serializes canonical durationMs only', async () => {
    const response = await read()

    expect(response.status).toBe(200)
    expectWorkspaceJoin()
    const body = await response.json()

    expect(body).toEqual({
      data: expect.objectContaining({
        durationMs: 300000,
        executionData: expect.not.objectContaining({
          totalDuration: expect.anything(),
        }),
      }),
    })
    expect(body.data.createdAt).toBeUndefined()
    expect(body.data.executionData.traceSpans).toEqual([
      expect.objectContaining({
        id: 'block-execution-log-1',
        blockId: 'block-log-1',
        name: 'Block log-1',
      }),
    ])
  })

  it('rejects rows missing the canonical startedAt timestamp', async () => {
    const response = await read(null)

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Workflow log log-1 is missing startedAt',
    })
  })
})
