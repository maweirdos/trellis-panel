import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { BoundedMap } from '../../../../../shared/collections/bounded-map'
import type { ConversationDriverDescriptor } from '../../../../../shared/conversation/driverCatalog'
import { readBounded, writeAtomic } from '../../../../platform/files'
import { pathKey } from '../../../task-conversations/lib/paths'
import { driverActionEvidence, hostUnsupported } from './catalog'

const CACHE_VERSION = 1
const MAX_CACHE_BYTES = 512 * 1024
const CACHE_TTL_MS = 24 * 60 * 60_000

const evidenceSchema = z.object({
  state: z.enum(['verified', 'unsupported', 'unknown']),
  source: z.enum(['native-handshake', 'native-catalog', 'native-session', 'host-policy']),
  detail: z.string(),
})

const descriptorSchema = z.object({
  version: z.string().optional(),
  configurationKey: z.string(),
  observedAt: z.string(),
  source: z.enum(['native-catalog', 'native-session']),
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
  actions: z.record(z.string(), evidenceSchema),
})

const cacheEntrySchema = z.object({
  version: z.literal(CACHE_VERSION),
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
  private readonly memory = new BoundedMap<string, {
    configurationFingerprint: string; cachedAt: number; descriptor: ConversationDriverDescriptor
  }>({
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

  private slotKey(input: Omit<DriverDescriptorCacheLookup, 'configurationFingerprint'>): string {
    return JSON.stringify([input.instanceId, input.driverKind, pathKey(input.cwd), input.ordinaryTask, input.ownerScope ?? null])
  }

  private filePath(slotKey: string): string {
    const hash = createHash('sha256').update(slotKey).digest('hex')
    return join(this.cacheDir, `${hash}.json`)
  }

  load(input: DriverDescriptorCacheLookup): ConversationDriverDescriptor | undefined {
    const key = this.slotKey(input)
    const now = Date.now()
    const inMem = this.memory.get(key)
    if (inMem) {
      if (inMem.configurationFingerprint === input.configurationFingerprint && now - inMem.cachedAt < CACHE_TTL_MS) {
        return structuredClone(inMem.descriptor)
      }
      this.memory.delete(key)
    }
    try {
      const file = this.filePath(key)
      if (!existsSync(file)) return undefined
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink()) return undefined
      const parsed = cacheEntrySchema.safeParse(JSON.parse(readBounded(file, MAX_CACHE_BYTES)))
      if (!parsed.success) return undefined
      const entry = parsed.data
      if (
        entry.instanceId !== input.instanceId
        || entry.driverKind !== input.driverKind
        || entry.cwdKey !== pathKey(input.cwd)
        || entry.ordinaryTask !== input.ordinaryTask
        || (entry.ownerScope ?? undefined) !== input.ownerScope
        || entry.configurationFingerprint !== input.configurationFingerprint
        || now - entry.cachedAt >= CACHE_TTL_MS
      ) {
        return undefined
      }
      const descriptor = entry.descriptor as unknown as ConversationDriverDescriptor
      this.memory.set(key, { configurationFingerprint: entry.configurationFingerprint, cachedAt: entry.cachedAt, descriptor })
      return structuredClone(descriptor)
    } catch {
      return undefined
    }
  }

  loadByFingerprint(input: DriverDescriptorCacheLookup): ConversationDriverDescriptor | undefined {
    const now = Date.now()
    let best: { cachedAt: number; descriptor: ConversationDriverDescriptor } | undefined
    const accept = (cachedAt: number, descriptor: ConversationDriverDescriptor): void => {
      if (descriptor.provisional || now - cachedAt >= CACHE_TTL_MS) return
      if (!best || cachedAt > best.cachedAt) best = { cachedAt, descriptor }
    }
    const prefix = JSON.stringify([input.instanceId, input.driverKind])
    for (const [key, entry] of this.memory) {
      if (entry.configurationFingerprint !== input.configurationFingerprint) continue
      if (!key.startsWith(prefix.slice(0, -1))) continue
      try {
        const tuple = JSON.parse(key) as [string, string, string, boolean, string | null]
        if (tuple[0] === input.instanceId && tuple[1] === input.driverKind
          && tuple[3] === input.ordinaryTask && (tuple[4] ?? undefined) === input.ownerScope) {
          accept(entry.cachedAt, entry.descriptor)
        }
      } catch { /* ignore malformed key */ }
    }
    try {
      if (existsSync(this.cacheDir)) {
        for (const name of readdirSync(this.cacheDir)) {
          if (!name.endsWith('.json') || name === 'recent-slots.json') continue
          const file = join(this.cacheDir, name)
          const stat = lstatSync(file)
          if (!stat.isFile() || stat.isSymbolicLink()) continue
          const parsed = cacheEntrySchema.safeParse(JSON.parse(readBounded(file, MAX_CACHE_BYTES)))
          if (!parsed.success) continue
          const entry = parsed.data
          if (
            entry.instanceId === input.instanceId
            && entry.driverKind === input.driverKind
            && entry.ordinaryTask === input.ordinaryTask
            && (entry.ownerScope ?? undefined) === input.ownerScope
            && entry.configurationFingerprint === input.configurationFingerprint
          ) {
            accept(entry.cachedAt, entry.descriptor as unknown as ConversationDriverDescriptor)
          }
        }
      }
    } catch { /* 跨目录复用失败不影响后续回退 */ }
    if (!best) return undefined
    const cloned = structuredClone(best.descriptor)
    return { ...cloned, skills: undefined }
  }

  save(input: DriverDescriptorCacheLookup, descriptor: ConversationDriverDescriptor): void {
    if (descriptor.provisional) return
    const key = this.slotKey(input)
    const cachedAt = Date.now()
    this.memory.set(key, { configurationFingerprint: input.configurationFingerprint, cachedAt, descriptor: structuredClone(descriptor) })
    try {
      mkdirSync(this.cacheDir, { recursive: true })
      const stat = lstatSync(this.cacheDir)
      if (!stat.isDirectory() || stat.isSymbolicLink()) return
      const payload = {
        version: CACHE_VERSION,
        instanceId: input.instanceId,
        driverKind: input.driverKind,
        cwdKey: pathKey(input.cwd),
        ordinaryTask: input.ordinaryTask,
        ...(input.ownerScope !== undefined ? { ownerScope: input.ownerScope } : {}),
        configurationFingerprint: input.configurationFingerprint,
        cachedAt,
        descriptor,
      }
      const serialized = JSON.stringify(payload)
      if (Buffer.byteLength(serialized, 'utf8') > MAX_CACHE_BYTES) return
      writeAtomic(this.filePath(key), serialized)
    } catch { /* 缓存落盘失败绝不影响主流程 */ }
  }
}
