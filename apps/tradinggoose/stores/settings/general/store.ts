import { devtools, persist } from 'zustand/middleware'
import { createWithEqualityFn as create } from 'zustand/traditional'
import { createLogger } from '@/lib/logs/console/logger'
import { syncThemeToNextThemes } from '@/lib/theme-sync'
import type { General, GeneralStore } from '@/stores/settings/general/types'

const logger = createLogger('GeneralStore')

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
      (set, get) => {
        const store: General = {
          theme: 'system',
          telemetryEnabled: true,
          telemetryUserId: null,
          isLoading: false,
          error: null,
          isThemeLoading: false,
          pendingTelemetryUserIds: [],
          isBillingUsageNotificationsEnabled: true,
        }

        return {
          ...store,
          setSettings: (settings) => {
            if (settings.theme) {
              syncThemeToNextThemes(settings.theme)
            }

            set((state) => ({
              ...state,
              ...settings,
              isLoading: false,
              error: null,
            }))
          },
          setTheme: async (theme) => {
            if (get().isThemeLoading) return

            const originalTheme = get().theme
            set({ theme, isThemeLoading: true })
            syncThemeToNextThemes(theme)

            try {
              await get().updateSetting('theme', theme)
              set({ isThemeLoading: false })
            } catch (error) {
              set({ theme: originalTheme, isThemeLoading: false })
              syncThemeToNextThemes(originalTheme)
              logger.error('Failed to sync theme to database:', error)
              throw error
            }
          },
          updateSetting: async (key, value) => {
            try {
              const response = await fetch('/api/users/me/settings', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ [key]: value }),
              })

              if (!response.ok) {
                throw new Error(`Failed to update setting: ${key}`)
              }

              set({ error: null })
            } catch (error) {
              logger.error(`Error updating setting ${key}:`, error)
              set({ error: error instanceof Error ? error.message : 'Unknown error' })
              throw error
            }
          },
        }
      },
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
