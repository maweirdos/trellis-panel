/**
 * 只读模型来源元数据识别（原生账号 / CC Switch / Magpie / 自定义代理）。
 * 仅用于为驱动原生返回的模型目录补充来源标签（group / providerId）与缓存指纹，
 * 绝不伪造驱动未声明的模型，也不向日志或 IPC 暴露密钥与完整私有地址。
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const MAX_READ_BYTES = 512 * 1024

interface CcSwitchAppState {
  mode?: string
  attached?: boolean
  proxy_route?: string
  stack?: {
    enabled?: boolean
    members?: string[]
    keys?: Record<string, string>
  }
}

interface CodexConfigMeta {
  modelProvider?: string
  modelCatalogJson?: string
  model?: string
  profile?: string
  baseUrl?: string
  providerKeys: Record<string, string>
  providerUrls: Record<string, string>
}

interface ClaudeSettingsMeta {
  baseUrl?: string
  apiKey?: string
  authToken?: string
  aliases: Record<string, string>
}

export interface CodexBindingMetadata {
  readonly configHome: string
  readonly activeProvider: string | null
  readonly activeBaseUrl: string | null
  readonly authMode: string | null
  readonly accountIdentity: string | null
}

export interface ClaudeBindingMetadata {
  readonly configHome: string
  readonly baseUrl: string | null
  readonly useBedrock: string | null
  readonly useVertex: string | null
  readonly accountIdentity: string | null
}

export interface ModelProvenance {
  readonly group: string
  readonly providerId?: string
}

function readSmallText(filePath: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_READ_BYTES) return undefined
    const buf = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null)
      if (n <= 0) break
      offset += n
    }
    return buf.subarray(0, offset).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function resolveUserHome(env: NodeJS.ProcessEnv): string {
  const fromEnv = process.platform === 'win32' ? env.USERPROFILE : env.HOME
  return fromEnv && isAbsolute(fromEnv) ? fromEnv : homedir()
}

function readCcSwitchApp(home: string, app: 'codex' | 'claude'): CcSwitchAppState | undefined {
  const raw = readSmallText(join(home, '.cc-switch', 'live-state.json'))
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as { apps?: Record<string, CcSwitchAppState> } | null
    const entry = parsed?.apps?.[app]
    return entry && typeof entry === 'object' ? entry : undefined
  } catch {
    return undefined
  }
}

function unquoteTomlString(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try { return JSON.parse(trimmed) as string } catch { return undefined }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  return undefined
}

export function readCodexConfig(configHome: string): CodexConfigMeta {
  const meta: CodexConfigMeta = { providerUrls: Object.create(null), providerKeys: Object.create(null) }
  const raw = readSmallText(join(configHome, 'config.toml'))
  if (!raw) return meta

  let currentProvider: string | undefined
  let currentProfile: string | undefined
  const profileProviders: Record<string, string> = Object.create(null)
  let inRoot = true
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) {
      inRoot = false
      const providerSection = /^\[model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\]$/.exec(trimmed)
      currentProvider = providerSection?.[1] ?? providerSection?.[2] ?? providerSection?.[3]
      const profileSection = /^\[profiles\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\]$/.exec(trimmed)
      currentProfile = profileSection?.[1] ?? profileSection?.[2] ?? profileSection?.[3]
      continue
    }
    const kv = /^([A-Za-z0-9_]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/.exec(trimmed)
    if (!kv) continue
    const val = unquoteTomlString(kv[2])
    if (!val) continue
    if (inRoot && kv[1] === 'model_provider') meta.modelProvider = val
    if (inRoot && kv[1] === 'model') meta.model = val
    if (inRoot && kv[1] === 'profile') meta.profile = val
    if (inRoot && kv[1] === 'openai_base_url') meta.baseUrl = val
    if (currentProvider && kv[1] === 'env_key') meta.providerKeys[currentProvider] = val
    if (inRoot && kv[1] === 'model_catalog_json') meta.modelCatalogJson = val
    if (currentProvider && kv[1] === 'base_url') meta.providerUrls[currentProvider] = val
    if (currentProfile && kv[1] === 'model_provider') profileProviders[currentProfile] = val
  }
  if (!meta.modelProvider && meta.profile && profileProviders[meta.profile]) {
    meta.modelProvider = profileProviders[meta.profile]
  }
  return meta
}

function readClaudeSettings(configHome: string, env: NodeJS.ProcessEnv): ClaudeSettingsMeta {
  const aliases: Record<string, string> = {}
  let baseUrl = env.ANTHROPIC_BASE_URL
  let apiKey = env.ANTHROPIC_API_KEY
  let authToken = env.ANTHROPIC_AUTH_TOKEN
  const raw = readSmallText(join(configHome, 'settings.json'))
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { env?: Record<string, unknown> } | null
      const fileEnv = parsed?.env
      if (fileEnv && typeof fileEnv === 'object') {
        if (!baseUrl && typeof fileEnv.ANTHROPIC_BASE_URL === 'string') baseUrl = fileEnv.ANTHROPIC_BASE_URL
        if (!apiKey && typeof fileEnv.ANTHROPIC_API_KEY === 'string') apiKey = fileEnv.ANTHROPIC_API_KEY
        if (!authToken && typeof fileEnv.ANTHROPIC_AUTH_TOKEN === 'string') authToken = fileEnv.ANTHROPIC_AUTH_TOKEN
        if (typeof fileEnv.ANTHROPIC_MODEL === 'string') aliases.default = fileEnv.ANTHROPIC_MODEL
        if (typeof fileEnv.ANTHROPIC_DEFAULT_OPUS_MODEL === 'string') aliases.opus = fileEnv.ANTHROPIC_DEFAULT_OPUS_MODEL
        if (typeof fileEnv.ANTHROPIC_DEFAULT_SONNET_MODEL === 'string') aliases.sonnet = fileEnv.ANTHROPIC_DEFAULT_SONNET_MODEL
        if (typeof fileEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'string') aliases.haiku = fileEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL
      }
    } catch { /* ignore malformed settings */ }
  }
  if (env.ANTHROPIC_MODEL) aliases.default = env.ANTHROPIC_MODEL
  if (env.ANTHROPIC_DEFAULT_OPUS_MODEL) aliases.opus = env.ANTHROPIC_DEFAULT_OPUS_MODEL
  if (env.ANTHROPIC_DEFAULT_SONNET_MODEL) aliases.sonnet = env.ANTHROPIC_DEFAULT_SONNET_MODEL
  if (env.ANTHROPIC_DEFAULT_HAIKU_MODEL) aliases.haiku = env.ANTHROPIC_DEFAULT_HAIKU_MODEL
  return { baseUrl, apiKey, authToken, aliases }
}

function normalizeConfigHome(rawPath: string): string {
  const normalized = resolve(rawPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function normalizeEndpointUrl(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`
  } catch {
    return trimmed.replace(/\/+$/, '') || null
  }
}

function extractStableJwtIdentity(token: unknown): string | null {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2 || !parts[1]) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown> | null
    if (!payload || typeof payload !== 'object') return null
    const authClaim = payload['https://api.openai.com/auth']
    if (authClaim && typeof authClaim === 'object') {
      const accountId = (authClaim as Record<string, unknown>).chatgpt_account_id
      if (typeof accountId === 'string' && accountId.trim()) return `chatgpt:${accountId.trim()}`
    }
    for (const field of ['chatgpt_account_id', 'account_id', 'sub', 'email'] as const) {
      const value = payload[field]
      if (typeof value === 'string' && value.trim()) return `${field}:${value.trim()}`
    }
  } catch { /* ignore non-JWT tokens */ }
  return null
}

function readCodexAuthIdentity(configHome: string, env: NodeJS.ProcessEnv): { readonly authMode: string | null; readonly accountIdentity: string | null } {
  const envKey = env.CODEX_API_KEY?.trim() || env.OPENAI_API_KEY?.trim()
  if (envKey) return { authMode: 'env-apikey', accountIdentity: envKey }
  const raw = readSmallText(join(configHome, 'auth.json'))
  if (!raw) return { authMode: null, accountIdentity: null }
  try {
    const parsed = JSON.parse(raw) as {
      auth_mode?: unknown
      OPENAI_API_KEY?: unknown
      tokens?: { account_id?: unknown; id_token?: unknown; api_key?: unknown }
    } | null
    if (!parsed || typeof parsed !== 'object') return { authMode: null, accountIdentity: null }
    const authMode = typeof parsed.auth_mode === 'string' && parsed.auth_mode.trim() ? parsed.auth_mode.trim().toLowerCase() : null
    if (typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim()) {
      return { authMode: authMode ?? 'apikey', accountIdentity: `apikey:${parsed.OPENAI_API_KEY.trim()}` }
    }
    const tokens = parsed.tokens
    if (tokens && typeof tokens === 'object') {
      if (typeof tokens.account_id === 'string' && tokens.account_id.trim()) {
        return { authMode: authMode ?? 'chatgpt', accountIdentity: `account:${tokens.account_id.trim()}` }
      }
      const jwtIdentity = extractStableJwtIdentity(tokens.id_token)
      if (jwtIdentity) return { authMode: authMode ?? 'chatgpt', accountIdentity: jwtIdentity }
      if (typeof tokens.api_key === 'string' && tokens.api_key.trim()) {
        return { authMode: authMode ?? 'apikey', accountIdentity: `apikey:${tokens.api_key.trim()}` }
      }
    }
    return { authMode, accountIdentity: null }
  } catch {
    return { authMode: null, accountIdentity: null }
  }
}

function readClaudeCredentialsIdentity(configHome: string): string | null {
  const raw = readSmallText(join(configHome, '.credentials.json'))
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as {
      claudeAiOauth?: { accountUuid?: unknown; organizationUuid?: unknown }
    } | null
    const oauth = parsed?.claudeAiOauth
    if (!oauth || typeof oauth !== 'object') return null
    const account = typeof oauth.accountUuid === 'string' && oauth.accountUuid.trim() ? oauth.accountUuid.trim() : null
    const org = typeof oauth.organizationUuid === 'string' && oauth.organizationUuid.trim() ? oauth.organizationUuid.trim() : null
    return account || org ? `oauth:${account ?? ''}:${org ?? ''}` : null
  } catch {
    return null
  }
}

export function readCodexBindingMetadata(env: NodeJS.ProcessEnv = process.env): CodexBindingMetadata {
  const home = resolveUserHome(env)
  const configHome = env.CODEX_HOME && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, '.codex')
  const config = readCodexConfig(configHome)
  const activeProvider = config.modelProvider?.trim() || null
  const providerUrl = activeProvider ? config.providerUrls[activeProvider] : undefined
  const activeBaseUrl = normalizeEndpointUrl(env.OPENAI_BASE_URL || providerUrl)
  const auth = readCodexAuthIdentity(configHome, env)
  return {
    configHome: normalizeConfigHome(configHome),
    activeProvider,
    activeBaseUrl,
    authMode: auth.authMode,
    accountIdentity: auth.accountIdentity,
  }
}

export function readClaudeBindingMetadata(env: NodeJS.ProcessEnv = process.env): ClaudeBindingMetadata {
  const home = resolveUserHome(env)
  const configHome = env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(home, '.claude')
  const settings = readClaudeSettings(configHome, env)
  const apiKey = settings.apiKey?.trim()
  const authToken = settings.authToken?.trim()
  const oauthToken = env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
  const accountIdentity = apiKey
    ? `apikey:${apiKey}`
    : authToken
      ? `authtoken:${authToken}`
      : oauthToken
        ? `env-oauth:${oauthToken}`
        : readClaudeCredentialsIdentity(configHome)
  return {
    configHome: normalizeConfigHome(configHome),
    baseUrl: normalizeEndpointUrl(settings.baseUrl),
    useBedrock: env.CLAUDE_CODE_USE_BEDROCK?.trim() || null,
    useVertex: env.CLAUDE_CODE_USE_VERTEX?.trim() || null,
    accountIdentity,
  }
}

export function catalogIdentity(app: 'codex' | 'claude', env: NodeJS.ProcessEnv): unknown[] | undefined {
  const state = readCcSwitchApp(resolveUserHome(env), app)
  const route = state?.attached ? [state.mode, state.proxy_route, state.stack] : null
  if (app === 'claude') {
    const identity = readClaudeBindingMetadata(env)
    if (!identity.accountIdentity || identity.accountIdentity.startsWith('oauth::') || identity.useBedrock || identity.useVertex) return undefined
    return [identity, route]
  }
  const identity = readCodexBindingMetadata(env)
  const config = readCodexConfig(identity.configHome)
  const providerKey = config.providerKeys[identity.activeProvider ?? '']
  if (config.profile || (providerKey ? !env[providerKey] : !identity.accountIdentity)) return undefined
  return [identity, route, config.baseUrl, config.providerUrls[identity.activeProvider ?? ''], config.modelCatalogJson,
    providerKey, providerKey && env[providerKey]]
}

function safeHostLabel(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined
  try {
    return new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

function isMagpieHint(...hints: Array<string | undefined>): boolean {
  return hints.some(hint => Boolean(hint && /magpie/i.test(hint)))
}

export function codexProvenanceStatPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = resolveUserHome(env)
  const configHome = env.CODEX_HOME && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, '.codex')
  const paths = [join(home, '.cc-switch', 'live-state.json')]
  const config = readCodexConfig(configHome)
  if (config.modelCatalogJson) {
    const catalogPath = resolve(configHome, config.modelCatalogJson)
    if (/(?:^|[/\\])cc-switch-model-catalog\.json$/i.test(catalogPath)) {
      paths.push(catalogPath)
    }
  }
  return paths
}

export function claudeProvenanceStatPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = resolveUserHome(env)
  return [join(home, '.cc-switch', 'live-state.json')]
}

export function createCodexProvenanceResolver(env: NodeJS.ProcessEnv = process.env): (modelId: string) => ModelProvenance {
  const home = resolveUserHome(env)
  const configHome = env.CODEX_HOME && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, '.codex')
  const ccState = readCcSwitchApp(home, 'codex')
  const config = readCodexConfig(configHome)
  const stackKeys = ccState?.stack?.keys ?? {}
  const activeProvider = config.modelProvider
  const activeProviderUrl = activeProvider ? config.providerUrls[activeProvider] : undefined
  const envBaseUrl = env.OPENAI_BASE_URL

  return (modelId: string): ModelProvenance => {
    const ccsMatch = /^ccs-([^/]+)\//.exec(modelId)
    if (ccsMatch) {
      const key = ccsMatch[1]
      const mapped = stackKeys[key] ?? key
      return { group: 'cc-switch', providerId: mapped }
    }
    if (isMagpieHint(activeProvider, activeProviderUrl, envBaseUrl)) {
      return { group: 'magpie', providerId: activeProvider || 'magpie' }
    }
    if (ccState?.attached) {
      return { group: 'cc-switch', providerId: ccState.proxy_route || activeProvider || 'cc-switch' }
    }
    if (activeProvider && activeProvider.toLowerCase() !== 'openai') {
      return { group: 'custom', providerId: activeProvider }
    }
    const host = safeHostLabel(envBaseUrl)
    if (host && !host.endsWith('openai.com')) {
      return { group: 'custom', providerId: host }
    }
    return { group: 'native', providerId: 'openai' }
  }
}

export function createClaudeProvenanceResolver(env: NodeJS.ProcessEnv = process.env): (modelId: string) => ModelProvenance {
  const home = resolveUserHome(env)
  const configHome = env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : join(home, '.claude')
  const ccState = readCcSwitchApp(home, 'claude')
  const settings = readClaudeSettings(configHome, env)
  const stackKeys = ccState?.stack?.keys ?? {}

  return (modelId: string): ModelProvenance => {
    const resolved = settings.aliases[modelId.toLowerCase()] ?? modelId
    const ccsMatch = /^ccs-claude-([^-]+)--/.exec(resolved) ?? /^ccs-claude-([^-]+)--/.exec(modelId)
    if (ccsMatch) {
      const key = ccsMatch[1]
      const mapped = stackKeys[key] ?? key
      return { group: 'cc-switch', providerId: mapped }
    }
    if (isMagpieHint(settings.baseUrl, resolved, modelId)) {
      return { group: 'magpie', providerId: 'magpie' }
    }
    if (ccState?.attached) {
      return { group: 'cc-switch', providerId: ccState.proxy_route || 'cc-switch' }
    }
    const host = safeHostLabel(settings.baseUrl)
    if (host && !host.endsWith('anthropic.com')) {
      return { group: 'custom', providerId: host }
    }
    return { group: 'native', providerId: 'anthropic' }
  }
}
