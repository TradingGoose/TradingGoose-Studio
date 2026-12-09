import { useContext } from 'react'
import { ssoClient } from '@better-auth/sso/client'
import { stripeClient } from '@better-auth/stripe/client'
import {
  emailOTPClient,
  inferAdditionalFields,
  organizationClient,
  usernameClient,
} from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'
import type { auth } from '@/lib/auth'
import { env } from '@/lib/env'
import { SessionContext, type SessionHookResult } from '@/lib/session/session-context'

export const client = createAuthClient({
  ...(typeof window === 'undefined' ? {} : { baseURL: window.location.origin }),
  plugins: [
    inferAdditionalFields<typeof auth>(),
    emailOTPClient(),
    usernameClient({ displayUsername: false }),
    stripeClient({
      subscription: true,
    }),
    organizationClient(),
    ...(env.NEXT_PUBLIC_SSO_ENABLED ? [ssoClient({ domainVerification: { enabled: true } })] : []),
  ],
})

export type CurrentEmailVerification = { accountId: string; email: string }

export async function requestEmailChangeLink(
  accountId: string
): Promise<CurrentEmailVerification | null> {
  const response = await fetch('/api/auth/request-email-change-link', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId }),
  })
  if (response.ok) return null
  if (response.status === 412) {
    const body = await response.json()
    if (body?.code === 'EMAIL_NOT_VERIFIED' && typeof body.email === 'string' && body.email) {
      return { accountId, email: body.email }
    }
  }
  throw new Error('Email change link request failed')
}

export function useSession(): SessionHookResult {
  const ctx = useContext(SessionContext)
  if (!ctx) {
    throw new Error(
      'SessionProvider is not mounted. Wrap your app with <SessionProvider> in app/layout.tsx.'
    )
  }
  return ctx
}

export const { useActiveOrganization } = client

export const useSubscription = () => {
  return {
    list: client.subscription?.list,
    upgrade: client.subscription?.upgrade,
    cancel: client.subscription?.cancel,
    restore: client.subscription?.restore,
  }
}

export const { signIn, signUp, signOut } = client
