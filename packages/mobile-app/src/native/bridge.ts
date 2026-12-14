import { isDarkTheme, type ResolvedThemeMode } from '@shared/theme'
import type { MobileDevicePlatform } from '@shared/mobile-gateway'

interface CapacitorPluginHandle {
  // Preferences / Secure Storage
  get?: (opts: { key: string }) => Promise<{ value: string | null }>
  set?: (opts: { key: string; value: string }) => Promise<void>
  remove?: (opts: { key: string }) => Promise<void>
  // Haptics
  impact?: (opts: { style: 'LIGHT' | 'MEDIUM' | 'HEAVY' }) => Promise<void>
  notification?: (opts: { type: 'SUCCESS' | 'WARNING' | 'ERROR' }) => Promise<void>
  // StatusBar
  setStyle?: (opts: { style: 'DARK' | 'LIGHT' | 'DEFAULT' }) => Promise<void>
  setBackgroundColor?: (opts: { color: string }) => Promise<void>
  // App / Network / Keyboard listeners
  addListener?: (
    event: string,
    cb: (payload: Record<string, unknown>) => void,
  ) => Promise<{ remove: () => Promise<void> }> | { remove: () => void }
  getLaunchUrl?: () => Promise<{ url?: string } | null>
  getStatus?: () => Promise<{ connected: boolean; connectionType?: string }>
  // Barcode Scanner (optional plugin)
  scan?: (opts?: Record<string, unknown>) => Promise<{ barcodes?: Array<{ rawValue?: string; displayValue?: string }> }>
  scanBarcode?: (opts?: Record<string, unknown>) => Promise<{ ScanResult?: string }>
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  getPlatform?: () => string
  Plugins?: Record<string, CapacitorPluginHandle | undefined>
}

declare global {
  interface Window {
    Capacitor?: CapacitorGlobal
    BarcodeDetector?: new (opts?: { formats?: string[] }) => {
      detect: (source: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>
    }
  }
}

export interface ParsedPairingPayload {
  readonly code: string
  readonly hostFingerprint?: string
  readonly candidateUrls: readonly string[]
  readonly raw: string
}

function getCap(): CapacitorGlobal | undefined {
  return typeof window !== 'undefined' ? window.Capacitor : undefined
}

export function isNativeCapacitor(): boolean {
  try {
    return Boolean(getCap()?.isNativePlatform?.())
  } catch {
    return false
  }
}

export function detectMobilePlatform(): MobileDevicePlatform {
  const cap = getCap()
  const capPlatform = cap?.getPlatform?.()?.toLowerCase()
  if (capPlatform === 'ios') return 'ios'
  if (capPlatform === 'android') return 'android'
  if (typeof navigator !== 'undefined') {
    const ua = navigator.userAgent.toLowerCase()
    if (/iphone|ipad|ipod/.test(ua)) return 'ios'
    if (/android/.test(ua)) return 'android'
  }
  return 'web'
}

export function defaultDeviceName(): string {
  const platform = detectMobilePlatform()
  if (platform === 'ios') return isNativeCapacitor() ? 'Crux iOS' : 'iPhone Safari'
  if (platform === 'android') return isNativeCapacitor() ? 'Crux Android' : 'Android Browser'
  return 'Mobile Browser'
}

/* ---------------- Persistent / Secure Storage ---------------- */

const STORAGE_PREFIX = 'crux.mobile.'

function storagePlugin(): CapacitorPluginHandle | undefined {
  const plugins = getCap()?.Plugins
  if (!plugins) return undefined
  return plugins.SecureStoragePlugin ?? plugins.SecureStorage ?? plugins.Preferences
}

export async function readSecureItem(key: string): Promise<string | null> {
  const fullKey = `${STORAGE_PREFIX}${key}`
  const plugin = storagePlugin()
  if (plugin?.get) {
    try {
      const res = await plugin.get({ key: fullKey })
      if (typeof res?.value === 'string') return res.value
    } catch {
      // Fallback to localStorage below
    }
  }
  try {
    return window.localStorage.getItem(fullKey)
  } catch {
    return null
  }
}

export async function writeSecureItem(key: string, value: string): Promise<void> {
  const fullKey = `${STORAGE_PREFIX}${key}`
  const plugin = storagePlugin()
  if (plugin?.set) {
    try {
      await plugin.set({ key: fullKey, value })
    } catch {
      // Also mirror to localStorage when allowed
    }
  }
  try {
    window.localStorage.setItem(fullKey, value)
  } catch {
    // Ignore quota errors in restricted webviews
  }
}

export async function removeSecureItem(key: string): Promise<void> {
  const fullKey = `${STORAGE_PREFIX}${key}`
  const plugin = storagePlugin()
  if (plugin?.remove) {
    try {
      await plugin.remove({ key: fullKey })
    } catch {
      // ignore
    }
  }
  try {
    window.localStorage.removeItem(fullKey)
  } catch {
    // ignore
  }
}

/* ---------------- Haptics ---------------- */

let hapticsEnabledFlag = true

export function setHapticsEnabled(enabled: boolean): void {
  hapticsEnabledFlag = enabled
}

function vibrateFallback(ms: number | number[]): void {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return
    const nav = navigator as Navigator & { readonly userActivation?: { readonly hasBeenActive?: boolean } }
    if ('userActivation' in nav && !nav.userActivation?.hasBeenActive) return
    nav.vibrate(ms)
  } catch {
    // ignore
  }
}

export const haptics = {
  impactLight(): void {
    if (!hapticsEnabledFlag) return
    const plugin = getCap()?.Plugins?.Haptics
    if (plugin?.impact) {
      void plugin.impact({ style: 'LIGHT' }).catch(() => undefined)
      return
    }
    vibrateFallback(8)
  },
  impactMedium(): void {
    if (!hapticsEnabledFlag) return
    const plugin = getCap()?.Plugins?.Haptics
    if (plugin?.impact) {
      void plugin.impact({ style: 'MEDIUM' }).catch(() => undefined)
      return
    }
    vibrateFallback(16)
  },
  notificationSuccess(): void {
    if (!hapticsEnabledFlag) return
    const plugin = getCap()?.Plugins?.Haptics
    if (plugin?.notification) {
      void plugin.notification({ type: 'SUCCESS' }).catch(() => undefined)
      return
    }
    vibrateFallback([12, 40, 14])
  },
  notificationWarning(): void {
    if (!hapticsEnabledFlag) return
    const plugin = getCap()?.Plugins?.Haptics
    if (plugin?.notification) {
      void plugin.notification({ type: 'WARNING' }).catch(() => undefined)
      return
    }
    vibrateFallback([20, 45, 20])
  },
}

/* ---------------- StatusBar & Theme Chrome Sync ---------------- */

const THEME_SHELL_HEX: Record<ResolvedThemeMode, string> = {
  light: '#f5f5f5',
  dark: '#121212',
  midnight: '#121317',
}

export function syncSystemChrome(theme: ResolvedThemeMode): void {
  const dark = isDarkTheme(theme)
  const shellColor =
    typeof document !== 'undefined'
      ? getComputedStyle(document.documentElement).getPropertyValue('--my-bg-shell').trim() || THEME_SHELL_HEX[theme]
      : THEME_SHELL_HEX[theme]

  if (typeof document !== 'undefined') {
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
    if (!meta) {
      meta = document.createElement('meta')
      meta.name = 'theme-color'
      document.head.appendChild(meta)
    }
    meta.content = shellColor
  }

  const statusBar = getCap()?.Plugins?.StatusBar
  if (statusBar) {
    // Capacitor StatusBar: DARK = light icons on dark bg, LIGHT = dark icons on light bg
    void statusBar.setStyle?.({ style: dark ? 'DARK' : 'LIGHT' }).catch(() => undefined)
    void statusBar.setBackgroundColor?.({ color: shellColor }).catch(() => undefined)
  }
}

/* ---------------- VisualViewport & Keyboard Bridge ---------------- */

export function installViewportKeyboardBridge(
  onKeyboardChange?: (open: boolean, insetPx: number) => void,
): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => undefined

  const root = document.documentElement
  let baseHeight = window.innerHeight
  let lastOpen = false

  const apply = (explicitKeyboardHeight?: number): void => {
    const vv = window.visualViewport
    const viewportHeight = vv ? Math.round(vv.height) : window.innerHeight
    if (viewportHeight > baseHeight) baseHeight = viewportHeight
    const measuredInset =
      explicitKeyboardHeight !== undefined
        ? Math.max(0, Math.round(explicitKeyboardHeight))
        : Math.max(0, Math.round(window.innerHeight - viewportHeight))
    const open = measuredInset > 120
    root.style.setProperty('--mobile-vv-height', `${viewportHeight}px`)
    root.style.setProperty('--mobile-kb-inset', `${measuredInset}px`)
    if (open !== lastOpen) {
      lastOpen = open
      onKeyboardChange?.(open, measuredInset)
    }
  }

  apply()
  const onVvChange = (): void => apply()
  window.visualViewport?.addEventListener('resize', onVvChange)
  window.visualViewport?.addEventListener('scroll', onVvChange)
  window.addEventListener('resize', onVvChange)

  const removers: Array<() => void> = []
  const kbPlugin = getCap()?.Plugins?.Keyboard
  if (kbPlugin?.addListener) {
    const attach = (event: string, fn: (payload: Record<string, unknown>) => void): void => {
      const handle = kbPlugin.addListener?.(event, fn)
      if (!handle) return
      if ('then' in handle) {
        void handle.then((h) => removers.push(() => void h.remove())).catch(() => undefined)
      } else {
        removers.push(() => handle.remove())
      }
    }
    attach('keyboardWillShow', (payload) => apply(Number(payload.keyboardHeight ?? 0)))
    attach('keyboardDidShow', (payload) => apply(Number(payload.keyboardHeight ?? 0)))
    attach('keyboardWillHide', () => apply(0))
    attach('keyboardDidHide', () => apply(0))
  }

  return () => {
    window.visualViewport?.removeEventListener('resize', onVvChange)
    window.visualViewport?.removeEventListener('scroll', onVvChange)
    window.removeEventListener('resize', onVvChange)
    for (const remove of removers) remove()
  }
}

/* ---------------- Foreground / Network / Deep-Link Lifecycle ---------------- */

export function subscribeAppLifecycle(callbacks: {
  readonly onResume: () => void
  readonly onOnline: () => void
  readonly onOffline: () => void
  readonly onDeepLink: (url: string) => void
}): () => void {
  if (typeof window === 'undefined') return () => undefined

  const onVis = (): void => {
    if (document.visibilityState === 'visible') callbacks.onResume()
  }
  const onFocus = (): void => callbacks.onResume()
  const onOnline = (): void => callbacks.onOnline()
  const onOffline = (): void => callbacks.onOffline()
  const onHashChange = (): void => {
    if (window.location.hash.startsWith('#pair')) {
      callbacks.onDeepLink(window.location.href)
    }
  }

  document.addEventListener('visibilitychange', onVis)
  window.addEventListener('focus', onFocus)
  window.addEventListener('online', onOnline)
  window.addEventListener('offline', onOffline)
  window.addEventListener('hashchange', onHashChange)

  const removers: Array<() => void> = []
  const plugins = getCap()?.Plugins

  const attachPlugin = (
    plugin: CapacitorPluginHandle | undefined,
    event: string,
    fn: (payload: Record<string, unknown>) => void,
  ): void => {
    if (!plugin?.addListener) return
    const handle = plugin.addListener(event, fn)
    if ('then' in handle) {
      void handle.then((h) => removers.push(() => void h.remove())).catch(() => undefined)
    } else {
      removers.push(() => handle.remove())
    }
  }

  attachPlugin(plugins?.App, 'appStateChange', (payload) => {
    if (payload.isActive === true) callbacks.onResume()
  })
  attachPlugin(plugins?.App, 'appUrlOpen', (payload) => {
    if (typeof payload.url === 'string' && payload.url.trim()) {
      callbacks.onDeepLink(payload.url)
    }
  })
  attachPlugin(plugins?.Network, 'networkStatusChange', (payload) => {
    if (payload.connected === true) callbacks.onOnline()
    else if (payload.connected === false) callbacks.onOffline()
  })

  if (plugins?.App?.getLaunchUrl) {
    void plugins.App.getLaunchUrl()
      .then((res) => {
        if (res?.url) callbacks.onDeepLink(res.url)
      })
      .catch(() => undefined)
  }

  return () => {
    document.removeEventListener('visibilitychange', onVis)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('offline', onOffline)
    window.removeEventListener('hashchange', onHashChange)
    for (const remove of removers) remove()
  }
}

/* ---------------- Deep-Link & Hash-Fragment Pairing Parser ---------------- */

export function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const parsed = new URL(withScheme)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.origin
  } catch {
    return null
  }
}

export function parsePairingInput(rawInput: string): ParsedPairingPayload | null {
  const raw = rawInput.trim()
  if (!raw) return null

  const candidateUrls: string[] = []
  const pushUrl = (candidate: string | null | undefined): void => {
    if (!candidate) return
    const normalized = normalizeBaseUrl(candidate)
    if (normalized && !candidateUrls.includes(normalized)) {
      candidateUrls.push(normalized)
    }
  }

  let params: URLSearchParams | null = null

  // 1. Custom deep-link scheme: crux-mobile://pair?code=...&fp=...&urls=...
  if (/^crux-mobile:\/\//i.test(raw)) {
    try {
      const normalized = raw.replace(/^crux-mobile:\/\//i, 'https://crux-mobile.local/')
      const parsed = new URL(normalized)
      params = parsed.searchParams
      if (!params.get('code') && parsed.hash.includes('?')) {
        params = new URLSearchParams(parsed.hash.slice(parsed.hash.indexOf('?') + 1))
      }
    } catch {
      return null
    }
  } else if (/^https?:\/\//i.test(raw)) {
    // 2. HTTP(S) URL carrying credentials in `#pair?...` hash fragment
    try {
      const parsed = new URL(raw)
      pushUrl(parsed.origin)
      const hash = parsed.hash
      if (hash.startsWith('#pair')) {
        const qIndex = hash.indexOf('?')
        if (qIndex >= 0) params = new URLSearchParams(hash.slice(qIndex + 1))
      } else if (parsed.searchParams.has('code')) {
        params = parsed.searchParams
      }
    } catch {
      return null
    }
  } else if (raw.startsWith('#pair')) {
    const qIndex = raw.indexOf('?')
    if (qIndex >= 0) params = new URLSearchParams(raw.slice(qIndex + 1))
  }

  if (!params) return null
  const code = params.get('code')?.trim() ?? ''
  if (!code) return null

  const fp = params.get('fp')?.trim() || undefined
  const urlsParam = params.get('urls') ?? params.get('url') ?? ''
  if (urlsParam) {
    for (const part of urlsParam.split(',')) {
      pushUrl(part)
    }
  }
  for (const extra of params.getAll('u')) {
    pushUrl(extra)
  }

  return {
    code,
    hostFingerprint: fp,
    candidateUrls,
    raw,
  }
}

/** Reads `#pair?...` from window.location once and strips it immediately from browser history. */
export function consumeLocationPairingHash(): ParsedPairingPayload | null {
  if (typeof window === 'undefined') return null
  const hash = window.location.hash
  if (!hash.startsWith('#pair')) return null
  const parsed = parsePairingInput(window.location.href)
  try {
    const cleanUrl = `${window.location.pathname}${window.location.search}`
    window.history.replaceState(null, '', cleanUrl)
  } catch {
    // ignore in restricted environments
  }
  return parsed
}

/* ---------------- Native / Web QR Scanner Capability ---------------- */

export function canScanNativeQr(): boolean {
  const plugins = getCap()?.Plugins
  return Boolean(
    plugins?.BarcodeScanner?.scan ||
      plugins?.CapacitorBarcodeScanner?.scanBarcode ||
      plugins?.MLKitBarcodeScanner?.scan,
  )
}

export function canScanWebCameraQr(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.BarcodeDetector === 'function' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  )
}

export async function scanNativeQrCode(): Promise<string | null> {
  const plugins = getCap()?.Plugins
  const mlkit = plugins?.BarcodeScanner ?? plugins?.MLKitBarcodeScanner
  if (mlkit?.scan) {
    const res = await mlkit.scan()
    const first = res?.barcodes?.[0]
    return first?.rawValue ?? first?.displayValue ?? null
  }
  if (plugins?.CapacitorBarcodeScanner?.scanBarcode) {
    const res = await plugins.CapacitorBarcodeScanner.scanBarcode({
      hint: 0,
      scanInstructions: '将 Crux 桌面配对二维码放入框内',
      scanButton: false,
      scanText: ' ',
      cameraDirection: 1,
      scanOrientation: 3,
    })
    return res?.ScanResult ?? null
  }
  return null
}
