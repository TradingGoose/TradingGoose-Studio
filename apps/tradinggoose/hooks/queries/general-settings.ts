import { useLayoutEffect } from 'react'
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { defaultLocale, isLocaleCode, type LocaleCode } from '@/i18n/utils'
import { useGeneralStore } from '@/stores/settings/general/store'

export const generalSettingsKeys = {
  all: ['generalSettings'] as const,
  settings: (userId: string | null) => [...generalSettingsKeys.all, 'settings', userId] as const,
}

export interface GeneralSettings {
  theme: 'light' | 'dark' | 'system'
  preferredLocale: LocaleCode
  telemetryEnabled: boolean
  billingUsageNotificationsEnabled: boolean
}

export async function fetchGeneralSettings({
  signal,
}: {
  signal: AbortSignal
}): Promise<GeneralSettings> {
  const response = await fetch('/api/users/me/settings', { signal })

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

export async function setTelemetryEnabled(
  queryClient: QueryClient,
  userId: string,
  telemetryEnabled: boolean
) {
  const state = useGeneralStore.getState()
  if (state.telemetryUserId !== userId || state.isTelemetryLoading) return false

  useGeneralStore.setState({ telemetryEnabled: false, isTelemetryLoading: true })
  try {
    await state.updateSetting('telemetryEnabled', telemetryEnabled)
  } catch {
    if (useGeneralStore.getState().telemetryUserId === userId) {
      useGeneralStore.setState({
        telemetryEnabled: state.telemetryEnabled,
        isTelemetryLoading: false,
      })
    }
    return false
  }

  const queryKey = generalSettingsKeys.settings(userId)
  await queryClient.cancelQueries({ queryKey, exact: true })
  queryClient.setQueryData<GeneralSettings>(queryKey, (settings) =>
    settings ? { ...settings, telemetryEnabled } : settings
  )
  if (useGeneralStore.getState().telemetryUserId !== userId) return false
  useGeneralStore.setState({ telemetryEnabled, isTelemetryLoading: false })
  return true
}

export async function patchBillingUsageNotifications(value: boolean): Promise<void> {
  const response = await fetch('/api/users/me/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ billingUsageNotificationsEnabled: value }),
  })

  if (!response.ok) {
    throw new Error('Failed to update billing usage notifications')
  }
}

export function getGeneralSettingsResponsePatch(
  settings: GeneralSettings,
  mutations: { isThemeLoading: boolean; isTelemetryLoading: boolean }
) {
  return {
    ...(!mutations.isThemeLoading ? { theme: settings.theme } : {}),
    ...(!mutations.isTelemetryLoading ? { telemetryEnabled: settings.telemetryEnabled } : {}),
    isBillingUsageNotificationsEnabled: settings.billingUsageNotificationsEnabled,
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
    queryFn: fetchGeneralSettings,
    enabled: enabled && Boolean(userId),
    staleTime: 60 * 60 * 1000,
  })

  useLayoutEffect(() => {
    const settings = enabled && userId && query.data
    if (!settings || useGeneralStore.getState().telemetryUserId !== userId) {
      useGeneralStore.setState({ telemetryUserId: null, isTelemetryLoading: false })
    }
    if (!settings || settings !== queryClient.getQueryData(generalSettingsKeys.settings(userId)))
      return
    const state = useGeneralStore.getState()
    state.setSettings({
      ...getGeneralSettingsResponsePatch(settings, state),
      telemetryUserId: userId,
    })
  }, [enabled, queryClient, query.data, query.dataUpdatedAt, userId])

  return query
}
