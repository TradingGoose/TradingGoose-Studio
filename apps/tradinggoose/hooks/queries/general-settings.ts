import { useLayoutEffect } from 'react'
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { defaultLocale, isLocaleCode, type LocaleCode } from '@/i18n/utils'
import { useGeneralStore } from '@/stores/settings/general/store'
import type { General } from '@/stores/settings/general/types'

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
  theme: General['theme']
) {
  const state = useGeneralStore.getState()
  if (state.pendingThemes.has(userId)) return

  try {
    state.setSettings({ theme, pendingThemes: new Map(state.pendingThemes).set(userId, theme) })
    await state.updateSetting('theme', theme)
    await cacheSavedSettings(queryClient, userId, { theme })
  } catch (error) {
    const activeQuery = queryClient.getQueryCache().find<GeneralSettings>({
      queryKey: generalSettingsKeys.settings(userId),
      type: 'active',
    })
    if (activeQuery) {
      state.setSettings({ theme: activeQuery.state.data?.theme ?? state.theme })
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
  let savedValue = state.telemetryEnabled
  try {
    await state.updateSetting('telemetryEnabled', telemetryEnabled)
    savedValue = telemetryEnabled
    await cacheSavedSettings(queryClient, userId, { telemetryEnabled })
    return useGeneralStore.getState().telemetryUserId === userId
  } catch {
    return false
  } finally {
    useGeneralStore.setState((current) => ({
      pendingTelemetryUserIds: current.pendingTelemetryUserIds.filter((id) => id !== userId),
      ...(current.telemetryUserId === userId && { telemetryEnabled: savedValue }),
    }))
  }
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
  userId: string,
  mutations: Pick<General, 'pendingThemes' | 'pendingTelemetryUserIds'>
) {
  return {
    theme: mutations.pendingThemes.get(userId) ?? settings.theme,
    telemetryEnabled:
      settings.telemetryEnabled && !mutations.pendingTelemetryUserIds.includes(userId),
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
      useGeneralStore.setState({ telemetryUserId: null })
    }
    if (!settings || settings !== queryClient.getQueryData(generalSettingsKeys.settings(userId)))
      return
    const state = useGeneralStore.getState()
    state.setSettings({
      ...getGeneralSettingsResponsePatch(settings, userId, state),
      telemetryUserId: userId,
      isLoading: false,
      error: null,
    })
  }, [enabled, queryClient, query.data, query.dataUpdatedAt, userId])

  return query
}
