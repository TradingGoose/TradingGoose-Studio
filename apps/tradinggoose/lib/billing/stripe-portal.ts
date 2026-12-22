import type Stripe from 'stripe'

const management = 'billing_management'

async function managementConfiguration({ configurations }: Stripe['billingPortal']) {
  let primary: Stripe.BillingPortal.Configuration | undefined
  const restrictions = {
    features: { subscription_update: { enabled: false } },
    login_page: { enabled: false },
  }
  for await (const config of configurations.list({ active: true, limit: 100 })) {
    if (config.is_default) {
      if (!config.features.subscription_update.enabled) return config.id
      primary = config
    } else if (config.metadata?.tradinggoose_purpose === management) {
      if (config.features.subscription_update.enabled || config.login_page.enabled)
        await configurations.update(config.id, restrictions)
      return config.id
    }
  }
  if (!primary) throw new Error('Stripe Billing Portal is not configured')
  const created = await configurations.create(
    {
      name: 'TradingGoose billing management',
      metadata: { tradinggoose_purpose: management },
      login_page: restrictions.login_page,
      features: { ...primary.features, ...restrictions.features },
    },
    { idempotencyKey: 'billing-portal:management-configuration' }
  )
  return created.id
}

// Better Auth 1.7.16 accepts a Stripe client but has no general portal configuration option.
// Keep its authenticated Customer selection and its single-action confirmation flows intact.
export function withManagementPortal(client: Stripe) {
  const scoped: Stripe = Object.create(client)
  scoped.billingPortal = {
    ...client.billingPortal,
    sessions: {
      async create(params, options) {
        if (!params.flow_data)
          params = { ...params, configuration: await managementConfiguration(client.billingPortal) }
        return client.billingPortal.sessions.create(params, options)
      },
    },
  }
  return scoped
}
