/** @vitest-environment jsdom */
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { systemBillingSettings } from '@tradinggoose/db/schema'
import { NextIntlClientProvider } from 'next-intl'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { getResolvedBillingSettings } from '@/lib/billing/settings'
import { GET } from '@/app/api/admin/billing/route'
import { PATCH } from '@/app/api/admin/billing/settings/route'
import { adminBillingKeys } from '@/hooks/queries/admin-billing'
import { getPublicCopy } from '@/i18n/public-copy'
import { AdminBilling } from './billing-admin'

const settings = {
  onboardingAllowanceUsd: '7',
  overageThresholdDollars: '12.5',
  workflowExecutionChargeUsd: '0.25',
  functionExecutionChargeUsd: '0.01',
  usageWarningThresholdPercent: 74,
  freeTierUpgradeThresholdPercent: 92,
  enterpriseContactUrl: null,
}
const read = vi.fn(() => [settings])
const update = vi.fn()
const insert = vi.fn(() => ({ onConflictDoUpdate: update }))
vi.mock('@tradinggoose/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        orderBy: () => [],
        where: () => ({ limit: read }),
      }),
    }),
    insert: () => ({ values: insert }),
  },
}))
vi.mock('@/lib/system-settings/service', () => ({
  getSystemSettingsRecord: () => null,
  resolveSystemSettingsFlags: () => ({ billingEnabled: true }),
}))
vi.mock('@/lib/system-services/stripe-runtime', () => ({ hasStripeSecretKey: () => true }))
vi.mock('@/lib/admin/access', () => ({
  getSystemAdminAccess: () => ({ userId: 'admin', isAuthenticated: true, isSystemAdmin: true }),
  requireSystemAdminUserId: () => 'admin',
}))
vi.mock('@/global-navbar', () => ({ GlobalNavbarHeader: () => null }))
vi.mock('@/i18n/navigation', () => ({ useRouter: () => ({}) }))

it('defaults the global threshold to $50, respects zero and rejects invalid charges', async () => {
  read.mockReturnValueOnce([])
  expect((await getResolvedBillingSettings()).overageThresholdDollars).toBe(50)
  read.mockReturnValueOnce([{ ...settings, overageThresholdDollars: '0' }])
  expect((await getResolvedBillingSettings()).overageThresholdDollars).toBe(0)
  read.mockReturnValueOnce([{ ...settings, functionExecutionChargeUsd: '3usd' }])
  await expect(getResolvedBillingSettings()).rejects.toThrow('Invalid billing amount')
})

it('edits the global overage threshold through the billing form and both upsert branches', async ({
  onTestFinished,
}) => {
  const snapshot = await (await GET()).json()
  expect(snapshot).toEqual({ ...settings, billingEnabled: true, currentTiers: [] })
  const client = new QueryClient()
  client.setQueryData(adminBillingKeys.snapshot(), snapshot)
  const node = document.createElement('div')
  const root = createRoot(node)
  const send = vi.fn((url: string, init: RequestInit) =>
    init.method === 'PATCH' ? PATCH(new Request(new URL(url, 'http://localhost'), init)) : GET()
  )
  vi.stubGlobal('fetch', send)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  onTestFinished(() => {
    act(() => root.unmount())
    client.clear()
    vi.unstubAllGlobals()
  })
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale='en' messages={getPublicCopy('en')}>
          <AdminBilling />
        </NextIntlClientProvider>
      </QueryClientProvider>
    )
  )
  const form = node.querySelector('form')!
  const threshold = form.querySelector<HTMLInputElement>('#overageThresholdDollars')!
  expect(threshold.value).toBe('12.5')
  threshold.value = '24.75'
  await act(async () => form.requestSubmit())
  const [url, request] = send.mock.calls[0]
  expect(url).toBe('/api/admin/billing/settings')
  const input = JSON.parse(String(request.body))
  expect(input).toEqual({
    ...settings,
    onboardingAllowanceUsd: 7,
    overageThresholdDollars: 24.75,
    workflowExecutionChargeUsd: 0.25,
    functionExecutionChargeUsd: 0.01,
  })
  const values = {
    ...settings,
    overageThresholdDollars: '24.75',
    updatedAt: expect.any(Date),
    updatedByUserId: 'admin',
  }
  expect(insert).toHaveBeenCalledExactlyOnceWith({ id: 'global', ...values })
  expect(update).toHaveBeenCalledExactlyOnceWith({ target: systemBillingSettings.id, set: values })
  for (const invalid of [
    { onboardingAllowanceUsd: -1 },
    { overageThresholdDollars: -1 },
    { workflowExecutionChargeUsd: -1 },
    { functionExecutionChargeUsd: -1 },
    { usageWarningThresholdPercent: 0 },
    { freeTierUpgradeThresholdPercent: 101 },
  ]) {
    const body = JSON.stringify({ ...input, ...invalid })
    expect((await PATCH(new Request('http://localhost', { method: 'PATCH', body }))).status).toBe(
      400
    )
  }
  expect(insert).toHaveBeenCalledOnce()
})
