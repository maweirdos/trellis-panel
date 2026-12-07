import { app, dialog } from 'electron'
import { lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, isAbsolute, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import * as nodeModule from 'node:module'
import { daemonStartupFailure, recordDaemonStartupFailure } from './daemon/startup-failure'
import { captureOnboarding } from './onboarding'

// Role artifacts are generated beside the emitted CommonJS bootstrap. Keep
// loading native and branch-local so bundlers cannot eagerly import GUI code.
const loadRole = createRequire(__filename)

const EPHEMERAL_ROLE_DIR_RE = /^(?:gui-launcher|control|maintenance)-[0-9a-f-]{16,}$/i
const EPHEMERAL_ROLE_TTL_MS = 10 * 60 * 1000
const V8_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const V8_CACHE_MAX_BYTES = 64 * 1024 * 1024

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

/** Role resolution must precede importing GUI composition or requesting its instance lock. */
const roles = process.argv.filter((argument) => argument.startsWith('--trellis-role='))
const role = roles.length ? roles[0].slice('--trellis-role='.length) : 'gui'
if (roles.length > 1 || !['gui', 'gui-launcher', 'daemon', 'control', 'maintenance'].includes(role)) {
  process.stderr.write('Invalid Trellis bootstrap role.\n'); app.exit(1)
} else {
  const overrides = process.argv.filter((argument) => argument.startsWith('--trellis-user-data-base64='))
  if (overrides.length > 1) throw new Error('Duplicate profile argument')
  if (overrides[0]) {
    const value = Buffer.from(overrides[0].slice('--trellis-user-data-base64='.length), 'base64').toString('utf8')
    if (!isAbsolute(value) || value.length > 4096 || value.includes('\0')) throw new Error('Invalid native profile path')
    app.setPath('userData', value)
  }
  // Preserve the existing canonical userData, name and dev/prod behavior. Role paths are additive.
  const userData = app.getPath('userData')
  const compileCacheDir = join(userData, 'v8-compile-cache')
  // 启用 Node/V8 字节码编译缓存，显著缩短主进程与后台守护进程冷启动加载时间。
  try {
    const mod = nodeModule as typeof nodeModule & { enableCompileCache?: (dir?: string) => unknown }
    mod.enableCompileCache?.(compileCacheDir)
  } catch { /* 编译缓存不可用时静默回退 */ }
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
  if (guiRole) {
    // Independently bundled; no static GUI imports are reachable from headless roles.
    const originalArguments = process.argv.slice(1)
    if (!containedGui) {
      app.disableHardwareAcceleration()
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
    let locked = true
    if (role === 'daemon') {
      app.setPath('userData', roleDirectory)
      locked = app.requestSingleInstanceLock()
      app.setPath('userData', userData)
    }
    if (!locked) app.exit(0)
    else {
      const fail = (error: unknown, stage: 'load' | 'run'): void => {
        const diagnostic = role === 'daemon' ? recordDaemonStartupFailure(dirname(roleDirectory), error, stage) : daemonStartupFailure(error, stage)
        process.stderr.write(diagnostic); app.exit(1)
      }
      try {
        const entry: { runDaemonHost?: () => Promise<void>; runDaemonControl?: () => Promise<void>; runDaemonMaintenance?: () => Promise<void> } =
          role === 'daemon' ? loadRole('./daemon-host.js') : role === 'maintenance' ? loadRole('./daemon-maintenance.js') : loadRole('./daemon-control.js')
        const run = role === 'daemon' ? entry.runDaemonHost : role === 'maintenance' ? entry.runDaemonMaintenance : entry.runDaemonControl
        if (!run) throw new Error('Missing daemon entrypoint')
        void run().catch((error: unknown) => { fail(error, 'run') })
      } catch (error) {
        fail(error, 'load')
      }
    }
  }
}
