import { clsx } from 'clsx'
import { ChevronDown, Plus, RefreshCw, Search, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import type { JiraMilestoneMapping } from '@/crux/collaboration-platform-store'
import { useExternalWorkSources } from '@/external-work/useExternalWorkSources'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { usePresence } from '@/my/motion'
import { Button, DisclosureGrid, Dropdown, DropdownHeader, DropdownItem, SkeletonBlock, SkeletonGroup, Tooltip } from '@/my/ui'
import {
  hasExternalWorkMetadataApi,
  type ExternalWorkComponentOption,
  type ExternalWorkNativeStatusCategory,
  type ExternalWorkStatusOption
} from '@shared/external-work'

interface JiraMetadataPayload {
  statuses: ExternalWorkStatusOption[]
  components: ExternalWorkComponentOption[]
  labels: string[]
}

interface CachedMetadata {
  data: JiraMetadataPayload
  fetchedAt: number
}

const CLIENT_CACHE_TTL_MS = 2 * 60_000
const clientMetadataCache = new Map<string, CachedMetadata>()

const EMPTY_METADATA: JiraMetadataPayload = {
  statuses: [],
  components: [],
  labels: []
}

export function useJiraMetadata(
  connectionId?: string,
  projectKeys?: readonly string[],
  enabled = true
): {
  statuses: ExternalWorkStatusOption[]
  components: ExternalWorkComponentOption[]
  labels: string[]
  loading: boolean
  error: string | null
  supported: boolean
  hasSource: boolean
  refresh: () => void
} {
  const { sources } = useExternalWorkSources()
  const targetSource = useMemo(() => {
    const jiraSources = sources.filter((s) => s.scope.providerId === 'jira')
    if (connectionId) {
      return jiraSources.find((s) => s.scope.connectionId === connectionId) ?? jiraSources[0] ?? null
    }
    return jiraSources[0] ?? null
  }, [connectionId, sources])

  const normalizedKeys = useMemo(
    () => [...new Set((projectKeys ?? []).map((k) => k.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [projectKeys]
  )
  const keysSignature = normalizedKeys.join(',')
  const cacheKey = targetSource
    ? `${targetSource.scope.connectionId}:${targetSource.scope.connectionRevision}:${keysSignature}`
    : ''

  const [data, setData] = useState<JiraMetadataPayload>(() => {
    if (!cacheKey) return EMPTY_METADATA
    const cached = clientMetadataCache.get(cacheKey)
    return cached ? cached.data : EMPTY_METADATA
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const externalWork = hasIpc && hasExternalWorkMetadataApi(api.externalWork) ? api.externalWork : null

  const refresh = useCallback(() => {
    if (cacheKey) clientMetadataCache.delete(cacheKey)
    setNonce((n) => n + 1)
  }, [cacheKey])

  useEffect(() => {
    if (!enabled || !targetSource || !externalWork) {
      setData(EMPTY_METADATA)
      setLoading(false)
      setError(null)
      return
    }
    const cached = clientMetadataCache.get(cacheKey)
    if (cached && Date.now() - cached.fetchedAt < CLIENT_CACHE_TTL_MS && nonce === 0) {
      setData(cached.data)
      setLoading(false)
      setError(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    void externalWork.metadata({
      ...targetSource.scope,
      ...(normalizedKeys.length > 0 ? { projectKeys: normalizedKeys } : {})
    }).then((res) => {
      if (cancelled) return
      if (!res.ok) {
        setError(res.error)
        return
      }
      clientMetadataCache.set(cacheKey, { data: res.data, fetchedAt: Date.now() })
      setData(res.data)
    }).catch((err: unknown) => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : '读取 Jira 元数据失败')
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [cacheKey, enabled, nonce, normalizedKeys, externalWork, targetSource])

  return {
    statuses: data.statuses,
    components: data.components,
    labels: data.labels,
    loading,
    error,
    supported: externalWork !== null,
    hasSource: Boolean(targetSource),
    refresh
  }
}

export interface PickerOption {
  value: string
  label: string
  secondary?: string
  mono?: boolean
  group?: string
}

interface ChipListProps {
  values: readonly string[]
  disabled: boolean
  className: string
  removeLabel: string
  options?: ReadonlyMap<string, PickerOption>
  onRemove: (value: string) => void
}

function SelectedChip({ value, selected, onExited, config }: {
  value: string
  selected: boolean
  onExited: (value: string) => void
  config: ChipListProps
}): JSX.Element | null {
  const { mounted, state } = usePresence(selected)
  useLayoutEffect(() => {
    if (!mounted && !selected) onExited(value)
  }, [mounted, selected, onExited, value])
  if (!mounted) return null
  const meta = config.options?.get(value.trim().toLowerCase())
  const label = meta?.label ?? value
  return (
    <span
      className={clsx(config.className, 'my-filter-chip')}
      title={meta?.secondary ? `${label} · ${meta.secondary}` : label}
      data-state={state}
      aria-hidden={!selected || undefined}
    >
      <span className="truncate">{label}</span>
      {!config.disabled && (
        <button
          type="button"
          className="jira-token-chip-remove"
          disabled={!selected}
          aria-label={`${config.removeLabel} ${label}`}
          onClick={(event) => {
            const group = event.currentTarget.closest('.jira-picker-bar, .jira-milestone-col-shell, .jira-bounce-status-chips')
            group?.querySelector<HTMLButtonElement>('.jira-picker-add-btn, .jira-stage-add-btn')?.focus({ preventScroll: true })
            config.onRemove(value)
          }}
        >
          <X size={10} aria-hidden="true" />
        </button>
      )}
    </span>
  )
}

function SelectedChips(config: ChipListProps): JSX.Element {
  const { values } = config
  const [mounted, setMounted] = useState(values)
  const selected = useMemo(() => new Set(values), [values])
  // Selection is controlled. Only the outgoing keys stay until their own exit finishes.
  useLayoutEffect(() => {
    setMounted(previous => {
      const next = [...values]
      previous.forEach((value, index) => {
        if (!selected.has(value)) next.splice(index, 0, value)
      })
      return next
    })
  }, [values, selected])
  const removeExited = useCallback((value: string) => {
    setMounted(current => current.filter(item => item !== value))
  }, [])
  return <>
    {mounted.map(value => (
      <SelectedChip key={value} value={value} selected={selected.has(value)} onExited={removeExited} config={config} />
    ))}
  </>
}

function NativeStatusChip({ status }: { status: ExternalWorkStatusOption }): JSX.Element {
  return (
    <Tooltip label="继承 Jira 原生分类" side="top">
      <span className="jira-status-chip is-native"><span className="truncate">{status.name}</span></span>
    </Tooltip>
  )
}

export function JiraEntityMultiPicker({
  selected,
  options,
  onChange,
  emptyLabel,
  addLabel = '添加',
  ariaLabel,
  searchPlaceholder = '筛选…',
  disabled = false,
  loading = false,
  mono = false,
  allowCustomValue = false,
  emptyOptionsText = '暂无可选项'
}: {
  selected: readonly string[]
  options: readonly PickerOption[]
  onChange: (next: string[]) => void
  emptyLabel: string
  addLabel?: string
  ariaLabel: string
  searchPlaceholder?: string
  disabled?: boolean
  loading?: boolean
  mono?: boolean
  /** 允许在搜索框内按 Enter 精确录入 Jira 中尚未返回到建议列表的自由标签值。 */
  allowCustomValue?: boolean
  emptyOptionsText?: string
}): JSX.Element {
  const [query, setQuery] = useState('')

  const selectedSet = useMemo(
    () => new Set(selected.map((item) => item.trim().toLowerCase())),
    [selected]
  )

  const optionByLower = useMemo(() => {
    const map = new Map<string, PickerOption>()
    for (const opt of options) {
      map.set(opt.value.trim().toLowerCase(), opt)
    }
    return map
  }, [options])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter((opt) => (
      opt.value.toLowerCase().includes(q)
      || opt.label.toLowerCase().includes(q)
      || (opt.secondary?.toLowerCase().includes(q) ?? false)
    ))
  }, [options, query])

  const grouped = useMemo(() => {
    const map = new Map<string, PickerOption[]>()
    for (const opt of filtered) {
      const key = opt.group ?? ''
      const list = map.get(key)
      if (list) list.push(opt)
      else map.set(key, [opt])
    }
    return [...map.entries()]
  }, [filtered])

  const toggleValue = (rawValue: string): void => {
    const val = rawValue.trim()
    if (!val || disabled) return
    const lower = val.toLowerCase()
    if (selectedSet.has(lower)) {
      onChange(selected.filter((item) => item.trim().toLowerCase() !== lower))
    } else {
      onChange([...selected, val])
    }
  }

  const removeValue = (rawValue: string): void => {
    if (disabled) return
    const lower = rawValue.trim().toLowerCase()
    onChange(selected.filter((item) => item.trim().toLowerCase() !== lower))
  }

  const trimmedQuery = query.trim()
  const canAddCustom = allowCustomValue
    && trimmedQuery.length > 0
    && !selectedSet.has(trimmedQuery.toLowerCase())
    && !options.some((opt) => opt.value.toLowerCase() === trimmedQuery.toLowerCase())

  const showSearch = allowCustomValue || options.length > 6

  return (
    <div className="jira-picker-bar" aria-label={ariaLabel}>
      {selected.length === 0 && disabled && (
        <span className="jira-status-empty">{emptyLabel}</span>
      )}

      <SelectedChips
        values={selected}
        disabled={disabled}
        className={clsx('jira-token-chip', mono && 'is-mono')}
        options={optionByLower}
        removeLabel="移除"
        onRemove={removeValue}
      />

      {!disabled && (
        <Dropdown
          align="left"
          width={260}
          layoutKey={selected.length}
          className="jira-picker-dropdown"
          onOpenChange={(open) => {
            if (!open) setQuery('')
          }}
          trigger={({ open, toggle }) => (
            selected.length === 0 ? (
              <button
                type="button"
                className="jira-picker-empty-trigger"
                aria-expanded={open}
                aria-label={`${ariaLabel}：${emptyLabel}`}
                onClick={toggle}
              >
                <span>{emptyLabel}</span>
                <ChevronDown size={11} className="text-my-icon-tertiary" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                className="jira-picker-add-btn"
                aria-expanded={open}
                aria-label={`${ariaLabel}：${addLabel}`}
                onClick={toggle}
              >
                <Plus size={11} aria-hidden="true" />
                <span>{addLabel}</span>
              </button>
            )
          )}
        >
          {() => (
            <>
              {showSearch && (
                <div
                  className="jira-picker-search-wrap"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && canAddCustom) {
                      e.preventDefault()
                      toggleValue(trimmedQuery)
                      setQuery('')
                    }
                  }}
                >
                  <Search size={12} className="jira-picker-search-icon" aria-hidden="true" />
                  <input
                    autoFocus
                    type="text"
                    className="jira-picker-search-input"
                    value={query}
                    placeholder={searchPlaceholder}
                    aria-label={searchPlaceholder}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
              )}

              <div className="jira-picker-list my-scrollbar">
                {loading ? (
                  <SkeletonGroup className="space-y-1.5 px-2 py-2" aria-label="正在加载可选项">
                    <SkeletonBlock height={22} />
                    <SkeletonBlock height={22} width="82%" />
                    <SkeletonBlock height={22} width="68%" />
                  </SkeletonGroup>
                ) : (
                  <>
                    {grouped.map(([groupName, items]) => (
                      <div key={groupName || '__default'}>
                        {groupName && <DropdownHeader>{groupName}</DropdownHeader>}
                        {items.map((opt) => {
                          const isSelected = selectedSet.has(opt.value.trim().toLowerCase())
                          return (
                            <DropdownItem
                              key={opt.value}
                              selected={isSelected}
                              onClick={() => toggleValue(opt.value)}
                            >
                              <span className="jira-picker-option-row">
                                <span className={clsx('truncate', (mono || opt.mono) && 'font-mono text-my-xs')}>
                                  {opt.label}
                                </span>
                                {opt.secondary && (
                                  <span className="jira-picker-option-sub truncate">{opt.secondary}</span>
                                )}
                              </span>
                            </DropdownItem>
                          )
                        })}
                      </div>
                    ))}

                    {canAddCustom && (
                      <DropdownItem
                        icon={<Plus size={12} aria-hidden="true" />}
                        onClick={() => {
                          toggleValue(trimmedQuery)
                          setQuery('')
                        }}
                      >
                        <span className="truncate">添加「{trimmedQuery}」</span>
                      </DropdownItem>
                    )}

                    {filtered.length === 0 && !canAddCustom && (
                      <div className="jira-picker-empty-menu">{emptyOptionsText}</div>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </Dropdown>
      )}
    </div>
  )
}

type StageBucketKey = 'todoStatuses' | 'inProgressStatuses' | 'reviewStatuses'

const STATUS_STAGE_COLUMNS: ReadonlyArray<{
  key: StageBucketKey
  stage: 'todo' | 'progress' | 'review'
  label: string
  nativeMatch: ExternalWorkNativeStatusCategory | null
}> = [
  { key: 'todoStatuses', stage: 'todo', label: '待处理', nativeMatch: 'todo' },
  { key: 'inProgressStatuses', stage: 'progress', label: '进行中', nativeMatch: 'in_progress' },
  { key: 'reviewStatuses', stage: 'review', label: '待验收', nativeMatch: null }
]

const NATIVE_GROUP_LABELS: Record<ExternalWorkNativeStatusCategory, string> = {
  todo: 'Jira 原生 · 待办类',
  in_progress: 'Jira 原生 · 进行中类',
  done: 'Jira 原生 · 已完成类',
  unknown: 'Jira 原生 · 其他'
}

const MAX_VISIBLE_NATIVE_CHIPS = 4

function normalizeList(items: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items ?? []) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(trimmed)
  }
  return out
}

export function hasCustomMilestones(milestones: JiraMilestoneMapping): boolean {
  return (
    milestones.todoStatuses.length > 0
    || milestones.inProgressStatuses.length > 0
    || milestones.reviewStatuses.length > 0
    || milestones.bounceStatuses.length > 0
  )
}

function StatusPickerDropdown({
  statuses,
  excludedLowerSet,
  onPick,
  ariaLabel,
  buttonLabel,
  loading,
  error,
  onRetry
}: {
  statuses: readonly ExternalWorkStatusOption[]
  excludedLowerSet: ReadonlySet<string>
  onPick: (statusName: string) => void
  ariaLabel: string
  buttonLabel?: string
  loading: boolean
  error: string | null
  onRetry?: () => void
}): JSX.Element {
  const [query, setQuery] = useState('')

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    return statuses.filter((st) => {
      if (excludedLowerSet.has(st.name.toLowerCase())) return false
      if (!q) return true
      return st.name.toLowerCase().includes(q)
    })
  }, [excludedLowerSet, query, statuses])

  const grouped = useMemo(() => {
    const order: ExternalWorkNativeStatusCategory[] = ['in_progress', 'todo', 'done', 'unknown']
    return order
      .map((cat) => ({
        cat,
        label: NATIVE_GROUP_LABELS[cat],
        items: candidates.filter((st) => st.nativeCategory === cat)
      }))
      .filter((group) => group.items.length > 0)
  }, [candidates])

  const showSearch = statuses.length > 7

  return (
    <Dropdown
      align="right"
      width={236}
      className="jira-picker-dropdown"
      onOpenChange={(open) => {
        if (!open) setQuery('')
      }}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={clsx('jira-stage-add-btn', buttonLabel && 'has-label')}
          aria-expanded={open}
          aria-label={ariaLabel}
          onClick={toggle}
        >
          <Plus size={11} aria-hidden="true" />
          {buttonLabel && <span>{buttonLabel}</span>}
        </button>
      )}
    >
      {(close) => (
        <>
          {showSearch && (
            <div className="jira-picker-search-wrap" onClick={(e) => e.stopPropagation()}>
              <Search size={12} className="jira-picker-search-icon" aria-hidden="true" />
              <input
                autoFocus
                type="text"
                className="jira-picker-search-input"
                value={query}
                placeholder="搜索 Jira 状态…"
                aria-label="搜索 Jira 状态"
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}

          <div className="jira-picker-list my-scrollbar">
            {loading ? (
              <SkeletonGroup className="space-y-1.5 px-2 py-2" aria-label="正在加载 Jira 状态">
                <SkeletonBlock height={22} />
                <SkeletonBlock height={22} width="78%" />
                <SkeletonBlock height={22} width="64%" />
              </SkeletonGroup>
            ) : error ? (
              <div className="jira-picker-error-box">
                <span>{error}</span>
                {onRetry && (
                  <Button size="sm" variant="outline" onClick={onRetry}>
                    <RefreshCw size={11} aria-hidden="true" />
                    <span>重试</span>
                  </Button>
                )}
              </div>
            ) : grouped.length === 0 ? (
              <div className="jira-picker-empty-menu">
                {query.trim() ? '无匹配状态' : statuses.length === 0 ? '未读取到 Jira 状态' : '无更多可选状态'}
              </div>
            ) : (
              grouped.map((group) => (
                <div key={group.cat}>
                  <DropdownHeader>{group.label}</DropdownHeader>
                  {group.items.map((st) => (
                    <DropdownItem
                      key={st.id}
                      onClick={() => {
                        onPick(st.name)
                        close()
                      }}
                    >
                      <span className="truncate">{st.name}</span>
                    </DropdownItem>
                  ))}
                </div>
              ))
            )}
          </div>
        </>
      )}
    </Dropdown>
  )
}

/**
 * 真实 Jira 状态看板映射器（Linear / Jira Board 风格）：
 * 100% 驱动于 Jira 真实状态元数据；未显式归类的状态直接呈现其 Jira 原生归属，
 * 点击任意列「+」即可精确归入对应阶段（跨列互斥），零手填、零正则。
 */
export function JiraStatusMappingBoard({
  value,
  onChange,
  statuses,
  loading,
  error,
  onRetry,
  hasSource = true,
  disabled = false,
  showBounceRow = false
}: {
  value: JiraMilestoneMapping
  onChange: (patch: Partial<JiraMilestoneMapping>) => void
  statuses: readonly ExternalWorkStatusOption[]
  loading: boolean
  error: string | null
  onRetry?: () => void
  hasSource?: boolean
  disabled?: boolean
  showBounceRow?: boolean
}): JSX.Element {
  const [expandedNative, setExpandedNative] = useState<Partial<Record<StageBucketKey, boolean>>>({})

  const allExplicitLower = useMemo(() => {
    const set = new Set<string>()
    for (const name of [...value.todoStatuses, ...value.inProgressStatuses, ...value.reviewStatuses]) {
      set.add(name.trim().toLowerCase())
    }
    return set
  }, [value.inProgressStatuses, value.reviewStatuses, value.todoStatuses])

  const assignToStage = (targetKey: StageBucketKey, statusName: string): void => {
    if (disabled) return
    const targetLower = statusName.trim().toLowerCase()
    const strip = (list: readonly string[]): string[] =>
      list.filter((entry) => entry.trim().toLowerCase() !== targetLower)
    const next: Record<StageBucketKey, string[]> = {
      todoStatuses: strip(value.todoStatuses),
      inProgressStatuses: strip(value.inProgressStatuses),
      reviewStatuses: strip(value.reviewStatuses)
    }
    next[targetKey] = normalizeList([...next[targetKey], statusName])
    onChange(next)
  }

  const removeFromStage = (targetKey: StageBucketKey, statusName: string): void => {
    if (disabled) return
    const targetLower = statusName.trim().toLowerCase()
    onChange({
      [targetKey]: value[targetKey].filter((entry) => entry.trim().toLowerCase() !== targetLower)
    })
  }

  const bounceLowerSet = useMemo(
    () => new Set(value.bounceStatuses.map((s) => s.trim().toLowerCase())),
    [value.bounceStatuses]
  )

  const addBounceStatus = (statusName: string): void => {
    if (disabled) return
    onChange({ bounceStatuses: normalizeList([...value.bounceStatuses, statusName]) })
  }

  const removeBounceStatus = (statusName: string): void => {
    if (disabled) return
    const lower = statusName.trim().toLowerCase()
    onChange({
      bounceStatuses: value.bounceStatuses.filter((entry) => entry.trim().toLowerCase() !== lower)
    })
  }

  return (
    <div className="space-y-2.5">
      {error && statuses.length === 0 && (
        <FeedbackNotice
          variant="bar-compact"
          tone="warning"
          title="无法读取 Jira 状态"
          description={error}
          actions={
            onRetry ? (
              <Button size="sm" variant="outline" onClick={onRetry}>
                <RefreshCw size={11} aria-hidden="true" />
                <span>重试</span>
              </Button>
            ) : undefined
          }
        />
      )}

      <div className="jira-milestone-track">
        {STATUS_STAGE_COLUMNS.map((col) => {
          const explicit = value[col.key]
          const explicitLower = new Set(explicit.map((s) => s.trim().toLowerCase()))
          const inherited = col.nativeMatch
            ? statuses.filter(
                (st) => st.nativeCategory === col.nativeMatch && !allExplicitLower.has(st.name.toLowerCase())
              )
            : []
          const showAllNative = Boolean(expandedNative[col.key])
          const extraStatuses = inherited.slice(MAX_VISIBLE_NATIVE_CHIPS)

          return (
            <div key={col.key} className="jira-milestone-col-shell">
              <div className="jira-milestone-col-bar">
                <span className="jira-milestone-col-head">
                  <span className="jira-milestone-dot" data-stage={col.stage} aria-hidden="true" />
                  <span>{col.label}</span>
                </span>
                {!disabled && hasSource && (
                  <StatusPickerDropdown
                    statuses={statuses}
                    excludedLowerSet={explicitLower}
                    onPick={(name) => assignToStage(col.key, name)}
                    ariaLabel={`添加「${col.label}」对应的 Jira 状态`}
                    buttonLabel={explicit.length === 0 && inherited.length === 0 ? '指定' : undefined}
                    loading={loading}
                    error={error}
                    onRetry={onRetry}
                  />
                )}
              </div>

              <div className="jira-milestone-col-body">
                <div className="jira-milestone-pills">
                  <SelectedChips
                    values={explicit}
                    disabled={disabled}
                    className="jira-status-chip is-explicit"
                    removeLabel="取消指定"
                    onRemove={(name) => removeFromStage(col.key, name)}
                  />
                  {!explicit.length && !inherited.length && (
                    loading ? (
                      <SkeletonGroup className="jira-status-skeleton-row" aria-label="正在加载状态">
                        <SkeletonBlock width={54} height={20} shape="base" />
                        <SkeletonBlock width={44} height={20} shape="base" />
                      </SkeletonGroup>
                    ) : (
                      <span className="jira-status-empty">
                        {!hasSource ? '未连接 Jira' : error ? '读取失败' : col.key === 'reviewStatuses' ? '未指定' : '按 Jira 原生分类'}
                      </span>
                    )
                  )}
                  {inherited.slice(0, MAX_VISIBLE_NATIVE_CHIPS).map((status) => <NativeStatusChip key={status.id} status={status} />)}
                  {extraStatuses.length > 0 && (
                    <button
                      type="button"
                      className="jira-status-more-btn tabular-nums"
                      aria-expanded={showAllNative}
                      aria-label={`${showAllNative ? '收起' : '展开'}其余 ${extraStatuses.length} 个${col.label}状态`}
                      onClick={() => setExpandedNative((prev) => ({ ...prev, [col.key]: !prev[col.key] }))}
                    >
                      <span className="inline-block w-[1em]">{showAllNative ? '−' : '+'}</span>{extraStatuses.length}
                    </button>
                  )}
                </div>
                <DisclosureGrid open={showAllNative && extraStatuses.length > 0} animated={inherited.length <= 40}>
                  <div className="jira-milestone-pills pt-1">
                    {extraStatuses.map((status) => <NativeStatusChip key={status.id} status={status} />)}
                  </div>
                </DisclosureGrid>
              </div>
            </div>
          )
        })}
      </div>

      <DisclosureGrid open={showBounceRow} animated={value.bounceStatuses.length <= 40}>
        <div className="jira-bounce-status-row">
          <div className="jira-bounce-status-label">
            <span className="text-my-xs text-my-secondary">打回状态</span>
            <span className="jira-status-chip is-native">待验收 → 进行中</span>
          </div>
          <div className="jira-bounce-status-chips">
            <SelectedChips
              values={value.bounceStatuses}
              disabled={disabled}
              className="jira-status-chip is-explicit"
              removeLabel="移除打回状态"
              onRemove={removeBounceStatus}
            />
            {!disabled && hasSource && (
              <StatusPickerDropdown
                statuses={statuses}
                excludedLowerSet={bounceLowerSet}
                onPick={addBounceStatus}
                ariaLabel="指定视为打回的 Jira 状态"
                buttonLabel="指定状态"
                loading={loading}
                error={error}
                onRetry={onRetry}
              />
            )}
          </div>
        </div>
      </DisclosureGrid>
    </div>
  )
}
