import { useLayoutEffect } from 'react'
import { type QueryClient, skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { createLogger } from '@/lib/logs/console/logger'
import { defaultLocale, isLocaleCode, type LocaleCode } from '@/i18n/utils'
import { useGeneralStore } from '@/stores/settings/general/store'
import type { General } from '@/stores/settings/general/types'

const logger = createLogger('GeneralSettings')

export const generalSettingsKeys = {
  all: ['generalSettings'] as const,
  settings: (userId: string | null) => [...generalSettingsKeys.all, 'settings', userId] as const,
}

export interface GeneralSettings {
  theme: General['theme']
  preferredLocale: LocaleCode
  telemetryEnabled: boolean
  billingUsageNotificationsEnabled: boolean
}

function settingsUrl(userId: string) {
  return `/api/users/me/settings?userId=${encodeURIComponent(userId)}`
}

async function fetchGeneralSettings(userId: string, signal: AbortSignal): Promise<GeneralSettings> {
  const response = await fetch(settingsUrl(userId), { signal })

  if (!response.ok) {
    throw new Error('Failed to fetch general settings')
  }

  const { data } = await response.json()

  return {
    theme: data.theme || 'system',
    preferredLocale: isLocaleCode(data.preferredLocale) ? data.preferredLocale : defaultLocale,
    telemetryEnabled: data.telemetryEnabled === true,
    billingUsageNotificationsEnabled: data.billingUsageNotificationsEnabled ?? true,
  }
}

export async function updateGeneralSetting<K extends keyof GeneralSettings>(
  userId: string,
  key: K,
  value: GeneralSettings[K]
) {
  try {
    const response = await fetch(settingsUrl(userId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [key]: value }),
    })
    if (!response.ok) throw new Error(`Failed to update setting: ${key}`)
  } catch (error) {
    logger.error(`Error updating setting ${key}:`, error)
    throw error
  }
}

async function cacheSavedSettings(
  queryClient: QueryClient,
  userId: string,
  patch: Partial<GeneralSettings>
) {
  const queryKey = generalSettingsKeys.settings(userId)
  await queryClient.cancelQueries({ queryKey, exact: true })
  const settings = queryClient.setQueryData<GeneralSettings>(queryKey, (current) =>
    current ? { ...current, ...patch } : current
  )
  if (!settings) await queryClient.invalidateQueries({ queryKey, exact: true })
}

export async function setAccountTheme(
  queryClient: QueryClient,
  userId: string,
  theme: GeneralSettings['theme']
) {
  const state = useGeneralStore.getState()
  if (state.pendingThemes.has(userId)) return

  try {
    state.setSettings({ theme, pendingThemes: new Map(state.pendingThemes).set(userId, theme) })
    await updateGeneralSetting(userId, 'theme', theme)
    await cacheSavedSettings(queryClient, userId, { theme })
  } catch (error) {
    const observedQuery = queryClient.getQueryCache().find<GeneralSettings>({
      queryKey: generalSettingsKeys.all,
      exact: false,
      predicate: (query) => query.getObserversCount() > 0,
    })
    if (!observedQuery || observedQuery.queryKey.at(-1) === userId) {
      state.setSettings({ theme: observedQuery?.state.data?.theme ?? state.theme })
    }
    throw error
  } finally {
    useGeneralStore.setState((current) => {
      const pendingThemes = new Map(current.pendingThemes)
      pendingThemes.delete(userId)
      return { pendingThemes }
    })
  }
}

export async function setTelemetryEnabled(
  queryClient: QueryClient,
  userId: string,
  telemetryEnabled: boolean
) {
  const state = useGeneralStore.getState()
  if (state.telemetryUserId !== userId || state.pendingTelemetryUserIds.includes(userId))
    return false

  useGeneralStore.setState({
    telemetryEnabled: false,
    pendingTelemetryUserIds: [...state.pendingTelemetryUserIds, userId],
  })
  let savedValue: boolean | undefined
  try {
    await updateGeneralSetting(userId, 'telemetryEnabled', telemetryEnabled)
    savedValue = telemetryEnabled
    await cacheSavedSettings(queryClient, userId, { telemetryEnabled })
    return useGeneralStore.getState().telemetryUserId === userId
  } catch {
    return false
  } finally {
    useGeneralStore.setState((current) => ({
      pendingTelemetryUserIds: current.pendingTelemetryUserIds.filter((id) => id !== userId),
      ...(current.telemetryUserId === userId && {
        telemetryEnabled:
          savedValue ??
          queryClient.getQueryData<GeneralSettings>(generalSettingsKeys.settings(userId))
            ?.telemetryEnabled ??
          state.telemetryEnabled,
      }),
    }))
  }
}

export function useGeneralSettings({
  enabled = true,
  userId,
}: {
  enabled?: boolean
  userId: string | null
}) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: generalSettingsKeys.settings(userId),
    queryFn: userId ? ({ signal }) => fetchGeneralSettings(userId, signal) : skipToken,
    enabled,
    staleTime: 60 * 60 * 1000,
  })

  useLayoutEffect(() => {
    const settings = enabled && userId && query.data
    if (!settings || useGeneralStore.getState().telemetryUserId !== userId) {
      useGeneralStore.setState({ telemetryUserId: null })
    }
    if (!settings || settings !== queryClient.getQueryData(generalSettingsKeys.settings(userId)))
      return
    const state = useGeneralStore.getState()
    state.setSettings({
      theme: state.pendingThemes.get(userId) ?? settings.theme,
      telemetryEnabled:
        settings.telemetryEnabled && !state.pendingTelemetryUserIds.includes(userId),
      isBillingUsageNotificationsEnabled: settings.billingUsageNotificationsEnabled,
      telemetryUserId: userId,
    })
  }, [enabled, queryClient, query.data, query.dataUpdatedAt, userId])

  return query
}
