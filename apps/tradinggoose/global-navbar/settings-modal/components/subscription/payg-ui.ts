export type PersonalPaygPrimaryAction =
  | 'resolve_payment'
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

export function needsPaymentResolution(
  billingBlocked: boolean | undefined,
  status: string | null | undefined
) {
  return billingBlocked || PAYMENT_RESOLUTION_STATUSES.has(status ?? '')
}

export function getPersonalPaygUiState(params: {
  billingBlocked: boolean
  hasStripeSubscription: boolean
  hasStripeMonthlyPriceId: boolean
  subscriptionStatus: string | null | undefined
  canEditUsageLimit: boolean
  tierCanEditUsageLimit: boolean
}): PersonalPaygUiState {
  if (needsPaymentResolution(params.billingBlocked, params.subscriptionStatus)) {
    return {
      primaryAction: 'resolve_payment',
      showBadge: true,
      showUsageLimitControl: false,
    }
  }

  if (!params.hasStripeSubscription && params.hasStripeMonthlyPriceId) {
    return { primaryAction: 'activate_payg', showBadge: true, showUsageLimitControl: false }
  }

  if (params.canEditUsageLimit) {
    return {
      primaryAction: 'increase_limit',
      showBadge: true,
      showUsageLimitControl: true,
    }
  }

  return {
    primaryAction: 'manage_billing',
    showBadge:
      params.hasStripeSubscription &&
      (params.tierCanEditUsageLimit || params.hasStripeMonthlyPriceId),
    showUsageLimitControl: false,
  }
}
