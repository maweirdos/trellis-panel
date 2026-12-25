import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { app } from 'electron'
import { resolveNodeRuntime, validateNodeExecutable, type NodeRuntime } from '@main/platform/managed-node'
import { profileRoot } from '@main/platform/storage-paths'
import { findExecutable } from '@main/services/acp/setup'
import { getSettings } from '@main/services/store'

export const OPEN_ARTIFACT_CLI_VERSION = '0.17.0'

export interface OpenArtifactRuntimeLocalization {
  readonly mode: 'overlay' | 'native' | 'off'
  readonly locale: string
  readonly nativeLocales: readonly string[]
  readonly overlayEditors: readonly string[]
  readonly fingerprint: string
}

export interface OpenArtifactRuntimeManifest {
  readonly schemaVersion?: number
  readonly provider?: 'upstream-npm' | 'custom-fork'
  readonly name?: string
  readonly version?: string
  readonly entry?: string
  readonly daemonEntry?: string
  readonly sheetsWasmRelativePath?: string
  readonly localization?: OpenArtifactRuntimeLocalization
}

export interface OpenArtifactCliPaths {
  readonly packageDir: string
  readonly entryBin: string
  readonly vendorBin: string
  readonly version: string
  readonly manifest: OpenArtifactRuntimeManifest | null
}

function readJsonFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

export function readOpenArtifactRuntimeManifest(dir: string): OpenArtifactRuntimeManifest | null {
  return readJsonFile<OpenArtifactRuntimeManifest>(join(dir, 'runtime-manifest.json'))
}

/**
 * Resolve the Open Artifact runtime directory.
 * Extension order (supports future Plan C custom Fork override without touching business code):
 * 1. Explicit `CRUX_OPEN_ARTIFACT_RUNTIME_DIR` env override (Fork dev/staging hook)
 * 2. Packaged `resources/open-artifact/` (outside ASAR)
 * 3. Prepared `out/open-artifact/` (includes Plan B i18n overlay or Fork build output)
 * 4. Raw `node_modules/@open-artifact/cli/` fallback
 */
export function resolveOpenArtifactCliPaths(): OpenArtifactCliPaths | null {
  const candidates: string[] = []
  const explicitOverride = process.env['CRUX_OPEN_ARTIFACT_RUNTIME_DIR']?.trim()
  if (explicitOverride) {
    candidates.push(resolve(explicitOverride))
  }
  if (app.isPackaged && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'open-artifact'))
  }
  const appPath = app.getAppPath()
  candidates.push(
    join(appPath, 'out', 'open-artifact'),
    join(appPath, 'node_modules', '@open-artifact', 'cli'),
    resolve(process.cwd(), 'node_modules', '@open-artifact', 'cli')
  )
  for (const dir of candidates) {
    const manifest = readOpenArtifactRuntimeManifest(dir)
    const entryRel = manifest?.entry || join('scripts', 'open-artifact.mjs')
    const vendorRel = manifest?.daemonEntry || join('vendor', 'open-artifact.mjs')
    const entryBin = join(dir, entryRel)
    const vendorBin = join(dir, vendorRel)
    if (existsSync(entryBin) && existsSync(vendorBin)) {
      const pkg = readJsonFile<{ version?: string }>(join(dir, 'package.json'))
      const version = manifest?.version || pkg?.version || OPEN_ARTIFACT_CLI_VERSION
      return { packageDir: dir, entryBin, vendorBin, version, manifest }
    }
  }
  return null
}

/**
 * Keep `<homeDir>/runtime/<version>` in sync when crux updates the i18n overlay or switches
 * to a custom Fork carrying the same semver version. Only removes a stale cached copy
 * strictly inside `<homeDir>/runtime/`.
 */
export function syncSharedOpenArtifactRuntimeCache(homeDir: string, cli: OpenArtifactCliPaths): void {
  const runtimeRoot = resolve(homeDir, 'runtime')
  if (!existsSync(runtimeRoot)) return
  // 清理跨版本遗留的旧 runtime 目录（每个版本可达 50+ MiB），只保留当前版本。
  try {
    for (const entry of readdirSync(runtimeRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === cli.version) continue
      const staleDir = resolve(runtimeRoot, entry.name)
      const staleRel = relative(runtimeRoot, staleDir)
      if (!staleRel || staleRel.startsWith('..') || isAbsolute(staleRel)) continue
      try { rmSync(staleDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  } catch { /* ignore */ }

  const expectedFingerprint = cli.manifest?.localization?.fingerprint
  if (!expectedFingerprint) return
  const cachedDir = resolve(runtimeRoot, cli.version)
  const rel = relative(runtimeRoot, cachedDir)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !existsSync(cachedDir)) return
  const cachedManifest = readOpenArtifactRuntimeManifest(cachedDir)
  if (cachedManifest?.localization?.fingerprint === expectedFingerprint) return
  try {
    rmSync(cachedDir, { recursive: true, force: true })
  } catch {
    // Best-effort cache invalidation; daemon still executes cli.vendorBin directly.
  }
}

export function resolveOpenArtifactHomeDir(): string {
  const dir = join(profileRoot(app), 'open-artifact')
  mkdirSync(dir, { recursive: true })
  return dir
}

export async function resolveOpenArtifactNodeRuntime(): Promise<NodeRuntime> {
  return resolveNodeRuntime({
    explicitPath: getSettings().acp?.nodePath,
    resourcesPath: app.isPackaged ? process.resourcesPath : undefined,
    pathNode: findExecutable(process.platform === 'win32' ? 'node.exe' : 'node'),
    validate: async (candidatePath, options) => {
      const runtime = await validateNodeExecutable(candidatePath, { ...options, sqlite: true })
      const [major = 0, minor = 0] = runtime.version.slice(1).split('.').map(Number)
      if (major < 22 || (major === 22 && minor < 18)) {
        throw new Error(`Open Artifact 需要 Node.js >= 22.18（当前 ${runtime.version}）`)
      }
      return runtime
    }
  })
}

export async function pickFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const server = createServer()
    server.unref()
    server.once('error', rejectPort)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      server.close((closeErr) => {
        if (closeErr) rejectPort(closeErr)
        else if (port > 0) resolvePort(port)
        else rejectPort(new Error('无法为 Open Artifact 分配本地空闲端口'))
      })
    })
  })
}

export interface SpawnManagedDaemonInput {
  readonly nodePath: string
  readonly bin: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  readonly logFile: string
}

const OPEN_ARTIFACT_LOG_MAX_BYTES = 2 * 1024 * 1024
const OPEN_ARTIFACT_LOG_KEEP_BYTES = 256 * 1024

function trimOversizedLog(logFile: string): void {
  try {
    if (!existsSync(logFile)) return
    const st = statSync(logFile)
    if (!st.isFile() || st.size <= OPEN_ARTIFACT_LOG_MAX_BYTES) return
    const buf = readFileSync(logFile)
    const tail = buf.subarray(Math.max(0, buf.length - OPEN_ARTIFACT_LOG_KEEP_BYTES))
    const newline = tail.indexOf(0x0a)
    writeFileSync(logFile, newline >= 0 && newline + 1 < tail.length ? tail.subarray(newline + 1) : tail)
  } catch { /* ignore log rotation error */ }
}

/**
 * Spawn Open Artifact daemon using crux's verified standalone Node runtime.
 * Never sets ELECTRON_RUN_AS_NODE and hides console windows on Windows.
 */
export function spawnManagedOpenArtifactDaemon(input: SpawnManagedDaemonInput): ChildProcess {
  const cleanEnv: NodeJS.ProcessEnv = { ...input.env }
  delete cleanEnv.ELECTRON_RUN_AS_NODE
  delete cleanEnv.NODE_OPTIONS
  delete cleanEnv.NODE_PATH

  mkdirSync(dirname(input.logFile), { recursive: true })
  trimOversizedLog(input.logFile)
  const logFd = openSync(input.logFile, 'a')
  try {
    const child = spawn(input.nodePath, [input.bin, ...input.args], {
      env: cleanEnv,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
      detached: false
    })
    child.unref()
    return child
  } finally {
    closeSync(logFd)
  }
}
