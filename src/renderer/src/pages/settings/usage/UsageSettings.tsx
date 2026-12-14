import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { RefreshCw } from 'lucide-react'
import {
  USAGE_TIME_RANGES,
  type CustomUsageSourceInput,
  type CustomUsageSourceProjection,
  type LocalUsageProviderId,
  type ModelUsageConfigProjection,
  type ProviderQuotaSnapshot,
  type UsageOverviewReport,
  type UsageQuotasReport,
  type UsageTimeRange,
} from '../../../../../shared/model-usage'
import { api, hasIpc } from '../../../api'
import { confirmDialog } from '../../../components/Dialogs'
import { Select } from '../../../components/Select'
import { Button, EmptyState, Segmented } from '../../../my/ui'
import { useApp } from '../../../store'
import { useInteractionSignal } from '../../../utils/interaction-scope'
import { USAGE_RANGE_LABELS } from './format'
import { UsageOverviewView } from './UsageOverviewView'
import { UsageQuotasView } from './UsageQuotasView'
import { UsageSourceModal } from './UsageSourceModal'
import { UsageSourcesView } from './UsageSourcesView'
import './usage-settings.css'

type UsageViewMode = 'cost' | 'tokens' | 'quotas' | 'sources'

export function UsageSettings(): JSX.Element {
  const pushToast = useApp((s) => s.pushToast)
  const bridge = hasIpc && api.modelUsage ? api.modelUsage : null
  const signal = useInteractionSignal()
  const mountedRef = useRef(true)

  const [viewMode, setViewMode] = useState<UsageViewMode>('cost')
  const [range, setRange] = useState<UsageTimeRange>('24h')
  const [providerFilter, setProviderFilter] = useState<string>('all')

  const [overview, setOverview] = useState<UsageOverviewReport | null>(null)
  const [overviewLoading, setOverviewLoading] = useState(false)
  const [overviewError, setOverviewError] = useState<string | null>(null)

  const [quotas, setQuotas] = useState<UsageQuotasReport | null>(null)
  const [quotasLoading, setQuotasLoading] = useState(false)
  const [refreshingQuotaId, setRefreshingQuotaId] = useState<string | null>(null)
  const quotasAutoLoadedRef = useRef(false)

  const [config, setConfig] = useState<ModelUsageConfigProjection | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)

  const [sourceModalOpen, setSourceModalOpen] = useState(false)
  const [editingSource, setEditingSource] = useState<CustomUsageSourceProjection | null>(null)
  const [modalSaving, setModalSaving] = useState(false)
  const [modalTesting, setModalTesting] = useState(false)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadOverview = useCallback(async (opts?: { refreshLocal?: boolean }): Promise<void> => {
    if (!bridge) return
    setOverviewLoading(true)
    setOverviewError(null)
    try {
      const res = await bridge.overview({
        range,
        providerId: providerFilter === 'all' ? null : providerFilter,
        refreshLocal: opts?.refreshLocal === true,
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setOverviewError(res.error)
      } else {
        setOverview(res.report)
      }
    } catch (error) {
      if (mountedRef.current) {
        setOverviewError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current) setOverviewLoading(false)
    }
  }, [bridge, range, providerFilter])

  const loadConfig = useCallback(async (): Promise<void> => {
    if (!bridge) return
    try {
      const res = await bridge.configGet()
      if (mountedRef.current && res.ok) setConfig(res.config)
    } catch {
      // ignore initial config failure
    }
  }, [bridge])

  const loadQuotas = useCallback(async (opts?: { refresh?: boolean; providerIds?: readonly string[]; targetKey?: string }): Promise<void> => {
    if (!bridge) return
    setQuotasLoading(true)
    if (opts?.targetKey) setRefreshingQuotaId(opts.targetKey)
    try {
      const res = await bridge.quotas({
        refresh: opts?.refresh === true,
        providerIds: opts?.providerIds,
      })
      if (!mountedRef.current) return
      if (res.ok) {
        setQuotas(res.report)
      } else {
        pushToast({ kind: 'error', title: '官方配额读取失败', body: res.error })
      }
    } catch (error) {
      if (mountedRef.current) {
        pushToast({ kind: 'error', title: '官方配额读取失败', body: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (mountedRef.current) {
        setQuotasLoading(false)
        setRefreshingQuotaId(null)
      }
    }
  }, [bridge, pushToast])

  useEffect(() => {
    void loadOverview()
  }, [loadOverview])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  // 切入「限制与配额」时自动拉取一次（受后台缓存与冷却保护，失败时不无限循环重试）
  useEffect(() => {
    if (viewMode === 'quotas' && !quotasAutoLoadedRef.current && !quotas && !quotasLoading) {
      quotasAutoLoadedRef.current = true
      void loadQuotas({ refresh: false })
    }
  }, [viewMode, quotas, quotasLoading, loadQuotas])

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
    if (viewMode === 'quotas') {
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
      if (quotas) void loadQuotas({ refresh: false })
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
      // 后端已清除被更新自定义源的缓存；用 refresh: false 仅探测新增/变更项，不打扰官方 CLI 冷却
      if (quotas || viewMode === 'quotas') {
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

  const isOverviewTab = viewMode === 'cost' || viewMode === 'tokens'
  const isBusyTopRefresh = viewMode === 'quotas' ? quotasLoading : overviewLoading

  return (
    <div className="usage-workspace-page">
      <div className="usage-toolbar" role="region" aria-label="用量统计筛选栏">
        <div className="usage-toolbar-left">
          {isOverviewTab && (
            <Select
              size="sm"
              ariaLabel="按提供方筛选"
              className="usage-provider-filter"
              value={providerFilter}
              options={providerOptions}
              onChange={setProviderFilter}
            />
          )}
        </div>

        <div className="usage-toolbar-right">
          {isOverviewTab && (
            <Segmented value={range} size="sm" ariaLabel="统计时间范围" className="usage-segmented-wrap">
              {USAGE_TIME_RANGES.map((item) => (
                <button
                  key={item}
                  type="button"
                  className="my-segment"
                  aria-pressed={range === item}
                  onClick={() => setRange(item)}
                >
                  {USAGE_RANGE_LABELS[item]}
                </button>
              ))}
            </Segmented>
          )}

          <Segmented value={viewMode} size="sm" ariaLabel="用量视图模式" className="usage-segmented-wrap">
            <button
              type="button"
              className="my-segment"
              aria-pressed={viewMode === 'cost'}
              onClick={() => setViewMode('cost')}
            >
              费用
            </button>
            <button
              type="button"
              className="my-segment"
              aria-pressed={viewMode === 'tokens'}
              onClick={() => setViewMode('tokens')}
            >
              Token
            </button>
            <button
              type="button"
              className="my-segment"
              aria-pressed={viewMode === 'quotas'}
              onClick={() => setViewMode('quotas')}
            >
              限制与配额
            </button>
            <button
              type="button"
              className="my-segment"
              aria-pressed={viewMode === 'sources'}
              onClick={() => setViewMode('sources')}
            >
              数据源
            </button>
          </Segmented>

          <Button
            size="sm"
            variant="ghost"
            disabled={isBusyTopRefresh}
            aria-label={viewMode === 'quotas' ? '刷新官方配额' : '重新扫描本地用量'}
            title={viewMode === 'quotas' ? '刷新官方配额' : '刷新本地用量'}
            onClick={handleGlobalRefresh}
          >
            <RefreshCw size={14} className={isBusyTopRefresh ? 'animate-spin motion-reduce:animate-none' : undefined} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {overviewError && isOverviewTab && (
        <div role="alert" className="usage-card">
          <div className="usage-card-body flex items-center justify-between gap-3">
            <span className="text-my-sm text-my-danger-text">{overviewError}</span>
            <Button size="sm" variant="outline" onClick={() => void loadOverview({ refreshLocal: true })}>重试</Button>
          </div>
        </div>
      )}

      {isOverviewTab && overview && (
        <UsageOverviewView
          report={overview}
          mode={viewMode}
          providerFilter={providerFilter === 'all' ? null : providerFilter}
          onSelectProvider={(id) => setProviderFilter(id ?? 'all')}
        />
      )}

      {isOverviewTab && !overview && !overviewError && (
        <div className="usage-card">
          <div className="usage-card-body">
            <p className="my-item-description">正在增量扫描本机模型 Token 用量账本…</p>
          </div>
        </div>
      )}

      {viewMode === 'quotas' && (
        <UsageQuotasView
          report={quotas}
          loading={quotasLoading}
          refreshingId={refreshingQuotaId}
          onRefreshProvider={(providerId) => void loadQuotas({ refresh: true, providerIds: [providerId], targetKey: providerId })}
          onRetryAll={() => void loadQuotas({ refresh: true, targetKey: 'all' })}
          onAddCustomSource={() => { setEditingSource(null); setSourceModalOpen(true) }}
          onOpenSources={() => setViewMode('sources')}
        />
      )}

      {viewMode === 'sources' && (
        <UsageSourcesView
          sources={overview?.sources ?? []}
          config={config}
          busyKey={busyKey}
          onToggleLocalSource={(id, enabled) => void handleToggleLocalSource(id, enabled)}
          onToggleOfficialProbe={(key, enabled) => void handleToggleOfficialProbe(key, enabled)}
          onAddCustomSource={() => { setEditingSource(null); setSourceModalOpen(true) }}
          onEditCustomSource={(src) => { setEditingSource(src); setSourceModalOpen(true) }}
          onToggleCustomSource={(src, enabled) => void handleToggleCustomSource(src, enabled)}
          onDeleteCustomSource={(src) => void handleDeleteCustomSource(src)}
          onRebuildCache={() => void handleRebuildCache()}
        />
      )}

      <UsageSourceModal
        open={sourceModalOpen}
        editing={editingSource}
        saving={modalSaving}
        testing={modalTesting}
        onClose={() => { setSourceModalOpen(false); setEditingSource(null) }}
        onSave={handleSaveCustomSource}
        onTest={handleTestCustomSource}
      />
    </div>
  )
}
