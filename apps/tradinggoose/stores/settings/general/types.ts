export interface General {
  theme: 'system' | 'light' | 'dark'
  telemetryEnabled: boolean
  telemetryUserId: string | null
  isLoading: boolean
  error: string | null
  pendingThemes: ReadonlyMap<string, General['theme']>
  pendingTelemetryUserIds: readonly string[]
  isBillingUsageNotificationsEnabled: boolean
}

export interface GeneralActions {
  setSettings: (settings: Partial<General>) => void
  updateSetting: <K extends keyof UserSettings>(key: K, value: UserSettings[K]) => Promise<void>
}

export type GeneralStore = General & GeneralActions

export type UserSettings = {
  theme: 'system' | 'light' | 'dark'
  preferredLocale: 'en' | 'es' | 'zh'
  telemetryEnabled: boolean
}
