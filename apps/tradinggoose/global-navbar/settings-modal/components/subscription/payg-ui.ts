export type PersonalPaygPrimaryAction =
  | 'resolve_payment'
  | 'add_payment_method'
  | 'activate_payg'
  | 'increase_limit'
  | 'manage_billing'

export type PersonalPaygUiState = {
  primaryAction: PersonalPaygPrimaryAction
  showBadge: boolean
  showUsageLimitControl: boolean
}

const PAYMENT_RESOLUTION_STATUSES = new Set([
  'past_due',
  'incomplete',
  'incomplete_expired',
  'unpaid',
])

export function getPersonalPaygUiState(params: {
  billingBlocked: boolean
  hasPaymentMethodOnFile: boolean
  hasStripeSubscription: boolean
  hasStripeMonthlyPriceId: boolean
  subscriptionStatus: string | null | undefined
  canEditUsageLimit: boolean
  tierCanEditUsageLimit: boolean
}): PersonalPaygUiState {
  const showBadge = params.tierCanEditUsageLimit || params.hasStripeMonthlyPriceId
  const needsPaymentResolution =
    params.billingBlocked || PAYMENT_RESOLUTION_STATUSES.has(params.subscriptionStatus ?? '')

  if (needsPaymentResolution) {
    return {
      primaryAction: 'resolve_payment',
      showBadge,
      showUsageLimitControl: false,
    }
  }

  if (!params.hasStripeSubscription && params.hasStripeMonthlyPriceId) {
    return { primaryAction: 'activate_payg', showBadge, showUsageLimitControl: false }
  }

  if (!params.hasPaymentMethodOnFile) {
    return {
      primaryAction: 'add_payment_method',
      showBadge: showBadge && params.hasStripeSubscription,
      showUsageLimitControl: false,
    }
  }

  if (params.canEditUsageLimit) {
    return {
      primaryAction: 'increase_limit',
      showBadge,
      showUsageLimitControl: true,
    }
  }

  return {
    primaryAction: 'manage_billing',
    showBadge,
    showUsageLimitControl: false,
  }
}
