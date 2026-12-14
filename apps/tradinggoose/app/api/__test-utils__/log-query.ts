import {
  permissions,
  workflow,
  workflowExecutionLogs,
  workflowFolder,
  workspace,
} from '@tradinggoose/db/schema'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, expect, vi } from 'vitest'

const query = vi.hoisted(() => ({
  session: vi.fn(),
  select: vi.fn().mockReturnThis(),
  from: vi.fn().mockReturnThis(),
  innerJoin: vi.fn().mockReturnThis(),
  leftJoin: vi.fn().mockReturnThis(),
  where: vi.fn().mockReturnThis(),
  orderBy: vi.fn().mockReturnThis(),
  limit: vi.fn().mockReturnThis(),
  offset: vi.fn(),
  then: (resolve: (rows: { total: number }[]) => unknown) => resolve([{ total: 2 }]),
}))
vi.mock('@tradinggoose/db', () => ({ db: query }))
vi.mock('@/lib/auth', () => ({ getSession: query.session }))
vi.mock('@/app/api/v1/logs/meta', () => ({
  createApiResponse: (body: unknown) => ({ body, headers: {} }),
  getUserLimits: async () => ({}),
}))
vi.mock('@/app/api/v1/middleware', () => ({
  checkRateLimit: async () => ({ allowed: true, userId: 'user-1' }),
}))
export { query }

export const buildRow = ({
  id,
  folderName,
  workflowName,
  providerId = 'alpaca',
  startedAt = new Date('2026-04-23T00:00:00.000Z'),
}: {
  id: string
  folderName: string
  workflowName: string
  providerId?: string
  startedAt?: Date | null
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
    traceSpans: [
      {
        id: `block-execution-${id}`,
        blockId: `block-${id}`,
        name: `Block ${id}`,
        type: 'http',
        startTime: '2026-04-23T00:00:00.000Z',
        endTime: '2026-04-23T00:05:00.000Z',
        duration: 300000,
        status: 'success',
        input: { symbol: 'AAPL' },
        output: { rows: 42 },
      },
    ],
    trigger: {
      data: {
        monitor: {
          id: `monitor-${id}`,
          providerId,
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

beforeEach(() => {
  vi.clearAllMocks()
  query.session.mockResolvedValue({ user: { id: 'user-1' } })
  query.limit.mockReturnThis()
  query.offset.mockResolvedValue([
    buildRow({ id: 'log-1', folderName: 'Alpha Desk', workflowName: 'Workflow Alpha' }),
    buildRow({ id: 'log-2', folderName: 'Beta Desk', workflowName: 'Workflow Beta' }),
  ])
})

const dialect = new PgDialect()
export function whereSql(condition = query.where.mock.lastCall![0]) {
  const { sql, params } = dialect.sqlToQuery(condition)
  return sql
    .replace(/\$(\d+)/g, (_, index) => JSON.stringify(params[Number(index) - 1]))
    .replace(/\s+/g, ' ')
}

export function expectWorkspaceJoin(withFolder = true, index = 0) {
  const first = index * (withFolder ? 3 : 2)
  const last = withFolder ? first + 1 : first
  expect(query.from.mock.calls[index][0]).toBe(workflowExecutionLogs)
  expect(query.leftJoin.mock.calls[first][0]).toBe(workflow)
  if (withFolder) expect(query.leftJoin.mock.calls[last][0]).toBe(workflowFolder)
  expect(query.leftJoin.mock.invocationCallOrder[last]).toBeLessThan(
    query.innerJoin.mock.invocationCallOrder[index]
  )
  const [permissionTable, permission] = query.leftJoin.mock.calls[last + 1]
  expect(permissionTable).toBe(permissions)
  expect(dialect.sqlToQuery(permission).sql).toContain(
    '"permissions"."entity_id" = "workflow_execution_logs"."workspace_id"'
  )
  const filter = whereSql(query.where.mock.calls[index][0])
  expect(filter).toContain('else "permissions"."permission_type" end is not null')
  expect(filter.replace(/case .*? end/gi, '')).not.toContain('"workspace"."owner_id"')
  const [table, join] = query.innerJoin.mock.calls[index]
  expect(table).toBe(workspace)
  expect(dialect.sqlToQuery(join).sql).toBe(
    '"workspace"."id" = "workflow_execution_logs"."workspace_id"'
  )
}

export function expectStoredFilters() {
  const sql = whereSql()
  expect(sql).toContain('"workflow_id" in ("deleted-workflow-1")')
  expect(sql).toMatch(/->>'id'.*in \("deleted-workflow-1"\)/)
  expect(sql).toMatch(/COALESCE\(.*in \("folder-1"\)/)
}

export const logRequest =
  (get: (request: NextRequest) => Promise<Response>, path: string) =>
  (filter = '') =>
    get(new NextRequest(`http://localhost/api/logs${path}?workspaceId=workspace-1&${filter}`))
