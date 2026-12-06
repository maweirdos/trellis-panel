/** Canonical application theme modes, preferences, and dark-scheme helpers. */

export const RESOLVED_THEME_MODES = ['light', 'dark', 'midnight'] as const
export type ResolvedThemeMode = (typeof RESOLVED_THEME_MODES)[number]

export const THEME_PREFERENCES = ['light', 'dark', 'midnight', 'system'] as const
export type ThemePreference = (typeof THEME_PREFERENCES)[number]

export type ThemeColorScheme = 'light' | 'dark'

export function isResolvedThemeMode(value: unknown): value is ResolvedThemeMode {
  return value === 'light' || value === 'dark' || value === 'midnight'
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return isResolvedThemeMode(value) || value === 'system'
}

export function normalizeResolvedThemeMode(value: unknown, fallback: ResolvedThemeMode = 'dark'): ResolvedThemeMode {
  return isResolvedThemeMode(value) ? value : fallback
}

export function normalizeThemePreference(value: unknown, fallback: ThemePreference = 'dark'): ThemePreference {
  return isThemePreference(value) ? value : fallback
}

export function isDarkTheme(theme: ResolvedThemeMode): boolean {
  return theme !== 'light'
}

export function themeColorScheme(theme: ResolvedThemeMode): ThemeColorScheme {
  return theme === 'light' ? 'light' : 'dark'
}

export function resolveThemePreference(preference: ThemePreference, systemDark: boolean): ResolvedThemeMode {
  if (preference === 'system') return systemDark ? 'dark' : 'light'
  return preference
}

export function nextQuickToggleTheme(current: ResolvedThemeMode): ResolvedThemeMode {
  if (current === 'light') return 'dark'
  if (current === 'dark') return 'midnight'
  return 'light'
}

export function themeLabel(theme: ThemePreference): string {
  if (theme === 'light') return '浅色'
  if (theme === 'midnight') return '曜夜'
  if (theme === 'system') return '跟随系统'
  return '深色'
}
