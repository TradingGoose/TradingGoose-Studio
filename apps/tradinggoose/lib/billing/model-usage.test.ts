/** @vitest-environment node */

import '@/lib/mastra/__test-utils__/managed-services'
import { Agent } from '@mastra/core/agent'
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock'
import {
  organizationBillingLedger,
  organizationMemberBillingLedger,
  userStats,
  workflowExecutionLogs,
} from '@tradinggoose/db/schema'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateEmbeddings } from '@/lib/embeddings/utils'
import { hasUnsettledWorkflowUsage } from '@/lib/logs/execution/logging-factory'
import { managedServices } from '@/lib/mastra/__test-utils__/managed-services'
import { projectNativeMessage } from '@/lib/mastra/messages'
import { createModelUsageAccounting } from '@/lib/mastra/request'
import type { NativeCost } from '@/lib/mastra/usage'
import { usageProcessors } from '@/lib/mastra/usage-processors'
import { executeDocumentProcessingJob } from '@/background/knowledge-processing'
import {
  assertModelUsageAllowed,
  beginWorkflowModelUsage,
  recordModelUsage as completeModelUsage,
  type ModelUsageScope,
} from './model-usage'
import type { BillingTierRecord } from './tiers'
import type { WorkspaceBillingContext } from './workspace-billing'

const fixture = vi.hoisted(() => ({
  enabled: vi.fn(),
  limits: vi.fn(),
  workspace: vi.fn(),
  workflow: vi.fn(),
  transaction: vi.fn(),
  threshold: vi.fn(),
  execution: vi.fn(),
  personalUsage: vi.fn(),
  organizationLedger: vi.fn(),
  memberLedger: vi.fn(),
  writes: [] as { table: unknown; where: SQL; values: Record<string, SQL> }[],
  executionData: {} as Record<string, any>,
}))
vi.mock('@tradinggoose/db', () => ({
  db: {
    transaction: fixture.transaction,
    select: () => ({
      from: (table: unknown) => ({
        where: (query: SQL) => ({
          limit: () =>
            table === userStats ? [{ billingBlocked: false }] : fixture.execution(query),
        }),
      }),
    }),
  },
}))
vi.mock('@/app/api/knowledge/utils', () => ({
  checkKnowledgeBaseAccess: async () => ({
    hasAccess: true,
    knowledgeBase: { workspaceId: 'workspace' },
  }),
}))
vi.mock('@/lib/knowledge/documents/document-processor', () => ({
  processDocument: async () => ({ chunks: [{ text: 'hello' }] }),
}))
vi.mock('@/lib/knowledge/documents/claim', async (original) => ({
  ...(await original<object>()),
  checkDocumentAttempt: vi.fn(),
  writeDocumentAttempt: async () => true,
}))

vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: fixture.enabled,
  getResolvedBillingSettings: async () => ({
    billingEnabled: await fixture.enabled(),
    usageWarningThresholdPercent: 80,
  }),
}))
vi.mock('@/lib/billing/core/usage', () => ({ getUserUsageData: fixture.personalUsage }))
vi.mock('@/lib/billing/calculations/usage-monitor', () => ({
  checkServerSideUsageLimits: fixture.limits,
}))
vi.mock('@/lib/billing/workspace-billing', () => ({
  restoreBillingContext: (context: unknown) => context,
  resolveExecutionBillingContext: async (scope: ModelUsageScope) => {
    if (!(await fixture.enabled())) return null
    return scope.workflowId
      ? fixture.workflow({ workflowId: scope.workflowId, actorUserId: scope.actorUserId })
      : fixture.workspace({ workspaceId: scope.workspaceId, actorUserId: scope.actorUserId })
  },
  resolveWorkspaceBillingContext: fixture.workspace,
  resolveWorkflowBillingContext: fixture.workflow,
}))
vi.mock('@/lib/billing/threshold-billing', () => ({
  checkAndBillOverageThreshold: fixture.threshold,
}))

async function recordModelUsage(
  scope: ModelUsageScope,
  ...args: Parameters<typeof completeModelUsage> extends [unknown, ...infer Rest] ? Rest : never
) {
  if (scope.billingContext === undefined) await assertModelUsageAllowed(scope)
  return completeModelUsage(scope, ...args)
}

const scope: ModelUsageScope = {
  actorUserId: 'actor',
  funding: 'account',
  workspaceId: 'workspace',
  runId: 'run',
  purpose: 'copilot',
  model: 'openai/gpt-4.1',
}
const workflowScope = {
  ...scope,
  workflowId: 'workflow',
  executionId: 'execution',
  purpose: 'workflow-agent',
}
const usage = { inputTokens: 12, outputTokens: 3, totalTokens: 15 }
const cost = { total: 1.25, currency: 'USD', status: 'reported' as const }
const unknownCosts: NativeCost[] = [
  { status: 'unavailable' },
  { status: 'partial', availableTotal: 1.25 },
  { status: 'reported' },
  { status: 'reported', total: 1, currency: 'EUR' },
]
const dialect = new PgDialect()
const parameters = (value: SQL) => dialect.sqlToQuery(value).params
function expectCopilotCost(amount: number | undefined) {
  expect(fixture.writes).toHaveLength(1)
  const { values } = fixture.writes[0]
  for (const key of [
    'totalCost',
    'currentPeriodCost',
    'totalCopilotCost',
    'currentPeriodCopilotCost',
  ])
    expect(parameters(values[key])).toEqual([amount])
}
const context = (overrides: Partial<WorkspaceBillingContext> = {}): WorkspaceBillingContext => ({
  workspaceId: 'workspace',
  actorUserId: 'actor',
  billingUserId: 'owner',
  billingOwner: { type: 'user', userId: 'owner' },
  subscription: null,
  tier: { copilotCostMultiplier: '3', includedUsageLimitUsd: '100' } as BillingTierRecord,
  scopeId: 'owner',
  scopeType: 'user',
  rates: { workflowExecutionChargeUsd: 0.25, functionExecutionChargeUsd: 0.01 },
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  scope.billingContext = undefined
  fixture.writes.length = 0
  fixture.executionData = {}
  fixture.enabled.mockResolvedValue(true)
  fixture.limits.mockResolvedValue({ isExceeded: false })
  fixture.workspace.mockResolvedValue(context())
  fixture.workflow.mockResolvedValue(context())
  fixture.threshold.mockResolvedValue(undefined)
  fixture.execution.mockReset().mockResolvedValue([])
  fixture.personalUsage.mockReset()
  fixture.organizationLedger.mockReset()
  fixture.memberLedger.mockReset()
  fixture.transaction.mockImplementation(async (operation) =>
    operation({
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
      select: () => ({
        from: (table: unknown) => ({
          where: (query: SQL) => {
            const rows = async () =>
              table === workflowExecutionLogs
                ? (await fixture.execution(query)).map((row: any) => ({
                    ...row,
                    executionData: fixture.executionData,
                  }))
                : [{ currentPeriodCost: '0' }]
            return {
              for: rows,
              limit: () => ({ for: rows }),
              then(resolve: (value: unknown) => void) {
                if (table === organizationBillingLedger)
                  return fixture
                    .organizationLedger(...parameters(query))
                    .then((row: unknown) => resolve([row]))
                if (table === organizationMemberBillingLedger)
                  return fixture
                    .memberLedger(...parameters(query))
                    .then((row: unknown) => resolve([row]))
                resolve([])
              },
            }
          },
        }),
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, SQL>) => ({
          where: (where: SQL) => {
            if (table === workflowExecutionLogs)
              fixture.executionData = (values as any).executionData
            return {
              returning: async () => {
                fixture.writes.push({ table, where, values })
                return [{ currentPeriodCost: '3.75' }]
              },
            }
          },
        }),
      }),
    })
  )
})

afterEach(() => vi.useRealTimers().unstubAllGlobals())

async function nativeGeneration(
  scope: ModelUsageScope,
  mode: 'generate' | 'stream',
  observed = usage
) {
  const accounting = await usageProcessors(scope, createModelUsageAccounting(scope))
  const contact = vi.fn()
  const model = new MastraLanguageModelV2Mock({
    doGenerate: async () => {
      contact()
      return {
        content: [{ type: 'text', text: 'Completed answer' }],
        usage: observed,
        finishReason: 'stop',
        warnings: [],
      }
    },
    doStream: async () => {
      contact()
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-start', id: 'answer' })
            controller.enqueue({ type: 'text-delta', id: 'answer', delta: 'Completed answer' })
            controller.enqueue({ type: 'text-end', id: 'answer' })
            controller.enqueue({ type: 'finish', usage: observed, finishReason: 'stop' })
            controller.close()
          },
        }),
      }
    },
  })
  const agent = new Agent({
    id: 'workflow-admission',
    name: 'Workflow admission',
    instructions: '',
    model,
    inputProcessors: accounting.inputProcessors,
    outputProcessors: accounting.outputProcessors,
  })
  return {
    accounting,
    contact,
    async run() {
      const options = { runId: scope.runId, maxSteps: 1 }
      const result =
        mode === 'generate'
          ? await agent.generate('hello', options)
          : await (await agent.stream('hello', options)).getFullOutput()
      await accounting.verifyComplete()
      return result
    },
  }
}

it.each(
  (['generate', 'stream', 'embedding'] as const).flatMap((mode) =>
    (['account', 'byok'] as const).flatMap((funding) =>
      ['ended', 'missing'].map((execution) => ({ mode, funding, execution }))
    )
  )
)(
  'refuses $mode before provider contact for $execution workflow ownership ($funding)',
  async ({ mode, funding, execution }) => {
    const message = 'Workflow execution is not accepting model requests'
    fixture.execution.mockResolvedValue(
      execution === 'ended' ? [{ id: 'ended-log', endedAt: new Date() }] : []
    )
    if (mode === 'embedding') {
      const fetch = nativeEmbeddingTransport()
      const apiKey = funding === 'byok' ? 'fixture-user-key' : undefined
      await expect(
        generateEmbeddings(['hello'], { ...workflowScope, apiKey })
      ).rejects.toMatchObject({
        message,
        tokens: {},
        completedEmbeddings: [],
        embeddingUsage: { batches: 0, status: 'unavailable' },
      })
      expect(fetch).not.toHaveBeenCalled()
    } else {
      const request = await nativeGeneration({ ...workflowScope, funding }, mode)
      await expect(request.run()).rejects.toThrow(message)
      expect(request.contact).not.toHaveBeenCalled()
      expect(request.accounting.getUsage()).toEqual({})
    }
    expect(fixture.executionData).toEqual({})
    expect(fixture.writes).toHaveLength(0)
  }
)

it.each(
  (['generate', 'stream'] as const).flatMap((mode) =>
    ['copilot', 'title', 'wand'].map((purpose) => ({ mode, purpose }))
  )
)('preserves ordinary $purpose $mode with contextual workflow IDs', async ({ mode, purpose }) => {
  fixture.execution.mockResolvedValue([{ id: 'ended-log', endedAt: new Date() }])
  const request = await nativeGeneration({ ...workflowScope, purpose }, mode)
  expect((await request.run()).text).toBe('Completed answer')
  expect(request.contact).toHaveBeenCalledOnce()
  expect(request.accounting.getUsage()).toEqual(usage)
  expect(fixture.execution).not.toHaveBeenCalled()
  expect(fixture.writes).toHaveLength(1)
})

function nativeEmbeddingTransport() {
  managedServices.credentials.openai = { defaultApiKey: 'fixture-managed-key' }
  const fetch = vi.fn(async (_url: unknown, options: RequestInit) => {
    const input = JSON.parse(String(options.body)).input as string[]
    return Response.json({
      object: 'list',
      model: 'text-embedding-3-small',
      data: input.map((_text, index) => ({ object: 'embedding', embedding: [1, 2], index })),
      usage: { prompt_tokens: 3, total_tokens: 3 },
    })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function activeWorkflowRequest() {
  vi.useFakeTimers()
  fixture.execution.mockResolvedValue([{ id: 'log' }])
  const requestLease = new AbortController()
  return { ...workflowScope, requestLease, signal: requestLease.signal }
}

it.each(['generate', 'write', 'ack', 'cancel', 'error'])(
  'protects completed observations during slow accounting (%s)',
  async (phase) => {
    const active = activeWorkflowRequest()
    const transaction = fixture.transaction.getMockImplementation()!
    fixture.transaction
      .mockImplementationOnce(transaction)
      .mockImplementationOnce(async (write) => {
        if (phase === 'write') await vi.advanceTimersByTimeAsync(61_000)
        const completed = await transaction(write)
        if (phase !== 'write') await vi.advanceTimersByTimeAsync(61_000)
        if (phase === 'cancel') active.requestLease.abort(new Error('cancelled'))
        if (phase === 'error') throw new Error('accounting failed')
        return completed
      })
    if (phase === 'generate') {
      const request = await nativeGeneration(active, 'generate')
      expect((await request.run()).text).toBe('Completed answer')
      expect(fixture.execution).toHaveBeenCalledTimes(3)
      expect(active.signal.aborted).toBe(false)
    } else {
      const fetch = nativeEmbeddingTransport()
      fixture.transaction.mockImplementation(() => new Promise(() => {}))
      const run = generateEmbeddings(['hello'], active)
      if (phase === 'cancel') await expect(run).rejects.toThrow('cancelled')
      else if (phase === 'error') await expect(run).rejects.toThrow('accounting failed')
      else expect((await run).embeddings).toEqual([[1, 2]])
      expect(fetch).toHaveBeenCalledOnce()
      expect(Object.values(fixture.executionData.billing.nativeUsage)).toMatchObject([
        { tokens: { total: 3 } },
      ])
      await vi.advanceTimersByTimeAsync(31_000)
      expect(
        hasUnsettledWorkflowUsage({ endedAt: new Date(), executionData: fixture.executionData })
      ).toBe(true)
    }
    expect(vi.getTimerCount()).toBe(0)
  }
)

it('keeps the retried request protected when the earlier renewal and response arrive late', async () => {
  const active = activeWorkflowRequest()
  await beginWorkflowModelUsage(active, 'first')
  let reject!: (error: Error) => void
  fixture.execution.mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail
    })
  )
  await vi.advanceTimersByTimeAsync(31_000)
  await beginWorkflowModelUsage(active, 'retry')
  reject(new Error('lost first renewal'))
  await completeModelUsage(active, {}, { total: 0 }, 'first')
  await vi.advanceTimersByTimeAsync(91_000)
  expect(active.signal.aborted).toBe(false)
  expect(
    hasUnsettledWorkflowUsage({ endedAt: new Date(), executionData: fixture.executionData })
  ).toBe(true)
  await completeModelUsage(active, {}, { total: 0 }, 'retry')
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['failed', 'missing', 'stalled', 'late'])(
  'aborts live embeddings before a %s renewal releases billing',
  async (loss) => {
    vi.useFakeTimers()
    const fetch = nativeEmbeddingTransport().mockImplementationOnce(
      (_, { signal }) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
    )
    fixture.execution.mockResolvedValueOnce([{ id: 'log' }])
    if (loss === 'failed') fixture.execution.mockRejectedValueOnce(new Error('renewal failed'))
    if (loss === 'stalled') fixture.execution.mockReturnValueOnce(new Promise(() => {}))
    if (loss === 'late')
      fixture.execution.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 31_000))
        return [{ id: 'log' }]
      })
    const result = generateEmbeddings(['hello'], workflowScope).catch((error) => error)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    const signal = fetch.mock.calls[0][1].signal
    await vi.advanceTimersByTimeAsync(61_000)
    expect(signal?.aborted).toBe(true)
    expect(await result).toBeInstanceOf(Error)
    const row = { endedAt: new Date(), executionData: fixture.executionData }
    expect(hasUnsettledWorkflowUsage(row)).toBe(true)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(hasUnsettledWorkflowUsage(row)).toBe(false)
  }
)

it.each([
  { name: 'standalone', funding: 'account', context: {} },
  { name: 'workspace', funding: 'byok', context: { workspaceId: 'workspace' } },
  {
    name: 'workflow without execution ownership',
    funding: 'account',
    context: { workspaceId: 'workspace', workflowId: 'workflow' },
  },
])('preserves $name native embedding calls ($funding)', async ({ funding, context }) => {
  const fetch = nativeEmbeddingTransport()
  const result = await generateEmbeddings(['hello'], {
    actorUserId: scope.actorUserId,
    ...context,
    ...(funding === 'byok' ? { apiKey: 'fixture-user-key' } : {}),
  })
  expect(result.embeddings).toEqual([[1, 2]])
  expect(result.tokens).toEqual({ prompt: 3, total: 3 })
  expect(fetch).toHaveBeenCalledOnce()
  expect(fixture.execution).not.toHaveBeenCalled()
  expect(fixture.writes).toHaveLength(funding === 'account' ? 1 : 0)
  if (funding === 'byok') expect(result.cost.accountCost).toBeNull()
})

it.each(['copilot', 'title', 'wand'])(
  'accrues %s USD with the existing tier multiplier and Copilot subcounters',
  async (purpose) => {
    const reportedCost = await recordModelUsage({ ...scope, purpose }, usage, cost)
    expect(reportedCost).toEqual({ ...cost, total: 3.75 })
    expect(fixture.workspace).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'workspace',
      actorUserId: 'actor',
    })
    expect(fixture.enabled).toHaveBeenCalledOnce()
    expectCopilotCost(3.75)
    const write = fixture.writes[0]
    expect(write.table).toBe(userStats)
    expect(parameters(write.where)).toEqual(['owner'])
    expect(parameters(write.values.totalTokensUsed)).toEqual([15])
    expect(parameters(write.values.totalCopilotTokens)).toEqual([15])
    expect(fixture.threshold).toHaveBeenCalledExactlyOnceWith({
      billingContext: expect.objectContaining({ billingUserId: expect.any(String) }),
      userId: 'actor',
      workspaceId: 'workspace',
      workflowId: undefined,
    })
  }
)

it('charges workflow-scoped requests without a verified settlement execution', async () => {
  await recordModelUsage({ ...scope, purpose: 'workflow-provider' }, usage, cost)
  expect(parameters(fixture.writes[0].values.currentPeriodCost)).toEqual([1.25])
  expect(fixture.writes[0].values).not.toHaveProperty('totalCopilotCost')
  fixture.writes.length = 0
  await recordModelUsage(
    { ...scope, purpose: 'workflow-agent', workflowId: 'workflow' },
    usage,
    cost
  )
  expect(fixture.writes).toHaveLength(1)
  expect(parameters(fixture.writes[0].values.currentPeriodCost)).toEqual([1.25])
  expect(fixture.workflow).toHaveBeenCalledOnce()
})

it('persists owned attempts for the workflow, workspace and authenticated actor before deferring settlement', async () => {
  fixture.execution.mockResolvedValue([{ id: 'active-log' }])
  const ownedScope = { ...workflowScope, purpose: 'workflow-provider' }
  expect(await beginWorkflowModelUsage(ownedScope, 'attempt')).toBe(true)
  const reportedCost = await recordModelUsage(ownedScope, usage, cost, 'attempt')
  expect(reportedCost).toEqual(cost)
  expect(fixture.execution).toHaveBeenCalledTimes(2)
  const query = dialect.sqlToQuery(fixture.execution.mock.calls[0][0])
  expect(query.params).toEqual(['workflow', 'workspace', 'execution', 'actor'])
  expect(query.sql).toMatch(/"workflow_id" = \$1/)
  expect(query.sql).toMatch(/"workspace_id" = \$2/)
  expect(query.sql).toMatch(/"execution_id" = \$3/)
  expect(query.sql).toContain("->'environment'->>'userId' = $4")
  expect(fixture.executionData.billing.nativeUsage.attempt).toMatchObject({
    model: scope.model,
    cost,
    tokens: { prompt: 12, completion: 3, total: 15 },
  })
  expect(fixture.writes).toHaveLength(0)
  expect(fixture.workflow).toHaveBeenCalledOnce()
})

it('accrues model usage when no matching active execution exists', async () => {
  await recordModelUsage({ ...workflowScope, purpose: 'workflow-provider' }, usage, cost)
  expect(fixture.execution).toHaveBeenCalledOnce()
  expect(parameters(fixture.writes[0].values.currentPeriodCost)).toEqual([1.25])
  expect(parameters(fixture.writes[0].values.totalTokensUsed)).toEqual([15])
})

it.each([{ total: 0, status: 'reported' as const }, { total: 0 }, { total: 1.25 }])(
  'accepts an explicit complete USD cost %j',
  async (completeCost) => {
    await recordModelUsage(scope, usage, completeCost)
    expect(parameters(fixture.writes[0].values.currentPeriodCopilotCost)).toEqual([
      completeCost.total * 3,
    ])
  }
)

it.each(
  ['copilot', 'title', 'wand'].flatMap((purpose) =>
    unknownCosts.map((unknownCost) => ({ purpose, unknownCost }))
  )
)(
  'records Copilot calls and tokens without unknown USD increments: %j',
  async ({ purpose, unknownCost }) => {
    expect(await recordModelUsage({ ...scope, purpose }, usage, unknownCost)).toBe(unknownCost)

    expect(fixture.writes).toHaveLength(1)
    const write = fixture.writes[0]
    expect(parameters(write.values.totalCost)).toEqual([0])
    expect(parameters(write.values.currentPeriodCost)).toEqual([0])
    expect(parameters(write.values.totalTokensUsed)).toEqual([15])
    expect(parameters(write.values.totalCopilotTokens)).toEqual([15])
    expect(dialect.sqlToQuery(write.values.totalCopilotCalls).sql).toBe('total_copilot_calls + 1')
    expect(write.values).not.toHaveProperty('totalCopilotCost')
    expect(write.values).not.toHaveProperty('currentPeriodCopilotCost')
    expect(fixture.threshold).not.toHaveBeenCalled()
  }
)

it.each(unknownCosts)(
  'preserves rejection of unknown USD for non-Copilot calls: %j',
  async (unknownCost) => {
    await expect(
      recordModelUsage({ ...scope, purpose: 'workflow-provider' }, usage, unknownCost)
    ).rejects.toThrow('Model cost is unavailable')
    expect(fixture.writes).toEqual([])
    expect(fixture.transaction).not.toHaveBeenCalled()
  }
)

it.each([
  { status: 'reported' as const, total: Number.NaN },
  { status: 'reported' as const, total: -1 },
  { total: Number.POSITIVE_INFINITY },
  { status: 'partial' as const, total: -1 },
])(
  'refuses malformed reported totals rather than treating them as unknown: %j',
  async (invalidCost) => {
    await expect(recordModelUsage(scope, usage, invalidCost)).rejects.toThrow(
      'Model cost is unavailable'
    )
    expect(fixture.writes).toEqual([])
    expect(fixture.transaction).not.toHaveBeenCalled()
  }
)

it('completes successful native inference for a new unpriced Copilot model with billing enabled', async () => {
  const nativeScope = { ...scope, model: 'openai/new-unpriced-model' }
  const { accounting, run } = await nativeGeneration(nativeScope, 'generate')
  const response = await run()

  expect(response.text).toBe('Completed answer')
  await expect(accounting.verifyComplete()).resolves.toBeUndefined()
  expect(accounting.getUsage()).toEqual(usage)
  expect(accounting.getCost()).toMatchObject({ status: 'unavailable' })
  expect(accounting.getCost()).not.toHaveProperty('total')
  expect(fixture.writes).toHaveLength(1)
  expect(fixture.writes[0].values).not.toHaveProperty('totalCopilotCost')
})

it('skips billing admission and accrual when billing is disabled', async () => {
  fixture.enabled.mockResolvedValue(false)
  await assertModelUsageAllowed(scope)
  expect(await recordModelUsage(scope, usage, cost)).toBe(cost)
  expect(fixture.workspace).not.toHaveBeenCalled()
  expect(fixture.limits).not.toHaveBeenCalled()
  expect(fixture.transaction).not.toHaveBeenCalled()
})

it('uses the existing model-tier multiplier for direct account-funded model work', async () => {
  fixture.workspace.mockResolvedValue(
    context({ tier: { workflowModelCostMultiplier: '2' } as BillingTierRecord })
  )
  const report = await recordModelUsage({ ...scope, purpose: 'vision' }, usage, cost)
  expect(report).toEqual({ ...cost, total: 2.5 })
  expect(parameters(fixture.writes[0].values.currentPeriodCost)).toEqual([report.total])
})

it('reports BYOK standard costs without checking or debiting the Studio model balance', async () => {
  fixture.limits.mockResolvedValue({ isExceeded: true, message: 'Allowance exhausted' })
  const byok = { ...scope, funding: 'byok' as const }
  await expect(assertModelUsageAllowed(byok)).resolves.toBeUndefined()
  expect(await recordModelUsage(byok, usage, cost)).toEqual({ ...cost, accountCost: null })
  expect(await recordModelUsage(byok, usage, { status: 'unavailable' })).toEqual({
    status: 'unavailable',
    accountCost: null,
  })
  expect(fixture.enabled).not.toHaveBeenCalled()
  expect(fixture.limits).not.toHaveBeenCalled()
  expect(fixture.workspace).not.toHaveBeenCalled()
  expect(fixture.transaction).not.toHaveBeenCalled()
})

it('persists native dollar reports using the same Studio-tier amount as account usage', async () => {
  const observed = { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 }
  const { accounting, run } = await nativeGeneration(scope, 'generate', observed)
  const response = await run()
  const report = accounting.getCost()
  expect(report).toMatchObject({
    input: expect.closeTo(0.006, 12),
    output: expect.closeTo(0.0024, 12),
    total: expect.closeTo(0.0084, 12),
    currency: 'USD',
  })
  const assistant = response.messages.find((message) => message.role === 'assistant')!
  expect(projectNativeMessage(assistant).cost).toEqual(report)
  expectCopilotCost(report.total)
})

it('persists standard BYOK prices through native generation when the Studio balance is exhausted', async () => {
  fixture.limits.mockResolvedValue({ isExceeded: true, message: 'Allowance exhausted' })
  const nativeScope = { ...scope, funding: 'byok' as const }
  const { accounting, run } = await nativeGeneration(nativeScope, 'generate', {
    inputTokens: 1000,
    outputTokens: 100,
    totalTokens: 1100,
  })
  const response = await run()
  const report = accounting.getCost()
  expect(report).toMatchObject({ total: 0.0028, accountCost: null })
  const assistant = response.messages.find((message) => message.role === 'assistant')!
  expect(projectNativeMessage(assistant).cost).toMatchObject({ total: 0.0028 })
  expect(fixture.writes).toEqual([])
  expect(fixture.limits).not.toHaveBeenCalled()
  expect(fixture.workspace).not.toHaveBeenCalled()
})

it('does not claim an account charge when its required ledger is missing', async () => {
  fixture.transaction.mockImplementationOnce(async (operation) =>
    operation({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [] }) }) }),
    })
  )
  await expect(recordModelUsage(scope, usage, cost)).rejects.toThrow('billing ledger is missing')
  expect(fixture.writes).toEqual([])
  expect(fixture.threshold).not.toHaveBeenCalled()
})

it('rejects usage-limit exhaustion for the resolved scope before model admission', async () => {
  fixture.limits.mockResolvedValue({ isExceeded: true, message: 'Allowance exhausted' })
  await expect(assertModelUsageAllowed(scope)).rejects.toMatchObject({ status: 402 })
  expect(fixture.limits).toHaveBeenCalledExactlyOnceWith({
    billingContext: expect.objectContaining({ billingUserId: expect.any(String) }),
    userId: 'owner',
    workspaceId: 'workspace',
    workflowId: undefined,
  })
})

describe('native inference admission through the existing usage monitor', () => {
  beforeEach(async () => {
    const monitor = await vi.importActual<typeof import('./calculations/usage-monitor')>(
      './calculations/usage-monitor'
    )
    fixture.limits.mockImplementation(monitor.checkServerSideUsageLimits)
    fixture.personalUsage.mockResolvedValue({ currentUsage: 0, limit: 100, percentUsed: 0 })
    fixture.organizationLedger.mockResolvedValue({ currentPeriodCost: 0, billingBlocked: false })
    fixture.memberLedger.mockResolvedValue({ currentPeriodCost: 0 })
  })

  it('charges a local document to its admitted payer and enforces spending before another embedding', async () => {
    const fetch = nativeEmbeddingTransport()
    const billingContext = context()
    fixture.execution.mockResolvedValue([{ embeddingModel: 'openai/text-embedding-3-small' }])
    const run = (documentId: string) =>
      executeDocumentProcessingJob(
        {
          id: `document_processing:${documentId}:req`,
          payload: {
            documentId,
            knowledgeBaseId: 'kb',
            requestId: 'req',
            workspaceId: 'workspace',
            userId: 'actor',
            billingContext,
            docData: {
              filename: 'a.txt',
              fileUrl: 'data:text/plain,hello',
              fileSize: 5,
              mimeType: 'text/plain',
            },
            processingOptions: { chunkSize: 512, minCharactersPerChunk: 1, chunkOverlap: 0 },
          },
        },
        undefined,
        'local-nonce'
      )
    await run('first')
    const [write] = fixture.writes
    expect(write.table).toBe(userStats)
    expect(parameters(write.where)).toEqual(['owner'])
    expect(parameters(write.values.currentPeriodCost)[0]).toBeGreaterThan(0)
    expect(parameters(write.values.totalTokensUsed)).toEqual([3])
    fixture.personalUsage.mockResolvedValueOnce({ currentUsage: 100, limit: 100, percentUsed: 100 })
    await expect(run('second')).rejects.toMatchObject({ status: 402 })
    expect(fixture.limits).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'owner', billingContext })
    )
    expect(fixture.workspace).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
    expect(fixture.writes).toHaveLength(1)
  })

  it.each([
    { ownerUsage: 100, collaboratorUsage: 0, exceeded: true },
    { ownerUsage: 0, collaboratorUsage: 100, exceeded: false },
  ])('checks the charged owner rather than the collaborator: %j', async (scenario) => {
    fixture.personalUsage.mockImplementation(async (userId: string) => ({
      currentUsage: userId === 'owner' ? scenario.ownerUsage : scenario.collaboratorUsage,
      limit: 100,
      percentUsed: userId === 'owner' ? scenario.ownerUsage : scenario.collaboratorUsage,
    }))
    if (scenario.exceeded) {
      const native = await nativeGeneration(scope, 'stream')
      await expect(native.run()).rejects.toThrow()
      await expect(native.accounting.verifyComplete()).rejects.toMatchObject({ status: 402 })
      expect(native.contact).not.toHaveBeenCalled()
      expect(fixture.writes).toHaveLength(0)
    } else {
      await assertModelUsageAllowed(scope)
      await recordModelUsage(scope, usage, cost)
      expect(parameters(fixture.writes[0].where)).toEqual(['owner'])
      expect(fixture.threshold).toHaveBeenCalledWith({
        billingContext: expect.objectContaining({ billingUserId: expect.any(String) }),
        userId: 'actor',
        workspaceId: 'workspace',
        workflowId: undefined,
      })
    }
    expect(fixture.personalUsage).toHaveBeenCalledExactlyOnceWith('owner')
    expect(fixture.workspace).toHaveBeenCalledWith({
      workspaceId: 'workspace',
      actorUserId: 'actor',
    })
  })

  it.each(['personal', 'workflow', 'organization', 'organization_member'] as const)(
    'uses the existing %s billing scope for admission and accrual',
    async (kind) => {
      const request = {
        ...scope,
        workspaceId: kind === 'personal' || kind === 'workflow' ? undefined : scope.workspaceId,
        ...(kind === 'workflow' ? { workflowId: 'workflow' } : {}),
      }
      const billing = context(
        kind === 'personal'
          ? {
              workspaceId: null,
              billingUserId: 'actor',
              billingOwner: { type: 'user', userId: 'actor' },
              scopeId: 'actor',
            }
          : kind.startsWith('organization')
            ? {
                billingUserId: 'member',
                billingOwner: { type: 'organization', organizationId: 'org' },
                scopeId: 'org',
                scopeType: kind as 'organization' | 'organization_member',
              }
            : {}
      )
      fixture.workspace.mockResolvedValue(billing)
      fixture.workflow.mockResolvedValue(billing)
      await assertModelUsageAllowed(request)
      await recordModelUsage(request, usage, cost)
      if (kind.startsWith('organization')) {
        expect(fixture.personalUsage).not.toHaveBeenCalled()
        expect(fixture.organizationLedger).toHaveBeenCalledExactlyOnceWith('org')
        expect(fixture.writes[0].table).toBe(organizationBillingLedger)
        if (kind === 'organization_member') {
          expect(fixture.memberLedger).toHaveBeenCalledExactlyOnceWith('org', 'member')
          expect(parameters(fixture.writes[1].where)).toEqual(['org', 'member'])
        } else expect(fixture.memberLedger).not.toHaveBeenCalled()
      } else {
        expect(fixture.personalUsage).toHaveBeenCalledExactlyOnceWith(billing.billingUserId)
        expect(parameters(fixture.writes[0].where)).toEqual([billing.billingUserId])
      }
      expect(fixture.limits).toHaveBeenCalledExactlyOnceWith({
        billingContext: expect.objectContaining({ billingUserId: expect.any(String) }),
        userId: billing.billingUserId,
        workspaceId: request.workspaceId,
        workflowId: request.workflowId,
      })
    }
  )
})

it('does not admit an aborted request while resolving disabled billing', async () => {
  const controller = new AbortController()
  fixture.enabled.mockImplementationOnce(async () => {
    controller.abort()
    return false
  })
  await expect(assertModelUsageAllowed({ ...scope, signal: controller.signal })).rejects.toBe(
    controller.signal.reason
  )
  expect(fixture.limits).not.toHaveBeenCalled()
  expect(fixture.workspace).not.toHaveBeenCalled()
})
