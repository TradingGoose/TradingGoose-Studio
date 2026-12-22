'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Input, Skeleton } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { client, useSession } from '@/lib/auth-client'
import type { PublicBillingTierDisplay } from '@/lib/billing/public-catalog'
import { canEditUsageLimit } from '@/lib/billing/subscriptions/utils'
import { getBillingStatus, getSubscriptionStatus, getUsage } from '@/lib/subscription/helpers'
import { useSubscriptionUpgrade } from '@/lib/subscription/upgrade'
import { cn } from '@/lib/utils'
import {
  type GeneralSettings,
  generalSettingsKeys,
  updateGeneralSetting,
} from '@/hooks/queries/general-settings'
import { usePrivateTierAccessForm } from '@/hooks/queries/private-tier-access'
import { usePublicBillingCatalog } from '@/hooks/queries/public-billing-catalog'
import { useSubscriptionData, useUsageLimitData } from '@/hooks/queries/subscription'
import { useWorkspaceSettings } from '@/hooks/queries/workspace'
import { formatUsd } from '@/i18n/formatters'
import { useGeneralStore } from '@/stores/settings/general/store'
import { UsageHeader } from '../shared/usage-header'
import { PlanCard, UsageLimit, type UsageLimitRef, WorkspaceBillingOwnerEditor } from './components'
import { getPersonalPaygUiState } from './payg-ui'
import {
  getSubscriptionSurfaceState,
  mergeAccessibleBillingTiers,
  type SubscriptionSurfaceState,
} from './subscription-permissions'

const UPGRADE_ERROR_TIMEOUT = 3000

const safeNumber = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

function BillingUsageNotificationsToggle({ userId }: { userId: string | null }) {
  const copy = useTranslations('workspace.settingsModal.subscription')
  const queryClient = useQueryClient()
  const titleId = useId()
  const descriptionId = useId()
  const feedbackId = useId()
  const writeLockRef = useRef(false)
  const enabled = useGeneralStore((state) => state.isBillingUsageNotificationsEnabled)
  const settingsKey = generalSettingsKeys.settings(userId)
  const setEnabled = (value: boolean) => {
    queryClient.setQueryData<GeneralSettings>(settingsKey, (settings) =>
      settings ? { ...settings, billingUsageNotificationsEnabled: value } : settings
    )
    if (queryClient.getQueryCache().find({ queryKey: settingsKey, type: 'active' })) {
      useGeneralStore.setState({ isBillingUsageNotificationsEnabled: value })
    }
  }
  const mutation = useMutation({
    mutationFn: (value: boolean) =>
      updateGeneralSetting(userId!, 'billingUsageNotificationsEnabled', value),
    onMutate: async (value) => {
      await queryClient.cancelQueries({ queryKey: settingsKey })
      const previous =
        queryClient.getQueryData<GeneralSettings>(settingsKey)?.billingUsageNotificationsEnabled ??
        enabled
      setEnabled(value)
      return previous
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsKey }),
    onError: (_error, _value, previous) => {
      if (previous !== undefined) setEnabled(previous)
    },
    onSettled: () => {
      writeLockRef.current = false
    },
  })
  const handleCheckedChange = (value: boolean) => {
    if (!userId || writeLockRef.current || value === enabled) return
    writeLockRef.current = true
    mutation.mutate(value)
  }
  const feedback = mutation.isPending
    ? copy('notifications.pending')
    : mutation.isError
      ? copy('notifications.error')
      : null

  return (
    <div className='mt-4 flex items-start justify-between gap-4'>
      <div className='flex flex-col'>
        <span id={titleId} className='font-medium text-sm'>
          {copy('titles.usageNotifications')}
        </span>
        <span id={descriptionId} className='text-muted-foreground text-xs'>
          {copy('descriptions.usageNotifications')}
        </span>
        {feedback && (
          <span
            id={feedbackId}
            role={mutation.isError ? 'alert' : 'status'}
            aria-atomic='true'
            className={
              mutation.isError ? 'text-destructive text-xs' : 'text-muted-foreground text-xs'
            }
          >
            {feedback}
          </span>
        )}
      </div>
      <Switch
        checked={enabled}
        disabled={!userId || mutation.isPending}
        aria-busy={mutation.isPending || undefined}
        aria-labelledby={titleId}
        aria-describedby={`${descriptionId}${feedback ? ` ${feedbackId}` : ''}`}
        onCheckedChange={handleCheckedChange}
      />
    </div>
  )
}

interface SubscriptionProps {
  onOpenChange: (open: boolean) => void
}

function SubscriptionSkeleton() {
  return (
    <div className='px-6 pt-4 pb-4'>
      <div className='flex flex-col gap-2'>
        <div className='mb-2'>
          <div className='rounded-md border bg-background p-3 shadow-xs'>
            <div className='space-y-2'>
              <div className='flex items-center justify-between'>
                <div className='flex items-center gap-2'>
                  <Skeleton className='h-5 w-16' />
                  <Skeleton className='h-[1.125rem] w-14 rounded-sm' />
                </div>
                <div className='flex items-center gap-1 text-xs tabular-nums'>
                  <Skeleton className='h-4 w-8' />
                  <span className='text-muted-foreground'>/</span>
                  <Skeleton className='h-4 w-8' />
                </div>
              </div>
              <Skeleton className='h-2 w-full rounded' />
            </div>
          </div>
        </div>

        <div className='flex flex-col gap-2'>
          <div className='grid grid-cols-2 gap-2'>
            <div className='flex flex-col rounded-sm border p-4'>
              <div className='mb-4'>
                <Skeleton className='mb-2 h-5 w-8' />
                <div className='flex items-baseline'>
                  <Skeleton className='h-6 w-10' />
                  <Skeleton className='ml-1 h-3 w-12' />
                </div>
              </div>
              <div className='mb-4 flex-1 space-y-2'>
                {[...Array(4)].map((_, i) => (
                  <div key={i} className='flex items-start gap-2'>
                    <Skeleton className='mt-0.5 h-3 w-3 rounded' />
                    <Skeleton className='h-3 w-20' />
                  </div>
                ))}
              </div>
              <Skeleton className='h-9 w-full rounded-sm' />
            </div>

            <div className='flex flex-col rounded-sm border p-4'>
              <div className='mb-4'>
                <Skeleton className='mb-2 h-5 w-10' />
                <div className='flex items-baseline'>
                  <Skeleton className='h-6 w-10' />
                  <Skeleton className='ml-1 h-3 w-12' />
                </div>
              </div>
              <div className='mb-4 flex-1 space-y-2'>
                {[...Array(4)].map((_, i) => (
                  <div key={i} className='flex items-start gap-2'>
                    <Skeleton className='mt-0.5 h-3 w-3 rounded' />
                    <Skeleton className='h-3 w-24' />
                  </div>
                ))}
              </div>
              <Skeleton className='h-9 w-full rounded-sm' />
            </div>
          </div>

          <div className='flex items-center justify-between rounded-sm border p-4'>
            <div>
              <Skeleton className='mb-2 h-5 w-20' />
              <Skeleton className='mb-3 h-3 w-64' />
              <div className='flex items-center gap-4'>
                <div className='flex items-center gap-2'>
                  <Skeleton className='h-3 w-3 rounded' />
                  <Skeleton className='h-3 w-16' />
                </div>
                <div className='h-4 w-px bg-border' />
                <div className='flex items-center gap-2'>
                  <Skeleton className='h-3 w-3 rounded' />
                  <Skeleton className='h-3 w-20' />
                </div>
                <div className='h-4 w-px bg-border' />
                <div className='flex items-center gap-2'>
                  <Skeleton className='h-3 w-3 rounded' />
                  <Skeleton className='h-3 w-20' />
                </div>
              </div>
            </div>
            <Skeleton className='h-9 w-16 rounded-sm' />
          </div>
        </div>
      </div>
    </div>
  )
}

function openContactUrl(url: string | null) {
  if (url) window.open(url, '_blank')
}

export function BillingPlans({
  surface,
  access,
  pending,
  failedTier,
  onPurchase,
  annual = false,
  activatePayg,
  isFree,
}: {
  surface: SubscriptionSurfaceState
  access: ReturnType<typeof usePrivateTierAccessForm>
  pending: boolean
  failedTier?: string | null
  onPurchase: (tier: PublicBillingTierDisplay, annual: boolean) => Promise<void>
  annual?: boolean
  activatePayg?: boolean
  isFree?: boolean
}) {
  const copy = useTranslations('workspace.settingsModal.subscription')
  const locale = useLocale()
  const { accessCode, errorCode, mutation, onChange, onSubmit } = access
  const { currentTier, visiblePlanTiers, isOrganizationPlan } = surface
  const id = isOrganizationPlan
    ? 'organization-private-tier-access-code'
    : 'private-tier-access-code'
  const changeAction = isOrganizationPlan && !currentTier ? 'actions.upgradeTo' : 'actions.changeTo'

  return (
    <>
      <div className='space-y-2 rounded-sm border p-3'>
        <label htmlFor={id} className='font-medium text-sm'>
          {copy('privateAccess.label')}
        </label>
        <form className='flex gap-2' onSubmit={onSubmit}>
          <Input
            id={id}
            className='min-w-0 flex-1'
            value={accessCode}
            placeholder={copy('privateAccess.placeholder')}
            autoComplete='off'
            onChange={(event) => onChange(event.target.value)}
          />
          <Button type='submit' disabled={!accessCode.trim() || mutation.isPending}>
            {copy('privateAccess.validate')}
          </Button>
        </form>
        {errorCode ? (
          <p role='alert' className='text-destructive text-xs'>
            {copy(`privateAccess.errors.${errorCode}`)}
          </p>
        ) : mutation.isSuccess ? (
          <p role='status' className='text-muted-foreground text-xs'>
            {copy('privateAccess.success')}
          </p>
        ) : null}
      </div>
      {visiblePlanTiers.length > 0 && (
        <div
          className={cn(
            'grid grid-cols-1 gap-2',
            visiblePlanTiers.length > 1 && (isOrganizationPlan ? 'sm:grid-cols-2' : 'grid-cols-2')
          )}
        >
          {visiblePlanTiers.map((tier) => {
            const current = tier.id === currentTier?.id
            const canActivate = current && activatePayg
            const yearly = tier.yearlyPriceUsd !== null && (annual || tier.monthlyPriceUsd === null)
            const price = yearly ? tier.yearlyPriceUsd : tier.monthlyPriceUsd
            return (
              <PlanCard
                key={tier.id}
                name={tier.displayName}
                price={formatUsd(locale, price ?? 0)}
                priceSubtext={
                  price === null
                    ? undefined
                    : isOrganizationPlan
                      ? copy(yearly ? 'periods.yearlyPerMember' : 'periods.monthlyPerMember')
                      : copy(yearly ? 'periods.yearly' : 'periods.monthly')
                }
                features={tier.pricingFeatures}
                buttonText={
                  canActivate
                    ? copy('badges.activatePayg')
                    : current
                      ? copy('titles.current')
                      : isFree
                        ? copy('titles.upgrade')
                        : copy(changeAction, { name: tier.displayName })
                }
                onButtonClick={() => onPurchase(tier, yearly)}
                buttonDisabled={pending}
                isCurrent={current && !canActivate}
                isError={failedTier === tier.id}
              />
            )
          })}
        </div>
      )}
    </>
  )
}

export function Subscription({ onOpenChange }: SubscriptionProps) {
  const copy = useTranslations('workspace.settingsModal.subscription')
  const locale = useLocale()
  const userId = useSession().data?.user?.id ?? null
  const { workspaceId = '' } = useParams<{ workspaceId?: string }>()
  const settings = useWorkspaceSettings(workspaceId)
  const { handleUpgrade } = useSubscriptionUpgrade()
  const {
    data: subscriptionData,
    isLoading: isSubscriptionLoading,
    isError: isSubscriptionError,
  } = useSubscriptionData()
  const { data: usageLimitResponse, isLoading: isUsageLimitLoading } = useUsageLimitData()
  const { data: publicBillingCatalog, isLoading: isCatalogLoading } = usePublicBillingCatalog()
  const access = usePrivateTierAccessForm()

  const [upgradeError, setUpgradeError] = useState<string | null>(null)
  const [isPrimaryActionPending, setIsPrimaryActionPending] = useState(false)
  const usageLimitRef = useRef<UsageLimitRef | null>(null)

  const availableTiers = mergeAccessibleBillingTiers(
    publicBillingCatalog?.publicTiers,
    access.query.data?.privateTiers
  ).filter((tier) => tier.ownerType === 'user')
  const billingPayload = subscriptionData?.data
  const subscription = getSubscriptionStatus(billingPayload)
  const usage = getUsage(billingPayload)
  const billingStatus = getBillingStatus(billingPayload)

  const defaultMinimumLimit = safeNumber(subscription.tier.monthlyPriceUsd)
  const usageLimitPayload = usageLimitResponse?.data
  const usageLimitInfo = {
    currentLimit: usageLimitPayload?.currentLimit ?? usage.limit,
    minimumLimit: usageLimitPayload?.minimumLimit ?? defaultMinimumLimit,
  }

  useEffect(() => {
    if (upgradeError) {
      const timer = setTimeout(() => {
        setUpgradeError(null)
      }, UPGRADE_ERROR_TIMEOUT)
      return () => clearTimeout(timer)
    }
  }, [upgradeError])

  const surfaceState = getSubscriptionSurfaceState({
    subscription: {
      isFree: subscription.isFree,
      isPaid: subscription.isPaid,
      tier: subscription.tier,
    },
    userRole: {
      isOrganizationOwner: false,
    },
    publicTiers: availableTiers,
    enterprisePlaceholder: publicBillingCatalog?.enterprisePlaceholder ?? null,
  })

  const percentUsedClamped = Math.max(0, Math.min(Math.round(usage.percentUsed ?? 0), 100))
  const hasStripeSubscription = Boolean(billingPayload?.stripeSubscriptionId)
  const personalPaygUiState = getPersonalPaygUiState({
    billingBlocked: billingStatus === 'blocked',
    hasStripeSubscription,
    hasStripeMonthlyPriceId: Boolean(subscription.tier.hasStripeMonthlyPriceId),
    subscriptionStatus: billingPayload?.status ?? null,
    canEditUsageLimit: canEditUsageLimit(billingPayload),
    tierCanEditUsageLimit: surfaceState.canEditUsageLimit,
  })
  const showBadge = personalPaygUiState.showBadge
  const showUsageLimitControl =
    personalPaygUiState.showUsageLimitControl && surfaceState.canEditUsageLimit
  const showManageSubscriptionRow = subscription.isPaid || hasStripeSubscription
  const badgeText = copy(
    (
      {
        resolve_payment: 'usageHeader.resolvePayment',
        activate_payg: 'badges.activatePayg',
        increase_limit: 'badges.increaseLimit',
        manage_billing: 'badges.manageBilling',
      } as const
    )[personalPaygUiState.primaryAction]
  )
  const enterpriseContactUrl =
    surfaceState.enterprisePlaceholder?.contactUrl ??
    publicBillingCatalog?.enterpriseContactUrl ??
    null
  const selectedPeriodEnd = billingPayload?.periodEnd
  const selectedCancelAtPeriodEnd = Boolean(billingPayload?.cancelAtPeriodEnd)
  const handleUpgradeWithErrorHandling = useCallback(
    async (tier: PublicBillingTierDisplay) => {
      setIsPrimaryActionPending(true)
      try {
        await handleUpgrade(tier)
      } catch (error) {
        setUpgradeError(tier.id)
        alert(error instanceof Error ? error.message : copy('errors.unknown'))
      } finally {
        setIsPrimaryActionPending(false)
      }
    },
    [copy, handleUpgrade]
  )

  const handleOpenBillingPortal = async () => {
    if (!userId) return
    try {
      const { error } = await client.subscription.billingPortal({
        customerType: 'user',
        referenceId: userId,
        returnUrl: window.location.href,
      })
      if (error) alert(error.message || copy('errors.openBillingPortal'))
    } catch (error) {
      alert(error instanceof Error ? error.message : copy('errors.openBillingPortal'))
    }
  }

  const handleBadgeClick = () => {
    if (isPrimaryActionPending) return
    switch (personalPaygUiState.primaryAction) {
      case 'activate_payg':
        if (surfaceState.currentTier) void handleUpgradeWithErrorHandling(surfaceState.currentTier)
        return
      case 'increase_limit':
        usageLimitRef.current?.startEdit()
        return
      default:
        handleOpenBillingPortal()
    }
  }

  const workspace = settings.data?.settings?.workspace
  const owner = workspace?.billingOwner
  const ownerEditor =
    userId &&
    workspaceId &&
    !settings.isPlaceholderData &&
    workspace?.id === workspaceId &&
    workspace.permissions === 'admin' &&
    (!isSubscriptionError || owner?.type === 'organization' || owner?.userId !== userId) ? (
      <WorkspaceBillingOwnerEditor
        isLoading={settings.isLoading}
        workspaceSettings={settings.data}
      />
    ) : null
  const isLoading = isSubscriptionError
    ? workspaceId && (settings.isLoading || settings.isPlaceholderData)
    : isSubscriptionLoading || isUsageLimitLoading || isCatalogLoading || access.query.isLoading
  const shouldClose = !isLoading && isSubscriptionError && !ownerEditor

  useEffect(() => {
    if (shouldClose) onOpenChange(false)
  }, [onOpenChange, shouldClose])

  if (isLoading) {
    return <SubscriptionSkeleton />
  }

  if (isSubscriptionError) return ownerEditor && <div className='px-6 py-4'>{ownerEditor}</div>

  return (
    <div className='px-6 pt-4 pb-4'>
      <div className='flex flex-col gap-2'>
        <div className='mb-2'>
          <UsageHeader
            title={billingPayload?.tier?.displayName ?? copy('titles.billingTier')}
            gradientTitle={!subscription.isFree}
            showBadge={showBadge}
            badgeText={badgeText}
            onBadgeClick={handleBadgeClick}
            current={safeNumber(usage.current)}
            limit={safeNumber(usage.limit)}
            status={
              personalPaygUiState.primaryAction === 'resolve_payment' ? undefined : billingStatus
            }
            percentUsed={percentUsedClamped}
            rightContent={
              showUsageLimitControl ? (
                <UsageLimit
                  ref={usageLimitRef}
                  currentLimit={usageLimitInfo.currentLimit}
                  currentUsage={safeNumber(usage.current)}
                  canEdit={surfaceState.canEditUsageLimit}
                  minimumLimit={usageLimitInfo.minimumLimit}
                  context='user'
                />
              ) : undefined
            }
            progressValue={percentUsedClamped}
          />
        </div>

        <BillingPlans
          surface={surfaceState}
          access={access}
          pending={isPrimaryActionPending}
          failedTier={upgradeError}
          onPurchase={handleUpgradeWithErrorHandling}
          activatePayg={personalPaygUiState.primaryAction === 'activate_payg'}
          isFree={subscription.isFree}
        />

        {surfaceState.showEnterprisePlaceholder && surfaceState.enterprisePlaceholder && (
          <PlanCard
            name={surfaceState.enterprisePlaceholder.displayName}
            price={copy('titles.custom')}
            priceSubtext={
              surfaceState.visiblePlanTiers.length !== 1
                ? surfaceState.enterprisePlaceholder.description
                : undefined
            }
            features={surfaceState.enterprisePlaceholder.pricingFeatures}
            buttonText={copy('actions.contact')}
            onButtonClick={() => openContactUrl(enterpriseContactUrl)}
            layout={surfaceState.visiblePlanTiers.length === 1 ? 'vertical' : 'horizontal'}
          />
        )}

        {showManageSubscriptionRow && selectedPeriodEnd && (
          <div className='mt-4 flex items-center justify-between'>
            <span className='font-medium text-sm'>{copy('titles.nextBillingDate')}</span>
            <span className='text-muted-foreground text-sm'>
              {new Date(selectedPeriodEnd).toLocaleDateString(locale)}
            </span>
          </div>
        )}

        {showManageSubscriptionRow && (
          <BillingUsageNotificationsToggle key={userId} userId={userId} />
        )}

        {ownerEditor}

        {showManageSubscriptionRow && (
          <div className='mt-2'>
            <div className='flex items-center justify-between'>
              <div>
                <span className='font-medium text-sm'>
                  {selectedCancelAtPeriodEnd ? copy('titles.restore') : copy('titles.manage')}
                </span>
                <p className='mt-1 text-muted-foreground text-xs'>{copy('descriptions.manage')}</p>
              </div>
              <Button
                variant='outline'
                className='h-8 rounded-sm font-medium text-xs'
                onClick={handleOpenBillingPortal}
              >
                {copy('actions.manage')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
