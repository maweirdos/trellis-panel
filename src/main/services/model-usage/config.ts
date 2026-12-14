import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  LOCAL_USAGE_PROVIDER_IDS,
  type CustomUsageSourceInput,
  type CustomUsageSourceKind,
  type CustomUsageSourceProjection,
  type LocalUsageProviderId,
  type ModelUsageConfigPatch,
  type ModelUsageConfigProjection,
} from '../../../shared/model-usage'
import { writeAtomic } from '../../platform/files'
import { getUserDataPath } from '../../platform/host-env'
import { protectedStorage } from '../../platform/protected-storage'

export interface StoredCustomUsageSource {
  readonly id: string
  readonly name: string
  readonly kind: CustomUsageSourceKind
  readonly baseUrl: string
  readonly apiKey: string
  readonly apiKeyEncrypted: boolean
  readonly secretPreview?: string
  readonly userId?: string
  readonly enabled: boolean
  readonly createdAt: string
  readonly updatedAt: string
}

export interface StoredModelUsageConfig {
  readonly version: 1
  readonly enabledLocalSources: Record<LocalUsageProviderId, boolean>
  readonly enableOfficialQuotaProbes: {
    codex: boolean
    claude: boolean
    antigravity: boolean
    configuredApiProviders: boolean
  }
  readonly customSources: StoredCustomUsageSource[]
}

const VALID_CUSTOM_KINDS = new Set<CustomUsageSourceKind>([
  'new-api',
  'one-api',
  'openai-billing',
  'openai-admin',
  'anthropic-admin',
])

export function modelUsageDirectory(baseUserDataDir?: string): string {
  const dir = join(baseUserDataDir ?? getUserDataPath(), 'model-usage')
  mkdirSync(dir, { recursive: true })
  return dir
}

function configPath(baseUserDataDir?: string): string {
  return join(modelUsageDirectory(baseUserDataDir), 'config.json')
}

export function defaultModelUsageConfig(): StoredModelUsageConfig {
  return {
    version: 1,
    enabledLocalSources: {
      codex: true,
      claude: true,
      antigravity: true,
      opencode: true,
      'gemini-cli': true,
      pi: true,
      crux: true,
    },
    enableOfficialQuotaProbes: {
      codex: true,
      claude: true,
      antigravity: true,
      configuredApiProviders: true,
    },
    customSources: [],
  }
}

export function maskSecretTail(plain: string): string | undefined {
  const trimmed = plain.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= 6) return '••••'
  return `••••${trimmed.slice(-4)}`
}

export function encryptUsageSecret(plain: string): { apiKey: string; apiKeyEncrypted: boolean; secretPreview?: string } {
  const trimmed = plain.trim()
  if (!trimmed) return { apiKey: '', apiKeyEncrypted: false }
  const secretPreview = maskSecretTail(trimmed)
  try {
    if (protectedStorage.isEncryptionAvailable()) {
      return {
        apiKey: protectedStorage.encryptString(trimmed).toString('base64'),
        apiKeyEncrypted: true,
        secretPreview,
      }
    }
  } catch {
    // 保护服务暂不可用时退回明文存储（仅非打包开发态），正式环境走原生保护
  }
  return { apiKey: trimmed, apiKeyEncrypted: false, secretPreview }
}

export function decryptUsageSecret(source: { readonly apiKey?: string; readonly apiKeyEncrypted?: boolean }): string {
  const raw = source.apiKey ?? ''
  if (!raw) return ''
  if (!source.apiKeyEncrypted) return raw.trim()
  if (!protectedStorage.isEncryptionAvailable()) {
    throw new Error('系统凭据保护服务不可用，无法解密已保存的密钥。')
  }
  return protectedStorage.decryptString(Buffer.from(raw, 'base64')).trim()
}

function normalizeStoredConfig(raw: unknown): StoredModelUsageConfig {
  const base = defaultModelUsageConfig()
  if (!raw || typeof raw !== 'object') return base
  const record = raw as Record<string, unknown>

  const enabledLocalSources = { ...base.enabledLocalSources }
  if (record.enabledLocalSources && typeof record.enabledLocalSources === 'object') {
    const src = record.enabledLocalSources as Record<string, unknown>
    for (const id of LOCAL_USAGE_PROVIDER_IDS) {
      if (typeof src[id] === 'boolean') enabledLocalSources[id] = src[id]
    }
  }

  const enableOfficialQuotaProbes = { ...base.enableOfficialQuotaProbes }
  if (record.enableOfficialQuotaProbes && typeof record.enableOfficialQuotaProbes === 'object') {
    const src = record.enableOfficialQuotaProbes as Record<string, unknown>
    if (typeof src.codex === 'boolean') enableOfficialQuotaProbes.codex = src.codex
    if (typeof src.claude === 'boolean') enableOfficialQuotaProbes.claude = src.claude
    if (typeof src.antigravity === 'boolean') enableOfficialQuotaProbes.antigravity = src.antigravity
    if (typeof src.configuredApiProviders === 'boolean') {
      enableOfficialQuotaProbes.configuredApiProviders = src.configuredApiProviders
    }
  }

  const customSources: StoredCustomUsageSource[] = []
  if (Array.isArray(record.customSources)) {
    for (const item of record.customSources) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : ''
      const name = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : ''
      const kind = typeof row.kind === 'string' && VALID_CUSTOM_KINDS.has(row.kind as CustomUsageSourceKind)
        ? (row.kind as CustomUsageSourceKind)
        : null
      const baseUrl = typeof row.baseUrl === 'string' ? row.baseUrl.trim() : ''
      if (!id || !name || !kind || !baseUrl) continue
      customSources.push({
        id,
        name,
        kind,
        baseUrl,
        apiKey: typeof row.apiKey === 'string' ? row.apiKey : '',
        apiKeyEncrypted: row.apiKeyEncrypted === true,
        secretPreview: typeof row.secretPreview === 'string' ? row.secretPreview : undefined,
        userId: typeof row.userId === 'string' && row.userId.trim() ? row.userId.trim() : undefined,
        enabled: row.enabled !== false,
        createdAt: typeof row.createdAt === 'string' ? row.createdAt : new Date().toISOString(),
        updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : new Date().toISOString(),
      })
    }
  }

  return {
    version: 1,
    enabledLocalSources,
    enableOfficialQuotaProbes,
    customSources,
  }
}

export function readModelUsageConfig(baseUserDataDir?: string): StoredModelUsageConfig {
  const file = configPath(baseUserDataDir)
  if (!existsSync(file)) return defaultModelUsageConfig()
  try {
    const raw = readFileSync(file, 'utf8')
    return normalizeStoredConfig(JSON.parse(raw))
  } catch {
    return defaultModelUsageConfig()
  }
}

export function writeModelUsageConfig(config: StoredModelUsageConfig, baseUserDataDir?: string): void {
  const file = configPath(baseUserDataDir)
  writeAtomic(file, JSON.stringify(config, null, 2), { retryWindowsRename: true })
}

export function projectCustomSource(source: StoredCustomUsageSource): CustomUsageSourceProjection {
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    baseUrl: source.baseUrl,
    ...(source.userId ? { userId: source.userId } : {}),
    enabled: source.enabled,
    hasSecret: Boolean(source.apiKey),
    ...(source.secretPreview ? { secretPreview: source.secretPreview } : {}),
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  }
}

export function projectModelUsageConfig(config: StoredModelUsageConfig): ModelUsageConfigProjection {
  return {
    enabledLocalSources: { ...config.enabledLocalSources },
    enableOfficialQuotaProbes: { ...config.enableOfficialQuotaProbes },
    customSources: config.customSources.map(projectCustomSource),
  }
}

export function applyModelUsageConfigPatch(
  patch: ModelUsageConfigPatch,
  baseUserDataDir?: string,
): StoredModelUsageConfig {
  const current = readModelUsageConfig(baseUserDataDir)
  const enabledLocalSources = { ...current.enabledLocalSources }
  if (patch.enabledLocalSources) {
    for (const id of LOCAL_USAGE_PROVIDER_IDS) {
      const value = patch.enabledLocalSources[id]
      if (typeof value === 'boolean') enabledLocalSources[id] = value
    }
  }

  const enableOfficialQuotaProbes = { ...current.enableOfficialQuotaProbes }
  if (patch.enableOfficialQuotaProbes) {
    if (typeof patch.enableOfficialQuotaProbes.codex === 'boolean') {
      enableOfficialQuotaProbes.codex = patch.enableOfficialQuotaProbes.codex
    }
    if (typeof patch.enableOfficialQuotaProbes.claude === 'boolean') {
      enableOfficialQuotaProbes.claude = patch.enableOfficialQuotaProbes.claude
    }
    if (typeof patch.enableOfficialQuotaProbes.antigravity === 'boolean') {
      enableOfficialQuotaProbes.antigravity = patch.enableOfficialQuotaProbes.antigravity
    }
    if (typeof patch.enableOfficialQuotaProbes.configuredApiProviders === 'boolean') {
      enableOfficialQuotaProbes.configuredApiProviders = patch.enableOfficialQuotaProbes.configuredApiProviders
    }
  }

  let customSources = [...current.customSources]
  if (patch.upsertCustomSource) {
    customSources = upsertCustomSourceList(customSources, patch.upsertCustomSource)
  }

  const next: StoredModelUsageConfig = {
    version: 1,
    enabledLocalSources,
    enableOfficialQuotaProbes,
    customSources,
  }
  writeModelUsageConfig(next, baseUserDataDir)
  return next
}

function upsertCustomSourceList(
  list: StoredCustomUsageSource[],
  input: CustomUsageSourceInput,
): StoredCustomUsageSource[] {
  const nowIso = new Date().toISOString()
  const existingIndex = input.id ? list.findIndex((item) => item.id === input.id) : -1
  const existing = existingIndex >= 0 ? list[existingIndex] : undefined
  const providedKey = input.apiKey?.trim() ?? ''
  const secretState = providedKey
    ? encryptUsageSecret(providedKey)
    : input.keepExistingSecret && existing
      ? {
          apiKey: existing.apiKey,
          apiKeyEncrypted: existing.apiKeyEncrypted,
          secretPreview: existing.secretPreview,
        }
      : { apiKey: '', apiKeyEncrypted: false, secretPreview: undefined }

  const record: StoredCustomUsageSource = {
    id: existing?.id ?? `custom-${randomUUID().slice(0, 8)}`,
    name: input.name.trim(),
    kind: input.kind,
    baseUrl: input.baseUrl.trim().replace(/\/+$/, ''),
    apiKey: secretState.apiKey,
    apiKeyEncrypted: secretState.apiKeyEncrypted,
    ...(secretState.secretPreview ? { secretPreview: secretState.secretPreview } : {}),
    ...(input.userId?.trim() ? { userId: input.userId.trim() } : {}),
    enabled: input.enabled,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  }

  if (existingIndex >= 0) {
    const next = [...list]
    next[existingIndex] = record
    return next
  }
  return [...list, record]
}

export function deleteStoredCustomUsageSource(id: string, baseUserDataDir?: string): StoredModelUsageConfig {
  const current = readModelUsageConfig(baseUserDataDir)
  const next: StoredModelUsageConfig = {
    ...current,
    customSources: current.customSources.filter((item) => item.id !== id),
  }
  writeModelUsageConfig(next, baseUserDataDir)
  return next
}
