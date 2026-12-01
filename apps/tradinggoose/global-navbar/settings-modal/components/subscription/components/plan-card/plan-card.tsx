'use client'

import type { BillingTierFeature } from '@tradinggoose/db/schema'
import { useTranslations } from 'next-intl'
import { BillingFeatureIcon } from '@/components/billing-feature-icon'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'

interface PlanCardProps {
  name: string
  price: string
  priceSubtext?: string
  features: BillingTierFeature[]
  buttonText: string
  onButtonClick: () => void
  buttonDisabled?: boolean
  isCurrent?: boolean
  isError?: boolean
  layout?: 'vertical' | 'horizontal'
}

export function PlanCard({
  name,
  price,
  priceSubtext,
  features,
  buttonText,
  onButtonClick,
  buttonDisabled = false,
  isCurrent = false,
  isError = false,
  layout = 'vertical',
}: PlanCardProps) {
  const copy = useTranslations('workspace.settingsModal.subscription.planCard')
  const isHorizontal = layout === 'horizontal'
  const actionText = isError ? copy('error') : buttonText

  return (
    <article
      aria-current={isCurrent || undefined}
      className={cn(
        'relative flex rounded-md border p-4 transition-colors',
        isCurrent ? 'border-primary' : 'hover:border-muted-foreground/20',
        isHorizontal ? 'flex-row items-center justify-between' : 'flex-col'
      )}
    >
      <div className={isHorizontal ? undefined : 'flex flex-1 flex-col'}>
        <header className={isHorizontal ? undefined : 'mb-4'}>
          <h3 className='mb-2 font-semibold text-sm'>{name}</h3>
          <div className='flex items-baseline'>
            <span className='font-semibold text-xl'>{price}</span>
            {priceSubtext && (
              <span className='ml-1 text-muted-foreground text-xs'>{priceSubtext}</span>
            )}
          </div>
        </header>
        <ul className={isHorizontal ? 'mt-3 flex flex-wrap items-center gap-4' : 'mb-4 space-y-2'}>
          {features.map(({ icon, text }, index) => (
            <li
              key={`${text}-${index}`}
              className={cn(
                'flex gap-2 text-muted-foreground text-xs',
                isHorizontal ? 'items-center border-r pr-4 last:border-0 last:pr-0' : 'items-start'
              )}
            >
              <BillingFeatureIcon
                name={icon}
                className={cn('size-3 shrink-0', !isHorizontal && 'mt-0.5')}
              />
              <span>{text}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className={isHorizontal ? 'ml-auto' : undefined}>
        {isCurrent ? (
          <div className='flex h-9 items-center justify-center rounded-sm bg-primary/10 px-4 font-medium text-primary text-xs'>
            {buttonText}
          </div>
        ) : (
          <Button
            onClick={onButtonClick}
            disabled={buttonDisabled}
            className={cn(
              'h-9 rounded-sm text-xs transition-colors',
              isHorizontal ? 'px-4' : 'w-full',
              isError &&
                'border-red-500 bg-transparent text-red-500 hover:bg-red-500 hover:text-white dark:border-red-500 dark:text-red-500 dark:hover:bg-red-500'
            )}
            variant={isError ? 'outline' : 'default'}
          >
            {actionText}
          </Button>
        )}
      </div>
    </article>
  )
}
