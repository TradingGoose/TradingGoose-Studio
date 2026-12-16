/** @vitest-environment node */
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GET } from './route'

const cleanup = () => GET(new NextRequest('http://localhost/api/logs/cleanup'))
const dialect = new PgDialect()
const f = vi.hoisted(() => ({
  select: vi.fn(),
  remove: vi.fn(),
  candidates: vi.fn(),
  fresh: vi.fn(),
  settle: vi.fn(),
  returning: vi.fn(),
  history: vi.fn(),
  file: vi.fn(),
}))

vi.mock('@tradinggoose/db', async () => {
  const schema = await import('@tradinggoose/db/schema')
  return {
    ...schema,
    db: {
      select: (fields?: unknown) => ({
        from: (table: unknown) =>
          table === schema.workspace
            ? [{ id: 'workspace-1', ownerId: 'user-1' }]
            : {
                where: (condition: SQL) => {
                  if (fields) f.select(dialect.sqlToQuery(condition))
                  return { limit: fields ? f.candidates : f.fresh }
                },
              },
      }),
      delete: () => ({
        where: (condition: SQL) => {
          f.remove(dialect.sqlToQuery(condition))
          return { returning: f.returning }
        },
      }),
    },
  }
})
vi.mock('@/lib/auth/internal', () => ({ verifyCronAuth: () => null }))
vi.mock('@/lib/billing/settings', () => ({ isBillingEnabledForRuntime: async () => true }))
vi.mock('@/lib/billing/tiers', () => ({ getTierLogRetentionDays: () => 30 }))
vi.mock('@/lib/billing/workspace-billing', () => ({
  resolveWorkspaceBillingContext: async () => ({ tier: 'free' }),
}))
vi.mock('@/lib/logs/console/logger', () => ({
  createLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}))
vi.mock('@/lib/logs/execution/snapshot/service', () => ({
  snapshotService: { cleanupOrphanedSnapshots: async () => 0 },
}))
vi.mock('@/lib/logs/execution/logger', () => ({
  executionLogger: { settleWorkflowExecutionUsage: f.settle },
}))
vi.mock('@/lib/mastra/agent-history', () => ({ deleteAgentHistory: f.history }))
vi.mock('@/lib/uploads/core/storage-service', () => ({ deleteFile: f.file }))

describe('logs cleanup route', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    f.fresh.mockResolvedValue([])
    f.candidates.mockResolvedValue([])
    f.returning.mockResolvedValue([{ id: 'finished-log' }])
  })

  it('deletes by durable workspace scope while excluding order-linked logs', async () => {
    expect((await cleanup()).status).toBe(200)
    const { sql, params } = f.select.mock.calls[0][0]
    expect(sql).toContain('"workflow_execution_logs"."ended_at" is not null')
    expect(sql).toContain('"workflow_execution_logs"."workspace_id" in ($1)')
    expect(params[0]).toBe('workspace-1')
    expect(sql).toMatch(
      /NOT EXISTS \(\s*SELECT 1 FROM "orderHistoryTable"\s*WHERE "orderHistoryTable"."log_id" = "workflow_execution_logs"."id"/
    )
  })

  it.each([false, true])(
    'retains active logs and their finished children until parent completion (%s)',
    async (parentFinished) => {
      const queuedExecution = { source: 'workflow_block', parentExecutionId: 'parent-execution' }
      const endedAt = new Date('2020-01-01')
      const candidates: Array<Record<string, any>> = [
        {
          id: 'paused-log',
          endedAt: null,
          executionData: { checkpoint: { encryptedSnapshot: 'secret' } },
        },
        {
          id: 'parent-log',
          executionId: 'parent-execution',
          endedAt: parentFinished ? endedAt : null,
          executionData: {},
        },
        { id: 'finished-log', endedAt, executionData: {} },
        {
          id: 'child-log',
          endedAt,
          executionData: { trigger: { data: { queuedExecution } } },
        },
      ]
      const ready = candidates.filter(
        (log) => log.endedAt && (!log.executionData.trigger || parentFinished)
      )
      for (const log of ready) {
        log.executionData.billing = {
          context: null,
          nativeUsage: { disabled: { cost: { total: 2, status: 'reported' } } },
        }
        f.fresh.mockResolvedValueOnce([structuredClone(log)])
      }
      f.candidates.mockResolvedValue(ready)
      const response = await cleanup()
      const checkGuards = (sql: string) => {
        expect(sql).toContain('"workflow_execution_logs"."ended_at" is not null')
        expect(sql).toContain(
          'retention_parent.execution_id = "workflow_execution_logs"."execution_data"'
        )
        expect(sql).toContain("->'queuedExecution'->>'parentExecutionId'")
        expect(sql).toContain("->>'source' = 'workflow_block'")
        expect(sql).toContain('retention_parent.ended_at IS NULL')
      }
      checkGuards(f.select.mock.calls[0][0].sql)
      expect(response.status).toBe(200)
      const removed = f.history.mock.calls.map(([log]) => log)
      const expectedIds = parentFinished
        ? ['parent-log', 'finished-log', 'child-log']
        : ['finished-log']
      expect(removed.map((log) => log.id)).toEqual(expectedIds)
      expect(JSON.stringify(removed)).not.toContain('secret')
      for (const [index, [{ sql, params }]] of f.remove.mock.calls.entries()) {
        expect(sql).toContain('"workflow_execution_logs"."id" = $1')
        expect(params[0]).toBe(expectedIds[index])
        checkGuards(sql)
      }
      expect((await response.json()).results.enhancedLogs.deleted).toBe(expectedIds.length)
    }
  )

  function finishedLog(total: number) {
    const billing = {
      context: { billingUserId: 'user-1' },
      nativeUsage: { late: { cost: { total, status: 'reported' } } },
      accountedCost: 0,
    }
    const log = {
      id: 'finished-log',
      workspaceId: 'workspace-1',
      workflowId: null,
      executionId: 'execution-1',
      endedAt: new Date('2020-01-01'),
      executionData: { billing },
      files: [] as { key: string }[],
    }
    f.candidates.mockImplementation(async () => structuredClone([log]))
    f.fresh.mockImplementation(async () => structuredClone([log]))
    f.settle.mockImplementation(async () => {
      billing.accountedCost = billing.nativeUsage.late.cost.total
    })
    return log
  }

  it.each(['settlement', 'file', 'history', 'log'])(
    'retains cleanup ownership after a %s failure and retries next run',
    async (failure) => {
      const key = 'workspace-1/workflow-1/execution-1/report.pdf'
      const log = finishedLog(4)
      log.files = [
        { key },
        { key },
        { key: 'workspace-1/123-input.pdf' },
        { key: 'workspace-1/workflow-1/other-execution/shared.pdf' },
        { key: 'other-workspace/workflow-1/execution-1/shared.pdf' },
        { key: 'kb/input.pdf' },
      ]
      let retained = true
      f.candidates.mockImplementation(async () => (retained ? [log] : []))
      f.returning.mockImplementation(async () => {
        retained = false
        return [{ id: log.id }]
      })
      const unavailable = new Error('Temporary cleanup outage')
      if (failure === 'settlement') f.settle.mockRejectedValueOnce(unavailable)
      if (failure === 'file') f.file.mockRejectedValueOnce(unavailable)
      if (failure === 'history') f.history.mockRejectedValueOnce(unavailable)
      if (failure === 'log') f.returning.mockRejectedValueOnce(unavailable)
      const failed = await (await cleanup()).json()
      expect(failed.results.enhancedLogs).toMatchObject({ deleted: 0, deleteFailed: 1 })
      expect(failed.complete).toBe(false)
      expect(retained).toBe(true)
      if (failure !== 'log') expect(f.returning).not.toHaveBeenCalled()
      if (failure === 'file' || failure === 'settlement') expect(f.history).not.toHaveBeenCalled()
      if (failure === 'settlement') {
        expect(f.file).not.toHaveBeenCalled()
        expect(log.executionData.billing.accountedCost).toBe(0)
      }

      const finished = await (await cleanup()).json()
      expect(finished.results.enhancedLogs).toMatchObject({ deleted: 1, deleteFailed: 0 })
      expect(finished.complete).toBe(true)
      expect(retained).toBe(false)
      expect(f.settle.mock.calls).toEqual([['execution-1'], ['execution-1']])
      expect(log.executionData.billing.accountedCost).toBe(4)
      expect(f.file.mock.calls).toEqual(
        Array.from({ length: failure === 'settlement' ? 1 : 2 }, () => [
          { key, context: 'execution' },
        ])
      )
      expect(f.history).toHaveBeenLastCalledWith(log)
    }
  )

  it.each(['before snapshot', 'before delete'])(
    'retains a charge recorded %s and settles it on the next run',
    async (timing) => {
      const log = finishedLog(0)
      const recordCharge = () => {
        log.executionData.billing.nativeUsage.late.cost.total = 4
      }
      if (timing === 'before snapshot')
        f.fresh.mockImplementationOnce(async () => {
          recordCharge()
          return structuredClone([log])
        })
      else f.history.mockImplementationOnce(recordCharge)
      f.returning.mockImplementation(async () => {
        const { sql, params } = f.remove.mock.lastCall![0]
        expect(sql).toContain('"execution_data" = $2')
        return params[1] === JSON.stringify(log.executionData) ? [{ id: log.id }] : []
      })
      const first = await cleanup()
      const result = await first.json()
      expect(result.results.enhancedLogs.deleted).toBe(0)
      expect(result.complete).toBe(false)
      if (timing === 'before snapshot') expect(f.history).not.toHaveBeenCalled()
      expect(log.executionData.billing.accountedCost).toBe(0)
      const retry = await cleanup()
      expect((await retry.json()).results.enhancedLogs.deleted).toBe(1)
      expect(log.executionData.billing.accountedCost).toBe(4)
    }
  )
})
