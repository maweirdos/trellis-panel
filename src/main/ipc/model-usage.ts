import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { z } from 'zod'
import {
  deleteCustomUsageSource,
  estimateRequestsCost,
  getUsageConfig,
  getUsageOverview,
  getUsageQuotas,
  rebuildUsageCache,
  saveUsageConfig,
  syncUsagePricingCatalog,
  testCustomUsageSource,
} from '@main/services/model-usage/service'
import { captureAppWindowDocument } from '@main/services/window-navigation'
import { ipcInvoke } from '@shared/ipc-channels'
import { ipcFail, IpcErrorCode } from '@shared/ipc-errors'
import {
  LOCAL_USAGE_PROVIDER_IDS,
  USAGE_TIME_RANGES,
  type CustomUsageSourceKind,
  type LocalUsageProviderId,
} from '@shared/model-usage'
import { handle } from './registry'

const rangeSchema = z.enum(USAGE_TIME_RANGES as [typeof USAGE_TIME_RANGES[number], ...typeof USAGE_TIME_RANGES[number][]])

const customKindSchema = z.enum([
  'new-api',
  'one-api',
  'openai-billing',
  'openai-admin',
  'anthropic-admin',
] as [CustomUsageSourceKind, ...CustomUsageSourceKind[]])

const cycleWindowSchema = z.object({
  startMs: z.number().finite().positive(),
  endMs: z.number().finite().positive(),
  label: z.string().trim().min(1).max(120),
  providerLabel: z.string().trim().min(1).max(80).optional(),
  resetsAt: z.string().trim().max(64).nullable().optional(),
  modelKeywords: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
}).strict()

const overviewSchema = z.object({
  range: rangeSchema,
  providerId: z.string().trim().max(64).nullable().optional(),
  refreshLocal: z.boolean().optional(),
  cachedOnly: z.boolean().optional(),
  cycleWindow: cycleWindowSchema.nullable().optional(),
}).strict()

const quotasSchema = z.object({
  refresh: z.boolean().optional(),
  cachedOnly: z.boolean().optional(),
  providerIds: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
}).strict().optional()

const customSourceInputSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(80),
  kind: customKindSchema,
  baseUrl: z.string().trim().min(1).max(300),
  apiKey: z.string().max(512).optional(),
  keepExistingSecret: z.boolean().optional(),
  userId: z.string().trim().max(64).optional(),
  enabled: z.boolean(),
}).strict()

const localSourceKeyShape: Record<LocalUsageProviderId, z.ZodOptional<z.ZodBoolean>> = {
  codex: z.boolean().optional(),
  claude: z.boolean().optional(),
  antigravity: z.boolean().optional(),
  opencode: z.boolean().optional(),
  'gemini-cli': z.boolean().optional(),
  pi: z.boolean().optional(),
  crux: z.boolean().optional(),
}

const customModelPriceInputSchema = z.object({
  model: z.string().trim().min(1).max(120),
  inputPerMillion: z.number().finite().min(0).max(5000),
  cachedInputPerMillion: z.number().finite().min(0).max(5000).optional(),
  cacheWritePerMillion: z.number().finite().min(0).max(5000).optional(),
  outputPerMillion: z.number().finite().min(0).max(5000),
}).strict()

const configPatchSchema = z.object({
  enabledLocalSources: z.object(localSourceKeyShape).strict().optional(),
  enableOfficialQuotaProbes: z.object({
    codex: z.boolean().optional(),
    claude: z.boolean().optional(),
    antigravity: z.boolean().optional(),
    configuredApiProviders: z.boolean().optional(),
  }).strict().optional(),
  upsertCustomSource: customSourceInputSchema.optional(),
  upsertCustomModelPrice: customModelPriceInputSchema.optional(),
  deleteCustomModelPrice: z.string().trim().min(1).max(120).optional(),
}).strict()

const tokenCountSchema = z.number().int().min(0).safe()
const priceableRequestsSchema = z.array(z.object({
  model: z.string().trim().min(1).max(200),
  inputTokens: tokenCountSchema,
  cachedInputTokens: tokenCountSchema,
  cacheWriteTokens: tokenCountSchema,
  cacheWrite1hTokens: tokenCountSchema,
  outputTokens: tokenCountSchema,
  fast: z.boolean(),
}).strict()).max(20_000)

const deleteIdSchema = z.string().trim().min(1).max(64)

function requireTrustedMain(getMain: () => BrowserWindow | null, event: IpcMainInvokeEvent): boolean {
  const window = getMain()
  return Boolean(window && captureAppWindowDocument(window, event))
}

export function registerModelUsageIpc(getMain: () => BrowserWindow | null): void {
  // 校验常量键集合完整，防止未来新增 LocalUsageProviderId 时漏同步
  void LOCAL_USAGE_PROVIDER_IDS

  handle(ipcInvoke.modelUsage.overview, async (event, raw: unknown, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口查看模型用量统计。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '用量查询参数无效。')
    const parsed = overviewSchema.safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '用量查询参数格式无效。')
    try {
      const report = await getUsageOverview(parsed.data)
      return { ok: true as const, report }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '读取本地 Token 用量失败。')
    }
  })

  handle(ipcInvoke.modelUsage.quotas, async (event, raw?: unknown, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口查看官方配额。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '配额查询参数无效。')
    const parsed = quotasSchema.safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '配额查询参数格式无效。')
    try {
      const report = await getUsageQuotas(parsed.data)
      return { ok: true as const, report }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '读取官方配额与余额失败。')
    }
  })

  handle(ipcInvoke.modelUsage.configGet, (event, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口读取用量配置。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '用量配置请求参数无效。')
    try {
      return { ok: true as const, config: getUsageConfig() }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '读取用量配置失败。')
    }
  })

  handle(ipcInvoke.modelUsage.configSave, (event, raw: unknown, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口保存用量配置。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '用量配置参数无效。')
    const parsed = configPatchSchema.safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '用量配置参数格式无效。')
    try {
      return { ok: true as const, config: saveUsageConfig(parsed.data) }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '保存用量配置失败。')
    }
  })

  handle(ipcInvoke.modelUsage.customSourceDelete, (event, rawId: unknown, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口管理用量数据源。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '删除参数无效。')
    const parsed = deleteIdSchema.safeParse(rawId)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '数据源标识无效。')
    try {
      return { ok: true as const, config: deleteCustomUsageSource(parsed.data) }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '删除数据源失败。')
    }
  })

  handle(ipcInvoke.modelUsage.customSourceTest, async (event, raw: unknown, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口测试数据源连接。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '测试参数无效。')
    const parsed = customSourceInputSchema.safeParse(raw)
    if (!parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '数据源配置格式无效，请检查名称与地址。')
    try {
      const snapshot = await testCustomUsageSource(parsed.data)
      return { ok: true as const, snapshot }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '测试数据源失败。')
    }
  })

  handle(ipcInvoke.modelUsage.rebuildCache, async (event, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口重建用量缓存。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '请求参数无效。')
    try {
      const counts = await rebuildUsageCache()
      return { ok: true as const, ...counts }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '重建本地用量缓存失败。')
    }
  })

  handle(ipcInvoke.modelUsage.estimateRequests, (event, raw: unknown, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口估算请求费用。')
    }
    const parsed = priceableRequestsSchema.safeParse(raw)
    if (extra.length || !parsed.success) return ipcFail(IpcErrorCode.InvalidArg, '费用估算参数无效。')
    return { ok: true as const, totalUsd: estimateRequestsCost(parsed.data) }
  })

  handle(ipcInvoke.modelUsage.pricingSync, async (event, ...extra: unknown[]) => {
    if (!requireTrustedMain(getMain, event)) {
      return ipcFail(IpcErrorCode.Denied, '请从应用主窗口同步模型定价表。')
    }
    if (extra.length) return ipcFail(IpcErrorCode.InvalidArg, '请求参数无效。')
    try {
      const status = await syncUsagePricingCatalog()
      return { ok: true as const, status }
    } catch (error) {
      return ipcFail(IpcErrorCode.Io, error instanceof Error ? error.message : '同步模型定价表失败。')
    }
  })
}
