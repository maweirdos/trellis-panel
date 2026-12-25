import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { readBounded, writeAtomic } from '@main/platform/files'
import { pathKey } from '@main/services/task-conversations/lib/paths'
import { BoundedMap } from '@shared/collections/bounded-map'
import type { ConversationDriverDescriptor } from '@shared/conversation/driverCatalog'
import { driverActionEvidence, hostUnsupported } from './catalog'

const CACHE_VERSION = 2
const MAX_CACHE_BYTES = 512 * 1024
const CAPABILITY_TTL_MS = 24 * 60 * 60_000

const evidenceSchema = z.object({
  state: z.enum(['verified', 'unsupported', 'unknown']),
  source: z.enum(['native-handshake', 'native-catalog', 'native-session', 'host-policy']),
  detail: z.string(),
})

const descriptorSchema = z.object({
  provisional: z.never().optional(),
  version: z.string().optional(),
  protocolVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  configurationKey: z.string(),
  observedAt: z.string(),
  source: z.enum(['native-catalog', 'native-session']),
  catalogWarning: z.string().optional(),
  models: z.array(z.object({
    id: z.string(),
    displayName: z.string(),
    isDefault: z.boolean(),
    providerId: z.string().optional(),
    group: z.string().optional(),
  })),
  options: z.array(z.object({
    id: z.string(),
    label: z.string(),
    modelId: z.string().optional(),
    turnSelectable: z.literal(true).optional(),
    category: z.string().optional(),
    current: z.union([z.string(), z.boolean()]).optional(),
    choices: z.array(z.object({
      value: z.string(),
      label: z.string(),
      group: z.string().optional(),
    })),
  })),
  skills: z.array(z.object({
    name: z.string(),
    displayName: z.string().optional(),
    description: z.string().optional(),
    source: z.enum(['app', 'repo', 'personal', 'system', 'other']).optional(),
  })).optional(),
  selectedModel: z.string().optional(),
  actions: z.record(z.string(), evidenceSchema).transform(actions => driverActionEvidence(actions)),
})

const cacheEntrySchema = z.object({
  version: z.union([z.literal(1), z.literal(CACHE_VERSION)]),
  catalogFingerprint: z.string().optional(),
  instanceId: z.string(),
  driverKind: z.string(),
  cwdKey: z.string(),
  ordinaryTask: z.boolean(),
  ownerScope: z.string().optional(),
  configurationFingerprint: z.string(),
  cachedAt: z.number().int().positive(),
  descriptor: descriptorSchema,
})

export interface DriverDescriptorCacheLookup {
  readonly instanceId: string
  readonly driverKind: string
  readonly cwd: string
  readonly ordinaryTask: boolean
  readonly ownerScope?: string
  readonly configurationFingerprint: string
  readonly catalogFingerprint: string
}

/** 已检测到 CLI、尚无真实目录时，仅为普通个人会话提供静态预览。 */
export function bundledFallbackDescriptor(
  driverKind: string,
  configurationKey: string,
): ConversationDriverDescriptor | undefined {
  const now = new Date().toISOString()
  if (driverKind === 'codex') {
    const models = [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', isDefault: true },
      { id: 'gpt-5.4-mini', displayName: 'GPT-5.4 Mini', isDefault: false },
      { id: 'gpt-5.3-codex', displayName: 'GPT-5.3 Codex', isDefault: false },
    ]
    const choices = [
      { value: 'low', label: '低' },
      { value: 'medium', label: '中' },
      { value: 'high', label: '高' },
      { value: 'xhigh', label: '超高' },
    ]
    return {
      source: 'native-catalog',
      provisional: true,
      observedAt: now,
      configurationKey,
      models,
      options: models.map(model => ({
        id: 'reasoningEffort',
        label: '推理强度',
        category: 'reasoning',
        modelId: model.id,
        turnSelectable: true as const,
        current: 'medium',
        choices,
      })),
      actions: driverActionEvidence({
        chat: { state: 'verified', source: 'native-catalog', detail: '已加载内置默认模型目录，可刷新以读取当前账号的模型。' },
        steer: { state: 'verified', source: 'host-policy', detail: 'turn/steer 绑定当前原生回合，回执确认目标回合。' },
        planning: hostUnsupported('团队规划的批准工具和项目资料边界尚未接入该入口。'),
        execution: hostUnsupported('当前 Codex 线程固定为只读模式。'),
        toolApproval: hostUnsupported('当前 Codex 线程拒绝临时审批。'),
      }),
    }
  }
  if (driverKind === 'claudeCode') {
    return {
      source: 'native-catalog',
      provisional: true,
      observedAt: now,
      configurationKey,
      models: [
        { id: 'sonnet', displayName: 'Claude Sonnet', isDefault: true },
        { id: 'opus', displayName: 'Claude Opus', isDefault: false },
        { id: 'haiku', displayName: 'Claude Haiku', isDefault: false },
      ],
      options: [],
      actions: driverActionEvidence({
        chat: { state: 'verified', source: 'native-catalog', detail: '已加载内置默认模型目录，可刷新以读取当前账号的模型。' },
      }),
    }
  }
  return undefined
}

/** Disk hydration and live reads share the same bounded, fingerprinted cache. */
export class DriverDescriptorCache {
  private readonly cacheDir: string
  private readonly memory = new BoundedMap<string, { stamp: string; entry: z.infer<typeof cacheEntrySchema> }>({
    maxEntries: 64,
    maxBytes: 4 * 1024 * 1024,
    sizeOf: entry => Buffer.byteLength(JSON.stringify(entry))
  })

  constructor(protectedDirectory: string) {
    this.cacheDir = join(protectedDirectory, 'driver-catalog-cache')
  }

  trim(tier: 'background' | 'pressure'): void {
    this.memory.trimTo(tier === 'pressure' ? 0 : 0.5)
  }

  private slotKey(input: DriverDescriptorCacheLookup): string {
    const project = input.driverKind === 'acp' || input.ownerScope ? pathKey(input.cwd) : null
    return JSON.stringify([input.instanceId, input.driverKind, project, input.ordinaryTask, input.ownerScope ?? null, input.catalogFingerprint])
  }

  private filePath(slotKey: string): string {
    const hash = createHash('sha256').update(slotKey).digest('hex')
    return join(this.cacheDir, `${hash}.json`)
  }

  private read(file: string): z.infer<typeof cacheEntrySchema> | undefined {
    try {
      const stat = lstatSync(file, { bigint: true })
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) return undefined
      const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}:${stat.ctimeNs}`
      const cached = this.memory.get(file)
      if (cached?.stamp === stamp) return cached.entry
      const parsed = cacheEntrySchema.safeParse(JSON.parse(readBounded(file, MAX_CACHE_BYTES)))
      if (!parsed.success || !parsed.data.descriptor.models.length) return undefined
      this.memory.set(file, { stamp, entry: parsed.data })
      return parsed.data
    } catch {
      return undefined
    }
  }

  load(input: DriverDescriptorCacheLookup): ConversationDriverDescriptor | undefined {
    try {
      const directory = lstatSync(this.cacheDir)
      if (!directory.isDirectory() || directory.isSymbolicLink()) return undefined
      const project = pathKey(input.cwd)
      const matches = (entry: z.infer<typeof cacheEntrySchema>) =>
        entry.instanceId === input.instanceId && entry.driverKind === input.driverKind
        && entry.ordinaryTask === input.ordinaryTask && entry.ownerScope === input.ownerScope
        && ((!input.ownerScope && input.driverKind !== 'acp') || entry.cwdKey === project)
      let best = this.read(this.filePath(this.slotKey(input)))
      if (best && (best.version !== CACHE_VERSION || !matches(best) || best.catalogFingerprint !== input.catalogFingerprint)) return undefined
      if (!best) {
        for (const name of readdirSync(this.cacheDir)) {
          if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
          const entry = this.read(join(this.cacheDir, name))
          if (entry?.version !== 1 || !matches(entry) || entry.configurationFingerprint !== input.configurationFingerprint) continue
          if (!best || best.cachedAt < entry.cachedAt) best = entry
        }
        if (!best) return undefined
        this.persist(input, best.descriptor, best.cachedAt, best.cwdKey)
      }
      const descriptor = structuredClone(best.descriptor)
      const age = Date.now() - best.cachedAt
      const sameScopeOrGlobal = (!input.ownerScope && input.driverKind !== 'acp') || best.cwdKey === project
      const fresh = best.configurationFingerprint === input.configurationFingerprint
        && sameScopeOrGlobal && age >= 0 && age < CAPABILITY_TTL_MS
      if (fresh) return descriptor
      if (input.ownerScope) return undefined
      return {
        source: 'native-catalog', observedAt: descriptor.observedAt, configurationKey: input.configurationFingerprint,
        catalogWarning: descriptor.catalogWarning,
        models: descriptor.models, options: descriptor.options, selectedModel: descriptor.selectedModel,
        actions: driverActionEvidence({}),
      }
    } catch { return undefined }
  }

  save(input: DriverDescriptorCacheLookup, descriptor: ConversationDriverDescriptor): void {
    if (descriptor.provisional || !descriptor.models.length) return
    this.persist(input, descriptor, Date.now(), pathKey(input.cwd))
  }

  private persist(input: DriverDescriptorCacheLookup, descriptor: ConversationDriverDescriptor, cachedAt: number, cwdKey: string): void {
    const key = this.slotKey(input)
    try {
      mkdirSync(this.cacheDir, { recursive: true })
      const stat = lstatSync(this.cacheDir)
      if (!stat.isDirectory() || stat.isSymbolicLink()) return
      const payload = {
        version: CACHE_VERSION,
        instanceId: input.instanceId,
        driverKind: input.driverKind,
        cwdKey,
        catalogFingerprint: input.catalogFingerprint,
        ordinaryTask: input.ordinaryTask,
        ...(input.ownerScope !== undefined ? { ownerScope: input.ownerScope } : {}),
        configurationFingerprint: input.configurationFingerprint,
        cachedAt,
        descriptor,
      }
      let serialized = JSON.stringify(payload)
      if (Buffer.byteLength(serialized, 'utf8') > MAX_CACHE_BYTES && descriptor.skills?.length) {
        serialized = JSON.stringify({ ...payload, descriptor: { ...descriptor, skills: undefined } })
      }
      if (Buffer.byteLength(serialized, 'utf8') > MAX_CACHE_BYTES) return
      writeAtomic(this.filePath(key), serialized)
    } catch { /* 缓存落盘失败绝不影响主流程 */ }
  }
}
