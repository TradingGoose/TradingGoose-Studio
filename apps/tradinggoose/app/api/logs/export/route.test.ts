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

const list = logRequest(GET, '/export')
describe('logs export route', () => {
  it('rejects unauthorized access', async () => {
    query.session.mockResolvedValue(null)
    const response = await list()

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })

  it('exports only logs that match the requested folder name', async () => {
    const response = await list('folderName=Alpha')

    expect(response.status).toBe(200)
    expectWorkspaceJoin()
    const body = await response.text()
    expect(body).toContain('Workflow Alpha')
    expect(body).not.toContain('Workflow Beta')
  })

  it('exports available financial fields without obsolete native telemetry columns or fake missing totals', async () => {
    const costs = [
      {
        status: 'reported',
        total: 0.004,
        availableTotal: 0.004,
        unavailableComponents: 0,
        currency: 'USD',
      },
      {
        total: 0.002,
        availableTotal: 0.002,
        unavailableComponents: 0,
        currency: 'USD',
      },
      { status: 'partial', availableTotal: 0.002, unavailableComponents: 1 },
      {
        status: 'partial',
        availableTotal: 0.003,
        unavailableComponents: 2,
        currency: 'USD',
      },
      { status: 'unavailable', unavailableComponents: 1 },
      {
        status: 'reported',
        total: 0,
        availableTotal: 0,
        unavailableComponents: 0,
      },
      {
        status: 'partial',
        availableTotal: 0,
        unavailableComponents: 1,
      },
      null,
    ]
    query.offset.mockResolvedValue(
      costs.map((cost, index) => ({
        ...buildRow({ id: `cost-${index}`, folderName: 'Desk', workflowName: 'Workflow' }),
        cost,
      }))
    )
    const response = await list()

    expect(response.status).toBe(200)
    const [header, ...lines] = (await response.text()).trimEnd().split('\n')
    const columns = header.split(',')
    const costColumns = [
      'costTotal',
      'costStatus',
      'costAvailableTotal',
      'costUnavailableComponents',
      'costCurrency',
    ]
    expect(columns.filter((column) => column.startsWith('cost'))).toEqual(costColumns)
    expect(
      lines.map((line) => {
        const values = line.split(',')
        return costColumns.map((column) => values[columns.indexOf(column)])
      })
    ).toEqual([
      ['0.004', 'reported', '0.004', '0', 'USD'],
      ['0.002', 'reported', '0.002', '0', 'USD'],
      ['', 'partial', '0.002', '1', ''],
      ['', 'partial', '0.003', '2', 'USD'],
      ['', 'unavailable', '', '1', ''],
      ['0', 'reported', '0', '0', ''],
      ['', 'partial', '0', '1', ''],
      ['', '', '', '', ''],
    ])
  })

  it('ignores all sentinel values for export level and trigger filters', async () => {
    const response = await list('level=all&triggers=all')

    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('Workflow Alpha')
    expect(body).toContain('Workflow Beta')
  })

  it('returns 400 when export listing filter arrays contain malformed entries', async () => {
    const invalidListings = encodeURIComponent(JSON.stringify([{ listing_type: 'default' }]))

    const response = await list(`excludeListings=${invalidListings}`)

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid listing filter' })
    expect(query.select).not.toHaveBeenCalled()
  })

  it('exports logs in bounded pages', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, index) =>
      buildRow({
        id: `log-${index + 1}`,
        folderName: 'Alpha Desk',
        workflowName: `Workflow ${index + 1}`,
      })
    )
    query.offset.mockResolvedValueOnce(firstPage).mockResolvedValueOnce([
      buildRow({
        id: 'log-1001',
        folderName: 'Beta Desk',
        workflowName: 'Workflow 1001',
      }),
    ])

    const response = await list()

    expect(response.status).toBe(200)
    const body = await response.text()

    expect(query.limit).toHaveBeenNthCalledWith(1, 1000)
    expect(query.limit).toHaveBeenNthCalledWith(2, 1000)
    expect(query.offset).toHaveBeenNthCalledWith(1, 0)
    expect(query.offset).toHaveBeenNthCalledWith(2, 1000)
    expect(query.offset).toHaveBeenCalledTimes(2)
    expect(body).toContain('Workflow 1')
    expect(body).toContain('Workflow 1001')
  })

  it('treats text-mode workflow and folder filters as OR lists during export', async () => {
    query.offset.mockResolvedValue([
      buildRow({
        id: 'log-1',
        folderName: 'North, South',
        workflowName: 'Alpha, Inc.',
      }),
    ])
    const workflowName = encodeURIComponent('"Alpha, Inc.",Missing Workflow')
    const folderName = encodeURIComponent('Missing Desk,"North, South"')

    const workflowResponse = await list(`workflowName=${workflowName}`)
    const folderResponse = await list(`folderName=${folderName}`)

    expect(workflowResponse.status).toBe(200)
    expect(await workflowResponse.text()).toContain('Alpha, Inc.')
    expect(await folderResponse.text()).toContain('Alpha, Inc.')
  })

  it('uses stored workflow summary fields for deleted workflow export filters', async () => {
    const response = await list('workflowIds=deleted-workflow-1&folderIds=folder-1')

    expect(response.status).toBe(200)
    expectStoredFilters()
  })

  it('exports only logs that survive folder exclusions', async () => {
    const response = await list('excludeFolderName=Alpha')

    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('Workflow Beta')
    expect(body).not.toContain('Workflow Alpha')
  })

  it('respects explicit start-date windows during export', async () => {
    query.offset.mockResolvedValue([
      buildRow({
        id: 'log-1',
        folderName: 'Alpha Desk',
        workflowName: 'Workflow Alpha',
        startedAt: new Date('2026-04-23T00:00:00.000Z'),
      }),
      buildRow({
        id: 'log-2',
        folderName: 'Beta Desk',
        workflowName: 'Workflow Beta',
        startedAt: new Date('2026-04-20T00:00:00.000Z'),
      }),
    ])

    const response = await list('startDate=2026-04-22T00:00:00.000Z')

    expect(response.status).toBe(200)
    expect(whereSql()).toContain('"started_at" >= "2026-04-22T00:00:00.000Z"')
  })

  it('requires a numeric present total when filtering for zero cost', async () => {
    const response = await list('costMin=0&costMax=0')
    expect(response.status).toBe(200)
    const serialized = whereSql()
    expect(serialized).toContain('CASE WHEN jsonb_typeof(')
    expect(serialized).toContain(" = 'number' THEN (")
    expect(serialized).toContain('::double precision END')
    expect(serialized).not.toContain('::double precision, 0)')
  })

  it('pushes range-bound export qualifiers into the SQL condition tree', async () => {
    const response = await list(
      'startedAtTo=2026-04-24T00:00:00.000Z&endedAtFrom=2026-04-20T00:00:00.000Z&durationMaxMs=5000&costMin=0.25&costMinExclusive=true'
    )

    expect(response.status).toBe(200)

    const sql = whereSql()
    expect(sql).toContain('"started_at" <= "2026-04-24T00:00:00.000Z"')
    expect(sql).toContain('"ended_at" >= "2026-04-20T00:00:00.000Z"')
    expect(sql).toContain('"total_duration_ms" <= 5000')
    expect(sql).toContain('END > 0.25')
  })
})
