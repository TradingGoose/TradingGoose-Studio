import { describe, expect, it } from 'vitest'
import { getPersonalPaygUiState } from './payg-ui'

describe('getPersonalPaygUiState', () => {
  const base = {
    billingBlocked: false,
    hasStripeSubscription: true,
    hasStripeMonthlyPriceId: true,
    subscriptionStatus: 'active',
    canEditUsageLimit: false,
    tierCanEditUsageLimit: true,
  } as const

  it.each([
    [
      'prioritizes a payment block over increasing the limit of an active subscription',
      { billingBlocked: true, canEditUsageLimit: true },
      {
        primaryAction: 'resolve_payment',
        showBadge: true,
        showUsageLimitControl: false,
      },
    ],
    [
      'offers payment resolution for a past due subscription',
      { subscriptionStatus: 'past_due' },
      {
        primaryAction: 'resolve_payment',
        showBadge: true,
        showUsageLimitControl: false,
      },
    ],
    [
      'opens native Checkout for an unactivated subscription',
      { hasStripeSubscription: false, tierCanEditUsageLimit: false },
      {
        primaryAction: 'activate_payg',
        showBadge: true,
        showUsageLimitControl: false,
      },
    ],
    [
      'shows increase limit when usage can be edited',
      { canEditUsageLimit: true },
      {
        primaryAction: 'increase_limit',
        showBadge: true,
        showUsageLimitControl: true,
      },
    ],
    [
      'shows manage billing for fixed Stripe-backed states',
      { subscriptionStatus: 'trialing', tierCanEditUsageLimit: false },
      {
        primaryAction: 'manage_billing',
        showBadge: true,
        showUsageLimitControl: false,
      },
    ],
    [
      'hides the badge for non-Stripe-backed non-editable tiers',
      {
        hasStripeSubscription: false,
        hasStripeMonthlyPriceId: false,
        tierCanEditUsageLimit: false,
      },
      {
        primaryAction: 'manage_billing',
        showBadge: false,
        showUsageLimitControl: false,
      },
    ],
  ])('%s', (_name, overrides, expected) => {
    expect(getPersonalPaygUiState({ ...base, ...overrides })).toEqual(expected)
  })
})
