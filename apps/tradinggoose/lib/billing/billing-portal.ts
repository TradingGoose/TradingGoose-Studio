'use client'

import { client } from '@/lib/auth-client'

export async function openBillingPortal() {
  const { error } = await client.subscription.billingPortal({
    customerType: 'user',
    returnUrl: window.location.href,
  })
  if (error) throw new Error(error.message)
}
