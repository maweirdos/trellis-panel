import { execFile } from 'node:child_process'
import type { TerminalBackendKind } from '@shared/terminal'

export interface PtySpawnOptions {
  readonly executable: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly cols: number
  readonly rows: number
  readonly env: Record<string, string>
}

export interface PtyExitInfo {
  readonly exitCode: number | null
  readonly signal: number | null
}

export interface PtyProcessHandle {
  readonly pid: number | null
  readonly backend: TerminalBackendKind
  write(data: string): void
  resize(cols: number, rows: number): void
  pause(): void
  resume(): void
  killTree(gracefulMs?: number): Promise<void>
  onData(listener: (chunk: string | Buffer) => void): () => void
  onExit(listener: (exit: PtyExitInfo) => void): () => void
}

export interface PtyBackendAdapter {
  readonly kind: TerminalBackendKind
  spawn(options: PtySpawnOptions): PtyProcessHandle
}

const HOST_POLLUTION_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ASAR',
  'ELECTRON_RENDERER_URL',
  'NODE_OPTIONS',
  'CRUX_TEAM_SERVICE_ORIGIN',
  'CRUX_DEV_LAUNCH_ID',
  'CRUX_BUILD_ID',
  'CRUX_DEBUG_PORT',
  'CRUX_STORE_DIR',
])

export function buildSanitizedTerminalEnv(extra?: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (HOST_POLLUTION_ENV_KEYS.has(key)) continue
    env[key] = value
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  env.PYTHONIOENCODING = 'utf-8'
  env.CRUX_TERMINAL = '1'
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      env[key] = value
    }
  }
  return env
}

export function killWindowsProcessTree(pid: number, timeoutMs = 5_000): Promise<void> {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    execFile(
      'taskkill.exe',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 },
      () => {
        // 进程已退出（错误码 128）或其他并发结束均视为清理尝试完成，后续由调用方按退出回执核验
        resolve()
      },
    )
  })
}

const WINDOWS_CONSOLE_HOST_PROCESSES = new Set([
  'conhost.exe',
  'openconsole.exe',
])

/**
 * Inspect whether any of the given shell PIDs currently have active child processes.
 * Returns `null` on inspection error/timeout so callers fail-safe (never kill an unverified session).
 */
export function findPidsWithActiveChildren(
  pids: readonly number[],
  timeoutMs = 5_000,
): Promise<ReadonlySet<number> | null> {
  const validPids = Array.from(new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0)))
  if (validPids.length === 0) {
    return Promise.resolve(new Set<number>())
  }

  if (process.platform === 'win32') {
    const filter = validPids.map((pid) => `ParentProcessId=${pid}`).join(' OR ')
    const command = `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ParentProcessId,Name | ConvertTo-Json -Compress`
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024 },
        (error, stdout) => {
          if (error) {
            resolve(null)
            return
          }
          const raw = stdout.trim()
          if (!raw) {
            resolve(new Set<number>())
            return
          }
          try {
            const parsed = JSON.parse(raw) as unknown
            const rows = Array.isArray(parsed) ? parsed : [parsed]
            const busyParents = new Set<number>()
            for (const row of rows) {
              if (!row || typeof row !== 'object') continue
              const parentId = Number((row as { ParentProcessId?: unknown }).ParentProcessId)
              const name = String((row as { Name?: unknown }).Name ?? '').trim().toLowerCase()
              if (!Number.isInteger(parentId) || parentId <= 0) continue
              if (name && WINDOWS_CONSOLE_HOST_PROCESSES.has(name)) continue
              busyParents.add(parentId)
            }
            resolve(busyParents)
          } catch {
            resolve(null)
          }
        },
      )
    })
  }

  const targetSet = new Set(validPids)
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-eo', 'ppid=,comm='],
      { timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const busyParents = new Set<number>()
        for (const line of stdout.split(/\r?\n/u)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const spaceIdx = trimmed.indexOf(' ')
          const ppidText = spaceIdx > 0 ? trimmed.slice(0, spaceIdx) : trimmed
          const ppid = Number(ppidText)
          if (Number.isInteger(ppid) && targetSet.has(ppid)) {
            busyParents.add(ppid)
          }
        }
        resolve(busyParents)
      },
    )
  })
}
