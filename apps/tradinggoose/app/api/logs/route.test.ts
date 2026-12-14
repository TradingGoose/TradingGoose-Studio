import { NextRequest } from 'next/server'
import { describe, expect, it } from 'vitest'
import {
  buildRow,
  expectStoredFilters,
  expectWorkspaceJoin,
  logRequest,
  query,
  whereSql,
} from '@/app/api/__test-utils__/log-query'
import { GET } from './route'

const list = logRequest(GET, '')
describe('logs route', () => {
  it('rejects unauthorized access', async () => {
    query.session.mockResolvedValue(null)
    const response = await list()

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })

  it.each([
    ['missing workspaceId', 'http://localhost/api/logs'],
    ['invalid details', 'http://localhost/api/logs?workspaceId=workspace-1&details=summary'],
    ['invalid limit', 'http://localhost/api/logs?workspaceId=workspace-1&limit=0'],
  ])('returns 400 for invalid query params: %s', async (_label, url) => {
    const response = await GET(new NextRequest(url))

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid parameters')
    expect(body.details.length).toBeGreaterThan(0)
    expect(query.select).not.toHaveBeenCalled()
  })

  it('uses SQL pagination and omits heavy fields for basic list requests', async () => {
    const response = await list('limit=25&offset=50')

    expect(response.status).toBe(200)
    expectWorkspaceJoin(true, 0)
    expectWorkspaceJoin(true, 1)
    expect(query.limit).toHaveBeenCalledWith(25)
    expect(query.offset).toHaveBeenCalledWith(50)

    const listSelect = query.select.mock.lastCall![0]
    expect(listSelect).not.toHaveProperty('outcome')
    expect(listSelect).not.toHaveProperty('executionData')
    expect(listSelect).not.toHaveProperty('files')

    const body = await response.json()
    expect(body.total).toBe(2)
    expect(body.data[0]?.executionData).toBeUndefined()
    expect(body.data[0]?.files).toBeUndefined()
  })

  it('derives SQL outcome only from canonical completion state and level', async () => {
    const response = await list('outcomes=success')

    expect(response.status).toBe(200)
    expect(whereSql()).toContain(
      `CASE WHEN "workflow_execution_logs"."ended_at" IS NULL THEN 'running' WHEN "workflow_execution_logs"."level" = 'error' THEN 'error' ELSE 'success' END in ("success")`
    )
  })

  it('returns 400 when listing filter arrays contain malformed entries', async () => {
    const invalidListings = encodeURIComponent(JSON.stringify([{ listing_type: 'default' }]))

    const response = await list(`listings=${invalidListings}`)

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid listing filter' })
    expect(query.select).not.toHaveBeenCalled()
  })

  it('ignores all sentinel values for log level filters', async () => {
    const response = await list('level=all')

    expect(response.status).toBe(200)
    expect(whereSql()).not.toContain('"level" in ("all")')
  })

  it('applies concrete log level filters', async () => {
    const response = await list('level=error')

    expect(response.status).toBe(200)
    expect(whereSql()).toContain('"level" in ("error")')
  })

  it('keeps quoted comma-containing folder names as one text filter value', async () => {
    const folderName = encodeURIComponent('"Alpha, Inc."')

    const response = await list(`folderName=${folderName}`)

    expect(response.status).toBe(200)
    expect(whereSql()).toContain('ILIKE "%Alpha, Inc.%"')
    expect(whereSql()).not.toMatch(/%Alpha%|%Inc\.%/)
  })

  it('uses stored workflow summary fields for deleted workflow filters', async () => {
    const response = await list('workflowIds=deleted-workflow-1&folderIds=folder-1')

    expect(response.status).toBe(200)
    expectStoredFilters()
  })

  it('excludes logs by folder name', async () => {
    const response = await list('excludeFolderName=Alpha')

    expect(response.status).toBe(200)
    expect(whereSql()).toContain('NOT ILIKE "%Alpha%"')
  })

  it('filters basic-detail responses by monitor fields without selecting execution data', async () => {
    const response = await list('details=basic&providerId=alpaca')

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.data[0]?.executionData).toBeUndefined()

    expect(whereSql()).toMatch(/->>'providerId'.*in \("alpaca"\)/)
  })

  it('filters asset types by the canonical monitor snapshot field', async () => {
    const response = await list('assetTypes=stock')

    expect(response.status).toBe(200)
    expect(whereSql()).toMatch(/->>'assetType'.*in \("stock"\)/)
    expect(whereSql()).not.toContain("->>'listing_type'")
  })

  it('serializes full-detail responses without createdAt and synthesizes trace spans', async () => {
    const response = await list('details=full&providerId=alpaca')

    expect(response.status).toBe(200)
    const body = await response.json()
    const listSelect = query.select.mock.lastCall![0]
    expect(listSelect).toHaveProperty('executionData')
    expect(listSelect).toHaveProperty('files')

    expect(body.data[0]).toEqual(
      expect.objectContaining({
        id: 'log-1',
        createdAt: '2026-04-23T00:00:00.000Z',
        recordCreatedAt: '2026-04-23T00:00:00.000Z',
        durationMs: 300000,
        executionData: expect.objectContaining({
          traceSpans: [
            expect.objectContaining({
              id: 'block-execution-log-1',
              blockId: 'block-log-1',
              name: 'Block log-1',
            }),
          ],
        }),
      })
    )
  })

  it('fails instead of falling back to createdAt when startedAt is missing', async () => {
    query.offset.mockResolvedValue([
      buildRow({
        id: 'log-1',
        folderName: 'Alpha Desk',
        workflowName: 'Workflow Alpha',
        startedAt: null,
      }),
    ])

    const response = await list()

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Workflow log log-1 is missing startedAt',
    })
  })

  it('pushes range-bound qualifiers into the SQL condition tree', async () => {
    const response = await list(
      'startedAtFrom=2026-04-20T00:00:00.000Z&startedAtFromExclusive=true&endedAtTo=2026-04-24T00:00:00.000Z&durationMinMs=1000&costMax=1.5'
    )

    expect(response.status).toBe(200)

    const sql = whereSql()
    expect(sql).toContain('"started_at" > "2026-04-20T00:00:00.000Z"')
    expect(sql).toContain('"ended_at" <= "2026-04-24T00:00:00.000Z"')
    expect(sql).toContain('"total_duration_ms" >= 1000')
    expect(sql).toContain('END <= 1.5')
  })
})
