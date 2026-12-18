import { describe, expect, it } from 'vitest'
import { getPersonalPaygUiState } from './payg-ui'

describe('getPersonalPaygUiState', () => {
  const base = {
    billingBlocked: false,
    hasPaymentMethodOnFile: true,
    hasStripeSubscription: true,
    hasStripeMonthlyPriceId: true,
    subscriptionStatus: 'active',
    canEditUsageLimit: false,
    tierCanEditUsageLimit: true,
  } as const

  it.each([
    [
      'shows resolve payment for blocked billing',
      { billingBlocked: true },
      {
        primaryAction: 'resolve_payment',
        showBadge: true,
        showUsageLimitControl: false,
      },
    ],
    [
      'opens native Checkout without a saved payment method',
      { hasPaymentMethodOnFile: false, hasStripeSubscription: false, tierCanEditUsageLimit: false },
      {
        primaryAction: 'activate_payg',
        showBadge: true,
        showUsageLimitControl: false,
      },
    ],
    [
      'opens native Checkout with a saved payment method',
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
        hasPaymentMethodOnFile: false,
        hasStripeSubscription: false,
        hasStripeMonthlyPriceId: false,
        tierCanEditUsageLimit: false,
      },
      {
        primaryAction: 'add_payment_method',
        showBadge: false,
        showUsageLimitControl: false,
      },
    ],
  ])('%s', (_name, overrides, expected) => {
    expect(getPersonalPaygUiState({ ...base, ...overrides })).toEqual(expected)
  })
})
