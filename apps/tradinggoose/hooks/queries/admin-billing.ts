import { type QueryClient, useQuery } from '@tanstack/react-query'
import type { AdminBillingSnapshot } from '@/lib/admin/billing/types'
import { adminSystemSettingsKeys } from './admin-system-settings'
import { privateTierAccessKey } from './private-tier-access'
import { publicBillingCatalogKeys } from './public-billing-catalog'

const ADMIN_BILLING_ENDPOINT = '/api/admin/billing'
export const ADMIN_BILLING_SETTINGS_ENDPOINT = '/api/admin/billing/settings'
export const ADMIN_BILLING_TIERS_ENDPOINT = '/api/admin/billing/tiers'

export const adminBillingKeys = {
  all: ['admin-billing'] as const,
  snapshot: () => [...adminBillingKeys.all, 'snapshot'] as const,
}

export function invalidateBillingTierQueries(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: adminBillingKeys.snapshot() }),
    client.invalidateQueries({ queryKey: adminSystemSettingsKeys.snapshot() }),
    client.invalidateQueries({ queryKey: publicBillingCatalogKeys.current() }),
    client.invalidateQueries({ queryKey: privateTierAccessKey }),
  ])
}

async function parseResponse(response: Response) {
  const text = await response.text()
  return text ? JSON.parse(text) : null
}

async function fetchAdminBillingSnapshot(): Promise<AdminBillingSnapshot> {
  const response = await fetch(ADMIN_BILLING_ENDPOINT, {
    cache: 'no-store',
  })

  const payload = await parseResponse(response)
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String(payload.error)
        : 'Failed to load admin billing'
    throw new Error(message)
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid admin billing snapshot payload')
  }

  return payload as AdminBillingSnapshot
}

export function useAdminBillingSnapshot() {
  return useQuery({
    queryKey: adminBillingKeys.snapshot(),
    queryFn: fetchAdminBillingSnapshot,
    staleTime: 30 * 1000,
  })
}

export async function sendAdminBillingMutationRequest(
  url: string,
  method: 'POST' | 'PATCH',
  body?: unknown
) {
  const response = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })

  const payload = await parseResponse(response)
  if (!response.ok) {
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String(payload.error)
        : 'Admin billing mutation failed'
    throw new Error(message)
  }

  return payload
}
