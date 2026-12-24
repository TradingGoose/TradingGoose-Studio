import { db } from '@tradinggoose/db'
import { systemBillingSettings } from '@tradinggoose/db/schema'
import { eq } from 'drizzle-orm'
import { parseBillingAmount } from '@/lib/billing/subscriptions/utils'
import { getDefaultBillingTier } from '@/lib/billing/tiers'
import { getStripeWebhookSecret, hasStripeSecretKey } from '@/lib/system-services/stripe-runtime'
import { getSystemSettingsRecord, resolveSystemSettingsFlags } from '@/lib/system-settings/service'

type BillingSettingsRecord = typeof systemBillingSettings.$inferSelect
export const GLOBAL_BILLING_SETTINGS_ID = 'global'
export const ADMIN_BILLING_UNAVAILABLE_ERROR =
  'Billing admin is unavailable until STRIPE_SECRET_KEY is configured.'
export const BILLING_DISABLED_ERROR = 'Billing is not enabled.'

export const DEFAULT_BILLING_SETTINGS = {
  onboardingAllowanceUsd: 0,
  overageThresholdDollars: 50,
  workflowExecutionChargeUsd: 0,
  functionExecutionChargeUsd: 0,
  usageWarningThresholdPercent: 80,
  freeTierUpgradeThresholdPercent: 90,
  enterpriseContactUrl: null,
} as const

async function getBillingSettings(
  store: Pick<typeof db, 'select'> = db
): Promise<BillingSettingsRecord | null> {
  const rows = await store
    .select()
    .from(systemBillingSettings)
    .where(eq(systemBillingSettings.id, GLOBAL_BILLING_SETTINGS_ID))
    .limit(1)
  return rows[0] ?? null
}

export async function isBillingConfigurationReady(): Promise<boolean> {
  return Boolean(
    hasStripeSecretKey() && getStripeWebhookSecret() && (await getDefaultBillingTier())
  )
}

export async function getResolvedBillingSettings(store: Pick<typeof db, 'select'> = db) {
  const [settings, systemSettings] = await Promise.all([
    getBillingSettings(store),
    getSystemSettingsRecord(store),
  ])
  const systemFlags = resolveSystemSettingsFlags(systemSettings)
  const stripeConfigured = hasStripeSecretKey()
  return {
    billingEnabled: systemFlags.billingEnabled && stripeConfigured,
    stripeConfigured,
    onboardingAllowanceUsd: parseBillingAmount(
      settings?.onboardingAllowanceUsd ?? DEFAULT_BILLING_SETTINGS.onboardingAllowanceUsd
    ),
    overageThresholdDollars: parseBillingAmount(
      settings?.overageThresholdDollars ?? DEFAULT_BILLING_SETTINGS.overageThresholdDollars
    ),
    workflowExecutionChargeUsd: parseBillingAmount(
      settings?.workflowExecutionChargeUsd ?? DEFAULT_BILLING_SETTINGS.workflowExecutionChargeUsd
    ),
    functionExecutionChargeUsd: parseBillingAmount(
      settings?.functionExecutionChargeUsd ?? DEFAULT_BILLING_SETTINGS.functionExecutionChargeUsd
    ),
    usageWarningThresholdPercent:
      settings?.usageWarningThresholdPercent ??
      DEFAULT_BILLING_SETTINGS.usageWarningThresholdPercent,
    freeTierUpgradeThresholdPercent:
      settings?.freeTierUpgradeThresholdPercent ??
      DEFAULT_BILLING_SETTINGS.freeTierUpgradeThresholdPercent,
    enterpriseContactUrl:
      settings?.enterpriseContactUrl ?? DEFAULT_BILLING_SETTINGS.enterpriseContactUrl,
  }
}

export async function getBillingGateState(store: Pick<typeof db, 'select'> = db) {
  const { billingEnabled, stripeConfigured } = await getResolvedBillingSettings(store)

  return {
    billingEnabled,
    stripeConfigured,
  }
}

export async function isBillingEnabledForRuntime(
  store: Pick<typeof db, 'select'> = db
): Promise<boolean> {
  const { billingEnabled } = await getBillingGateState(store)
  return billingEnabled
}
