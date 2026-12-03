export interface General {
  theme: 'system' | 'light' | 'dark'
  telemetryEnabled: boolean
  telemetryUserId: string | null
  isLoading: boolean
  pendingThemes: ReadonlyMap<string, General['theme']>
  pendingTelemetryUserIds: readonly string[]
  isBillingUsageNotificationsEnabled: boolean
}

export interface GeneralStore extends General {
  setSettings: (settings: Partial<General>) => void
}
