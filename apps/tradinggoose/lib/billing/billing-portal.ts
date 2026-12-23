'use client'

import { client } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'

const logger = createLogger('BillingPortal')

export async function openPersonalBillingPortal(
  userId: string | null | undefined,
  failure: string
) {
  if (!userId) return
  try {
    const { error } = await client.subscription.billingPortal({
      customerType: 'user',
      referenceId: userId,
      returnUrl: window.location.href,
    })
    if (error) throw new Error(error.message || failure)
  } catch (error) {
    logger.error('Failed to open personal billing portal', { error })
    alert(error instanceof Error ? error.message : failure)
  }
}
