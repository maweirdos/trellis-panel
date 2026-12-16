import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { CalendarClock, RefreshCw, X } from 'lucide-react'
import {
  USAGE_TIME_RANGES,
  type CustomModelPricingEntry,
  type CustomModelPricingInput,
  type CustomUsageSourceInput,
  type CustomUsageSourceProjection,
  type LocalUsageProviderId,
  type ModelUsageConfigProjection,
  type ProviderQuotaSnapshot,
  type UsageCycleWindowSpec,
  type UsageOverviewReport,
  type UsageQuotasReport,
  type UsageTimeRange,
} from '../../../../../shared/model-usage'
import { api, hasIpc } from '../../../api'
import { confirmDialog } from '../../../components/Dialogs'
import { Select } from '../../../components/Select'
import { Button, EmptyState, ErrorState, Segmented, Tooltip } from '../../../my/ui'
import { useApp } from '../../../store'
import { useMy } from '../../../my/store'
import { useInteractionSignal } from '../../../utils/interaction-scope'
import {
  formatResetCountdown,
  formatShortDateTime,
  USAGE_RANGE_LABELS,
  type UsageMetricMode,
} from './format'
import { UsageContextHealthView } from './UsageContextHealthView'
import {
  buildSubscriptionCycleItems,
  UsageCyclePicker,
  type SubscriptionCycleItem,
} from './UsageCyclePicker'
import { UsageModelPriceModal } from './UsageModelPriceModal'
import { UsageOverviewView } from './UsageOverviewView'
import { UsageQuotasView } from './UsageQuotasView'
import { UsageContextSkeleton, UsageOverviewSkeleton } from './UsageSkeleton'
import { UsageSourceModal } from './UsageSourceModal'
import { UsageSourcesView } from './UsageSourcesView'
import {
  getCachedOverview,
  getCachedQuotas,
  getCachedUsageConfig,
  setCachedOverview,
  setCachedQuotas,
  setCachedUsageConfig,
} from './usage-cache'
import './usage-settings.css'

type UsageTab = 'overview' | 'context' | 'quotas' | 'sources'

const SILENT_OVERVIEW_POLL_MS = 60_000
const SILENT_INDEXING_POLL_MS = 2_500
const SILENT_QUOTAS_POLL_MS = 5 * 60_000

interface ActiveSubscriptionCycle {
  readonly id: string
  readonly providerId: string
  readonly spec: UsageCycleWindowSpec
}

function buildOverviewCacheKey(
  range: UsageTimeRange,
  providerFilter: string,
  activeCycle: ActiveSubscriptionCycle | null,
): string {
  if (activeCycle) {
    return `cycle:${activeCycle.id}:${activeCycle.spec.startMs}:${activeCycle.spec.endMs}`
  }
  return `range:${range}:prov:${providerFilter}`
}

export function UsageSettings(): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const activeTab = useMy((s) => s.usageTab)
  const setStoredTab = useMy((s) => s.setUsageTab)
  const usageTabTarget = useMy((s) => s.usageTabTarget)
  const requestUsageTab = useMy((s) => s.requestUsageTab)
  const bridge = hasIpc && api.modelUsage ? api.modelUsage : null
  const signal = useInteractionSignal()
  const mountedRef = useRef(true)
  const [animateStage, setAnimateStage] = useState(false)

  const setActiveTab = useCallback((next: UsageTab): void => {
    if (next !== useMy.getState().usageTab) {
      setAnimateStage(true)
      setStoredTab(next)
    }
  }, [setStoredTab])

  const [metricMode, setMetricMode] = useState<UsageMetricMode>('cost')
  const [range, setRange] = useState<UsageTimeRange>('today')
  const [providerFilter, setProviderFilter] = useState<string>('all')
  const [activeCycle, setActiveCycle] = useState<ActiveSubscriptionCycle | null>(null)

  const overviewCacheKey = useMemo(
    () => buildOverviewCacheKey(range, providerFilter, activeCycle),
    [range, providerFilter, activeCycle],
  )

  useEffect(() => {
    if (!usageTabTarget) return
    setActiveTab(usageTabTarget)
    requestUsageTab(null)
  }, [usageTabTarget, requestUsageTab, setActiveTab])

  const [overview, setOverview] = useState<UsageOverviewReport | null>(() =>
    getCachedOverview(buildOverviewCacheKey('today', 'all', null)),
  )
  const [overviewLoading, setOverviewLoading] = useState(false)
  const [overviewError, setOverviewError] = useState<string | null>(null)

  const [quotas, setQuotas] = useState<UsageQuotasReport | null>(() => getCachedQuotas())
  const [quotasLoading, setQuotasLoading] = useState(false)
  const [refreshingQuotaId, setRefreshingQuotaId] = useState<string | null>(null)
  const quotasAutoLoadedRef = useRef(false)

  const [config, setConfig] = useState<ModelUsageConfigProjection | null>(() => getCachedUsageConfig())
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const [sourceModalOpen, setSourceModalOpen] = useState(false)
  const [editingSource, setEditingSource] = useState<CustomUsageSourceProjection | null>(null)
  const [modalSaving, setModalSaving] = useState(false)
  const [modalTesting, setModalTesting] = useState(false)

  const [priceModalOpen, setPriceModalOpen] = useState(false)
  const [editingPrice, setEditingPrice] = useState<CustomModelPricingEntry | null>(null)
  const [initialPriceModel, setInitialPriceModel] = useState<string | undefined>(undefined)
  const [priceSaving, setPriceSaving] = useState(false)

  const overviewRef = useRef(overview)
  overviewRef.current = overview
  const quotasRef = useRef(quotas)
  quotasRef.current = quotas

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadOverview = useCallback(async (opts?: { refreshLocal?: boolean; silent?: boolean }): Promise<void> => {
    if (!bridge) return
    const silent = opts?.silent === true && overviewRef.current !== null
    if (!silent) {
      setOverviewLoading(true)
      setOverviewError(null)
    }
    try {
      const res = await bridge.overview({
        range,
        providerId: activeCycle ? activeCycle.providerId : providerFilter === 'all' ? null : providerFilter,
        refreshLocal: opts?.refreshLocal === true,
        ...(activeCycle ? { cycleWindow: activeCycle.spec } : {}),
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        if (!silent) setOverviewError(res.error)
      } else {
        const changed = setCachedOverview(overviewCacheKey, res.report)
        setOverviewError(null)
        if (changed || overviewRef.current === null || !silent) {
          setOverview(res.report)
        }
      }
    } catch (error) {
      if (mountedRef.current && !silent) {
        setOverviewError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current && !silent) setOverviewLoading(false)
    }
  }, [bridge, range, providerFilter, activeCycle, overviewCacheKey])

  const loadConfig = useCallback(async (): Promise<void> => {
    if (!bridge) return
    try {
      const res = await bridge.configGet()
      if (mountedRef.current && res.ok) {
        setCachedUsageConfig(res.config)
        setConfig(res.config)
      }
    } catch {
      // 忽略初始配置读取异常
    }
  }, [bridge])

  const loadQuotas = useCallback(async (opts?: {
    refresh?: boolean
    providerIds?: readonly string[]
    targetKey?: string
    silent?: boolean
  }): Promise<void> => {
    if (!bridge) return
    const silent = opts?.silent === true && quotasRef.current !== null
    if (!silent) {
      setQuotasLoading(true)
      if (opts?.targetKey) setRefreshingQuotaId(opts.targetKey)
    }
    try {
      const res = await bridge.quotas({
        refresh: opts?.refresh === true,
        providerIds: opts?.providerIds,
      })
      if (!mountedRef.current) return
      if (res.ok) {
        const changed = setCachedQuotas(res.report)
        if (changed || quotasRef.current === null || !silent) {
          setQuotas(res.report)
        }
        if (changed) {
          window.dispatchEvent(new CustomEvent('crux-model-usage-quotas-updated', { detail: res.report }))
        }
      } else if (!silent) {
        pushToast({ kind: 'error', title: '官方配额读取失败', body: res.error })
      }
    } catch (error) {
      if (mountedRef.current && !silent) {
        pushToast({ kind: 'error', title: '官方配额读取失败', body: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (mountedRef.current && !silent) {
        setQuotasLoading(false)
        setRefreshingQuotaId(null)
      }
    }
  }, [bridge, pushToast])

  // 切换范围/筛选时优先秒显内存缓存；冷启动则先 10ms 读磁盘账本（cachedOnly），再后台静默增量扫描，彻底消除长时间 loading 空白
  useEffect(() => {
    const cached = getCachedOverview(overviewCacheKey)
    if (cached) {
      setOverview(cached)
      void loadOverview({ silent: true })
      return
    }
    if (!bridge) return
    let cancelled = false
    void (async () => {
      let hydratedFromDisk = overviewRef.current !== null
      if (!hydratedFromDisk) {
        try {
          const fastRes = await bridge.overview({
            range,
            providerId: activeCycle ? activeCycle.providerId : providerFilter === 'all' ? null : providerFilter,
            cachedOnly: true,
            ...(activeCycle ? { cycleWindow: activeCycle.spec } : {}),
          })
          if (!cancelled && mountedRef.current && fastRes.ok) {
            const hasPersistedData = fastRes.report.events > 0
              || fastRes.report.sources.some((s) => s.totalEvents > 0 || s.totalTokens > 0)
            if (hasPersistedData) {
              setCachedOverview(overviewCacheKey, fastRes.report)
              setOverview(fastRes.report)
              hydratedFromDisk = true
            }
          }
        } catch {
          // 兼容旧主进程未识别 cachedOnly 的情况，静默回退到常规增量加载
        }
      }
      if (!cancelled && mountedRef.current) {
        void loadOverview({ silent: hydratedFromDisk })
      }
    })()
    return () => { cancelled = true }
  }, [bridge, loadOverview, overviewCacheKey, range, providerFilter, activeCycle])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  // 启动时静默预读本地磁盘配额缓存（0ms、不拉起任何 CLI），供顶栏「订阅周期」与「配额」即刻可用
  useEffect(() => {
    if (!bridge || quotasRef.current) return
    let cancelled = false
    void (async () => {
      try {
        const cachedRes = await bridge.quotas({ cachedOnly: true })
        if (!cancelled && mountedRef.current && cachedRes.ok) {
          const hasAny = cachedRes.report.officialProviders.length > 0
            || cachedRes.report.apiBalances.length > 0
            || cachedRes.report.customSources.length > 0
          if (hasAny) {
            setCachedQuotas(cachedRes.report)
            setQuotas((prev) => prev ?? cachedRes.report)
          }
        }
      } catch {
        // 无缓存时静默忽略
      }
    })()
    return () => { cancelled = true }
  }, [bridge])

  // 监听左侧栏等外部静默同步事件，仅在业务签名变化时原地更新（零闪烁、不切 Tab）
  useEffect(() => {
    const onExternalQuotas = (event: Event): void => {
      const detail = (event as CustomEvent<UsageQuotasReport | undefined>).detail
      if (!detail || !mountedRef.current) return
      const changed = setCachedQuotas(detail)
      if (changed || quotasRef.current === null) {
        setQuotas(detail)
      }
    }
    window.addEventListener('crux-model-usage-quotas-updated', onExternalQuotas)
    return () => window.removeEventListener('crux-model-usage-quotas-updated', onExternalQuotas)
  }, [])

  // 切入「配额」时优先秒显缓存，并在后台静默核验过期项（绝不让按钮闪烁转圈）
  useEffect(() => {
    if (activeTab !== 'quotas' || quotasAutoLoadedRef.current || !bridge) return
    quotasAutoLoadedRef.current = true
    let cancelled = false
    void (async () => {
      let hasLocal = quotasRef.current !== null
      if (!hasLocal) {
        try {
          const cachedRes = await bridge.quotas({ cachedOnly: true })
          if (!cancelled && mountedRef.current && cachedRes.ok) {
            const hasAny = cachedRes.report.officialProviders.length > 0
              || cachedRes.report.apiBalances.length > 0
              || cachedRes.report.customSources.length > 0
            if (hasAny) {
              setCachedQuotas(cachedRes.report)
              setQuotas(cachedRes.report)
              hasLocal = true
            }
          }
        } catch {
          // 缓存读取失败时直接走常规探测
        }
      }
      if (!cancelled && mountedRef.current) {
        void loadQuotas({ refresh: false, silent: hasLocal })
      }
    })()
    return () => { cancelled = true }
  }, [activeTab, bridge, loadQuotas])

  // 停留在页面且窗口可见时的静默后台刷新：不切 Tab、不转圈、仅在数据变化时原地平滑更新
  useEffect(() => {
    if (!bridge || sourceModalOpen || priceModalOpen) return
    if (activeTab === 'quotas') {
      const timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void loadQuotas({ refresh: false, silent: true })
        }
      }, SILENT_QUOTAS_POLL_MS)
      return () => window.clearInterval(timer)
    }
    if (activeTab === 'overview' || activeTab === 'context') {
      const intervalMs = overview?.indexing?.active ? SILENT_INDEXING_POLL_MS : SILENT_OVERVIEW_POLL_MS
      const timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void loadOverview({ refreshLocal: false, silent: true })
        }
      }, intervalMs)
      return () => window.clearInterval(timer)
    }
    return undefined
  }, [activeTab, bridge, loadOverview, loadQuotas, sourceModalOpen, priceModalOpen, overview?.indexing?.active])

  const subscriptionCycles = useMemo(
    () => buildSubscriptionCycleItems(quotas?.officialProviders),
    [quotas?.officialProviders],
  )

  const handleSelectCycle = useCallback((cycle: SubscriptionCycleItem | null): void => {
    if (!cycle) {
      setActiveCycle(null)
      return
    }
    setActiveCycle({ id: cycle.id, providerId: cycle.providerId, spec: cycle.spec })
    setProviderFilter(cycle.providerId)
  }, [])

  const handleInspectCycle = useCallback((providerId: string, cycleId: string, spec: UsageCycleWindowSpec): void => {
    setActiveCycle({ id: cycleId, providerId, spec })
    setProviderFilter(providerId)
    setActiveTab('overview')
  }, [])

  const providerOptions = useMemo(() => {
    const base: Array<{ value: string; label: string }> = [{ value: 'all', label: '所有提供方' }]
    for (const src of overview?.sources ?? []) {
      if (src.enabled) {
        base.push({ value: src.providerId, label: src.label })
      }
    }
    return base
  }, [overview?.sources])

  const handleGlobalRefresh = (): void => {
    if (activeTab === 'quotas') {
      void loadQuotas({ refresh: true, targetKey: 'all' })
    } else {
      void loadOverview({ refreshLocal: true })
    }
  }

  const handleToggleLocalSource = async (providerId: LocalUsageProviderId, enabled: boolean): Promise<void> => {
    if (!bridge) return
    setBusyKey(`local:${providerId}`)
    try {
      const res = await bridge.configSave({ enabledLocalSources: { [providerId]: enabled } })
      if (!mountedRef.current) return
      if (!res.ok) {
        pushToast({ kind: 'error', title: '更新扫描开关失败', body: res.error })
        return
      }
      setConfig(res.config)
      if (!enabled && providerFilter === providerId) setProviderFilter('all')
      await loadOverview({ refreshLocal: true })
    } finally {
      if (mountedRef.current) setBusyKey(null)
    }
  }

  const handleToggleOfficialProbe = async (
    key: 'codex' | 'claude' | 'antigravity' | 'configuredApiProviders',
    enabled: boolean,
  ): Promise<void> => {
    if (!bridge) return
    setBusyKey(`probe:${key}`)
    try {
      const res = await bridge.configSave({ enableOfficialQuotaProbes: { [key]: enabled } })
      if (!mountedRef.current) return
      if (!res.ok) {
        pushToast({ kind: 'error', title: '更新官方配额开关失败', body: res.error })
        return
      }
      setConfig(res.config)
      if (enabled && quotas) void loadQuotas({ refresh: false })
    } finally {
      if (mountedRef.current) setBusyKey(null)
    }
  }

  const handleSaveCustomSource = async (input: CustomUsageSourceInput): Promise<void> => {
    if (!bridge) return
    setModalSaving(true)
    try {
      const res = await bridge.configSave({ upsertCustomSource: input })
      if (!mountedRef.current) return
      if (!res.ok) {
        pushToast({ kind: 'error', title: '保存数据源失败', body: res.error })
        return
      }
      setConfig(res.config)
      setSourceModalOpen(false)
      setEditingSource(null)
      pushToast({ kind: 'success', title: input.id ? '数据源已更新' : '数据源已添加' })
      if (quotas || activeTab === 'quotas') {
        void loadQuotas({ refresh: false })
      }
    } finally {
      if (mountedRef.current) setModalSaving(false)
    }
  }

  const handleTestCustomSource = async (input: CustomUsageSourceInput): Promise<ProviderQuotaSnapshot | null> => {
    if (!bridge) return null
    setModalTesting(true)
    try {
      const res = await bridge.customSourceTest(input)
      if (!mountedRef.current) return null
      if (!res.ok) {
        pushToast({ kind: 'error', title: '测试失败', body: res.error })
        return null
      }
      return res.snapshot
    } finally {
      if (mountedRef.current) setModalTesting(false)
    }
  }

  const handleToggleCustomSource = async (source: CustomUsageSourceProjection, enabled: boolean): Promise<void> => {
    if (!bridge) return
    setBusyKey(`custom:${source.id}`)
    try {
      const res = await bridge.configSave({
        upsertCustomSource: {
          id: source.id,
          name: source.name,
          kind: source.kind,
          baseUrl: source.baseUrl,
          keepExistingSecret: true,
          ...(source.userId ? { userId: source.userId } : {}),
          enabled,
        },
      })
      if (!mountedRef.current) return
      if (res.ok) {
        setConfig(res.config)
        if (quotas) void loadQuotas({ refresh: false })
      } else {
        pushToast({ kind: 'error', title: '更新失败', body: res.error })
      }
    } finally {
      if (mountedRef.current) setBusyKey(null)
    }
  }

  const handleDeleteCustomSource = async (source: CustomUsageSourceProjection): Promise<void> => {
    if (!bridge) return
    const confirmed = await confirmDialog(
      {
        title: `删除数据源「${source.name}」？`,
        message: '将移除该中转站/账单接口配置及其本地加密密钥，不影响任何远端账户。',
        confirmText: '确认删除',
        danger: true,
      },
      signal,
    )
    if (!confirmed || !mountedRef.current || signal?.aborted) return
    setBusyKey(`delete:${source.id}`)
    try {
      const res = await bridge.customSourceDelete(source.id)
      if (!mountedRef.current) return
      if (res.ok) {
        setConfig(res.config)
        pushToast({ kind: 'success', title: '数据源已移除' })
        if (quotas) void loadQuotas({ refresh: false })
      } else {
        pushToast({ kind: 'error', title: '删除失败', body: res.error })
      }
    } finally {
      if (mountedRef.current) setBusyKey(null)
    }
  }

  const handleRebuildCache = async (): Promise<void> => {
    if (!bridge) return
    setBusyKey('rebuild')
    try {
      const res = await bridge.rebuildCache()
      if (!mountedRef.current) return
      if (!res.ok) {
        pushToast({ kind: 'error', title: '索引重建失败', body: res.error })
        return
      }
      pushToast({ kind: 'success', title: 'Token 账本已重建', body: `共索引 ${res.scannedFiles} 个文件，${res.events} 条记录` })
      await loadOverview({ refreshLocal: false })
    } finally {
      if (mountedRef.current) setBusyKey(null)
    }
  }

  const unpricedModels = useMemo(() => {
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of overview?.models ?? []) {
      if (item.priced) continue
      const key = item.displayName.trim()
      if (!key || seen.has(key.toLowerCase())) continue
      seen.add(key.toLowerCase())
      out.push(key)
    }
    return out
  }, [overview?.models])

  const handleSyncPricing = async (): Promise<void> => {
    if (!bridge || typeof bridge.pricingSync !== 'function') {
      pushToast({ kind: 'warn', title: '需要重启应用', body: '请重启桌面端后即可启用自动定价表同步。' })
      return
    }
    setBusyKey('pricingSync')
    try {
      const res = await bridge.pricingSync()
      if (!mountedRef.current) return
      if (!res.ok) {
        pushToast({ kind: 'error', title: '同步模型定价失败', body: res.error })
        return
      }
      setConfig((prev) => (prev ? { ...prev, pricingCatalog: res.status } : prev))
      if (res.status.lastError) {
        pushToast({ kind: 'warn', title: '定价同步降级为离线快照', body: res.status.lastError })
      } else {
        pushToast({
          kind: 'success',
          title: '模型定价表已更新',
          body: `已同步 ${res.status.remoteModelCount.toLocaleString('zh-CN')} 个标准模型单价`,
        })
      }
      await loadOverview({ refreshLocal: false })
      if (quotas) void loadQuotas({ refresh: false })
    } catch (error) {
      if (mountedRef.current) {
        pushToast({ kind: 'error', title: '同步模型定价失败', body: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (mountedRef.current) setBusyKey(null)
    }
  }

  const handleSaveCustomPrice = async (input: CustomModelPricingInput): Promise<void> => {
    if (!bridge) return
    setPriceSaving(true)
    try {
      const res = await bridge.configSave({ upsertCustomModelPrice: input })
      if (!mountedRef.current) return
      if (!res.ok) {
        pushToast({ kind: 'error', title: '保存自定义单价失败', body: res.error })
        return
      }
      setConfig(res.config)
      setPriceModalOpen(false)
      setEditingPrice(null)
      setInitialPriceModel(undefined)
      pushToast({ kind: 'success', title: `已保存「${input.model}」单价` })
      await loadOverview({ refreshLocal: false })
      if (quotas) void loadQuotas({ refresh: false })
    } finally {
      if (mountedRef.current) setPriceSaving(false)
    }
  }

  const handleDeleteCustomPrice = async (model: string): Promise<void> => {
    if (!bridge) return
    setBusyKey(`price:${model}`)
    try {
      const res = await bridge.configSave({ deleteCustomModelPrice: model })
      if (!mountedRef.current) return
      if (!res.ok) {
        pushToast({ kind: 'error', title: '移除自定义单价失败', body: res.error })
        return
      }
      setConfig(res.config)
      pushToast({ kind: 'success', title: `已移除「${model}」自定义单价` })
      await loadOverview({ refreshLocal: false })
      if (quotas) void loadQuotas({ refresh: false })
    } finally {
      if (mountedRef.current) setBusyKey(null)
    }
  }

  if (!bridge) {
    return (
      <div className="usage-workspace-page">
        <EmptyState
          title="模型用量统计需在桌面应用中运行"
          description="请打开 Crux 桌面客户端以扫描本机日志并安全查询官方账号配额。"
        />
      </div>
    )
  }

  const isBusyTopRefresh = activeTab === 'quotas' ? quotasLoading : overviewLoading
  const showRangeControls = activeTab === 'overview' || activeTab === 'context'

  return (
    <div className="usage-workspace-page">
      <div className="usage-toolbar" role="region" aria-label="用量统计导航与筛选栏">
        {/* 主导航永久锚定左侧，切换 Tab 永不发生水平跳动 */}
        <div className="usage-toolbar-left">
          <Segmented value={activeTab} size="sm" ariaLabel="用量模块视图">
            {([
              { id: 'overview', label: '总览' },
              { id: 'context', label: '上下文' },
              { id: 'quotas', label: '配额' },
              { id: 'sources', label: '数据源' },
            ] as const).map((tab) => (
              <button
                key={tab.id}
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </Segmented>
        </div>

        <div className="usage-toolbar-right">
          {showRangeControls && (
            <>
              <Segmented value={activeCycle ? '__cycle__' : range} size="sm" ariaLabel="统计时间范围">
                {USAGE_TIME_RANGES.map((item) => (
                  <button
                    key={item}
                    type="button"
                    className="my-segment my-segment-label"
                    aria-pressed={!activeCycle && range === item}
                    onClick={() => {
                      setActiveCycle(null)
                      setRange(item)
                    }}
                  >
                    {USAGE_RANGE_LABELS[item]}
                  </button>
                ))}
              </Segmented>

              {subscriptionCycles.length > 0 && (
                <UsageCyclePicker
                  cycles={subscriptionCycles}
                  activeCycleId={activeCycle?.id ?? null}
                  onSelect={handleSelectCycle}
                  onOpenQuotasTab={() => setActiveTab('quotas')}
                />
              )}

              <Select
                size="sm"
                ariaLabel="按提供方筛选"
                className="usage-provider-filter"
                value={activeCycle ? activeCycle.providerId : providerFilter}
                options={providerOptions}
                onChange={(val) => {
                  setActiveCycle(null)
                  setProviderFilter(val)
                }}
              />
            </>
          )}

          <Tooltip label={activeTab === 'quotas' ? '刷新官方配额与余额' : '重新扫描本地用量'}>
            <Button
              size="sm"
              variant="ghost"
              disabled={isBusyTopRefresh}
              aria-label={activeTab === 'quotas' ? '刷新官方配额' : '重新扫描本地用量'}
              onClick={handleGlobalRefresh}
            >
              <RefreshCw size={14} className={isBusyTopRefresh ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {overview?.indexing?.active && showRangeControls && (
        <div className="usage-skel-status usage-indexing-status" role="status" aria-live="polite">
          <RefreshCw size={12} className="animate-spin motion-reduce:animate-none shrink-0" aria-hidden="true" />
          <span>
            正在后台建立历史日志索引
            {overview.indexing.remainingFiles > 0 ? `（剩余约 ${overview.indexing.remainingFiles} 个文件）` : ''}
            ，今日数据已就绪，历史图表将自动补齐…
          </span>
        </div>
      )}

      {activeCycle && showRangeControls && (
        <div className="usage-cycle-banner" role="status">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CalendarClock size={14} className="usage-cycle-banner-icon shrink-0" aria-hidden="true" />
            <span className="text-my-xs font-medium text-my-primary">
              订阅周期 · {activeCycle.spec.providerLabel ? `${activeCycle.spec.providerLabel} · ` : ''}{activeCycle.spec.label}
            </span>
            <span className="text-my-2xs text-my-tertiary tabular-nums">
              {formatShortDateTime(new Date(activeCycle.spec.startMs).toISOString())} – 至今
              {activeCycle.spec.resetsAt && formatResetCountdown(activeCycle.spec.resetsAt)
                ? ` · ${formatResetCountdown(activeCycle.spec.resetsAt)}`
                : ''}
            </span>
          </div>
          <Button size="sm" variant="ghost" onClick={() => setActiveCycle(null)}>
            <X size={12} aria-hidden="true" />返回常规周期
          </Button>
        </div>
      )}

      {overviewError && showRangeControls && (() => {
        const isSchemaMismatch = /参数格式无效|unrecognized_keys|invalid/i.test(overviewError)
        const isCycleSchemaMismatch = Boolean(activeCycle && isSchemaMismatch)
        const isTodaySchemaMismatch = Boolean(!activeCycle && range === 'today' && isSchemaMismatch)
        const needsRestart = isCycleSchemaMismatch || isTodaySchemaMismatch
        return (
          <ErrorState
            layout={overview ? 'card' : 'page'}
            tone={needsRestart ? 'warning' : 'error'}
            badge={needsRestart ? '需重启生效' : '读取异常'}
            title={isCycleSchemaMismatch
              ? '后台服务尚未加载订阅周期接口'
              : isTodaySchemaMismatch
                ? '后台服务尚未加载「今天」自然日范围'
                : '用量统计读取失败'}
            description={isCycleSchemaMismatch
              ? '当前运行中的主进程版本早于本次界面更新，重启应用即可按订阅配额周期查看明细；您也可以先切回常规时间范围。'
              : isTodaySchemaMismatch
                ? '当前运行中的主进程版本早于本次更新，重启桌面端即可按自然日查看「今天」的逐小时用量；可先切回 24 小时或 7 天。'
                : overviewError}
            diagnostic={overviewError}
            primaryAction={{
              label: isCycleSchemaMismatch
                ? '返回常规周期'
                : isTodaySchemaMismatch
                  ? '切回 24 小时'
                  : '重新加载',
              loading: !needsRestart && overviewLoading,
              onClick: () => {
                if (isCycleSchemaMismatch) {
                  setActiveCycle(null)
                  return
                }
                if (isTodaySchemaMismatch) {
                  setRange('24h')
                  return
                }
                void loadOverview({ refreshLocal: true })
              },
            }}
            secondaryAction={needsRestart
              ? { label: '重试', onClick: () => void loadOverview({ refreshLocal: false }) }
              : undefined}
          />
        )
      })()}

      <div key={activeTab} className={animateStage ? 'usage-view-stage' : undefined}>
        {activeTab === 'overview' && (
          overview ? (
            <UsageOverviewView
              report={overview}
              mode={metricMode}
              onChangeMode={setMetricMode}
              providerFilter={activeCycle ? null : providerFilter === 'all' ? null : providerFilter}
              onSelectProvider={(id) => {
                setActiveCycle(null)
                setProviderFilter(id ?? 'all')
              }}
            />
          ) : !overviewError ? (
            <UsageOverviewSkeleton />
          ) : null
        )}

        {activeTab === 'context' && (
          overview ? (
            <UsageContextHealthView summary={overview.contextHealth} />
          ) : !overviewError ? (
            <UsageContextSkeleton />
          ) : null
        )}

        {activeTab === 'quotas' && (
          <UsageQuotasView
            report={quotas}
            localSources={overview?.sources ?? []}
            loading={quotasLoading}
            refreshingId={refreshingQuotaId}
            onRefreshProvider={(providerId) => void loadQuotas({ refresh: true, providerIds: [providerId], targetKey: providerId })}
            onRetryAll={() => void loadQuotas({ refresh: true, targetKey: 'all' })}
            onAddCustomSource={() => { setEditingSource(null); setSourceModalOpen(true) }}
            onOpenSources={() => setActiveTab('sources')}
            onInspectCycle={handleInspectCycle}
          />
        )}

        {activeTab === 'sources' && (
          <UsageSourcesView
            sources={overview?.sources ?? []}
            config={config}
            unpricedModels={unpricedModels}
            busyKey={busyKey}
            onToggleLocalSource={(id, enabled) => void handleToggleLocalSource(id, enabled)}
            onToggleOfficialProbe={(key, enabled) => void handleToggleOfficialProbe(key, enabled)}
            onAddCustomSource={() => { setEditingSource(null); setSourceModalOpen(true) }}
            onEditCustomSource={(src) => { setEditingSource(src); setSourceModalOpen(true) }}
            onToggleCustomSource={(src, enabled) => void handleToggleCustomSource(src, enabled)}
            onDeleteCustomSource={(src) => void handleDeleteCustomSource(src)}
            onSyncPricing={() => void handleSyncPricing()}
            onAddCustomPrice={(modelHint) => {
              setEditingPrice(null)
              setInitialPriceModel(modelHint)
              setPriceModalOpen(true)
            }}
            onEditCustomPrice={(entry) => {
              setEditingPrice(entry)
              setInitialPriceModel(undefined)
              setPriceModalOpen(true)
            }}
            onDeleteCustomPrice={(model) => void handleDeleteCustomPrice(model)}
            onRebuildCache={() => void handleRebuildCache()}
          />
        )}
      </div>

      <UsageSourceModal
        open={sourceModalOpen}
        editing={editingSource}
        saving={modalSaving}
        testing={modalTesting}
        onClose={() => { setSourceModalOpen(false); setEditingSource(null) }}
        onSave={handleSaveCustomSource}
        onTest={handleTestCustomSource}
      />

      <UsageModelPriceModal
        open={priceModalOpen}
        editing={editingPrice}
        suggestedModels={unpricedModels}
        initialModel={initialPriceModel}
        saving={priceSaving}
        onClose={() => {
          setPriceModalOpen(false)
          setEditingPrice(null)
          setInitialPriceModel(undefined)
        }}
        onSave={handleSaveCustomPrice}
      />
    </div>
  )
}
