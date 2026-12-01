import type { IconName } from 'lucide-react/dynamic'
import dynamicIconImports from 'lucide-react/dynamicIconImports'

export function isBillingFeatureIcon(name: string): name is IconName {
  return Object.hasOwn(dynamicIconImports, name)
}
