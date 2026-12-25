/**
 * 知识库 v2 向量嵌入与外部连接器设置管理。
 * 配置持久化于 `<userData>/kb-engine/embedding-settings.json`，API Key 优先经系统安全存储加密，
 * 绝不向渲染层回传明文密钥。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { KbEmbeddingConfig } from '@kb-engine'
import { getUserDataPath } from '@main/platform/host-env'
import { protectedStorage as safeStorage } from '@main/platform/protected-storage'
import { readIntegrationState } from '@main/services/integrations/repository'
import { proxiedFetch } from '@main/services/proxy'
import { getSettings } from '@main/services/store'
import type { KbEmbeddingSettings, KbUpdateEmbeddingSettingsInput } from '@shared/kb-v2'

interface StoredEmbeddingSettings {
  mode: 'local' | 'remote'
  provider?: string
  baseUrl?: string
  model?: string
  apiKeyEnc?: string
  apiKeyPlain?: string
  rerankModel?: string
  rerankBaseUrl?: string
  updatedAt?: number
}

const DEFAULT_STORED: StoredEmbeddingSettings = {
  mode: 'local'
}

export function kbEngineDirectory(): string {
  return join(getUserDataPath(), 'kb-engine')
}

export function kbDatabasePath(): string {
  return join(kbEngineDirectory(), 'kb.sqlite')
}

export function kbEmbeddingSettingsPath(): string {
  return join(kbEngineDirectory(), 'embedding-settings.json')
}

function cleanOptionalText(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLen) : undefined
}

function readStoredSettings(): StoredEmbeddingSettings {
  const file = kbEmbeddingSettingsPath()
  if (!existsSync(file)) return { ...DEFAULT_STORED }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    return {
      mode: raw.mode === 'remote' ? 'remote' : 'local',
      provider: cleanOptionalText(raw.provider, 120),
      baseUrl: cleanOptionalText(raw.baseUrl, 512),
      model: cleanOptionalText(raw.model, 200),
      apiKeyEnc: cleanOptionalText(raw.apiKeyEnc, 4096),
      apiKeyPlain: cleanOptionalText(raw.apiKeyPlain, 4096),
      rerankModel: cleanOptionalText(raw.rerankModel, 200),
      rerankBaseUrl: cleanOptionalText(raw.rerankBaseUrl, 512),
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : undefined
    }
  } catch {
    return { ...DEFAULT_STORED }
  }
}

function writeStoredSettings(next: StoredEmbeddingSettings): void {
  const file = kbEmbeddingSettingsPath()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

function revealStoredApiKey(stored: StoredEmbeddingSettings): string | undefined {
  if (stored.apiKeyEnc) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        const plain = safeStorage.decryptString(Buffer.from(stored.apiKeyEnc, 'base64')).trim()
        if (plain) return plain
      }
    } catch {
      // 解密失败时回退到未配置，避免阻塞本地检索
    }
  }
  return stored.apiKeyPlain?.trim() || undefined
}

function protectApiKey(plain: string): { apiKeyEnc?: string; apiKeyPlain?: string } {
  const trimmed = plain.trim()
  if (!trimmed) return {}
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return { apiKeyEnc: safeStorage.encryptString(trimmed).toString('base64') }
    }
  } catch {
    // 无系统密钥环时回退本机受限文件权限存储
  }
  return { apiKeyPlain: trimmed }
}

function readAiDefaults(): { baseUrl?: string; apiKey?: string } {
  try {
    const ai = getSettings().ai
    return {
      baseUrl: cleanOptionalText(ai?.baseUrl, 512),
      apiKey: cleanOptionalText(ai?.apiKey, 4096)
    }
  } catch {
    return {}
  }
}

export function getPublicEmbeddingSettings(): KbEmbeddingSettings {
  const stored = readStoredSettings()
  const aiDefaults = readAiDefaults()
  const resolvedKey = revealStoredApiKey(stored) ?? (stored.mode === 'remote' ? aiDefaults.apiKey : undefined)
  return {
    mode: stored.mode,
    ...(stored.provider ? { provider: stored.provider } : {}),
    ...(stored.baseUrl ? { baseUrl: stored.baseUrl } : stored.mode === 'remote' && aiDefaults.baseUrl ? { baseUrl: aiDefaults.baseUrl } : {}),
    ...(stored.model ? { model: stored.model } : {}),
    apiKeyConfigured: Boolean(resolvedKey),
    ...(stored.rerankModel ? { rerankModel: stored.rerankModel } : {}),
    ...(stored.rerankBaseUrl ? { rerankBaseUrl: stored.rerankBaseUrl } : {})
  }
}

export function resolveEngineEmbeddingConfig(): KbEmbeddingConfig {
  const stored = readStoredSettings()
  const aiDefaults = readAiDefaults()
  const explicitKey = revealStoredApiKey(stored)
  const baseUrl = stored.baseUrl ?? (stored.mode === 'remote' ? aiDefaults.baseUrl : undefined)
  const apiKey = explicitKey ?? (stored.mode === 'remote' ? aiDefaults.apiKey : undefined)
  return {
    mode: stored.mode,
    ...(stored.provider ? { provider: stored.provider } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(stored.model ? { model: stored.model } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(stored.rerankModel ? { rerankModel: stored.rerankModel } : {}),
    ...(stored.rerankBaseUrl ? { rerankBaseUrl: stored.rerankBaseUrl } : {}),
    ...(apiKey && stored.rerankModel ? { rerankApiKey: apiKey } : {}),
    fetchImpl: (url, init) => proxiedFetch(url, init as Record<string, unknown>)
  }
}

export function saveEmbeddingSettings(input: KbUpdateEmbeddingSettingsInput): {
  publicSettings: KbEmbeddingSettings
  engineConfig: KbEmbeddingConfig
} {
  const current = readStoredSettings()
  let apiKeyEnc = current.apiKeyEnc
  let apiKeyPlain = current.apiKeyPlain

  if (input.clearApiKey) {
    apiKeyEnc = undefined
    apiKeyPlain = undefined
  } else if (typeof input.apiKey === 'string' && input.apiKey.trim()) {
    const protectedKey = protectApiKey(input.apiKey)
    apiKeyEnc = protectedKey.apiKeyEnc
    apiKeyPlain = protectedKey.apiKeyPlain
  }

  const next: StoredEmbeddingSettings = {
    mode: input.mode === 'remote' ? 'remote' : 'local',
    provider: input.provider !== undefined ? cleanOptionalText(input.provider, 120) : current.provider,
    baseUrl: input.baseUrl !== undefined ? cleanOptionalText(input.baseUrl, 512) : current.baseUrl,
    model: input.model !== undefined ? cleanOptionalText(input.model, 200) : current.model,
    ...(apiKeyEnc ? { apiKeyEnc } : {}),
    ...(apiKeyPlain ? { apiKeyPlain } : {}),
    rerankModel: input.rerankModel !== undefined ? cleanOptionalText(input.rerankModel, 200) : current.rerankModel,
    rerankBaseUrl: input.rerankBaseUrl !== undefined ? cleanOptionalText(input.rerankBaseUrl, 512) : current.rerankBaseUrl,
    updatedAt: Date.now()
  }

  writeStoredSettings(next)
  return {
    publicSettings: getPublicEmbeddingSettings(),
    engineConfig: resolveEngineEmbeddingConfig()
  }
}

export function isWeknoraConnected(): boolean {
  try {
    const state = readIntegrationState()
    const hasManaged = state.connections.some(
      (conn) => !conn.deleted && conn.enabled && conn.providerId === 'weknora'
    )
    if (hasManaged) return true
  } catch {
    // 忽略连接仓库读取异常，继续检查旧版设置
  }
  try {
    const { weknora } = getSettings()
    return Boolean(weknora?.enabled && weknora.baseUrl?.trim() && weknora.apiKey?.trim())
  } catch {
    return false
  }
}
