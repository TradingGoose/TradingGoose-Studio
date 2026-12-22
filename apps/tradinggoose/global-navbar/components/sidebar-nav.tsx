'use client'

import { Notebook } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { client, useSession } from '@/lib/auth-client'
import { createLogger } from '@/lib/logs/console/logger'
import { getBillingStatus, getSubscriptionStatus, getUsage } from '@/lib/subscription/helpers'
import { UsageHeader } from '@/global-navbar/settings-modal/components/shared/usage-header'
import { needsPaymentResolution } from '@/global-navbar/settings-modal/components/subscription/payg-ui'
import { useSubscriptionData } from '@/hooks/queries/subscription'
import { Link } from '@/i18n/navigation'
import { type LocaleCode, localizeDocsUrl } from '@/i18n/utils'
import type { NavSection } from '../types'

interface SidebarNavProps {
  navItems: NavSection[]
}

export function SidebarNav({ navItems }: SidebarNavProps) {
  const locale = useLocale() as LocaleCode
  const tNavGroups = useTranslations('workspace.nav.groups')
  const tNav = useTranslations('nav')
  const workspaceItems = navItems.filter((item) => (item.section ?? 'workspace') === 'workspace')
  const adminItems = navItems.filter((item) => item.section === 'admin')
  const moreItems = withDocumentationItem(
    locale,
    tNav('docs'),
    navItems.filter((item) => item.section === 'more')
  )

  return (
    <>
      {renderNavGroup(tNavGroups('workspace'), workspaceItems)}
      {renderNavGroup(tNavGroups('system'), adminItems)}
      {renderNavGroup(tNavGroups('more'), moreItems)}
    </>
  )
}

function withDocumentationItem(locale: LocaleCode, docsLabel: string, items: NavSection[]) {
  const documentationNavItem: NavSection = {
    key: 'docs',
    title: docsLabel,
    url: localizeDocsUrl(locale),
    icon: Notebook,
    section: 'more',
  }

  if (!items.length || items.some((item) => item.url === documentationNavItem.url)) {
    return items
  }

  const integrationsIndex = items.findIndex((item) => item.key === 'integrations')
  if (integrationsIndex === -1) {
    return [...items, documentationNavItem]
  }

  return [
    ...items.slice(0, integrationsIndex + 1),
    documentationNavItem,
    ...items.slice(integrationsIndex + 1),
  ]
}

function renderNavGroup(label: string, items: NavSection[]) {
  if (!items.length) {
    return null
  }

  return (
    <SidebarGroup>
      <SidebarGroupLabel>{label}</SidebarGroupLabel>
      <SidebarMenu>
        {items.map((item) => {
          const isExternal = item.url.startsWith('http')

          return (
            <SidebarMenuItem key={item.title}>
              <SidebarMenuButton
                isActive={item.isActive}
                tooltip={item.title}
                render={
                  <Link
                    href={item.url}
                    target={isExternal ? '_blank' : undefined}
                    rel={isExternal ? 'noopener noreferrer' : undefined}
                  />
                }
              >
                <item.icon />
                <span>{item.title}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )
        })}
      </SidebarMenu>
    </SidebarGroup>
  )
}

interface SidebarUsageIndicatorProps {
  onOpenSubscriptionSettings?: () => void
}

function UsageHeaderSkeleton() {
  return (
    <div className='space-y-2 rounded-md border bg-background p-3 shadow-xs'>
      <div className='flex items-center justify-between'>
        <div className='flex items-center justify-between gap-2'>
          <Skeleton className='h-4 w-10 rounded-full' />
          <Skeleton className='h-4 w-10 rounded-full' />
        </div>
        <div className='flex items-center justify-between gap-1'>
          <Skeleton className='h-3 w-full rounded-full' />
          <Skeleton className='h-3 w-full rounded-full' />
        </div>
      </div>
      <Skeleton className='h-2 w-full rounded' />
    </div>
  )
}

export function SidebarUsageIndicator({ onOpenSubscriptionSettings }: SidebarUsageIndicatorProps) {
  const { state } = useSidebar()
  const userId = useSession().data?.user?.id
  const copy = useTranslations('workspace.userMenu')
  const logger = createLogger('SidebarUsageIndicator')
  const {
    data: subscriptionData,
    isLoading: isSubscriptionLoading,
    isError: isSubscriptionError,
  } = useSubscriptionData()
  const billingPayload = subscriptionData?.data
  const billingEnabled = billingPayload?.billingEnabled ?? true
  const subscription = getSubscriptionStatus(billingPayload)
  const usage = getUsage(billingPayload)
  const billingStatus = getBillingStatus(billingPayload)
  const resolvePayment = needsPaymentResolution(billingStatus === 'blocked', subscription.status)
  const percentUsed = Math.max(0, Math.min(Math.round(usage.percentUsed ?? 0), 100))
  const safeCurrentUsage = Number.isFinite(usage.current) ? Number(usage.current) : 0
  const safeUsageLimit = Number.isFinite(usage.limit) ? Number(usage.limit) : 0
  const seatsText = subscription.seats ? `${subscription.seats} seats` : undefined
  const usageTitle = subscription.tier.displayName
  const shouldShowUsageHeader =
    billingEnabled && (Boolean(subscriptionData) || isSubscriptionLoading || isSubscriptionError)
  const showUsageSkeleton = shouldShowUsageHeader && !subscriptionData

  const handleOpenSubscriptionSettings = () => {
    if (!billingEnabled) return

    if (onOpenSubscriptionSettings) {
      onOpenSubscriptionSettings()
    } else if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('open-settings', { detail: { tab: 'subscription' } }))
    }
  }

  const handleResolvePayment = async () => {
    try {
      if (!userId) return
      const { error } = await client.subscription.billingPortal({
        customerType: 'user',
        referenceId: userId,
        returnUrl: window.location.href,
      })
      if (error) throw new Error(error.message || copy('billingPortalFailed'))
    } catch (error) {
      logger.error('Failed to open billing portal from sidebar usage indicator', { error })
      alert(error instanceof Error ? error.message : copy('billingPortalFailed'))
    }
  }

  if (state === 'collapsed' || !billingEnabled || !shouldShowUsageHeader) return null

  return (
    <div
      role='button'
      tabIndex={0}
      className='w-full'
      onClick={handleOpenSubscriptionSettings}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          handleOpenSubscriptionSettings()
        }
      }}
    >
      {showUsageSkeleton ? (
        <UsageHeaderSkeleton />
      ) : (
        <UsageHeader
          title={usageTitle}
          gradientTitle={!subscription.isFree}
          showBadge={false}
          seatsText={seatsText}
          current={safeCurrentUsage}
          limit={safeUsageLimit}
          onResolvePayment={resolvePayment ? handleResolvePayment : undefined}
          status={resolvePayment ? undefined : billingStatus}
          percentUsed={percentUsed}
          progressValue={percentUsed}
        />
      )}
    </div>
  )
}
