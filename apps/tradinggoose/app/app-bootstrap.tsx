'use client'

import { useEffect } from 'react'
import { useLocale } from 'next-intl'
import { useSession } from '@/lib/auth-client'
import { useGeneralSettings } from '@/hooks/queries/general-settings'
import { replaceLocaleDocument, usePathname } from '@/i18n/navigation'
import { retryFailedModelCatalog, useModelRegistry } from '@/stores/model-registry'
import { useGeneralStore } from '@/stores/settings/general/store'

const USER_LOCALE_OWNED_ROUTE_PREFIXES = ['/workspace', '/admin', '/chat'] as const
const PROVIDER_BOOTSTRAP_DELAY_MS = 1000

const isUserLocaleOwnedRoute = (pathname: string) =>
  USER_LOCALE_OWNED_ROUTE_PREFIXES.some(
    (route) => pathname === route || pathname.startsWith(`${route}/`)
  )

export function AppBootstrap() {
  const pathname = usePathname() ?? '/'
  const locale = useLocale()
  const { data: session, isPending } = useSession()
  const userId = session?.user?.id ?? null
  const appUserId = isUserLocaleOwnedRoute(pathname) ? userId : null
  const settingsQuery = useGeneralSettings({ enabled: !isPending, userId })
  const preferredLocale = settingsQuery.data?.preferredLocale

  useEffect(() => {
    useGeneralStore.setState({
      isLoading: isPending || (Boolean(userId) && settingsQuery.isPending),
    })
  }, [isPending, settingsQuery.isPending, userId])

  useEffect(() => {
    if (appUserId && preferredLocale && preferredLocale !== locale) {
      replaceLocaleDocument(preferredLocale, `${pathname}${window.location.search}`)
    }
  }, [appUserId, locale, pathname, preferredLocale])

  useEffect(() => {
    if (!appUserId) {
      return
    }

    const timeoutId = window.setTimeout(() => {
      void useModelRegistry.getState().load()
    }, PROVIDER_BOOTSTRAP_DELAY_MS)
    window.addEventListener('online', retryFailedModelCatalog)

    return () => {
      window.clearTimeout(timeoutId)
      window.removeEventListener('online', retryFailedModelCatalog)
    }
  }, [appUserId])

  return null
}
