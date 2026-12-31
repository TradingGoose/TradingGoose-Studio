/** @vitest-environment node */
import './native-billing.fixture'

import { existsSync } from 'node:fs'
import { db } from '@tradinggoose/db'
import { ApiError } from '@trigger.dev/sdk'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { type organization, testUtils } from 'better-auth/plugins'
import { NextRequest } from 'next/server'
import type Stripe from 'stripe'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  checkServerSideUsageLimits,
  readUsagePeriod,
} from '@/lib/billing/calculations/usage-monitor'
import { updateOrganizationUsageLimit } from '@/lib/billing/core/organization'
import { getPersonalBillingSnapshot } from '@/lib/billing/core/subscription'
import {
  getUserUsageData,
  getUserUsageLimitInfo,
  updateUserUsageLimit,
} from '@/lib/billing/core/usage'
import { getSubscriptionUsageAllowanceUsd } from '@/lib/billing/tiers'
import {
  accrueUserUsageCost,
  resetUsageForSubscription,
  usagePeriodKey,
} from '@/lib/billing/usage-accrual'
import {
  dispatchNextPendingExecution,
  enqueuePendingExecution,
} from '@/lib/execution/pending-execution'
import { settleFunctionUsage } from '@/lib/function/execution'
import { cleanupExpiredIdempotencyKeys } from '@/lib/idempotency'
import {
  createDocumentRecords,
  deleteDocument,
  enqueueDocumentProcessingJobs,
} from '@/lib/knowledge/documents/service'
import { executionLogger } from '@/lib/logs/execution/logger'
import {
  deleteWorkspaceFile,
  uploadWorkspaceFile,
} from '@/lib/uploads/contexts/workspace/workspace-file-manager'
import { deleteFile, uploadFile } from '@/lib/uploads/core/storage-service'
import { updateWorkspaceBillingOwner } from '@/lib/workspaces/billing-owner'
import { deleteSavedEntity } from '@/lib/yjs/server/entity-loaders'
import { createMockRequest } from '@/app/api/__test-utils__/utils'
import { GET as getBilling } from '@/app/api/billing/route'
import { PUT as profileRoute } from '@/app/api/organizations/[id]/route'
import { POST as submitReview } from '@/app/api/resume/[workflowId]/[executionId]/route'
import { PUT as setLimit } from '@/app/api/usage/route'
import { GET as cleanupKeys } from '@/app/api/webhooks/cleanup/idempotency/route'
import { executePendingExecution } from '@/background/pending-execution-worker'
import {
  addTier,
  authRequest,
  checkoutFixture,
  configuredAuth,
  contract,
  createBarrier,
  createOAuthAuth,
  creation,
  deletionEvent,
  event,
  expectNativeSubscription,
  expectNoWritesOrMail,
  expectPersonalBalance,
  f,
  firstTier,
  individualContract,
  invoiceAmounts,
  ledger,
  ledgerTable,
  nativeFixture,
  type Owner,
  owners,
  paidContract,
  personal,
  personalContext,
  personalSubscription,
  recipients,
  runTimedFunction,
  scopes,
  stripeEvent,
  stripeObject,
  type Tables,
  updateEvent,
  usageCosts,
  welcomeRecipients,
} from './native-billing.fixture'

describe('signed native subscription creation', () => {
  it('updates the matching Stripe ID even when a Dashboard subscription has unrelated metadata', async () => {
    const { native, sub, value } = await creation('organization')
    sub.metadata = { subscriptionId: 'external-id' }
    await native.expectDelivery(value)
    renew(sub.items.data[0])
    await native.expectDelivery(updateEvent(value))
    expectNativeSubscription('organization', sub)
  })

  it.each([false, true])(
    'preserves a second paid contract when an update precedes creation (linked %s)',
    async (linked) => {
      const { native, value } = await creation('organization')
      const first = individualContract()
      await native.expectDelivery([first, value])
      const rows = structuredClone(f.tables.subscription)
      const other = event('cus_team', 'sub_other')
      if (linked)
        stripeObject(other).metadata = { subscriptionId: rows[0].id, referenceId: 'org_123' }
      await native.expectDelivery(updateEvent(other))
      expect(f.tables.subscription).toEqual(rows)
      if (!linked) await native.expectDelivery([other, deletionEvent(other)])
      await native.expectDelivery(deletionEvent(value))
      expect(contract().metadata.usageSubscription.stripeSubscriptionId).toBe(
        stripeObject(first).id
      )
    }
  )

  it('retries a failed creation lookup and binds the current seats and interval', async () => {
    const { native, value, sub } = await creation('organization')
    f.retrieve.mockRejectedValueOnce(new Error('Lookup failed'))
    await native.expectDelivery(value, 400)
    expect(f.tables.subscription).toEqual([])
    const live = structuredClone(sub)
    const item = live.items.data[0]
    item.quantity = 3
    firstTier().yearlyPriceUsd = '490'
    item.price.id = 'price_yearly'
    item.price.recurring!.interval = 'year'
    f.retrieve.mockResolvedValueOnce(live)
    await native.expectDelivery([value, value])
    expectNativeSubscription('organization', live)
    expect(contract().billingInterval).toBe('year')
    expect((await (await teamReport()).json()).data).toMatchObject({
      billingInterval: 'year',
      seatPriceUsd: 490,
    })
    expect(contract().metadata.usageSubscription.seats).toBe(3)
    expect(recipients()).toEqual(welcomeRecipients('organization'))
  })

  it.each(owners)('ignores delayed %s creation after deletion arrived first', async (owner) => {
    const { native, value, sub } = await creation(owner)
    await native.expectDelivery(deletionEvent(value))
    const before = structuredClone(f.tables)
    f.retrieve.mockResolvedValue({ ...sub, status: 'canceled' })
    await native.expectDelivery([value, value])
    expect(f.tables).toEqual(before)
    expect(f.mail).not.toHaveBeenCalled()
  })

  it.each(
    ['month', 'year'].flatMap((interval) =>
      ['pooled', 'individual'].map((scope) => [interval, scope])
    )
  )(
    'N2 native %s %s team creation uses configured tier and initializes only once',
    async (interval, scope) => {
      Object.assign(firstTier(), {
        usageScope: scope,
        status: 'archived',
        includedUsageLimitUsd: '0',
      })
      const { native, value, sub } = await creation('organization')
      sub.metadata = {
        referenceId: 'unrelated',
        referenceType: 'user',
        billingTierId: 'ignored',
        monthlyPrice: '9999',
        seats: '999',
      }
      sub.items.data[0].price.id = interval === 'month' ? 'price_monthly' : 'price_yearly'
      sub.items.data[0].price.recurring!.interval = interval as 'month' | 'year'
      await native.expectDelivery([value, value])
      expectNativeSubscription('organization', sub)
      expect(contract().billingInterval).toBe(interval)
      expect(getSubscriptionUsageAllowanceUsd(contract().metadata.usageSubscription)).toBe(0)
      expect(f.tables.organization[0].orgUsageLimit).toBeNull()
      expectLedgerReset('organization')
      expect(f.tables.organization_member_billing_ledger[0].currentPeriodCost).toBe('0')
      expect(recipients()).toEqual(welcomeRecipients('organization'))
      expect(writesTo('organization_billing_ledger')).toHaveLength(1)
      expect(
        f.writes.mock.calls.some(([, table]) => table === 'organization' || table === 'user')
      ).toBe(false)
    }
  )
  it.each(['price_monthly', 'price_yearly'])(
    'N3 native personal %s creation uses the configured Price',
    async (priceId) => {
      const { native, value, sub } = await creation('user')
      sub.metadata = {}
      sub.items.data[0].price.id = priceId
      await native.expectDelivery(value)
      expectNativeSubscription('user', sub)
      expectPersonalBalance('0', '10')
      expect(f.mail).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ to: 'personal@example.test', subject: 'Personal activated' })
      )
    }
  )
})

async function deferred(owner: Owner) {
  const { native, value, sub } = await creation(owner)
  sub.status = 'incomplete'
  const accounting = structuredClone({
    user_stats: f.tables.user_stats,
    organization_billing_ledger: f.tables.organization_billing_ledger,
    organization_member_billing_ledger: f.tables.organization_member_billing_ledger,
  })
  await native.expectDelivery([value, value])
  expectNativeSubscription(owner, sub)
  expect(f.tables).toMatchObject(accounting)
  expect(f.render).not.toHaveBeenCalled()
  expect(f.mail).not.toHaveBeenCalled()
  return { native, sub, accounting, updated: updateEvent(value) }
}

const ownerStatuses = (...statuses: Stripe.Subscription.Status[]) =>
  owners.flatMap((owner) => statuses.map((status) => ({ owner, status })))
type Activation = 'created' | 'checkout' | 'updated'
async function expectDefaultLimit(limit: number) {
  const usage = await checkServerSideUsageLimits({ userId: 'user_123' })
  expect(usage).toMatchObject({ isExceeded: false, limit })
}
const writesTo = (table: string) => f.writes.mock.calls.filter(([, target]) => target === table)
const expectSerializable = (count: number) =>
  expect(f.transactionOptions).toEqual(Array(count).fill({ isolationLevel: 'serializable' }))
function expectLedgerReset(owner: Owner) {
  const lastPeriodCost = owner === 'user' ? '3' : '12'
  expect(ledger(owner)).toMatchObject({ currentPeriodCost: '0', lastPeriodCost })
}

function expectUnchanged(before: Tables) {
  expect(f.tables).toEqual(before)
  expectNoWritesOrMail()
}

function changePeriod(sub: Stripe.Subscription, owner: Owner) {
  const item = sub.items.data[0]
  item.current_period_end += 100
  if (owner === 'organization') item.quantity = 6
}

async function activation(source: Activation, owner: Owner) {
  if (source === 'checkout') {
    const { native, completed, sub } = await checkoutFixture(owner)
    return { native, value: completed, sub }
  }
  if (source === 'updated') {
    const { native, sub, updated } = await deferred(owner)
    sub.status = 'active'
    changePeriod(sub, owner)
    return { native, value: updated, sub }
  }
  return creation(owner)
}

it('keeps receipts and rotated private tier codes out of personal billing', async () => {
  const { native, value, sub } = await creation('user')
  Object.assign(firstTier(), {
    isPublic: false,
    accessCode: 'private-before',
    yearlyPriceUsd: '490',
  })
  const item = sub.items.data[0]
  item.price.id = 'price_yearly'
  item.price.recurring!.interval = 'year'
  await native.expectDelivery(value)
  firstTier().accessCode = 'private-after'
  renew(sub.items.data[0])
  await native.expectDelivery(updateEvent(value))
  const { usageSubscription, usageSettlements } = contract().metadata
  expect(usageSubscription.tier.accessCode).toBe('private-after')
  expect(Object.keys(usageSettlements)).toHaveLength(1)

  const response = await getBilling(new NextRequest('http://localhost/api/billing?context=user'))
  expect(response.status).toBe(200)
  const payload = await response.json()
  expect(payload.data).toMatchObject({
    billingInterval: 'year',
    basePrice: 490,
    totalProjected: 490,
  })
  expect(payload.data.tier).toMatchObject({ id: 'tier_personal', isPublic: false })
  expect(payload.data).not.toHaveProperty('metadata')
  expect(JSON.stringify(payload)).not.toMatch(/accessCode|private-before|private-after/)
})

describe('G/H/I native initialization rollback and once-only redelivery', () => {
  const failures = (source: Activation, owner: Owner, ...stages: string[]) =>
    stages.map((failure) => ({ source, owner, failure }))
  const retrieval = ['retrieve-client', 'retrieve-metadata', 'retrieve-client-precedence']
  it.each([
    ...(['created', 'updated'] as const).flatMap((source) =>
      owners.flatMap((owner) => failures(source, owner, 'plans', 'payer-busy', 'usage', 'commit'))
    ),
    ...failures('created', 'organization', 'native-insert'),
    ...failures('checkout', 'user', 'payer-busy', 'usage', 'commit'),
    ...owners.flatMap((owner) => failures('checkout', owner, ...retrieval)),
  ])(
    '$source $owner $failure rolls back and redelivers without repeated settlement or mail',
    async ({ source, owner, failure }) => {
      const { native, value, sub } = await activation(source, owner)
      const before = structuredClone(f.tables)
      const customerCalls = f.customerCreate.mock.calls.length
      const session = failure.startsWith('retrieve')
        ? (value.data.object as Stripe.Checkout.Session)
        : null
      if (session) {
        if (failure === 'retrieve-metadata') session.client_reference_id = null
        if (failure === 'retrieve-client-precedence')
          session.metadata!.referenceId = 'unrelated-reference'
        f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
      } else if (failure === 'commit') f.failCommit = true
      else f.failure = failure
      f.events = []
      const failed = await native.deliver(value)
      expect(failed.status).toBe(failure === 'commit' ? 500 : 400)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
      expect(f.events.at(-1)).toBe('rollback')
      expect(f.render).not.toHaveBeenCalled()
      if (session) {
        expect(f.retrieve).toHaveBeenCalledExactlyOnceWith(sub.id)
        expect(f.writes).not.toHaveBeenCalled()
      }
      f.failCommit = false
      f.failure = ''
      f.writes.mockClear()
      await native.expectDelivery(value)
      expectNativeSubscription(owner, sub)
      expectLedgerReset(owner)
      const grant = owner === 'user' && source === 'checkout' ? '7' : '10'
      expect(ledger('user').grantedOnboardingAllowanceUsd).toBe(grant)
      ledger(owner).currentPeriodCost = '4'
      const committed = structuredClone(f.tables)
      await native.expectDelivery(value)
      expect(f.tables).toEqual(committed)
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
      expect(recipients()).toEqual(welcomeRecipients(owner))
      expect(f.mail.mock.calls.every(([message]) => message.emailType === 'updates')).toBe(true)
      expect(f.events.indexOf('send')).toBeGreaterThan(f.events.indexOf('commit'))
      expectSerializable(source === 'updated' ? 5 : 3)
      expect(f.customerCreate).toHaveBeenCalledTimes(customerCalls)
    }
  )

  it.each(
    (['created', 'updated'] as const).flatMap((source) => [
      ...failures(source, 'user', 'locale', 'transport'),
      ...failures(source, 'organization', 'recipients', 'locale', 'template'),
    ])
  )(
    '$source $owner commits billing despite welcome $failure failure',
    async ({ source, owner, failure }) => {
      const { native, value, sub } = await activation(source, owner)
      f.failure = failure
      if (failure === 'template') f.render.mockRejectedValueOnce(new Error('Template failed'))
      await native.expectDelivery(value)
      expectNativeSubscription(owner, sub)
      expect(ledger(owner).currentPeriodCost).toBe('0')
      f.failure = ''
      await native.expectDelivery(value)
      expect(f.mail).toHaveBeenCalledTimes(failure === 'transport' ? 1 : 0)
      expect(f.events).not.toContain('premature')
      expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('10')
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
    }
  )

  it.each(owners)('BR6 concurrent %s creations retain scheduled cancellation', async (owner) => {
    const { native, value, sub } = await creation(owner)
    sub.cancel_at_period_end = true
    sub.cancel_at = sub.items.data[0].current_period_end
    await Promise.all([native.expectDelivery(value), native.expectDelivery(value)])
    expectNativeSubscription(owner, sub)
    expect(contract()).toMatchObject({
      cancelAtPeriodEnd: true,
      cancelAt: new Date(sub.cancel_at * 1000),
    })
    expect(writesTo(ledgerTable(owner))).toHaveLength(1)
    expect(recipients()).toEqual(welcomeRecipients(owner))
    expectSerializable(2)
  })
})

it.each(owners)('BR1 checks %s account and row IDs before Checkout', async (owner) => {
  const { native, created, completed, session, sub } = await checkoutFixture(owner)
  const before = structuredClone(f.tables)
  const invalid = structuredClone(created)
  stripeObject(invalid).metadata.referenceId = 'other'
  const mismatch = structuredClone(session)
  mismatch.client_reference_id = 'other'
  await native.expectDelivery(
    [updateEvent(invalid), stripeEvent('checkout.session.completed', mismatch)],
    400
  )
  expect(f.tables).toEqual(before)
  stripeObject(invalid).metadata = {}
  await native.expectDelivery(updateEvent(invalid), 400)
  expect(f.tables).toEqual(before)
  await native.expectDelivery([updateEvent(created), created, completed, updateEvent(created)])
  expectNativeSubscription(owner, sub)
  expect(writesTo(ledgerTable(owner))).toHaveLength(1)
  expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
})

describe('H1–H2 actual native handler isolation and completion acknowledgment', () => {
  it('H1 scoped webhook and OAuth initialization leave global hooks and profile Stripe effects isolated', async () => {
    const route = new URL('../../app/api/auth/stripe/webhook/route.ts', import.meta.url)
    expect(existsSync(route)).toBe(false)
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const context = await configuredAuth.$context
    const loginAuth = betterAuth({
      ...configuredAuth.options,
      database: memoryAdapter(f.tables),
      secret: context.secret,
      plugins: [testUtils()],
    })
    const { headers } = await (await loginAuth.$context).test.login({ userId: 'owner-B' })
    const query = { organizationId: 'org_123' }
    const team = await configuredAuth.api.getFullOrganization({ headers, query })
    expect(team).toMatchObject({ id: 'org_123', stripeCustomerId: 'cus_team' })
    const teamPlugin = (plugins: readonly { id: string }[]) =>
      plugins.find((plugin) => plugin.id === 'organization') as ReturnType<typeof organization>
    const orgPlugin = teamPlugin(configuredAuth.options.plugins)
    const hooks = orgPlugin.options.organizationHooks
    async function profile(name: string) {
      const response = await profileRoute(
        new NextRequest('http://localhost:3000/api/organizations/org_123', {
          method: 'PUT',
          headers,
          body: JSON.stringify({ name }),
        }),
        { params: Promise.resolve({ id: 'org_123' }) }
      )
      expect(response.status).toBe(200)
      expect(f.customerRetrieve).toHaveBeenCalledExactlyOnceWith('cus_team')
      expect(f.customerUpdate).toHaveBeenCalledExactlyOnceWith('cus_team', { name })
      expect(f.tables.organization[0]).toMatchObject({ name, stripeCustomerId: 'cus_team' })
      f.customerRetrieve.mockClear()
      f.customerUpdate.mockClear()
    }
    await profile('Before rejected webhooks')
    const queriesBefore = f.queries.length
    for (const type of [
      'customer.subscription.created',
      'checkout.session.completed',
      'customer.subscription.updated',
      'customer.subscription.created',
    ]) {
      const response = await authRequest('stripe/webhook', JSON.stringify({ type }))
      expect(response.status).toBe(400)
      expect(orgPlugin.options.organizationHooks).toBe(hooks)
    }
    expect(f.queries).toHaveLength(queriesBefore)
    expect(f.events.at(-1)).toBe('rollback')
    expect(f.verify).not.toHaveBeenCalled()
    expect(f.retrieve).not.toHaveBeenCalled()
    expectNoWritesOrMail()
    await profile('After rejected webhooks')
    const scopedHooks = new Set([hooks])
    for (const [providerId, explicitLink] of [
      ['github-repo', false],
      ['github-repo', true],
      ['alpaca-paper', true],
    ] as const) {
      const scoped = createOAuthAuth(
        providerId,
        { clientId: 'fixture-client', clientSecret: 'fixture-secret', fields: {} },
        explicitLink
      )
      await scoped.$context
      await profile(`After ${providerId} (link: ${explicitLink})`)
      const scopedOrg = teamPlugin(scoped.options.plugins)
      expect(scopedOrg).not.toBe(orgPlugin)
      expect(scopedHooks.has(scopedOrg.options.organizationHooks)).toBe(false)
      scopedHooks.add(scopedOrg.options.organizationHooks)
      expect(orgPlugin.options.organizationHooks).toBe(hooks)
    }
  })

  it('H2.5 signed unmapped created events and a later valid request do not inherit another request failure', async () => {
    const { native, completed } = await checkoutFixture()
    f.retrieve.mockRejectedValueOnce(new Error('Subscription retrieval timed out'))
    await native.expectDelivery(completed, 400)
    const before = structuredClone(f.tables)
    const unmappedCustomer = event('cus_unmapped', 'sub_unmapped')
    Object.assign(stripeObject(unmappedCustomer).metadata, {
      referenceType: 'organization',
      billingTierId: 'tier_team',
      seats: '5',
      monthlyPrice: '49',
    })
    await native.expectDelivery(unmappedCustomer)
    const unmappedPrice = personal()
    stripeObject(unmappedPrice).id = 'sub_unmapped_price'
    stripeObject(unmappedPrice).items.data[0].price.id = 'price_unmapped'
    await native.expectDelivery([
      unmappedPrice,
      stripeEvent('checkout.session.completed', { mode: 'payment', customer: 'cus_personal' }),
      stripeEvent('invoice.payment_failed', { customer: 'cus_personal' }),
    ])
    expectUnchanged(before)
    await native.expectDelivery(completed)
    expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('7')
    expect(f.mail).toHaveBeenCalledOnce()
  })

  it.each(['created', 'checkout'] as const)(
    'rejects an invalid %s signature before subscription reads or writes',
    async (source) => {
      const { native, value } = await activation(source, 'user')
      const before = structuredClone(f.tables)
      f.queries = []
      f.failure = 'signature'
      await native.expectDelivery(value, 400)
      expectUnchanged(before)
      expect(f.events.at(-1)).toBe('rollback')
      expect(f.queries).toEqual([])
      expect(f.retrieve).not.toHaveBeenCalled()
    }
  )
})

describe('I1–I2 actual native eligibility and activated PAYG', () => {
  it.each([
    { isDefault: true, status: 'active', activated: true, preserves: true },
    { isDefault: true, status: 'trialing', activated: true, preserves: true },
    { isDefault: true, status: 'active', activated: false, preserves: false },
    { isDefault: true, status: 'canceled', activated: true, preserves: false },
    { isDefault: false, status: 'active', activated: true, preserves: true },
    { isDefault: false, status: 'trialing', activated: true, preserves: true },
  ])(
    'I1 existing default=$isDefault status=$status activated=$activated preserves usage=$preserves',
    async ({ isDefault, status, activated, preserves }) => {
      const value = personal()
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      const tier = addTier('tier_existing', 'price_existing', {
        isDefault,
        monthlyPriceUsd: isDefault ? '0' : '49',
        includedUsageLimitUsd: isDefault ? '0' : '10',
      })
      const existing = personalSubscription(tier, {
        id: 'existing_subscription',
        stripeCustomerId: 'cus_personal',
        stripeSubscriptionId: activated ? 'sub_existing' : null,
        status,
        periodEnd: activated ? new Date('2030-01-01') : null,
      })
      f.tables.subscription.push(structuredClone(existing))
      if (status === 'canceled')
        f.currentSubscriptions.set('sub_existing', {
          ...stripeObject(value),
          id: 'sub_existing',
          status,
          collection_method: 'send_invoice',
          days_until_due: 14,
        })
      const native = await nativeFixture('user_123')
      await native.expectDelivery([value, value])
      expect(f.tables.subscription).toHaveLength(2)
      const saved = f.tables.subscription.find((row) => row.id === existing.id)!
      if (status === 'canceled')
        expect(f.invoice).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            subscription: 'sub_existing',
            collection_method: 'send_invoice',
            days_until_due: 14,
          }),
          expect.any(Object)
        )
      if (preserves) expect(saved).toEqual(existing)
      else
        expect(
          saved.metadata.usageSettlements[usagePeriodKey(existing.metadata.usageSubscription)]
        ).toMatchObject({ currentPeriodCost: '3' })
      expectPersonalBalance(preserves ? '3' : '0', activated ? '10' : '7')
      expect(ledger('user').currentPeriodCopilotCost).toBe(preserves ? '1' : '0')
      expect(writesTo('user_stats')).toHaveLength(preserves ? 0 : 1)
      expect(f.mail).toHaveBeenCalledOnce()
      expect(f.customerCreate).not.toHaveBeenCalled()
    }
  )

  it.each(ownerStatuses('active', 'trialing'))(
    'I2.1 incomplete $owner activates on $status update only once',
    async ({ owner, status }) => {
      const { native, sub, value: updated } = await activation('updated', owner)
      sub.status = status
      await native.expectDelivery(updated)
      expectNativeSubscription(owner, sub)
      expectLedgerReset(owner)
      if (owner === 'user') expect(ledger(owner).grantedOnboardingAllowanceUsd).toBe('10')
      ledger(owner).currentPeriodCost = '4'
      await native.expectDelivery(updated)
      sub.status = 'active'
      await native.expectDelivery(updated)
      expect(contract().status).toBe('active')
      expect(ledger(owner).currentPeriodCost).toBe('4')
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(f.tables.user[0].stripeCustomerId).toBe('cus_personal')
      expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
      expect(f.customerCreate).not.toHaveBeenCalled()
      expectSerializable(5)
    }
  )

  it.each(ownerStatuses('canceled', 'incomplete_expired', 'past_due', 'unpaid'))(
    'I2.2 incomplete $owner to $status preserves accounting without activation',
    async ({ owner, status }) => {
      const { native, sub, updated, accounting } = await deferred(owner)
      sub.status = status
      f.retrieve.mockClear()
      await native.expectDelivery([updated, updated])
      if (status === 'canceled' || status === 'incomplete_expired')
        expect(f.retrieve).not.toHaveBeenCalled()
      expect(contract().status).toBe(status)
      expect(contract().metadata?.initializedStripeSubscriptionId).toBeUndefined()
      if (status === 'past_due') {
        expect(contract().metadata.usageSubscription.status).toBe(status)
        expectLedgerReset(owner)
      } else {
        expect(f.tables).toMatchObject(accounting)
        expect(f.writes.mock.calls.every(([, table]) => table === 'subscription')).toBe(true)
      }
      expect(f.render).not.toHaveBeenCalled()
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it.each(owners)(
    'I2.5 native %s Checkout completion defers incomplete activation to the eligible update',
    async (owner) => {
      const { native, created, completed, sub } = await checkoutFixture(owner)
      sub.status = 'incomplete'
      await native.expectDelivery(completed)
      expect(contract().status).toBe('incomplete')
      expect(contract().metadata?.initializedStripeSubscriptionId).toBeUndefined()
      expectPersonalBalance('3', '10')
      expect(ledger('organization').currentPeriodCost).toBe('12')
      expect(f.mail).not.toHaveBeenCalled()
      sub.status = 'active'
      const updated = updateEvent(created)
      await native.expectDelivery([updated, updated])
      await native.expectDelivery(completed)
      expect(f.tables.subscription).toHaveLength(1)
      expect(contract().metadata.initializedStripeSubscriptionId).toBe(sub.id)
      expect(f.mail).toHaveBeenCalledTimes(owner === 'user' ? 1 : 2)
      expect(writesTo(ledgerTable(owner))).toHaveLength(1)
    }
  )

  it('resumes on the transferred workspace capacity while settling the original canceled team', async () => {
    const { native, value, admit, charge, userId } = await paidContract()
    const context = await admit()
    const identity = { executionId: 'paused', workspaceId: 'ws', workflowId: 'flow' }
    f.tables.workflow_execution_logs = [
      {
        ...identity,
        id: 'log',
        endedAt: null,
        executionData: {
          environment: { userId },
          billing: { context },
          pause: {},
          checkpoint: {
            revision: 1,
            pausePoints: [{ id: 'review', kind: 'human', inputFormat: [] }],
          },
        },
      },
    ]
    const tier = addTier('personal', null, {
      ownerType: 'user',
      usageScope: 'individual',
      workflowExecutionTimeLimitSeconds: 45,
    })
    f.tables.subscription.push(personalSubscription(tier, { id: 'user', status: 'active' }))
    Object.assign(f.tables.workspace[0], {
      ownerId: 'user_123',
      billingOwnerType: 'user',
      billingOwnerUserId: 'user_123',
      billingOwnerOrganizationId: null,
    })
    f.tables.workflow = [{ id: 'flow', workspaceId: 'ws', userId }]
    await native.expectDelivery(deletionEvent(value))
    f.getSession.mockResolvedValueOnce({ user: { id: 'user_123' } })
    const review = await submitReview(
      createMockRequest(
        'POST',
        { revision: 1, pausePointId: 'review', input: {} },
        { 'content-type': 'application/json' }
      ),
      { params: Promise.resolve(identity) }
    )
    expect(review.status).toBe(200)
    expect(await review.json()).toMatchObject({ status: 'queued' })
    expect(f.trigger.mock.lastCall![1]).toMatchObject({
      billingScopeType: 'user',
      billingScopeId: 'user_123',
      executionMaxDuration: 45,
    })
    const saved = f.tables.pending_execution[0].payload.billingContext
    expect(saved.scopeId).toBe('org_123')
    await charge(saved, 1)
    expect(
      contract().metadata.usageSettlements[usagePeriodKey(context.subscription!)].currentPeriodCost
    ).toBe('1')
  })

  it('provisions the personal default for a queued 429 retry after billing is enabled', async () => {
    const userId = 'user_123'
    personal()
    Object.assign(firstTier(), {
      monthlyPriceUsd: '0',
      concurrencyLimit: 1,
      workflowExecutionTimeLimitSeconds: 45,
    })
    f.billingEnabled = false
    f.trigger.mockRejectedValueOnce(new ApiError(429, undefined, 'Too many requests', undefined))
    await expect(
      enqueuePendingExecution({
        executionType: 'workflow',
        pendingExecutionId: 'retry',
        userId,
        source: 'workflow_api',
        payload: {},
      })
    ).rejects.toThrow('rejected execution admission')
    expect(f.tables.subscription).toHaveLength(0)
    expect(f.tables.pending_execution[0]).toMatchObject({
      status: 'pending',
      payload: { billingContext: null },
    })
    f.billingEnabled = true
    await expect(dispatchNextPendingExecution({ billingScopeId: userId })).rejects.toThrow(
      'No active subscription'
    )
    expect(f.tables.pending_execution[0].status).toBe('pending')
    firstTier().isDefault = true
    expect(await dispatchNextPendingExecution({ billingScopeId: userId })).toMatchObject({
      status: 'dispatched',
    })
    expect(f.trigger.mock.lastCall![1].executionMaxDuration).toBe(45)
    expect(contract().billingTierId).toBe(firstTier().id)
    expect(f.tables.pending_execution[0].payload.billingContext).toBeNull()
    expectPersonalBalance('3', '10')
  })

  it.each(['workflow', 'document'] as const)(
    'dispatches %s with live onboarding limits across incomplete Checkout and return',
    async (executionType) => {
      const userId = 'user_123'
      const { native, completed, sub, session } = await checkoutFixture(
        'user',
        executionType === 'workflow'
      )
      const onboarding = contract().metadata.usageSubscription
      sub.status = 'incomplete'
      await native.expectDelivery(completed)
      expect(contract().status).toBe('incomplete')
      const tier = () =>
        f.tables.system_billing_tier.find((row) => row.id === onboarding.billingTierId)!
      Object.assign(tier(), { concurrencyLimit: 1, workflowExecutionTimeLimitSeconds: 45 })
      f.tables.pending_execution.push({
        id: 'busy',
        billingScopeId: userId,
        status: 'processing',
        payload: {},
      })
      const job = {
        executionType,
        pendingExecutionId: 'queued',
        userId,
        source: executionType === 'workflow' ? 'workflow_api' : 'document_processing',
        payload: {},
      }
      expect((await enqueuePendingExecution(job)).inserted).toBe(true)
      expect(f.trigger).not.toHaveBeenCalled()
      await native.expectDelivery(completed)
      sub.status = 'active'
      expect((await native.success(session)).status).toBe(302)
      expect(contract().status).toBe('active')
      Object.assign(tier(), { concurrencyLimit: 2, workflowExecutionTimeLimitSeconds: 30 })
      f.afterLock.mockClear()
      const dispatch = () => dispatchNextPendingExecution({ billingScopeId: userId })
      expect(await dispatch()).toMatchObject({ status: 'dispatched', pendingExecutionId: 'queued' })
      expect(await dispatch()).toEqual({ status: 'empty' })
      expect(f.afterLock).not.toHaveBeenCalled()
      expect(f.trigger).toHaveBeenCalledOnce()
      const [, { executionMaxDuration }] = f.trigger.mock.calls[0]
      const billingContext = f.tables.pending_execution.find((row) => row.id === 'queued')!.payload
        .billingContext
      expect(executionMaxDuration).toBe(30)
      expect(billingContext.tier).toMatchObject(onboarding.tier)
      expect(usagePeriodKey(billingContext.subscription)).toBe(usagePeriodKey(onboarding))
      expect(await checkServerSideUsageLimits({ userId, billingContext })).toMatchObject({
        currentUsage: 3,
        limit: 10,
        isExceeded: false,
      })
      expectPersonalBalance('3', '10')
    }
  )

  it.each(
    (['active', 'past_due', 'incomplete_expired', 'canceled'] as const).flatMap((status) =>
      [true, false].map((payg) => ({ status, payg }))
    )
  )(
    'keeps default usage through incomplete Checkout and $status (PAYG $payg)',
    async ({ status, payg }) => {
      const { native, created, completed, sub } = await checkoutFixture('user', payg)
      const billingContext = await personalContext()
      const key = usagePeriodKey(billingContext.subscription!)
      sub.status = 'incomplete'
      await native.expectDelivery(completed)
      const pending = await personalContext()
      expect(usagePeriodKey(pending.subscription!)).toBe(key)
      expect(pending.tier.isDefault).toBe(true)
      expect(contract().stripeSubscriptionId).toBe(sub.id)
      const charge = { userId: 'user_123', billingContext, cost: 2, reason: 'late usage' }
      await accrueUserUsageCost({ ...charge, billingContext: pending })
      sub.status = status
      const transition = status === 'canceled' ? deletionEvent : updateEvent
      await native.expectDelivery(transition(created))
      const current = await personalContext()
      await accrueUserUsageCost(charge)
      if (status === 'active' || status === 'past_due') {
        expect(current.subscription?.stripeSubscriptionId).toBe(sub.id)
        sub.status = 'active'
        await native.expectDelivery(updateEvent(created))
        expect(f.mail).toHaveBeenCalledOnce()
        expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe('7')
        expect(Number(ledger('user').grantedOnboardingAllowanceUsd)).toBe(3)
        expect(ledger('user').currentPeriodCost).toBe('0')
      } else {
        expect(usagePeriodKey(current.subscription!)).toBe(key)
        expect(Number(ledger('user').currentPeriodCost)).toBe(7)
        expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('10')
      }
    }
  )

  it.each(['unmapped-items', 'unmapped-single-item', 'missing-row', 'invalid-signature'])(
    'I2.6 native updated %s retains native no-op or rejection without initialization',
    async (kind) => {
      const { native, sub, updated } = await deferred('user')
      sub.status = 'active'
      if (kind.startsWith('unmapped')) sub.items.data[0].price.id = 'price_unmapped'
      // Native skips unmatched multi-item updates, but invokes the callback for a single item.
      if (kind === 'unmapped-items') {
        sub.items.data.push({
          ...sub.items.data[0],
          id: 'item_other',
          price: { ...sub.items.data[0].price, id: 'price_other_unmapped' },
        })
      }
      if (kind === 'missing-row') f.tables.subscription = []
      if (kind === 'invalid-signature') f.failure = 'signature'
      const before = structuredClone(f.tables)
      f.writes.mockClear()
      const status = kind === 'unmapped-items' ? 200 : 400
      await native.expectDelivery(updated, status)
      expectUnchanged(before)
    }
  )
})

function renew(item: Stripe.SubscriptionItem) {
  item.current_period_start = item.current_period_end
  item.current_period_end += 2_592_000
}
function matchTeamRoster(sub: Stripe.Subscription) {
  while (f.tables.member.length < sub.items.data[0].quantity!) {
    const userId = `user-${f.tables.member.length}`
    f.tables.member.push({ id: userId, userId, organizationId: 'org_123', role: 'member' })
  }
}
const teamReport = () =>
  getBilling(new NextRequest('http://localhost/api/billing?context=organization&id=org_123'))
describe('verified invoice payments', () => {
  function invoice(sub: Stripe.Subscription, overrides = {}) {
    return {
      id: 'in_renewal',
      customer: sub.customer,
      amount_due: 1234,
      hosted_invoice_url: 'https://invoice.stripe.test/renewal',
      parent: { subscription_details: { subscription: sub.id } },
      status: 'open',
      attempt_count: 1,
      ...overrides,
    }
  }
  const failed = (bill: object) => stripeEvent('invoice.payment_failed', bill)
  const paid = (bill: object) => stripeEvent('invoice.paid', { ...bill, status: 'paid' })
  const voided = (bill: object) =>
    stripeEvent('invoice.voided', { ...bill, status: 'void', amount_paid: 0 })
  const payments = () => contract().metadata.invoicePayments
  async function setup(scope: (typeof scopes)[number] = 'user') {
    const purchase = await paidContract(scope)
    vi.clearAllMocks()
    f.events = []
    return { ...purchase, bill: invoice(purchase.sub) }
  }

  it.each([true, false])(
    'handles first team invoice events without a prior ledger (failure first %s)',
    async (failure) => {
      const { native, value, sub } = await creation('organization')
      f.tables.organization_billing_ledger = []
      sub.status = 'incomplete'
      await native.expectDelivery(value)
      const bill = invoice(sub, { billing_reason: 'subscription_create' })
      if (failure) {
        await native.expectDelivery([failed(bill), failed(bill)])
        expect(ledger('organization').billingBlocked).toBe(true)
        expect(f.mail).toHaveBeenCalledOnce()
      }
      await native.expectDelivery([voided(bill), voided(bill), failed(bill)])
      expect(f.tables.organization_billing_ledger).toHaveLength(1)
      expect(ledger('organization')).toMatchObject({
        billingBlocked: false,
        currentPeriodCost: '0',
      })
      expect(payments()[0].outcome).toBe('void')
      expect(contract().metadata.usageSubscription).toBeUndefined()
      expect(f.mail).toHaveBeenCalledTimes(failure ? 1 : 0)
    }
  )

  it('clears a void initial invoice after an incomplete Checkout expires', async () => {
    const { native, completed, sub, created } = await checkoutFixture()
    sub.status = 'incomplete'
    const bill = invoice(sub, { billing_reason: 'subscription_create' })
    await native.expectDelivery([completed, failed(bill)])
    expect(ledger('user').billingBlocked).toBe(true)
    sub.status = 'incomplete_expired'
    await native.expectDelivery([updateEvent(created), voided(bill), failed(bill)])
    expect(contract().stripeSubscriptionId).toBeNull()
    expect(ledger('user').billingBlocked).toBe(false)
    expect(payments()[0].outcome).toBe('void')
  })

  it('resolves void renewal debt without clearing another failed team invoice', async () => {
    const { native, sub } = await setup('pooled')
    const bill = invoice(sub, { billing_reason: 'subscription_cycle' })
    const replacement = { ...bill, id: 'in_replacement' }
    await native.expectDelivery([failed(bill), failed(replacement), voided(bill), failed(bill)])
    expect(ledger('organization').billingBlocked).toBe(true)
    await native.expectDelivery(paid(replacement))
    expect(ledger('organization').billingBlocked).toBe(false)
    expect(payments()[0].outcome).toBe('void')
  })

  it('ignores a delayed renewal failure when Stripe already voided the invoice', async () => {
    const { native, bill } = await setup('pooled')
    f.retrieveInvoice.mockResolvedValueOnce({ ...bill, status: 'void' })
    await native.expectDelivery(failed({ ...bill, billing_reason: 'subscription_cycle' }))
    expect(ledger('organization').billingBlocked).toBeFalsy()
    expect(f.mail).not.toHaveBeenCalled()
  })

  it.each(scopes)(
    'rotates %s once when a paid renewal arrives before its subscription update',
    async (scope) => {
      const { native, bill, sub, value, limits, charge, admit } = await setup(scope)
      const old = await admit()
      const cap = scope === 'pooled' ? 50 : 10
      await charge(old, cap + 1)
      expect((await limits(old)).isExceeded).toBe(true)
      const item = sub.items.data[0]
      renew(item)
      f.currentSubscriptions.set(sub.id, sub)
      const cycle = {
        ...bill,
        billing_reason: 'subscription_cycle',
        period_end: item.current_period_start,
      }
      await native.expectDelivery(stripeEvent('invoice.finalized', cycle))
      expect((await limits(await admit())).isExceeded).toBe(true)
      const payment = paid(cycle)
      await native.expectDelivery(payment)
      const live = await admit()
      expect(await limits(live)).toMatchObject({ currentUsage: 0, isExceeded: false, limit: cap })
      expect((await limits(old)).currentUsage).toBe(cap + 1)
      await charge(live, 2)
      await native.expectDelivery([payment, updateEvent(value), payment])
      expect((await limits(await admit())).currentUsage).toBe(2)
      expect(invoiceAmounts()).toEqual([100])
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it.each(['incomplete_expired', 'canceled'] as const)(
    'acknowledges early invoices once an unbound contract is %s',
    async (status) => {
      const { native, sub } = await creation('organization')
      sub.status = status
      f.currentSubscriptions.set(sub.id, sub)
      const bill = invoice(sub, { billing_reason: 'subscription_create' })
      const before = structuredClone(f.tables)
      await native.expectDelivery([failed(bill), voided(bill), failed(bill), paid(bill)])
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
    }
  )

  it.each([
    [true, true, 20],
    [true, false, 0],
    [false, true, 50],
    [false, false, 0],
  ] as const)(
    'requires early invoice redelivery before binding (Checkout=%s, paid=%s)',
    async (checkout, resolved, limit) => {
      const purchase = checkout
        ? await checkoutFixture('organization')
        : await creation('organization')
      const { native, sub } = purchase
      sub.status = resolved ? 'active' : 'past_due'
      f.currentSubscriptions.set(sub.id, sub)
      const bill = invoice(sub)
      const outcome = resolved ? paid(bill) : failed(bill)
      await native.expectDelivery(outcome, 400)
      expect(f.mail).not.toHaveBeenCalled()
      await native.expectDelivery('completed' in purchase ? purchase.completed : purchase.value)
      if (resolved) {
        f.retrieveInvoice.mockResolvedValueOnce({ ...bill, status: 'paid' })
        await native.expectDelivery(failed(bill))
        expect(ledger('organization').billingBlocked).toBe(false)
      }
      await native.expectDelivery([outcome, failed(bill)])
      expect(ledger('organization').billingBlocked).toBe(!resolved)
      expect(payments()).toMatchObject([{ outcome: resolved ? 'paid' : 'failed' }])
      f.tables.workspace = [
        { id: 'ws', billingOwnerType: 'organization', billingOwnerOrganizationId: 'org_123' },
      ]
      const limits = await checkServerSideUsageLimits({ userId: 'member-C', workspaceId: 'ws' })
      expect(limits).toMatchObject({ isExceeded: !resolved, limit })
      expect(
        f.mail.mock.calls.filter(([email]) => email.emailType === 'transactional')
      ).toHaveLength(resolved ? 0 : 1)
    }
  )

  it('preserves live usage on a paid current cycle and a non-renewal payment', async () => {
    const { native, sub, bill, charge, admit, limits } = await setup()
    await charge(await admit(), 4)
    await native.expectDelivery(paid({ ...bill, billing_reason: 'subscription_cycle' }))
    renew(sub.items.data[0])
    f.currentSubscriptions.set(sub.id, sub)
    await native.expectDelivery(
      paid({ ...bill, id: 'in_change', billing_reason: 'subscription_update' })
    )
    expect(f.retrieve).toHaveBeenCalledOnce()
    expect((await limits(await admit())).currentUsage).toBe(4)
  })

  it('binds a paid cycle to its Customer and retries only collection after a committed price change', async () => {
    const { native, bill, sub, value, admit, charge, limits } = await setup('pooled')
    matchTeamRoster(sub)
    const old = await admit()
    await charge(old, 55)
    const item = sub.items.data[0]
    renew(item)
    item.price.id = 'price_new'
    addTier('new', item.price.id, { includedUsageLimitUsd: '20' })
    const paidCycle = stripeEvent('invoice.payment_succeeded', {
      ...bill,
      billing_reason: 'subscription_cycle',
      period_end: item.current_period_start,
      status: 'paid',
    })
    f.retrieve.mockResolvedValueOnce({ ...sub, customer: 'cus_other' })
    await native.expectDelivery(paidCycle, 400)
    expect(payments()).toBeUndefined()
    expect((await limits(await admit())).currentUsage).toBe(55)

    f.currentSubscriptions.set(sub.id, sub)
    f.invoice.mockRejectedValueOnce(new Error('Invoice not created'))
    await native.expectDelivery(paidCycle, 500)
    const live = await admit()
    expect(await limits(live)).toMatchObject({ currentUsage: 0, limit: 100 })
    await charge(live, 3)
    await native.expectDelivery([updateEvent(value), paidCycle, paidCycle])
    expect((await limits(await admit())).currentUsage).toBe(3)
    expect(f.invoice.mock.calls[1]).toEqual(f.invoice.mock.calls[0])
    expect(invoiceAmounts()).toEqual([500])
  })

  it.each(['signature', 'payment-write', 'missing-payment', 'usage', 'missing-flag', 'commit'])(
    'rejects %s failure without a partial block or notice and accepts redelivery',
    async (failure) => {
      const { native, bill } = await setup()
      const before = structuredClone(f.tables)
      f.failure = failure
      f.failCommit = failure === 'commit'
      if (failure === 'payment-write')
        f.writes.mockImplementationOnce(() => {
          throw new Error('Write failed')
        })
      const event = failed(bill)
      await native.expectDelivery(event, failure === 'commit' ? 500 : 400)
      expect(f.tables).toEqual(before)
      expect(f.mail).not.toHaveBeenCalled()
      if (failure === 'signature') expect(f.writes).not.toHaveBeenCalled()
      f.failure = ''
      f.failCommit = false
      f.events = []
      await native.expectDelivery(event)
      expect(f.events).toEqual([
        'read-canonical',
        'read-subscription',
        'commit',
        'read-subscription',
        'payment notice',
        'commit',
      ])
      expect(ledger('user').billingBlocked).toBe(true)
      expect(recipients()).toEqual(['personal@example.test'])
      const [{ html }] = f.mail.mock.calls[0]
      expect(html).toContain('$12.34')
      expect(html).toContain(`href="${bill.hosted_invoice_url}"`)
      expect(f.retrieve).not.toHaveBeenCalled()
      expect(f.customerRetrieve).not.toHaveBeenCalled()
    }
  )

  it.each(owners)(
    'dispatches one %s notice after overlapping signed first failures commit',
    async (owner) => {
      const personal = owner === 'user'
      const { native, bill } = await setup(personal ? 'user' : 'pooled')
      const first = failed(bill)
      const duplicate = personal ? first : { ...first, id: 'evt_duplicate' }
      // Both deliveries must qualify before either can record a notice attempt.
      const { promise: hold, release } = createBarrier()
      f.prepareMail.mockReturnValueOnce(hold).mockReturnValueOnce(hold)
      const deliveries = Promise.all([
        native.expectDelivery(first),
        native.expectDelivery(duplicate),
      ])
      try {
        await vi.waitFor(() => expect(f.prepareMail).toHaveBeenCalledTimes(2))
        expect(f.verify).toHaveBeenCalledTimes(2)
        expect(f.events.filter((event) => event === 'commit')).toHaveLength(2)
        expect(ledger(owner).billingBlocked).toBe(true)
        expect(payments()[0]).toMatchObject({ invoiceId: bill.id, outcome: 'failed' })
        expect(payments()[0].noticeAttempted).toBeUndefined()
        expect(f.mail).not.toHaveBeenCalled()
        f.events = []
      } finally {
        release()
        await deliveries
      }
      expect(f.events).toEqual([
        'read-subscription',
        'payment notice',
        'commit',
        'read-subscription',
        'commit',
      ])
      expect(recipients()).toEqual([personal ? 'personal@example.test' : 'b@example.test'])
      expect(payments()).toMatchObject([
        { invoiceId: bill.id, outcome: 'failed', noticeAttempted: true },
      ])
      expect(ledger(owner).billingBlocked).toBe(true)
    }
  )

  it('matches the retained contract after row reuse and keeps the restored grant intact', async () => {
    const { native, sub, completed, created } = await checkoutFixture()
    await native.expectDelivery(completed)
    const bill = invoice(sub)
    await native.expectDelivery([failed(bill), deletionEvent(created)])
    expect(contract().stripeSubscriptionId).toBeNull()
    expect(ledger('user').billingBlocked).toBe(true)
    const grant = structuredClone(contract().metadata.usageSubscription)
    const late = { ...bill, id: 'in_late' }
    f.queries = []
    await native.expectDelivery([failed(late), paid(bill)])
    const searches = f.queries.filter(({ sql }) => sql.includes("->'invoicePayments'"))
    expect(searches.length).toBeGreaterThan(0)
    for (const { sql, params } of searches) {
      expect(sql).toContain('"subscription"."reference_type" =')
      expect(sql).toContain('"subscription"."reference_id" =')
      expect(params).toEqual(expect.arrayContaining(['user', 'user_123']))
    }
    expect(ledger('user').billingBlocked).toBe(true)
    await native.expectDelivery([paid(late), failed(bill)])
    expect(ledger('user').billingBlocked).toBe(false)
    expect(contract().metadata.usageSubscription).toEqual(grant)
    expectPersonalBalance('0', '7')
  })

  it('rechecks the block and current owners before dispatch and records a rejected mail attempt', async () => {
    const { native, bill } = await setup('pooled')
    const first = failed(bill)
    f.failure = 'recipients'
    await native.expectDelivery(first, 500)
    expect(ledger('organization').billingBlocked).toBe(true)
    expect(payments()[0].noticeAttempted).toBeUndefined()
    expect(f.mail).not.toHaveBeenCalled()
    f.tables.member[0].role = 'admin'
    f.tables.member[1].role = 'owner'
    f.failure = 'transport'
    await native.expectDelivery([
      first,
      { ...first, id: 'another_event' },
      failed({ ...bill, attempt_count: 2 }),
    ])
    expect(recipients()).toEqual(['c@example.test'])
    expect(f.error).toHaveBeenCalledWith('Payment failure notice failed', {
      invoiceId: bill.id,
      message: 'Mail rejected',
    })
    expect(payments()[0]).toMatchObject({ noticeAttempted: true, outcome: 'failed' })
    expect(ledger('organization').billingBlocked).toBe(true)
    expect(ledger('user').billingBlocked).toBe(false)
  })

  it.each([true, false])(
    'retries an interrupted notice unless already paid (%s)',
    async (resolved) => {
      const { native, bill } = await setup()
      const first = failed(bill)
      f.mail.mockImplementationOnce(async () => {
        f.failCommit = true
        return { success: true }
      })
      await native.expectDelivery(first, 500)
      expect(ledger('user').billingBlocked).toBe(true)
      expect(payments()[0].noticeAttempted).toBeUndefined()
      f.failCommit = false
      if (resolved) await native.expectDelivery(paid(bill))
      await native.expectDelivery([first, first])
      expect(f.mail).toHaveBeenCalledTimes(resolved ? 1 : 2)
      expect(ledger('user').billingBlocked).toBe(!resolved)
    }
  )

  it('ignores unbound, conflicting and zero-attempt input and keeps terminal outcomes across contracts', async () => {
    const { native, bill, sub } = await setup()
    const before = structuredClone(f.tables)
    const unrelated = structuredClone(sub)
    unrelated.id = 'sub_other'
    unrelated.items.data[0].price.id = 'price_unrelated'
    f.currentSubscriptions.set(unrelated.id, unrelated)
    await native.expectDelivery([
      failed({ ...bill, attempt_count: 0 }),
      failed({ ...bill, id: '' }),
      failed({ ...bill, customer: 'cus_other' }),
      failed({ ...bill, parent: null }),
      failed({
        ...bill,
        parent: null,
        metadata: { subscriptionId: sub.id, settlementKey: 'unknown' },
      }),
      failed(invoice(unrelated)),
    ])
    expectUnchanged(before)
    const other = { ...sub, id: 'sub_other' }
    f.tables.subscription.push({
      ...contract(),
      id: 'other',
      stripeSubscriptionId: other.id,
      metadata: {},
    })
    const second = invoice(other, {
      id: 'in_change',
      billing_reason: 'subscription_update',
      attempt_count: 2,
    })
    const expanded = {
      ...bill,
      customer: { id: sub.customer },
      parent: { subscription_details: { subscription: { id: sub.id } } },
    }
    const early = { ...bill, id: 'in_early' }
    await native.expectDelivery([paid(early), failed(early), failed(expanded), failed(second)])
    // The invoice is already bound to the first contract.
    await native.expectDelivery(paid(invoice(other)))
    expect(payments()[1].outcome).toBe('failed')
    await native.expectDelivery(stripeEvent('invoice.payment_succeeded', bill))
    expect(payments().map((p: { outcome: string }) => p.outcome)).toEqual(['paid', 'failed'])
    await native.expectDelivery([paid(bill), failed(bill)])
    expect(ledger('user').billingBlocked).toBe(true)
    await native.expectDelivery([paid(second), failed(second)])
    expect(ledger('user').billingBlocked).toBe(false)
    expect(f.mail).toHaveBeenCalledOnce()
    expect(f.retrieve).toHaveBeenCalledExactlyOnceWith(unrelated.id)
  })

  it('uses delayed pending evidence after a void without restoring an older plan', async () => {
    const { native, bill, sub, value } = await setup('pooled')
    const change = { ...bill, billing_reason: 'subscription_update' }
    const pending = stripeEvent('customer.subscription.updated', {
      ...structuredClone(sub),
      latest_invoice: change.id,
      pending_update: { expires_at: 1_700_001_000 },
    })
    await native.expectDelivery([failed(change), voided(change)])
    expect(ledger('organization').billingBlocked).toBe(true)
    addTier('next', 'price_next', {})
    sub.items.data[0].price.id = 'price_next'
    await native.expectDelivery(updateEvent(value))
    f.retrieve.mockResolvedValue(sub)
    await native.expectDelivery([pending, pending])
    expect(contract().billingTierId).toBe('next')
    expect(payments()[0].outcome).toBe('void')
    expect(ledger('organization').billingBlocked).toBe(false)
    expect(f.mail).toHaveBeenCalledOnce()
  })

  it.each([true, false])(
    'keeps applied changes blocked when the void arrives first (%s)',
    async (voidFirst) => {
      const { native, sub, value, bill } = await setup('pooled')
      const change = { ...bill, billing_reason: 'subscription_update' }
      sub.items.data[0].quantity = 6
      sub.latest_invoice = change.id
      sub.pending_update = null
      await native.expectDelivery(updateEvent(value))
      await native.expectDelivery(
        voidFirst ? [voided(change), failed(change)] : [failed(change), voided(change)]
      )
      expect(contract().seats).toBe(6)
      expect(ledger('organization').billingBlocked).toBe(true)
      expect(payments()[0].outcome).toBe('failed')
      expect(recipients()).toEqual(['b@example.test'])
    }
  )

  it.each([true, false])(
    'resolves only the verified pending change when the void arrives first (%s)',
    async (voidFirst) => {
      const { native, sub, bill } = await setup()
      const change = { ...bill, id: 'in_change', billing_reason: 'subscription_update' }
      const pending = (id: string) =>
        stripeEvent('customer.subscription.updated', {
          ...sub,
          pending_update: { expires_at: 1_700_001_000 },
          latest_invoice: voidFirst ? { id } : id,
        })
      await native.expectDelivery([failed(bill), pending('in_other')])
      if (voidFirst) {
        await native.expectDelivery([failed(change), voided(change), voided(change)])
        expect(payments()).toContainEqual(
          expect.objectContaining({ invoiceId: change.id, outcome: 'failed' })
        )
        await native.expectDelivery(pending(change.id))
      } else {
        await native.expectDelivery([
          pending(change.id),
          pending(change.id),
          voided({ ...change, customer: 'cus_other' }),
          voided({ ...change, parent: null }),
          voided({ ...change, parent: { subscription_details: { subscription: 'sub_other' } } }),
          voided({ ...change, billing_reason: 'subscription_cycle' }),
        ])
        expect(payments()).toContainEqual(
          expect.objectContaining({ invoiceId: change.id, changeEvidence: 'pending' })
        )
        await native.expectDelivery(voided(change))
      }
      await native.expectDelivery([failed(change), voided(change)])
      expect(payments()).toContainEqual(
        expect.objectContaining({ invoiceId: change.id, outcome: 'void' })
      )
      expect(ledger('user').billingBlocked).toBe(true)
      await native.expectDelivery(paid(bill))
      expect(ledger('user').billingBlocked).toBe(false)
      expect(f.mail).toHaveBeenCalledTimes(voidFirst ? 2 : 1)
      expect(f.retrieve.mock.calls).toEqual(Array(voidFirst ? 2 : 3).fill([sub.id]))
    }
  )

  it.each(scopes)('blocks %s admissions across renewal in both delivery orders', async (scope) => {
    const { native, bill, sub, value, limits, charge, balances, admit, userId } = await setup(scope)
    firstTier().includedUsageLimitUsd = scope === 'pooled' ? '1' : '5'
    const initial = await admit()
    await charge(initial, 4)
    sub.status = 'past_due'
    await native.expectDelivery(updateEvent(value))
    expect(await limits(initial)).toMatchObject({ isExceeded: false, limit: 5, currentUsage: 4 })
    for (const beforeRenewal of [true, false]) {
      const old = await admit()
      const failure = { ...bill, id: beforeRenewal ? 'in_first' : 'in_second' }
      renew(sub.items.data[0])
      const update = updateEvent(value)
      await native.expectDelivery(
        beforeRenewal ? [failed(failure), update] : [update, failed(failure)]
      )
      const live = await admit()
      await charge(live, 4)
      await native.expectDelivery(update)
      const blocked = { isExceeded: true, currentUsage: 4, limit: 0 }
      expect(await limits(live)).toMatchObject(blocked)
      expect(await limits(old)).toMatchObject(blocked)
      if (scope === 'user')
        expect(await checkServerSideUsageLimits({ userId })).toMatchObject(blocked)
      const report =
        scope === 'user'
          ? await getBilling(new NextRequest('http://localhost/api/billing'))
          : await teamReport()
      const { data } = await report.json()
      expect(data.billingBlocked).toBe(true)
      if (scope === 'user') expect(data).toMatchObject({ usageLimit: 5, currentUsage: 4 })
      else if (scope === 'pooled')
        expect(data).toMatchObject({ totalUsageLimit: 5, totalCurrentUsage: 4 })
      else
        expect(data.members.find((m: { userId: string }) => m.userId === userId)).toMatchObject({
          usageLimit: 5,
          currentUsage: 4,
        })
      await charge(old, 1)
      await native.expectDelivery([
        stripeEvent('invoice.payment_succeeded', { ...failure, status: 'paid' }),
        failed(failure),
      ])
      expect(await limits(live)).toMatchObject({ isExceeded: false, currentUsage: 4, limit: 5 })
      expect((await limits(old)).currentUsage).toBe(5)
      expect(balances()[0].lastPeriodCost).toBe(4)
    }
    expect(f.mail).toHaveBeenCalledTimes(2)
  })
})

it('initializes a new team before purchase and keeps one ledger on activation', async () => {
  const { native, value } = await creation('organization')
  f.tables.organization_billing_ledger = []
  f.tables.organization_member_billing_ledger = []
  const report = await teamReport()
  expect((await report.json()).data).toMatchObject({ totalCurrentUsage: 0, subscriptionTier: null })
  expect(ledger('organization').currentPeriodCost).toBe('0')
  await native.expectDelivery(value)
  expect(f.tables.organization_billing_ledger).toHaveLength(1)
})

it.each(['active', 'past_due'] as const)(
  'never recreates a missing team ledger after cancellation from %s',
  async (status) => {
    const { native, value, sub } = await creation('organization')
    sub.status = status
    await native.expectDelivery(value)
    const key = usagePeriodKey(contract().metadata.usageSubscription)
    ledger('organization').currentPeriodCost = '58'
    const cancel = deletionEvent(value)
    await native.expectDelivery(cancel)
    expect(contract().metadata.usageSubscription).toBeUndefined()
    expect(contract().metadata.usageSettlements[key]).toMatchObject({
      currentPeriodCost: '58',
      billedOverage: '8',
    })
    expect(invoiceAmounts()).toEqual([800])

    const rows = f.tables.organization_billing_ledger
    f.tables.organization_billing_ledger = []
    const before = structuredClone(f.tables)
    expect((await teamReport()).status).toBe(500)
    expect(f.tables).toEqual(before)
    const replacement = event('cus_team', 'sub_replacement')
    f.mail.mockClear()
    await native.expectDelivery(replacement, 400)
    expect(f.tables).toEqual(before)
    expect(f.mail).not.toHaveBeenCalled()

    f.tables.organization_billing_ledger = rows
    await native.expectDelivery(replacement)
    ledger('organization').currentPeriodCost = '3'
    await native.expectDelivery([replacement, cancel])
    expect(ledger('organization').currentPeriodCost).toBe('3')
  }
)

it.each(scopes)(
  'rejects a missing %s payer ledger and settles the restored balance once',
  async (scope) => {
    const { native, value, userId, admit, balances } = await paidContract(scope)
    const billingContext = await admit()
    if (scope === 'user') addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
    const cost = scope === 'pooled' ? 58 : 18
    for (const row of balances()) row.currentPeriodCost = String(cost)
    const table = ledgerTable(scope === 'user' ? 'user' : 'organization')
    const rows = f.tables[table]
    f.tables[table] = []
    const before = structuredClone(f.tables)
    const cancel = deletionEvent(value)
    await native.expectDelivery(cancel, 400)
    expect(f.tables).toEqual(before)
    expect(await checkServerSideUsageLimits({ userId, billingContext })).toMatchObject({
      isExceeded: true,
      limit: 0,
    })
    if (scope === 'user') {
      await expect(getPersonalBillingSnapshot(userId)).rejects.toThrow('billing ledger is missing')
      await expect(getUserUsageData(userId)).rejects.toThrow('billing ledger is missing')
    } else {
      expect((await teamReport()).status).toBe(500)
    }
    expect(f.tables[table]).toEqual([])
    f.tables[table] = rows
    await native.expectDelivery([cancel, cancel])
  }
)

it('shares the remaining onboarding grant across retained workflow and restored usage', async () => {
  const userId = 'user_123'
  const { native, created, completed } = await checkoutFixture()
  const billingContext = await personalContext()
  const check = () => checkServerSideUsageLimits({ userId, billingContext })
  const key = usagePeriodKey(billingContext.subscription!)
  ledger('user').customUsageLimit = '100'
  await native.expectDelivery(completed)
  ledger('user').currentPeriodCost = '9'
  expect(await check()).toMatchObject({ isExceeded: false, currentUsage: 3, limit: 10 })
  await native.expectDelivery(deletionEvent(created))
  const live = { userId, billingContext: await personalContext(), reason: 'restored default' }
  await accrueUserUsageCost({ ...live, cost: 5 })
  expect(await check()).toMatchObject({ isExceeded: false, currentUsage: 3, limit: 5 })
  expect((await db.transaction((tx) => readUsagePeriod(tx, billingContext))).allowance).toBe(10)
  await accrueUserUsageCost({ ...live, cost: 2 })
  expect(await check()).toMatchObject({ isExceeded: true, currentUsage: 3 })
  await accrueUserUsageCost({ userId, billingContext, cost: 1, reason: 'late workflow charge' })
  expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe('4')
  expect(ledger('user').currentPeriodCost).toBe(7)
  expect((await check()).isExceeded).toBe(true)
  expect((await checkServerSideUsageLimits(live)).isExceeded).toBe(true)
})

it('reports the repaired grant and ledger in the first read of a canceled native default row', async () => {
  const { native, created, completed } = await checkoutFixture()
  const subscription = contract().metadata.usageSubscription
  const admitted = { subscription, currentUsage: 3, onboardingAllowanceUsd: 10 }
  await native.expectDelivery(completed)
  Object.assign(ledger('user'), { currentPeriodCost: '4', customUsageLimit: '50' })
  await native.expectDelivery(deletionEvent(created))
  expect(await getPersonalBillingSnapshot('user_123')).toMatchObject({
    subscription: { stripeSubscriptionId: null },
    currentPeriodCost: 0,
    limit: 7,
    isExceeded: false,
  })
  expect(ledger('user').grantedOnboardingAllowanceUsd).toBe('7')
  expect(await getUserUsageData('user_123', admitted)).toMatchObject({
    currentUsage: 3,
    limit: 10,
    billingPeriodStart: admitted.subscription.periodStart,
  })
})
it.each([
  { read: getUserUsageData, expected: expect.objectContaining({ currentUsage: 0, limit: 7 }) },
  {
    read: getUserUsageLimitInfo,
    expected: expect.objectContaining({ currentLimit: 7, minimumLimit: 7 }),
  },
])('reads post-restoration stats in $read.name', async ({ read, expected }) => {
  const { native, completed, created } = await checkoutFixture()
  await native.expectDelivery(completed)
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  contract().status = 'canceled'
  Object.assign(ledger('user'), {
    currentPeriodCost: '4',
    currentPeriodCopilotCost: '2',
    customUsageLimit: '50',
  })
  expect(await read('user_123')).toEqual(expected)
  expect(contract().metadata.usageSettlements[key]).toMatchObject({
    currentPeriodCost: '4',
    currentPeriodCopilotCost: '2',
  })
  ledger('user').currentPeriodCost = '1'
  await native.expectDelivery(deletionEvent(created))
  expect(ledger('user')).toMatchObject({
    currentPeriodCost: '1',
    lastPeriodCost: '4',
    lastPeriodCopilotCost: '2',
  })
})

it('restores a default before cancellation delivery for a separate paid row', async () => {
  const { userId, native, value } = await paidContract('user')
  addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
  contract().status = 'canceled'
  Object.assign(ledger('user'), usageCosts('14', '2'))
  expect(await getUserUsageData(userId)).toMatchObject({ currentUsage: 0, lastPeriodCost: 14 })
  expect(f.invoice).not.toHaveBeenCalled()
  ledger('user').currentPeriodCost = '1'
  await native.expectDelivery([deletionEvent(value), deletionEvent(value)])
  expect(invoiceAmounts()).toEqual([400])
  expect(ledger('user')).toMatchObject({
    currentPeriodCost: '1',
    lastPeriodCost: '14',
    lastPeriodCopilotCost: '2',
  })
})

vi.mock('@/lib/uploads/core/storage-service', () => ({ deleteFile: vi.fn(), uploadFile: vi.fn() }))

it('commits the refund before storage deletion and retries a failed deletion at cleanup', async () => {
  await paidContract()
  const file = { id: 'file', workspaceId: 'ws', key: 'ws/stored', size: 80 }
  f.tables.workspace_file = [file]
  f.tables.organization[0].storageUsedBytes = 180
  const remove = (id = 'ws') => deleteWorkspaceFile(id, file.id, 'owner-B')
  f.failCommit = true
  await expect(remove()).rejects.toThrow('Commit failed')
  expect(deleteFile).not.toHaveBeenCalled()
  expect(f.tables.workspace_file).toEqual([file])
  expect(f.tables.organization[0].storageUsedBytes).toBe(180)
  expect(f.tables.idempotency_key).toEqual([])
  f.failCommit = false
  vi.mocked(deleteFile).mockRejectedValueOnce(new Error('Storage unavailable'))
  await expect(remove()).rejects.toThrow('Storage unavailable')
  expect(f.tables.workspace_file).toEqual([])
  expect(f.tables.organization[0].storageUsedBytes).toBe(100)
  f.tables.workspace.push({ ...f.tables.workspace[0], id: 'other' })
  await expect(remove('other')).rejects.toMatchObject({ status: 403 })
  expect(deleteFile).toHaveBeenCalledOnce()
  f.tables.idempotency_key[0].createdAt = new Date(0)
  await cleanReceipts()
  await cleanReceipts()
  expect(vi.mocked(deleteFile).mock.calls).toEqual(
    Array(2).fill([{ key: file.key, context: 'workspace' }])
  )
  expect(f.tables.organization[0].storageUsedBytes).toBe(100)
  expect(f.tables.idempotency_key).toEqual([])
})

it.each(['user_012', 'user_234'])(
  'checks personal admin %s capacity in payer lock order',
  async (recipient) => {
    const { userId } = await paidContract('user')
    const capacity = 1024 ** 3
    firstTier().storageLimitGb = 1
    f.tables.workspace = [
      {
        id: 'ws',
        ownerId: userId,
        billingOwnerType: 'user',
        billingOwnerUserId: userId,
        billingOwnerOrganizationId: null,
      },
    ]
    f.tables.permissions = [
      { userId: recipient, entityType: 'workspace', entityId: 'ws', permissionType: 'admin' },
    ]
    f.tables.workspace_file = [{ workspaceId: 'ws', size: 80 }]
    f.tables.subscription.push(
      personalSubscription(firstTier(), {
        id: 'recipient',
        referenceId: recipient,
        status: 'active',
      })
    )
    ledger('user').storageUsedBytes = 180
    f.tables.user_stats.push({ userId: recipient, storageUsedBytes: capacity - 79 })
    const move = () =>
      updateWorkspaceBillingOwner({
        workspaceId: 'ws',
        workspaceOwnerId: userId,
        actingUserId: userId,
        sourceOrganizationId: null,
        billingOwner: { type: 'user', userId: recipient },
      })
    const balances = () => f.tables.user_stats.map((row) => row.storageUsedBytes)
    await expect(move()).rejects.toThrow('Storage limit exceeded')
    expect(balances()).toEqual([180, capacity - 79])
    expect(f.tables.workspace[0].billingOwnerUserId).toBe(userId)
    f.tables.user_stats[1].storageUsedBytes--
    await move()
    expect(balances()).toEqual([100, capacity])
  }
)

it.each(['pooled', 'individual'] as const)(
  'keeps other storage intact through %s team transfer, release and deletion',
  async (scope) => {
    firstTier().storageLimitGb = 1
    await paidContract(scope)
    const bridge = await import('@/lib/yjs/server/snapshot-bridge')
    const drain = vi
      .spyOn(bridge, 'runYjsDrainFencedTransaction')
      .mockImplementation((_, run, tx) => run(tx!))
    onTestFinished(() => drain.mockRestore())
    f.tables.member[0].userId = 'user_123'
    f.tables.workspace_file = [
      { id: 'file', workspaceId: 'ws', uploadedBy: 'member-C', key: 'ws/file', size: 80 },
      { id: 'other', workspaceId: 'other-ws', size: 100 },
    ]
    f.tables.organization[0].storageUsedBytes = 80
    f.tables.user_stats[0].storageUsedBytes = 100
    const personal = addTier('personal', null, {
      ownerType: 'user',
      usageScope: 'individual',
      storageLimitGb: 1,
    })
    f.tables.subscription.push(personalSubscription(personal, { id: 'user', status: 'active' }))
    const balances = () => [
      f.tables.organization[0].storageUsedBytes,
      f.tables.user_stats[0].storageUsedBytes,
    ]
    const change = (release: boolean) =>
      updateWorkspaceBillingOwner({
        actingUserId: 'user_123',
        workspaceId: 'ws',
        workspaceOwnerId: 'user_123',
        sourceOrganizationId: release ? 'org_123' : null,
        billingOwner: release
          ? { type: 'user', userId: 'user_123' }
          : { type: 'organization', organizationId: 'org_123' },
      })
    f.tables.workspace[0].ownerId = 'user_123'
    f.failCommit = true
    await expect(change(true)).rejects.toThrow('Commit failed')
    expect(balances()).toEqual([80, 100])
    f.failCommit = false
    const stats = f.tables.user_stats
    f.tables.user_stats = []
    await expect(change(true)).rejects.toThrow('Missing storage account')
    expect(f.tables.workspace[0].billingOwnerOrganizationId).toBe('org_123')
    f.tables.user_stats = stats
    expect(balances()).toEqual([80, 100])
    f.billingEnabled = false
    await change(true)
    expect(balances()).toEqual([0, 180])
    f.billingEnabled = true
    await change(false)
    expect(balances()).toEqual([80, 100])
    // A team can always release to the original owner, even if that user is over quota.
    f.tables.user_stats[0].storageUsedBytes = 1024 ** 3
    await change(true)
    expect(balances()).toEqual([0, 1024 ** 3 + 80])
    f.tables.user_stats[0].storageUsedBytes = 180
    await deleteWorkspaceFile('ws', 'file', 'user_123')
    expect(deleteFile).toHaveBeenCalledExactlyOnceWith({ key: 'ws/file', context: 'workspace' })
    expect(f.tables.workspace_file.map((file) => file.id)).toEqual(['other'])
    expect(balances()).toEqual([0, 100])

    const file = (name: string) => ({
      key: `ws/${name}`,
      path: `/${name}`,
      name,
      type: 'text/plain',
      size: 80,
    })
    const upload = (name: string) =>
      uploadWorkspaceFile('ws', 'user_123', Buffer.alloc(80), name, 'text/plain')
    // Preflight passes on the personal account. Transfer wins before upload publication.
    const capacity = 1024 ** 3
    f.tables.organization[0].storageUsedBytes = capacity
    vi.mocked(uploadFile).mockImplementationOnce(async () => {
      await change(false)
      return file('over')
    })
    await expect(upload('over')).rejects.toThrow('Storage limit exceeded')
    expect(balances()).toEqual([capacity, 100])
    expect(f.tables.workspace_file.map((row) => row.key)).not.toContain('ws/over')
    expect(deleteFile).toHaveBeenLastCalledWith({ key: 'ws/over', context: 'workspace' })
    await change(true)
    f.tables.organization[0].storageUsedBytes = 0

    // A transfer cannot count a visible file before the original payer has been charged.
    const inserted = createBarrier()
    const release = createBarrier()
    f.fileInserted.mockImplementationOnce(() => {
      inserted.release()
      return release.promise
    })
    vi.mocked(uploadFile).mockResolvedValueOnce(file('new'))
    f.events = []
    const uploading = upload('new')
    await Promise.race([inserted.promise, uploading])
    const transfer = change(false)
    await vi.waitFor(() => expect(f.events).toContain('wait')).finally(release.release)
    await Promise.all([uploading, transfer])
    expect(balances()).toEqual([80, 100])
    expect(f.fileInserted).toHaveBeenCalledWith('transaction')
    expect(f.events.indexOf('workspace-key share')).toBeGreaterThanOrEqual(0)
    expect(f.events.indexOf('workspace-key share')).toBeLessThan(f.events.indexOf('wait'))

    // A release during provider I/O must charge the new owner on publication.
    vi.mocked(uploadFile).mockImplementationOnce(async () => {
      expect(f.held).toBe(false)
      await change(true)
      return file('second')
    })
    await upload('second')
    expect(balances()).toEqual([0, 260])
    vi.mocked(uploadFile).mockResolvedValueOnce(file('failed'))
    f.failCommit = true
    await expect(upload('failed')).rejects.toThrow('Commit failed')
    expect(balances()).toEqual([0, 260])
    expect(f.tables.workspace_file.map((row) => row.key)).not.toContain('ws/failed')
    expect(deleteFile).toHaveBeenLastCalledWith({ key: 'ws/failed', context: 'workspace' })
    f.failCommit = false

    f.tables.knowledge_base = [{ id: 'kb', workspaceId: 'ws', deletedAt: null }]
    f.tables.document = []
    f.tables.embedding = []
    const doc = {
      filename: 'text',
      fileUrl: '/api/files/serve/shared',
      fileSize: 20,
      mimeType: 'text/plain',
    }
    const [a, b] = await createDocumentRecords([doc, doc], 'kb', 'request', 'user_123')
    expect(balances()).toEqual([0, 300])
    f.tables.organization[0].storageUsedBytes = capacity - 199
    await expect(change(false)).rejects.toThrow('Storage limit exceeded')
    expect(balances()).toEqual([capacity - 199, 300])
    expect(f.tables.workspace[0].billingOwnerType).toBe('user')
    f.tables.organization[0].storageUsedBytes = 0
    await change(false)
    expect(balances()).toEqual([200, 100])
    vi.mocked(deleteFile).mockClear()
    await deleteDocument(a.documentId, 'request')
    expect(balances()).toEqual([180, 100])
    expect(deleteFile).not.toHaveBeenCalled()
    await deleteDocument(b.documentId, 'request')
    expect(balances()).toEqual([160, 100])
    expect(deleteFile).toHaveBeenCalledOnce()
    f.billingEnabled = false
    vi.mocked(uploadFile).mockResolvedValueOnce(file('disabled'))
    const disabled = await upload('disabled')
    expect(balances()).toEqual([240, 100])
    f.billingEnabled = true
    await deleteWorkspaceFile('ws', disabled.id, 'user_123')
    expect(balances()).toEqual([160, 100])
  }
)

it('refunds a knowledge base once and retries competing tag names and slots in the same transaction', async () => {
  firstTier().storageLimitGb = 1
  await paidContract()
  const bridge = await import('@/lib/yjs/server/snapshot-bridge')
  const drain = vi
    .spyOn(bridge, 'runYjsDrainFencedTransaction')
    .mockImplementation((_, run) => db.transaction(run))
  const refresh = vi.spyOn(bridge, 'refreshEntityListSession').mockResolvedValue(undefined)
  onTestFinished(() => {
    drain.mockRestore()
    refresh.mockRestore()
  })
  f.tables.organization[0].storageUsedBytes = 80
  f.tables.knowledge_base = [{ id: 'kb', workspaceId: 'ws', deletedAt: null }]
  f.tables.document = [{ id: 'gone', knowledgeBaseId: 'kb', fileSize: 25, deletedAt: new Date() }]
  f.tables.knowledge_base_tag_definitions = []
  const doc = {
    filename: 'text',
    fileUrl: 'data:text/plain;base64,QUJD',
    fileSize: 3,
    mimeType: 'text/plain',
    documentTagsData: JSON.stringify(
      ['sector', 'sector', 'region'].map((tagName) => ({
        tagName,
        value: tagName,
        fieldType: 'text',
      }))
    ),
  }
  f.failure = 'tag-race'
  await createDocumentRecords([doc, doc], 'kb', 'request', 'member-C')
  expect(f.tables.knowledge_base_tag_definitions.map((d) => d.displayName)).toEqual([
    'other',
    'sector',
    'region',
  ])
  expect(f.tables.document.slice(1)).toEqual(
    Array(2).fill(expect.objectContaining({ tag1: null, tag2: 'region', tag3: 'sector' }))
  )
  expect(f.tables.organization[0].storageUsedBytes).toBe(86)
  const remove = () => deleteSavedEntity('knowledge_base', 'kb', 'ws')
  f.failCommit = true
  await expect(remove()).rejects.toThrow('Commit failed')
  expect(f.tables.organization[0].storageUsedBytes).toBe(86)
  f.failCommit = false
  // Both see the base before starting their transaction. Deletion commits first.
  const start = createBarrier()
  f.tail = start.promise
  const deleting = remove()
  await vi.waitFor(() => expect(f.tail).not.toBe(start.promise))
  const afterDelete = f.tail
  const creating = createDocumentRecords([doc], 'kb', 'request', 'member-C')
  await vi.waitFor(() => expect(f.tail).not.toBe(afterDelete)).finally(start.release)
  expect(await deleting).toBe(true)
  await expect(creating).rejects.toThrow('Knowledge base not found')
  expect(f.tables.document).toHaveLength(3)
  expect(await remove()).toBe(false)
  expect(f.tables.organization[0].storageUsedBytes).toBe(80)
  expect(refresh).toHaveBeenCalledOnce()
})

it.each(owners)('writes only finite %s limits', async (owner) => {
  const personal = owner === 'user'
  await paidContract(personal ? 'user' : 'pooled')
  firstTier().canEditUsageLimit = true
  const edit = (limit: number) =>
    personal
      ? updateUserUsageLimit('user_123', limit)
      : updateOrganizationUsageLimit('org_123', limit)
  f.writes.mockClear()
  const reads = f.queries.length
  const response = await setLimit(
    new NextRequest('http://localhost/api/usage', {
      method: 'PUT',
      body: `{"context":"${owner}","organizationId":"org_123","limit":1e999}`,
    })
  )
  expect(response.status).toBe(400)
  expect(f.queries).toHaveLength(reads)
  expect((await edit(Number.POSITIVE_INFINITY)).success).toBe(false)
  if (!personal) expect((await edit(Number.MAX_VALUE)).success).toBe(false)
  expect(f.writes).not.toHaveBeenCalled()
  expect((await edit(100)).success).toBe(true)
})

it.each([50, 150])('keeps the closed pooled cap when the next cap is $%i', async (cap) => {
  const { native, value, sub, admit, charge, limits } = await paidContract('pooled')
  const original = await admit()
  firstTier().canEditUsageLimit = true
  const edit = (limit: number) => updateOrganizationUsageLimit('org_123', limit)
  expect((await edit(100)).success).toBe(true)
  await charge(original, 79)
  renew(sub.items.data[0])
  const renewal = updateEvent(value)
  await native.expectDelivery(renewal)
  expect((await edit(cap)).success).toBe(true)
  await native.expectDelivery(renewal)
  const accrued = await charge(original, 1)
  if (cap > 100) await charge(original, 20)
  expect(await limits(original)).toMatchObject({
    limit: 100,
    currentUsage: cap > 100 ? 100 : 80,
    isExceeded: cap > 100,
  })
  expect(await limits(await admit())).toMatchObject({ currentUsage: 0, limit: cap })
  const warn = vi
    .spyOn(await import('@/lib/billing/core/usage'), 'maybeSendUsageThresholdEmail')
    .mockResolvedValue(undefined)
  onTestFinished(() => {
    warn.mockRestore()
  })
  await executionLogger.notifyWorkflowUsage({ context: original, accrued: accrued! })
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ limit: 100, percentBefore: 79, percentAfter: 80 })
  )
})

it.each(scopes)(
  'applies an allowance edit to the current %s balance without a new period',
  async (scope) => {
    const { limits, charge, admit, balances, value, native } = await paidContract(scope)
    const billingContext = await admit()
    for (const row of balances()) Object.assign(row, usageCosts('19', '3'))
    balances()[0].billedOverageThisPeriod = '1'
    if (scope === 'user') addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
    firstTier().includedUsageLimitUsd = '20'
    expect(await limits(billingContext)).toMatchObject({
      currentUsage: 19,
      limit: scope === 'pooled' ? 100 : 20,
      isExceeded: false,
    })
    await charge(billingContext, 2)
    await native.expectDelivery([updateEvent(value), updateEvent(value)])
    for (const row of balances())
      expect(row).toMatchObject({ currentPeriodCost: 21, currentPeriodCopilotCost: '3' })
    expect(balances()[0].billedOverageThisPeriod).toBe('1')
    expect(contract().metadata.usageSettlements).toBeUndefined()
    await native.expectDelivery(deletionEvent(value))
  }
)
it.each(scopes)(
  'reports the live %s warning interval across overlapping subscriptions and a ranked return',
  async (scope) => {
    const { native, value, sub, admit, balances, charge, limits } = await paidContract(scope)
    firstTier().includedUsageLimitUsd = scope === 'pooled' ? '20' : '100'
    const original = await admit()
    await charge(original, 55, true)
    balances()[0].billedOverageThisPeriod = '3'
    const other = stripeEvent(value.type, { ...structuredClone(sub), id: 'sub_next' })
    stripeObject(other).items.data[0].current_period_end++
    contract().metadata = JSON.parse(JSON.stringify(contract().metadata))
    const before = structuredClone(balances())
    await native.expectDelivery([other, updateEvent(other)])
    const next = await admit()
    expect(next.subscription?.stripeSubscriptionId).toBe('sub_next')
    expect(balances()).toEqual(before)
    await charge(next, 24)
    expect(await charge(original, 1, true)).toEqual({
      currentUsageBefore: 79,
      currentUsageAfter: 80,
    })
    for (const row of balances()) expect(row.currentPeriodCost).toBe(80)
    firstTier().includedUsageLimitUsd = '120'
    expect(await limits(original)).toMatchObject({
      currentUsage: 80,
      limit: 100,
      isExceeded: false,
    })
    await charge(next, 20)
    expect(await limits(next)).toMatchObject({ currentUsage: 100, isExceeded: false })
    expect(await limits(original)).toMatchObject({
      currentUsage: 100,
      limit: 100,
      isExceeded: true,
    })
    expect(
      contract().metadata.usageSettlements[usagePeriodKey(original.subscription!)]
    ).toMatchObject({
      currentPeriodCost: '56',
      currentPeriodCopilotCost: '56',
      billedOverage: '3',
    })
    const cancel = deletionEvent(other)
    await native.expectDelivery([cancel, cancel])
    expect((await admit()).subscription?.stripeSubscriptionId).toBe(sub.id)
    for (const row of balances())
      expect(row).toMatchObject({ currentPeriodCost: 100, currentPeriodCopilotCost: 56 })
    expect(balances()[0].billedOverageThisPeriod).toBe('3')
    renew(sub.items.data[0])
    await native.expectDelivery([updateEvent(value), updateEvent(value)])
    await charge(next, 2, true)
    expect((await limits(next)).currentUsage).toBe(102)
    expect((await limits(await admit())).currentUsage).toBe(0)
    for (const row of balances())
      expect(row).toMatchObject({ ...usageCosts('0', '0'), lastPeriodCost: 100, totalCost: 102 })
    expect(balances()[0].billedOverageThisPeriod).toBe('0')
    const outgoing = f.tables.subscription.find((row) => row.id === next.subscription!.id)!
    expect(outgoing.metadata.usageSettlements[usagePeriodKey(next.subscription!)]).toMatchObject({
      currentPeriodCost: '102',
      currentPeriodCopilotCost: '58',
      billedOverage: '3',
    })
  }
)
it.each(scopes)(
  'acknowledges a delayed %s update without reopening the previous period',
  async (scope) => {
    const { native, value, sub, charge, admit, limits } = await paidContract(scope)
    const original = await admit()
    await charge(original, 4, true)
    const delayed = structuredClone(updateEvent(value))
    renew(sub.items.data[0])
    await native.expectDelivery(updateEvent(value))
    const current = await admit()
    await charge(current, 3)
    const before = structuredClone(f.tables)
    await native.expectDelivery([delayed, delayed])
    expect(f.tables).toEqual(before)
    await charge(original, 1)
    expect((await limits(original)).currentUsage).toBe(5)
    expect((await limits(current)).currentUsage).toBe(3)
  }
)
it.each(scopes)('bills the %s remainder only after a committed period close', async (scope) => {
  const { native, value, sub, charge, admit } = await paidContract(scope)
  const context = await admit()
  await charge(context, scope === 'pooled' ? 99.99 : 59.99)
  expect(f.invoice).not.toHaveBeenCalled()
  renew(sub.items.data[0])
  const renewal = updateEvent(value)
  f.failCommit = true
  await native.expectDelivery(renewal, 500)
  expect(f.invoice).not.toHaveBeenCalled()
  f.failCommit = false
  await native.expectDelivery([renewal, renewal])
  expect(invoiceAmounts()).toEqual([4999])
  await charge(context, 0.01)
  expect(invoiceAmounts()).toEqual([4999, 1])
})

it.each(['created', 'checkout', 'updated'])(
  'collects the outgoing individual receipt on %s redelivery after a pooled handover',
  async (source) => {
    const purchase =
      source === 'created' ? await creation('organization') : await checkoutFixture('organization')
    const { native } = purchase
    const incoming =
      'value' in purchase
        ? purchase.value
        : source === 'checkout'
          ? purchase.completed
          : updateEvent(purchase.created)
    await native.expectDelivery(individualContract())
    ledger('organization').currentPeriodCost = '55'
    f.tables.organization_member_billing_ledger[0].currentPeriodCost = '55'
    f.invoice.mockRejectedValueOnce(new Error('Invoice not created'))
    await native.expectDelivery(incoming, 500)
    const notices = recipients()
    ledger('organization').currentPeriodCost = '3'
    await native.expectDelivery([incoming, incoming])
    expect(f.invoice).toHaveBeenCalledTimes(2)
    expect(f.invoice.mock.calls[1]).toEqual(f.invoice.mock.calls[0])
    expect(f.invoice.mock.calls[1][0].subscription).toBe('sub_first')
    expect(invoiceAmounts()).toEqual([4500])
    expect(ledger('organization').currentPeriodCost).toBe('3')
    expect(recipients()).toEqual(notices)
  }
)

it.each([false, true])(
  'retries only the failed renewal invoice after rotation (later renewal %s)',
  async (later) => {
    const { native, value, sub, charge, admit } = await paidContract()
    const context = await admit()
    const key = usagePeriodKey(context.subscription!)
    await charge(context, 55)
    renew(sub.items.data[0])
    const renewal = structuredClone(updateEvent(value))
    f.invoice.mockRejectedValueOnce(new Error('Invoice not created'))
    await native.expectDelivery(renewal, 500)
    expect(contract().metadata.usageSettlements[key].billedOverage).toBe('0')
    if (later) {
      renew(sub.items.data[0])
      await native.expectDelivery(updateEvent(value))
    }
    const current = await admit()
    await charge(current, 3)
    await native.expectDelivery([renewal, renewal])
    expect(f.invoice).toHaveBeenCalledTimes(2)
    expect(f.invoice.mock.calls[1]).toEqual(f.invoice.mock.calls[0])
    expect(invoiceAmounts()).toEqual([500])
    expect(contract().metadata.usageSettlements[key].billedOverage).toBe('5')
    expect(contract().periodStart).toEqual(current.subscription!.periodStart)
    expect(ledger('organization')).toMatchObject({
      currentPeriodCost: 3,
      billedOverageThisPeriod: '0',
    })
  }
)

it('collects the closed remainder once after billing resumes, without webhook replay', async () => {
  const { native, value, sub, charge, admit } = await paidContract()
  await charge(await admit(), 55)
  f.billingEnabled = false
  renew(sub.items.data[0])
  await native.expectDelivery(updateEvent(value))
  await cleanReceipts()
  expect(f.invoice).not.toHaveBeenCalled()
  f.billingEnabled = true
  await cleanReceipts()
  await cleanReceipts()
  expect(invoiceAmounts()).toEqual([500])
  expect(f.tables.idempotency_key).toEqual([])
  expect(ledger('organization').currentPeriodCost).toBe('0')
})

it('keeps the first activation notice and original invoice across idempotency expiry', async () => {
  const { native, value, sub } = await creation('organization')
  sub.status = 'past_due'
  await native.expectDelivery(value)
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  ledger('organization').currentPeriodCost = '55'
  sub.status = 'active'
  renew(sub.items.data[0])
  const renewal = updateEvent(value)
  f.finalize.mockRejectedValueOnce(new Error('Interrupted'))
  await native.expectDelivery(renewal, 500)
  expect(recipients()).toEqual(welcomeRecipients('organization'))
  // A fresh create now returns a different invoice, as it would after key expiry.
  f.retrieveInvoice.mockResolvedValueOnce({
    id: 'in_1',
    status: 'open',
    lines: { data: [{ amount: 500 }] },
  })
  await native.expectDelivery(renewal)
  expect(contract().metadata.usageSettlements[key].billedOverage).toBe('5')
  expect(f.invoice).toHaveBeenCalledOnce()
  expect(recipients()).toEqual(welcomeRecipients('organization'))
  expect(f.item).toHaveBeenCalledOnce()
  expect(f.finalize).toHaveBeenCalledOnce()
})

it('uses the original manual subscription terms for threshold and closing invoices', async () => {
  const { native, value, sub, charge, admit } = await paidContract('user')
  sub.collection_method = 'send_invoice'
  sub.days_until_due = 21
  await native.expectDelivery(updateEvent(value))
  f.threshold = 10
  const context = await admit()
  await charge(context, 20)
  await charge(context, 1)
  renew(sub.items.data[0])
  await native.expectDelivery(updateEvent(value))
  expect(invoiceAmounts()).toEqual([1000, 100])
  for (const [params] of f.invoice.mock.calls)
    expect(params).toMatchObject({
      customer: sub.customer,
      subscription: sub.id,
      collection_method: 'send_invoice',
      days_until_due: 21,
    })
})

function mockIssuedInvoice(id: string, amount: number, status = 'paid') {
  f.retrieveInvoice.mockResolvedValueOnce({ id, status, lines: { data: [{ amount }] } })
}

it.each(['lookup', 'create'])(
  'retries a failed live invoice %s without further usage',
  async (failure) => {
    f.threshold = 5
    const { charge, admit } = await paidContract()
    const context = await admit()
    await charge(context, 54)
    expect(f.tables.idempotency_key).toEqual([])
    const call = failure === 'lookup' ? f.retrieve : f.invoice
    call.mockRejectedValueOnce(new Error('Interrupted'))
    await charge(context, 1)
    expect(f.item).not.toHaveBeenCalled()
    await cleanReceipts()
    await cleanReceipts()
    expect(invoiceAmounts()).toEqual([500])
    if (failure === 'create') expect(f.invoice.mock.calls[1]).toEqual(f.invoice.mock.calls[0])
    expect(ledger('organization')).toMatchObject({
      currentPeriodCost: 55,
      billedOverageThisPeriod: '5',
    })
    expect(f.tables.idempotency_key).toEqual([])
  }
)

it('closes an obsolete live draft at zero and uses a fresh key for later debt', async () => {
  f.threshold = 1
  const { charge, admit } = await paidContract()
  const context = await admit()
  f.finalize.mockRejectedValueOnce(new Error('Still a draft'))
  await charge(context, 55)
  firstTier().includedUsageLimitUsd = '11'
  const invoice = (status: string, amount: number) => ({
    id: 'in_1',
    status,
    lines: { data: [{ id: 'il_1', amount }] },
  })
  f.retrieveInvoice.mockResolvedValueOnce(invoice('draft', 500))
  f.finalize.mockRejectedValueOnce(new Error('Lost acknowledgement'))
  await cleanReceipts()
  expect(f.updateLine).toHaveBeenCalledExactlyOnceWith('in_1', 'il_1', { amount: 0 })
  expect(f.tables.idempotency_key).toHaveLength(1)
  f.retrieveInvoice.mockResolvedValueOnce(invoice('paid', 0))
  await cleanReceipts()
  expect(f.tables.idempotency_key).toEqual([])
  expect(ledger('organization').billedOverageThisPeriod).toBe('0')
  await charge(context, 5)
  expect(f.invoice.mock.calls[1][1]).not.toEqual(f.invoice.mock.calls[0][1])
  expect(f.finalize.mock.calls.map(([id]) => id)).toEqual(['in_1', 'in_1', 'in_2'])
  expect(ledger('organization').billedOverageThisPeriod).toBe('5')
})

it('reduces a pending draft to the current debt before cleanup finalizes it', async () => {
  f.threshold = 1
  const { charge, admit } = await paidContract()
  f.finalize.mockRejectedValueOnce(new Error('Still a draft'))
  await charge(await admit(), 60)
  expect(invoiceAmounts()).toEqual([1000])
  firstTier().includedUsageLimitUsd = '11'
  f.retrieveInvoice.mockResolvedValue({
    id: 'in_1',
    status: 'draft',
    lines: { data: [{ id: 'il_1', amount: 1000 }] },
  })
  f.finalize.mockClear()
  f.updateLine.mockRejectedValueOnce(new Error('Draft edit failed'))
  await cleanReceipts()
  expect(f.finalize).not.toHaveBeenCalled()
  expect(f.tables.idempotency_key).toHaveLength(1)
  f.updateLine.mockClear()
  await cleanReceipts()
  expect(f.updateLine).toHaveBeenCalledExactlyOnceWith('in_1', 'il_1', { amount: 500 })
  expect(f.updateLine).toHaveBeenCalledBefore(f.finalize)
  expect(f.finalize).toHaveBeenCalledOnce()
  expect(ledger('organization').billedOverageThisPeriod).toBe('5')
  expect(f.tables.idempotency_key).toEqual([])
})

it.each(['paid', 'open', 'draft'])(
  'checks a %s invoice when a higher allowance closes the period at zero',
  async (status) => {
    const { native, value, sub, charge, admit } = await paidContract()
    matchTeamRoster(sub)
    const original = await admit()
    const key = usagePeriodKey(original.subscription!)
    const pooled = structuredClone(updateEvent(value))
    await charge(original, 50)
    addTier('individual', 'price_individual', { usageScope: 'individual' })
    sub.items.data[0].price.id = 'price_individual'
    await native.expectDelivery(updateEvent(value))
    f.finalize.mockRejectedValueOnce(new Error('Lost acknowledgement'))
    await charge(original, 5)
    const [pending] = f.tables.idempotency_key
    pending.createdAt = new Date(Date.now() - 8 * 86_400_000)
    firstTier().includedUsageLimitUsd = '12'
    await native.expectDelivery(pooled)
    renew(stripeObject(pooled).items.data[0])
    const renewal = updateEvent(pooled)
    f.retrieveInvoice.mockRejectedValueOnce(new Error('Lookup failed'))
    await native.expectDelivery(renewal, 500)
    expect(f.tables.idempotency_key).toEqual([pending])
    f.retrieveInvoice.mockResolvedValueOnce({
      id: 'in_1',
      status,
      lines: { data: [{ id: 'il_1', amount: 500 }] },
    })
    await native.expectDelivery([renewal, renewal])
    expect(f.retrieveInvoice).toHaveBeenLastCalledWith('in_1')
    const issued = status !== 'draft'
    expect(f.finalize).toHaveBeenCalledTimes(issued ? 1 : 2)
    if (!issued) expect(f.updateLine).toHaveBeenCalledExactlyOnceWith('in_1', 'il_1', { amount: 0 })
    expect(contract().metadata.usageSettlements[key].billedOverage).toBe(issued ? '5' : '0')
    await charge(original, 20)
    await cleanReceipts()
    expect(invoiceAmounts()).toEqual([500, issued ? 1000 : 1500])
    expect(contract().metadata.usageSettlements[key].billedOverage).toBe('15')
    expect(f.tables.idempotency_key).toEqual([])
  }
)

it('ignores an older same-scope price and an active update after cancellation', async () => {
  const { native, value, sub, admit, limits } = await paidContract()
  matchTeamRoster(sub)
  const stale = structuredClone(updateEvent(value))
  addTier('small', 'price_small', { includedUsageLimitUsd: '2' })
  sub.items.data[0].price.id = 'price_small'
  await native.expectDelivery(updateEvent(value))
  f.retrieve.mockResolvedValueOnce(sub)
  await native.expectDelivery(stale)
  expect((await limits(await admit())).limit).toBe(10)
  await native.expectDelivery(deletionEvent(value))
  const closed = structuredClone(f.tables)
  f.retrieve.mockResolvedValueOnce({ ...sub, status: 'canceled' })
  await native.expectDelivery(updateEvent(value))
  expect(f.tables).toEqual(closed)
})

it('only reopens a settled scope on a confirmed same-period return', async () => {
  f.threshold = 0
  const { native, value, sub, charge, admit, limits } = await paidContract()
  matchTeamRoster(sub)
  const original = await admit()
  await charge(original, 55)
  const prior = structuredClone(updateEvent(value))
  addTier('individual', 'price_individual', { usageScope: 'individual' })
  sub.items.data[0].price.id = 'price_individual'
  await native.expectDelivery(updateEvent(value))
  await charge(await admit(), 3)
  const before = structuredClone(f.tables)
  f.retrieve.mockRejectedValueOnce(new Error('Lookup failed')).mockResolvedValueOnce(sub)
  await native.expectDelivery(prior, 400)
  await native.expectDelivery(prior)
  expect(f.tables).toEqual(before)
  await charge(await admit(), 5)
  expect((await limits(await admit())).currentUsage).toBe(8)
  expect(invoiceAmounts()).toEqual([500])
  f.finalize.mockRejectedValueOnce(new Error('Lost acknowledgement'))
  await charge(original, 2)
  await native.expectDelivery(updateEvent(prior))
  expect((await limits(await admit())).currentUsage).toBe(57)
  mockIssuedInvoice('in_2', 200)
  await charge(await admit(), 1)
  await cleanReceipts()
  expect(invoiceAmounts()).toEqual([500, 200, 100])
  expect(ledger('organization').billedOverageThisPeriod).toBe('8')
})

it.each([false, true])(
  'prices the same shared usage identically when the last dollar is late (%s)',
  async (late) => {
    f.threshold = 0
    const { native, admit, charge } = await paidContract()
    firstTier().includedUsageLimitUsd = '2'
    const original = await admit()
    await charge(original, 5)
    addTier('larger', 'price_larger', { includedUsageLimitUsd: '10' })
    const next = event('cus_team', 'sub_next')
    const item = stripeObject(next).items.data[0]
    item.price.id = 'price_larger'
    item.current_period_end++
    await native.expectDelivery(next)
    await charge(await admit(), 40)
    if (!late) await charge(original, 1)
    renew(item)
    await native.expectDelivery(updateEvent(next))
    if (late) await charge(original, 1)
    expect(invoiceAmounts()).toEqual([])
    await charge(original, 5)
    await cleanReceipts()
    expect(invoiceAmounts()).toEqual([100])
  }
)

it.each([false, true])(
  'invoices shared late work once after handover (lost acknowledgement %s)',
  async (lost) => {
    f.threshold = 0
    const { native, admit, charge } = await paidContract()
    const original = await admit()
    const next = event('cus_team', 'sub_next')
    const item = stripeObject(next).items.data[0]
    item.current_period_end++
    await charge(original, 51)
    await native.expectDelivery(next)
    const current = await admit()
    await charge(current, 2)
    renew(item)
    await native.expectDelivery(updateEvent(next))
    if (lost) f.finalize.mockRejectedValueOnce(new Error('Lost acknowledgement'))
    await charge(original, 3)
    if (lost) mockIssuedInvoice('in_3', 300)
    await charge(current, 4)
    if (lost) expect(f.retrieveInvoice.mock.calls.slice(-3)).toEqual([['in_3'], ['in_3'], ['in_4']])
    await cleanReceipts()
    expect(f.tables.idempotency_key).toEqual([])
    expect(invoiceAmounts()).toEqual([100, 200, 300, 400])
    expect(f.invoice.mock.lastCall![0].subscription).toBe('sub_next')
    expect(new Set(f.item.mock.calls.map(([, options]) => options.idempotencyKey)).size).toBe(4)
    expect(ledger('organization').billedOverageThisPeriod).toBe('0')
  }
)

it.each(scopes)(
  'finalizes shared %s spending for every admitted contract before renewal',
  async (scope) => {
    const { native, value, sub, admit, balances, charge, limits, userId } =
      await paidContract(scope)
    if (scope === 'pooled') {
      firstTier().canEditUsageLimit = true
      expect((await updateOrganizationUsageLimit('org_123', 50)).success).toBe(true)
    }
    firstTier().includedUsageLimitUsd = scope === 'pooled' ? '11.8' : '59'
    const original = await admit()
    await charge(original, 55, true)
    const payment = {
      stripeSubscriptionId: sub.id,
      stripeCustomerId: sub.customer,
      invoiceId: 'in_a',
    }
    contract().metadata.invoicePayments = [payment]
    const next = stripeEvent(value.type, { ...structuredClone(sub), id: 'sub_next' })
    const item = stripeObject(next).items.data[0]
    item.current_period_end++
    await native.expectDelivery(next)
    const current = await admit()
    expect(current.subscription?.stripeSubscriptionId).toBe('sub_next')
    firstTier().includedUsageLimitUsd = '100'
    await charge(current, 5)
    const capped = { currentUsage: 60, limit: 59, isExceeded: true }
    expect(await limits(original)).toMatchObject(capped)
    if (scope === 'pooled') {
      expect((await updateOrganizationUsageLimit('org_123', 600)).success).toBe(true)
      expect(await limits(original)).toMatchObject({
        currentUsage: 60,
        limit: 600,
        isExceeded: false,
      })
    }
    const before = structuredClone(f.tables)
    renew(item)
    const update = updateEvent(next)
    f.failure = 'usage'
    await native.expectDelivery(update, 400)
    expect(f.tables).toEqual(before)
    f.failure = ''
    await native.expectDelivery([update, update])
    expect(await limits(original)).toMatchObject(capped)
    expect(await limits(current)).toMatchObject({
      currentUsage: 60,
      limit: scope === 'pooled' ? 600 : 100,
      isExceeded: false,
    })
    expect(await charge(original, 2, true)).toEqual({
      currentUsageBefore: 60,
      currentUsageAfter: 62,
    })
    expect(await charge(current, 1)).toEqual({ currentUsageBefore: 62, currentUsageAfter: 63 })
    await native.expectDelivery(update)
    expect(contract().metadata.invoicePayments).toEqual([payment])
    for (const context of [original, current]) {
      expect((await limits(context)).currentUsage).toBe(63)
      const admitted = context.subscription!
      const row = f.tables.subscription.find((row) => row.id === admitted.id)!
      const receipt = row.metadata.usageSettlements[usagePeriodKey(admitted)]
      const costs = usageCosts('63', '57')
      expect(receipt).toMatchObject({
        ...costs,
        subscription: { id: admitted.id, stripeSubscriptionId: admitted.stripeSubscriptionId },
      })
      if (scope === 'individual') expect(receipt.memberCosts[userId]).toMatchObject(costs)
    }
    expect((await limits(await admit())).currentUsage).toBe(0)
    for (const row of balances())
      expect(row).toMatchObject({
        ...usageCosts('0', '0'),
        lastPeriodCost: 60,
        totalCost: 63,
        totalCopilotCost: 57,
      })
  }
)
it('starts a fresh allowance when the first renewing subscription was never the usage owner', async () => {
  const { native, value, sub, admit, limits, charge } = await paidContract()
  const first = event('cus_team', 'sub_short')
  const second = event('cus_team', 'sub_middle')
  stripeObject(first).items.data[0].current_period_end -= 2
  stripeObject(second).items.data[0].current_period_end--
  await native.expectDelivery([first, second])
  const original = await admit()
  expect(original.subscription?.stripeSubscriptionId).toBe(sub.id)
  await charge(original, 55)
  for (const [index, contract] of [first, second, value].entries()) {
    renew(stripeObject(contract).items.data[0])
    await native.expectDelivery(updateEvent(contract))
    const renewed = await admit()
    expect((await limits(renewed)).currentUsage).toBe(index * 5)
    await charge(renewed, 5)
  }
  expect(invoiceAmounts()).toEqual([500])
})
it.each([
  ['individual', true, 10],
  ['individual', false, 10],
  ['pooled', true, 50],
  ['pooled', false, 50],
] as const)(
  'rotates shared %s usage once when both contracts renew (earlier end first %s)',
  async (scope, earlierFirst, included) => {
    const { native, value, sub, admit, limits, charge } = await paidContract(scope)
    const original = await admit()
    await charge(original, included)
    const other = event('cus_team', 'sub_next')
    const secondItem = stripeObject(other).items.data[0]
    secondItem.current_period_end++
    await native.expectDelivery(other)
    const second = await admit()
    await charge(second, 5)
    const rotate = async (earlier: boolean) => {
      renew(sub.items.data[0])
      renew(secondItem)
      await native.expectDelivery(updateEvent(earlier ? value : other))
      const fresh = await admit()
      expect(await limits(fresh)).toMatchObject({ currentUsage: 0, isExceeded: false })
      await charge(fresh, 4)
      await native.expectDelivery(updateEvent(earlier ? other : value))
      expect((await limits(await admit())).currentUsage).toBe(4)
      return fresh
    }
    const returning = await rotate(earlierFirst)
    await charge(await admit(), 6)
    await rotate(!earlierFirst)
    expect(invoiceAmounts()).toEqual([500])
    expect((await limits(original)).currentUsage).toBe(included + 5)
    await charge(original, 2, true)
    expect((await limits(original)).currentUsage).toBe(included + 7)
    expect((await limits(second)).currentUsage).toBe(included + 7)
    expect((await limits(returning)).currentUsage).toBe(10)
    expect((await limits(await admit())).currentUsage).toBe(4)
    expect(invoiceAmounts()).toEqual([500, 200])
  }
)
it.each(['pooled', 'individual'] as const)(
  'protects %s shared spending across a renewal between owner and balance reads',
  async (scope) => {
    const { native, admit, charge, limits } = await paidContract(scope)
    firstTier().includedUsageLimitUsd = scope === 'pooled' ? '11.8' : '59'
    const original = await admit()
    await charge(original, 59)
    const next = event('cus_team', 'sub_next')
    const item = stripeObject(next).items.data[0]
    item.current_period_end++
    await native.expectDelivery(next)
    expect((await admit()).subscription?.stripeSubscriptionId).toBe('sub_next')
    const capped = { currentUsage: 59, limit: 59, isExceeded: true }
    expect(await limits(original)).toMatchObject(capped)
    const before = structuredClone(f.tables)
    renew(item)
    await native.expectDelivery(updateEvent(next))
    expect((await limits(await admit())).currentUsage).toBe(0)
    expect(await limits(original)).toMatchObject(capped)
    const renewed = structuredClone(f.tables)
    Object.assign(f.tables, before)

    // The fixture serializes transactions. Model the committed renewal at the next SELECT
    // unless this transaction already holds the same team's conflicting row lock.
    const transaction = db.transaction.bind(db)
    let raced = false
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce((read) =>
      transaction(async (tx) => {
        f.events = []
        f.queries = []
        const select = tx.select.bind(tx)
        vi.spyOn(tx, 'select').mockImplementation((fields) => {
          if (f.queries.at(-1)?.sql.includes('usageSubscription')) {
            raced = true
            if (f.events[0] !== 'read-canonical' || f.queries[0].params[0] !== 'org_123')
              Object.assign((tx as typeof tx & { tables: Tables }).tables, renewed)
          }
          return select(fields)
        })
        return read(tx)
      })
    )
    onTestFinished(() => spy.mockRestore())
    expect(await limits(original)).toMatchObject(capped)
    expect(raced).toBe(true)
    expect(f.events).toEqual(['read-canonical', 'read-subscription', 'commit'])
    expect(f.queries.slice(0, 2)).toMatchObject([
      { sql: '"organization"."id" = $1', params: ['org_123'] },
      { sql: '"subscription"."id" = $1', params: [original.subscription!.id] },
    ])
  }
)
it('rotates once when the next subscription starts at the prior period end', async () => {
  const { native, admit, charge } = await paidContract()
  await charge(await admit(), 55, true)
  const other = event('cus_team', 'sub_next')
  renew(stripeObject(other).items.data[0])
  await native.expectDelivery([other, updateEvent(other)])
  expect(ledger('organization')).toMatchObject({ ...usageCosts('0', '0'), lastPeriodCost: 55 })
})
it.each(scopes)('compares exact %s costs before and after rotation', async (scope) => {
  const { native, sub, balances, value, admit, charge, limits } = await paidContract(scope)
  firstTier().includedUsageLimitUsd = scope === 'pooled' ? '0.201' : '1.005'
  const context = await admit()
  const below = '1.004999999999999999'
  const equal = '1.005'
  const above = '1.005000000000000001'
  f.compare = (value, cap) => {
    expect(cap).toBe(1.005)
    expect([below, equal, above]).toContain(value)
    return value !== below
  }
  f.add = (value, delta) => {
    if (!delta) return String(value)
    expect(delta).toBe(1e-18)
    return value === below ? equal : above
  }
  const check = async (isExceeded: boolean) => {
    expect(await limits(context)).toMatchObject({ currentUsage: 1.005, limit: 1.005, isExceeded })
  }
  for (const amount of [above, equal, below]) {
    for (const row of balances()) row.currentPeriodCost = amount
    await check(amount !== below)
    if (scope === 'user')
      expect((await getPersonalBillingSnapshot(context.billingUserId)).isExceeded).toBe(
        amount !== below
      )
  }
  renew(sub.items.data[0])
  await native.expectDelivery(updateEvent(value))
  await check(false)
  for (const expected of [equal, above]) {
    await charge(context, 1e-18)
    expect(
      contract().metadata.usageSettlements[usagePeriodKey(context.subscription!)].currentPeriodCost
    ).toBe(expected)
    await check(true)
  }
})
it.each(scopes)('restores exact %s decimal receipts after late accrual', async (scope) => {
  const { native, sub, balances, value, admit, charge } = await paidContract(scope)
  const original = await admit()
  const key = usagePeriodKey(original.subscription!)
  for (const row of balances()) Object.assign(row, usageCosts('0.1', '0.100000000000000001'))
  balances()[0].billedOverageThisPeriod = '0.123456789123456789'
  renew(sub.items.data[0])
  await native.expectDelivery(updateEvent(value))
  f.add = (value, delta) => {
    if (!delta) return String(value)
    const sums: Record<string, string> = {
      '0.1+0.2': '0.3',
      '0.100000000000000001+0.2': '0.300000000000000001',
      '0.3+0.7049999': '1.0049999',
      '1.0049999+1e-7': '1.005',
    }
    return sums[`${value}+${delta}`]
  }
  await charge(original, 0.2, true)
  expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe('0.3')
  await charge(original, 0.7049999)
  await charge(original, 1e-7)
  const receipt = JSON.parse(JSON.stringify(contract().metadata.usageSettlements[key]))
  await db.transaction((tx) => resetUsageForSubscription(original.subscription!, tx, receipt))
  expect(balances()).toHaveLength(scope === 'individual' ? 2 : 1)
  for (const row of balances())
    expect(row).toMatchObject(usageCosts('1.005', '0.300000000000000001'))
  expect(balances()[0].billedOverageThisPeriod).toBe('0.123456789123456789')
})
it.each(scopes)(
  'preserves same-period %s totals and rotates only on committed renewal',
  async (scope) => {
    const { native, sub, balances, value, admit } = await paidContract(scope)
    const key = usagePeriodKey((await admit()).subscription!)
    const notices = recipients()
    for (const row of balances()) Object.assign(row, usageCosts('55', '4'))
    balances()[0].billedOverageThisPeriod = '2'
    const update = updateEvent(value)
    const prior = structuredClone(update)
    update.request = { id: 'req_plan', idempotency_key: 'plan-change' }
    prior.created = update.created = 1750000000
    sub.cancel_at_period_end = true
    const item = sub.items.data[0]
    if (scope !== 'user') item.quantity = 7
    await native.expectDelivery([update, update])
    expect(contract().cancelAtPeriodEnd).toBe(true)
    expect(contract().seats).toBe(item.quantity)
    await native.expectDelivery(prior)
    for (const row of balances()) expect(row).toMatchObject(usageCosts('55', '4'))
    expect(balances()[0].billedOverageThisPeriod).toBe('2')
    renew(item)
    sub.cancel_at_period_end = false
    const before = structuredClone(f.tables)
    f.failure = 'usage'
    await native.expectDelivery(update, 400)
    expect(f.tables).toEqual(before)
    f.failure = ''
    await native.expectDelivery([update, update])
    for (const row of balances())
      expect(row).toMatchObject({
        ...usageCosts('0', '0'),
        lastPeriodCost: '55',
        lastPeriodCopilotCost: '4',
      })
    expect(contract().metadata.usageSettlements[key]).toMatchObject({
      currentPeriodCost: '55',
      currentPeriodCopilotCost: '4',
      billedOverage: scope === 'pooled' ? '5' : '45',
    })
    // The previously invoiced $2 is never collected twice.
    expect(invoiceAmounts()).toEqual([scope === 'pooled' ? 300 : 4300])
    expect(recipients()).toEqual(notices)
  }
)
async function sharedTeam(ownerId: 'a' | 'b') {
  f.threshold = 0
  const team = await paidContract('individual')
  const { native, admit, charge } = team
  const first = contract()
  first.id = first.metadata.usageSubscription.id = ownerId === 'a' ? 'b' : 'a'
  const original = await admit()
  await charge(original, 55)
  const next = event('cus_team', 'sub_next')
  const owner = stripeObject(next)
  owner.items.data[0].current_period_end++
  await native.expectDelivery(next)
  const second = f.tables.subscription[1]
  second.id = second.metadata.usageSubscription.id = ownerId
  const current = await admit()
  await charge(current, 5)
  for (const row of f.tables.subscription)
    row.metadata.invoicePayments = [
      {
        stripeCustomerId: row.stripeCustomerId,
        stripeSubscriptionId: row.stripeSubscriptionId,
        invoiceId: `in_${row.id}`,
      },
    ]
  const remove = async () => {
    const response = await native.removeTeam()
    if (response.ok) {
      expect(f.tables.organization).toEqual([])
      // Mirror the two cascading foreign keys in the memory adapter.
      f.tables.organization_billing_ledger = []
      f.tables.organization_member_billing_ledger = []
    }
    return response.status
  }
  return { ...team, original, current, next, owner, remove }
}

it('resumes the cumulative billed total after a shared successor changes scope and ends', async () => {
  const { native, next, owner, admit, charge } = await sharedTeam('b')
  addTier('pooled', 'price_pooled', { usageScope: 'pooled' })
  owner.items.data[0].price.id = 'price_pooled'
  await native.expectDelivery([updateEvent(next), deletionEvent(next)])
  expect(ledger('organization').billedOverageThisPeriod).toBe('50')
  await charge(await admit(), 1)
  expect(invoiceAmounts()).toEqual([4500, 500, 100])
})

it.each(['current', 'retained'])(
  'reconciles a sibling invoice before billing %s work in a resumed period',
  async (source) => {
    const {
      native,
      next,
      owner,
      original,
      current: successor,
      admit,
      charge,
    } = await sharedTeam('b')
    addTier('pooled', 'price_pooled', { usageScope: 'pooled' })
    owner.items.data[0].price.id = 'price_pooled'
    await native.expectDelivery(updateEvent(next))
    f.finalize.mockRejectedValueOnce(new Error('Lost acknowledgement'))
    await charge(source === 'current' ? successor : original, 1)
    mockIssuedInvoice('in_3', 100)
    await native.expectDelivery(deletionEvent(next))
    const resumed = source === 'current' ? await admit() : successor
    f.threshold = 4
    await charge(resumed, 1)
    expect(f.tables.idempotency_key).toHaveLength(1)
    await charge(resumed, 3)
    expect(invoiceAmounts()).toEqual([4500, 500, 100, 400])
    expect(f.retrieveInvoice.mock.calls.slice(-3)).toEqual([['in_3'], ['in_3'], ['in_4']])
    expect(f.invoice.mock.lastCall![0].subscription).toBe(
      original.subscription!.stripeSubscriptionId
    )
    expect(ledger('organization').billedOverageThisPeriod).toBe('55')
    await cleanReceipts()
    expect(f.tables.idempotency_key).toEqual([])
    expect(f.invoice).toHaveBeenCalledTimes(4)
  }
)

it('closes the latest shared period before team deletion and accepts both late charges', async () => {
  const { native, value, original, current, next, owner, charge, userId, remove } =
    await sharedTeam('b')
  const ended = deletionEvent(value)
  await native.expectDelivery(ended)
  firstTier().includedUsageLimitUsd = '100'
  expect(ledger('organization').billedOverageThisPeriod).toBe('50')
  owner.status = 'past_due'
  await native.expectDelivery(updateEvent(next))
  f.tables.workspace = []
  const before = structuredClone(f.tables)
  // The native guard still sees a live contract. Neither rejection nor failed commit may rotate it.
  f.stripeSubscriptions = [stripeObject(ended), owner]
  f.writes.mockClear()
  expect(await remove()).toBe(400)
  expect(writesTo('organization_billing_ledger')).toHaveLength(1)
  expect(f.tables).toEqual(before)
  const cancel = deletionEvent(next)
  f.stripeSubscriptions = [stripeObject(ended), stripeObject(cancel)]
  f.failCommit = true
  expect(await remove()).toBe(500)
  expect(f.tables).toEqual(before)
  f.failCommit = false
  expect(await remove()).toBe(200)
  const sharedPeriod = usagePeriodKey(original.subscription!)
  const [a, b] = before.subscription.map((row) => row.metadata)
  const terms = [a.usageSettlements[sharedPeriod].subscription, b.usageSubscription]
  const checkBalances = (currentPeriodCost: number, billed: string) => {
    const costs = usageCosts(String(currentPeriodCost), '0')
    for (const [i, sub] of terms.entries()) {
      expect(f.tables.subscription[i].metadata).toEqual({
        ...before.subscription[i].metadata,
        usageSubscription: undefined,
        sharedPeriod: undefined,
        usageSettlements: {
          [usagePeriodKey(sub)]: {
            subscription: sub,
            sharedPeriod,
            closesSharedPeriod: i === 1 || undefined,
            ...costs,
            memberCosts: { [userId]: costs },
            billedOverage: i === 0 ? billed : '50',
          },
        },
      })
    }
  }
  checkBalances(60, '45')
  await native.expectDelivery(cancel)
  f.afterLock.mockClear()
  expect(await charge(original, 2)).toEqual({ currentUsageBefore: 60, currentUsageAfter: 62 })
  expect(await charge(current, 1)).toEqual({ currentUsageBefore: 62, currentUsageAfter: 63 })
  // Each pass locks the first surviving row, the admitted subscription, then its sibling.
  const originalLocks = ['a', 'a', 'b']
  const currentLocks = ['a', 'b', 'a']
  expect(f.afterLock.mock.calls.map(([row, noWait]) => [row.id, noWait])).toEqual(
    [originalLocks, originalLocks, currentLocks, currentLocks].flat().map((id) => [id, undefined])
  )
  checkBalances(63, '45')
  expect(invoiceAmounts()).toEqual([4500, 500])
  expect(f.tables.organization_billing_ledger).toEqual([])
  expect(f.tables.organization_member_billing_ledger).toEqual([])
})

it.each(['owner', 'sibling'])(
  'rolls back cancellation when late usage holds the %s before team deletion',
  async (locked) => {
    // Late usage always locks A first. Cancellation already holds B.
    const returning = locked === 'sibling'
    const ownerId = returning ? 'b' : 'a'
    const { native, value, admit, charge, userId, original, current, next, owner, remove } =
      await sharedTeam(ownerId)
    const item = owner.items.data[0]
    renew(item)
    await native.expectDelivery(updateEvent(next))
    if (returning) {
      // A then B return in a second shared period, leaving a second receipt on A.
      const other = stripeObject(value).items.data[0]
      renew(other)
      other.current_period_end = item.current_period_end + 1
      await native.expectDelivery(updateEvent(value))
      const newer = await admit()
      expect(newer.subscription?.id).toBe('a')
      await charge(newer, 7, true)
      item.current_period_end = other.current_period_end + 1
      await native.expectDelivery(updateEvent(next))
      expect((await admit()).subscription?.id).toBe('b')
    }
    const ended = deletionEvent(value)
    await native.expectDelivery(ended)
    owner.status = 'past_due'
    await native.expectDelivery(updateEvent(next))
    const cancel = returning ? deletionEvent(next) : ended
    const canceledAt = new Date('2024-01-12T00:00:00Z')
    stripeObject(cancel).canceled_at = canceledAt.getTime() / 1000
    if (returning) {
      // A missing ledger alone never proves deletion.
      const ledger = f.tables.organization_billing_ledger
      f.tables.organization_billing_ledger = []
      await native.expectDelivery(cancel, 400)
      f.tables.organization_billing_ledger = ledger
    }
    // Cancellation for a former Customer cannot lock the team by its current Customer.
    f.tables.organization[0].stripeCustomerId = 'cus_next'
    const before = structuredClone(f.tables.subscription)
    if (returning) {
      const [a, b] = before
      expect(b.metadata.sharedPeriod).toBeTruthy()
      expect(Object.values(a.metadata.usageSettlements)).toContainEqual(
        expect.objectContaining({ sharedPeriod: b.metadata.sharedPeriod, currentPeriodCost: '7' })
      )
    }
    const nativeHasB = createBarrier()
    const waitingForB = createBarrier()
    const releaseB = createBarrier()
    f.afterLock.mockClear().mockImplementation((row, noWait) => {
      if (noWait && (row.id ?? row.metadata.usageSubscription.id) === 'a')
        throw new Error('could not obtain lock on A')
      if (row.id === 'a') return nativeHasB.promise
      if (row.id === 'b' && row.status) {
        nativeHasB.release()
        return waitingForB.promise
      }
      if (row.id === 'b') {
        waitingForB.release()
        return releaseB.promise
      }
    })
    f.events = []
    const late = charge(returning ? original : current, 2, true)
    // Overlap the two transaction drafts instead of the fixture's usual serialization.
    f.tail = Promise.resolve()
    try {
      await native.expectDelivery(cancel, 400)
      expect(f.afterLock.mock.calls).toMatchObject([
        [{ id: 'a' }, undefined],
        [{ id: 'b', canceledAt }, undefined],
        [{ id: 'b' }, undefined],
        [
          {
            status: returning ? 'canceled' : 'past_due',
            metadata: { usageSubscription: { id: ownerId } },
          },
          true,
        ],
        ...(returning
          ? [
              [{ id: 'b', canceledAt }, undefined],
              [{ id: 'a' }, true],
            ]
          : []),
      ])
      expect(f.events.at(-1)).toBe('rollback')
      expect(f.tables.subscription).toEqual(before)
    } finally {
      f.afterLock.mockReset()
      releaseB.release()
    }
    expect(await late).toEqual({ currentUsageBefore: 60, currentUsageAfter: 62 })
    expect(f.events.at(-1)).toBe('commit')
    for (const context of [original, current]) {
      const sub = context.subscription!
      const row = before.find((row) => row.id === sub.id)!
      const receipt = row.metadata.usageSettlements[usagePeriodKey(sub)]
      const costs = usageCosts('62', '2')
      if (context === (returning ? original : current)) receipt.billedOverage = '52'
      Object.assign(receipt, costs)
      Object.assign(receipt.memberCosts[userId], costs)
    }
    expect(f.tables.subscription).toEqual(before)
    f.tables.workspace = []
    expect(await remove()).toBe(200)
    const closed = structuredClone(f.tables.subscription.map((row) => row.metadata))
    for (const [i, row] of before.entries()) {
      expect(closed[i].usageSubscription).toBeUndefined()
      expect(closed[i].sharedPeriod).toBeUndefined()
      expect(closed[i].usageSettlements).toMatchObject(row.metadata.usageSettlements)
    }
    await native.expectDelivery([cancel, cancel])
    expect(f.tables.subscription.find((row) => row.id === 'b')).toMatchObject({
      status: 'canceled',
      canceledAt,
    })
    expect(f.tables.subscription.map((row) => row.metadata)).toEqual(closed)
  }
)
it('lets a measured Function commit before redelivering a contended cancellation', async () => {
  const { native, value, userId, admit } = await paidContract()
  const key = usagePeriodKey((await admit()).subscription!)
  const cancel = deletionEvent(value)
  const result = await runTimedFunction(2, { userId }, async () => {
    f.failure = 'payer-busy'
    await native.expectDelivery(cancel, 400)
    expect(contract().status).toBe('active')
  })
  expect(result.statusCode).toBe(200)
  expect(ledger('organization').currentPeriodCost).toBe(2)
  f.failure = ''
  await native.expectDelivery([cancel, cancel])
  expect(contract().metadata.usageSettlements[key].currentPeriodCost).toBe('2')
  expect(ledger('organization').totalCost).toBe(2)
})

async function cleanReceipts(authorized = true) {
  const response = await cleanupKeys(
    new NextRequest('http://localhost:3000/api/webhooks/cleanup/idempotency', {
      headers: authorized ? { authorization: 'Bearer cron_test' } : {},
    })
  )
  expect(response.status).toBe(authorized ? 200 : 401)
  return (await response.json()).result?.deleted
}

it.each(
  scopes.flatMap((scope) => ['paid', 'void', 'uncollectible'].map((status) => ({ scope, status })))
)(
  'recovers a $status invoice after lost finalization and bills only new $scope usage',
  async ({ scope, status }) => {
    const { native, sub, value, charge, admit, balances } = await paidContract(scope)
    const original = await admit()
    renew(sub.items.data[0])
    await native.expectDelivery(updateEvent(value))
    f.invoice.mockRejectedValueOnce(new Error('Invoice not created'))
    await charge(original, scope === 'pooled' ? 55 : 15)
    await charge(await admit(), 3)
    const receipt = () =>
      contract().metadata.usageSettlements[usagePeriodKey(original.subscription!)]
    f.invoice.mockResolvedValueOnce({ id: 'in_late' })
    f.finalize.mockRejectedValueOnce(new Error('Lost acknowledgement'))
    await cleanReceipts()
    expect(f.invoice.mock.calls[1]).toEqual(f.invoice.mock.calls[0])
    expect(f.retrieveInvoice).toHaveBeenCalledExactlyOnceWith('in_late')
    expect(f.finalize).toHaveBeenCalledOnce()
    expect(receipt().billedOverage).toBe('0')
    f.retrieveInvoice.mockRejectedValueOnce(new Error('Lookup failed'))
    await charge(original, 12)
    f.tables.idempotency_key[0].createdAt = new Date(Date.now() - 8 * 86_400_000)
    f.retrieveInvoice.mockRejectedValueOnce(new Error('Lookup failed'))
    await cleanReceipts()
    expect(f.tables.idempotency_key).toHaveLength(1)
    mockIssuedInvoice('in_late', 500, status)
    await Promise.all([cleanReceipts(), cleanReceipts()])
    expect(f.invoice).toHaveBeenCalledTimes(3)
    expect(f.retrieveInvoice).toHaveBeenNthCalledWith(4, 'in_late')
    expect(invoiceAmounts()).toEqual([500, 1200])
    expect(f.finalize.mock.calls.map(([id]) => id)).toEqual(['in_late', 'in_3'])
    expect(receipt().billedOverage).toBe('17')
    for (const row of balances()) expect(row.currentPeriodCost).toBe(3)
    expect(f.tables.idempotency_key).toEqual([])
  }
)

it.each(scopes)(
  'retries failed %s Function accounting on its admitted payer and expires only accounted work',
  async (scope) => {
    const { userId, admit, balances } = await paidContract(scope)
    const parent = { executionId: 'parent', workspaceId: 'ws', workflowId: 'workflow' }
    f.tables.workflow_execution_logs = [
      {
        ...parent,
        executionData: { environment: { userId }, billing: { context: await admit() } },
      },
    ]
    f.failure = 'usage'
    for (const seconds of [1, 2]) {
      const run = await runTimedFunction(seconds, {
        userId,
        ...parent,
        isCustomTool: seconds === 2,
      })
      expect(run.body.output.result).toBe(42)
    }
    const [old, recent] = f.tables.idempotency_key
    expect(old.key).not.toBe(recent.key)
    old.createdAt = new Date(Date.now() - 8 * 86_400_000)
    expect(f.tables.idempotency_key).toMatchObject(
      [1, 2].map((cost) => ({
        namespace: 'function-execution',
        result: { ...parent, userId, cost, accounted: false },
      }))
    )
    f.failure = ''
    f.tables.workflow_execution_logs = []
    f.tables.workspace = [{ id: 'ws', billingOwnerType: 'user', billingOwnerUserId: 'owner-B' }]
    firstTier().functionExecutionMultiplier = '9'
    f.retrieve.mockClear()
    f.afterLock.mockClear()
    await cleanReceipts(false)
    expect(await cleanupExpiredIdempotencyKeys({ namespace: 'other' })).toBe(0)
    expect(f.afterLock).not.toHaveBeenCalled()

    f.writes.mockImplementationOnce(() => {
      throw new Error('Usage update failed')
    })
    expect(await cleanReceipts()).toBe(0)
    expect(f.tables.idempotency_key.map(({ result }) => result.accounted)).toEqual([false, true])
    for (const row of balances()) expect(row.currentPeriodCost).toBe(2)
    expect(await cleanReceipts()).toBe(1)
    expect(f.tables.idempotency_key).toMatchObject([
      { key: recent.key, result: { accounted: true } },
    ])
    await settleFunctionUsage(old.key)
    await settleFunctionUsage(recent.key)
    expect(await cleanReceipts()).toBe(0)
    for (const row of balances()) expect(row.currentPeriodCost).toBe(3)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(f.retrieve).not.toHaveBeenCalled()
  }
)

it('persists a Function measurement once after a lost insert acknowledgement', async () => {
  const { userId } = await paidContract()
  f.failure = 'measurement-ack'
  const run = await runTimedFunction(2, { userId })
  expect(run.body.output.result).toBe(42)
  expect(fetch).toHaveBeenCalledOnce()
  expect(f.tables.idempotency_key).toHaveLength(1)
  expect(f.tables.idempotency_key[0].result.accounted).toBe(true)
  expect(ledger('organization').currentPeriodCost).toBe(2)
})

it('serializes Function cleanup with the first charge even if its commit acknowledgement is lost', async () => {
  const { userId } = await paidContract()
  const locked = createBarrier()
  const retry = createBarrier()
  const transaction = db.transaction.bind(db)
  const lost = new Error('Lost acknowledgement')
  const spy = vi.spyOn(db, 'transaction')
  onTestFinished(() => spy.mockRestore())
  const running = runTimedFunction(2, { userId }, () => {
    f.afterLock.mockClear().mockImplementationOnce(() => {
      locked.release()
      return retry.promise
    })
    spy
      .mockImplementationOnce(async (write) => {
        await transaction(write)
        throw lost
      })
      .mockImplementationOnce((write) => {
        retry.release()
        return transaction(write)
      })
  })
  await locked.promise
  const [run, deleted] = await Promise.all([running, cleanReceipts()])
  expect(run.body.output.result).toBe(42)
  expect(deleted).toBe(0)
  expect(f.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: lost }))
  expect(
    f.afterLock.mock.calls.flatMap(([row]) => (row?.result ? [row.result.accounted] : []))
  ).toEqual([false, true])
  expect(ledger('organization').currentPeriodCost).toBe(2)
  expect(fetch).toHaveBeenCalledOnce()
})

async function lateCharge(kind: 'embedding' | 'Function' | 'custom tool', rollback = false) {
  const multiplier =
    kind === 'embedding' ? 'workflowModelCostMultiplier' : 'functionExecutionMultiplier'
  firstTier()[multiplier] = '2'
  const { native, value, userId, admit } = await paidContract()
  const key = usagePeriodKey(contract().metadata.usageSubscription)
  const receipt = () => contract().metadata.usageSettlements[key]
  const cancel = deletionEvent(value)

  const error = new Error('Commit failed')
  const replace = async () => {
    await native.expectDelivery(cancel)
    f.tables.organization[0].stripeCustomerId = 'cus_next'
    firstTier()[multiplier] = '3'
    await native.expectDelivery(event('cus_next', 'sub_next'))
    expect((await admit()).subscription?.stripeSubscriptionId).toBe('sub_next')
    ledger('organization').currentPeriodCost = '3'

    if (!rollback) f.invoice.mockRejectedValueOnce(new Error('Invoice not created'))
    f.failCommit = rollback
  }
  const recover = async () => {
    if (rollback) {
      await native.expectDelivery(cancel)
      expect(receipt().currentPeriodCost).toBe('0')
      expect(f.tables.idempotency_key[0].result).toMatchObject({ accounted: false, cost: 58 })
      await cleanReceipts()
      expect(f.tables.idempotency_key[0].result.accounted).toBe(true)
    } else {
      expect(receipt().billedOverage).toBe('0')
      if (kind !== 'embedding') expect(f.tables.idempotency_key[0].result.accounted).toBe(true)
      f.billingEnabled = false
      await cleanReceipts()
      expect(f.invoice).toHaveBeenCalledOnce()
      f.billingEnabled = true
      await cleanReceipts()
      expect(receipt().billedOverage).toBe('8')
      expect(f.invoice.mock.calls[1]).toEqual(f.invoice.mock.calls[0])
      await native.expectDelivery(cancel)
    }
    expect(f.item).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ customer: 'cus_team', amount: 800, currency: 'usd' }),
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    )
    expect(receipt()).toMatchObject({
      currentPeriodCost: '58',
      billedOverage: '8',
      subscription: { stripeCustomerId: 'cus_team', tier: { [multiplier]: '2' } },
    })
    expect(ledger('organization').currentPeriodCost).toBe('3')
  }
  return { userId, error, replace, recover }
}
it('records late embedding usage at the admitted rate in the original period', async () => {
  const { userId, replace, recover } = await lateCharge('embedding')
  f.tables.knowledge_base = [
    {
      id: 'kb',
      workspaceId: 'ws',
      deletedAt: null,
      embeddingModel: 'openai/text-embedding-3-small',
    },
  ]
  f.tables.document = [{ id: 'doc', knowledgeBaseId: 'kb', processingStatus: 'pending' }]
  f.tables.embedding = []
  await enqueueDocumentProcessingJobs(
    [
      {
        documentId: 'doc',
        requestId: 'req',
        knowledgeBaseId: 'kb',
        docData: {
          filename: 'a.txt',
          fileUrl: 'data:text/plain,hello',
          fileSize: 5,
          mimeType: 'text/plain',
        },
        processingOptions: { chunkSize: 512, minCharactersPerChunk: 1, chunkOverlap: 0 },
      },
    ],
    'req',
    userId
  )
  const [, job] = f.trigger.mock.lastCall!
  f.embed.mockImplementationOnce(async () => {
    await replace()
    return { embeddings: [[1, 2]], usage: { tokens: 3 } }
  })

  await executePendingExecution(job)
  await recover()
  expect(f.embed).toHaveBeenCalledOnce()
  expect(ledger('organization').totalTokensUsed).toBe(3)
  expect(f.tables.document[0].processingStatus).toBe('completed')
  expect(f.tables.pending_execution).toEqual([])
})

it.each([
  ['Function', true, false],
  ['Function', false, false],
  ['custom tool', true, false],
  ['custom tool', false, false],
  ['Function', true, true],
  ['Function', false, true],
  ['custom tool', true, true],
  ['custom tool', false, true],
] as const)(
  'preserves late %s results through signed cancellation resend (success %s, rollback %s)',
  async (kind, success, rollback) => {
    const { userId, error, replace, recover } = await lateCharge(kind, rollback)
    const code =
      'await fetch("https://example.com/"); console.log("ran"); ' +
      (success ? 'return 42' : 'throw new Error("runtime failure")')
    const { body, statusCode } = await runTimedFunction(
      29,
      { userId, code, isCustomTool: kind === 'custom tool' },
      replace
    )
    f.failCommit = false
    expect(statusCode).toBe(success ? 200 : 500)
    expect(body.success).toBe(success)
    expect(body.output).toMatchObject({
      result: success ? 42 : null,
      stdout: expect.stringContaining('ran'),
      executionTime: 29_000,
    })
    if (!success) expect(body.error).toContain('runtime failure')
    if (rollback)
      expect(f.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to record function execution billing'),
        expect.objectContaining({ error, runtimeSuccess: success })
      )
    await recover()
    expect(fetch).toHaveBeenCalledOnce()
  }
)
