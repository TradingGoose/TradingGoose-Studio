/** @vitest-environment node */

import { db } from '@tradinggoose/db'
import { getTableName, SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkInternalAuth } from '@/lib/auth/hybrid'
import { verifyInternalTokenDetailed } from '@/lib/auth/internal-token'
import { checkServerSideUsageLimits } from '@/lib/billing/calculations/usage-monitor'
import { getOrganizationBillingData } from '@/lib/billing/core/organization'
import { beginWorkflowModelUsage, recordModelUsage } from '@/lib/billing/model-usage'
import {
  type BillingTierRecord,
  getSubscriptionBillingScope,
  type SubscriptionWithTier,
} from '@/lib/billing/tiers'
import { accrueUserUsageCost, closeUsagePeriod } from '@/lib/billing/usage-accrual'
import type { WorkspaceBillingContext } from '@/lib/billing/workspace-billing'
import { resolveExecutionBillingContext } from '@/lib/billing/workspace-billing'
import { executionLogger } from '@/lib/logs/execution/logger'
import { dispatchWorkflowPauseNotifications } from '@/lib/workflows/human-in-the-loop/notifications'
import { POST as functionPost } from '@/app/api/function/execute/route'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { saveExecutionContext } from '@/executor/checkpoint'
import { FunctionBlockHandler } from '@/executor/handlers/function/function-handler'

const f = vi.hoisted(() => ({
  billingEnabled: true,
  tables: {} as Record<string, any[]>,
  runtime: vi.fn(),
}))
const dialect = new PgDialect()
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
const matches = (row: any, condition?: SQL) => {
  if (!condition) return true
  const query = dialect.sqlToQuery(condition)
  if (
    query.sql.includes("->'environment'->>'userId' =") &&
    row.executionData.environment.userId !== query.params.at(-1)
  )
    return false
  const terms = [...query.sql.matchAll(/"(\w+)"\."(\w+)" = \$(\d+)/g)]
  return terms.every(([, , field, n]) => row[camel(field)] === query.params[Number(n) - 1])
}
function project(row: any, fields?: Record<string, any>) {
  if (!fields) return structuredClone(row)
  const expressions: Record<string, unknown> = {
    workspacePermission: row.workspacePermission,
    billing: row.executionData?.billing,
  }
  return Object.fromEntries(
    Object.entries(fields).map(([key, col]) => [
      key,
      col instanceof SQL ? expressions[key] : row[camel(col.name)],
    ])
  )
}
function mutation(write: (fields?: Record<string, any>) => any[]) {
  const returning = async (fields?: Record<string, any>) => write(fields)
  return {
    returning,
    then: (resolve: any, reject: any) => returning().then(resolve, reject),
  }
}
function connection() {
  return {
    execute: async (statement: SQL) => {
      const { sql, params } = dialect.sqlToQuery(statement)
      const [a, b, c, d] = params.map(Number)
      if (sql.includes('trim_scale'))
        return [{ currentPeriodCost: String(a + b), currentPeriodCopilotCost: String(c + d) }]
      if (sql.includes('round(')) return [{ amount: b ? a / b : 0 }]
      if (sql.includes('>= cap')) return [{ cap: b, exceeded: a >= b }]
      return []
    },
    select: (fields?: Record<string, any>) => {
      let table = ''
      let where: SQL | undefined
      const q: any = {
        from: (value: any) => {
          table = getTableName(value)
          return q
        },
        where: (condition: SQL) => {
          where = condition
          return q
        },
        limit: () => q,
        innerJoin: () => q,
        leftJoin: () => q,
        for: () => q,
        orderBy: () => q,
        then: (resolve: any, reject: any) =>
          Promise.resolve()
            .then(() => {
              if (fields?.cap) {
                const [base, seats] = dialect.sqlToQuery(fields.cap).params.map(Number)
                return [{ cap: String(base * seats) }]
              }
              const rows = (f.tables[table] ?? [])
                .filter((row) => matches(row, where))
                .map((row) => project(row, fields))
              return rows
            })
            .then(resolve, reject),
      }
      return q
    },
    update: (value: any) => ({
      set: (updates: any) => ({
        where: (condition: SQL) => {
          return mutation(() => {
            const rows = f.tables[getTableName(value)].filter((row) => matches(row, condition))
            for (const row of rows)
              for (const [key, entry] of Object.entries(updates)) {
                if (entry instanceof SQL) {
                  const query = dialect.sqlToQuery(entry)
                  row[key] = query.sql.includes(' + ')
                    ? Number(row[key]) + Number(query.params[0] ?? 1)
                    : row[camel([...query.sql.matchAll(/"(\w+)"/g)].at(-1)![1])]
                } else row[key] = structuredClone(entry)
              }
            return rows
          })
        },
      }),
    }),
    insert: (value: any) => ({
      values: (row: any) => {
        let ignore = false
        const insert = () => {
          const table = getTableName(value)
          const rows = f.tables[table]
          if (rows.some((r) => r.userId === row.userId)) {
            if (ignore) return []
            throw new Error('Duplicate key')
          }
          const stored = JSON.parse(JSON.stringify(row))
          rows.push({
            currentPeriodCost: '0',
            currentPeriodCopilotCost: '0',
            totalCost: '0',
            ...stored,
          })
          return [row]
        }
        return {
          ...mutation(insert),
          onConflictDoNothing() {
            ignore = true
            return this
          },
        }
      },
    }),
  }
}
vi.mock('@tradinggoose/db', async () => ({
  ...(await vi.importActual('@tradinggoose/db/schema')),
  db: {
    ...connection(),
    transaction: async (write: any) => {
      const before = structuredClone(f.tables)
      try {
        return await write(connection())
      } catch (error) {
        f.tables = before
        throw error
      }
    },
  },
}))
vi.mock('@/lib/yjs/server/bootstrap-review-target', () => ({
  readSavedEntityFieldsForExecution: async () => ({
    codeText: 'return 1',
    schemaText: JSON.stringify({
      type: 'function',
      function: { parameters: { type: 'object', properties: {} } },
    }),
  }),
}))
vi.mock('@/lib/redis', () => ({ getRedisClient: () => null, getRedisStorageMode: () => 'local' }))
vi.mock('@/lib/yjs/server/entity-loaders', () => ({
  readEntityListMembersFromDb: async () => [{ id: 'notify', name: 'Notify' }],
}))
vi.mock('@/lib/auth/hybrid', () => ({
  AuthType: { API_KEY: 'api_key', INTERNAL_JWT: 'internal_jwt' },
  checkInternalAuth: vi.fn(async () => ({ success: true, userId: 'actor' })),
}))
vi.mock('@/lib/billing', () => ({
  checkServerSideUsageLimits: async () => ({ isExceeded: false }),
}))
vi.mock('@/lib/indicators/custom/operations', () => ({
  listCustomIndicatorRuntimeEntries: async () => [],
}))
vi.mock('@/lib/indicators/default/runtime', () => ({ DEFAULT_INDICATOR_RUNTIME_ENTRIES: [] }))
vi.mock('@/app/api/function/code-resolution', () => ({
  resolveCodeVariables: (code: string) => ({ resolvedCode: code, contextVariables: {} }),
}))
vi.mock('@/app/api/function/typescript-utils', () => ({
  findFunctionPineDisallowedReason: async () => null,
  transpileTypeScriptCode: async (code: string) => code,
  extractJavaScriptImports: (remainingCode: string) => ({
    remainingCode,
    imports: '',
    importLineCount: 0,
  }),
}))
vi.mock('@/app/api/function/e2b-execution', () => ({ executeFunctionWithRuntimeGate: f.runtime }))
vi.mock('@/app/api/monitors/reconcile', () => ({ notifyMonitorsReconcile: async () => {} }))
vi.mock('@/lib/billing/settings', () => ({
  isBillingEnabledForRuntime: async () => f.billingEnabled,
  getResolvedBillingSettings: async () => ({ billingEnabled: f.billingEnabled }),
}))
const tier = {
  id: 'payg',
  ownerType: 'user',
  usageScope: 'individual',
  displayName: 'PAYG',
  stripeMonthlyPriceId: 'price_tier',
  includedUsageLimitUsd: '5',
} as BillingTierRecord
const original = () => {
  const sub = {
    id: 'local',
    referenceType: 'user',
    referenceId: 'actor',
    stripeSubscriptionId: 'sub_old',
    stripeCustomerId: 'cus',
    status: 'active',
    seats: null,
    periodStart: new Date('2026-01-01'),
    periodEnd: new Date('2026-02-01'),
    metadata: null,
    tier,
  } as SubscriptionWithTier
  return { ...sub, metadata: { usageSubscription: sub } }
}
const close = () =>
  db.transaction((tx) => closeUsagePeriod(f.tables.subscription[0].metadata.usageSubscription, tx))
const receipt = () => Object.values(f.tables.subscription[0].metadata.usageSettlements)[0] as any
const actorContext = (userId = 'actor') =>
  ({
    subscription: original(),
    workspaceId: null,
    rates: { workflowExecutionChargeUsd: 0, functionExecutionChargeUsd: 0 },
    tier,
    billingOwner: { type: 'user', userId },
    billingUserId: userId,
    actorUserId: userId,
    scopeType: 'user',
    scopeId: userId,
  }) as const

const charge = (billingContext: WorkspaceBillingContext, cost: number) =>
  accrueUserUsageCost({ userId: 'actor', billingContext, cost, reason: 'late' })

const savedOutput = {
  success: true,
  result: { completed: 1 },
  stdout: 'saved output',
  executionTime: 2000,
  userCodeStartLine: 3,
}
beforeEach(() => {
  vi.clearAllMocks()
  f.billingEnabled = true
  f.runtime.mockReset().mockResolvedValue(savedOutput)
  f.tables = {
    subscription: [original()],
    system_billing_tier: [tier],
    user_stats: [
      {
        userId: 'actor',
        currentPeriodCost: '13',
        totalCost: '13',
        currentPeriodCopilotCost: '0',
        totalCopilotCost: '0',
        totalCopilotCalls: 0,
        totalCopilotTokens: 0,
        totalTokensUsed: 0,
        billedOverageThisPeriod: '0',
        grantedOnboardingAllowanceUsd: '7',
      },
    ],
    organization_billing_ledger: [],
    organization_member_billing_ledger: [],
    workflow_execution_logs: [],
    idempotency_key: [],
    workspace: [{ id: 'workspace', billingOwnerType: 'user' }],
    permissions: [
      { userId: 'actor', entityType: 'workspace', entityId: 'workspace', permissionType: 'write' },
    ],
    workflow: [],
    organization: [{ id: 'team', stripeCustomerId: 'cus' }],
  }
})
function teamContext(usageScope = 'pooled', balance = '1'): any {
  const sub = f.tables.subscription[0]
  Object.assign(sub, {
    referenceType: 'organization',
    referenceId: 'team',
    tier: { ...tier, ownerType: 'organization', usageScope },
  })
  sub.metadata.usageSubscription = { ...sub, metadata: null }
  f.tables.system_billing_tier = [sub.tier]
  f.tables.organization_billing_ledger.push({
    organizationId: 'team',
    currentPeriodCost: balance,
    currentPeriodCopilotCost: '0',
    totalCost: balance,
    billedOverageThisPeriod: '0',
  })
  const { scopeId, scopeType } = getSubscriptionBillingScope('actor', sub)
  return {
    subscription: structuredClone(sub),
    tier: sub.tier,
    billingOwner: { type: 'organization', organizationId: 'team' },
    billingUserId: 'actor',
    actorUserId: 'actor',
    scopeId,
    scopeType,
  }
}

describe.each(['personal', 'pooled', 'individual'])('%s spending limits', (scope) => {
  it.each([false, true])(
    'checks the current payer block and still records admitted usage (retained=%s)',
    async (retained) => {
      const personal = scope === 'personal'
      const billingContext = personal ? actorContext() : teamContext(scope, '4')
      const [payer] = personal ? f.tables.user_stats : f.tables.organization_billing_ledger
      payer.currentPeriodCost = '4'
      if (scope === 'individual') {
        f.tables.organization_member_billing_ledger.push({ ...payer, userId: 'actor' })
        payer.currentPeriodCost = '9'
      }
      if (retained) await close()
      const check = () => checkServerSideUsageLimits({ billingContext, userId: 'actor' })
      if (!personal) f.tables.user_stats[0].billingBlocked = true
      await expect(check()).resolves.toMatchObject({ limit: 5, currentUsage: 4, isExceeded: false })
      if (!personal) f.tables.user_stats[0].billingBlocked = false
      payer.billingBlocked = true
      await expect(check()).resolves.toMatchObject({ limit: 0, currentUsage: 4, isExceeded: true })
      await charge(billingContext, 1)
      await expect(check()).resolves.toMatchObject({ limit: 0, currentUsage: 5, isExceeded: true })
      payer.billingBlocked = false
      await expect(check()).resolves.toMatchObject({ limit: 5, currentUsage: 5, isExceeded: true })

      f.billingEnabled = false
      const unlimited = { limit: Number.MAX_SAFE_INTEGER, isExceeded: false }
      await expect(check()).resolves.toEqual({ ...unlimited, currentUsage: personal ? 14 : 5 })
      payer.billingBlocked = true
      await expect(charge(billingContext, 2)).resolves.toMatchObject({
        currentUsageBefore: 5,
        currentUsageAfter: 7,
      })
      await expect(check()).resolves.toEqual({ ...unlimited, currentUsage: personal ? 16 : 7 })
      if (retained) expect(Number(payer.currentPeriodCost)).toBe(0)
      if (!personal) expect(f.tables.user_stats[0].totalCost).toBe('13')

      f.billingEnabled = true
      await expect(check()).resolves.toMatchObject({ limit: 0, currentUsage: 7, isExceeded: true })
      payer.billingBlocked = false
      await expect(check()).resolves.toMatchObject({ limit: 5, currentUsage: 7, isExceeded: true })
    }
  )
})

it('ignores payment blocks when billing is disabled', async () => {
  f.billingEnabled = false
  f.tables.user_stats[0].billingBlocked = true
  for (const billingContext of [undefined, null, actorContext()]) {
    await expect(
      checkServerSideUsageLimits({ userId: 'actor', billingContext })
    ).resolves.toMatchObject({
      currentUsage: billingContext ? 13 : 0,
      limit: Number.MAX_SAFE_INTEGER,
      isExceeded: false,
    })
  }
})

it('reports team usage when billing is disabled even after team deletion', async () => {
  const billingContext = teamContext()
  f.tables.organization_billing_ledger[0].billingBlocked = true
  f.billingEnabled = false
  const check = () => checkServerSideUsageLimits({ userId: 'actor', billingContext })
  const expected = { currentUsage: 1, limit: Number.MAX_SAFE_INTEGER, isExceeded: false }
  await expect(check()).resolves.toMatchObject(expected)
  await close()
  f.tables.organization = []
  f.tables.organization_billing_ledger = []
  await expect(check()).resolves.toMatchObject(expected)
})

it('records measured overage without recording a payment', async () => {
  const billingContext = teamContext('pooled', '55')
  Object.assign(f.tables.subscription[0], { seats: 10, billingTierId: tier.id })
  const [payer] = f.tables.organization_billing_ledger
  Object.assign(payer, { billedOverageThisPeriod: '3', billingBlocked: true })
  await charge(billingContext, 1)
  await expect(
    checkServerSideUsageLimits({ billingContext, userId: 'actor' })
  ).resolves.toMatchObject({
    currentUsage: 56,
    limit: 0,
    isExceeded: true,
  })
  const report = await getOrganizationBillingData('team')
  expect(report).toMatchObject({
    totalCurrentUsage: 56,
    totalUsageLimit: 50,
    billedOverageThisPeriod: 3,
    billingBlocked: true,
  })
})

it.each([0, 2])('records late team cost %s only in the original period', async (cost) => {
  const context = teamContext()
  await close()
  await charge(context, cost)
  expect(receipt()).toMatchObject({ currentPeriodCost: String(1 + cost), billedOverage: '0' })
  expect(Number(f.tables.organization_billing_ledger[0].currentPeriodCost)).toBe(0)
})

it('settles individual team actors without inventing seats or personal charges', async () => {
  teamContext('individual', '18')
  f.tables.organization_member_billing_ledger.push(
    {
      organizationId: 'team',
      userId: 'guest',
      currentPeriodCost: '13',
      currentPeriodCopilotCost: '0',
    },
    {
      organizationId: 'team',
      userId: 'former',
      currentPeriodCost: '5',
      currentPeriodCopilotCost: '0',
    }
  )
  await close()
  expect(receipt().memberCosts).toMatchObject({
    guest: { currentPeriodCost: '13' },
    former: { currentPeriodCost: '5' },
  })
  expect(f.tables.user_stats[0].currentPeriodCost).toBe('13')
})
function workflowLog(context: unknown, baseCharge: number, endedAt: Date | null = null) {
  const quote = { enabled: true, baseCharge, modelMultiplier: 1 }
  const billing = { context, counted: true, quote }
  f.tables.workflow_execution_logs.push({
    id: 'parent',
    executionId: 'parent',
    trigger: 'manual',
    endedAt,
    workflowId: 'wf',
    workspaceId: 'ws',
    executionData: { environment: { userId: 'actor' }, billing },
  })
  f.tables.workflow.push({ id: 'wf', workspaceId: 'ws', workspacePermission: 'admin' })
}

it.each(['pooled', 'individual'])(
  'settles a late %s measurement once after team deletion',
  async (scope) => {
    const context = teamContext(scope, '4')
    if (scope === 'individual')
      f.tables.organization_member_billing_ledger.push({
        organizationId: 'team',
        userId: 'other',
        currentPeriodCost: '4',
        currentPeriodCopilotCost: '0',
      })
    workflowLog(context, 0)
    const request = {
      actorUserId: 'actor',
      workspaceId: 'ws',
      workflowId: 'wf',
      executionId: 'parent',
      runId: 'attempt',
      model: 'model',
      funding: 'account',
      purpose: 'workflow',
    } as const
    await beginWorkflowModelUsage(request, request.runId)
    await close()
    f.tables.organization = []
    f.tables.organization_billing_ledger = []
    f.tables.organization_member_billing_ledger = []
    f.tables.workflow_execution_logs[0].endedAt = new Date()
    const complete = () => recordModelUsage(request, { totalTokens: 12 }, { total: 7 })
    await complete()
    await complete()
    expect(receipt()).toMatchObject({ currentPeriodCost: '11', billedOverage: '0' })
    if (scope === 'individual') expect(receipt().memberCosts.actor.currentPeriodCost).toBe('7')
    expect(f.tables.workflow_execution_logs[0].executionData.billing).toMatchObject({
      accountedCost: 7,
      accountedTokens: 12,
    })
    expect(f.tables.organization_billing_ledger).toEqual([])
    expect(f.tables.organization_member_billing_ledger).toEqual([])
    expect(f.tables.user_stats[0].totalCost).toBe('13')
  }
)

it('cannot switch the admitted personal payer or Customer before recording', async () => {
  const context = actorContext()
  for (const billingContext of [
    { ...context, billingUserId: 'other' },
    { ...context, subscription: { ...context.subscription, referenceId: 'other' } },
    { ...context, subscription: { ...context.subscription, referenceType: 'organization' } },
    { ...context, subscription: { ...context.subscription, stripeCustomerId: 'other' } },
  ] satisfies WorkspaceBillingContext[])
    await expect(charge(billingContext, 7)).rejects.toThrow(
      /Invalid admitted billing owner|no settlement receipt/
    )
  expect(f.tables.user_stats[0].totalCost).toBe('13')
})

it('rejects a missing live ledger and a mismatched retained Customer', async () => {
  const billingContext = teamContext()
  await close()
  f.tables.organization_billing_ledger = []
  await expect(charge(billingContext, 7)).rejects.toThrow('billing ledger is missing')
  f.tables.organization = []
  billingContext.subscription.stripeCustomerId = 'other'
  await expect(charge(billingContext, 7)).rejects.toThrow('no settlement receipt')
  expect(receipt().currentPeriodCost).toBe('1')
})

it('rejects another actor before a Function can use the captured parent quote', async () => {
  workflowLog(actorContext(), 0.25)
  await expect(
    resolveExecutionBillingContext({
      workspaceId: 'ws',
      executionId: 'parent',
      actorUserId: 'other',
    })
  ).rejects.toThrow('Workflow billing receipt not found')
})

it.each([undefined, 'approval-2'])(
  'bills a signed Function block or approval tool separately from its parent and model (%s)',
  async (currentVirtualBlockId) => {
    const ctx = {
      ...createMockContext({ workflowId: 'wf', workspaceId: 'ws', currentVirtualBlockId }),
      userId: 'actor',
      executionId: 'parent',
    }
    const block = ctx.workflow.blocks[1]
    ctx.workflow.loops.loop = { id: 'loop', nodes: [block.id], iterations: 3 }
    ctx.loopIterations.set('loop', 2)
    const context = {
      ...actorContext(),
      workspaceId: 'ws',
      rates: { functionExecutionChargeUsd: 0.1 },
    }
    workflowLog(context, 0.25)
    const billing = f.tables.workflow_execution_logs[0].executionData.billing
    billing.nativeUsage = {
      measured: { tokens: { total: 2 }, cost: { total: 2, status: 'reported' } },
    }
    f.tables.member = [{ organizationId: 'team', userId: 'actor', role: 'admin' }]
    f.tables.workspace.push({
      id: 'ws',
      billingOwnerType: 'organization',
      billingOwnerOrganizationId: 'team',
    })
    const auth = await vi.importActual<typeof import('@/lib/auth/hybrid')>('@/lib/auth/hybrid')
    vi.mocked(checkInternalAuth).mockImplementationOnce(auth.checkInternalAuth)
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost')
    vi.stubEnv('INTERNAL_API_SECRET', 'test-function-block-signature-secret')
    let request!: NextRequest
    let response!: Response
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      request = new NextRequest(new Request(input, init))
      response = await functionPost(new NextRequest(request.clone()))
      return response.clone()
    })
    try {
      if (currentVirtualBlockId?.includes('approval')) {
        await dispatchWorkflowPauseNotifications(
          {
            workflow: ctx.workflow,
            context: saveExecutionContext(ctx),
            currentBlockStates: {},
            iteration: 2,
            finalOutput: {},
          },
          [
            {
              id: currentVirtualBlockId,
              blockId: block.id,
              blockName: 'Approval',
              kind: 'human',
              displayData: {},
              inputFormat: [],
              notification: [{ toolId: 'custom_notify' }],
            },
          ]
        )
      } else await new FunctionBlockHandler().execute(block, { code: 'return 1' }, ctx)
      expect(request.nextUrl.pathname).toBe('/api/function/execute')
      const token = await verifyInternalTokenDetailed(
        request.headers.get('authorization')!.slice(7)
      )
      expect(token.workflowExecution).toMatchObject({
        parentWorkflowId: 'wf',
        parentExecutionId: 'parent',
        parentBlockId: currentVirtualBlockId ?? 'block1:loop:2',
      })
      const result = await response.json()
      expect(result).toMatchObject({
        success: true,
        output: { result: { completed: 1 }, stdout: 'saved output' },
      })
      expect(f.runtime).toHaveBeenCalledOnce()
      expect(f.tables.user_stats[0].totalCost).toBeCloseTo(13.2)
      await executionLogger.settleWorkflowExecutionUsage(ctx.executionId)
      await executionLogger.settleWorkflowExecutionUsage(ctx.executionId)
      expect(f.tables.user_stats[0].totalCost).toBeCloseTo(15.45)
      expect(f.tables.user_stats[0].totalTokensUsed).toBe(2)
      expect(f.tables.organization_billing_ledger).toEqual([])
    } finally {
      transport.mockRestore()
      vi.unstubAllEnvs()
    }
  }
)
