/** @vitest-environment node */

import '../native-billing.fixture'

import { db } from '@tradinggoose/db'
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
import {
  resolveExecutionBillingContext,
  type WorkspaceBillingContext,
} from '@/lib/billing/workspace-billing'
import { cleanupExpiredIdempotencyKeys } from '@/lib/idempotency'
import { executionLogger } from '@/lib/logs/execution/logger'
import { dispatchWorkflowPauseNotifications } from '@/lib/workflows/human-in-the-loop/notifications'
import { POST as functionPost } from '@/app/api/function/execute/route'
import { createMockContext } from '@/executor/__test-utils__/executor-mocks'
import { saveExecutionContext } from '@/executor/checkpoint'
import { FunctionBlockHandler } from '@/executor/handlers/function/function-handler'
import { event, f, ledger, stripeObject, usageCosts } from '../native-billing.fixture'

const runtime = vi.hoisted(() => vi.fn())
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
vi.mock('@/app/api/function/e2b-execution', () => ({ executeFunctionWithRuntimeGate: runtime }))
vi.mock('@/app/api/monitors/reconcile', () => ({ notifyMonitorsReconcile: async () => {} }))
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
const actorContext = () =>
  ({
    subscription: original(),
    workspaceId: null,
    rates: { workflowExecutionChargeUsd: 0, functionExecutionChargeUsd: 0 },
    tier,
    billingOwner: { type: 'user', userId: 'actor' },
    billingUserId: 'actor',
    actorUserId: 'actor',
    scopeType: 'user',
    scopeId: 'actor',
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
  f.currentSubscriptions.set('sub_old', stripeObject(event('cus', 'sub_old')))
  runtime.mockReset().mockResolvedValue(savedOutput)
  f.tables = {
    subscription: [original()],
    system_billing_tier: [tier],
    user_stats: [
      {
        userId: 'actor',
        ...usageCosts('13', '0'),
        totalCost: '13',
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
    organization: [{ id: 'team', stripeCustomerId: 'cus', orgUsageLimit: null }],
  }
})
function teamContext(usageScope = 'pooled', balance = '1'): any {
  const sub = original()
  Object.assign(sub, {
    referenceType: 'organization',
    referenceId: 'team',
    seats: 1,
    tier: { ...tier, ownerType: 'organization', usageScope },
  })
  sub.metadata.usageSubscription = { ...sub, metadata: null }
  f.tables.subscription = [sub]
  f.tables.system_billing_tier = [sub.tier]
  f.tables.organization_billing_ledger.push({
    organizationId: 'team',
    ...usageCosts(balance, '0'),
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
      const payer = () => ledger(personal ? 'user' : 'organization')
      payer().currentPeriodCost = '4'
      if (scope === 'individual') {
        f.tables.organization_member_billing_ledger.push({ ...payer(), userId: 'actor' })
        payer().currentPeriodCost = '9'
      }
      if (retained) await close()
      const check = () => checkServerSideUsageLimits({ billingContext, userId: 'actor' })
      if (!personal) f.tables.user_stats[0].billingBlocked = true
      await expect(check()).resolves.toMatchObject({ limit: 5, currentUsage: 4, isExceeded: false })
      if (!personal) f.tables.user_stats[0].billingBlocked = false
      payer().billingBlocked = true
      await expect(check()).resolves.toMatchObject({ limit: 0, currentUsage: 4, isExceeded: true })
      await charge(billingContext, 1)
      await expect(check()).resolves.toMatchObject({ limit: 0, currentUsage: 5, isExceeded: true })
      payer().billingBlocked = false
      await expect(check()).resolves.toMatchObject({ limit: 5, currentUsage: 5, isExceeded: true })

      f.billingEnabled = false
      const unlimited = { limit: Number.MAX_SAFE_INTEGER, isExceeded: false }
      await expect(check()).resolves.toEqual({ ...unlimited, currentUsage: personal ? 14 : 5 })
      payer().billingBlocked = true
      await expect(charge(billingContext, 2)).resolves.toMatchObject({
        currentUsageBefore: 5,
        currentUsageAfter: 7,
      })
      await expect(check()).resolves.toEqual({ ...unlimited, currentUsage: personal ? 16 : 7 })
      if (retained) expect(Number(payer().currentPeriodCost)).toBe(0)
      if (!personal) expect(f.tables.user_stats[0].totalCost).toBe('13')

      f.billingEnabled = true
      await expect(check()).resolves.toMatchObject({ limit: 0, currentUsage: 7, isExceeded: true })
      payer().billingBlocked = false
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

const memberBalance = (userId: string, cost: string) => ({
  organizationId: 'team',
  userId,
  ...usageCosts(cost, '0'),
})

it('settles individual team actors without inventing seats or personal charges', async () => {
  teamContext('individual', '18')
  f.tables.organization_member_billing_ledger.push(
    memberBalance('guest', '13'),
    memberBalance('former', '5')
  )
  await close()
  expect(receipt().memberCosts).toMatchObject({
    guest: { currentPeriodCost: '13' },
    former: { currentPeriodCost: '5' },
  })
  expect(f.tables.user_stats[0].currentPeriodCost).toBe('13')
})
function workflowLog(context: unknown, baseCharge: number) {
  const quote = { enabled: true, baseCharge, modelMultiplier: 1 }
  const billing = { context, counted: true, quote }
  f.tables.workflow_execution_logs.push({
    id: 'parent',
    executionId: 'parent',
    trigger: 'manual',
    endedAt: null,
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
      f.tables.organization_member_billing_ledger.push(memberBalance('other', '4'))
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
    f.invoice.mockRejectedValueOnce(new Error('Invoice not created'))
    const complete = () => recordModelUsage(request, { totalTokens: 12 }, { total: 7 })
    await complete()
    await complete()
    expect(receipt()).toMatchObject({ currentPeriodCost: '11', billedOverage: '0' })
    if (scope === 'individual') expect(receipt().memberCosts.actor.currentPeriodCost).toBe('7')
    expect(f.tables.workflow_execution_logs[0].executionData.billing).toMatchObject({
      accountedCost: 7,
      accountedTokens: 12,
    })
    await cleanupExpiredIdempotencyKeys()
    const overage = scope === 'pooled' ? 6 : 2
    expect(receipt().billedOverage).toBe(String(overage))
    expect(f.item).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amount: overage * 100 }),
      expect.anything()
    )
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

it('does not dispatch a Function block if the parent identity cannot be signed', async () => {
  const ctx = {
    ...createMockContext({ workflowId: 'wf', workspaceId: 'ws' }),
    userId: 'actor',
    executionId: 'parent',
  }
  const transport = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected dispatch'))
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'http://localhost')
  vi.stubEnv('INTERNAL_API_SECRET', '')
  try {
    await expect(
      new FunctionBlockHandler().execute(ctx.workflow.blocks[1], { code: 'return 1' }, ctx)
    ).rejects.toThrow('INTERNAL_API_SECRET')
    expect(transport).not.toHaveBeenCalled()
    expect(runtime).not.toHaveBeenCalled()
  } finally {
    transport.mockRestore()
    vi.unstubAllEnvs()
  }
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
      expect(runtime).toHaveBeenCalledOnce()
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
