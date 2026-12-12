import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fastOpenExternalUrl } from './win32-fast'
import { profilePaths, resolveProfileRoot } from './storage-paths'

export interface HostEnvProvider {
  readonly runAsNode: boolean
  readonly isPackaged: boolean
  getUserDataPath(): string
  getAppDataPath(): string
  getAppPath(): string
  getAppName(): string
  getAppVersion(): string
  isReady?(): boolean
  whenReady?(): Promise<void>
  onWindowAllClosed?(listener: () => void): void
  onBeforeQuit?(listener: (event: { preventDefault(): void }) => void): void
  exit(code?: number): never
}

export interface HostOpenDialogOptions {
  title?: string
  properties?: Array<'openFile' | 'openDirectory' | 'multiSelections' | 'showHiddenFiles' | 'createDirectory' | 'promptToCreate' | 'noResolveAliases' | 'treatPackageAsDirectory' | 'dontAddToRecent'>
  filters?: Array<{ name: string; extensions: string[] }>
}

export interface HostOpenDialogResult {
  canceled: boolean
  filePaths: string[]
}

export interface HostSessionProxyConfig {
  mode?: 'direct' | 'auto_detect' | 'pac_script' | 'fixed_servers' | 'system'
  proxyRules?: string
  proxyBypassRules?: string
}

export type HostLoginItemSnapshot =
  | { present: false }
  | { present: true; enabled: boolean; path: string; args: string[] }

export interface HostUiCapabilities {
  setSessionProxy?: (config: HostSessionProxyConfig) => Promise<void>
  showOpenDialog?: (options: HostOpenDialogOptions) => Promise<HostOpenDialogResult>
  openExternal?: (url: string) => Promise<void>
  netFetch?: (input: string, init?: RequestInit) => Promise<Response>
  getLoginItem?: (name: string, path: string, args: string[]) => HostLoginItemSnapshot
  setLoginItem?: (options: { openAtLogin: boolean; enabled: boolean; path: string; args: string[]; name: string }) => void
  hasFocusedWindow?: () => boolean
}

interface PackageMeta {
  name?: string
  productName?: string
  version?: string
}

interface SharedHostEnvState {
  provider?: HostEnvProvider
  ui?: HostUiCapabilities
  fallbackAppPath?: string
  fallbackMeta?: PackageMeta
}

const HOST_ENV_KEY = Symbol.for('crux.daemon.hostEnv.v1')

function sharedHostState(): SharedHostEnvState {
  const store = globalThis as Record<symbol, SharedHostEnvState | undefined>
  let current = store[HOST_ENV_KEY]
  if (!current) {
    current = {}
    store[HOST_ENV_KEY] = current
  }
  return current
}

export function installHostEnv(provider: HostEnvProvider): void {
  sharedHostState().provider = provider
}

export function installHostUiCapabilities(capabilities: HostUiCapabilities): void {
  const state = sharedHostState()
  state.ui = { ...state.ui, ...capabilities }
}

/** Parses and validates `--trellis-user-data-base64=` from process.argv. */
export function parseUserDataArg(argv: readonly string[] = process.argv): string | undefined {
  const overrides = argv.filter((argument) => argument.startsWith('--trellis-user-data-base64='))
  if (overrides.length > 1) throw new Error('Duplicate profile argument')
  if (!overrides[0]) return undefined
  const value = Buffer.from(overrides[0].slice('--trellis-user-data-base64='.length), 'base64').toString('utf8')
  if (!isAbsolute(value) || value.length > 4096 || value.includes('\0')) {
    throw new Error('Invalid native profile path')
  }
  return value
}

function resolveFallbackAppPath(): string {
  const state = sharedHostState()
  if (state.fallbackAppPath) return state.fallbackAppPath

  const root = dirname(dirname(__dirname))
  const rootName = basename(root).toLowerCase()
  if (rootName === 'app.asar') {
    state.fallbackAppPath = root
    return root
  }
  if (rootName === 'app.asar.unpacked') {
    const packed = join(dirname(root), 'app.asar')
    state.fallbackAppPath = existsSync(packed) ? packed : root
    return state.fallbackAppPath
  }
  if (existsSync(join(root, 'package.json'))) {
    state.fallbackAppPath = root
    return root
  }
  let cursor = resolve(__dirname)
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(cursor, 'package.json'))) {
      state.fallbackAppPath = cursor
      return cursor
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  state.fallbackAppPath = root
  return root
}

function readFallbackPackageMeta(): PackageMeta {
  const state = sharedHostState()
  if (state.fallbackMeta) return state.fallbackMeta
  const appPath = resolveFallbackAppPath()
  try {
    const raw = JSON.parse(readFileSync(join(appPath, 'package.json'), 'utf8')) as PackageMeta
    state.fallbackMeta = {
      name: typeof raw.name === 'string' ? raw.name : undefined,
      productName: typeof raw.productName === 'string' ? raw.productName : undefined,
      version: typeof raw.version === 'string' ? raw.version : undefined
    }
  } catch {
    state.fallbackMeta = {}
  }
  return state.fallbackMeta
}

function resolveFallbackAppDataPath(): string {
  if (process.platform === 'win32') {
    return process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support')
  }
  return process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
}

function resolveFallbackIsPackaged(): boolean {
  const root = dirname(dirname(__dirname))
  const rootName = basename(root).toLowerCase()
  if (rootName === 'app.asar' || rootName === 'app.asar.unpacked') {
    if (!process.resourcesPath) return true
    const canonical = (value: string): string => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)
    return canonical(dirname(root)) === canonical(process.resourcesPath)
  }
  return false
}

export function isRunAsNode(): boolean {
  const provider = sharedHostState().provider
  if (provider) return provider.runAsNode
  if (process.env.ELECTRON_RUN_AS_NODE === '1') return true
  const typedProcess = process as NodeJS.Process & { type?: string }
  return typedProcess.type !== 'browser'
}

export function isPackagedApp(): boolean {
  const provider = sharedHostState().provider
  if (provider) return provider.isPackaged
  return resolveFallbackIsPackaged()
}

export function getAppPath(): string {
  const provider = sharedHostState().provider
  if (provider) return provider.getAppPath()
  return resolveFallbackAppPath()
}

export function getAppName(): string {
  const provider = sharedHostState().provider
  if (provider) return provider.getAppName()
  const meta = readFallbackPackageMeta()
  return meta.productName || meta.name || 'crux'
}

export function getAppVersion(): string {
  const provider = sharedHostState().provider
  if (provider) return provider.getAppVersion()
  return readFallbackPackageMeta().version || '0.0.0'
}

export function getAppDataPath(): string {
  const provider = sharedHostState().provider
  if (provider) return provider.getAppDataPath()
  return resolveFallbackAppDataPath()
}

export function getUserDataPath(): string {
  const provider = sharedHostState().provider
  if (provider) return provider.getUserDataPath()
  const override = parseUserDataArg()
  if (override) return override
  return resolveProfileRoot(join(resolveFallbackAppDataPath(), getAppName()), isPackagedApp() ? 'production' : 'development', getAppPath(), process.argv.includes('--trellis-role=gui-launcher'))
}

export function hostPaths() {
  return profilePaths(getUserDataPath(), isPackagedApp() ? 'production' : 'development')
}

export function isHostReady(): boolean {
  const provider = sharedHostState().provider
  if (provider?.isReady) return provider.isReady()
  return true
}

export function whenHostReady(): Promise<void> {
  const provider = sharedHostState().provider
  if (provider?.whenReady) return provider.whenReady()
  return Promise.resolve()
}

export function onHostWindowAllClosed(listener: () => void): void {
  sharedHostState().provider?.onWindowAllClosed?.(listener)
}

export function onHostBeforeQuit(listener: (event: { preventDefault(): void }) => void): void {
  sharedHostState().provider?.onBeforeQuit?.(listener)
}

export function exitHost(code = 0): never {
  const provider = sharedHostState().provider
  if (provider) return provider.exit(code)
  process.exit(code)
}

export async function setHostSessionProxy(config: HostSessionProxyConfig): Promise<void> {
  const setter = sharedHostState().ui?.setSessionProxy
  if (!setter) return
  await setter(config)
}

export async function showHostOpenDialog(options: HostOpenDialogOptions): Promise<HostOpenDialogResult> {
  const opener = sharedHostState().ui?.showOpenDialog
  if (!opener) {
    throw new Error('原生文件选择弹窗仅在桌面界面进程中可用。')
  }
  return opener(options)
}

export async function openHostExternalUrl(url: string): Promise<void> {
  const opener = sharedHostState().ui?.openExternal
  if (opener) {
    await opener(url)
    return
  }
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new Error('无效的外部链接') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持打开 http/https 外部链接')
  }
  if (process.platform === 'win32') {
    const ok = fastOpenExternalUrl(parsed.href)
    if (ok === true) return
    throw new Error('无法打开系统浏览器，请检查默认浏览器设置')
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  await new Promise<void>((resolvePromise, rejectPromise) => {
    execFile(command, [parsed.href], { timeout: 10_000 }, (error) => {
      if (error) rejectPromise(error)
      else resolvePromise()
    })
  })
}

export function getHostNetFetch(): ((input: string, init?: RequestInit) => Promise<Response>) | undefined {
  return sharedHostState().ui?.netFetch
}

export function getHostUiLoginItemCapabilities(): Pick<HostUiCapabilities, 'getLoginItem' | 'setLoginItem'> | undefined {
  const ui = sharedHostState().ui
  if (!ui?.getLoginItem && !ui?.setLoginItem) return undefined
  return { getLoginItem: ui.getLoginItem, setLoginItem: ui.setLoginItem }
}

export function hasFocusedHostWindow(): boolean {
  try {
    return sharedHostState().ui?.hasFocusedWindow?.() === true
  } catch {
    return false
  }
}
