/** Application appearance, shared by Settings and every renderer window. */
import type { BootstrapApi } from '@shared/bootstrap'
import { normalizeThemePreference, type ThemePreference } from '@shared/theme'

export const UI_PREFERENCES_KEY = 'crux.my.ui'

export const DEFAULT_SIDEBAR_WIDTH = 272
export const MIN_SIDEBAR_WIDTH = 220
export const MAX_SIDEBAR_WIDTH = 400

export function sidebarWidthForDensity(density?: UiFontSize): number {
  return UI_DENSITY_OPTIONS.find(option => option.value === density)?.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH
}

export function normalizeSidebarWidth(value: unknown, density?: UiFontSize): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, value)))
    : sidebarWidthForDensity(density)
}

export type UiFontSize = 'small' | 'standard' | 'large'
export type UiFontFamily = 'default' | 'system' | 'brand'
export type CodeFontFamily = 'default' | 'cascadia' | 'consolas'
export type CodeFontSize = 'small' | 'standard' | 'large'

export function normalizeUiFontFamily(value: unknown): UiFontFamily {
  return value === 'system' || value === 'brand' ? value : 'default'
}

let brandCjkFontRequested = false

/**
 * 仅在用户显式选择 `data-my-font='brand'` 时于运行时按需注入思源黑体可变字体，
 * 默认模式零 CSS 声明、零首屏解码与零 GPU 字形图集开销。
 */
export function ensureBrandCjkFontLoaded(): void {
  if (brandCjkFontRequested || typeof document === 'undefined' || typeof FontFace !== 'function' || !document.fonts) return
  brandCjkFontRequested = true
  void import('../assets/fonts/SourceHanSansSC-VF.common.woff2?url')
    .then(async ({ default: commonUrl }) => {
      const face = new FontFace('Source Han Sans SC', `url("${commonUrl}") format("woff2")`, {
        style: 'normal',
        weight: '250 900',
        display: 'swap'
      })
      const loaded = await face.load()
      document.fonts.add(loaded)
    })
    .catch(() => {
      // 字体按需加载失败时静默回退到系统共享 CJK 字体，不阻断渲染
      brandCjkFontRequested = false
    })
}

export function normalizeCodeFontFamily(value: unknown): CodeFontFamily {
  return value === 'cascadia' || value === 'consolas' ? value : 'default'
}

export function normalizeCodeFontSize(value: unknown): CodeFontSize {
  return value === 'small' || value === 'large' ? value : 'standard'
}

export const UI_DENSITY_OPTIONS: ReadonlyArray<{ value: UiFontSize; label: string; description: string; sidebarWidth: number }> = [
  { value: 'small', label: '紧凑', description: '较小的字号、间距和控件', sidebarWidth: 256 },
  { value: 'standard', label: '标准', description: '适中的字号、间距和控件', sidebarWidth: DEFAULT_SIDEBAR_WIDTH },
  { value: 'large', label: '舒适', description: '比标准稍宽松的字号、间距和控件', sidebarWidth: 288 }
]

export function normalizeUiFontSize(value: unknown): UiFontSize {
  return value === 'small' || value === 'large' ? value : 'standard'
}

export function readStoredUiFontSize(): UiFontSize | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(UI_PREFERENCES_KEY) ?? '{}')
    const value = stored && typeof stored === 'object' && 'fontSize' in stored ? stored.fontSize : undefined
    return value === 'small' || value === 'standard' || value === 'large' ? value : undefined
  } catch { return undefined }
}

export function readWindowTheme(): ThemePreference {
  const value = new URLSearchParams(window.location.search).get('theme')
  return normalizeThemePreference(value, 'dark')
}

/** Missing/unreadable legacy storage cannot overwrite an existing native snapshot
 * with a guessed default. Only an observed value or an explicit choice is sent. */
export function syncNativeUiFontSize(bridge: Pick<BootstrapApi, 'appearance'> | undefined, selected?: UiFontSize): void {
  if (!bridge?.appearance) return
  const fontSize = selected ?? readStoredUiFontSize()
  if (!fontSize) return
  void bridge.appearance({ fontSize }).then(result => {
    if (!result.ok) console.warn('维护窗口的界面密度快照未能保存。')
  }).catch(() => { console.warn('维护窗口的界面密度快照暂不可用。') })
}
