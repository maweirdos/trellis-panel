import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { acpExtraArgv, acpModelIdSchema, acpProcessEnv, acpSpawnEnv, resolveAcpLaunchOptions } from '../../../shared/acp-launch-options'
import type { AcpRuntimeDefaults, Settings } from '../../../shared/types'
import { readBounded } from '../../platform/files'
import { getAppPath, isPackagedApp } from '../../platform/host-env'
import { validateNodeExecutable, type NodeExecutable } from '../../platform/managed-node'
import { profileDirectory, profilePaths } from '../../platform/storage-paths'
import { getSettings } from '../store'
import { builtinCli, builtinNode, executableIdentity, fileStamp, findExecutable, regularFile, resolveZcodeExecutableFor, type BuiltinCli } from './builtin-executables'
import { ACP_PRESETS, MANAGED_ADAPTERS, isAcpPresetId, type AcpPresetId } from './runtime-catalog'
import { inspectManagedRuntime } from './managed-runtime-installation'

const ZCODE_FILES = [
  'index.mjs', 'translate.ts', 'account-context.mjs', 'connection-timings.mjs', 'provider-config.mjs', 'zcode-backend.mjs',
  'managed-startup.mjs', 'managed-zcode-launch.cjs', 'managed-cache-compat.cjs', 'managed-plugin-cache.cjs',
  'managed-plugin-cache-storage.cjs', 'managed-plugin-cache-trust.cjs', 'managed-plugin-assets.json',
]
const COMMON_ENVIRONMENT = /^(?:PATH|PATHEXT|SYSTEMROOT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|(?:HTTPS?|ALL|NO)_PROXY)$/
const ENGINE_ENVIRONMENT = {
  gemini: /^(?:GEMINI|GOOGLE|CLOUDSDK)_/,
  'pi-acp': /^(?:PI_|.*(?:API_KEY|AUTH_TOKEN|BASE_URL)$|(?:AWS|AZURE|GOOGLE|ANTHROPIC|OPENAI)_)/,
  dsh: /^(?:DSH|DEEPSEEK|OPENAI)_/,
  zcode: /^(?:ZCODE|CRUX_ZCODE|TRELLIS_ZCODE|BIGMODEL)_/,
} as const

export type BuiltinAcpLaunch = {
  command: string
  args: readonly string[]
  baseArgs: readonly string[]
  env: Record<string, string>
  identity: string
  catalogIdentity: string
  instanceId: AcpPresetId
  cli: BuiltinCli
  pi?: BuiltinCli
  node?: string
  userData: string
}

export function resolveAdapterEntry(): string | undefined {
  const base = isPackagedApp() ? process.resourcesPath : getAppPath()
  const entry = join(base, 'adapters', ACP_PRESETS.zcode.adapter, 'src', 'index.mjs')
  return regularFile(entry) ? realpathSync.native(entry) : undefined
}

function optionalStamp(path: string): string | null {
  if (!isAbsolute(path)) throw new Error('引擎配置需要使用绝对路径')
  return existsSync(path) ? fileStamp(path) : null
}

function geminiWorkspaceFiles(cwd: string, env: NodeJS.ProcessEnv): (string | null)[] | undefined {
  if (!isAbsolute(cwd)) throw new Error('Gemini 工程目录必须是绝对路径')
  const root = realpathSync.native(cwd)
  const home = env.GEMINI_CLI_HOME || (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  const runtime = env.SANDBOX === 'sandbox-exec' ? join(home, '.cache', '.gemini') : join(home, '.gemini')
  const trust = optionalStamp(env.GEMINI_CLI_TRUSTED_FOLDERS_PATH || join(runtime, 'trustedFolders.json'))
  const settings = optionalStamp(join(root, '.gemini', 'settings.json'))
  let local: string | null = null
  let trusted: string | null = null
  for (let directory = root; ; directory = dirname(directory)) {
    local ??= optionalStamp(join(directory, '.env'))
    trusted ??= optionalStamp(join(directory, '.gemini', '.env'))
    if (local && trusted || directory === dirname(directory)) break
  }
  return settings || local || trusted || trust ? [settings, local, trusted, trust] : undefined
}

function piConfiguration(root: string, name: string): string | null {
  const path = join(root, name)
  if (!isAbsolute(path)) throw new Error('Pi 配置需要使用绝对路径')
  if (!existsSync(path)) return null
  try {
    const data = z.record(z.string(), z.unknown()).parse(JSON.parse(readBounded(path, 8 * 1024 * 1024).replace(/^\uFEFF/, '')))
    if (name === 'settings.json') {
      delete data.defaultProvider
      delete data.defaultModel
      delete data.defaultThinkingLevel
    }
    const entries = Object.keys(data).sort().map(key => [key, data[key]])
    return entries.length ? createHash('sha256').update(JSON.stringify(entries)).digest('hex') : null
  } catch { throw new Error(`无法核实 Pi 的 ${name}，请检查本机配置`) }
}

function dshProfile(root: string): unknown {
  const patch = join(root, 'profiles', 'acp', 'cordis.patch.yml')
  const manifest = join(root, 'profiles', 'acp', 'package.json')
  const patchStamp = optionalStamp(patch)
  const manifestStamp = optionalStamp(manifest)
  try {
    const hasPatch = patchStamp && readBounded(patch, 1024 * 1024).replace(/^\s*#.*$/gm, '').trim() !== '[]'
    const defaultProfile = z.object({
      name: z.literal('dsh-profile-acp'), private: z.literal(true), dependencies: z.object({}).strict(),
      dsh: z.object({ profile: z.object({
        bundles: z.tuple([z.literal('@deepseek-ai/dsh-base'), z.literal('@deepseek-ai/dsh-acp-app')]),
      }).strict() }).strict(),
    }).strict()
    const hasCustomProfile = manifestStamp && !defaultProfile.safeParse(JSON.parse(readBounded(manifest, 512 * 1024))).success
    return [hasPatch ? patchStamp : null, hasCustomProfile ? manifestStamp : null]
  } catch { throw new Error('无法核实 DSH 的 ACP 配置，请检查本机安装') }
}

function geminiCatalogAccount(root: string): string | undefined {
  try {
    const accounts = JSON.parse(readBounded(join(root, 'google_accounts.json'), 128 * 1024))
    const credentials = JSON.parse(readBounded(join(root, 'oauth_creds.json'), 128 * 1024))
    const payload = z.string().parse(credentials.id_token).split('.')[1]
    const identity = z.object({ sub: z.string().min(1), email: z.string().min(1), iss: z.string().min(1) })
      .parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
    if (accounts.active !== identity.email) return undefined
    return createHash('sha256').update(JSON.stringify([root, identity.iss, identity.sub])).digest('hex')
  } catch { return undefined }
}

function configurationFiles(id: AcpPresetId, env: NodeJS.ProcessEnv, cli: BuiltinCli, catalog = false): unknown {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  if (id === 'gemini') {
    const geminiHome = env.GEMINI_CLI_HOME || home
    const root = join(geminiHome, '.gemini')
    const account = catalog && geminiCatalogAccount(root)
    const system = env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || (process.platform === 'win32' ? 'C:\\ProgramData\\gemini-cli\\settings.json'
      : process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/settings.json' : '/etc/gemini-cli/settings.json')
    return [optionalStamp(join(root, 'settings.json')), account || optionalStamp(join(root, 'google_accounts.json')),
      account || optionalStamp(join(root, 'oauth_creds.json')), optionalStamp(join(root, '.env')), optionalStamp(join(geminiHome, '.env')),
      optionalStamp(system), optionalStamp(env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || join(dirname(system), 'system-defaults.json'))]
      .concat(env.GOOGLE_APPLICATION_CREDENTIALS ? [optionalStamp(env.GOOGLE_APPLICATION_CREDENTIALS)] : [])
  }
  if (id === 'pi-acp') {
    const root = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent')
    return ['auth.json', 'models.json', 'models-store.json', 'settings.json'].map(name => piConfiguration(root, name))
  }
  if (id === 'dsh') {
    const root = env.DSH_HOME?.trim() || join(home, '.dsh')
    return [optionalStamp(join(root, '.credentials.yaml')), optionalStamp(join(root, 'cordis.patch.yml')), dshProfile(root)]
  }
  const { root, providers, builtin, settings } = zcodeSources(env, cli)
  const directory = join(root, '.zcode', 'v2')
  return [root, settings.providerFamilyDomain, settings.providerFamilyConnectionSelections, optionalStamp(providers),
    optionalStamp(join(directory, 'credentials.json')), builtin && optionalStamp(builtin),
    ...(env.ZCODE_ACP_BACKEND === 'zcode' ? [settings.modelProviderFamilyModes] : [])]
}

function zcodeSources(env: NodeJS.ProcessEnv, cli: BuiltinCli) {
  const nativeHome = env.USERPROFILE || env.HOME || homedir()
  const desktopHome = env.ZCODE_DESKTOP_HOME_DIR || env.HOME || env.USERPROFILE || homedir()
  const bootstrap = join(nativeHome, '.zcode', 'v2', 'setting.json')
  const desktop = join(desktopHome, '.zcode', 'v2', 'setting.json')
  const readSettings = (path: string) => {
    if (!existsSync(path)) return {}
    try {
      return z.object({
        dataBaseDir: z.string().optional(), providerFamilyDomain: z.string().optional(),
        providerFamilyConnectionSelections: z.unknown().optional(), modelProviderFamilyModes: z.unknown().optional(),
      }).parse(JSON.parse(readBounded(path, 256 * 1024).replace(/^\uFEFF/, '')))
    } catch { throw new Error('无法核实 ZCode 原生设置，请检查本机账号和数据目录') }
  }
  const root = env.ZCODE_DATA_BASE_DIR || (env.ZCODE_HOME ? dirname(env.ZCODE_HOME) : readSettings(bootstrap).dataBaseDir ?? nativeHome)
  const settings = readSettings(desktop)
  const providers = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || join(root, '.zcode', 'v2', 'provider_config.json')
  const builtin = env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || [
    join(dirname(cli.entry), 'provider', 'zcode-builtin.json'), join(dirname(cli.entry), '..', 'config', 'provider', 'zcode-builtin.json'),
  ].find(regularFile)
  return { root, providers, builtin, settings, desktop }
}

function launchEnvironment(id: AcpPresetId, env: NodeJS.ProcessEnv, options: AcpRuntimeDefaults): Record<string, string> {
  const result = acpSpawnEnv(env, acpProcessEnv(options, process.platform), process.platform)
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_PATH', 'CRUX_DEBUG_PORT']) delete result[key]
  if (id === 'gemini') result.NO_BROWSER = 'true'
  if (id === 'dsh') delete result.DSH_PERMISSION_MODE
  if (id === 'pi-acp') result.PI_OFFLINE = '1'
  return result
}

function extraArguments(id: AcpPresetId, options: AcpRuntimeDefaults): string[] {
  const extra = acpExtraArgv(options)
  const reserved = /^(?:--(?:profile|model|acp|approval-mode|yolo|terminal-login|zcode-bin|enable-automation-tools|isolated|prompt|prompt-interactive|resume|list-sessions|delete-session)|-[mypi])(?:=|$)/i
  const geminiControl = /^(?:--(?:no-)?(?:acp|experimental-?acp|approval-?mode|skip-?trust|allowed-?tools|(?:admin-?)?policy|worktree|include-?directories|session-?(?:file|id)|(?:list|delete)-?sessions?|prompt-?interactive)(?:=|$)|-[mypirw])/i
  if (extra.some(value => reserved.test(value)
    || id === 'gemini' && geminiControl.test(value)
    || id === 'dsh' && /^--from-default-profile(?:=|$)/.test(value))
    || id === 'gemini' && options.args?.some(arg => !arg.name.startsWith('-') || arg.name === '--')) {
    throw new Error('额外参数不能更改内置引擎的启动模式、模型、权限或会话')
  }
  return extra
}

function installedCli(id: AcpPresetId, env: NodeJS.ProcessEnv, settings: Settings['acp']): BuiltinCli {
  const manual = settings?.nativePaths?.[id]
  if (id === 'zcode') {
    const selected = resolveZcodeExecutableFor(manual, env)
    if (!selected) throw new Error(manual || env.CRUX_ZCODE_BIN || env.TRELLIS_ZCODE_BIN || env.ZCODE_BIN
      ? '指定的 ZCode 路径不可用，请重新选择官方安装目录' : '未检测到 ZCode，请选择官方安装目录')
    return builtinCli(id, selected.path)
  }
  const spec = ACP_PRESETS[id]
  const selected = manual || findExecutable(spec.commandName, env)
  if (!selected) throw new Error(spec.missingHint)
  return builtinCli(id, selected)
}

export function selectedPiCli(settings: Settings['acp'], env = launchEnvironment('pi-acp', process.env, settings?.runtimeDefaults?.['pi-acp'] ?? {})): string | undefined {
  const name = ACP_PRESETS['pi-acp'].dependency.commandName
  return settings?.nativePaths?.pi || env.PI_ACP_PI_COMMAND || findExecutable(name, env)
}

function piCli(env: Record<string, string>, settings: Settings['acp']): BuiltinCli {
  const selected = selectedPiCli(settings, env)
  if (!selected) throw new Error('已找到 pi-acp，但缺少独立的 Pi CLI，请安装 pi 后重新探测')
  const cli = builtinCli('pi', selected)
  if (process.platform === 'win32' && cli.script && cli.path === cli.entry) throw new Error('Pi CLI 需要使用 pi.exe 或 npm 安装的 pi.cmd')
  return cli
}

export async function validatePiSetup(settings: Settings['acp']): Promise<void> {
  const env = launchEnvironment('pi-acp', process.env, settings?.runtimeDefaults?.['pi-acp'] ?? {})
  const cli = selectedPiCli(settings, env) ? piCli(env, settings) : undefined
  const node = await validateNodeExecutable(builtinNode(settings?.nodePath, env))
  if (cli?.script !== false && /^v22\.1[3-8]\./.test(node.version)) throw new Error('Pi CLI 需要 Node.js >=22.19，请先配置 Node.js')
}

export function resolveBuiltinAcpLaunch(userData: string, instanceId: AcpPresetId, env: NodeJS.ProcessEnv = process.env, model?: string, cwd?: string): BuiltinAcpLaunch {
  return builtinLaunch(userData, instanceId, env, model, undefined, cwd)
}

export function builtinRuntimeEnvironment(userData: string, id: AcpPresetId, options: AcpRuntimeDefaults): Record<string, string> {
  const selected = resolveBuiltinAcpLaunch(userData, id)
  const effective = builtinLaunch(userData, id, process.env, undefined, options)
  if (selected.command !== effective.command || JSON.stringify(selected.baseArgs) !== JSON.stringify(effective.baseArgs)
    || selected.pi?.path !== effective.pi?.path || selected.node !== effective.node) throw new Error('会话配置改变了已验证的引擎路径，请重新选择')
  return effective.env
}

function builtinLaunch(userData: string, instanceId: AcpPresetId, env: NodeJS.ProcessEnv, model?: string, options?: AcpRuntimeDefaults, cwd?: string): BuiltinAcpLaunch {
  if (!isAcpPresetId(instanceId)) throw new Error('内置 ACP 引擎不存在')
  const settings = getSettings().acp
  if (settings?.agents?.some(item => item.id === instanceId)) throw new Error('此标识由旧自定义引擎占用，不能替换为内置引擎')
  const defaults = options ?? resolveAcpLaunchOptions(settings?.runtimeDefaults?.[instanceId], undefined, process.platform)
  const childEnv = launchEnvironment(instanceId, env, defaults)
  const cli = installedCli(instanceId, childEnv, settings)
  const pi = instanceId === 'pi-acp' ? piCli(childEnv, settings) : undefined
  const node = instanceId === 'zcode' || cli.script || pi?.script ? builtinNode(settings?.nodePath, childEnv) : undefined
  const files = new Set<string>()
  for (const installed of [cli, pi]) {
    if (!installed) continue
    files.add(installed.path)
    files.add(installed.entry)
    if (installed.manifest) files.add(installed.manifest)
  }
  if (node) files.add(node)
  const baseArgs: string[] = [...ACP_PRESETS[instanceId].launchArgs]
  if (instanceId === 'gemini' && model !== undefined) {
    if (!acpModelIdSchema.safeParse(model).success || model.startsWith('-')) throw new Error('Gemini 模型 ID 无效')
    baseArgs.push('--model', model)
  }
  if (pi) {
    childEnv.PI_ACP_PI_COMMAND = pi.path
    if (node && pi.script) {
      const adjacent = join(dirname(pi.path), 'node.exe')
      if (process.platform === 'win32' && regularFile(adjacent) && realpathSync.native(adjacent) !== node) {
        throw new Error('Pi CLI 的 npm 入口使用了另一份 Node.js，请核对安装路径')
      }
      childEnv.PATH = [dirname(node), childEnv.PATH].filter(Boolean).join(delimiter)
      if (process.platform === 'win32') childEnv.NODEFAULTCURRENTDIRECTORYINEXEPATH = '1'
    }
  }
  if (instanceId === 'zcode' && settings?.zcode?.adapter === 'community') {
    const directory = join(userData, 'acp', 'runtimes', 'zcode', MANAGED_ADAPTERS.zcode.version)
    const adapter = inspectManagedRuntime('zcode', directory)
    if (adapter.status !== 'ready') throw new Error('ZCode 社区适配器未安装或校验失败，请重新安装')
    if (!node || defaults.args?.length) throw new Error('ZCode 社区适配器需要独立 Node.js，且不支持额外启动参数')
    const config = join(directory, 'config')
    const bundled = resolveAdapterEntry()
    if (!bundled) throw new Error('缺少 ZCode 数据目录校验组件，请重新安装应用')
    const sources = join(dirname(bundled), 'community-provider-sources.mjs')
    const { root, builtin, providers, desktop } = zcodeSources(childEnv, cli)
    if (!isAbsolute(root) || root !== root.trim() || !isAbsolute(desktop) || childEnv.ZCODE_HOME && childEnv.ZCODE_HOME !== join(root, '.zcode')
      || providers !== join(root, '.zcode', 'v2', 'provider_config.json')) throw new Error('ZCode 社区适配器需要使用同一份桌面端数据目录')
    for (const key of Object.keys(childEnv)) {
      if (/^ZCODE_ACP_/i.test(key)) delete childEnv[key]
    }
    delete childEnv.CRUX_ZCODE_STARTUP_CACHE_DIR
    if (builtin) childEnv.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin
    Object.assign(childEnv, {
      ZCODE_BIN: cli.entry, ZCODE_NODE: node, XDG_CONFIG_HOME: config, ZCODE_DATA_BASE_DIR: root,
      CRUX_ZCODE_DESKTOP_SETTINGS: desktop, ZCODE_ACP_RUNTIME: 'node',
      ZCODE_ACP_BACKEND: 'zcode', ZCODE_ACP_MODE: 'guarded', ZCODE_ACP_REMOTE: '0',
      ZCODE_ACP_PUSH_ENABLED: '0', ZCODE_ACP_QUOTA_AUTO_RESUME: '0',
      ZCODE_ENABLE_AUTOMATION_TOOLS: settings.zcode.enableAutomationTools ? '1' : '0',
    })
    files.add(adapter.entry)
    files.add(sources)
    files.add(join(dirname(bundled), 'provider-config.mjs'))
    files.add(join(directory, 'package-lock.json'))
    baseArgs.splice(0, baseArgs.length, '--import', pathToFileURL(sources).href, adapter.entry, 'server')
  } else if (instanceId === 'zcode') {
    delete childEnv.ZCODE_ACP_BACKEND
    const adapter = resolveAdapterEntry()
    if (!adapter) throw new Error('ZCode 内置适配器文件缺失，请重新安装应用')
    const directory = dirname(adapter)
    for (const file of ZCODE_FILES) files.add(join(directory, file))
    files.add(join(directory, '..', 'package.json'))
    baseArgs.push(adapter, '--zcode-bin', cli.entry)
    if (settings?.zcode?.enableAutomationTools === true) baseArgs.push('--enable-automation-tools')
    const paths = profilePaths(userData, isPackagedApp() ? 'production' : 'development')
    childEnv.CRUX_ZCODE_STARTUP_CACHE_DIR = join(paths.cache, 'zcode')
    delete childEnv.CRUX_ZCODE_DIAGNOSTICS_DIR
    delete childEnv.TRELLIS_ZCODE_DIAGNOSTICS_DIR
  } else if (cli.script) baseArgs.unshift(cli.entry)
  const args = [...baseArgs, ...extraArguments(instanceId, defaults)]
  const command = (instanceId === 'zcode' || cli.script) && node ? node : cli.entry
  const relevant = ENGINE_ENVIRONMENT[instanceId]
  const launch = {
    userData, instanceId, protocol: ACP_PRESETS[instanceId].allowedVersions, command, args, defaults: { ...defaults, modelId: undefined },
    selection: [settings?.nativePaths?.[instanceId], pi && settings?.nativePaths?.pi, node && settings?.nodePath],
    environment: Object.keys(childEnv).filter(key => COMMON_ENVIRONMENT.test(key) || relevant.test(key)).sort().map(key => [key, childEnv[key]]),
    files: [...files].map(path => executableIdentity(path)), configuration: configurationFiles(instanceId, childEnv, cli),
    workspace: instanceId === 'gemini' && cwd !== undefined ? geminiWorkspaceFiles(cwd, childEnv) : undefined,
  }
  const identity = createHash('sha256').update(JSON.stringify(launch)).digest('hex')
  const catalogIdentity = instanceId === 'gemini' ? createHash('sha256').update(JSON.stringify({
    ...launch, configuration: configurationFiles(instanceId, childEnv, cli, true),
  })).digest('hex') : identity
  return { command, args, baseArgs, env: childEnv, identity, catalogIdentity, instanceId, cli, pi, node, userData }
}

export async function validateBuiltinAcpLaunch(launch: BuiltinAcpLaunch, inventoryValidator?: typeof validateNodeExecutable): Promise<NodeExecutable | undefined> {
  if (!launch.node) return undefined
  const sqlite = launch.instanceId === 'zcode'
  const node = await (inventoryValidator ?? validateNodeExecutable)(launch.node, { sqlite })
  if (sqlite && launch.env.ZCODE_ACP_BACKEND === 'zcode' && /^v22\.1[3-5]\./.test(node.version)) throw new Error('ZCode 社区适配器需要 Node.js >=22.16')
  if ((launch.pi?.script || launch.instanceId === 'dsh') && /^v22\.1[3-8]\./.test(node.version)) throw new Error(`${ACP_PRESETS[launch.instanceId].name} 需要 Node.js >=22.19`)
  if (sqlite && !inventoryValidator && launch.env.CRUX_ZCODE_STARTUP_CACHE_DIR) profileDirectory(launch.userData, launch.env.CRUX_ZCODE_STARTUP_CACHE_DIR)
  return node
}
