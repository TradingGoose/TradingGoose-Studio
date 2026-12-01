'use client'

import { DynamicIcon } from 'lucide-react/dynamic'
import { isBillingFeatureIcon } from '@/lib/billing/feature-icons'

export function BillingFeatureIcon({ name, className }: { name: string; className: string }) {
  return (
    <span aria-hidden='true' className={className}>
      {isBillingFeatureIcon(name) && <DynamicIcon key={name} name={name} className='size-full' />}
    </span>
  )
}
