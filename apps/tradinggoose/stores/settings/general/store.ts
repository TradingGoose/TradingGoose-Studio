import { devtools, persist } from 'zustand/middleware'
import { createWithEqualityFn as create } from 'zustand/traditional'
import { syncThemeToNextThemes } from '@/lib/theme-sync'
import type { General, GeneralStore } from '@/stores/settings/general/types'

function persistedPreferences({
  theme,
  telemetryEnabled,
  isBillingUsageNotificationsEnabled,
}: GeneralStore) {
  return { theme, telemetryEnabled, isBillingUsageNotificationsEnabled }
}

export const useGeneralStore = create<GeneralStore>()(
  devtools(
    persist(
      (set) => ({
        theme: 'system',
        telemetryEnabled: true,
        telemetryUserId: null,
        isLoading: false,
        pendingThemes: new Map(),
        pendingTelemetryUserIds: [],
        isBillingUsageNotificationsEnabled: true,
        setSettings: (settings) => {
          if (settings.theme) syncThemeToNextThemes(settings.theme)
          set(settings)
        },
      }),
      {
        name: 'general-settings',
        partialize: persistedPreferences,
        merge: (saved, current) => ({
          ...current,
          ...persistedPreferences({ ...current, ...(saved as Partial<General>) }),
        }),
      }
    ),
    { name: 'general-store' }
  )
)
