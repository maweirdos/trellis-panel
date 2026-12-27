/** Explicit, pinned adapter provisioning. Discovery and Start never install. */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { getUserDataPath, isPackagedApp, showHostOpenDialog } from '@main/platform/host-env'
import { resolveNodeRuntime, validateNodeExecutable, type NodeExecutable, type NodeRuntime } from '@main/platform/managed-node'
import { piEngineAvailable, piEngineEntry, piRuntimeDefinition } from '@main/services/pi/catalog'
import { PI_VERSION } from '@main/services/pi/protocol'
import { getSettings, setSettings } from '@main/services/store'
import { acpExtraArgv, acpLaunchEnvironment, acpProcessEnv, acpSpawnEnv, resolveAcpLaunchOptions } from '@shared/acp-launch-options'
import { ipcFail, IpcErrorCode, type IpcFail } from '@shared/ipc-errors'
import type {
  AcpAgentConfig,
  AcpAgentStatus,
  AcpCliUpdateStatus,
  AcpRuntimeSetupPhase,
  AcpRuntimeSetupProgress,
  Settings,
  AcpRuntimeDefaults,
} from '@shared/types'
import {
  fetchLatestAntigravityVersion,
  isAntigravityStandardInstallPath,
  MIN_ANTIGRAVITY_ACP_VERSION,
  normalizeAntigravityVersion,
} from './antigravity-startup'
import { builtinCli, findExecutable, regularFile, resolveAntigravityExecutableFor, resolveZcodeExecutableFor } from './builtin-executables'
import { builtinRuntimeEnvironment, resolveAdapterEntry, resolveBuiltinAcpLaunch, selectedPiCli, validateBuiltinAcpLaunch, validatePiSetup } from './builtin-launch'
import { discoverLocalProviders, localProviderLaunchEnvironment, resolveAdmittedLocalProvider } from './local-providers'
import { inspectManagedRuntime, MANAGED_RUNTIME_RECEIPT, MANAGED_RUNTIME_SETUP_TIMEOUT_MS, prepareManagedStagingDirectory, promoteStagedDirectory, removeDirectoryQuietly, type ManagedRuntimeInspection } from './managed-runtime-installation'
import { acpDataPath, writeJson } from './metadata'
import { compareReleaseVersions, openCodeRelease, OPENCODE_V2_VERSION, parseReleaseVersion } from './native-releases'
import { openCodeInstallConflict, openCodeNpmEntry, resolveOpenCodeExecutable } from './opencode-executable'
import { ACP_PRESETS, CLI_UPDATE_TARGETS, MANAGED_ADAPTERS, isAcpPresetId, isCliUpdateTargetId, type AcpPresetId, type CliUpdateTargetId, type ManagedAdapterId } from './runtime-catalog'
import { BUILTINS, BUNDLED, NATIVES, isBuiltinAcpPreset, isManaged, isNative, isBundled, runtimeProtocolVersions, isSupportedRuntimeSnapshot as supportsRuntimeSnapshot, type BuiltinId, type NativeId, type BundledId } from './runtime-definitions'
import { applyRuntimeVerification, hasRuntimeVerification, readRuntimeVerificationHistory, runtimeVerificationEvidenceForLaunch, runtimeVerificationIdentity } from './runtime-verification'
import { errorMessage, objectValue } from './types'
import { resolveZcodeInstallation } from './zcode-installation'
import { prepareBundledZcodeStartup } from './zcode-startup'

export { BUILTINS, findExecutable, resolveAdapterEntry }

export function isSupportedRuntimeSnapshot(config: AcpAgentConfig): boolean {
  return supportsRuntimeSnapshot(config, getUserDataPath())
}

export const NATIVE_TOOLS_DIAGNOSTIC = '工具由适配器原生能力提供；ACP 客户端文件和终端回调未启用，实际工具以该适配器报告和运行结果为准。'
export const LEGACY_CUSTOM_RUNTIME_ERROR = '旧自定义执行引擎已停用，无法继续执行、启动或恢复；原会话和配置仍可查看，请选择受支持的执行引擎创建新会话'

const setups = new Map<string, Promise<{ ok: true; agents: AcpAgentStatus[] } | IpcFail>>()
const setupProgress = new Map<string, AcpRuntimeSetupProgress>()
const SETUP_LOG_LIMIT = 80
const SETUP_LINE_MAX_CHARS = 300
const SETUP_HISTORY_TTL_MS = 10 * 60_000
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const NPM_ERROR_LINE_RE = /(?:npm\s+(?:ERR!|error)|^ERR!|\b(?:EACCES|EPERM|ETIMEDOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|E404|E403|EBUSY)\b)/i
let lastProbe: Promise<AcpAgentStatus[]> | undefined
let lastDiscoveryIdentity: string | undefined
let probeInFlight: Promise<AcpAgentStatus[]> | undefined
let probeQueriesRegistry = false
let inventoryFinishedAt = 0
const LOCAL_INVENTORY_TTL_MS = 1000
const LATEST_VERSION_TTL_MS = 10 * 60_000
const NPM_PREFIX_TTL_MS = 5 * 60_000
const latestVersions = new Map<string, { checkedAt: number; version?: string }>()
const npmGlobalPrefixes = new Map<string, { checkedAt: number; prefix?: string }>()
type DiscoveryRead<T> = { pending: boolean; value: Promise<T> }
const runtimeVersions = new Map<string, DiscoveryRead<string | undefined>>()
const inventoryNodeChecks = new Map<string, DiscoveryRead<NodeExecutable>>()
const CMD_META = /([()\][%!^"`<>&|;, *?])/g

function batchArgument(value: string, doubleEscape: boolean): string {
  const quoted = `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`.replace(CMD_META, '^$1')
  return doubleEscape ? quoted.replace(CMD_META, '^$1') : quoted
}

/** Node ≥18 拒绝直接 spawn Windows 批处理 shim（EINVAL）：与 acpx 同款经 cmd.exe /d /s /c 包装。
 * 持久 stdio（connection-probe）与 execFile（run()）共用同一条包装策略。 */
export function batchShell(executable: string, args: string[]): { target: string; argv: string[]; batch: boolean } {
  const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)
  const target = batch ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : executable
  const doubleEscape = /node_modules[\\/].bin[\\/][^\\/]+\.cmd$/i.test(executable)
  const command = batch ? [executable.replace(CMD_META, '^$1'), ...args.map(value => batchArgument(value, doubleEscape))].join(' ') : ''
  const argv = batch ? ['/d', '/s', '/c', `"${command}"`] : args
  return { target, argv, batch }
}

function run(executable: string, args: string[], timeout = 5000, env?: NodeJS.ProcessEnv): Promise<string> {
  const { target, argv, batch } = batchShell(executable, args)
  return new Promise((resolve, reject) => execFile(target, argv, {
    ...(env ? { env } : {}),
    windowsHide: true,
    windowsVerbatimArguments: batch,
    timeout,
    maxBuffer: 1024 * 1024,
  }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())))
}

async function externalNode({ sqlite = false, npm = false }: { sqlite?: boolean; npm?: boolean } = {}): Promise<NodeRuntime> {
  return externalNodeFor(getSettings().acp, { sqlite, npm })
}

function inventoryNodeValidator(refresh: boolean): typeof validateNodeExecutable {
  return (path, options = {}) => {
    const file = statSync(path, { bigint: true })
    const key = JSON.stringify([realpathSync.native(path), options.sqlite === true,
      ...[file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs, file.birthtimeNs].map(String),
      process.env.PATH ?? process.env.Path, process.env.SystemRoot, process.env.NODE_SKIP_PLATFORM_CHECK])
    return cachedDiscoveryRead(inventoryNodeChecks, key, refresh, () => validateNodeExecutable(path, options))
      .then(node => ({ path, version: node.version }))
  }
}

async function externalNodeFor(settings: Settings['acp'], { sqlite = false, npm = false, discoveryRefresh }: { sqlite?: boolean; npm?: boolean; discoveryRefresh?: boolean } = {}): Promise<NodeRuntime> {
  return resolveNodeRuntime({
    explicitPath: settings?.nodePath,
    resourcesPath: isPackagedApp() ? process.resourcesPath : undefined,
    pathNode: findExecutable(process.platform === 'win32' ? 'node.exe' : 'node'),
    sqlite,
    validate: discoveryRefresh === undefined ? undefined : inventoryNodeValidator(discoveryRefresh),
    accepts: npm ? path => !!npmCliFor(path) : undefined
  })
}

/** 选定 Node 旁的 npm-cli.js：Windows 布局与 POSIX 全局布局两种（managed 安装与 native 一键安装共用）。 */
function npmCliFor(nodePath: string): string | undefined {
  return [join(dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dirname(nodePath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find(regularFile)
}

function inspectInstalledManaged(id: ManagedAdapterId): ManagedRuntimeInspection {
  const spec = MANAGED_ADAPTERS[id]
  return inspectManagedRuntime(id, acpDataPath('runtimes', id, spec.version))
}

function installedEntry(id: BuiltinId): string | undefined {
  const inspection = inspectInstalledManaged(id)
  return inspection.status === 'ready' ? inspection.entry : undefined
}

export function runtimeDefinitions(): AcpAgentConfig[] {
  return runtimeDefinitionsFor(getSettings().acp)
}

/** A provenance-free old snapshot cannot be attributed to a builtin when that ID was overridden. */
export function isRuntimeSnapshotAvailable(config: AcpAgentConfig): boolean {
  return isSupportedRuntimeSnapshot(config) && (config.launchKind !== undefined
    || !getSettings().acp?.agents?.some(item => item.id === config.id))
}

function runtimeDefinitionsFor(settings: Settings['acp']): AcpAgentConfig[] {
  const overrides = settings?.agents ?? []
  const items: AcpAgentConfig[] = [
    piRuntimeDefinition,
    ...Object.entries(BUILTINS).map(([id, spec]) => ({ id, name: spec.name, command: `${spec.packageName}@${spec.version}`, enabled: true, launchKind: 'managed' as const })),
    ...Object.entries(NATIVES).map(([id, spec]) => ({ id, name: spec.name, command: [spec.commandName, ...spec.launchArgs].join(' '), enabled: true, launchKind: 'native' as const })),
    ...Object.entries(BUNDLED).map(([id, spec]) => ({ id, name: spec.name, command: spec.adapter, enabled: true, launchKind: 'bundled' as const }))
  ]
  for (const config of overrides) {
    // Retire only the old auto-generated diagnostic fixture, including saved copies.
    if (config.id === 'mock' && config.name === '诊断 Mock（开发专用）' && config.command === 'diagnostic fixture'
      && config.args?.length === 2 && config.args[1] === '--serve'
      && /[\\/]scripts[\\/]smoke[\\/]acp-mock-agent\.mjs$/i.test(config.args[0])) continue
    const index = items.findIndex((item) => item.id === config.id)
    // Keep a disabled identity marker so a legacy override cannot resolve to a same-ID builtin.
    const custom = { ...config, launchKind: 'custom' as const }
    if (index >= 0) items[index] = custom
    else items.push(custom)
  }
  for (const provider of discoverLocalProviders(getUserDataPath())) {
    items.push({
      id: provider.id,
      name: provider.name,
      command: `${provider.agentId} · ${provider.name}`,
      enabled: provider.enabled,
      launchKind: 'local',
      executable: provider.executable,
      args: provider.argv,
      env: provider.env
    })
  }
  return items
}

/** 宽松读取 CLI --version 输出中的首个合法版本号 token，兼容前缀（如 `2.1.330 (Claude Code)`）与后缀（如 `codex-cli 0.177.4`）格式。 */
function versionToken(output: string): string | undefined {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    for (const rawToken of line.split(/\s+/)) {
      const candidate = rawToken.replace(/^v(?=\d)/i, '').replace(/^[([]+|[)\],.;:]+$/g, '')
      if (parseReleaseVersion(candidate)) return candidate
    }
    const fallback = line.split(/\s+/).at(-1)?.replace(/^v(?=\d)/i, '')
    if (fallback && /^\d[\w.\-+]*$/.test(fallback)) return fallback
  }
  return undefined
}

/** Keys include the physical file identity. Only a full scan executes a known
 * binary again. Launch admission and connection tests bypass this cache. */
async function cachedDiscoveryRead<T>(cache: Map<string, DiscoveryRead<T>>, key: string, refresh: boolean, read: () => Promise<T>): Promise<T> {
  const cached = cache.get(key)
  if (cached && (cached.pending || !refresh)) return cached.value
  const entry = { pending: true, value: read() }
  cache.delete(key)
  cache.set(key, entry)
  while (cache.size > 64) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  try { return await entry.value }
  catch (error) { if (cache.get(key) === entry) cache.delete(key); throw error }
  finally { entry.pending = false }
}

async function runtimeVersion(
  source: string,
  executable: string,
  args: string[],
  refresh: boolean,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const key = JSON.stringify([source, executable, args])
  // Even --version can initialize a complete CLI and its child processes.
  if (!refresh) return runtimeVersions.get(key)?.value
  return cachedDiscoveryRead(runtimeVersions, key, refresh,
    () => run(executable, args, 5000, env).then(versionToken, () => undefined))
}

function nativeExecutableFor(id: NativeId, settings: Settings['acp']): { path: string; manual: boolean } | undefined {
  const manual = settings?.nativePaths?.[id]
  if (id === 'opencode') return resolveOpenCodeExecutable(manual, process.env)
  const env = acpSpawnEnv(process.env, acpProcessEnv(settings?.runtimeDefaults?.[id] ?? {}, process.platform), process.platform)
  if (id === 'antigravity') return resolveAntigravityExecutableFor(manual, env)
  if (manual) return isAbsolute(manual) && regularFile(manual) ? { path: manual, manual: true } : undefined
  const auto = findExecutable(NATIVES[id].commandName, env)
  return auto ? { path: auto, manual: false } : undefined
}

function nativeSourceIdentity(config: AcpAgentConfig, settings: Settings['acp'], detected: { path: string } | undefined, node?: NodeRuntime): string {
  const files = detected ? [detected.path] : []
  if (detected && isBuiltinAcpPreset(config)) {
    const cli = builtinCli(config.id, detected.path)
    files.push(cli.entry)
    if (cli.manifest) files.push(cli.manifest)
  }
  if (node) files.push(node.path)
  return runtimeVerificationIdentity(config, files, {
    nativePath: settings?.nativePaths?.[config.id], nodePath: settings?.nodePath, runtimeDefaults: settings?.runtimeDefaults?.[config.id],
  })
}

async function installedNativeVersion(id: NativeId, path: string): Promise<string | undefined> {
  if (isAcpPresetId(id)) {
    const cli = builtinCli(id, path)
    if (cli.version || id === 'pi-acp') return cli.version
  }
  const env = id === 'antigravity'
    ? { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', NO_BROWSER: 'true' }
    : undefined
  const raw = versionToken(await run(path, ['--version'], 5000, env))
  return id === 'antigravity' ? normalizeAntigravityVersion(raw) : raw
}

async function latestAntigravityVersion(source: string, queryRegistry: boolean): Promise<string | undefined> {
  const key = JSON.stringify(['antigravity-manifest', process.platform, process.arch, source])
  const cached = latestVersions.get(key)
  if (!queryRegistry) return cached && Date.now() - cached.checkedAt < LATEST_VERSION_TTL_MS ? cached.version : undefined
  const version = await fetchLatestAntigravityVersion()
  latestVersions.set(key, { checkedAt: Date.now(), version })
  if (latestVersions.size > 64) {
    const oldest = latestVersions.keys().next().value
    if (oldest !== undefined) latestVersions.delete(oldest)
  }
  return version
}

/** Registry evidence belongs to the selected executable, Node and package, never just a Runtime ID. */
async function latestNativeVersion(packageName: string, source: string, node: NodeRuntime | undefined, queryRegistry: boolean): Promise<string | undefined> {
  if (!node) return undefined
  const key = JSON.stringify([packageName, node.path, source])
  const cached = latestVersions.get(key)
  if (!queryRegistry) return cached && Date.now() - cached.checkedAt < LATEST_VERSION_TTL_MS ? cached.version : undefined
  let version: string | undefined
  try {
    const npmCli = npmCliFor(node.path)
    if (npmCli) {
      const candidate = await run(node.path, [npmCli, 'view', packageName, 'version'], 8000)
      if (parseReleaseVersion(candidate)) version = candidate
    }
  } catch { /* Registry failure is unknown; do not retain a previous successful result. */ }
  latestVersions.set(key, { checkedAt: Date.now(), version })
  if (latestVersions.size > 64) {
    const oldest = latestVersions.keys().next().value
    if (oldest !== undefined) latestVersions.delete(oldest)
  }
  return version
}

async function cachedNpmGlobalPrefix(node: NodeRuntime | undefined, force = false): Promise<string | undefined> {
  if (!node) return undefined
  const npmCli = npmCliFor(node.path)
  if (!npmCli) return undefined
  const key = JSON.stringify([node.path, process.env.npm_config_prefix ?? '', process.env.PREFIX ?? ''])
  const cached = npmGlobalPrefixes.get(key)
  if (!force && cached && Date.now() - cached.checkedAt < NPM_PREFIX_TTL_MS) return cached.prefix
  let prefix: string | undefined
  try {
    const output = await run(node.path, [npmCli, 'prefix', '-g'], 8000)
    if (isAbsolute(output)) prefix = output
  } catch { /* Unknown prefix leaves auto-update disabled. */ }
  npmGlobalPrefixes.set(key, { checkedAt: Date.now(), prefix })
  if (npmGlobalPrefixes.size > 16) {
    const oldest = npmGlobalPrefixes.keys().next().value
    if (oldest !== undefined) npmGlobalPrefixes.delete(oldest)
  }
  return prefix
}

function readNpmGlobalPackageVersion(executablePath: string, packageName: string): string | undefined {
  const segments = packageName.split('/')
  const dir = dirname(executablePath)
  const candidates = [
    join(dir, 'node_modules', ...segments, 'package.json'),
    join(dir, '..', 'lib', 'node_modules', ...segments, 'package.json'),
  ]
  for (const manifestPath of candidates) {
    if (!regularFile(manifestPath)) continue
    try {
      const stat = statSync(manifestPath)
      if (stat.size <= 0 || stat.size > 512 * 1024) continue
      const parsed = objectValue(JSON.parse(readFileSync(manifestPath, 'utf8')))
      if (parsed.name === packageName && typeof parsed.version === 'string' && parseReleaseVersion(parsed.version)) {
        return parsed.version
      }
    } catch { /* Fall back to CLI --version. */ }
  }
  return undefined
}

function resolveManagedCliExecutable(
  targetId: CliUpdateTargetId,
  settings: Settings['acp']
): { path: string; manual: boolean } | undefined {
  const spec = CLI_UPDATE_TARGETS[targetId]
  const overridePath = process.env[spec.envOverrideKey]
  if (overridePath) {
    return isAbsolute(overridePath) && regularFile(overridePath) ? { path: overridePath, manual: true } : undefined
  }
  const env = acpSpawnEnv(process.env, acpProcessEnv(settings?.runtimeDefaults?.[spec.runtimeId] ?? {}, process.platform), process.platform)
  const auto = findExecutable(spec.commandName, env)
  return auto ? { path: auto, manual: false } : undefined
}

function npmGlobalBinTargets(prefix: string, commandName: string): string[] {
  const binDirectory = process.platform === 'win32' ? prefix : join(prefix, 'bin')
  return (process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''])
    .map(suffix => join(binDirectory, `${commandName}${suffix}`))
}

async function probeCliUpdate(
  targetId: CliUpdateTargetId,
  settings: Settings['acp'],
  node: NodeRuntime | undefined,
  refresh: boolean
): Promise<AcpCliUpdateStatus | undefined> {
  const spec = CLI_UPDATE_TARGETS[targetId]
  const detected = resolveManagedCliExecutable(targetId, settings)
  if (!detected) return undefined
  let fileIdentity = detected.path
  try {
    const st = statSync(detected.path, { bigint: true })
    fileIdentity = JSON.stringify([realpathSync.native(detected.path), String(st.size), String(st.mtimeNs)])
  } catch { /* Keep lexical path fallback. */ }
  const sourceIdentity = JSON.stringify([targetId, fileIdentity, node?.path ?? ''])
  const currentVersion = readNpmGlobalPackageVersion(detected.path, spec.npmPackage)
    ?? await runtimeVersion(sourceIdentity, detected.path, ['--version'], refresh)
  const validCurrent = parseReleaseVersion(currentVersion) ? currentVersion : undefined
  const latestVersion = validCurrent
    ? await latestNativeVersion(spec.npmPackage, sourceIdentity, node, refresh)
    : undefined
  const comparison = compareReleaseVersions(validCurrent, latestVersion)
  const status: AcpCliUpdateStatus['status'] = comparison === undefined
    ? 'unknown'
    : comparison < 0
      ? 'available'
      : comparison === 0
        ? 'current'
        : 'ahead'
  const prefix = await cachedNpmGlobalPrefix(node)
  const belongsToNpm = Boolean(prefix && !detected.manual && npmGlobalBinTargets(prefix, spec.commandName).some(target => sameExecutable(detected.path, target)))
  const blockedReason = detected.manual
    ? `已通过 ${spec.envOverrideKey} 指定自定义路径，请使用原安装方式更新`
    : !validCurrent
      ? refresh ? '无法核实当前 CLI 版本，请使用原安装方式更新' : '点击探测查看本机版本与可用更新'
      : !node || !npmCliFor(node.path)
        ? '未找到包含 npm 的独立 Node.js，请先配置 Node 路径'
        : !belongsToNpm
          ? `当前 ${spec.name} CLI 不属于所选 npm 全局安装目录，请使用原安装方式更新`
          : undefined
  return {
    targetId,
    name: spec.name,
    packageName: spec.npmPackage,
    ...(validCurrent ? { currentVersion: validCurrent } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    status,
    canAutoUpdate: !blockedReason && status !== 'ahead',
    ...(blockedReason ? { blockedReason } : {}),
    executablePath: detected.path,
  }
}

export function resolveZcodeExecutable(): { path: string; manual: boolean } | undefined {
  const settings = getSettings().acp
  const env = acpSpawnEnv(process.env, acpProcessEnv(settings?.runtimeDefaults?.zcode ?? {}, process.platform), process.platform)
  return resolveZcodeExecutableFor(settings?.nativePaths?.zcode, env)
}

async function probeBuiltin(config: AcpAgentConfig & { id: AcpPresetId }, settings: Settings['acp'], node: NodeRuntime | undefined, refresh: boolean): Promise<AcpAgentStatus> {
  const base = { ...config, runtimeId: config.id, checkedAt: Date.now(), setupRequired: false }
  const manual = settings?.nativePaths?.[config.id]
  const userData = getUserDataPath()
  try {
    const launch = resolveBuiltinAcpLaunch(userData, config.id)
    const { cli, pi, identity } = launch
    await validateBuiltinAcpLaunch(launch, inventoryNodeValidator(refresh))
    const rawVersion = cli.version ?? (config.id === 'pi-acp' ? undefined : await runtimeVersion(
      identity,
      cli.script ? launch.command : cli.entry,
      cli.script ? [cli.entry, '--version'] : ['--version'],
      refresh,
      config.id === 'antigravity' ? launch.env : undefined,
    ))
    const version = config.id === 'antigravity' ? normalizeAntigravityVersion(rawVersion) : rawVersion
    const npmPackage = config.id === 'zcode' ? undefined : NATIVES[config.id].npmPackage
    const latestVersion = config.id === 'zcode'
      ? undefined
      : config.id === 'antigravity'
        ? await latestAntigravityVersion(identity, refresh)
        : npmPackage
          ? await latestNativeVersion(npmPackage, identity, node, refresh)
          : undefined
    if (resolveBuiltinAcpLaunch(userData, config.id).identity !== identity) throw new Error('启动来源已变化，请重新探测')
    const comparison = compareReleaseVersions(version, latestVersion)
    const antigravityDetected = config.id === 'antigravity' ? nativeExecutableFor('antigravity', settings) : undefined
    const antigravityManual = Boolean(manual || antigravityDetected?.manual)
    const antigravityStandard = config.id === 'antigravity' && !antigravityManual && isAntigravityStandardInstallPath(cli.path, launch.env)
    const antigravityTooOld = config.id === 'antigravity' && version !== undefined
      && (compareReleaseVersions(version, MIN_ANTIGRAVITY_ACP_VERSION) ?? 0) < 0
    const setupBlockedReason = config.id === 'zcode' ? undefined
      : config.id === 'antigravity'
        ? antigravityManual ? '自定义路径的程序请使用原安装方式升级，再重新探测'
          : !antigravityStandard ? '当前 Antigravity CLI 不属于官方标准可写安装目录，请使用原安装方式更新'
            : !parseReleaseVersion(version) ? refresh ? '无法核实程序版本，请使用原安装方式更新' : '点击探测查看本机版本和可用更新'
              : undefined
        : manual ? '自定义路径的程序请使用原安装方式升级，再重新探测'
          : !parseReleaseVersion(version) ? refresh ? '无法核实程序版本，请使用原安装方式更新' : '点击探测查看本机版本和可用更新' : undefined
    const updateStatus: AcpAgentStatus['updateStatus'] = comparison === undefined ? 'unknown'
      : comparison < 0 ? 'available' : comparison === 0 ? 'current' : 'ahead'
    const diagnostics = [
      `${manual || (config.id === 'zcode' && resolveZcodeExecutable()?.manual) || antigravityManual ? '手动指定' : '自动检测'} · ${config.name} · ${cli.path}`,
      ...(cli.path === cli.entry ? [] : [`入口文件 · ${cli.entry}`]),
      ...(pi ? [`Pi CLI · ${pi.path}${pi.version ? `（v${pi.version}）` : ''}`] : []),
      ...(antigravityTooOld ? [`当前 agy 版本（v${version}）低于 ${MIN_ANTIGRAVITY_ACP_VERSION}，请升级后使用完整 ACP 模型目录`] : []),
      ...(config.id === 'zcode' ? settings?.zcode?.adapter === 'community'
        ? [`社区适配器 · ${MANAGED_ADAPTERS.zcode.packageName}@${MANAGED_ADAPTERS.zcode.version}`]
        : [`内置适配器 · ${resolveAdapterEntry()}`, settings?.zcode?.enableAutomationTools ? '自动化计划工具已启用' : '自动化计划工具已禁用'] : []),
      ...(setupBlockedReason ? [setupBlockedReason] : []), NATIVE_TOOLS_DIAGNOSTIC,
    ]
    return { ...base, nodePath: launch.node, available: !antigravityTooOld, health: antigravityTooOld ? 'incompatible' : 'not_checked', adapterVersion: version,
      ...(config.id === 'zcode' ? {} : { latestVersion, updateStatus }),
      setupBlockedReason, diagnostics }
  } catch (error) {
    const reason = errorMessage(error)
    const missingAdapter = config.id === 'zcode' && (settings?.zcode?.adapter === 'community'
      ? inspectInstalledManaged('zcode').status !== 'ready' : !resolveAdapterEntry())
    return { ...base, available: false, health: missingAdapter ? 'adapter_missing' : 'executable_missing',
      setupBlockedReason: config.id === 'antigravity'
        ? (manual ? reason : '请先在终端运行官方安装脚本安装 agy，或配置已安装的 agy 路径')
        : manual || config.id === 'pi-acp' && nativeExecutableFor(config.id, settings) && selectedPiCli(settings) ? reason : undefined,
      diagnostics: [reason, ...(manual ? [`指定路径 · ${manual}`] : []), NATIVE_TOOLS_DIAGNOSTIC] }
  }
}

async function probe(queryRegistry: boolean, settings: Settings['acp'], definitions: AcpAgentConfig[]): Promise<AcpAgentStatus[]> {
  let node: NodeRuntime | undefined
  let nodeError = ''
  try { node = await externalNodeFor(settings, { discoveryRefresh: queryRegistry }) } catch (error) { nodeError = errorMessage(error) }
  return Promise.all(definitions.map(async (config): Promise<AcpAgentStatus> => {
    const base = { ...config, runtimeId: config.id, checkedAt: Date.now(), nodePath: node?.path }
    if (!isSupportedRuntimeSnapshot(config)) {
      const reason = config.launchKind === 'local' ? config.enabled ? '本地 ACP 启动来源已变化或不可用，请重新核对登记' : '本地 ACP 已停用' : LEGACY_CUSTOM_RUNTIME_ERROR
      return { ...base, available: false, health: 'executable_missing', setupRequired: false,
        setupBlockedReason: reason, diagnostics: [reason] }
    }
    if (config.launchKind === 'local') {
      return { ...base, available: true, health: 'not_checked', setupRequired: false,
        diagnostics: [`本地 ACP provider：${config.executable}`, '启动、恢复和交接时会重新校验文件身份；连接检查仅发送 initialize'] }
    }
    if (config.id === 'pi' && config.launchKind === 'sdk') {
      const compatible = !!node && Number(node.version.slice(1).split('.')[0]) >= 24 || !!node && /^v22\.(?:19|[2-9]\d)\./.test(node.version)
      return { ...base, available: compatible && piEngineAvailable(), health: !compatible ? 'executable_missing' : !piEngineAvailable() ? 'adapter_missing' : 'not_checked',
        adapterVersion: PI_VERSION, setupRequired: false, diagnostics: [compatible ? `Node ${node?.version}；Pi SDK ${PI_VERSION} 随应用提供` : nodeError || 'Pi 需要 Node >=22.19',
          'Pi 使用原生 SDK 而非 ACP v2；ACP provider 矩阵中保持未验证，不能凭安装状态可用'] }
    }
    if (isManaged(config)) {
      const inspection = inspectInstalledManaged(config.id)
      const entry = inspection.status === 'ready' ? inspection.entry : undefined
      const cliTargetId: CliUpdateTargetId | undefined = config.id === 'codex'
        ? 'codex-cli'
        : config.id === 'claude'
          ? 'claude-cli'
          : undefined
      const cliUpdate = cliTargetId ? await probeCliUpdate(cliTargetId, settings, node, queryRegistry) : undefined
      const adapterLine = inspection.status === 'ready'
        ? '适配器已安装；认证和 ACP v2 就绪状态将在启动时验证'
        : inspection.status === 'incomplete'
          ? `检测到不完整的本地安装（${inspection.issue}），请重新点击安装修复`
          : '请显式安装此 Runtime；启动不会自动下载'
      return { ...base, available: !!node && !!entry, health: !node ? 'executable_missing' : !entry ? 'adapter_missing' : 'not_checked',
        adapterVersion: BUILTINS[config.id].version, setupRequired: !entry,
        ...(cliUpdate ? { cliUpdate } : {}),
        diagnostics: [nodeError || `Node ${node?.version}；ACP v2 运行时`, adapterLine, NATIVE_TOOLS_DIAGNOSTIC] }
    }
    if (isBuiltinAcpPreset(config)) return probeBuiltin(config, settings, node, queryRegistry)
    if (isNative(config) && config.id === 'opencode') {
      const spec = NATIVES[config.id]
      if (process.env.CRUX_OPENCODE_SERVER_URL) {
        const hasPassword = !!(process.env.OPENCODE_PASSWORD ?? process.env.OPENCODE_SERVER_PASSWORD)
        const reason = '已指定 OpenCode 本机 HTTP 服务，无需安装 CLI'
        return { ...base, openCodeServerConfigured: true, available: hasPassword, health: hasPassword ? 'not_checked' : 'auth_required',
          setupRequired: false, setupBlockedReason: reason, diagnostics: [reason, hasPassword ? '请刷新模型目录检查连接' : '未配置服务密码'] }
      }
      const manual = settings?.nativePaths?.[config.id] || process.env.OPENCODE_EXECUTABLE
      const detected = nativeExecutableFor(config.id, settings)
      if (!detected) {
        const reason = manual ? '指定路径不可用，请重新选择 OpenCode CLI'
          : openCodeInstallConflict(process.env) ? '已有 OpenCode 命令，无法确认版本，请指定 2.x CLI 可执行文件' : undefined
        return { ...base, available: false, health: 'executable_missing', setupRequired: !reason,
          setupBlockedReason: reason, diagnostics: [reason ?? spec.missingHint] }
      }
      const source = nativeSourceIdentity(config, settings, detected, node)
      const version = await runtimeVersion(source, detected.path, ['--version'], queryRegistry)
      const release = openCodeRelease(version)
      const target = `${spec.npmPackage}@${spec.version}`
      const registryVersion = release?.major === 2 && !detected.manual
        ? await latestNativeVersion(target, source, node, queryRegistry) : undefined
      const latestVersion = registryVersion === spec.version ? registryVersion : undefined
      if (source !== nativeSourceIdentity(config, settings, nativeExecutableFor(config.id, settings), node)) {
        return { ...base, available: false, health: 'not_checked', setupRequired: false, updateStatus: 'unknown',
          setupBlockedReason: '程序路径或文件已变化，请重新探测', diagnostics: ['程序路径或文件已变化，请重新探测'] }
      }
      const issue = version && release?.major !== 2 ? '原生 HTTP 驱动需要 OpenCode 2.x，请指定兼容版本'
        : !version && queryRegistry ? '无法核实 OpenCode 版本，请检查 CLI 安装' : undefined
      const comparison = compareReleaseVersions(version, latestVersion)
      return { ...base, available: !issue, health: issue ? version ? 'incompatible' : 'launch_error' : 'not_checked',
        setupRequired: false, adapterVersion: version, releaseChannel: release?.channel, latestVersion,
        updateStatus: comparison === undefined ? 'unknown' : comparison < 0 ? 'available' : comparison > 0 ? 'ahead' : 'current',
        setupBlockedReason: issue ?? (detected.manual ? '指定路径的程序请使用原安装方式更新' : !version ? '请先探测本机版本' : undefined),
        diagnostics: [`${detected.manual ? '手动指定' : '自动检测'} · OpenCode · ${detected.path}`,
          issue ?? '使用原生 HTTP 服务，请刷新模型目录检查连接'] }
    }
    return { ...base, available: false, health: 'executable_missing', setupRequired: false, diagnostics: [LEGACY_CUSTOM_RUNTIME_ERROR] }
  }))
}

export async function listAcpAgents(refresh = false): Promise<{ ok: true; agents: AcpAgentStatus[] }> {
  const settings = structuredClone(getSettings().acp)
  const definitions = runtimeDefinitionsFor(settings)
  const discoveryIdentity = JSON.stringify({ definitions, nodePath: settings?.nodePath, nativePaths: settings?.nativePaths, zcode: settings?.zcode, runtimeDefaults: settings?.runtimeDefaults })
  const sameInventory = lastDiscoveryIdentity === discoveryIdentity
  if (refresh && sameInventory && probeInFlight && !probeQueriesRegistry) {
    await probeInFlight
    return listAcpAgents(true)
  }
  if (!lastProbe || !sameInventory || !probeInFlight && (refresh || Date.now() - inventoryFinishedAt >= LOCAL_INVENTORY_TTL_MS)) {
    lastDiscoveryIdentity = discoveryIdentity
    const request = probe(refresh, settings, definitions).then((agents) => {
      if (lastProbe === request) inventoryFinishedAt = Date.now()
      return agents
    }).catch((error) => { if (lastProbe === request) lastProbe = undefined; throw error }).finally(() => {
      if (probeInFlight === request) probeInFlight = undefined
    })
    lastProbe = request
    probeInFlight = request
    probeQueriesRegistry = refresh
  }
  const agents = await lastProbe
  const currentDiscoveryIdentity = (): string => {
    const current = getSettings().acp
    return JSON.stringify({ definitions: runtimeDefinitions(), nodePath: current?.nodePath, nativePaths: current?.nativePaths, zcode: current?.zcode, runtimeDefaults: current?.runtimeDefaults })
  }
  if (currentDiscoveryIdentity() !== discoveryIdentity) return listAcpAgents(refresh)
  const history = readRuntimeVerificationHistory()
  const verified = await Promise.all(agents.map(async agent => {
    if (agent.id === 'opencode' && isNative(agent)) return agent
    const checkHistory = history.size > 0 && agent.launchKind !== 'sdk' && agent.available
    if (!isSupportedRuntimeSnapshot(agent) || (!checkHistory && !hasRuntimeVerification(agent.id))) return agent
    const current = definitions.find(config => config.id === agent.id)
    if (!current) return agent
    // Reconstruct the same launch identity without re-running Node for every
    // verified agent on every focus event and every status read.
    const launch = await runtimeLaunchSnapshot(current, 'inventory')
    if (currentDiscoveryIdentity() !== discoveryIdentity) return agent
    return applyRuntimeVerification(agent, launch.identity, history)
  }))
  if (currentDiscoveryIdentity() !== discoveryIdentity) return listAcpAgents(refresh)
  return { ok: true, agents: verified }
}

/** Capture the exact argv, including failed resolution. Only inventory can reuse Node validation. */
export async function runtimeLaunchSnapshot(config: AcpAgentConfig, purpose: 'launch' | 'inventory' = 'launch'): Promise<{
  identity: string; argv?: string[]; baseArgv?: string[]; env?: Record<string, string>; error?: string
}> {
  const settings = getSettings().acp
  const selection = { nodePath: settings?.nodePath, nativePath: settings?.nativePaths?.[config.id],
    runtimeDefaults: settings?.runtimeDefaults?.[config.id],
    enableAutomationTools: config.launchKind === 'bundled' ? settings?.zcode?.enableAutomationTools === true : undefined }
  try {
    if (isBuiltinAcpPreset(config)) {
      const userData = getUserDataPath()
      const launch = resolveBuiltinAcpLaunch(userData, config.id)
      if (purpose === 'launch') {
        await validateBuiltinAcpLaunch(launch)
        if (resolveBuiltinAcpLaunch(userData, config.id).identity !== launch.identity) throw new Error('启动来源已变化，请重新探测')
      }
      const argv = [launch.command, ...launch.args]
      return { identity: runtimeVerificationIdentity(config, argv, { builtinIdentity: launch.identity }),
        argv, baseArgv: [launch.command, ...launch.baseArgs], env: launch.env }
    }
    const defaults = resolveAcpLaunchOptions(selection.runtimeDefaults, undefined, process.platform)
    if (config.launchKind === 'sdk' && defaults.args?.length) throw new Error('Pi SDK 不支持额外启动参数；请清除执行引擎的参数后重试')
    const resolveNode = purpose === 'inventory'
      ? (options: { sqlite?: boolean } = {}) => externalNodeFor(settings, { ...options, discoveryRefresh: false })
      : externalNode
    const baseArgv = await resolveLaunchArgv(config, resolveNode)
    const argv = [...baseArgv, ...acpExtraArgv(defaults)]
    const env = { ...acpLaunchEnvironment(config, defaults, process.platform), ...(config.launchKind === 'local' ? localProviderLaunchEnvironment(getUserDataPath(), config) : {}) }
    const localSelection = config.launchKind === 'local' ? { ...selection, localProviderEnv: env } : selection
    return { identity: runtimeVerificationIdentity(config, argv, localSelection), argv, baseArgv, env }
  } catch (error) {
    return { identity: runtimeVerificationIdentity(config, undefined, selection), error: errorMessage(error) }
  }
}

/** Fresh selected-runtime admission. Full discovery/version queries belong to Settings,
 * not session startup. Native readiness and authentication still belong to the ACP agent. */
export async function resolveAcpRuntimeLaunch(
  id: string,
  verify?: typeof import('./connection-probe').verifyAcpLaunch,
  allowedVersions: readonly (1 | 2)[] = [2],
): Promise<{ config: AcpAgentConfig; argv: string[] } | IpcFail> {
  const config = runtimeDefinitions().find((item) => item.id === id)
  if (config && !isSupportedRuntimeSnapshot(config)) return ipcFail(IpcErrorCode.Unavailable, LEGACY_CUSTOM_RUNTIME_ERROR)
  if (!config?.enabled) return ipcFail(IpcErrorCode.InvalidArg, 'Runtime 未启用或不可用')
  try {
    const launch = await runtimeLaunchSnapshot(config)
    if (!launch.baseArgv || !launch.argv || launch.error) return ipcFail(IpcErrorCode.InvalidArg, launch.error ?? '无法解析启动命令')
    if (config.launchKind !== 'sdk') {
      let evidence = runtimeVerificationEvidenceForLaunch(id, launch.identity)
      if (!evidence && verify) {
        const result = await verify(config, launch)
        if (!result.ok) return ipcFail(IpcErrorCode.Unavailable, result.error ?? 'ACP 握手失败')
        evidence = runtimeVerificationEvidenceForLaunch(id, launch.identity)
      }
      const accepted = runtimeProtocolVersions(config).filter(version => allowedVersions.includes(version))
      if (!evidence?.ok || !accepted.some(version => version === evidence?.protocolVersion)) {
        return ipcFail(IpcErrorCode.Unavailable, evidence?.ok
          ? `此入口要求 ACP ${accepted.map(version => `v${version}`).join(' 或 ')}，当前引擎返回 v${evidence.protocolVersion}`
          : evidence?.error ?? '当前启动来源尚未通过 ACP 握手，请先测试连接')
      }
    }
    return { config, argv: launch.baseArgv }
  }
  catch (error) { return ipcFail(IpcErrorCode.InvalidArg, errorMessage(error)) }
}

export function runtimeProcessEnv(config: AcpAgentConfig, options: AcpRuntimeDefaults): Record<string, string> {
  if (isBuiltinAcpPreset(config)) return builtinRuntimeEnvironment(getUserDataPath(), config.id, options)
  return config.launchKind === 'local'
    ? { ...acpProcessEnv(options, process.platform), ...localProviderLaunchEnvironment(getUserDataPath(), config) }
    : acpLaunchEnvironment(config, options, process.platform)
}

export async function launchArgv(config: AcpAgentConfig): Promise<string[]> {
  if (isBuiltinAcpPreset(config)) {
    const launch = await runtimeLaunchSnapshot(config)
    if (!launch.baseArgv) throw new Error(launch.error ?? '无法解析启动命令')
    return launch.baseArgv
  }
  return resolveLaunchArgv(config, externalNode)
}

async function resolveLaunchArgv(config: AcpAgentConfig, resolveNode: typeof externalNode): Promise<string[]> {
  if (!isRuntimeSnapshotAvailable(config)) throw new Error(LEGACY_CUSTOM_RUNTIME_ERROR)
  if (config.id === 'pi' && config.launchKind === 'sdk') {
    const node = await resolveNode()
    const [major, minor] = node.version.slice(1).split('.').map(Number)
    if (major < 22 || major === 22 && minor < 19) throw new Error('Pi SDK 需要 Node >=22.19')
    if (!piEngineAvailable()) throw new Error('Pi 引擎入口缺失，请重新构建或安装应用')
    return [node.path, piEngineEntry()]
  }
  if (config.launchKind === 'managed' && !isManaged(config)) throw new Error('历史 Runtime 固定版本不可用，请保留历史并显式创建新会话')
  if (isManaged(config)) {
    const node = await resolveNode()
    const inspection = inspectInstalledManaged(config.id)
    if (inspection.status === 'incomplete') throw new Error(`Runtime 安装不完整（${inspection.issue}），请先重新安装；启动不会自动下载`)
    if (inspection.status !== 'ready') throw new Error('Runtime 尚未安装，请先点击安装；启动不会自动下载')
    return [node.path, inspection.entry]
  }
  if (isNative(config) && config.id === 'opencode') {
    throw new Error('OpenCode 使用原生 HTTP 驱动，请通过会话引擎刷新模型目录')
  }
  if (isBundled(config)) throw new Error('原桥接会话仅保留历史，请使用当前引擎新建会话')
  if (config.launchKind === 'local') {
    const provider = resolveAdmittedLocalProvider(getUserDataPath(), config.id)
    return [provider.executable, ...provider.argv]
  }
  throw new Error(LEGACY_CUSTOM_RUNTIME_ERROR)
}

/** npm 安装失败时保留原始 stderr 摘要，便于区分网络/权限/包名问题。 */
function stderrTail(error: unknown): string {
  const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? (error as { stderr?: unknown }).stderr : undefined
  const text = typeof stderr === 'string' ? stderr.trim() : ''
  return text ? `：${text.slice(-600)}` : ''
}

function sameExecutable(left: string, right: string): boolean {
  const canonical = (path: string): string => {
    let value = normalize(path)
    try { value = realpathSync.native(path) } catch { /* Missing installation target remains a lexical path. */ }
    return process.platform === 'win32' ? value.toLowerCase() : value
  }
  return canonical(left) === canonical(right)
}

function pruneSetupProgress(now = Date.now()): void {
  for (const [id, item] of setupProgress) {
    if (item.state !== 'running' && now - (item.finishedAt ?? item.updatedAt) > SETUP_HISTORY_TTL_MS) {
      setupProgress.delete(id)
    }
  }
}

function cloneSetupProgress(item: AcpRuntimeSetupProgress): AcpRuntimeSetupProgress {
  return { ...item, logs: [...item.logs] }
}

/** 只读查询后台安装/升级任务的实时阶段与输出日志，不触发任何探测或副作用。 */
export function getAcpRuntimeSetupStatus(runtimeId?: string): { ok: true; tasks: AcpRuntimeSetupProgress[] } {
  pruneSetupProgress()
  if (runtimeId) {
    const task = setupProgress.get(runtimeId)
    return { ok: true, tasks: task ? [cloneSetupProgress(task)] : [] }
  }
  return { ok: true, tasks: [...setupProgress.values()].map(cloneSetupProgress) }
}

interface SetupProgressTracker {
  setPhase(phase: AcpRuntimeSetupPhase, phaseLabel: string, detail?: string): void
  patch(partial: Partial<Pick<AcpRuntimeSetupProgress, 'currentVersion' | 'targetVersion' | 'commandSummary' | 'pid' | 'detail'>>): void
  appendLog(line: string): void
  fail(failure: IpcFail): IpcFail
  succeed(detail: string, targetVersion?: string): void
}

function createSetupTracker(runtimeId: string, intent: 'install' | 'upgrade'): SetupProgressTracker {
  pruneSetupProgress()
  const now = Date.now()
  const entry: AcpRuntimeSetupProgress = {
    runtimeId,
    intent,
    state: 'running',
    phase: 'checking_env',
    phaseLabel: '正在检查 Node.js 与 npm 环境',
    startedAt: now,
    updatedAt: now,
    logs: []
  }
  setupProgress.set(runtimeId, entry)
  const appendLog = (raw: string): void => {
    const clean = raw.replace(ANSI_ESCAPE_RE, '').trim()
    if (!clean) return
    const bounded = clean.length > SETUP_LINE_MAX_CHARS ? `${clean.slice(0, SETUP_LINE_MAX_CHARS)}…` : clean
    entry.logs.push(bounded)
    if (entry.logs.length > SETUP_LOG_LIMIT) entry.logs.splice(0, entry.logs.length - SETUP_LOG_LIMIT)
    entry.updatedAt = Date.now()
  }
  return {
    setPhase(phase, phaseLabel, detail) {
      entry.phase = phase
      entry.phaseLabel = phaseLabel
      if (detail !== undefined) entry.detail = detail
      entry.updatedAt = Date.now()
    },
    patch(partial) {
      Object.assign(entry, partial)
      entry.updatedAt = Date.now()
    },
    appendLog,
    fail(failure) {
      entry.state = 'failed'
      entry.phase = 'failed'
      entry.phaseLabel = intent === 'upgrade' ? '升级未完成' : '安装未完成'
      entry.error = failure.error
      entry.pid = undefined
      entry.finishedAt = Date.now()
      entry.updatedAt = entry.finishedAt
      return failure
    },
    succeed(detail, targetVersion) {
      entry.state = 'succeeded'
      entry.phase = 'succeeded'
      entry.phaseLabel = intent === 'upgrade' ? '升级已完成' : '安装已完成'
      entry.detail = detail
      if (targetVersion) entry.targetVersion = targetVersion
      entry.pid = undefined
      entry.finishedAt = Date.now()
      entry.updatedAt = entry.finishedAt
    }
  }
}

function terminateChildTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid) {
    execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined)
  }
  try { child.kill() } catch { /* 子进程可能已退出 */ }
}

function flushLines(pending: string, onLine: (line: string) => void): string {
  const parts = pending.split(/\r\n|\n|\r/)
  const tail = parts.pop() ?? ''
  for (const part of parts) {
    const clean = part.replace(ANSI_ESCAPE_RE, '').trim()
    if (clean) onLine(clean)
  }
  return tail
}

function runStreamed(
  executable: string,
  args: string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv; onPid?: (pid: number) => void; onLine?: (line: string) => void }
): Promise<string> {
  const { target, argv, batch } = batchShell(executable, args)
  return new Promise((resolve, reject) => {
    const child = spawn(target, argv, {
      ...(options.env ? { env: options.env } : {}),
      windowsHide: true,
      windowsVerbatimArguments: batch,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (child.pid) options.onPid?.(child.pid)
    let settled = false
    let timedOut = false
    let stdoutAll = ''
    let stderrTailBuf = ''
    let outPending = ''
    let errPending = ''
    const errorLines: string[] = []
    const recordErrorLine = (line: string): void => {
      if (!NPM_ERROR_LINE_RE.test(line)) return
      errorLines.push(line)
      if (errorLines.length > 20) errorLines.shift()
    }
    const timer = setTimeout(() => {
      timedOut = true
      terminateChildTree(child)
    }, options.timeout)
    const finish = (err: Error | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const tailOut = outPending.replace(ANSI_ESCAPE_RE, '').trim()
      const tailErr = errPending.replace(ANSI_ESCAPE_RE, '').trim()
      if (tailOut) options.onLine?.(tailOut)
      if (tailErr) { recordErrorLine(tailErr); options.onLine?.(tailErr) }
      if (!err) { resolve(stdoutAll.trim()); return }
      const diag = errorLines.length > 0 ? errorLines.join('\n') : stderrTailBuf.trim()
      reject(Object.assign(err, diag ? { stderr: diag } : {}))
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stdoutAll = (stdoutAll + text).slice(-256 * 1024)
      outPending = flushLines(outPending + text, line => options.onLine?.(line))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stderrTailBuf = (stderrTailBuf + text).slice(-16 * 1024)
      errPending = flushLines(errPending + text, line => { recordErrorLine(line); options.onLine?.(line) })
    })
    child.on('error', error => finish(error))
    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(new Error(`执行超时（已超过 ${Math.round(options.timeout / 1000)} 秒），请检查网络连接或 npm 镜像源配置`))
        return
      }
      if (code === 0) { finish(null); return }
      finish(new Error(signal ? `安装进程异常中断（信号 ${signal}）` : `命令执行失败（退出码 ${code ?? '未知'}）`))
    })
  })
}

function antigravityUpdateEnv(settings: Settings['acp']): NodeJS.ProcessEnv {
  const base = acpSpawnEnv(process.env, acpProcessEnv(settings?.runtimeDefaults?.antigravity ?? {}, process.platform), process.platform)
  const next: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (key.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE') continue
    next[key] = value
  }
  return next
}

async function setupAntigravityUpdate(
  config: AcpAgentConfig & { id: 'antigravity' },
  settings: Settings['acp'],
  tracker: SetupProgressTracker,
): Promise<{ ok: true; agents: AcpAgentStatus[] } | IpcFail> {
  const detected = nativeExecutableFor('antigravity', settings)
  if (!detected) return tracker.fail(ipcFail(IpcErrorCode.NotFound, '未检测到本机 Antigravity CLI (agy)，请先在终端使用官方脚本安装'))
  if (settings?.nativePaths?.antigravity || detected.manual) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '已配置自定义 agy 路径，请使用原安装方式升级，再重新探测'))
  }
  const updateEnv = antigravityUpdateEnv(settings)
  if (!isAntigravityStandardInstallPath(detected.path, updateEnv)) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '当前 Antigravity CLI 不属于官方标准可写安装目录，请使用原安装方式更新'))
  }
  const source = nativeSourceIdentity(config, settings, detected)
  tracker.setPhase('reading_version', '正在读取当前 Antigravity CLI 版本', `检测本机 ${detected.path}`)
  let version: string | undefined
  try { version = await installedNativeVersion('antigravity', detected.path) } catch { /* Report unreadable version below. */ }
  if (!parseReleaseVersion(version)) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '无法读取当前 Antigravity CLI 版本，未执行更新'))
  }
  tracker.patch({ currentVersion: version })
  tracker.appendLog(`当前已安装版本：v${version}（${detected.path}）`)
  tracker.setPhase('checking_registry', '正在查询官方发布版本', '查询 Antigravity CLI 发布清单')
  const latest = await latestAntigravityVersion(source, true)
  if (!latest) return tracker.fail(ipcFail(IpcErrorCode.Io, '无法读取官方最新版本，未执行更新；请检查网络后重试'))
  if ((compareReleaseVersions(version, latest) ?? 0) > 0) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '当前版本高于官方清单版本，未执行降级'))
  }
  const current = runtimeDefinitions().find(item => item.id === 'antigravity')
  const currentSettings = getSettings().acp
  if (!current || !isNative(current) || source !== nativeSourceIdentity(current, currentSettings, nativeExecutableFor('antigravity', currentSettings))) {
    return tracker.fail(ipcFail(IpcErrorCode.Conflict, '程序或路径设置已变化，未执行更新；请重新探测'))
  }
  const commandSummary = 'agy update'
  tracker.patch({ targetVersion: latest, commandSummary })
  tracker.setPhase('installing', `正在通过 agy update 升级至 v${latest}`, `执行 ${commandSummary}`)
  tracker.appendLog(`> ${detected.path} update`)
  await runStreamed(detected.path, ['update'], {
    timeout: MANAGED_RUNTIME_SETUP_TIMEOUT_MS,
    env: updateEnv,
    onPid: pid => tracker.patch({ pid }),
    onLine: line => tracker.appendLog(line),
  })
  tracker.patch({ pid: undefined })
  tracker.setPhase('verifying', '正在核验升级后的 agy 版本', `检查 ${detected.path}`)
  const afterSettings = getSettings().acp
  const after = nativeExecutableFor('antigravity', afterSettings)
  if (!after || after.manual || !sameExecutable(after.path, detected.path)) {
    return tracker.fail(ipcFail(IpcErrorCode.Conflict, 'agy update 已结束，但当前程序来源已变化，请重新探测并核对路径'))
  }
  let installedVersion: string | undefined
  try { installedVersion = await installedNativeVersion('antigravity', after.path) } catch { /* Report mismatch below. */ }
  const verifiedComparison = compareReleaseVersions(installedVersion, latest)
  if (verifiedComparison === undefined || verifiedComparison < 0) {
    return tracker.fail(ipcFail(IpcErrorCode.Io, `agy update 已结束，但当前版本（${installedVersion ?? '未知'}）未达到目标版本 v${latest}，请检查网络或终端输出`))
  }
  const finalVersion = installedVersion ?? latest
  tracker.appendLog(`版本核验通过：v${finalVersion}`)
  tracker.setPhase('refreshing', '正在刷新本机 Runtime 状态', '重新同步引擎清单')
  const refreshed = await listAcpAgents(true)
  tracker.succeed(version && version !== finalVersion ? `已从 v${version} 升级至 v${finalVersion}` : `已更新至 v${finalVersion}`, finalVersion)
  return refreshed
}

async function setupNativeRuntime(
  config: AcpAgentConfig & { id: NativeId },
  settings: Settings['acp'],
  node: NodeRuntime,
  npmCli: string,
  tracker: SetupProgressTracker
): Promise<{ ok: true; agents: AcpAgentStatus[] } | IpcFail> {
  const spec = NATIVES[config.id]
  const packageName = spec.npmPackage
  if (!packageName) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, `${spec.name} 不支持通过 npm 安装或升级`))
  const detected = nativeExecutableFor(config.id, settings)
  const installPi = config.id === 'pi-acp' && !selectedPiCli(settings)
  const repairPi = installPi && Boolean(detected)
  if (settings?.nativePaths?.[config.id]) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '已配置程序路径，请使用原安装方式升级，再重新探测'))
  if (config.id === 'pi-acp') await validatePiSetup(settings)
  const source = nativeSourceIdentity(config, settings, detected, node)
  tracker.setPhase('reading_version', '正在读取当前版本与全局安装目录', detected ? `检测本机 ${spec.commandName}` : `准备安装 ${spec.name}`)
  let version: string | undefined
  if (detected) {
    try { version = await installedNativeVersion(config.id, detected.path) } catch { /* Unknown version must not choose a package. */ }
    if (!parseReleaseVersion(version)) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '无法读取当前程序版本，未安装任何软件包；请配置有效路径或使用原安装方式更新'))
    tracker.patch({ currentVersion: version })
    tracker.appendLog(`当前已安装版本：v${version}（${detected.path}）`)
  }
  const openCode = config.id === 'opencode'
  if (openCode && detected && openCodeRelease(version)?.major !== 2) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '无法自动迁移 OpenCode，请指定 2.x CLI'))
  const prefix = await run(node.path, [npmCli, 'prefix', '-g'], 8000)
  if (!isAbsolute(prefix)) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '无法确认 npm 全局安装目录，未安装任何软件包'))
  tracker.appendLog(`npm 全局安装目录：${prefix}`)
  const binDirectory = process.platform === 'win32' ? prefix : join(prefix, 'bin')
  const targets = openCode && process.platform === 'win32' ? [openCodeNpmEntry(prefix)]
    : (process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']).map(suffix => join(binDirectory, `${spec.commandName}${suffix}`))
  if (detected && !targets.some(target => sameExecutable(detected.path, target))) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, `当前 ${spec.name} 不属于所选 npm 的全局安装目录，请使用原安装方式升级或配置路径`))
  }
  // Resolve and pin this exact release after reading the selected CLI. A moved latest tag
  // must not cross a major version or downgrade an installation ahead of the registry.
  const registryTarget = openCode ? `${packageName}@${OPENCODE_V2_VERSION}` : packageName
  tracker.setPhase('checking_registry', '正在查询 npm 仓库目标版本', `查询 ${registryTarget}`)
  const latest = repairPi ? version : await latestNativeVersion(registryTarget, source, node, true)
  if (!latest) return tracker.fail(ipcFail(IpcErrorCode.Io, '无法读取更新版本，未安装任何软件包；请重新探测后重试'))
  if (openCode && latest !== OPENCODE_V2_VERSION) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '注册表未返回指定的 OpenCode 版本'))
  if ((compareReleaseVersions(version, latest) ?? 0) > 0) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '当前版本高于注册表版本，未执行降级'))
  if (detected) {
    let currentVersion: string | undefined
    try { currentVersion = await installedNativeVersion(config.id, detected.path) } catch { /* Source drift fails before installation. */ }
    if (compareReleaseVersions(currentVersion, version) !== 0) return tracker.fail(ipcFail(IpcErrorCode.Conflict, '当前程序版本已变化，未安装任何软件包；请重新探测'))
  }
  const current = runtimeDefinitions().find(item => item.id === config.id)
  const currentSettings = getSettings().acp
  if (!current || !isNative(current) || source !== nativeSourceIdentity(current, currentSettings, nativeExecutableFor(config.id, currentSettings), node)) {
    return tracker.fail(ipcFail(IpcErrorCode.Conflict, '程序或路径设置已变化，未安装任何软件包；请重新探测'))
  }
  const exactVersion = latest
  if (openCode && !detected && openCodeInstallConflict(process.env, prefix)) {
    return tracker.fail(ipcFail(IpcErrorCode.Conflict, '已有 OpenCode 命令，无法确认版本，未覆盖已有安装'))
  }
  const packages = repairPi ? [] : [`${packageName}@${exactVersion}`]
  if (installPi) {
    const piTargets = (process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : ['']).map(suffix => join(binDirectory, `pi${suffix}`))
    if (selectedPiCli(currentSettings) || piTargets.some(regularFile)) {
      return tracker.fail(ipcFail(IpcErrorCode.Conflict, '已发现 Pi CLI，请核对 PATH 后重新探测，未覆盖已有安装'))
    }
    packages.push(`${ACP_PRESETS['pi-acp'].dependency.npmPackage}@${PI_VERSION}`)
  }
  const commandSummary = `npm install -g --prefix ${prefix} ${packages.join(' ')}`
  tracker.patch({ targetVersion: exactVersion, commandSummary })
  tracker.setPhase('installing', repairPi ? `正在安装 Pi CLI v${PI_VERSION}` : `正在下载并安装 v${exactVersion}`, `执行 ${commandSummary}`)
  tracker.appendLog(`> ${commandSummary}`)
  await runStreamed(
    node.path,
    [npmCli, 'install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', '--loglevel=http', ...packages],
    {
      timeout: 600000,
      onPid: pid => tracker.patch({ pid }),
      onLine: line => tracker.appendLog(line)
    }
  )
  tracker.patch({ pid: undefined })
  tracker.setPhase('verifying', '正在核验安装后的程序版本', `检查 ${spec.commandName} 的安装入口`)
  const afterSettings = getSettings().acp
  const afterConfig = runtimeDefinitions().find(item => item.id === config.id)
  const after = nativeExecutableFor(config.id, afterSettings)
  if (!afterConfig || !isNative(afterConfig) || JSON.stringify(afterConfig) !== JSON.stringify(config)
    || afterSettings?.nodePath !== settings?.nodePath || afterSettings?.nativePaths?.[config.id] !== settings?.nativePaths?.[config.id]
    || !after || detected && !sameExecutable(after.path, detected.path) || !targets.some(target => sameExecutable(after.path, target))) {
    return tracker.fail(ipcFail(IpcErrorCode.Conflict, 'npm 安装已结束，但当前程序来源已变化，请重新探测并核对路径'))
  }
  let installedVersion: string | undefined
  try { installedVersion = await installedNativeVersion(config.id, after.path) } catch { /* Report unverified installation below. */ }
  if (compareReleaseVersions(installedVersion, exactVersion) !== 0) return tracker.fail(ipcFail(IpcErrorCode.Io, 'npm 安装已结束，但当前程序版本未匹配安装结果，请使用原安装方式更新并核对路径'))
  if (config.id === 'pi-acp') {
    const launch = resolveBuiltinAcpLaunch(getUserDataPath(), 'pi-acp')
    await validateBuiltinAcpLaunch(launch)
    if (installPi && (launch.pi?.version !== PI_VERSION || !sameExecutable(launch.pi.path, join(binDirectory, process.platform === 'win32' ? 'pi.cmd' : 'pi')))) {
      return tracker.fail(ipcFail(IpcErrorCode.Conflict, 'Pi CLI 安装结果与当前启动路径或版本不一致，请重新探测'))
    }
  }
  tracker.appendLog(`版本核验通过：v${installedVersion ?? exactVersion}`)
  tracker.setPhase('refreshing', '正在刷新本机 Runtime 状态', '重新同步引擎清单')
  const refreshed = await listAcpAgents(true)
  tracker.succeed(repairPi ? `已补装 Pi CLI v${PI_VERSION}` : version ? `已从 v${version} 升级至 v${exactVersion}` : `已安装 v${exactVersion}`, exactVersion)
  return refreshed
}

async function setupCliUpdateRuntime(
  targetId: CliUpdateTargetId,
  settings: Settings['acp'],
  node: NodeRuntime,
  npmCli: string,
  tracker: SetupProgressTracker
): Promise<{ ok: true; agents: AcpAgentStatus[] } | IpcFail> {
  const spec = CLI_UPDATE_TARGETS[targetId]
  const detected = resolveManagedCliExecutable(targetId, settings)
  if (!detected) return tracker.fail(ipcFail(IpcErrorCode.NotFound, `未检测到本机 ${spec.name} CLI，未执行更新`))
  if (detected.manual) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, `已通过 ${spec.envOverrideKey} 指定自定义路径，请使用原安装方式更新`))
  tracker.setPhase('reading_version', '正在读取当前版本与全局安装目录', `检测本机 ${spec.commandName}`)
  let version = readNpmGlobalPackageVersion(detected.path, spec.npmPackage)
  if (!version) {
    try { version = versionToken(await run(detected.path, ['--version'])) } catch { /* Unknown version must not select package. */ }
  }
  if (!parseReleaseVersion(version)) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, `无法读取当前 ${spec.name} CLI 版本，未执行更新`))
  }
  tracker.patch({ currentVersion: version })
  tracker.appendLog(`当前已安装版本：v${version}（${detected.path}）`)
  const prefix = await cachedNpmGlobalPrefix(node, true)
  if (!prefix) return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '无法确认 npm 全局安装目录，未安装任何软件包'))
  tracker.appendLog(`npm 全局安装目录：${prefix}`)
  const targets = npmGlobalBinTargets(prefix, spec.commandName)
  if (!targets.some(target => sameExecutable(detected.path, target))) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, `当前 ${spec.name} CLI 不属于所选 npm 的全局安装目录，请使用原安装方式更新`))
  }
  const sourceIdentity = JSON.stringify([targetId, detected.path, node.path])
  tracker.setPhase('checking_registry', '正在查询 npm 仓库目标版本', `查询 ${spec.npmPackage}`)
  const latest = await latestNativeVersion(spec.npmPackage, sourceIdentity, node, true)
  if (!latest) return tracker.fail(ipcFail(IpcErrorCode.Io, '无法读取更新版本，未安装任何软件包；请检查网络后重试'))
  if ((compareReleaseVersions(version, latest) ?? 0) > 0) {
    return tracker.fail(ipcFail(IpcErrorCode.InvalidArg, '当前版本高于注册表版本，未执行降级'))
  }
  const recheckDetected = resolveManagedCliExecutable(targetId, getSettings().acp)
  if (!recheckDetected || recheckDetected.manual || !sameExecutable(recheckDetected.path, detected.path)) {
    return tracker.fail(ipcFail(IpcErrorCode.Conflict, '程序来源已变化，未安装任何软件包；请重新探测'))
  }
  const exactVersion = latest
  const packageSpec = `${spec.npmPackage}@${exactVersion}`
  const commandSummary = `npm install -g --prefix ${prefix} ${packageSpec}`
  tracker.patch({ targetVersion: exactVersion, commandSummary })
  tracker.setPhase('installing', `正在下载并更新至 v${exactVersion}`, commandSummary)
  tracker.appendLog(`> ${commandSummary}`)
  await runStreamed(
    node.path,
    [npmCli, 'install', '-g', '--prefix', prefix, '--no-audit', '--no-fund', '--loglevel=http', packageSpec],
    {
      timeout: MANAGED_RUNTIME_SETUP_TIMEOUT_MS,
      onPid: pid => tracker.patch({ pid }),
      onLine: line => tracker.appendLog(line)
    }
  )
  tracker.patch({ pid: undefined })
  tracker.setPhase('verifying', '正在核验更新后的 CLI 版本', `检查 ${spec.commandName} 的安装结果`)
  const afterDetected = resolveManagedCliExecutable(targetId, getSettings().acp)
  if (!afterDetected || afterDetected.manual || !sameExecutable(afterDetected.path, detected.path)) {
    return tracker.fail(ipcFail(IpcErrorCode.Conflict, 'npm 更新已结束，但当前 CLI 路径已变化，请重新探测并核对'))
  }
  let installedVersion = readNpmGlobalPackageVersion(afterDetected.path, spec.npmPackage)
  if (!installedVersion) {
    try { installedVersion = versionToken(await run(afterDetected.path, ['--version'])) } catch { /* Report mismatch below. */ }
  }
  if (compareReleaseVersions(installedVersion, exactVersion) !== 0) {
    return tracker.fail(ipcFail(IpcErrorCode.Io, `npm 更新已结束，但当前 ${spec.name} 版本未匹配目标版本 v${exactVersion}，请核对安装目录`))
  }
  tracker.appendLog(`版本核验通过：v${installedVersion ?? exactVersion}`)
  tracker.setPhase('refreshing', '正在刷新本机 Runtime 状态', '重新同步引擎清单')
  const refreshed = await listAcpAgents(true)
  tracker.succeed(version && version !== exactVersion ? `已从 v${version} 升级至 v${exactVersion}` : `已更新至 v${exactVersion}`, exactVersion)
  return refreshed
}

export async function setupAcpRuntime(id: string): Promise<{ ok: true; agents: AcpAgentStatus[] } | IpcFail> {
  const settings = structuredClone(getSettings().acp)
  if (isCliUpdateTargetId(id)) {
    const pending = setups.get(id)
    if (pending) return pending
    const tracker = createSetupTracker(id, 'upgrade')
    const task = (async (): Promise<{ ok: true; agents: AcpAgentStatus[] } | IpcFail> => {
      try {
        const node = await externalNodeFor(settings, { npm: true })
        const npmCli = npmCliFor(node.path)
        if (!npmCli) return tracker.fail(ipcFail(IpcErrorCode.NotFound, '选定 Node 旁未找到 npm-cli.js，请选择包含 npm 的 Node 安装'))
        tracker.appendLog(`使用 Node ${node.version}（${node.path}）`)
        return await setupCliUpdateRuntime(id, settings, node, npmCli, tracker)
      } catch (error) {
        return tracker.fail(ipcFail(IpcErrorCode.Io, `CLI 更新失败：${errorMessage(error)}${stderrTail(error)}`))
      }
    })()
    setups.set(id, task)
    try { return await task } finally { setups.delete(id) }
  }
  const config = runtimeDefinitionsFor(settings).find(item => item.id === id)
  if (config && !isSupportedRuntimeSnapshot(config)) return ipcFail(IpcErrorCode.Unavailable, LEGACY_CUSTOM_RUNTIME_ERROR)
  if (config?.launchKind === 'sdk') return listAcpAgents(true)
  const community = id === 'zcode' && config && isBundled(config)
  const native = Object.hasOwn(NATIVES, id)
  if (native && id === 'opencode' && (process.env.CRUX_OPENCODE_SERVER_URL || process.env.OPENCODE_EXECUTABLE)) {
    return ipcFail(IpcErrorCode.InvalidArg, '已指定 OpenCode 服务或程序，请使用原安装方式更新')
  }
  if (!Object.hasOwn(MANAGED_ADAPTERS, id) && !native) return ipcFail(IpcErrorCode.InvalidArg, '执行引擎不存在或不可安装')
  if (!config || native && !isNative(config) || !native && !community && !isManaged(config)) return ipcFail(IpcErrorCode.InvalidArg, '执行引擎不可安装')
  const pending = setups.get(id)
  if (pending) return pending
  if (community && inspectInstalledManaged('zcode').status === 'ready') return listAcpAgents()
  const intent: 'install' | 'upgrade' = isNative(config)
    ? (config.id === 'antigravity' || (nativeExecutableFor(config.id, settings) && (config.id !== 'pi-acp' || selectedPiCli(settings))) ? 'upgrade' : 'install')
    : (!community && installedEntry(id as BuiltinId) ? 'upgrade' : 'install')
  const tracker = createSetupTracker(id, intent)
  const task = (async (): Promise<{ ok: true; agents: AcpAgentStatus[] } | IpcFail> => {
    try {
      if (isNative(config) && config.id === 'antigravity') {
        return await setupAntigravityUpdate(config as AcpAgentConfig & { id: 'antigravity' }, settings, tracker)
      }
      const node = await externalNodeFor(settings, { npm: true })
      const npmCli = npmCliFor(node.path)
      if (!npmCli) return tracker.fail(ipcFail(IpcErrorCode.NotFound, '选定 Node 旁未找到 npm-cli.js，请选择包含 npm 的 Node 安装'))
      tracker.appendLog(`使用 Node ${node.version}（${node.path}）`)
      if (isNative(config)) return await setupNativeRuntime(config, settings, node, npmCli, tracker)
      const adapterId = id as ManagedAdapterId
      const spec = MANAGED_ADAPTERS[adapterId]
      const directory = acpDataPath('runtimes', id, spec.version)
      const stagingDirectory = prepareManagedStagingDirectory(directory)
      const commandSummary = `npm install --save-exact ${spec.packageName}@${spec.version}`
      tracker.patch({ targetVersion: spec.version, commandSummary })
      tracker.setPhase('installing', `正在下载并安装 v${spec.version}`, `执行 ${commandSummary}`)
      tracker.appendLog(`> ${commandSummary}`)
      try {
        writeJson(join(stagingDirectory, 'package.json'), { name: `crux-acp-${id}`, private: true, version: '1.0.0' })
        await runStreamed(
          node.path,
          [npmCli, 'install', '--prefix', stagingDirectory, '--no-audit', '--no-fund', '--save-exact', '--loglevel=http', ...(community ? ['--ignore-scripts', '--package-lock=true'] : []), `${spec.packageName}@${spec.version}`],
          {
            timeout: MANAGED_RUNTIME_SETUP_TIMEOUT_MS,
            onPid: pid => tracker.patch({ pid }),
            onLine: line => tracker.appendLog(line)
          }
        )
        tracker.patch({ pid: undefined })
        tracker.setPhase('verifying', '正在核验适配器安装结果', `检查 ${spec.packageName}@${spec.version}`)
        const stagedInspection = inspectManagedRuntime(adapterId, stagingDirectory, { requireReceipt: false })
        if (stagedInspection.status !== 'ready') {
          const detail = stagedInspection.status === 'incomplete' ? `（${stagedInspection.issue}）` : ''
          throw new Error(`安装结果缺少预期版本、入口或平台组件${detail}，未标记为可用`)
        }
        writeJson(join(stagingDirectory, MANAGED_RUNTIME_RECEIPT), { schemaVersion: 1, packageName: spec.packageName, version: spec.version, nodePath: node.path, installedAt: Date.now() })
        promoteStagedDirectory(stagingDirectory, directory)
        const finalInspection = inspectInstalledManaged(adapterId)
        if (finalInspection.status !== 'ready') {
          const detail = finalInspection.status === 'incomplete' ? `（${finalInspection.issue}）` : ''
          throw new Error(`安装落盘核验未通过${detail}，未标记为可用`)
        }
      } finally {
        removeDirectoryQuietly(stagingDirectory)
      }
      tracker.appendLog(`适配器入口与平台组件核验通过：v${spec.version}`)
      tracker.setPhase('refreshing', '正在刷新本机 Runtime 状态', '重新同步引擎清单')
      const refreshed = await listAcpAgents(!community)
      tracker.succeed(`已完成 v${spec.version} 安装`, spec.version)
      return refreshed
    } catch (error) {
      return tracker.fail(ipcFail(IpcErrorCode.Io, `Runtime 安装失败：${errorMessage(error)}${stderrTail(error)}`))
    }
  })()
  setups.set(id, task)
  try { return await task } finally { setups.delete(id) }
}

export type AcpSettingsWriter = (patch: Partial<Settings>) => Promise<Settings>
const localSettingsWriter: AcpSettingsWriter = async patch => setSettings(patch)
export async function pickAcpNode(write: AcpSettingsWriter = localSettingsWriter): Promise<{ ok: true; cancelled?: boolean; nodePath?: string; agents?: AcpAgentStatus[] } | IpcFail> {
  const selection = await showHostOpenDialog({ title: '选择独立 Node.js（>=22.13）', properties: ['openFile'], filters: process.platform === 'win32' ? [{ name: 'Node.js', extensions: ['exe'] }] : [] })
  const nodePath = selection.filePaths[0]
  if (selection.canceled || !nodePath) return { ok: true, cancelled: true }
  const previous = getSettings().acp
  try {
    await validateNodeExecutable(nodePath)
  } catch (error) {
    return ipcFail(IpcErrorCode.InvalidArg, errorMessage(error))
  }
  await write({ acp: { ...previous, nodePath } })
  try {
    return { ...await listAcpAgents(true), nodePath }
  } catch (error) {
    await write({ acp: previous })
    return ipcFail(IpcErrorCode.InvalidArg, errorMessage(error))
  }
}

/** ZCode selects its installation directory; other native CLIs retain file selection. */
export async function pickAcpRuntimePath(id: string, write: AcpSettingsWriter = localSettingsWriter): Promise<{ ok: true; cancelled?: boolean; agents?: AcpAgentStatus[] } | IpcFail> {
  const config = runtimeDefinitions().find(item => item.id === id)
  if (config && !isSupportedRuntimeSnapshot(config)) return ipcFail(IpcErrorCode.Unavailable, LEGACY_CUSTOM_RUNTIME_ERROR)
  const native = Object.hasOwn(NATIVES, id)
  const spec = native ? NATIVES[id as NativeId] : Object.hasOwn(BUNDLED, id) ? BUNDLED[id as BundledId] : undefined
  if (!spec) return ipcFail(IpcErrorCode.InvalidArg, '仅原生直连与内置 Runtime 支持配置 CLI 路径')
  if (id === 'opencode' && process.env.CRUX_OPENCODE_SERVER_URL) return ipcFail(IpcErrorCode.InvalidArg, '已指定 OpenCode 本机 HTTP 服务，无需配置 CLI 路径')
  const selection = await showHostOpenDialog({ title: native ? `选择 ${spec.name} 可执行文件` : `选择 ${spec.name} 安装目录`, properties: native ? ['openFile'] : ['openDirectory'] })
  const selected = selection.filePaths[0]
  if (selection.canceled || !selected) return { ok: true, cancelled: true }
  let selectedPath = selected
  let cliToPrepare: string | undefined
  if (native) {
    if (!isAbsolute(selected) || !regularFile(selected)) return ipcFail(IpcErrorCode.InvalidArg, '所选路径不是可执行文件，未保存')
    if (id === 'opencode' && !resolveOpenCodeExecutable(selected, process.env)) {
      return ipcFail(IpcErrorCode.InvalidArg, '请选择 OpenCode CLI 可执行文件，未保存')
    }
    if (isAcpPresetId(id)) {
      try { builtinCli(id, selected) }
      catch (error) { return ipcFail(IpcErrorCode.InvalidArg, errorMessage(error)) }
    }
  } else {
    try {
      const installation = resolveZcodeInstallation(selected)
      selectedPath = installation.installationRoot
      cliToPrepare = installation.cliPath
    }
    catch (error) { return ipcFail(IpcErrorCode.InvalidArg, errorMessage(error)) }
  }
  const previous = getSettings().acp
  await write({ acp: { ...previous, nativePaths: { ...previous?.nativePaths, [id]: selectedPath } } })
  if (cliToPrepare) {
    // A preparation failure never invalidates an otherwise valid installation.
    // The startup service owns bounded diagnostics and the official-entry fallback.
    try {
      const node = await externalNode({ sqlite: true })
      await prepareBundledZcodeStartup(node.path, cliToPrepare)
    } catch { /* Missing runtime/preparation failures remain visible in discovery. */ }
  }
  try {
    return await listAcpAgents(true)
  } catch (error) {
    await write({ acp: previous })
    return ipcFail(IpcErrorCode.Io, `状态刷新失败，已还原路径设置：${errorMessage(error)}`)
  }
}
