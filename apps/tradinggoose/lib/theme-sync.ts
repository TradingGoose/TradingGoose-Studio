import type { General } from '@/stores/settings/general/types'

/**
 * Updates the theme in next-themes by dispatching a storage event
 * This works by updating localStorage and notifying next-themes of the change
 */
export function syncThemeToNextThemes(theme: General['theme']) {
  if (typeof window === 'undefined') return

  // Update localStorage
  localStorage.setItem('system-theme', theme)

  // Dispatch storage event to notify next-themes
  window.dispatchEvent(
    new StorageEvent('storage', {
      key: 'system-theme',
      newValue: theme,
      oldValue: localStorage.getItem('system-theme'),
      storageArea: localStorage,
      url: window.location.href,
    })
  )

  // Also update the HTML class immediately for instant feedback
  const root = document.documentElement
  const systemTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  const actualTheme = theme === 'system' ? systemTheme : theme

  // Remove existing theme classes
  root.classList.remove('light', 'dark')
  // Add new theme class
  root.classList.add(actualTheme)
}
