/** @vitest-environment node */
import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent } from '@mastra/core/agent'
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'
import { db } from '@tradinggoose/db'
import {
  organization,
  organizationBillingLedger,
  subscription,
  userStats,
  user as userTable,
  workflowExecutionLogs,
  workspace,
} from '@tradinggoose/db/schema'
import { createErrorTaskError, parseError, type TaskRunError } from '@trigger.dev/core/v3'
import { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  beginWorkflowModelUsage,
  type ModelUsageScope,
  recordModelUsage,
} from '@/lib/billing/model-usage'
import { admittedWorkflow, resolveExecutionBillingContext } from '@/lib/billing/workspace-billing'
import { withPendingWorkflowExecution } from '@/lib/execution/pending-execution'
import { deleteExecutionLogAssets } from '@/lib/logs/execution/cleanup'
import { buildTraceSpans } from '@/lib/logs/execution/trace-spans/trace-spans'
import { createModelUsageAccounting } from '@/lib/mastra/request'
import { getInferenceFacts, type InferenceFacts } from '@/lib/mastra/result'
import type { NativeUsage } from '@/lib/mastra/usage'
import { usageProcessors } from '@/lib/mastra/usage-processors'
import { GET as cleanup } from '@/app/api/logs/cleanup/route'
import { executePendingExecution } from '@/background/pending-execution-worker'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { executeTool } from '@/tools'
import { ExecutionLogger } from './logger'
import { workflowUsageDelta } from './logging-factory'

const transactionContext = new AsyncLocalStorage<boolean>()
const effectContext = vi.fn()

const state = vi.hoisted(() => ({
  log: {} as Record<string, any>,
  ledgers: {} as Record<string, Record<string, any> | null>,
  context: {} as Record<string, any>,
  lock: Promise.resolve() as Promise<unknown>,
  locked: false,
  locks: [] as unknown[],
  failLedger: false,
  failLogRead: false,
  failWatermark: false,
  settings: vi.fn(),
  workloadLock: vi.fn(),
  child: vi.fn(),
  disconnect: undefined as Promise<never> | undefined,
  modelMultiplier: vi.fn(),
  baseMultiplier: vi.fn(),
  email: vi.fn(),
  emit: vi.fn(),
}))

vi.mock('@tradinggoose/db', async () => {
  const ledgerKey = (table: unknown) =>
    table === userStats ? 'user' : table === organizationBillingLedger ? 'organization' : 'member'
  const rows = (table: unknown) =>
    table === workflowExecutionLogs
      ? [state.log]
      : table === subscription
        ? [
            {
              ...structuredClone(state.context.subscription),
              metadata: { usageSubscription: structuredClone(state.context.subscription) },
            },
          ]
        : table === userTable
          ? [{ email: 'billing@example.com', name: 'Owner' }]
          : state.ledgers[ledgerKey(table)]
            ? [state.ledgers[ledgerKey(table)]]
            : []
  const dialect = () => new PgDialect()
  const query = (table?: unknown, update?: Record<string, any> | 'delete') => {
    let predicate: SQL | undefined
    let applied = false
    let value: any[]
    const run = () => {
      if (applied) return value
      applied = true
      const filter = predicate && dialect().sqlToQuery(predicate)
      if (table === organization) return (value = [{ cap: '100' }])
      if (table === workspace) return (value = [{ id: 'workspace', ownerId: 'owner' }])
      if (table === workflowExecutionLogs && filter) {
        if (state.failLogRead && !update) throw new Error('log read unavailable')
        if (
          filter.sql.includes("NOT (attempt.value ? 'tokens')") &&
          Object.values<object>(state.log.executionData.billing.nativeUsage ?? {}).some(
            (attempt) => !Object.hasOwn(attempt, 'tokens')
          )
        )
          return (value = [])
        for (const [column, actual] of [
          ['workflow_id', state.log.workflowId],
          ['workspace_id', state.log.workspaceId],
          ['execution_id', state.log.executionId],
        ]) {
          const match = filter.sql.match(new RegExp(`"${column}" = \\$(\\d+)`))
          if (match && filter.params[Number(match[1]) - 1] !== actual) return (value = [])
        }
        if (
          filter.sql.includes("->'environment'->>'userId'") &&
          filter.params.at(-1) !== state.log.executionData.environment.userId
        )
          return (value = [])
      }
      value = rows(table)
      if (!update) return table === workflowExecutionLogs ? structuredClone(value) : value
      if (update === 'delete') {
        state.log = {}
        return value
      }
      if (table !== workflowExecutionLogs && state.failLedger) throw new Error('ledger unavailable')
      if (table === workflowExecutionLogs && state.failWatermark) {
        throw new Error('watermark unavailable')
      }
      for (const row of value) {
        for (const [key, entry] of Object.entries(update)) {
          if (!(entry instanceof SQL)) {
            row[key] = structuredClone(entry)
            continue
          }
          const compiled = dialect().sqlToQuery(entry)
          row[key] = Number(row[key] ?? 0) + Number(compiled.params[0] ?? 1)
        }
      }
      return value
    }
    const chain = {
      from: (target: unknown) => {
        table = target
        return chain
      },
      where: (condition: SQL) => {
        predicate = condition
        return chain
      },
      limit: () => chain,
      for: () => {
        expect(state.locked).toBe(true)
        state.locks.push(table)
        return chain
      },
      returning: () => chain,
      then: (resolve: (result: unknown) => unknown, reject: (error: unknown) => unknown) =>
        Promise.resolve().then(run).then(resolve, reject),
    }
    return chain
  }
  const connection = {
    execute: (statement: SQL) =>
      dialect().sqlToQuery(statement).sql.includes('>= cap')
        ? [{ cap: '100', exceeded: false }]
        : state.workloadLock(statement),
    insert: (table: unknown) => ({
      values: (values: Record<string, any>) => ({
        onConflictDoNothing: () => {
          if (table !== workflowExecutionLogs) return Promise.resolve()
          if (state.log.executionId === values.executionId) return { returning: async () => [] }
          state.log = structuredClone({ createdAt: new Date(), ...values })
          return { returning: async () => [state.log] }
        },
      }),
    }),
    select: () => query(),
    update: (table: unknown) => ({ set: (update: Record<string, any>) => query(table, update) }),
  }
  return {
    orderHistoryTable: (await import('@tradinggoose/db/schema')).orderHistoryTable,
    db: {
      ...connection,
      delete: (table: unknown) => query(table, 'delete'),
      select: () => {
        expect(transactionContext.getStore()).toBeUndefined()
        return connection.select()
      },
      transaction: async (callback: (tx: typeof connection) => Promise<unknown>) => {
        if (state.disconnect) {
          const lost = state.disconnect
          state.disconnect = undefined
          return Promise.race([callback(connection), lost])
        }
        const previous = state.lock
        let release = () => {}
        state.lock = new Promise<void>((resolve) => {
          release = resolve
        })
        await previous
        const log = structuredClone(state.log)
        const ledgers = structuredClone(state.ledgers)
        state.locked = true
        try {
          return await transactionContext.run(true, () => callback(connection))
        } catch (error) {
          state.log = log
          state.ledgers = ledgers
          throw error
        } finally {
          state.locked = false
          release()
        }
      },
    },
  }
})

vi.mock('@/lib/execution/background-execution', async (original) => ({
  ...(await original<object>()),
  waitForBackgroundExecution: state.child,
}))
vi.mock('@/lib/execution/pending-execution', async (original) => ({
  ...(await original<object>()),
  getProcessingPendingExecution: async (id: string) => ({
    id,
    executionType: 'workflow',
    billingScopeType: 'user',
    payload: { resumeExecutionId: 'execution' },
  }),
  settlePendingExecutionOwner: vi.fn(),
  wakePendingExecution: vi.fn(),
}))
vi.mock('@/lib/workflows/human-in-the-loop/service', () => ({
  recoverWorkflowCheckpointSegment: async () => true,
}))

vi.mock('@/lib/billing/settings', () => ({
  getResolvedBillingSettings: state.settings,
  isBillingEnabledForRuntime: async () => (await state.settings()).billingEnabled,
}))
vi.mock('@/lib/auth/internal', () => ({ verifyCronAuth: () => null }))
vi.mock('@/lib/logs/execution/cleanup', () => ({ deleteExecutionLogAssets: vi.fn() }))
vi.mock('@/lib/billing/workspace-billing', async (original) => {
  const actual = await original<typeof import('@/lib/billing/workspace-billing')>()
  return {
    ...actual,
    resolveWorkspaceBillingContext: async () => ({ tier: { logRetentionDays: 30 } }),
    resolveExecutionBillingContext: vi.fn(actual.resolveExecutionBillingContext),
  }
})
vi.mock('@/lib/billing/tiers', async (original) => ({
  ...(await original<object>()),
  getTierWorkflowExecutionMultiplier: state.baseMultiplier,
  getTierWorkflowModelCostMultiplier: state.modelMultiplier,
  getTierDisplayName: () => 'Plan',
  isFreeBillingTier: () => false,
}))
function observeEffect(effect: typeof state.email) {
  return async (...args: unknown[]) => {
    effectContext(transactionContext.getStore())
    return effect(...args)
  }
}

vi.mock('@/lib/billing/core/usage', () => ({
  maybeSendUsageThresholdEmail: observeEffect(state.email),
}))
vi.mock('@/lib/logs/events', () => ({ emitWorkflowExecutionCompleted: state.emit }))
vi.mock('@/lib/logs/execution/snapshot/service', () => ({
  snapshotService: {
    cleanupOrphanedSnapshots: async () => 0,
    createSnapshotWithDeduplication: async () => ({ snapshot: { id: 'snapshot' } }),
  },
}))
vi.mock('@/lib/auth/internal-token', () => ({
  generateInternalToken: async () => 'internal-fixture',
}))

const span = (cost = 2, tokens = 150) => ({
  id: 'agent',
  name: 'Agent',
  type: 'agent',
  status: 'success' as const,
  startTime: '2026-09-17T12:00:00Z',
  endTime: '2026-09-17T12:00:01Z',
  duration: 1000,
  inference: {
    model: 'model',
    cost: { input: cost * 0.75, output: cost * 0.25, total: cost, status: 'reported' as const },
    tokens: { prompt: (tokens * 2) / 3, completion: tokens / 3, total: tokens },
    generatedFields: [],
  },
  model: 'model',
  cost: { input: cost * 0.75, output: cost * 0.25, total: cost },
  tokens: { prompt: (tokens * 2) / 3, completion: tokens / 3, total: tokens },
})
const completion = {
  executionId: 'execution',
  workflowLogId: 'log',
  workspaceId: 'workspace',
  endedAt: '2026-09-17T12:00:01Z',
  totalDurationMs: 1000,
  finalOutput: { done: true },
  success: true,
  traceSpans: [span()],
}
let logger: ExecutionLogger

const pendingUsage = () => workflowUsageDelta(state.log.executionData.billing)

function expectUserUsage(
  totalCost: number | undefined,
  totalTokensUsed: number,
  totalApiCalls = 1
) {
  expect(state.ledgers.user).toMatchObject({ totalCost, totalTokensUsed, totalApiCalls })
}

const usageScope: ModelUsageScope = {
  actorUserId: 'actor',
  workspaceId: 'workspace',
  workflowId: 'workflow',
  executionId: 'execution',
  funding: 'account',
  purpose: 'workflow-agent',
  runId: 'native-run',
  model: 'model',
}
async function observe(id: string, facts: InferenceFacts = span().inference) {
  const scope = {
    ...usageScope,
    model: facts.model ?? 'model',
    funding: facts.cost?.accountCost === null ? ('byok' as const) : ('account' as const),
  }
  expect(await beginWorkflowModelUsage(scope, id)).toBe(true)
  const usage: NativeUsage = {
    inputTokens: facts.tokens?.prompt,
    outputTokens: facts.tokens?.completion,
    totalTokens: facts.tokens?.total,
  }
  return recordModelUsage(scope, usage, facts.cost!, id)
}
async function replaceObservations(...facts: InferenceFacts[]) {
  state.log.executionData.billing = { ...state.log.executionData.billing, nativeUsage: {} }
  for (const [index, fact] of facts.entries()) await observe(`native-${index}`, fact)
}

beforeEach(async () => {
  vi.clearAllMocks()
  state.lock = Promise.resolve()
  state.locked = false
  state.locks = []
  state.failLedger = false
  state.failLogRead = false
  state.failWatermark = false
  state.settings.mockResolvedValue({ billingEnabled: true, workflowExecutionChargeUsd: 0.25 })
  state.baseMultiplier.mockReturnValue(1)
  state.modelMultiplier.mockReturnValue(1)
  state.context = {
    workspaceId: 'workspace',
    actorUserId: 'actor',
    billingUserId: 'owner',
    billingOwner: { type: 'user', userId: 'owner' },
    scopeType: 'user',
    scopeId: 'owner',
    subscription: null,
    rates: { workflowExecutionChargeUsd: 0.25, functionExecutionChargeUsd: 0.01 },
    tier: { includedUsageLimitUsd: '100' },
  }
  state.emit.mockResolvedValue(undefined)
  const empty = { totalCost: 0, currentPeriodCost: 0, totalTokensUsed: 0, totalApiCalls: 0 }
  state.ledgers = { user: { ...empty }, organization: { ...empty }, member: { ...empty } }
  state.log = {
    id: 'log',
    executionId: 'execution',
    workflowId: 'workflow',
    workspaceId: 'workspace',
    stateSnapshotId: 'snapshot',
    workflowSummary: { id: 'workflow' },
    level: 'info',
    trigger: 'api',
    startedAt: new Date('2026-09-17T12:00:00Z'),
    createdAt: new Date('2026-09-17T12:00:00Z'),
    endedAt: null,
    totalDurationMs: null,
    executionData: {
      environment: { userId: 'actor', variables: { old: 'value' } },
      checkpoint: { revision: 1 },
      traceSpans: [span()],
      untouched: 'preserve',
      billing: {
        context: state.context,
        quote: { enabled: true, baseCharge: 0.25, modelMultiplier: 1 },
      },
    },
  }
  logger = new ExecutionLogger()
  await observe('native-initial')
})
afterEach(() => {
  vi.unstubAllGlobals().unstubAllEnvs()
  expect(effectContext).not.toHaveBeenCalledWith(true)
})

describe('durable native observations', () => {
  it.each(['queued', 'billing disabled', 'duplicate'])(
    'settles the admitted owner and quote after transfer (%s start)',
    async (start) => {
      const { workflowSummary, executionData } = state.log
      const context = start === 'queued' ? executionData.billing.context : null
      if (start !== 'duplicate') state.log = {}
      state.context.rates.workflowExecutionChargeUsd = 20
      await admittedWorkflow.run({ id: 'execution', userId: 'actor', context }, () =>
        logger.startWorkflowExecution({
          workflowId: 'workflow',
          executionId: 'execution',
          environment: {
            userId: 'actor',
            workspaceId: 'workspace',
            workflowId: 'workflow',
            executionId: 'execution',
            variables: {},
          },
          trigger: { type: 'manual', source: 'test', timestamp: completion.endedAt },
          workflowState: { blocks: {}, edges: [], loops: {}, parallels: {} },
          workflowSummary,
        })
      )
      const enabled = start !== 'billing disabled'
      expect(state.log.executionData.billing).toMatchObject({
        context: enabled ? { billingOwner: { type: 'user', userId: 'owner' } } : null,
        quote: { enabled, baseCharge: enabled ? 0.25 : 0, modelMultiplier: 1 },
      })
      state.context.billingOwner = { type: 'organization', organizationId: 'new-team' }
      state.context.scopeType = 'organization'
      await observe('after-transfer')
      await logger.completeWorkflowExecution({ ...completion, workflowLogId: state.log.id })
      if (start === 'duplicate') {
        expect(state.log.executionData.billing.nativeUsage['native-initial']).toEqual(
          executionData.billing.nativeUsage['native-initial']
        )
        expectUserUsage(4.25, 300)
      } else expectUserUsage(enabled ? 2.25 : 0, enabled ? 150 : 0, 0)
      expect(state.ledgers.organization).toMatchObject({ totalCost: 0 })
      expect(resolveExecutionBillingContext).toHaveBeenCalledExactlyOnceWith({
        pendingExecutionId: 'execution',
        actorUserId: 'actor',
        workspaceId: 'workspace',
      })
    }
  )

  it.each([true, false])(
    'keeps Agent file downloads in the durable log without a tool transcript (success=%s)',
    async (success) => {
      const generated = {
        id: 'generated-file',
        name: 'report.pdf',
        size: 123,
        type: 'application/pdf',
        url: 'https://files.example.test/report.pdf',
        key: 'workspace/workflow/execution/report.pdf',
        uploadedAt: completion.endedAt,
        expiresAt: '2026-09-18T12:00:01Z',
        storageProvider: 's3' as const,
        bucketName: 'execution-files',
      }
      const input = {
        ...generated,
        id: 'input-file',
        name: 'input.pdf',
        key: 'workspace/input.pdf',
      }
      const { traceSpans } = buildTraceSpans({
        success,
        output: {},
        logs: [
          {
            id: 'agent-occurrence',
            blockId: 'agent',
            blockType: 'agent',
            startedAt: completion.endedAt,
            endedAt: completion.endedAt,
            durationMs: 0,
            success,
            output: success ? { content: 'Report generated' } : {},
            error: success ? undefined : 'Model failed after file upload',
            inference: { ...span().inference, files: [generated, generated] },
          },
        ],
      })
      await logger.completeWorkflowExecution({
        ...completion,
        success,
        traceSpans,
        finalOutput: { attachments: [input] },
        workflowInput: { files: [input] },
      })
      expect(state.log.files).toEqual([generated, input])
      expect(JSON.stringify(state.log.executionData.traceSpans)).not.toContain('toolResults')
    }
  )

  it.each(
    (['account', 'byok'] as const).flatMap((funding) =>
      [false, true].map((unpriced) => ({ funding, unpriced }))
    )
  )(
    'settles completed retrieval after pre-response cancellation ($funding, unpriced=$unpriced)',
    async ({ funding, unpriced }) => {
      vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost')
      const cancelled = new AbortController()
      const retrieval = { ...usageScope, purpose: 'embedding', model: 'native/embedding', funding }
      const scoring = { ...usageScope, model: 'native/scoring' }
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url, init: RequestInit) => {
          const disconnected = new Promise<never>((_resolve, reject) => {
            init.signal!.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true }
            )
          })
          await beginWorkflowModelUsage(retrieval, 'retrieval')
          await recordModelUsage(
            retrieval,
            { inputTokens: 100, totalTokens: 100 },
            unpriced ? { status: 'unavailable' } : { total: 0.01 },
            'retrieval'
          )
          await beginWorkflowModelUsage(scoring, 'scoring')
          expect(state.ledgers.user?.totalCost).toBe(0)
          cancelled.abort()
          return disconnected
        })
      )
      const result = await executeTool(
        'guardrails_validate',
        {
          input: 'Check this',
          validationType: 'hallucination',
          model: 'native/scoring',
          knowledgeBaseId: 'kb',
          _context: { toolExecutionId: 'agent' },
        },
        false,
        {
          ...createMockContext({ workflowId: 'workflow', workspaceId: 'workspace' }),
          userId: 'actor',
          executionId: 'execution',
          workflowLogId: 'log',
        },
        { signal: cancelled.signal }
      )
      expect(result.success).toBe(false)
      expect(getInferenceFacts(result.output)).toBeUndefined()
      const completed = await logger.completeWorkflowExecution({ ...completion, success: false })
      expect(completed.cost).toMatchObject({
        status: 'partial',
        availableTotal: 2.25 + (!unpriced && funding === 'account' ? 0.01 : 0),
        tokens: { total: 250 },
      })
      expectUserUsage(completed.cost.availableTotal, 250)
      expect(state.log.executionData.billing.nativeUsage.retrieval.cost).toMatchObject({
        ...(unpriced ? { status: 'unavailable' } : { total: 0.01 }),
        ...(funding === 'byok' ? { accountCost: null } : {}),
      })
      await logger.settleWorkflowExecutionUsage('execution')
      expect(state.ledgers.user?.totalCost).toBe(completed.cost.availableTotal)
      expect(state.emit).toHaveBeenCalledOnce()
    }
  )

  it('uses persisted observations once even when returned traces contain their aggregates', async () => {
    await observe('child', span(0.5, 30).inference)
    const aggregate = span(500, 999).inference
    const completed = await logger.completeWorkflowExecution({
      ...completion,
      traceSpans: [{ ...span(), inference: aggregate }],
    })
    expect(completed.cost).toMatchObject({ total: 2.75, tokens: { total: 180 } })
    expect(completed.executionData.traceSpans?.[0].inference?.cost?.total).toBe(500)
    expect(state.ledgers.user).toMatchObject({ totalCost: 2.75, totalTokensUsed: 180 })
  })

  async function cleanupExpired() {
    const response = await cleanup(new NextRequest('http://localhost/api/logs/cleanup'))
    return (await response.json()).results.enhancedLogs
  }

  function failChild(pendingExecutionId: string, error: TaskRunError) {
    const result = { id: 'run_child', taskIdentifier: 'workflow-execution', ok: false, error }
    state.child.mockResolvedValue({ ...result, error: createErrorTaskError(error) })
    vi.stubGlobal('fetch', async (url: URL) => {
      expect(url.pathname).toBe('/api/v1/runs/run_child/result')
      return Response.json(result)
    })
    return executePendingExecution({
      pendingExecutionId,
      billingScopeId: 'actor',
      billingScopeType: 'user',
    })
  }

  const exitCode = 'TASK_PROCESS_EXITED_WITH_NON_ZERO_CODE'
  const exitMessage = 'Process exited with code 1 after signal null.'

  it.each([
    { type: 'INTERNAL_ERROR' as const, code: 'TASK_RUN_HEARTBEAT_TIMEOUT' as const },
    parseError({ name: exitCode, message: exitMessage }),
    parseError(Object.assign(new Error(exitMessage), { name: exitCode })),
    parseError(Object.assign(new Error('Timeout'), { name: 'MAX_DURATION_EXCEEDED' })),
  ])('keeps a surviving worker’s charge after lock loss with $type $name', async (error) => {
    state.log.createdAt = new Date(0)
    const owner = { id: 'execution:resume:1', userId: 'actor', context: null }
    let disconnect!: () => void
    let finish!: () => void
    const lost = new Promise<never>((_, reject) => {
      disconnect = () => reject(new Error('Lock connection closed'))
    })
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    state.workloadLock.mockResolvedValue([{ acquired: true }])
    state.disconnect = lost
    const worker = withPendingWorkflowExecution(owner.id, () =>
      admittedWorkflow.run(owner, async () => {
        await beginWorkflowModelUsage(usageScope, 'survivor')
        disconnect()
        await pending
        await recordModelUsage(usageScope, { totalTokens: 10 }, { total: 1 }, 'survivor')
      })
    )
    await expect(lost).rejects.toThrow('Lock connection closed')
    await logger.completeWorkflowExecution({ ...completion, success: false })
    await failChild(owner.id, error)
    const held = await cleanupExpired()
    finish()
    await expect(worker).rejects.toThrow('Lock connection closed')
    expect(held).toMatchObject({ deleted: 0 })
    expectUserUsage(3.25, 160)
    expect(await cleanupExpired()).toMatchObject({ deleted: 1 })
  })

  it('retires only the killed resume worker’s unfinished observations, preserving late results', async () => {
    state.log.createdAt = new Date(0)
    const owner = { id: 'execution:resume:1', userId: 'actor', context: null }
    await admittedWorkflow.run(owner, async () => {
      await beginWorkflowModelUsage(usageScope, 'killed')
      await beginWorkflowModelUsage(usageScope, 'draining')
    })
    await beginWorkflowModelUsage(usageScope, 'external')
    await admittedWorkflow.run({ ...owner, id: 'execution:resume:2' }, () =>
      beginWorkflowModelUsage(usageScope, 'sibling')
    )
    await logger.completeWorkflowExecution({ ...completion, success: false })
    state.workloadLock
      .mockResolvedValueOnce([{ acquired: false }])
      .mockResolvedValue([{ acquired: true }])
    const finalize = () =>
      failChild(owner.id, { type: 'INTERNAL_ERROR', code: exitCode, message: exitMessage })
    await expect(finalize()).rejects.toThrow('still draining')
    const lock = new PgDialect().sqlToQuery(state.workloadLock.mock.calls[0][0])
    expect(lock.sql).toContain('pg_try_advisory_xact_lock(')
    expect(lock.params).toContain(owner.id)
    expect(state.log.executionData.billing.nativeUsage.killed).not.toHaveProperty('tokens')
    await recordModelUsage(usageScope, { totalTokens: 5 }, { total: 0.5 }, 'draining')
    expect(await cleanupExpired()).toMatchObject({ deleted: 0 })
    await finalize()
    await finalize()
    const { killed, external, sibling } = state.log.executionData.billing.nativeUsage
    expect(killed).toMatchObject({ tokens: {}, cost: { status: 'unavailable' } })
    expect(external).not.toHaveProperty('tokens')
    expect(sibling).not.toHaveProperty('tokens')
    expect(await cleanupExpired()).toMatchObject({ deleted: 0 })
    await recordModelUsage(usageScope, { totalTokens: 10 }, { total: 1 }, 'external')
    await recordModelUsage(usageScope, { totalTokens: 20 }, { total: 2 }, 'sibling')
    expect(await cleanupExpired()).toMatchObject({ deleted: 1 })
    expect(deleteExecutionLogAssets).toHaveBeenCalledOnce()
    expectUserUsage(5.75, 185)
  })

  it.each(
    ['read', 'write'].flatMap((stage) => [false, true].map((detached) => ({ stage, detached })))
  )(
    'persists the measured output after a completion $stage failure (detached $detached)',
    async ({ stage, detached }) => {
      state.log.createdAt = new Date(0)
      const owner = { id: 'execution:resume:1', userId: 'actor', context: null }
      await admittedWorkflow.run(owner, async () => {
        const scope = { ...usageScope, model: 'openai/gpt-4.1', billingContext: null }
        const usage = createModelUsageAccounting(scope)
        const accounting = await usageProcessors(scope, {
          ...usage,
          record: (...args) =>
            detached ? admittedWorkflow.exit(() => usage.record(...args)) : usage.record(...args),
        })
        const agent = new Agent({
          id: 'measurement',
          name: 'Measurement',
          instructions: '',
          inputProcessors: accounting.inputProcessors,
          outputProcessors: accounting.outputProcessors,
          model: new MastraLanguageModelV2Mock({
            doGenerate: async () => {
              state.failLogRead = stage === 'read'
              state.failWatermark = stage === 'write'
              return {
                content: [{ type: 'text', text: 'answer' }],
                usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
                finishReason: 'stop',
                warnings: [],
              }
            },
          }),
        })
        await Promise.allSettled([agent.generate('hello')])
        await expect(accounting.verifyComplete()).rejects.toThrow(
          stage === 'read' ? 'log read unavailable' : 'watermark unavailable'
        )
        state.failLogRead = state.failWatermark = false
        state.failLedger = true
        await expect(
          logger.completeWorkflowExecution({ ...completion, success: false })
        ).rejects.toThrow('ledger unavailable')
      })
      expect(state.log.level).toBe('error')
      state.failLedger = false
      await logger.settleWorkflowExecutionUsage('execution')
      await logger.settleWorkflowExecutionUsage('execution')
      expectUserUsage(expect.closeTo(2.250028, 8), 155)
      expect(await cleanupExpired()).toMatchObject({ total: 1, deleted: 1 })
      expect(deleteExecutionLogAssets).toHaveBeenCalledOnce()
    }
  )

  it.each([{ model: 'wrong' }, { funding: 'byok' as const }])(
    'leaves a live request open after an identity mismatch %j',
    async (mismatch) => {
      state.log.createdAt = new Date(0)
      await admittedWorkflow.run({ id: 'execution', userId: 'actor', context: null }, async () => {
        await beginWorkflowModelUsage(usageScope, 'live')
        await expect(
          recordModelUsage(
            { ...usageScope, ...mismatch },
            { totalTokens: 999 },
            { total: 999 },
            'live'
          )
        ).rejects.toThrow('identity changed')
        await logger.completeWorkflowExecution({ ...completion, success: false })
      })
      expect(await cleanupExpired()).toMatchObject({ deleted: 0 })
      await recordModelUsage(usageScope, { totalTokens: 10 }, { total: 1 }, 'live')
      expectUserUsage(3.25, 160)
      expect(await cleanupExpired()).toMatchObject({ deleted: 1 })
    }
  )

  it('retains the log and assets until the aborted native attempt drains', async () => {
    state.log.createdAt = new Date(0)
    const abort = new AbortController()
    const scope = { ...usageScope, signal: abort.signal, billingContext: null }
    const accounting = await usageProcessors(scope, createModelUsageAccounting(scope))
    let whilePending
    const agent = new Agent({
      id: 'retention',
      name: 'Retention',
      instructions: '',
      inputProcessors: accounting.inputProcessors,
      outputProcessors: accounting.outputProcessors,
      model: new MastraLanguageModelV2Mock({
        doGenerate: async () => {
          await logger.completeWorkflowExecution({ ...completion, success: false })
          whilePending = await cleanupExpired()
          abort.abort()
          throw abort.signal.reason
        },
      }),
    })
    await agent.generate('hello', { abortSignal: abort.signal })
    expect(whilePending).toMatchObject({ total: 0, deleted: 0 })
    expect(deleteExecutionLogAssets).not.toHaveBeenCalled()
    expect(Object.values(state.log.executionData.billing.nativeUsage)).toContainEqual(
      expect.objectContaining({ tokens: {}, cost: { status: 'unavailable' } })
    )
    expect(await cleanupExpired()).toMatchObject({ total: 1, deleted: 1 })
    expect(deleteExecutionLogAssets).toHaveBeenCalledOnce()
    expectUserUsage(2.25, 150)
  })

  it.each([false, true])('settles late work once (deleted=%s)', async (deleted) => {
    state.modelMultiplier.mockReturnValue(3)
    state.log.executionData.billing.quote.modelMultiplier = 3
    state.log.createdAt = new Date(0)
    await beginWorkflowModelUsage(usageScope, 'late')
    if (deleted) state.log.workflowId = null
    await logger.completeWorkflowExecution({ ...completion, success: false })
    expect(state.ledgers.user?.totalCost).toBe(6.25)
    expect(pendingUsage()).toBeUndefined()
    expect(await cleanupExpired()).toMatchObject({ total: 0, deleted: 0 })
    state.modelMultiplier.mockReturnValue(9)
    await recordModelUsage(usageScope, { totalTokens: 100 }, { total: 0.01 }, 'late')
    expect(pendingUsage()).toBeUndefined()
    expect(state.log.cost).toMatchObject({
      total: expect.closeTo(6.28, 12),
      tokens: { total: 250 },
    })
    expectUserUsage(expect.closeTo(6.28, 12), 250)
    expect(
      await recordModelUsage(usageScope, { totalTokens: 999 }, { total: 999 }, 'late')
    ).toMatchObject({ total: 0.01 })
    await expect(beginWorkflowModelUsage(usageScope, 'new-after-terminal')).rejects.toThrow(
      'Workflow execution is not accepting model requests'
    )
    if (deleted) {
      for (const field of ['actorUserId', 'workspaceId', 'executionId']) {
        await expect(
          recordModelUsage({ ...usageScope, [field]: 'foreign' }, {}, { total: 999 }, 'late')
        ).rejects.toThrow('Workflow execution is not accepting model requests')
      }
    }
    expect(state.ledgers.user?.totalCost).toBeCloseTo(6.28, 12)
    expect(state.modelMultiplier).not.toHaveBeenCalled()
    expect(state.emit).toHaveBeenCalledOnce()
    expect(await cleanupExpired()).toMatchObject({ total: 1, deleted: 1 })
  })

  it.each([false, true].flatMap((paused) => [false, true].map((deleted) => ({ paused, deleted }))))(
    'settles a late owned attempt only while paused (paused=$paused, deleted=$deleted)',
    async ({ paused, deleted }) => {
      state.modelMultiplier.mockReturnValue(3)
      state.log.executionData.billing.quote.modelMultiplier = 3
      await beginWorkflowModelUsage(usageScope, 'in-flight')
      if (deleted) state.log.workflowId = null
      if (paused) state.log.executionData.pause = { revision: 2 }
      await logger.settleWorkflowExecutionUsage('execution')
      expect(state.ledgers.user?.totalCost).toBe(6.25)
      expect(state.log.endedAt).toBeNull()
      state.modelMultiplier.mockReturnValue(9)

      await recordModelUsage(usageScope, { totalTokens: 100 }, { total: 0.01 }, 'in-flight')
      expect(state.log.executionData.billing.nativeUsage['in-flight']).toMatchObject({
        tokens: { total: 100 },
        cost: { total: 0.01 },
      })
      expectUserUsage(expect.closeTo(paused ? 6.28 : 6.25, 12), paused ? 250 : 150)
      // A resumed active run still waits for its next checkpoint/terminal settlement.
      if (!paused) await logger.settleWorkflowExecutionUsage('execution')
      await recordModelUsage(usageScope, { totalTokens: 100 }, { total: 0.01 }, 'in-flight')
      expect(state.log.cost).toMatchObject({
        total: expect.closeTo(6.28, 12),
        tokens: { total: 250 },
      })
      expect(state.ledgers.user?.totalCost).toBeCloseTo(6.28, 12)
      expect(state.modelMultiplier).not.toHaveBeenCalled()
      expect(state.log.endedAt).toBeNull()
      if (deleted) {
        await expect(beginWorkflowModelUsage(usageScope, 'new-after-delete')).rejects.toThrow(
          'Workflow execution is not accepting model requests'
        )
        expect(state.log.executionData.billing.nativeUsage['new-after-delete']).toBeUndefined()
      }
      expect(state.emit).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    'updates paused cost status for a newly begun unknown attempt (paused=%s)',
    async (paused) => {
      state.modelMultiplier.mockReturnValue(3)
      state.log.executionData.billing.quote.modelMultiplier = 3
      if (paused) state.log.executionData.pause = { revision: 2 }
      await logger.settleWorkflowExecutionUsage('execution')
      expect(state.log.cost).toMatchObject({ total: 6.25, status: 'reported' })
      const charged = structuredClone(state.ledgers.user)

      expect(await beginWorkflowModelUsage(usageScope, 'new-unknown-attempt')).toBe(true)
      expect(pendingUsage()).toBeUndefined()
      if (paused) {
        expect(state.log.cost).toMatchObject({ status: 'partial', availableTotal: 6.25 })
        expect(state.log.cost.total).toBeUndefined()
      } else {
        expect(state.log.cost).toMatchObject({ total: 6.25, status: 'reported' })
      }
      expect(await beginWorkflowModelUsage(usageScope, 'new-unknown-attempt')).toBe(true)
      expect(state.ledgers.user).toEqual(charged)
      expect(Object.keys(state.log.executionData.billing.nativeUsage)).toHaveLength(2)
      expect(state.emit).not.toHaveBeenCalled()
      if (!paused) await logger.settleWorkflowExecutionUsage('execution')
      expect(state.log.cost).toMatchObject({ status: 'partial', availableTotal: 6.25 })
      expect(state.log.cost.total).toBeUndefined()
      expect(state.ledgers.user).toEqual(charged)
    }
  )

  it('commits late observations before ledger settlement and retries without double charging', async () => {
    await beginWorkflowModelUsage(usageScope, 'late')
    await logger.completeWorkflowExecution(completion)
    state.failLedger = true
    await expect(
      recordModelUsage(usageScope, { totalTokens: 100 }, { total: 0.01 }, 'late')
    ).rejects.toThrow('ledger unavailable')
    expect(pendingUsage()).toEqual({ costDelta: expect.closeTo(0.01, 12), tokenDelta: 100 })
    expect(state.log.executionData.billing.nativeUsage.late).toMatchObject({
      tokens: { total: 100 },
      cost: { total: 0.01 },
    })
    expect(state.ledgers.user?.totalCost).toBe(2.25)
    state.failLedger = false
    await recordModelUsage(usageScope, { totalTokens: 100 }, { total: 0.01 }, 'late')
    await recordModelUsage(usageScope, { totalTokens: 100 }, { total: 0.01 }, 'late')
    expectUserUsage(2.26, 250)
    expect(state.emit).toHaveBeenCalledOnce()
  })

  it('retains concurrent distinct attempts and refuses mismatched observation identities', async () => {
    await Promise.all(
      Array.from({ length: 5 }, (_, index) => observe(`parallel-${index}`, span(1, 3).inference))
    )
    expect(Object.keys(state.log.executionData.billing.nativeUsage)).toHaveLength(6)
    await expect(
      beginWorkflowModelUsage({ ...usageScope, actorUserId: 'foreign' }, 'foreign')
    ).rejects.toThrow('Workflow execution is not accepting model requests')
    expect(state.log.executionData.billing.nativeUsage.foreign).toBeUndefined()
    const cost = { total: 1, status: 'reported' as const }
    for (const change of [{ model: 'other-model' }, { funding: 'byok' }] as const) {
      await expect(
        recordModelUsage({ ...usageScope, ...change }, {}, cost, 'native-initial')
      ).rejects.toThrow('identity changed')
    }
    const completed = await logger.completeWorkflowExecution(completion)
    expect(completed.cost).toMatchObject({ total: 7.25, tokens: { total: 165 } })
  })
})

describe('canonical workflow usage settlement', () => {
  it.each(['user', 'organization', 'organization_member'])(
    'preserves each committed %s usage interval when notifications are delayed',
    async (scopeType) => {
      state.settings.mockResolvedValue({ billingEnabled: true, workflowExecutionChargeUsd: 0 })
      state.log.executionData.billing.quote.baseCharge = 0
      state.context.scopeType = scopeType
      if (scopeType !== 'user') {
        state.context.scopeId = 'organization'
        state.context.billingOwner = { type: 'organization', organizationId: 'organization' }
      }
      state.log.executionData.billing.context = structuredClone(state.context)
      const ledger = state.ledgers[scopeType === 'organization_member' ? 'member' : scopeType]!
      Object.assign(ledger, { totalCost: 79, currentPeriodCost: 79 })
      if (scopeType === 'organization_member')
        Object.assign(state.ledgers.organization!, { totalCost: 179, currentPeriodCost: 179 })

      const first = await db.transaction((tx) =>
        logger.settleWorkflowExecutionUsage('execution', tx)
      )
      state.log.executionData.traceSpans = [span(4, 300)]
      await observe('second-native-step', span(2, 150).inference)
      const second = await db.transaction((tx) =>
        logger.settleWorkflowExecutionUsage('execution', tx)
      )
      expect(ledger.currentPeriodCost).toBe(83)
      expect(state.email).not.toHaveBeenCalled()
      await logger.notifyWorkflowUsage(first)
      await logger.notifyWorkflowUsage(second)
      expect(state.email.mock.calls.map(([receipt]) => receipt)).toMatchObject([
        { percentBefore: 79, percentAfter: 81, currentUsageAfter: 81 },
        { percentBefore: 81, percentAfter: 83, currentUsageAfter: 83 },
      ])
      await logger.settleWorkflowExecutionUsage('execution')
      expect(ledger).toMatchObject({ totalCost: 83, totalTokensUsed: 300, totalApiCalls: 1 })
      expect(state.email).toHaveBeenCalledTimes(2)
      if (scopeType === 'organization_member')
        expect(state.ledgers.organization?.currentPeriodCost).toBe(183)
    }
  )

  it.each([true, false])(
    'settles pause, resumed work and terminal state exactly once (success=%s)',
    async (success) => {
      state.log.executionData.pause = { revision: 1 }
      await Promise.all(
        Array.from({ length: 3 }, () => logger.settleWorkflowExecutionUsage('execution'))
      )
      expectUserUsage(2.25, 150)
      expect(state.log.endedAt).toBeNull()
      expect(state.log.executionData.pause).toBeDefined()

      state.log.executionData.pause = undefined
      state.log.executionData.checkpoint = { activeJobId: 'execution:resume:2' }
      state.log.executionData.traceSpans = [span(3, 300)]
      await observe('second-native-step', span(1, 150).inference)
      await logger.settleWorkflowExecutionUsage('execution')
      expectUserUsage(3.25, 300)
      const result = await logger.completeWorkflowExecution({
        ...completion,
        success,
        traceSpans: [span(3, 300)],
        billable: success,
        failureReason: success ? undefined : 'Workflow execution was cancelled',
        variables: { next: 'value' },
      })
      await logger.completeWorkflowExecution({ ...completion, totalDurationMs: 9999 })
      expectUserUsage(3.25, 300)
      expect(result.cost).toMatchObject({ total: 3.25, modelCost: 3, baseExecutionCharge: 0.25 })
      expect(result.executionData).toMatchObject({
        untouched: 'preserve',
        finalOutput: { done: true },
        environment: { userId: 'actor', variables: { next: 'value' } },
      })
      expect(result.executionData).not.toHaveProperty('checkpoint')
      expect(result.executionData).not.toHaveProperty('pause')
      expect(result.level).toBe(success ? 'info' : 'error')
      expect(state.emit).toHaveBeenCalledExactlyOnceWith(result)
      expect(resolveExecutionBillingContext).not.toHaveBeenCalled()
      expect(state.locks).toContain(workflowExecutionLogs)
      expect(state.locks).toContain(userStats)
    }
  )

  it('charges the configured workflow fee while leaving unavailable model prices unavailable', async () => {
    const unknown = {
      ...span(),
      inference: {
        model: 'model',
        cost: { status: 'unavailable' as const },
        tokens: { total: 150 },
        generatedFields: [],
      },
    }
    await replaceObservations(unknown.inference)
    const result = await logger.completeWorkflowExecution({ ...completion, traceSpans: [unknown] })
    expect(result.cost.total).toBeUndefined()
    expect(result.cost.modelCost).toBeUndefined()
    expect(result.cost).toMatchObject({ status: 'partial', availableTotal: 0.25 })
    expect(state.ledgers.user).toMatchObject({ totalCost: 0.25, totalTokensUsed: 150 })
    await logger.settleWorkflowExecutionUsage('execution')
    expect(state.ledgers.user?.totalCost).toBe(0.25)
  })

  it('settles published model tariffs once', async () => {
    const priced = span()
    await replaceObservations(priced.inference)
    const result = await logger.completeWorkflowExecution({ ...completion, traceSpans: [priced] })
    expect(result.cost).toMatchObject({ total: 2.25, modelCost: 2 })
    expect(state.ledgers.user).toMatchObject({ totalCost: 2.25, totalTokensUsed: 150 })
    await logger.settleWorkflowExecutionUsage('execution')
    expect(state.ledgers.user?.totalCost).toBe(2.25)
  })

  it('reports BYOK catalog costs without charging them to the Studio ledger', async () => {
    const original = span()
    const byok = {
      ...original,
      inference: { ...original.inference, cost: { ...original.inference.cost, accountCost: null } },
    }
    state.modelMultiplier.mockReturnValue(3)
    state.log.executionData.billing.quote.modelMultiplier = 3
    await replaceObservations(byok.inference)
    const result = await logger.completeWorkflowExecution({ ...completion, traceSpans: [byok] })
    expect(result.cost).toMatchObject({ total: 0.25, modelCost: 0, baseExecutionCharge: 0.25 })
    expect(result.executionData.traceSpans?.[0].inference?.cost).toMatchObject({
      total: 2,
      accountCost: null,
    })
    expect(state.ledgers.user).toMatchObject({ totalCost: 0.25, totalTokensUsed: 150 })
    await logger.settleWorkflowExecutionUsage('execution')
    expect(state.ledgers.user?.totalCost).toBe(0.25)
  })

  it('charges mixed funding once using the saved Studio quote and preserves BYOK step costs', async () => {
    const byok = {
      ...span(),
      inference: { ...span().inference, cost: { ...span().inference.cost, accountCost: null } },
    }
    const account = { ...span(1, 100), id: 'account' }
    state.log.executionData.traceSpans = [byok, account]
    await replaceObservations(byok.inference, account.inference)
    state.modelMultiplier.mockReturnValue(3)
    state.log.executionData.billing.quote.modelMultiplier = 3
    await logger.settleWorkflowExecutionUsage('execution')
    expect(state.ledgers.user?.totalCost).toBe(3.25)
    state.modelMultiplier.mockReturnValue(9)
    await observe('second-account-step', span(1, 100).inference)
    const result = await logger.completeWorkflowExecution({
      ...completion,
      traceSpans: [byok, { ...span(2, 200), id: 'account' }],
    })
    expect(result.cost).toMatchObject({
      total: 6.25,
      modelCost: 6,
      baseExecutionCharge: 0.25,
      models: { model: { total: 6, tokens: { total: 350 } } },
    })
    expect(state.ledgers.user).toMatchObject({
      totalCost: result.cost?.total,
      totalTokensUsed: 350,
    })
    expect(state.modelMultiplier).not.toHaveBeenCalled()
    await logger.settleWorkflowExecutionUsage('execution')
    expect(state.ledgers.user?.totalCost).toBe(6.25)
  })

  it('accrues each persisted native attempt once without requiring matching traces', async () => {
    await observe('nested-native-step', {
      cost: { total: 0.5 },
      tokens: { total: 30 },
      generatedFields: ['cost', 'tokens'],
    })
    const result = await logger.completeWorkflowExecution(completion)
    expect(result.cost).toMatchObject({ modelCost: 2.5 })
    expect(state.ledgers.user).toMatchObject({ totalCost: 2.75, totalTokensUsed: 180 })
    await logger.settleWorkflowExecutionUsage('execution')
    expect(state.ledgers.user?.totalCost).toBe(2.75)
  })

  it.each([true, false])(
    'retains model costs and configured multiplier when billable=%s',
    async (billable) => {
      state.modelMultiplier.mockReturnValue(1.5)
      state.log.executionData.billing.quote.modelMultiplier = 1.5
      state.baseMultiplier.mockReturnValue(2)
      state.log.executionData.billing.quote.baseCharge = 0.5
      const result = await logger.completeWorkflowExecution({
        ...completion,
        success: false,
        billable,
      })
      expect(result.cost).toMatchObject({
        total: billable ? 3.5 : 3,
        baseExecutionCharge: billable ? 0.5 : 0,
        input: 2.25,
        output: 0.75,
        modelCost: 3,
        tokens: { total: 150 },
        models: { model: { total: 3, tokens: { total: 150 } } },
      })
      await logger.settleWorkflowExecutionUsage('execution')
      expect(state.log.cost).toEqual(result.cost)
      expect(pendingUsage()).toBeUndefined()
      expect(state.ledgers.user).toMatchObject({
        totalCost: billable ? 3.5 : 3,
        totalTokensUsed: 150,
      })
    }
  )

  it('does not reprice prior work after tier changes while paused', async () => {
    state.log.executionData.pause = { revision: 1 }
    state.modelMultiplier.mockReturnValue(1.5)
    state.log.executionData.billing.quote.modelMultiplier = 1.5
    await logger.settleWorkflowExecutionUsage('execution')
    state.modelMultiplier.mockReturnValue(3)
    state.baseMultiplier.mockReturnValue(4)
    state.log.executionData.pause = undefined
    await observe('resumed-native-step', span(1, 150).inference)
    await logger.completeWorkflowExecution({ ...completion, traceSpans: [span(3, 300)] })
    expectUserUsage(4.75, 300)
    expect(state.modelMultiplier).not.toHaveBeenCalled()
    expect(state.baseMultiplier).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'respects disabled billing even if previously quoted: %s',
    async (quoted) => {
      if (!quoted)
        state.log.executionData.billing = {
          ...state.log.executionData.billing,
          context: null,
          quote: { enabled: false, baseCharge: 0, modelMultiplier: 1 },
        }
      if (quoted) await logger.settleWorkflowExecutionUsage('execution')
      state.settings.mockResolvedValue({ billingEnabled: false, workflowExecutionChargeUsd: 0.25 })
      await logger.completeWorkflowExecution({
        ...completion,
        success: false,
        traceSpans: [span(3, 300)],
      })
      expectUserUsage(quoted ? 2.25 : 0, quoted ? 150 : 0, quoted ? 1 : 0)
    }
  )

  it.each([0, 150])('counts a free execution with %s tokens only once', async (tokens) => {
    state.settings.mockResolvedValue({ billingEnabled: true, workflowExecutionChargeUsd: 0 })
    state.log.executionData.billing.quote.baseCharge = 0
    state.log.executionData.traceSpans = [span(0, tokens)]
    await replaceObservations(span(0, tokens).inference)
    expect(pendingUsage()).toEqual({ costDelta: 0, tokenDelta: tokens })
    await logger.settleWorkflowExecutionUsage('execution')
    await logger.completeWorkflowExecution({ ...completion, traceSpans: [span(0, tokens)] })
    expectUserUsage(0, tokens)
    expect(state.email).not.toHaveBeenCalled()
  })

  it.each(['organization', 'organization_member'])(
    'uses the shared ledger for %s',
    async (scopeType) => {
      state.context.scopeType = scopeType
      state.context.scopeId = 'organization'
      state.context.billingOwner = { type: 'organization', organizationId: 'organization' }
      state.log.executionData.billing.context = structuredClone(state.context)
      await logger.settleWorkflowExecutionUsage('execution')
      await logger.settleWorkflowExecutionUsage('execution')
      expect(state.ledgers.organization).toMatchObject({
        totalCost: 2.25,
        totalTokensUsed: 150,
        totalApiCalls: 1,
      })
      expect(state.ledgers.member?.totalCost).toBe(scopeType === 'organization_member' ? 2.25 : 0)
      expect(state.ledgers.user?.totalCost).toBe(0)
    }
  )

  it.each(['ledger', 'watermark', 'missing_member'])(
    'rolls back every accrued amount on %s failure',
    async (failure) => {
      state.failLedger = failure === 'ledger'
      state.failWatermark = failure === 'watermark'
      if (failure === 'missing_member') {
        state.context.scopeType = 'organization_member'
        state.context.billingOwner = { type: 'organization', organizationId: 'organization' }
        state.log.executionData.billing.context = structuredClone(state.context)
        state.ledgers.member = null
      }
      await expect(logger.settleWorkflowExecutionUsage('execution')).rejects.toThrow()
      expect(state.log.executionData.billing.nativeUsage['native-initial']).toMatchObject({
        ...span().inference,
        generatedFields: ['model', 'tokens', 'cost'],
      })
      expect(state.log.executionData.billing.quote).toEqual({
        enabled: true,
        baseCharge: 0.25,
        modelMultiplier: 1,
      })
      expect(state.log.executionData.billing.accountedCost).toBeUndefined()
      expect(state.ledgers.user?.totalCost).toBe(0)
      expect(state.ledgers.organization?.totalCost).toBe(0)
      state.failLedger = state.failWatermark = false
      state.ledgers.member ??= {}
      await logger.settleWorkflowExecutionUsage('execution')
      const ledger = failure === 'missing_member' ? state.ledgers.organization : state.ledgers.user
      expect(ledger).toMatchObject({ totalCost: 2.25, totalTokensUsed: 150, totalApiCalls: 1 })
    }
  )

  it('keeps terminal results and completion emission durable during ledger outages', async () => {
    state.failLedger = true
    await expect(
      logger.completeWorkflowExecution({ ...completion, totalDurationMs: 0 })
    ).rejects.toThrow('unavailable')
    expect(state.log).toMatchObject({
      level: 'info',
      totalDurationMs: 0,
      endedAt: new Date(completion.endedAt),
      executionData: { finalOutput: { done: true }, traceSpans: [span()] },
      cost: { total: 2.25, tokens: { total: 150 } },
    })
    expect(state.log.executionData).not.toHaveProperty('pause')
    expect(state.emit).toHaveBeenCalledOnce()
    expect(state.ledgers.user?.totalCost).toBe(0)
    state.failLedger = false
    await logger.settleWorkflowExecutionUsage('execution')
    const retry = await logger.completeWorkflowExecution({ ...completion, totalDurationMs: 9999 })
    expect(retry.totalDurationMs).toBe(0)
    expectUserUsage(2.25, 150)
    expect(state.emit).toHaveBeenCalledOnce()
  })

  it.each([false, true])('warns once on a committed charge (mail fails: %s)', async (mailFails) => {
    prepareWarning()
    if (mailFails) state.email.mockRejectedValueOnce(new Error('mail unavailable'))
    const receipt = await db.transaction((tx) =>
      logger.settleWorkflowExecutionUsage('execution', tx)
    )
    await logger.notifyWorkflowUsage(receipt)
    expect(state.email).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ percentBefore: 79, percentAfter: 81.25, currentUsageAfter: 81.25 })
    )
    await logger.settleWorkflowExecutionUsage('execution')
    expectUserUsage(2.25, 150)
    expect(state.email).toHaveBeenCalledOnce()
  })
})

function prepareWarning() {
  state.context.subscription = {
    id: 'subscription',
    referenceType: 'user',
    referenceId: 'owner',
    stripeSubscriptionId: 'sub_original',
    tier: { ownerType: 'user', usageScope: 'individual', includedUsageLimitUsd: '100' },
  }
  state.log.executionData.billing.context = structuredClone(state.context)
  state.ledgers.user!.currentPeriodCost = 79
}

it('retains late model charges without accruing twice', async () => {
  prepareWarning()
  await beginWorkflowModelUsage(usageScope, 'late')
  state.log.endedAt = new Date()
  const complete = () =>
    recordModelUsage(
      usageScope,
      { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      { total: 0.5, status: 'reported' },
      'late'
    )
  await complete()
  expect(state.email).toHaveBeenCalledOnce()
  const accounted = structuredClone(state.ledgers)
  await complete()
  expect(state.ledgers).toEqual(accounted)
  expect(state.ledgers.user?.totalCost).toBe(2.75)
})
