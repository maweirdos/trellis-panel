import { existsSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'

export interface TerminalDirectoryOccupancy {
  readonly sessionId: string
  readonly label: string
  readonly cwd: string
  readonly pid: number | null
}

export interface TerminalReleaseDirectoryResult {
  readonly releasedCount: number
  readonly remainingCount: number
  readonly sessionIds: readonly string[]
}

export interface TerminalWorktreeCoordinatorPort {
  listInDirectory(targetDir: string): readonly TerminalDirectoryOccupancy[]
  releaseDirectory(targetDir: string, timeoutMs?: number): Promise<TerminalReleaseDirectoryResult>
}

const COORDINATOR_KEY = Symbol.for('crux.terminalWorktreeCoordinator.v1')

interface GlobalCoordinatorHolder {
  port?: TerminalWorktreeCoordinatorPort
}

function holder(): GlobalCoordinatorHolder {
  const store = globalThis as Record<symbol, GlobalCoordinatorHolder | undefined>
  return (store[COORDINATOR_KEY] ??= {})
}

export function normalizeDirectoryForComparison(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  let canonical: string
  try {
    canonical = existsSync(trimmed) ? realpathSync.native(trimmed) : resolve(trimmed)
  } catch {
    canonical = resolve(trimmed)
  }
  const stripped = canonical.length > 3 && /[\\/]+$/.test(canonical)
    ? canonical.replace(/[\\/]+$/, '')
    : canonical
  return process.platform === 'win32' ? stripped.toLowerCase() : stripped
}

export function isPathSameOrInsideDirectory(parentDir: string, candidateDir: string): boolean {
  const parent = normalizeDirectoryForComparison(parentDir)
  const candidate = normalizeDirectoryForComparison(candidateDir)
  if (!parent || !candidate) return false
  if (candidate === parent) return true
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`
  return candidate.startsWith(prefix)
}

/** 由懒加载的 TerminalSessionManager 安装；未加载终端域时全部查询/释放均为零成本 no-op。 */
export function installTerminalWorktreeCoordinator(port: TerminalWorktreeCoordinatorPort): () => void {
  const state = holder()
  state.port = port
  return () => {
    if (state.port === port) state.port = undefined
  }
}

export function listActiveTerminalsInDirectory(targetDir: string): readonly TerminalDirectoryOccupancy[] {
  return holder().port?.listInDirectory(targetDir) ?? []
}

export function releaseTerminalsInDirectory(
  targetDir: string,
  timeoutMs = 4_000,
): Promise<TerminalReleaseDirectoryResult> {
  const port = holder().port
  if (!port) {
    return Promise.resolve({ releasedCount: 0, remainingCount: 0, sessionIds: [] })
  }
  return port.releaseDirectory(targetDir, timeoutMs)
}
