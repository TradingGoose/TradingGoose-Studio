/**
 * @vitest-environment node
 */

import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockGetSession,
  mockOffset,
  mockLimit,
  mockOrderBy,
  mockWhere,
  mockInnerJoin,
  mockLeftJoin,
  mockFrom,
  mockSelect,
} = vi.hoisted(() => {
  const mockGetSession = vi.fn()
  const chain: Record<string, any> = {}
  const mockOffset = vi.fn()
  const mockLimit = vi.fn(() => chain)
  const mockOrderBy = vi.fn(() => chain)
  const mockWhere = vi.fn(() => chain)
  const mockInnerJoin = vi.fn(() => chain)
  const mockLeftJoin = vi.fn(() => chain)
  const mockFrom = vi.fn(() => chain)
  Object.assign(chain, {
    innerJoin: mockInnerJoin,
    leftJoin: mockLeftJoin,
    where: mockWhere,
    orderBy: mockOrderBy,
    limit: mockLimit,
    offset: mockOffset,
  })
  const mockSelect = vi.fn(() => ({
    from: mockFrom,
  }))

  return {
    mockGetSession,
    mockOffset,
    mockLimit,
    mockOrderBy,
    mockWhere,
    mockInnerJoin,
    mockLeftJoin,
    mockFrom,
    mockSelect,
  }
})

vi.mock('@tradinggoose/db', () => ({
  db: {
    select: mockSelect,
  },
}))

vi.mock('@tradinggoose/db/schema', () => ({
  member: { role: 'member.role', organizationId: 'member.organizationId', userId: 'member.userId' },
  permissions: {
    permissionType: 'permissions.permissionType',
    entityType: 'permissions.entityType',
    entityId: 'permissions.entityId',
    userId: 'permissions.userId',
  },
  workflow: {
    id: 'workflow.id',
    workspaceId: 'workflow.workspaceId',
    name: 'workflow.name',
    description: 'workflow.description',
    color: 'workflow.color',
    folderId: 'workflow.folderId',
    userId: 'workflow.userId',
    createdAt: 'workflow.createdAt',
    updatedAt: 'workflow.updatedAt',
  },
  workflowExecutionLogs: {
    id: 'workflowExecutionLogs.id',
    workflowId: 'workflowExecutionLogs.workflowId',
    workspaceId: 'workflowExecutionLogs.workspaceId',
    executionId: 'workflowExecutionLogs.executionId',
    level: 'workflowExecutionLogs.level',
    trigger: 'workflowExecutionLogs.trigger',
    startedAt: 'workflowExecutionLogs.startedAt',
    endedAt: 'workflowExecutionLogs.endedAt',
    totalDurationMs: 'workflowExecutionLogs.totalDurationMs',
    executionData: 'workflowExecutionLogs.executionData',
    cost: 'workflowExecutionLogs.cost',
    files: 'workflowExecutionLogs.files',
    createdAt: 'workflowExecutionLogs.createdAt',
    workflowSummary: 'workflowExecutionLogs.workflowSummary',
  },
  workflowFolder: {
    id: 'workflowFolder.id',
    name: 'workflowFolder.name',
  },
  workspace: {
    id: 'workspace.id',
    ownerId: 'workspace.ownerId',
    billingOwnerType: 'workspace.billingOwnerType',
    billingOwnerOrganizationId: 'workspace.billingOwnerOrganizationId',
  },
}))

vi.mock('drizzle-orm', () => ({
  isNotNull: vi.fn((value) => ({ type: 'isNotNull', value })),
  and: vi.fn((...conditions: unknown[]) => ({ conditions, type: 'and' })),
  desc: vi.fn((value: unknown) => ({ type: 'desc', value })),
  eq: vi.fn((field: unknown, value: unknown) => ({ field, type: 'eq', value })),
  gte: vi.fn((field: unknown, value: unknown) => ({
    field,
    type: 'gte',
    value,
  })),
  inArray: vi.fn((field: unknown, value: unknown) => ({
    field,
    type: 'inArray',
    value,
  })),
  lte: vi.fn((field: unknown, value: unknown) => ({
    field,
    type: 'lte',
    value,
  })),
  or: vi.fn((...conditions: unknown[]) => ({ conditions, type: 'or' })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings,
    values,
    type: 'sql',
  })),
}))

vi.mock('@/lib/auth', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}))

const buildRow = ({
  id,
  folderName,
  workflowName,
  startedAt = new Date('2026-04-23T00:00:00.000Z'),
}: {
  id: string
  folderName: string
  workflowName: string
  startedAt?: Date
}) => ({
  id,
  workflowId: 'workflow-1',
  executionId: `exec-${id}`,
  level: 'info',
  trigger: 'manual',
  startedAt,
  endedAt: new Date('2026-04-23T00:05:00.000Z'),
  totalDurationMs: 300000,
  executionData: {
    trigger: {
      data: {
        monitor: {
          id: `monitor-${id}`,
          providerId: 'alpaca',
          interval: '1m',
          indicatorId: 'rsi',
          listing: { listing_type: 'default', listing_id: 'AAPL' },
        },
      },
    },
  },
  cost: null,
  files: null,
  createdAt: new Date('2026-04-23T00:00:00.000Z'),
  workflowName,
  workflowDescription: null,
  workflowColor: '#3972F6',
  workflowFolderId: `folder-${id}`,
  workflowFolderName: folderName,
  workflowUserId: 'user-1',
  workflowWorkspaceId: 'workspace-1',
  workflowCreatedAt: new Date('2026-04-22T00:00:00.000Z'),
  workflowUpdatedAt: new Date('2026-04-23T00:00:00.000Z'),
})

const collectConditions = (value: unknown): Array<Record<string, any>> => {
  if (!value || typeof value !== 'object') {
    return []
  }

  const condition = value as Record<string, any>
  const nested =
    (condition.type === 'and' || condition.type === 'or') && Array.isArray(condition.conditions)
      ? condition.conditions.flatMap((entry: unknown) => collectConditions(entry))
      : []

  return [condition, ...nested]
}

const expectLogAnchoredWorkflowFolderJoin = () => {
  const fromCall = mockFrom.mock.calls.at(-1) as [unknown] | undefined
  const leftJoinCalls = mockLeftJoin.mock.calls as unknown as Array<[unknown, unknown]>

  expect(fromCall?.[0]).toMatchObject({
    id: 'workflowExecutionLogs.id',
  })
  expect(leftJoinCalls[0]?.[0]).toMatchObject({
    id: 'workflow.id',
  })
  expect(leftJoinCalls[1]?.[0]).toMatchObject({
    id: 'workflowFolder.id',
  })
  expect(mockLeftJoin.mock.invocationCallOrder[0]).toBeLessThan(
    mockLeftJoin.mock.invocationCallOrder[1]!
  )
  expect(mockLeftJoin.mock.invocationCallOrder[1]).toBeLessThan(
    mockInnerJoin.mock.invocationCallOrder[0]!
  )
  expect(mockInnerJoin).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'workspace.id',
      ownerId: 'workspace.ownerId',
      billingOwnerType: 'workspace.billingOwnerType',
      billingOwnerOrganizationId: 'workspace.billingOwnerOrganizationId',
    }),
    {
      field: 'workspace.id',
      type: 'eq',
      value: 'workflowExecutionLogs.workspaceId',
    }
  )
}

describe('logs export route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSession.mockResolvedValue({ user: { id: 'user-1' } })
    mockOffset.mockResolvedValue([
      buildRow({
        id: 'log-1',
        folderName: 'Alpha Desk',
        workflowName: 'Workflow Alpha',
      }),
      buildRow({
        id: 'log-2',
        folderName: 'Beta Desk',
        workflowName: 'Workflow Beta',
      }),
    ])
  })

  it('rejects unauthorized access', async () => {
    mockGetSession.mockResolvedValue(null)
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest('http://localhost/api/logs/export?workspaceId=workspace-1')
    )

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })

  it('exports only logs that match the requested folder name', async () => {
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest('http://localhost/api/logs/export?workspaceId=workspace-1&folderName=Alpha')
    )

    expect(response.status).toBe(200)
    expectLogAnchoredWorkflowFolderJoin()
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
    mockOffset.mockResolvedValue(
      costs.map((cost, index) => ({
        ...buildRow({ id: `cost-${index}`, folderName: 'Desk', workflowName: 'Workflow' }),
        cost,
      }))
    )
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest('http://localhost/api/logs/export?workspaceId=workspace-1')
    )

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
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        'http://localhost/api/logs/export?workspaceId=workspace-1&level=all&triggers=all'
      )
    )

    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('Workflow Alpha')
    expect(body).toContain('Workflow Beta')
  })

  it('returns 400 when export listing filter arrays contain malformed entries', async () => {
    const invalidListings = encodeURIComponent(JSON.stringify([{ listing_type: 'default' }]))

    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        `http://localhost/api/logs/export?workspaceId=workspace-1&excludeListings=${invalidListings}`
      )
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Invalid listing filter' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('exports logs in bounded pages', async () => {
    const firstPage = Array.from({ length: 1000 }, (_, index) =>
      buildRow({
        id: `log-${index + 1}`,
        folderName: 'Alpha Desk',
        workflowName: `Workflow ${index + 1}`,
      })
    )
    mockOffset.mockResolvedValueOnce(firstPage).mockResolvedValueOnce([
      buildRow({
        id: 'log-1001',
        folderName: 'Beta Desk',
        workflowName: 'Workflow 1001',
      }),
    ])

    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest('http://localhost/api/logs/export?workspaceId=workspace-1')
    )

    expect(response.status).toBe(200)
    const body = await response.text()

    expect(mockLimit).toHaveBeenNthCalledWith(1, 1000)
    expect(mockLimit).toHaveBeenNthCalledWith(2, 1000)
    expect(mockOffset).toHaveBeenNthCalledWith(1, 0)
    expect(mockOffset).toHaveBeenNthCalledWith(2, 1000)
    expect(mockOffset).toHaveBeenCalledTimes(2)
    expect(body).toContain('Workflow 1')
    expect(body).toContain('Workflow 1001')
  })

  it('treats text-mode workflow and folder filters as OR lists during export', async () => {
    mockOffset.mockResolvedValue([
      buildRow({
        id: 'log-1',
        folderName: 'North, South',
        workflowName: 'Alpha, Inc.',
      }),
    ])
    const workflowName = encodeURIComponent('"Alpha, Inc.",Missing Workflow')
    const folderName = encodeURIComponent('Missing Desk,"North, South"')

    const { GET } = await import('./route')
    const workflowResponse = await GET(
      new NextRequest(
        `http://localhost/api/logs/export?workspaceId=workspace-1&workflowName=${workflowName}`
      )
    )
    const folderResponse = await GET(
      new NextRequest(
        `http://localhost/api/logs/export?workspaceId=workspace-1&folderName=${folderName}`
      )
    )

    expect(workflowResponse.status).toBe(200)
    expect(await workflowResponse.text()).toContain('Alpha, Inc.')
    expect(await folderResponse.text()).toContain('Alpha, Inc.')
  })

  it('uses stored workflow summary fields for deleted workflow export filters', async () => {
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        'http://localhost/api/logs/export?workspaceId=workspace-1&workflowIds=deleted-workflow-1&folderIds=folder-1'
      )
    )

    expect(response.status).toBe(200)
    const whereCall = mockWhere.mock.calls.at(-1) as [unknown] | undefined
    const conditions = collectConditions(whereCall?.[0])

    expect(
      conditions.some(
        (condition) =>
          condition.type === 'inArray' &&
          condition.field === 'workflowExecutionLogs.workflowId' &&
          condition.value.includes('deleted-workflow-1')
      )
    ).toBe(true)
    expect(
      conditions.some(
        (condition) =>
          condition.type === 'inArray' &&
          condition.field?.type === 'sql' &&
          condition.field.strings?.join('').includes("->>'id'") &&
          condition.value.includes('deleted-workflow-1')
      )
    ).toBe(true)
    expect(
      conditions.some(
        (condition) =>
          condition.type === 'inArray' &&
          condition.field?.type === 'sql' &&
          condition.field.strings?.join('').includes('COALESCE(') &&
          condition.value.includes('folder-1')
      )
    ).toBe(true)
  })

  it('exports only logs that survive folder exclusions', async () => {
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        'http://localhost/api/logs/export?workspaceId=workspace-1&excludeFolderName=Alpha'
      )
    )

    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('Workflow Beta')
    expect(body).not.toContain('Workflow Alpha')
  })

  it('respects explicit start-date windows during export', async () => {
    mockOffset.mockResolvedValue([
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

    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        'http://localhost/api/logs/export?workspaceId=workspace-1&startDate=2026-04-22T00:00:00.000Z'
      )
    )

    expect(response.status).toBe(200)
    const whereCall = mockWhere.mock.calls.at(-1) as [unknown] | undefined
    expect(collectConditions(whereCall?.[0])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'gte',
          field: 'workflowExecutionLogs.startedAt',
          value: new Date('2026-04-22T00:00:00.000Z'),
        }),
      ])
    )
  })

  it('requires a numeric present total when filtering for zero cost', async () => {
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        'http://localhost/api/logs/export?workspaceId=workspace-1&costMin=0&costMax=0'
      )
    )
    expect(response.status).toBe(200)
    const whereCall = mockWhere.mock.calls.at(-1) as [unknown] | undefined
    const serialized = JSON.stringify(whereCall?.[0])
    expect(serialized).toContain('CASE WHEN jsonb_typeof(')
    expect(serialized).toContain(" = 'number' THEN (")
    expect(serialized).toContain('::double precision END')
    expect(serialized).not.toContain('::double precision, 0)')
  })

  it('pushes range-bound export qualifiers into the SQL condition tree', async () => {
    const { GET } = await import('./route')
    const response = await GET(
      new NextRequest(
        'http://localhost/api/logs/export?workspaceId=workspace-1&startedAtTo=2026-04-24T00:00:00.000Z&endedAtFrom=2026-04-20T00:00:00.000Z&durationMaxMs=5000&costMin=0.25&costMinExclusive=true'
      )
    )

    expect(response.status).toBe(200)

    const whereCall = mockWhere.mock.calls.at(-1) as [unknown] | undefined
    const conditions = collectConditions(whereCall?.[0])

    expect(
      conditions.some(
        (condition) =>
          condition.type === 'lte' &&
          condition.field === 'workflowExecutionLogs.startedAt' &&
          condition.value instanceof Date &&
          condition.value.toISOString() === '2026-04-24T00:00:00.000Z'
      )
    ).toBe(true)

    expect(
      conditions.some(
        (condition) =>
          condition.type === 'gte' &&
          condition.field === 'workflowExecutionLogs.endedAt' &&
          condition.value instanceof Date &&
          condition.value.toISOString() === '2026-04-20T00:00:00.000Z'
      )
    ).toBe(true)

    expect(
      conditions.some(
        (condition) =>
          condition.type === 'lte' &&
          condition.field === 'workflowExecutionLogs.totalDurationMs' &&
          condition.value === 5000
      )
    ).toBe(true)

    expect(
      conditions.some(
        (condition) =>
          condition.type === 'sql' &&
          condition.values?.includes(0.25) &&
          condition.strings?.join('').includes('>')
      )
    ).toBe(true)
  })
})
