import iconTags from 'lucide-static/tags.json'

export const billingFeatureIconNames = Object.keys(iconTags).sort()

export function isBillingFeatureIcon(name: string): name is keyof typeof iconTags {
  return Object.hasOwn(iconTags, name)
}
