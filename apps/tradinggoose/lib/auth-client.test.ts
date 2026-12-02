/** @vitest-environment jsdom */

import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { UserProfile } from './auth/profile'

const mocks = vi.hoisted(() => ({
  createAuthClient: vi.fn((config: unknown) => ({ config })),
}))

vi.mock('better-auth/react', () => ({
  createAuthClient: mocks.createAuthClient,
}))

vi.mock('@better-auth/sso/client', () => ({
  ssoClient: vi.fn(() => 'sso-client'),
}))

vi.mock('@better-auth/stripe/client', () => ({
  stripeClient: vi.fn(() => 'stripe-client'),
}))

vi.mock('better-auth/client/plugins', () => ({
  inferAdditionalFields: () => 'additional-fields-client',
  emailOTPClient: vi.fn(() => 'email-otp-client'),
  organizationClient: vi.fn(() => 'organization-client'),
  usernameClient: vi.fn(() => 'username-client'),
}))

vi.mock('@/lib/env', () => ({
  env: {
    NEXT_PUBLIC_SSO_ENABLED: false,
  },
}))

vi.mock('@/lib/session/session-context', () => ({
  SessionContext: null,
}))

describe('auth client', () => {
  beforeEach(() => {
    vi.resetModules()
    mocks.createAuthClient.mockClear()
  })

  it('uses the browser origin for same-origin auth requests', async () => {
    const { client } = await import('./auth-client')
    type UpdateUser = NonNullable<Parameters<typeof client.updateUser>[0]>
    expectTypeOf<UserProfile>().toExtend<NonNullable<UpdateUser['profile']>>()

    expect(mocks.createAuthClient).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: window.location.origin,
        plugins: expect.arrayContaining(['additional-fields-client']),
      })
    )
  })
})
