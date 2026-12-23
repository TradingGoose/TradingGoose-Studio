import type Stripe from 'stripe'
import { stripeId } from '@/lib/billing/subscriptions/utils'

export async function subscriptionPriceProduct(
  client: Stripe,
  priceId: string,
  interval?: 'month' | 'year'
) {
  const price = await client.prices.retrieve(priceId).catch((error) => {
    if (error.code === 'resource_missing') return null
    throw error
  })
  if (!price?.active || price.recurring?.usage_type !== 'licensed') return null
  if (interval && (price.recurring.interval !== interval || price.recurring.interval_count !== 1))
    return null
  return stripeId(price.product)
}

async function portalConfiguration(client: Stripe, priceId?: string) {
  const { configurations } = client.billingPortal
  const purpose = priceId ? `billing_confirmation:${priceId}` : 'billing_management'
  let primary: Stripe.BillingPortal.Configuration | undefined
  let existing: Stripe.BillingPortal.Configuration | undefined
  for await (const config of configurations.list({ active: true, limit: 100 })) {
    const update = config.features.subscription_update
    if (config.is_default) {
      if (!priceId && !update.enabled) return config.id
      primary = config
    } else if (config.metadata?.tradinggoose_purpose === purpose) {
      const ready = priceId
        ? update.enabled &&
          update.proration_behavior === 'create_prorations' &&
          update.default_allowed_updates.length === 1 &&
          update.default_allowed_updates[0] === 'price' &&
          update.products?.length === 1 &&
          update.products[0].prices.length === 1 &&
          update.products[0].prices[0] === priceId
        : !update.enabled
      if (ready && !config.login_page.enabled) return config.id
      existing = config
      break
    }
  }

  // A confirmation can offer only the Price authorized by Studio for this upgrade.
  const update: Stripe.BillingPortal.ConfigurationCreateParams.Features.SubscriptionUpdate = {
    enabled: Boolean(priceId),
  }
  if (priceId) {
    const product = await subscriptionPriceProduct(client, priceId)
    if (!product) throw new Error('Invalid subscription Price')
    update.default_allowed_updates = ['price']
    update.proration_behavior = 'create_prorations'
    update.products = [{ product, prices: [priceId] }]
  } else if (!primary && !existing) throw new Error('Stripe Billing Portal is not configured')

  const settings = {
    login_page: { enabled: false },
    features: { subscription_update: update },
  }
  if (existing) {
    await configurations.update(existing.id, settings)
    return existing.id
  }
  const created = await configurations.create(
    {
      ...settings,
      name: priceId ? 'TradingGoose plan confirmation' : 'TradingGoose billing management',
      metadata: { tradinggoose_purpose: purpose },
      features: { ...(!priceId && primary?.features), ...settings.features },
    },
    {
      idempotencyKey: priceId
        ? `billing-portal:confirm:${priceId}`
        : 'billing-portal:management-configuration',
    }
  )
  return created.id
}

// Better Auth 1.7.16 selects the Customer and flow but exposes no portal configuration option.
export function withPortalConfiguration(client: Stripe) {
  const scoped: Stripe = Object.create(client)
  scoped.billingPortal = {
    ...client.billingPortal,
    sessions: {
      async create(params, options) {
        const flow = params.flow_data
        if (!flow || flow.type === 'subscription_update_confirm') {
          const price = flow?.subscription_update_confirm?.items[0]?.price
          if (flow && !price) throw new Error('Missing plan confirmation Price')
          params = { ...params, configuration: await portalConfiguration(client, price) }
        }
        return client.billingPortal.sessions.create(params, options)
      },
    },
  }
  return scoped
}
