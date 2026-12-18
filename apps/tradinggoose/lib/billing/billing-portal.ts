'use client'

export async function openBillingPortal(
  organizationId?: string,
  signal?: AbortSignal
): Promise<void> {
  try {
    const response = await fetch('/api/billing/portal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(organizationId ? { organizationId } : {}),
      signal,
    })

    const data = await response.json()
    if (signal?.aborted) return
    if (response.status === 404 && !organizationId) {
      window.dispatchEvent(new CustomEvent('open-settings', { detail: { tab: 'subscription' } }))
      return
    }

    if (!response.ok || !data?.url) {
      throw new Error(data?.error || 'Failed to start billing portal')
    }

    window.location.href = data.url
  } catch (error) {
    if (!signal?.aborted) throw error
  }
}
