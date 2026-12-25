/** @vitest-environment node */
import './native-billing.fixture'

import { NextRequest } from 'next/server'
import { describe, expect, it, vi } from 'vitest'
import { createProfileAuth } from '@/lib/auth'
import { getUserUsageLimitInfo, updateUserUsageLimit } from '@/lib/billing/core/usage'
import {
  assertModelUsageAllowed,
  type ModelUsageScope,
  recordModelUsage,
} from '@/lib/billing/model-usage'
import { accrueUserUsageCost, billOverage, usagePeriodKey } from '@/lib/billing/usage-accrual'
import { env } from '@/lib/env'
import { settleFunctionUsage } from '@/lib/function/execution'
import { withSubscriptionAdmission } from '@/lib/organization/admission'
import {
  GET as readInvite,
  PUT as respondToInvite,
} from '@/app/api/organizations/[id]/invitations/[invitationId]/route'
import { DELETE as deleteMember } from '@/app/api/organizations/[id]/members/[memberId]/route'
import {
  addTier,
  checkoutFixture,
  completion,
  contract,
  createBarrier,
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
  nativeFixture,
  owners,
  paidContract,
  personalContext,
  personalPurchase,
  recipients,
  runTimedFunction,
  stripeObject,
  updateEvent,
  upgradeBody,
  welcomeRecipients,
} from './native-billing.fixture'

describe('native subscription lifecycle', () => {
  it('requires unpaid PAYG to end before replacement and settles usage on the original contract', async () => {
    const { native, sub, created, completed } = await checkoutFixture()
    await native.expectDelivery(completed)
    const billingContext = await personalContext()
    const key = usagePeriodKey(billingContext.subscription!)
    const charge = { billingContext, userId: 'user_123', reason: 'workflow usage' }
    await accrueUserUsageCost({ ...charge, cost: 3 })
    sub.status = 'unpaid'
    await native.expectDelivery(updateEvent(created))
    expect(contract().stripeSubscriptionId).toBeNull()
    const originalKey = f.sessions.create.mock.lastCall![1].idempotencyKey
    f.stripeSubscriptions = [sub]
    expect((await native.upgrade('user', 1)).status).toBe(409)
    expect(f.sessions.create).toHaveBeenCalledOnce()
    sub.status = 'canceled'
    expect((await native.upgrade('user', 1)).status).toBe(200)
    expect(f.sessions.create.mock.lastCall![1].idempotencyKey).not.toBe(originalKey)
    const replacement = { ...sub, id: 'sub_new', status: 'active' as const }
    await native.expectDelivery(completion(replacement))
    expectNativeSubscription('user', replacement)
    const active = structuredClone(f.tables)
    f.currentSubscriptions.set(sub.id, sub)
    await native.expectDelivery(completed)
    expect(f.tables).toEqual(active)
    expect((await personalContext()).subscription).toMatchObject({
      id: billingContext.subscription!.id,
      stripeSubscriptionId: replacement.id,
    })
    await accrueUserUsageCost({ ...charge, cost: 2 })
    expect(contract().metadata.usageSettlements[key]).toMatchObject({
      currentPeriodCost: '5',
      subscription: {
        referenceId: 'user_123',
        stripeSubscriptionId: sub.id,
        stripeCustomerId: sub.customer,
      },
    })
    expectPersonalBalance('0', '7')
  })

  it.each([true, false])(
    'restores the same paid period after unpaid recovery (PAYG %s)',
    async (payg) => {
      const { native, created, completed, sub } = await checkoutFixture('user', payg)
      f.threshold = 0
      await native.expectDelivery(completed)
      ledger('user').customUsageLimit = '37'
      const charge = async (cost: number, isCopilotCharge = false) =>
        accrueUserUsageCost({
          userId: 'user_123',
          billingContext: await personalContext(),
          cost,
          isCopilotCharge,
          reason: 'usage',
        })
      await charge(15, true)
      const issued = payg ? 1500 : 500
      expect(invoiceAmounts()).toEqual([issued])
      sub.status = 'unpaid'
      await native.expectDelivery(updateEvent(created))
      expect(contract()).toMatchObject({ stripeSubscriptionId: null, billingInterval: null })
      expect(ledger('user').customUsageLimit).toBe('7')
      if (!payg) await charge(1)
      sub.status = 'active'
      const recovery = updateEvent(created)
      await native.expectDelivery([recovery, recovery])
      expectPersonalBalance('15', payg ? '7' : '6')
      expect(ledger('user')).toMatchObject({
        customUsageLimit: '37',
        currentPeriodCopilotCost: '15',
        billedOverageThisPeriod: String(issued / 100),
      })
      await charge(2)
      expect(invoiceAmounts()).toEqual([issued, 200])
      expect(f.invoice.mock.calls[1][1]).not.toEqual(f.invoice.mock.calls[0][1])
      expect(f.mail).toHaveBeenCalledOnce()
    }
  )

  it.each([true, false])('retries final usage on a restored default (PAYG %s)', async (payg) => {
    const { native, created, completed } = await checkoutFixture('user', payg)
    await native.expectDelivery(completed)
    const key = usagePeriodKey((await personalContext()).subscription!)
    ledger('user').currentPeriodCost = payg ? '45' : '55'
    const end = deletionEvent(created)
    f.invoice.mockRejectedValueOnce(new Error('Invoice failed'))
    await native.expectDelivery(end, 500)
    expect(contract().stripeSubscriptionId).toBeNull()
    ledger('user').currentPeriodCost = '3'
    await native.expectDelivery([end, end])
    expect(f.invoice).toHaveBeenCalledTimes(2)
    expect(f.invoice.mock.calls[1]).toEqual(f.invoice.mock.calls[0])
    expect(invoiceAmounts()).toEqual([4500])
    expect(contract().metadata.usageSettlements[key].billedOverage).toBe('45')
    expectPersonalBalance('3', '7')
  })

  it('allows a new Checkout locale and metadata without invalidating the old URL on invalid input', async () => {
    const { native } = await checkoutFixture('user', true)
    const { create, list, expire } = f.sessions
    list.mockReturnValue([{ ...create.mock.lastCall![0], id: 'cs_old' }])
    const metadata = Object.fromEntries(Array.from({ length: 46 }, (_, i) => [`tag${i}`, i]))
    for (const invalid of [
      { ...metadata, extra: 'x' },
      { tag: 'x'.repeat(501) },
      { checkoutKey: 'x'.repeat(501) },
      { tag: '\ud800' },
      { 'tag[]': 'x' },
    ]) {
      expect((await native.upgrade('user', 1, { metadata: invalid })).status).toBe(400)
    }
    expect(expire).not.toHaveBeenCalled()
    const locale = 'fr-CA'
    expect((await native.upgrade('user', 1, { locale, metadata })).status).toBe(200)
    expect(expire).toHaveBeenCalledExactlyOnceWith('cs_old')
    expect(create.mock.lastCall![0]).toMatchObject({ locale, metadata })
  })

  it.each([
    ['PAYG', { cancelUrl: '/other' }, { cancel_url: 'http://localhost:3000/other' }],
    ['paid', { plan: 'other' }, { line_items: [{ price: 'price_new', quantity: 1 }] }],
    ['team', { annual: true }, { line_items: [{ price: 'price_yearly', quantity: 2 }] }],
  ] as const)('keeps one payable %s Checkout', async (kind, change, expected) => {
    const owner = kind === 'team' ? 'organization' : 'user'
    const { native, sub } = await checkoutFixture(owner, kind === 'PAYG')
    const { create, list, expire } = f.sessions
    const [first, options] = create.mock.lastCall!
    list.mockReturnValue([
      { ...first, mode: 'payment', metadata: {} },
      { ...first, client_reference_id: 'another', metadata: {} },
      { ...first, id: 'cs_A' },
    ])
    const unrelated = structuredClone(sub)
    unrelated.items.data[0].price.id = 'price_other'
    unrelated.metadata = {}
    f.stripeSubscriptions = [unrelated, { ...sub, customer: 'cus_other' }]
    const retries = await Promise.all([native.upgrade(owner), native.upgrade(owner)])
    expect(retries.map((response) => response.status)).toEqual([200, 200])
    expect(list.mock.lastCall![0]).toMatchObject({ customer: sub.customer, status: 'open' })
    expect(options.idempotencyKey).toBeTruthy()
    const invalid = [
      { annual: '1' },
      { successUrl: '/\ud800' },
      { locale: '?' },
      { metadata: { x: [] } },
    ]
    for (const input of invalid) expect((await native.upgrade(owner, 1, input)).ok).toBe(false)
    expect(expire).not.toHaveBeenCalled()
    addTier('other', 'price_new', {})
    f.tables.invitation.push({ organizationId: 'org_123', status: 'pending' })
    const replace = () => native.upgrade(owner, 1, change)
    expect(create.mock.calls).toEqual(Array(3).fill([first, options]))
    expect((await replace()).status).toBe(200)
    expect(expire).toHaveBeenCalledExactlyOnceWith('cs_A')
    expect(create.mock.lastCall![0]).toMatchObject(expected)
    expect(create.mock.lastCall![1].idempotencyKey).not.toBe(options.idempotencyKey)
    list.mockReturnValue([])
    expect((await native.upgrade(owner)).status).toBe(200)
    const [next, retry] = create.mock.lastCall!
    expect(retry.idempotencyKey).not.toBe(options.idempotencyKey)
    const completed = completion(sub)

    // The buyer pays while the app is trying to expire the open session.
    list.mockReturnValueOnce([{ ...next, id: 'cs_B' }])
    expire.mockRejectedValueOnce(new Error('Checkout completed concurrently'))
    expect((await replace()).status).toBe(409)
    expect(expire).toHaveBeenLastCalledWith('cs_B')
    list.mockImplementationOnce(() => {
      f.stripeSubscriptions = [sub]
      return []
    })
    expect((await native.upgrade(owner)).status).toBe(409)
    for (const status of ['active', 'trialing', 'past_due', 'incomplete', 'unpaid'] as const) {
      f.stripeSubscriptions = [{ ...sub, status }]
      expect((await native.upgrade(owner)).status).toBe(409)
      expect((await native.upgrade(owner, 1, { plan: 'other' })).status).toBe(409)
    }
    expect(create).toHaveBeenCalledTimes(5)
    expect(contract().stripeSubscriptionId).toBeFalsy()
    expectPersonalBalance('3', '10')
    await native.expectDelivery([completed, completed])
    expectNativeSubscription(owner, sub)
    expect(recipients()).toEqual(welcomeRecipients(owner))
  })

  it.each(owners)(
    'a stale local %s subscription ID cannot open a second Checkout',
    async (owner) => {
      const { native, sub } = await paidContract(owner === 'user' ? 'user' : 'pooled')
      f.stripeSubscriptions = [{ ...sub, id: 'sub_other_id', metadata: {} }]
      expect((await native.upgrade(owner, 1)).status).toBe(409)
      expect(f.sessions.create).not.toHaveBeenCalled()
      expect(f.updateSubscription).not.toHaveBeenCalled()
    }
  )

  it.each(owners)(
    'checks recovered %s Customers across tiers and intervals without Checkout metadata',
    async (owner) => {
      const team = owner === 'organization'
      const sub = stripeObject(team ? event() : personalPurchase(true))
      sub.metadata = {}
      sub.items.data[0].price.id = 'price_yearly'
      const next = addTier('next', 'price_next', {})
      f.stripeSubscriptions = [sub]
      f.tables.user[0].emailVerified = true
      const metadata = team
        ? { organizationId: 'org_123', customerType: owner }
        : { userId: 'user_123' }
      f.customerSearch.mockResolvedValueOnce({ data: [{ id: sub.customer, metadata }] })
      const { upgrade } = await nativeFixture(team ? 'owner-B' : 'user_123')
      const buy = () => upgrade(owner, 1, { plan: next.id })
      expect((await buy()).status).toBe(409)
      expect(f.tables[owner][0].stripeCustomerId).toBe(sub.customer)
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.sessions.create).not.toHaveBeenCalled()
      sub.status = 'incomplete_expired'
      expect((await buy()).status).toBe(200)
      expect(f.sessions.create).toHaveBeenCalledOnce()
    }
  )

  async function returnedCheckout(payg: boolean) {
    const { native, sub, completed, session } = await checkoutFixture('user', payg)
    const original = usagePeriodKey((await personalContext()).subscription!)
    sub.status = 'incomplete'
    await native.expectDelivery(completed)
    sub.status = 'active'
    expect((await native.success(session)).status).toBe(302)
    expect(contract()).toMatchObject({
      status: 'active',
      stripeSubscriptionId: sub.id,
      periodStart: new Date(sub.items.data[0].current_period_start * 1000),
    })
    const scope: ModelUsageScope = {
      actorUserId: 'user_123',
      funding: 'account',
      runId: 'run',
      model: 'openai/gpt-4.1',
      purpose: 'copilot',
    }
    return { native, sub, completed, original, scope }
  }

  it.each([true, false])(
    'keeps the grant locked until signed activation (PAYG %s)',
    async (payg) => {
      f.threshold = 1
      const { native, completed, original, scope } = await returnedCheckout(payg)
      firstTier().canEditUsageLimit = true
      const edit = () => updateUserUsageLimit('user_123', 100)
      expect((await edit()).success).toBe(false)
      Object.assign(ledger('user'), { customUsageLimit: '100', currentPeriodCost: '10' })
      expect(await getUserUsageLimitInfo('user_123')).toMatchObject({
        currentLimit: 10,
        canEdit: false,
      })
      await expect(assertModelUsageAllowed(scope)).rejects.toMatchObject({ status: 402 })
      await native.expectDelivery(completed)
      expect((await edit()).success).toBe(true)
      const paid = { ...scope, billingContext: undefined }
      await assertModelUsageAllowed(paid)
      await recordModelUsage(paid, {}, { total: 1 })
      expect(contract().metadata.usageSettlements[original].currentPeriodCost).toBe('10')
      expect(ledger('user').currentPeriodCost).toBe(1)
      expect(invoiceAmounts()).toEqual(payg ? [100] : [])
    }
  )

  it.each([true, false])(
    'charges the open grant after native Checkout return (PAYG %s)',
    async (payg) => {
      const { native, sub, completed, original, scope } = await returnedCheckout(payg)
      await assertModelUsageAllowed(scope)
      await recordModelUsage(scope, {}, { total: 1 })
      expect(usagePeriodKey(scope.billingContext!.subscription!)).toBe(original)
      expect(scope.billingContext!.tier.isDefault).toBe(true)
      expect(ledger('user').currentPeriodCost).toBe(4)
      expect(f.mail).not.toHaveBeenCalled()
      await native.expectDelivery([completed, completed])
      expect((await personalContext()).subscription?.stripeSubscriptionId).toBe(sub.id)
      expect(contract().metadata.usageSettlements[original].currentPeriodCost).toBe('4')
      expectPersonalBalance('0', '6')
      expect(f.mail).toHaveBeenCalledOnce()
    }
  )

  it('retains measured Function usage from Checkout return through activation and retry', async () => {
    const { native, completed, original } = await returnedCheckout(true)
    f.tables.workspace = [{ id: 'ws', billingOwnerUserId: 'user_123', billingOwnerType: 'user' }]
    const run = () => runTimedFunction(2, { userId: 'user_123' })
    f.failure = 'usage'
    expect((await run()).body.output.result).toBe(42)
    const [receipt] = f.tables.idempotency_key
    expect(receipt.result).toMatchObject({ cost: 2, accounted: false })
    const before = structuredClone(f.tables)
    await native.expectDelivery(completed, 400)
    expect(f.tables).toEqual(before)
    expectPersonalBalance('3', '10')
    f.failure = ''
    await native.expectDelivery([completed, completed])
    expectPersonalBalance('0', '7')
    await settleFunctionUsage(receipt.key)
    await settleFunctionUsage(receipt.key)
    expect(contract().metadata.usageSettlements[original].currentPeriodCost).toBe('5')
    expect(Number(ledger('user').grantedOnboardingAllowanceUsd)).toBe(5)
    expect(fetch).toHaveBeenCalledOnce()
    expect(f.mail).toHaveBeenCalledOnce()
    expect((await run()).body.output.result).toBe(42)
    expect(ledger('user').currentPeriodCost).toBe(2)
    expect(f.tables.idempotency_key.map((r) => r.result.accounted)).toEqual([true, true])
  })

  it.each(['stored', 'metadata', 'new'])(
    'A1/A2 native team Customer (%s) stays separate from personal billing across owners and cancellation',
    async (mode) => {
      const team = f.tables.organization[0]
      f.tables.member[1].userId = 'user_123'
      const metadata = { organizationId: team.id, customerType: 'organization' }
      if (mode === 'stored') team.stripeCustomerId = 'cus_team'
      if (mode === 'metadata')
        f.customerSearch.mockResolvedValueOnce({ data: [{ id: 'cus_team', metadata }] })
      const native = await nativeFixture()
      const first = await native.upgrade('organization', 5)
      expect(await first.json()).toMatchObject({
        url: 'https://checkout.stripe.test/session',
        redirect: false,
      })
      expect(f.customerSearch).toHaveBeenCalledTimes(mode === 'stored' ? 0 : 1)
      if (mode === 'new') expect(f.customerCreate.mock.lastCall![0]).toMatchObject({ metadata })
      expect(team.stripeCustomerId).toBe('cus_team')
      expect(f.tables.subscription).toHaveLength(1)
      expect(contract()).toMatchObject({
        referenceId: team.id,
        stripeCustomerId: 'cus_team',
        seats: 2,
      })
      expect(f.sessions.create.mock.lastCall![0]).toMatchObject({
        customer: 'cus_team',
        client_reference_id: team.id,
        allow_promotion_codes: true,
        line_items: [{ price: 'price_monthly', quantity: 2 }],
      })
      expectNoWritesOrMail()

      const purchase = event()
      await native.expectDelivery([completion(stripeObject(purchase)), deletionEvent(purchase)])
      f.tables.member.shift()
      const next = f.tables.member[0]
      next.role = 'owner'
      const { upgrade } = await nativeFixture(next.userId)
      expect((await upgrade('organization')).status).toBe(200)
      expect(f.sessions.create.mock.lastCall![0]).toMatchObject({
        customer: 'cus_team',
        line_items: [{ quantity: 1 }],
      })
      expect(f.customerCreate).toHaveBeenCalledTimes(mode === 'new' ? 1 : 0)
      const { id: plan } = addTier('personal', 'price_personal', {
        ownerType: 'user',
        usageScope: 'individual',
      })
      f.tables.user[0].stripeCustomerId = 'cus_personal'
      expect((await upgrade('user', 1, { plan, referenceId: team.id })).status).toBe(403)
      expect((await upgrade('user', 1, { plan, referenceId: next.userId })).status).toBe(200)
      expect(f.sessions.create.mock.lastCall![0]).toMatchObject({
        customer: 'cus_personal',
        client_reference_id: next.userId,
      })
    }
  )

  it('requires a matching team subject and a persisted grant for private Checkout', async () => {
    const { upgrade } = await nativeFixture()
    firstTier().isPublic = false
    f.tables.private_tier_access = []
    expect((await upgrade('organization', 5)).status).toBe(403)
    f.tables.private_tier_access.push({ userId: 'owner-B', billingTierId: 'tier_team' })
    expect((await upgrade('organization', 5, { referenceId: 'user_123' })).status).toBe(403)
    expect(f.sessions.create).not.toHaveBeenCalled()
    expect(f.events).toEqual([])
    expect((await upgrade('organization', 5)).status).toBe(200)
    expect(f.sessions.create).toHaveBeenCalledOnce()
  })

  const organizationId = 'org_123'
  const addMember = () =>
    withSubscriptionAdmission({ organizationId }, (tx) =>
      createProfileAuth(tx).api.addMember({
        body: { organizationId, userId: 'user_123', role: 'member' },
      })
    )
  const removeMember = (headers: Headers, memberIdOrEmail: string, leaving = false) =>
    withSubscriptionAdmission({ organizationId }, (tx) =>
      createProfileAuth(tx, leaving).api.removeMember({
        headers,
        body: { organizationId, memberIdOrEmail },
      })
    )
  const seatUpdate = (subscription: string, id: string, quantity: number) => [
    subscription,
    { items: [{ id, quantity }], proration_behavior: 'create_prorations' },
    { idempotencyKey: expect.any(String) },
  ]

  it.each([
    ['pooled', 3],
    ['individual', 3],
    ['scheduled', 3],
    ['pooled', 1],
    ['individual', 1],
    ['scheduled', 1],
  ] as const)('reconciles a %s plan handover with %i members', async (mode, quantity) => {
    const { native, value, sub } = await creation('organization')
    const item = sub.items.data[0]
    item.quantity = 2
    if (mode === 'individual') firstTier().usageScope = 'individual'
    await native.expectDelivery(value)
    const next = event('cus_team', 'sub_next')
    stripeObject(next).items.data[0].current_period_end++
    if (mode !== 'scheduled') await native.expectDelivery(next)
    if (quantity === 3) await addMember()
    else await removeMember(native.headers, 'mc')
    f.updateSubscription.mockClear()
    if (mode === 'scheduled') {
      addTier('scheduled', 'price_scheduled', {})
      item.price.id = 'price_scheduled'
      item.current_period_start = item.current_period_end
      item.current_period_end += 2_592_000
    }
    const change = mode === 'scheduled' ? updateEvent(value) : deletionEvent(next)
    await native.expectDelivery([change, change])
    expect(f.updateSubscription.mock.calls).toEqual([seatUpdate(sub.id, item.id, quantity)])
    expect(contract()).toMatchObject({
      seats: quantity,
      metadata: { usageSubscription: { seats: quantity } },
    })
  })

  it.each([false, true])(
    'reconciles removals while unpaid on recovery (new period %s)',
    async (renew) => {
      const { native, sub, value } = await creation('organization')
      const item = sub.items.data[0]
      item.quantity = 2
      await native.expectDelivery(value)
      sub.status = 'unpaid'
      await native.expectDelivery(updateEvent(value))
      await removeMember(native.headers, 'mc')
      expect(f.tables.member).toHaveLength(1)
      expect(f.updateSubscription).not.toHaveBeenCalled()
      if (renew) {
        item.current_period_start = item.current_period_end
        item.current_period_end += 2_592_000
      }
      sub.status = 'active'
      const recovery = updateEvent(value)
      await native.expectDelivery([recovery, recovery])
      expect(f.updateSubscription.mock.calls).toEqual([seatUpdate(sub.id, item.id, 1)])
      expect(contract()).toMatchObject({ seats: 1, metadata: { usageSubscription: { seats: 1 } } })
    }
  )

  function pendingInvitation() {
    const user = f.tables.user[0]
    f.tables.invitation.push({
      id: 'invite',
      organizationId,
      email: user.email,
      role: 'member',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
    })
    return () => {
      f.getSession.mockResolvedValueOnce({ user })
      return respondToInvite(
        new NextRequest('http://localhost/api/invitation', {
          method: 'PUT',
          body: JSON.stringify({ status: 'accepted' }),
        }),
        { params: Promise.resolve({ id: organizationId, invitationId: 'invite' }) }
      )
    }
  }

  it.each([1, 3])('reconciles replacement Checkout with %i current members', async (quantity) => {
    const { native, value } = await creation('organization')
    await native.expectDelivery(value)
    const accept = pendingInvitation()
    await native.expectDelivery(deletionEvent(value))
    expect((await native.upgrade('organization')).status).toBe(200)
    const replacement = stripeObject(event('cus_team', 'sub_replacement'))
    expect(f.sessions.create.mock.lastCall![0].line_items[0].quantity).toBe(2)
    const response =
      quantity === 3
        ? await accept()
        : await deleteMember(
            new NextRequest('http://localhost/api/member', {
              method: 'DELETE',
              headers: native.headers,
            }),
            { params: Promise.resolve({ id: organizationId, memberId: 'member-C' }) }
          )
    expect(response.status).toBe(200)
    expect(f.tables.member).toHaveLength(quantity)
    expect(f.updateSubscription).not.toHaveBeenCalled()
    const completed = completion(replacement)
    f.retrieve.mockClear()
    await native.expectDelivery(completed)
    expect(f.retrieve).toHaveBeenCalledExactlyOnceWith(replacement.id)
    const committed = structuredClone(f.tables)
    await native.expectDelivery(completed)
    expect(f.tables).toEqual(committed)
    expect(f.updateSubscription.mock.calls).toEqual([
      seatUpdate(replacement.id, replacement.items.data[0].id, quantity),
    ])
    expect(f.tables.subscription.at(-1)).toMatchObject({
      stripeSubscriptionId: replacement.id,
      seats: quantity,
      metadata: { usageSubscription: { seats: quantity } },
    })
  })

  it('retries seat reconciliation when a linked update activates Checkout first', async () => {
    const { native, created, completed, sub } = await checkoutFixture('organization')
    await addMember()
    const updated = updateEvent(created)
    const before = structuredClone(f.tables)
    f.updateSubscription.mockRejectedValueOnce(new Error('Seat update rejected'))
    await native.expectDelivery(updated, 400)
    expect(f.tables).toEqual(before)
    expect(f.mail).not.toHaveBeenCalled()
    await native.expectDelivery([updated, updated])
    expect(f.updateSubscription.mock.calls).toEqual(
      Array(2).fill(seatUpdate(sub.id, sub.items.data[0].id, 3))
    )
    const remote = structuredClone(sub)
    remote.items.data[0].quantity = 3
    f.currentSubscriptions.set(sub.id, remote)
    await native.expectDelivery(completed)
    expect(contract().metadata.usageSubscription.seats).toBe(3)
    expect(f.mail).toHaveBeenCalledTimes(3)
  })

  it('keeps the team Customer out of the invitation details shown to a recipient', async () => {
    const user = f.tables.user[0]
    f.getSession.mockResolvedValue({ user })
    f.tables.organization[0].stripeCustomerId = 'cus_team'
    const invite = { id: 'invite', organizationId, email: user.email }
    f.tables.invitation.push(invite)
    const response = await readInvite(new NextRequest('http://localhost/api/invitation'), {
      params: Promise.resolve({ id: organizationId, invitationId: invite.id }),
    })
    const data = await response.json()
    expect(data).toMatchObject({
      invitation: invite,
      organization: { id: organizationId, name: 'Team' },
    })
    expect(data.organization).not.toHaveProperty('stripeCustomerId')
  })

  it.each(['archived', 'private'])(
    'syncs membership on an existing %s tier without reopening Checkout',
    async (mode) => {
      const { native, value, sub } = await creation('organization')
      const item = sub.items.data[0]
      if (mode === 'private') {
        item.price.id = 'price_yearly'
        item.price.recurring!.interval = 'year'
      }
      await native.expectDelivery(value)
      Object.assign(firstTier(), mode === 'archived' ? { status: mode } : { isPublic: false })
      f.tables.private_tier_access = []
      expect((await native.upgrade('organization', 4)).status).toBe(403)
      const added = await addMember()
      expect(f.updateSubscription.mock.calls).toEqual([seatUpdate(sub.id, item.id, 3)])
      expect(contract().seats).toBe(3)
      const leaving = mode === 'private'
      const headers = leaving ? (await nativeFixture('user_123')).headers : native.headers
      if (leaving)
        await expect(removeMember(headers, added!.id)).rejects.toMatchObject({ statusCode: 401 })
      await removeMember(headers, added!.id, leaving)
      expect(f.updateSubscription.mock.lastCall![1].items).toEqual([{ id: item.id, quantity: 2 }])
      expect(contract().seats).toBe(2)
      expect(f.sessions.create).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])(
    'repairs a seat write after a failed membership commit (remove %s)',
    async (remove) => {
      const { native, sub, value } = await creation('organization')
      const item = sub.items.data[0]
      item.quantity = 2
      await native.expectDelivery(value)
      f.failCommit = true
      await expect(remove ? removeMember(native.headers, 'mc') : addMember()).rejects.toThrow(
        'Commit failed'
      )
      f.failCommit = false
      expect(f.tables.member).toHaveLength(2)
      for (const expected of [remove ? 1 : 3, 2]) {
        const [, params, options] = f.updateSubscription.mock.lastCall!
        item.quantity = params.items[0].quantity
        expect(item.quantity).toBe(expected)
        const changed = structuredClone(updateEvent(value))
        changed.request = { id: 'req_seat', idempotency_key: options.idempotencyKey }
        if (expected === 3) {
          sub.cancel_at_period_end = true
          await native.expectDelivery(updateEvent(value))
          f.retrieve.mockResolvedValue(sub)
        }
        await native.expectDelivery([changed, changed])
      }
      expect(contract().cancelAtPeriodEnd).toBe(!remove)
      expect(f.updateSubscription).toHaveBeenCalledTimes(2)
      expect(f.updateSubscription.mock.lastCall![1].items).toEqual([{ id: item.id, quantity: 2 }])
      expect(contract().seats).toBe(2)
      expect(contract().metadata.usageSubscription.seats).toBe(2)
    }
  )

  it.each([false, true, 'webhook delayed'])(
    'syncs only the ranked contract on admission, removal and retry (overdue %s)',
    async (overdue) => {
      const { native, sub, value } = await creation('organization')
      sub.items.data[0].quantity = 2
      await native.expectDelivery([individualContract(), value])
      const current = () => f.tables.subscription[1]
      const accept = pendingInvitation()
      const recover = async (quantity: number) => {
        const before = structuredClone(f.tables)
        sub.status = 'active'
        const recovery = updateEvent(value)
        f.updateSubscription.mockRejectedValueOnce(new Error('Seat update rejected'))
        await native.expectDelivery(recovery, 400)
        expect(f.tables).toEqual(before)
        await native.expectDelivery([recovery, recovery])
        expect(f.updateSubscription.mock.lastCall).toEqual(
          seatUpdate(sub.id, sub.items.data[0].id, quantity)
        )
        expect(current().metadata.usageSubscription.seats).toBe(quantity)
      }
      if (overdue) {
        sub.status = 'past_due'
        await native.expectDelivery(updateEvent(value))
      } else {
        const before = structuredClone(f.tables)
        f.updateSubscription.mockRejectedValueOnce(new Error('Seat update rejected'))
        expect((await accept()).status).toBe(502)
        expect(f.tables).toEqual(before)
      }
      expect((await accept()).status).toBe(200)
      expect(f.tables.invitation[0].status).toBe('accepted')
      if (overdue) {
        expect(f.updateSubscription).not.toHaveBeenCalled()
        await recover(3)
      }
      const added = f.tables.member.find((m) => m.userId === f.tables.user[0].id)
      expect(current().seats).toBe(3)
      sub.items.data[0].quantity = 3
      f.currentSubscriptions.set(sub.id, sub)
      const remove = () => removeMember(native.headers, added!.id)
      if (overdue) {
        sub.status = 'past_due'
        if (overdue === true) await native.expectDelivery(updateEvent(value))
      } else {
        f.updateSubscription.mockRejectedValueOnce(new Error('Seat update rejected'))
        await expect(remove()).rejects.toMatchObject({ statusCode: 502 })
        expect(f.tables.member).toHaveLength(3)
        expect(current().seats).toBe(3)
      }
      await remove()
      expect(f.tables.member).toHaveLength(2)
      if (overdue) {
        expect(f.updateSubscription).toHaveBeenCalledTimes(2)
        if (overdue === 'webhook delayed') {
          expect(current().status).toBe('active')
          await native.expectDelivery(updateEvent(value))
        }
        await recover(2)
      }
      expect(current().seats).toBe(2)
      expect(f.updateSubscription.mock.calls.map(([id]) => id)).toEqual(Array(4).fill(sub.id))
      expect(contract().seats).toBe(5)
      expect(contract().metadata.pendingSeatSync).toBeUndefined()
    }
  )

  it('verifies the current contract before personal plan changes', async () => {
    const { native, sub } = await paidContract('user')
    const change = (id?: string) => native.upgrade('user', 1, { annual: true, subscriptionId: id })
    expect((await change('sub_unrelated')).status).toBe(403)
    const current = contract()
    current.status = 'past_due'
    expect((await change()).status).toBe(409)
    current.status = 'active'
    current.stripeCustomerId = 'cus_other'
    expect((await change()).status).toBe(403)
    current.stripeCustomerId = 'cus_personal'
    f.stripeSubscriptions = [sub]
    f.configurations.create.mockResolvedValueOnce({ id: 'annual' })
    expect((await change()).status).toBe(200)
    expect(f.configurations.create.mock.lastCall![0].features.subscription_update.products).toEqual(
      [{ product: 'prod_tier', prices: ['price_yearly'] }]
    )
    expect(f.portal.mock.lastCall![0]).toMatchObject({
      customer: 'cus_personal',
      configuration: 'annual',
      flow_data: {
        subscription_update_confirm: { items: [{ price: 'price_yearly', quantity: 1 }] },
      },
    })
    expect(f.sessions.create).not.toHaveBeenCalled()
  })

  it.each([null, 'cus_other'])(
    'rejects an active team contract with canonical Customer %s',
    async (customer) => {
      const { native, sub } = await paidContract()
      f.tables.organization[0].stripeCustomerId = customer
      const change = () => native.upgrade('organization', 2, { subscriptionId: sub.id })
      expect((await change()).status).toBe(403)
      contract().status = 'past_due'
      expect((await change()).status).toBe(409)
      expect(f.sessions.create).not.toHaveBeenCalled()
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(contract().seats).toBe(5)
    }
  )

  it('only locks an authenticated, authorized subject of an active tier', async () => {
    const { auth, request, upgrade } = await nativeFixture()
    const body = upgradeBody('organization', 2)
    expect((await request(body, { cookie: '' })).status).toBe(401)
    expect((await upgrade('user', 1)).status).toBe(403)
    Object.assign(firstTier(), { status: 'draft', ownerType: 'user' })
    expect((await request(body)).status).toBe(403)
    firstTier().status = 'active'
    expect((await upgrade('user', 1)).status).toBe(403)
    expect(f.events).toEqual([])
    Object.assign(firstTier(), { status: 'active', ownerType: 'organization' })
    for (const customerType of ['user', undefined])
      expect((await request({ ...body, customerType })).status).toBe(403)
    expect((await request({ ...body, referenceId: undefined })).status).toBe(403)
    expect(f.events).toEqual([])
    f.native.mockImplementationOnce((req: Request) => {
      f.tables.member[0].role = 'admin'
      return auth.handler(req)
    })
    expect((await request(body)).status).toBe(403)
    expect(f.sessions.create).not.toHaveBeenCalled()
  })

  it('rejects an unavailable annual seat price before Customer creation', async () => {
    const { upgrade } = await nativeFixture()
    firstTier().stripeYearlyPriceId = null
    expect((await upgrade('organization', undefined, { annual: true })).status).toBe(400)
    expect(f.customerCreate).not.toHaveBeenCalled()
    expect(f.sessions.create).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'waits for the live seat price before a second switch (Studio change %s)',
    async (studio) => {
      const { native, value, sub } = await paidContract()
      addTier('other', 'price_next', {})
      const item = sub.items.data[0]
      f.stripeSubscriptions = [sub]
      if (studio) {
        expect((await native.upgrade('organization', undefined, { annual: true })).status).toBe(200)
        f.updateSubscription.mockClear()
      }
      item.price.id = 'price_yearly'
      item.price.recurring!.interval = 'year'
      item.quantity = 2
      f.currentSubscriptions.set(sub.id, sub)
      const switchPlan = () => native.upgrade('organization', undefined, { plan: 'other' })
      expect((await switchPlan()).status).toBe(409)
      expect(f.updateSubscription).not.toHaveBeenCalled()
      await native.expectDelivery(updateEvent(value))
      expect((await switchPlan()).status).toBe(200)
      expect(f.updateSubscription.mock.lastCall![1].items).toEqual([
        { id: item.id, price: 'price_next', quantity: 2 },
      ])
    }
  )

  it.each(owners)('rejects %s Checkout without a webhook signing secret', async (owner) => {
    if (owner === 'user') personalPurchase(true)
    const { isBillingConfigurationReady } =
      await vi.importActual<typeof import('@/lib/billing/settings')>('@/lib/billing/settings')
    expect(await isBillingConfigurationReady()).toBe(owner === 'user')
    const native = await nativeFixture(owner === 'user' ? 'user_123' : 'owner-B')
    const secret = env.STRIPE_WEBHOOK_SECRET
    try {
      Object.assign(env, { STRIPE_WEBHOOK_SECRET: ' ' })
      expect(await isBillingConfigurationReady()).toBe(false)
      expect((await native.upgrade(owner)).status).toBe(503)
      expect(f.sessions.create).not.toHaveBeenCalled()
      expect(f.customerCreate).not.toHaveBeenCalled()
    } finally {
      Object.assign(env, { STRIPE_WEBHOOK_SECRET: secret })
    }
  })

  it.each([
    [{ annual: true }, 'price_yearly'],
    [{ plan: 'other' }, 'price_next'],
    [{ plan: 'other', annual: true }, 'price_next_year'],
  ] as const)('changes a team to %s at the native member quantity', async (change, price) => {
    const { native, sub } = await paidContract()
    addTier('other', 'price_next', {
      monthlyPriceUsd: null,
      yearlyPriceUsd: null,
      stripeYearlyPriceId: 'price_next_year',
    })
    f.stripeSubscriptions = [sub]
    const { id, quantity } = sub.items.data[0]
    expect(contract().seats).toBe(quantity)
    expect((await native.upgrade('organization', 100, change)).status).toBe(200)
    expect(f.updateSubscription).toHaveBeenCalledWith(sub.id, {
      items: [{ id, price, quantity: 2 }],
      proration_behavior: 'create_prorations',
    })
    expect(f.sessions.create).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'serializes first purchase and rechecks the waiting owner (revoked %s)',
    async (revoked) => {
      f.tables.member.push({ ...f.tables.member[0], id: 'other-owner', userId: 'user_123' })
      const firstOwner = await nativeFixture()
      const secondOwner = await nativeFixture('user_123')
      f.sessions.list.mockImplementation(() =>
        f.sessions.create.mock.calls.map(([params]) => ({ ...params, id: 'cs_A' }))
      )
      const { promise: hold, release } = createBarrier()
      f.customerCreate.mockImplementation(async () => {
        expect(f.held).toBe(true)
        await hold
        return { id: 'cus_team' }
      })
      const locks = () => f.events.filter((e) => e === 'lock' || e === 'unlock')
      const first = firstOwner.upgrade('organization', 5)
      try {
        await vi.waitFor(() => expect(f.customerCreate).toHaveBeenCalledOnce())
        const second = secondOwner.upgrade('organization', 5)
        await vi.waitFor(() =>
          expect(f.events.filter((e) => e === 'wait').length).toBeGreaterThan(1)
        )
        expect(locks()).toEqual(['lock'])
        expect(f.tables.organization[0].stripeCustomerId).toBeNull()
        if (revoked) f.tables.member.at(-1)!.role = 'member'
        release()
        expect((await Promise.all([first, second])).map((r) => r.status)).toEqual([
          200,
          revoked ? 403 : 409,
        ])
        expect(locks()).toEqual(['lock', 'unlock', 'lock', 'unlock'])
        expect(f.customerCreate).toHaveBeenCalledOnce()
        expect(f.customerSearch).toHaveBeenCalledOnce()
        expect(f.sessions.create).toHaveBeenCalledOnce()
        expect(f.sessions.expire).not.toHaveBeenCalled()
        expect(f.sessions.create.mock.lastCall![0]).toMatchObject({
          customer: 'cus_team',
          metadata: { userId: 'owner-B' },
        })
        expect(f.tables.organization[0].stripeCustomerId).toBe('cus_team')
      } finally {
        release()
        await first
      }
    }
  )
})
describe('authenticated native actions', () => {
  it.each(owners)(
    'opens the %s portal, surfaces errors and never repairs a stale Customer',
    async (owner) => {
      const { native, sub } = await creation(owner)
      const body = { customerType: owner, referenceId: owner === 'user' ? 'user_123' : 'org_123' }
      const portal = () => native.action('billing-portal', body)
      expect(await (await portal()).json()).toMatchObject({ url: 'https://billing.example/portal' })
      expect(f.portal.mock.lastCall![0]).toMatchObject({
        customer: sub.customer,
        configuration: 'management',
      })
      expect(f.configurations.create.mock.lastCall![0]).toMatchObject({
        features: {
          subscription_update: { enabled: false },
          payment_method_update: { enabled: true },
        },
        login_page: { enabled: false },
      })
      f.portal.mockRejectedValueOnce(new Error('No such customer'))
      expect((await portal()).ok).toBe(false)
      expect(f.customerCreate).not.toHaveBeenCalled()
      expect(f.sessions.create).not.toHaveBeenCalled()
    }
  )
  it('keeps private prices out of general sessions and confirms only authorized changes', async () => {
    const { native, sub } = await paidContract('user')
    const tier = addTier('private', 'price_private', { isPublic: false })
    f.tables.private_tier_access = []
    f.stripeSubscriptions = [sub]
    const change = () => native.upgrade('user', 1, { plan: tier.id })
    expect((await change()).status).toBe(403)
    expect(f.portal).not.toHaveBeenCalled()
    f.configurations.list.mockReturnValue([
      {
        id: 'existing',
        is_default: false,
        metadata: { tradinggoose_purpose: 'billing_management' },
        features: { subscription_update: { enabled: false } },
        login_page: { enabled: false },
      },
    ])
    expect((await native.action('billing-portal', { configuration: 'default' })).status).toBe(200)
    expect(f.portal.mock.lastCall![0].configuration).toBe('existing')
    expect(f.configurations.create).not.toHaveBeenCalled()
    f.tables.private_tier_access.push({ userId: 'user_123', billingTierId: tier.id })
    f.configurations.create.mockResolvedValueOnce({ id: 'private' })
    expect((await change()).status).toBe(200)
    const [configured] = f.configurations.create.mock.lastCall!
    expect(configured.login_page.enabled).toBe(false)
    expect(configured.features.subscription_update).toMatchObject({
      enabled: true,
      default_allowed_updates: ['price'],
      proration_behavior: 'create_prorations',
      products: [{ product: 'prod_tier', prices: ['price_private'] }],
    })
    expect(f.portal.mock.lastCall![0].flow_data).toMatchObject({
      type: 'subscription_update_confirm',
      subscription_update_confirm: { items: [{ price: 'price_private' }] },
    })
    expect(f.portal.mock.lastCall![0].configuration).toBe('private')
    f.configurations.list.mockReturnValue([{ id: 'private', ...configured }])
    expect((await change()).status).toBe(200)
    expect(f.portal.mock.lastCall![0].configuration).toBe('private')
    expect(f.configurations.create).toHaveBeenCalledOnce()
    expect(f.configurations.update).not.toHaveBeenCalled()
  })

  it('never opens a price-enabled portal when its management configuration is unsafe', async () => {
    const { native } = await creation('user')
    const open = () => native.action('billing-portal', {})
    f.configurations.list.mockReturnValue([
      {
        id: 'management',
        metadata: { tradinggoose_purpose: 'billing_management' },
        features: { subscription_update: { enabled: true } },
        login_page: { enabled: true },
      },
    ])
    f.configurations.update.mockRejectedValueOnce(new Error('Configuration rejected'))
    expect((await open()).ok).toBe(false)
    expect(f.portal).not.toHaveBeenCalled()
    expect(f.configurations.update).toHaveBeenCalledWith('management', {
      features: { subscription_update: { enabled: false } },
      login_page: { enabled: false },
    })
    f.configurations.list.mockReturnValue([
      {
        id: 'safe',
        is_default: true,
        features: { subscription_update: { enabled: false } },
      },
    ])
    expect((await open()).ok).toBe(true)
    expect(f.portal.mock.lastCall![0].configuration).toBe('safe')
    expect(f.configurations.create).not.toHaveBeenCalled()
  })

  it.each(['admin', 'member', 'departed'])(
    'denies new team billing actions for %s',
    async (role) => {
      const { native, sub } = await paidContract()
      f.retrieve.mockClear()
      if (role === 'departed') f.tables.member.shift()
      else f.tables.member[0].role = role
      expect((await native.upgrade('organization', 5)).status).toBe(403)
      for (const path of ['billing-portal', 'cancel', 'restore']) {
        const res = await native.action(path, {
          customerType: 'organization',
          referenceId: 'org_123',
          subscriptionId: sub.id,
        })
        expect([401, 403]).toContain(res.status)
      }
      expect(f.portal).not.toHaveBeenCalled()
      expect(f.retrieve).not.toHaveBeenCalled()
    }
  )
  it.each(['owner', 'admin'])('runs native deletion hooks for the team %s', async (role) => {
    const { native, sub } = await creation('organization')
    f.tables.member[0].role = role
    f.stripeSubscriptions = [sub]
    const rejected = await native.removeTeam()
    expect((await rejected.json()).error).toMatch(/active subscription/i)
    expect(f.tables.organization).toHaveLength(1)
    f.stripeSubscriptions = []
    expect((await native.removeTeam()).status).toBe(200)
    expect(f.tables.organization).toHaveLength(0)
  })
  it('allows completed period-end cancellation even when the schedule flag stays true', async () => {
    const { native, sub, value } = await creation('organization')
    sub.cancel_at_period_end = true
    await native.expectDelivery(value)
    expect((await native.removeTeam()).status).toBe(409)
    const ended = deletionEvent(value)
    await native.expectDelivery(ended)
    f.stripeSubscriptions = [stripeObject(ended)]
    expect((await native.removeTeam()).status).toBe(200)
  })

  it.each([false, true])(
    'protects a payable first invoice without open Checkout (bound %s)',
    async (bound) => {
      const { native, sub, value } = await creation('organization')
      sub.status = 'incomplete'
      f.stripeSubscriptions = [sub]
      if (bound) await native.expectDelivery(value)
      expect((await native.removeTeam()).status).toBe(409)
      expect(f.tables.organization).toHaveLength(1)
      if (bound) {
        sub.status = 'active'
        await native.expectDelivery(updateEvent(value))
        expectNativeSubscription('organization', sub)
      } else {
        sub.status = 'incomplete_expired'
        expect((await native.removeTeam()).status).toBe(200)
      }
    }
  )

  it('keeps the team until its own outstanding Checkout expires', async () => {
    const { native } = await checkoutFixture('organization')
    const [checkout] = f.sessions.create.mock.lastCall!
    f.sessions.list.mockReturnValue([{ ...checkout, id: 'cs_team' }])
    expect((await native.removeTeam()).status).toBe(409)
    expect(f.tables.organization).toHaveLength(1)
    expect(f.sessions.list).toHaveBeenLastCalledWith({
      customer: 'cus_team',
      status: 'open',
      limit: 100,
    })
    f.sessions.list.mockReturnValue([{ ...checkout, client_reference_id: 'another' }])
    expect((await native.removeTeam()).status).toBe(200)
  })
  it('releases admission after native Checkout fails', async () => {
    const { upgrade } = await nativeFixture()
    f.sessions.create.mockRejectedValueOnce(new Error('Checkout failed'))
    expect((await upgrade('organization', 5)).ok).toBe(false)
    expect(f.events.at(-1)).toBe('unlock')
    expect((await upgrade('organization', 5)).status).toBe(200)
    expect(f.customerCreate).toHaveBeenCalledOnce()
  })
  it.each(['subscription', 'seats', 'seats from a second return', 'past_due', 'past_due seats'])(
    'an older Checkout return preserves newer %s',
    async (change) => {
      const { native, sub, session } = await checkoutFixture('organization')
      const read = createBarrier()
      const resume = createBarrier()
      f.retrieve.mockImplementationOnce(async () => {
        read.release()
        await resume.promise
        return sub
      })
      const older = native.success(session)
      await read.promise
      // Let the newer transaction commit while the older return awaits Stripe.
      f.tail = Promise.resolve()
      const newer = structuredClone(sub)
      if (change === 'subscription' || change === 'past_due') newer.id = 'sub_new'
      const completed = completion(newer)
      if (change !== 'subscription') {
        f.tables.member.push({
          id: 'ma',
          organizationId: 'org_123',
          userId: 'user_123',
          role: 'member',
        })
        newer.items.data[0].quantity = 3
      }
      if (change.startsWith('past_due')) newer.status = 'past_due'
      if (change === 'past_due') sub.status = 'canceled'
      if (change === 'seats from a second return') {
        expect((await native.success(session)).status).toBe(302)
        expect(contract().seats).toBe(3)
      } else {
        await native.expectDelivery(completed)
        expectNativeSubscription('organization', newer)
      }
      const saved = structuredClone(contract())
      if (change === 'past_due seats') f.currentSubscriptions.set(sub.id, sub)
      if (change === 'seats') f.failure = 'serialization'
      resume.release()
      const response = await older
      expect(response.status).toBe(302)
      expect(new URL(response.headers.get('location')!).pathname).toBe('/workspace')
      expect(f.failure).toBe('')
      expect(contract()).toEqual(saved)
      if (change.startsWith('past_due')) {
        expect(f.events.slice(-2)).toEqual(['rollback', 'rollback'])
        expect((await native.success(session)).status).toBe(302)
        expect(contract()).toEqual(saved)
      } else expect(f.events.slice(-2)).toEqual(['rollback', 'commit'])
    }
  )
  it.each(owners.flatMap((owner) => [true, false].map((returnFirst) => ({ owner, returnFirst }))))(
    'initializes $owner once across signed completion and Checkout return (return first $returnFirst)',
    async ({ owner, returnFirst }) => {
      const { native, sub } = await creation(owner)
      expect((await native.upgrade(owner, owner === 'user' ? 1 : 5)).status).toBe(200)
      const completed = completion(sub)
      const success = () => native.success(completed.data.object)
      if (returnFirst) {
        expect((await success()).status).toBe(302)
        const item = sub.items.data[0]
        expect(contract()).toMatchObject({
          stripeSubscriptionId: sub.id,
          status: sub.status,
          seats: item.quantity,
          plan: firstTier().id,
          periodStart: new Date(item.current_period_start * 1000),
          periodEnd: new Date(item.current_period_end * 1000),
        })
        expect(contract().metadata?.initializedStripeSubscriptionId).toBeUndefined()
        expectNoWritesOrMail()
      }
      if (owner === 'organization') {
        f.tables.member[0].role = 'member'
        f.tables.member[1].role = 'owner'
      }
      await native.expectDelivery(completed)
      if (!returnFirst) {
        expect((await success()).status).toBe(302)
        expectNativeSubscription(owner, sub)
      }
      await native.expectDelivery(completed)
      expectNativeSubscription(owner, sub)
      expect(f.updateSubscription).not.toHaveBeenCalled()
      expect(recipients()).toEqual(welcomeRecipients(owner))
    }
  )
  it.each(owners)(
    'resumes only paused %s overage invoices after cancellation commits',
    async (owner) => {
      const { native, sub, created, completed } = await checkoutFixture(owner)
      if (owner === 'organization')
        Object.assign(sub, { collection_method: 'send_invoice', days_until_due: 14 })
      await native.expectDelivery(completed)
      sub.cancel_at_period_end = true
      await native.expectDelivery(updateEvent(created))
      f.threshold = 0
      const period = contract().metadata.usageSubscription
      ledger(owner).currentPeriodCost = owner === 'user' ? '5' : '25'
      await billOverage(period)
      expect(invoiceAmounts()).toEqual([500])
      await native.expectDelivery(deletionEvent(event('cus_other', 'sub_other')))
      const end = deletionEvent(created)
      f.failCommit = true
      await native.expectDelivery(end, 500)
      f.failCommit = false
      expect(f.listInvoices).not.toHaveBeenCalled()
      const [issued] = f.invoice.mock.lastCall!
      expect(issued.collection_method).toBe(sub.collection_method)
      const open = { id: 'in_1', auto_advance: false, metadata: issued.metadata }
      f.listInvoices.mockImplementation(async function* () {
        expect(f.held).toBe(false)
        yield { ...open, id: 'in_other', metadata: null }
        yield { ...open, id: 'in_running', auto_advance: true }
        yield open
      })
      if (owner === 'user') {
        f.updateInvoice.mockRejectedValueOnce(new Error('Interrupted'))
        await native.expectDelivery(end, 500)
        expect(contract().stripeSubscriptionId).toBeNull()
      }
      await native.expectDelivery(end)
      expect(f.listInvoices).toHaveBeenLastCalledWith({
        customer: sub.customer,
        subscription: sub.id,
        status: 'open',
        limit: 100,
      })
      open.auto_advance = true
      await native.expectDelivery(end)
      expect(f.updateInvoice.mock.calls).toEqual(
        Array(owner === 'user' ? 2 : 1).fill([
          'in_1',
          { auto_advance: true },
          { idempotencyKey: 'in_1-resume' },
        ])
      )
      expect(f.invoice).toHaveBeenCalledOnce()
      expect(f.finalize).toHaveBeenCalledOnce()
      expect(contract().metadata.usageSettlements[usagePeriodKey(period)].billedOverage).toBe('5')
    }
  )

  it.each(owners)(
    'preserves the %s ledger on a rejected native cancellation, then records late usage once',
    async (owner) => {
      const { native, sub, admit, charge, value } = await paidContract(
        owner === 'user' ? 'user' : 'pooled'
      )
      const body = {
        customerType: owner,
        referenceId: contract().referenceId,
        subscriptionId: sub.id,
      }
      expect((await native.action('cancel', body)).status).toBe(200)
      expect(f.portal.mock.lastCall![0]).toMatchObject({
        customer: sub.customer,
        flow_data: { type: 'subscription_cancel', subscription_cancel: { subscription: sub.id } },
      })
      sub.cancel_at_period_end = true
      await native.expectDelivery(updateEvent(value))
      f.updateSubscription.mockResolvedValueOnce({ ...sub, cancel_at_period_end: false })
      expect((await native.action('restore', body)).status).toBe(200)
      expect(f.updateSubscription).toHaveBeenCalledWith(sub.id, { cancel_at_period_end: false })
      expect(contract()).toMatchObject({ stripeCustomerId: sub.customer, cancelAtPeriodEnd: false })
      if (owner === 'user') addTier('base', null, { isDefault: true, monthlyPriceUsd: '0' })
      const admitted = await admit()
      const key = usagePeriodKey(admitted.subscription!)
      const before = structuredClone(f.tables.subscription)
      f.retrieve.mockResolvedValueOnce({ ...sub, status: 'canceled' })
      const failed = await native.action('cancel', body)
      expect(failed.status).toBe(400)
      expect(await failed.json()).toMatchObject({ code: 'SUBSCRIPTION_NOT_FOUND' })
      expect(f.events.at(-1)).toBe('rollback')
      expect(f.tables.subscription).toEqual(before)
      const end = deletionEvent(value)
      await native.expectDelivery(end)
      await charge(admitted, 3, true)
      await native.expectDelivery(end)
      expect(contract().metadata.usageSettlements[key]).toMatchObject({
        currentPeriodCost: '3',
        currentPeriodCopilotCost: '3',
        billedOverage: '0',
        subscription: { referenceId: body.referenceId, stripeCustomerId: sub.customer },
      })
      expect(ledger(owner).currentPeriodCost).toBe('0')
    }
  )
})

it.each(owners)(
  'rejects new %s Checkout and plan changes while billing is disabled',
  async (owner) => {
    const { native, sub, value } = await creation(owner)
    f.billingEnabled = false
    expect((await native.upgrade(owner)).status).toBe(409)
    expect(f.sessions.create).not.toHaveBeenCalled()
    await native.expectDelivery(value)
    addTier('other', 'price_next', {})
    f.stripeSubscriptions = [sub]
    expect((await native.upgrade(owner, 1, { plan: 'other' })).status).toBe(409)
    expect(f.updateSubscription).not.toHaveBeenCalled()
    expect(f.portal).not.toHaveBeenCalled()
  }
)

it('requires configured billing and quantity one for personal PAYG, preserving the onboarding grant until activation', async () => {
  personalPurchase(true)
  const { upgrade } = await nativeFixture('user_123')
  f.billingEnabled = false
  expect((await upgrade('user', 1)).status).toBe(409)
  f.billingEnabled = true
  expect((await upgrade('user', 2)).status).toBe(400)
  expect(f.sessions.create).not.toHaveBeenCalled()
  expect((await upgrade('user')).status).toBe(200)
  expect(f.sessions.create.mock.lastCall![0]).toMatchObject({
    customer: 'cus_personal',
    mode: 'subscription',
    line_items: [{ price: 'price_monthly', quantity: 1 }],
  })
  expectPersonalBalance('3', '10')
})

it('keeps admitted personal usage while billing is disabled and invoices at the configured threshold', async () => {
  const { admit, charge } = await paidContract('user')
  const context = await admit()
  f.billingEnabled = false
  await charge(context, 60)
  expect(ledger('user').currentPeriodCost).toBe(60)
  expect(f.invoice).not.toHaveBeenCalled()
  f.billingEnabled = true
  f.threshold = 50.25
  await charge(context, 0.24)
  expect(f.invoice).not.toHaveBeenCalled()
  await charge(context, 0.01)
  expect(f.item).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ customer: 'cus_personal', amount: 5025 }),
    expect.any(Object)
  )
})

it.each(['draft', 'open', 'paid'])(
  'recovers the original %s invoice before billing additional usage',
  async (status) => {
    f.threshold = status === 'paid' ? 2 : 1
    const { admit, charge } = await paidContract('user')
    const context = await admit()
    f.finalize.mockRejectedValueOnce(new Error('Finalization interrupted'))
    await charge(context, 20)
    expect(ledger('user').billedOverageThisPeriod).toBe('0')
    f.retrieveInvoice.mockResolvedValueOnce({
      id: 'in_1',
      status,
      lines: { data: [{ amount: 1000 }] },
    })
    await charge(context, 1)
    expect(f.retrieveInvoice).toHaveBeenCalledWith('in_1')
    if (status === 'paid') {
      expect(f.item).toHaveBeenCalledOnce()
      expect(ledger('user').billedOverageThisPeriod).toBe('10')
      await charge(context, 1)
    }
    expect(f.invoice).toHaveBeenCalledTimes(2)
    expect(f.invoice.mock.calls[1][1]).not.toEqual(f.invoice.mock.calls[0][1])
    expect(invoiceAmounts()).toEqual([1000, f.threshold * 100])
    expect(new Set(f.item.mock.calls.map(([, opts]) => opts.idempotencyKey)).size).toBe(2)
    expect(f.finalize.mock.calls.map(([id]) => id)).toEqual(
      status === 'draft' ? ['in_1', 'in_1', 'in_2'] : ['in_1', 'in_2']
    )
    expect(ledger('user').billedOverageThisPeriod).toBe(String(10 + f.threshold))
  }
)

it('uses amount-specific keys when a failed item left the draft empty', async () => {
  f.threshold = 10
  const { admit, charge } = await paidContract('pooled')
  const context = await admit()
  f.item.mockRejectedValueOnce(new Error('No item created'))
  await charge(context, 60)
  f.retrieveInvoice.mockResolvedValueOnce({ id: 'in_1', status: 'draft', lines: { data: [] } })
  await charge(context, 1)
  expect(invoiceAmounts()).toEqual([1000, 1100])
  expect(f.item.mock.calls[0][1]).not.toEqual(f.item.mock.calls[1][1])
  expect(f.finalize).toHaveBeenCalledOnce()
  expect(ledger('organization').billedOverageThisPeriod).toBe('11')
})

it.each(['individual', 'pooled'] as const)(
  'invoices only cumulative %s excess on the team Customer',
  async (scope) => {
    f.threshold = 1.01
    const { admit, userId, sub, native, value } = await paidContract(scope)
    const billingContext = await admit()
    const record = (cost: number, context = billingContext) =>
      recordModelUsage(
        {
          billingContext: context,
          actorUserId: context.billingUserId,
          funding: 'account',
          model: 'test',
          purpose: 'copilot',
          runId: 'call',
        },
        { totalTokens: 1 },
        { total: cost }
      )
    const seats = scope === 'pooled' ? 2 : 1
    sub.items.data[0].quantity = 2
    await native.expectDelivery(updateEvent(value))
    f.tables.organization[0].orgUsageLimit = '200'
    await record(seats * 10)
    expect(f.invoice).not.toHaveBeenCalled()
    f.failCommit = true
    await expect(record(2)).rejects.toThrow('Commit failed')
    expect(f.invoice).not.toHaveBeenCalled()
    f.failCommit = false
    await record(1.005)
    expect(f.item).toHaveBeenCalledOnce()
    expect(f.invoice).toHaveBeenCalledExactlyOnceWith(
      {
        customer: 'cus_team',
        subscription: sub.id,
        collection_method: 'charge_automatically',
        metadata: { tradinggoose_purpose: 'usage-overage' },
        auto_advance: false,
        pending_invoice_items_behavior: 'exclude',
      },
      { idempotencyKey: expect.stringMatching(/-invoice$/) }
    )
    expect(f.item.mock.lastCall![0]).toMatchObject({
      invoice: 'in_1',
      customer: 'cus_team',
      amount: 101,
      currency: 'usd',
    })
    expect(f.finalize).toHaveBeenCalledExactlyOnceWith(
      'in_1',
      { auto_advance: true },
      { idempotencyKey: 'in_1-finalize' }
    )
    await Promise.all([record(2), record(3)])
    expect(f.item.mock.calls.reduce((sum, [item]) => sum + item.amount, 0)).toBe(601)
    expect(ledger('organization').billedOverageThisPeriod).toBe('6.01')
    if (scope === 'individual') {
      const second = await admit('owner-B')
      expect(billingContext.billingUserId).toBe(userId)
      await record(10, second)
      await record(1, second)
    } else {
      sub.items.data[0].quantity = 3
      await native.expectDelivery(updateEvent(value))
      await record(11)
    }
    expect(ledger('organization').billedOverageThisPeriod).toBe('6.01')
    await record(0.01)
    expect(f.item.mock.lastCall![0].amount).toBe(101)
    expect(ledger('organization').billedOverageThisPeriod).toBe('7.02')
  }
)
