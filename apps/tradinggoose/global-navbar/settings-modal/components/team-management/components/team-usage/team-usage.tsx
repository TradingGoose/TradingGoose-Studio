import { useRef } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Skeleton } from '@/components/ui/skeleton'
import type { MemberUsageData } from '@/lib/billing/core/organization'
import { canTierEditUsageLimit } from '@/lib/billing/tier-summary'
import { UsageHeader } from '@/global-navbar/settings-modal/components/shared/usage-header'
import {
  UsageLimit,
  type UsageLimitRef,
} from '@/global-navbar/settings-modal/components/subscription/components'
import { needsPaymentResolution } from '@/global-navbar/settings-modal/components/subscription/payg-ui'
import { useOrganizationBilling } from '@/hooks/queries/organization'
import { formatUsd } from '@/i18n/formatters'

interface TeamUsageProps {
  organizationId: string
  viewerRole: string
}

export function TeamUsage({ organizationId, viewerRole }: TeamUsageProps) {
  const copy = useTranslations('workspace.settingsModal.subscription')
  const locale = useLocale()
  const {
    data: billingData,
    isLoading: isLoadingOrgBilling,
    error,
  } = useOrganizationBilling(organizationId)

  const organizationBillingPayload =
    billingData?.organizationId === organizationId ? billingData : null

  const usageLimitRef = useRef<UsageLimitRef | null>(null)

  if (isLoadingOrgBilling) {
    return (
      <div className='rounded-sm border bg-background p-3 shadow-xs'>
        <div className='space-y-2'>
          <div className='flex items-center justify-between'>
            <div className='flex items-center gap-2'>
              <Skeleton className='h-5 w-16' />
              <Skeleton className='h-4 w-20' />
            </div>
            <div className='flex items-center gap-1 text-xs'>
              <Skeleton className='h-4 w-8' />
              <span className='text-muted-foreground'>/</span>
              <Skeleton className='h-4 w-8' />
            </div>
          </div>
          <Skeleton className='h-2 w-full rounded' />
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className='rounded-sm border bg-background p-3 shadow-xs'>
        <p className='text-center text-red-500 text-xs'>{copy('errors.loadBillingData')}</p>
      </div>
    )
  }

  if (!organizationBillingPayload || organizationBillingPayload.billingEnabled === false) {
    return null
  }

  const {
    billingBlocked,
    subscriptionStatus,
    totalCurrentUsage: currentUsage,
    totalUsageLimit: currentCap,
    minimumUsageLimit,
    totalSeats,
    warningThresholdPercent,
  } = organizationBillingPayload
  const percentUsed =
    currentCap > 0 ? Math.round(Math.min((currentUsage / currentCap) * 100, 100)) : 0
  const status: 'ok' | 'warning' | 'exceeded' =
    percentUsed >= 100 ? 'exceeded' : percentUsed >= warningThresholdPercent ? 'warning' : 'ok'

  const title =
    organizationBillingPayload.subscriptionTier?.displayName || copy('titles.organizationUsage')
  const resolvePayment = needsPaymentResolution(billingBlocked, subscriptionStatus)
  const canEditUsageLimit =
    viewerRole === 'owner' &&
    organizationBillingPayload.userRole === 'owner' &&
    !resolvePayment &&
    organizationBillingPayload.subscriptionTier?.usageScope === 'pooled' &&
    canTierEditUsageLimit(organizationBillingPayload.subscriptionTier)

  return (
    <>
      <UsageHeader
        title={title}
        gradientTitle
        showBadge={canEditUsageLimit}
        badgeText={canEditUsageLimit ? copy('titles.increaseLimit') : undefined}
        onBadgeClick={() => {
          if (canEditUsageLimit) usageLimitRef.current?.startEdit()
        }}
        seatsText={copy('seatsText', { count: totalSeats })}
        current={currentUsage}
        limit={currentCap}
        status={currentCap > 0 && !resolvePayment ? status : undefined}
        percentUsed={percentUsed}
        rightContent={
          canEditUsageLimit ? (
            <UsageLimit
              ref={usageLimitRef}
              currentLimit={currentCap}
              currentUsage={currentUsage}
              canEdit
              minimumLimit={minimumUsageLimit}
              context='organization'
              organizationId={organizationId}
            />
          ) : (
            <span className='text-muted-foreground text-xs tabular-nums'>
              {formatUsd(locale, currentCap, { maximumFractionDigits: resolvePayment ? 2 : 0 })}
            </span>
          )
        }
        progressValue={percentUsed}
      />
      {resolvePayment && (
        <p role='alert' className='text-destructive text-sm'>
          {copy('usageHeader.paymentRequired')}
        </p>
      )}
      {organizationBillingPayload.subscriptionTier?.usageScope === 'individual' &&
        ['owner', 'admin'].includes(viewerRole) &&
        ['owner', 'admin'].includes(organizationBillingPayload.userRole) && (
          <dl aria-label={copy('titles.organizationUsage')} className='space-y-3'>
            {organizationBillingPayload.members.map((actor: MemberUsageData) => (
              <div key={actor.userId} className='flex items-center justify-between gap-3 text-sm'>
                <dt className='min-w-0'>
                  <div className='truncate font-medium'>{actor.userName}</div>
                  <div className='truncate text-muted-foreground text-xs'>{actor.userEmail}</div>
                </dt>
                <dd className='tabular-nums'>{formatUsd(locale, actor.currentUsage)}</dd>
              </div>
            ))}
          </dl>
        )}
    </>
  )
}
