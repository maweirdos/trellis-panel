import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createRequire } from 'node:module'
import * as nodeModule from 'node:module'
import { setFlagsFromString } from 'node:v8'
import {
  getAppDataPath,
  getAppName,
  getAppPath,
  getAppVersion,
  getUserDataPath,
  installHostEnv,
  installHostUiCapabilities,
  isPackagedApp,
  parseUserDataArg
} from './daemon/host-env'
import { installFallbackProtectedStorage } from './daemon/protected-storage'
import { daemonStartupFailure, recordDaemonStartupFailure } from './daemon/startup-failure'
import { fastAcquireNamedMutex } from './daemon/win32-fast'
import { captureOnboarding } from './onboarding'

// 判断是否处于 ELECTRON_RUN_AS_NODE=1 纯 Node 宿主模式；必须在任何子模块加载或子进程派生前立即清理环境变量，
// 防止 codex.exe / claude.exe / open-artifact / node 等子进程继承污染。
const runAsNode = process.env.ELECTRON_RUN_AS_NODE === '1'
  || (process as NodeJS.Process & { type?: string }).type !== 'browser'

if (runAsNode) {
  delete process.env.ELECTRON_RUN_AS_NODE
  if (typeof process.env.NODE_OPTIONS === 'string') {
    const cleanedNodeOptions = process.env.NODE_OPTIONS
      .replace(/(?:^|\s)--max-semi-space-size=4(?=\s|$)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleanedNodeOptions) process.env.NODE_OPTIONS = cleanedNodeOptions
    else delete process.env.NODE_OPTIONS
  }
}

// Role artifacts are generated beside the emitted CommonJS bootstrap. Keep
// loading native and branch-local so bundlers cannot eagerly import GUI code.
const loadRole = createRequire(__filename)

const EPHEMERAL_ROLE_DIR_RE = /^(?:gui-launcher|control|maintenance)-[0-9a-f-]{16,}$/i
const EPHEMERAL_ROLE_TTL_MS = 10 * 60 * 1000
const V8_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const V8_CACHE_MAX_BYTES = 64 * 1024 * 1024
const DISABLED_CHROMIUM_FEATURES = [
  'FedCm',
  'DirectSockets',
  'DirectSocketsInSharedWorkers',
  'DirectSocketsInServiceWorkers'
] as const
const LINEAR_REGEXP_V8_FLAG = '--enable-experimental-regexp-engine-on-excessive-backtracks'

function appendDisabledChromiumFeatures(app: typeof import('electron').app): void {
  const existing = app.commandLine.getSwitchValue('disable-features')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
  const merged = new Set<string>(existing)
  for (const feature of DISABLED_CHROMIUM_FEATURES) merged.add(feature)
  app.commandLine.appendSwitch('disable-features', [...merged].join(','))
}

function enableLinearRegexpFallback(app?: typeof import('electron').app): void {
  try {
    setFlagsFromString(LINEAR_REGEXP_V8_FLAG)
  } catch { /* V8 标志不可用时静默回退 */ }
  if (!app) return
  const existingJsFlags = app.commandLine.getSwitchValue('js-flags').trim()
  if (!existingJsFlags.split(/\s+/).includes(LINEAR_REGEXP_V8_FLAG)) {
    app.commandLine.appendSwitch(
      'js-flags',
      existingJsFlags ? `${existingJsFlags} ${LINEAR_REGEXP_V8_FLAG}` : LINEAR_REGEXP_V8_FLAG
    )
  }
}

function disableHeadlessGpu(app: typeof import('electron').app): void {
  app.disableHardwareAcceleration()
  // Windows 11 + Electron 43+ 仅 disable-gpu 仍会残留独立 GPU 子进程；
  // 搭配 in-process-gpu 可消除独立 GPU 子进程，但不可同时传 disable-software-rasterizer，
  // 否则进程内 GPU 线程既无硬解也无软渲染器，会触发 gpu_channel_manager.cc:952 kFatalFailure 报错。
  app.commandLine.appendSwitch('disable-gpu')
  app.commandLine.appendSwitch('in-process-gpu')
}

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath))
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

/** 延迟清理历史遗留的临时角色 sessionData 目录与过期 V8 编译缓存，阻断每次启动带来的 GB 级孤儿磁盘泄漏。 */
function scheduleEphemeralStorageCleanup(envRoot: string, currentRoleDir: string, compileCacheDir: string): void {
  const timer = setTimeout(() => {
    const now = Date.now()
    const currentResolved = resolve(currentRoleDir)
    try {
      for (const entry of readdirSync(envRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !EPHEMERAL_ROLE_DIR_RE.test(entry.name)) continue
        const target = resolve(envRoot, entry.name)
        if (target === currentResolved || !isStrictlyInside(envRoot, target)) continue
        try {
          const st = lstatSync(target)
          if (st.isSymbolicLink() || !st.isDirectory()) continue
          if (now - st.mtimeMs < EPHEMERAL_ROLE_TTL_MS) continue
          rmSync(target, { recursive: true, force: true })
        } catch { /* 进程仍在占用时跳过 */ }
      }
    } catch { /* ignore */ }

    try {
      const files: Array<{ path: string; size: number; mtimeMs: number }> = []
      const walk = (dir: string, depth: number): void => {
        if (depth > 3) return
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = resolve(dir, entry.name)
          if (!isStrictlyInside(compileCacheDir, full)) continue
          try {
            const st = lstatSync(full)
            if (st.isSymbolicLink()) continue
            if (st.isDirectory()) walk(full, depth + 1)
            else if (st.isFile()) {
              if (now - st.mtimeMs > V8_CACHE_MAX_AGE_MS) {
                try { rmSync(full, { force: true }) } catch { /* ignore */ }
              } else {
                files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs })
              }
            }
          } catch { /* ignore */ }
        }
      }
      walk(compileCacheDir, 0)
      let total = files.reduce((sum, f) => sum + f.size, 0)
      if (total > V8_CACHE_MAX_BYTES) {
        files.sort((a, b) => a.mtimeMs - b.mtimeMs)
        for (const file of files) {
          if (total <= V8_CACHE_MAX_BYTES * 0.75) break
          try {
            rmSync(file.path, { force: true })
            total -= file.size
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }, 4_000)
  timer.unref()
}

function tryRemoveEphemeralDir(envRoot: string, targetDir: string): void {
  if (!isStrictlyInside(envRoot, targetDir)) return
  try {
    const st = statSync(targetDir)
    if (st.isDirectory()) rmSync(targetDir, { recursive: true, force: true })
  } catch { /* ignore */ }
}

function enableCompileCache(compileCacheDir: string): void {
  // 启用 Node/V8 字节码编译缓存，显著缩短主进程与后台守护进程冷启动加载时间。
  try {
    const mod = nodeModule as typeof nodeModule & { enableCompileCache?: (dir?: string) => unknown }
    mod.enableCompileCache?.(compileCacheDir)
  } catch { /* 编译缓存不可用时静默回退 */ }
}

function daemonMutexName(roleDirectory: string): string {
  const key = process.platform === 'win32' ? resolve(roleDirectory).toLowerCase() : resolve(roleDirectory)
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 32)
  return `Local\\CruxDaemon-${digest}`
}

function startBackgroundRole(
  role: 'daemon' | 'control' | 'maintenance',
  roleDirectory: string,
  exitFn: (code: number) => never
): void {
  const fail = (error: unknown, stage: 'load' | 'run'): void => {
    const diagnostic = role === 'daemon'
      ? recordDaemonStartupFailure(dirname(roleDirectory), error, stage)
      : daemonStartupFailure(error, stage)
    process.stderr.write(diagnostic)
    exitFn(1)
  }
  try {
    const entry: {
      runDaemonHost?: () => Promise<void>
      runDaemonControl?: () => Promise<void>
      runDaemonMaintenance?: () => Promise<void>
    } = role === 'daemon'
      ? loadRole('./daemon-host.js')
      : role === 'maintenance'
        ? loadRole('./daemon-maintenance.js')
        : loadRole('./daemon-control.js')
    const run = role === 'daemon'
      ? entry.runDaemonHost
      : role === 'maintenance'
        ? entry.runDaemonMaintenance
        : entry.runDaemonControl
    if (!run) throw new Error('Missing daemon entrypoint')
    void run().catch((error: unknown) => { fail(error, 'run') })
  } catch (error) {
    fail(error, 'load')
  }
}

/** Role resolution must precede importing GUI composition or requesting its instance lock. */
const roles = process.argv.filter((argument) => argument.startsWith('--trellis-role='))
const role = roles.length ? roles[0].slice('--trellis-role='.length) : 'gui'
if (roles.length > 1 || !['gui', 'gui-launcher', 'daemon', 'control', 'maintenance'].includes(role)) {
  process.stderr.write('Invalid Trellis bootstrap role.\n')
  if (runAsNode) process.exit(1)
  else (loadRole('electron') as typeof import('electron')).app.exit(1)
} else if (runAsNode && role === 'gui-launcher' && !isPackagedApp()) {
  // electron-vite watches this process. The guardian watches its native handle
  // and atomically contains the real GUI exactly as it does for an Electron launcher.
  mkdirSync(getUserDataPath(), { recursive: true })
  const entry: typeof import('./daemon/gui-scope') = loadRole('./gui-scope.js')
  void entry.runGuiProcessBootstrap().then(() => process.exit(0)).catch((error: unknown) => {
    process.stderr.write(`GUI launch failed: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
} else if (runAsNode) {
  if (role !== 'daemon') {
    process.stderr.write(`Role "${role}" cannot start under ELECTRON_RUN_AS_NODE in this installation.\n`)
    process.exit(1)
  }
  const userDataOverride = parseUserDataArg()
  const packaged = isPackagedApp()
  const appPath = getAppPath()
  const appName = getAppName()
  const appVersion = getAppVersion()
  const appData = getAppDataPath()
  const userData = userDataOverride ?? getUserDataPath()
  installHostEnv({
    runAsNode: true,
    isPackaged: packaged,
    getUserDataPath: () => userData,
    getAppDataPath: () => appData,
    getAppPath: () => appPath,
    getAppName: () => appName,
    getAppVersion: () => appVersion,
    isReady: () => true,
    whenReady: () => Promise.resolve(),
    exit: (code = 0) => process.exit(code)
  })
  const compileCacheDir = join(userData, 'v8-compile-cache')
  enableCompileCache(compileCacheDir)
  enableLinearRegexpFallback()
  const envRoot = join(userData, 'daemon-v1', packaged ? 'production' : 'development')
  const roleDirectory = join(envRoot, 'daemon')
  mkdirSync(roleDirectory, { recursive: true })
  scheduleEphemeralStorageCleanup(envRoot, roleDirectory, compileCacheDir)
  const mutex = fastAcquireNamedMutex(daemonMutexName(roleDirectory))
  if (mutex === null) {
    process.exit(0)
  }
  if (mutex) {
    process.once('exit', () => { mutex.release() })
  }
  startBackgroundRole('daemon', roleDirectory, (code) => process.exit(code))
} else {
  const electron = loadRole('electron') as typeof import('electron')
  const { app, BrowserWindow, dialog, net, safeStorage, session, shell } = electron
  const userDataOverride = parseUserDataArg()
  if (userDataOverride) app.setPath('userData', userDataOverride)
  installHostEnv({
    runAsNode: false,
    isPackaged: app.isPackaged,
    getUserDataPath: () => app.getPath('userData'),
    getAppDataPath: () => app.getPath('appData'),
    getAppPath: () => app.getAppPath(),
    getAppName: () => app.getName(),
    getAppVersion: () => app.getVersion(),
    isReady: () => app.isReady(),
    whenReady: () => app.whenReady(),
    onWindowAllClosed: (listener) => { app.on('window-all-closed', listener) },
    onBeforeQuit: (listener) => { app.on('before-quit', listener) },
    exit(code = 0): never {
      app.exit(code)
      return process.exit(code)
    }
  })
  installHostUiCapabilities({
    setSessionProxy: (config) => session.defaultSession.setProxy(config),
    showOpenDialog: (options) => dialog.showOpenDialog(options),
    openExternal: (url) => shell.openExternal(url),
    netFetch: (input, init) => net.fetch(input, init),
    getLoginItem: (name, path, args) => {
      const items = app.getLoginItemSettings({ path, args }).launchItems
        .filter((item) => item.name === name && item.scope === 'user')
      return items.length === 1
        ? { present: true, enabled: items[0].enabled, path: items[0].path, args: items[0].args }
        : { present: false }
    },
    setLoginItem: (options) => { app.setLoginItemSettings(options) },
    hasFocusedWindow: () => BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized() && w.isFocused())
  })
  installFallbackProtectedStorage({
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (value) => safeStorage.encryptString(value),
    decrypt: (value) => safeStorage.decryptString(value)
  })
  // Preserve the existing canonical userData, name and dev/prod behavior. Role paths are additive.
  const userData = app.getPath('userData')
  const compileCacheDir = join(userData, 'v8-compile-cache')
  enableCompileCache(compileCacheDir)
  const containedGui = role === 'gui' && process.argv.some(value => value.startsWith('--trellis-gui-contained='))
  if (containedGui) captureOnboarding(userData)
  const guiRole = role === 'gui' || role === 'gui-launcher'
  const envRoot = join(userData, 'daemon-v1', app.isPackaged ? 'production' : 'development')
  const isEphemeralRoleDir = (guiRole && !containedGui) || ['control', 'maintenance'].includes(role)
  const roleDirectory = join(envRoot, guiRole && !containedGui ? `gui-launcher-${randomUUID()}` : ['control', 'maintenance'].includes(role) ? `${role}-${randomUUID()}` : role)
  mkdirSync(roleDirectory, { recursive: true })
  app.setPath('sessionData', roleDirectory)
  if (role === 'daemon' || containedGui) {
    scheduleEphemeralStorageCleanup(envRoot, roleDirectory, compileCacheDir)
  }
  appendDisabledChromiumFeatures(app)
  enableLinearRegexpFallback(app)
  if (guiRole) {
    // Independently bundled; no static GUI imports are reachable from headless roles.
    const originalArguments = process.argv.slice(1)
    if (!containedGui) {
      disableHeadlessGpu(app)
      // Keep the requested debugger port for the real GUI, not its headless launcher.
      app.commandLine.removeSwitch('remote-debugging-port')
      loadRole('node:inspector').close()
    } else if (process.env.CRUX_DEBUG_PORT) {
      app.commandLine.appendSwitch('remote-debugging-port', process.env.CRUX_DEBUG_PORT)
    }
    const entry: { runGuiProcessBootstrap(args: string[]): Promise<boolean> } = loadRole('./gui-scope.js')
    void entry.runGuiProcessBootstrap(originalArguments).then(contained => {
      if (contained) loadRole('./gui.js')
      else {
        if (isEphemeralRoleDir) tryRemoveEphemeralDir(envRoot, roleDirectory)
        app.exit(0)
      }
    }).catch((error: unknown) => {
      dialog.showErrorBox('桌面进程范围未就绪', error instanceof Error ? error.message : '请核验原启动范围后重试。')
      if (isEphemeralRoleDir) tryRemoveEphemeralDir(envRoot, roleDirectory)
      app.exit(1)
    })
  } else {
    // daemon / control / maintenance 均为无窗后台角色，在 app.whenReady() 前彻底关闭 GPU 子进程。
    disableHeadlessGpu(app)
    let locked = true
    if (role === 'daemon') {
      const mutex = fastAcquireNamedMutex(daemonMutexName(roleDirectory))
      if (mutex === null) {
        locked = false
      } else {
        if (mutex) process.once('exit', () => { mutex.release() })
        app.setPath('userData', roleDirectory)
        locked = app.requestSingleInstanceLock()
        app.setPath('userData', userData)
        if (!locked) mutex?.release()
      }
    }
    if (!locked) app.exit(0)
    else {
      startBackgroundRole(role as 'daemon' | 'control' | 'maintenance', roleDirectory, (code) => {
        app.exit(code)
        return process.exit(code)
      })
    }
  }
}
