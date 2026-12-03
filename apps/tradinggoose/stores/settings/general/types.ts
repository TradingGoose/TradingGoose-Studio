export interface General {
  theme: 'system' | 'light' | 'dark'
  telemetryEnabled: boolean
  telemetryUserId: string | null
  isLoading: boolean
  error: string | null
  isThemeLoading: boolean
  pendingTelemetryUserIds: readonly string[]
  isBillingUsageNotificationsEnabled: boolean
}

export interface GeneralActions {
  setSettings: (settings: Partial<General>) => void
  setTheme: (theme: 'system' | 'light' | 'dark') => Promise<void>
  updateSetting: <K extends keyof UserSettings>(key: K, value: UserSettings[K]) => Promise<void>
}

export type GeneralStore = General & GeneralActions

export type UserSettings = {
  theme: 'system' | 'light' | 'dark'
  preferredLocale: 'en' | 'es' | 'zh'
  telemetryEnabled: boolean
}
