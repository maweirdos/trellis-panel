import { useMemo, useState, type JSX } from 'react'
import { clsx } from 'clsx'
import { ArrowUpRight, CalendarClock, Check, ChevronDown, Search, Wallet, X } from 'lucide-react'
import type {
  ProviderQuotaSnapshot,
  UsageCycleWindowSpec,
  UsageQuotaWindowCycleUsage,
} from '../../../../../shared/model-usage'
import { Dropdown } from '../../../my/ui'
import { ToolBrandIcon } from '../../../components/ToolBrandIcon'
import {
  formatCompactTokens,
  formatPercent,
  formatRequestCount,
  formatResetCountdown,
  formatUsd,
} from './format'
import { quotaMeterFillVar, resolveQuotaMeterTone } from './usage-cache'

export type CycleDurationKind = 'short' | 'weekly'

export interface SubscriptionCycleItem {
  readonly id: string
  readonly providerId: string
  readonly providerLabel: string
  readonly brand: string
  readonly plan: string | null
  readonly accountLabel: string | null
  readonly group: string | null
  readonly windowLabel: string
  /** 厂商分组内展示的简洁标题（不再重复厂商名） */
  readonly rowTitle: string
  /** 触发按钮与横幅用的完整短标题 */
  readonly fullLabel: string
  readonly durationKind: CycleDurationKind
  readonly durationTag: string
  readonly windowMinutes: number
  readonly usedPercent: number | null
  readonly remainingPercent: number | null
  readonly resetsAt: string
  readonly cycleUsage?: UsageQuotaWindowCycleUsage
  readonly spec: UsageCycleWindowSpec
}

/** 剥离「本机 Codex 账号 · 」等重复前缀，只保留高辨识度的账号/邮箱标识 */
function shortenAccountLabel(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(/^本机\s+.+?\s*账号\s*[·:：]\s*/, '').trim()
  return stripped || trimmed
}

/** 标题已明确写明时长（如「5 小时限额」「周限」）时不再重复叠加 5h / 7d 胶囊 */
function shouldShowDurationTag(rowTitle: string, durationTag: string): boolean {
  if (durationTag === '5h' && /5\s*小时/i.test(rowTitle)) return false
  if (durationTag === '7d' && /周限|7\s*天|weekly/i.test(rowTitle)) return false
  if (durationTag === '24h' && /24\s*小时|日限|daily/i.test(rowTitle)) return false
  return true
}

export function buildSubscriptionCycleItems(
  providers: readonly ProviderQuotaSnapshot[] | undefined,
): readonly SubscriptionCycleItem[] {
  const list: SubscriptionCycleItem[] = []
  for (const snap of providers ?? []) {
    for (const win of snap.windows) {
      if (!win.resetsAt || !win.windowMinutes || win.windowMinutes <= 0) continue
      const endMs = Date.parse(win.resetsAt)
      if (!Number.isFinite(endMs)) continue
      const startMs = endMs - win.windowMinutes * 60_000
      const shortGroup = win.group ? win.group.replace(/\s+models?$/i, '') : null
      const rowTitle = shortGroup ? `${shortGroup} · ${win.label}` : win.label
      const durationKind: CycleDurationKind = win.windowMinutes <= 24 * 60 ? 'short' : 'weekly'
      const durationTag = win.windowMinutes < 60
        ? `${win.windowMinutes}m`
        : win.windowMinutes < 24 * 60
          ? `${Math.round(win.windowMinutes / 60)}h`
          : `${Math.round(win.windowMinutes / (24 * 60))}d`
      const used = win.usedPercent
      const remaining = win.remainingPercent ?? (used !== null ? Math.max(0, 100 - used) : null)

      list.push({
        id: `${snap.providerId}:${win.id}`,
        providerId: snap.providerId,
        providerLabel: snap.label,
        brand: snap.brand,
        plan: snap.plan ?? null,
        accountLabel: shortenAccountLabel(snap.accountLabel),
        group: win.group ?? null,
        windowLabel: win.label,
        rowTitle,
        fullLabel: `${snap.label} · ${rowTitle}`,
        durationKind,
        durationTag,
        windowMinutes: win.windowMinutes,
        usedPercent: used,
        remainingPercent: remaining,
        resetsAt: win.resetsAt,
        cycleUsage: win.cycleUsage ?? undefined,
        spec: {
          startMs,
          endMs,
          label: rowTitle,
          providerLabel: snap.label,
          resetsAt: win.resetsAt,
          ...(win.cycleUsage?.modelKeywords ? { modelKeywords: win.cycleUsage.modelKeywords } : {}),
        },
      })
    }
  }
  return list
}

function cycleStrokeColor(remainingPercent: number | null): string {
  return quotaMeterFillVar(resolveQuotaMeterTone(remainingPercent))
}

function CycleMicroRing({
  remainingPercent,
  size = 24,
}: {
  readonly remainingPercent: number | null
  readonly size?: number
}): JSX.Element {
  const stroke = 2.6
  const cx = size / 2
  const cy = size / 2
  const r = size / 2 - stroke
  const circ = 2 * Math.PI * r
  const ratio = remainingPercent !== null ? Math.max(0, Math.min(1, remainingPercent / 100)) : 0
  const dashOffset = circ * (1 - ratio)
  const color = cycleStrokeColor(remainingPercent)

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className="shrink-0"
      aria-hidden="true"
    >
      <circle
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke="var(--my-bg-layer-3)"
        strokeWidth={stroke}
      />
      <circle
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeDasharray={circ}
        strokeDashoffset={dashOffset}
        strokeLinecap="round"
        transform={`rotate(-90 ${cx} ${cy})`}
      />
    </svg>
  )
}

function ProviderGlyph({ brand, size = 14 }: { readonly brand: string; readonly size?: number }): JSX.Element {
  if (brand === 'relay' || brand === 'openrouter') {
    return <Wallet size={size} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
  }
  return <ToolBrandIcon brand={brand} size={size} className="shrink-0" />
}

export interface UsageCyclePickerProps {
  readonly cycles: readonly SubscriptionCycleItem[]
  readonly activeCycleId: string | null
  readonly onSelect: (cycle: SubscriptionCycleItem | null) => void
  readonly onOpenQuotasTab?: () => void
}

/**
 * 可扩展的多厂商订阅周期选择器：
 * 面向 2 ~ 20+ 厂商、数十个配额窗口设计，支持实时关键词搜索、周期类型快筛（全部 / 短周期 / 周限）、
 * 厂商横向快跳栏、按厂商分组的剩余额度微环 + 重置倒计时 + 本周期用量预览。
 */
export function UsageCyclePicker({
  cycles,
  activeCycleId,
  onSelect,
  onOpenQuotasTab,
}: UsageCyclePickerProps): JSX.Element | null {
  const [query, setQuery] = useState('')
  const [durationFilter, setDurationFilter] = useState<'all' | CycleDurationKind>('all')
  const [vendorFilter, setVendorFilter] = useState<string>('all')

  const activeItem = useMemo(
    () => (activeCycleId ? cycles.find((c) => c.id === activeCycleId) ?? null : null),
    [cycles, activeCycleId],
  )

  const vendors = useMemo(() => {
    const map = new Map<string, {
      readonly providerId: string
      readonly label: string
      readonly brand: string
      readonly plan: string | null
      readonly accountLabel: string | null
      count: number
    }>()
    for (const item of cycles) {
      const existing = map.get(item.providerId)
      if (existing) {
        existing.count += 1
      } else {
        map.set(item.providerId, {
          providerId: item.providerId,
          label: item.providerLabel,
          brand: item.brand,
          plan: item.plan,
          accountLabel: item.accountLabel,
          count: 1,
        })
      }
    }
    return Array.from(map.values())
  }, [cycles])

  const durationCounts = useMemo(() => {
    let short = 0
    let weekly = 0
    for (const item of cycles) {
      if (item.durationKind === 'short') short += 1
      else weekly += 1
    }
    return { short, weekly }
  }, [cycles])

  const hasMixedDurations = durationCounts.short > 0 && durationCounts.weekly > 0

  const filteredGroups = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const grouped = new Map<string, {
      readonly providerId: string
      readonly label: string
      readonly brand: string
      readonly plan: string | null
      readonly accountLabel: string | null
      readonly items: SubscriptionCycleItem[]
    }>()

    for (const item of cycles) {
      if (vendorFilter !== 'all' && item.providerId !== vendorFilter) continue
      if (durationFilter !== 'all' && item.durationKind !== durationFilter) continue
      if (needle) {
        const hay = [
          item.providerLabel,
          item.providerId,
          item.plan ?? '',
          item.accountLabel ?? '',
          item.group ?? '',
          item.windowLabel,
          item.rowTitle,
          item.durationTag,
        ].join(' ').toLowerCase()
        if (!hay.includes(needle)) continue
      }
      const existing = grouped.get(item.providerId)
      if (existing) {
        existing.items.push(item)
      } else {
        grouped.set(item.providerId, {
          providerId: item.providerId,
          label: item.providerLabel,
          brand: item.brand,
          plan: item.plan,
          accountLabel: item.accountLabel,
          items: [item],
        })
      }
    }
    return Array.from(grouped.values())
  }, [cycles, query, durationFilter, vendorFilter])

  if (cycles.length === 0) return null

  const activeTone = activeItem ? resolveQuotaMeterTone(activeItem.remainingPercent) : 'healthy'

  return (
    <Dropdown
      align="right"
      placement="bottom"
      width={412}
      onOpenChange={(open) => {
        if (!open) {
          setQuery('')
          setDurationFilter('all')
          setVendorFilter('all')
        }
      }}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="usage-cycle-trigger"
          data-active={activeItem ? 'true' : undefined}
          data-open={open ? 'true' : undefined}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={activeItem ? `当前订阅周期：${activeItem.fullLabel}` : '按订阅配额周期查看'}
          onClick={toggle}
        >
          {activeItem ? (
            <>
              <ProviderGlyph brand={activeItem.brand} size={14} />
              <span className="usage-cycle-trigger-label truncate">{activeItem.fullLabel}</span>
              {activeItem.remainingPercent !== null && (
                <span className="usage-cycle-trigger-pct" data-tone={activeTone}>
                  {Math.round(activeItem.remainingPercent)}%
                </span>
              )}
            </>
          ) : (
            <>
              <CalendarClock size={13} className="usage-cycle-trigger-icon shrink-0" aria-hidden="true" />
              <span className="usage-cycle-trigger-label">订阅周期</span>
              <span className="usage-cycle-trigger-count">{cycles.length}</span>
            </>
          )}
          <ChevronDown
            size={12}
            className={clsx('usage-cycle-trigger-chevron shrink-0', open && 'is-open')}
            aria-hidden="true"
          />
        </button>
      )}
    >
      {(close) => (
        <div className="usage-cycle-popover">
          <div className="usage-cycle-pop-head">
            <div className="usage-cycle-cmd-bar">
              <Search size={13} className="usage-cycle-cmd-icon" aria-hidden="true" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索厂商、账号、模型或周期…"
                aria-label="搜索订阅周期"
                className="usage-cycle-cmd-input"
              />
              {query ? (
                <button
                  type="button"
                  className="usage-cycle-cmd-clear"
                  aria-label="清空搜索"
                  onClick={() => setQuery('')}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              ) : (
                <span className="usage-cycle-pop-summary tabular-nums">
                  {vendors.length} 厂商 · {cycles.length} 周期
                </span>
              )}
            </div>

            {(hasMixedDurations || vendors.length >= 3) && (
              <div className="usage-cycle-filter-rows">
                {hasMixedDurations && (
                  <div className="usage-cycle-chip-row" role="group" aria-label="按周期类型筛选">
                    <button
                      type="button"
                      className="usage-cycle-chip"
                      aria-pressed={durationFilter === 'all'}
                      onClick={() => setDurationFilter('all')}
                    >
                      全部 <span className="usage-cycle-chip-num">{cycles.length}</span>
                    </button>
                    <button
                      type="button"
                      className="usage-cycle-chip"
                      aria-pressed={durationFilter === 'short'}
                      onClick={() => setDurationFilter('short')}
                    >
                      短周期 <span className="usage-cycle-chip-num">{durationCounts.short}</span>
                    </button>
                    <button
                      type="button"
                      className="usage-cycle-chip"
                      aria-pressed={durationFilter === 'weekly'}
                      onClick={() => setDurationFilter('weekly')}
                    >
                      周限 / 长周期 <span className="usage-cycle-chip-num">{durationCounts.weekly}</span>
                    </button>
                  </div>
                )}

                {vendors.length >= 3 && (
                  <div className="usage-cycle-vendor-strip my-scrollbar" role="group" aria-label="按厂商快速定位">
                    <button
                      type="button"
                      className="usage-cycle-vendor-pill"
                      aria-pressed={vendorFilter === 'all'}
                      onClick={() => setVendorFilter('all')}
                    >
                      全部厂商
                    </button>
                    {vendors.map((v) => (
                      <button
                        key={v.providerId}
                        type="button"
                        className="usage-cycle-vendor-pill"
                        aria-pressed={vendorFilter === v.providerId}
                        onClick={() => setVendorFilter((prev) => (prev === v.providerId ? 'all' : v.providerId))}
                      >
                        <ProviderGlyph brand={v.brand} size={12} />
                        <span className="truncate">{v.label}</span>
                        <span className="usage-cycle-chip-num">{v.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div
            className="usage-cycle-pop-list my-scrollbar"
            role="listbox"
            aria-label="订阅周期列表"
          >
            {filteredGroups.length === 0 ? (
              <div className="usage-cycle-empty">
                <p className="text-my-xs text-my-tertiary">没有符合条件的订阅周期</p>
                <button
                  type="button"
                  className="usage-cycle-link-btn"
                  onClick={() => {
                    setQuery('')
                    setDurationFilter('all')
                    setVendorFilter('all')
                  }}
                >
                  重置筛选
                </button>
              </div>
            ) : (
              filteredGroups.map((group) => (
                <section key={group.providerId} className="usage-cycle-group">
                  <div className="usage-cycle-group-head">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <ProviderGlyph brand={group.brand} size={14} />
                      <span className="usage-cycle-group-name truncate">{group.label}</span>
                      {group.plan && <span className="usage-cycle-group-plan">{group.plan}</span>}
                    </div>
                    {group.accountLabel && (
                      <span className="usage-cycle-group-account truncate" title={group.accountLabel}>
                        {group.accountLabel}
                      </span>
                    )}
                  </div>

                  <div className="usage-cycle-group-items">
                    {group.items.map((item) => {
                      const selected = item.id === activeCycleId
                      const tone = resolveQuotaMeterTone(item.remainingPercent)
                      const resetText = formatResetCountdown(item.resetsAt)
                      const usage = item.cycleUsage
                      return (
                        <button
                          key={item.id}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          data-selected={selected ? 'true' : undefined}
                          className="usage-cycle-option"
                          onClick={() => {
                            onSelect(item)
                            close()
                          }}
                        >
                          <CycleMicroRing remainingPercent={item.remainingPercent} />

                          <div className="usage-cycle-option-body">
                            <div className="usage-cycle-option-top">
                              <span className="usage-cycle-option-title truncate">{item.rowTitle}</span>
                              {shouldShowDurationTag(item.rowTitle, item.durationTag) && (
                                <span className="usage-cycle-option-tag">{item.durationTag}</span>
                              )}
                            </div>
                            <div className="usage-cycle-option-meta truncate">
                              {resetText && <span>{resetText}</span>}
                              {usage && usage.events > 0 ? (
                                <>
                                  {resetText && <span className="usage-meta-sep">·</span>}
                                  <span>
                                    已耗 {formatCompactTokens(usage.tokens)} ({formatRequestCount(usage.events)} 次)
                                    {usage.hasPricedData && usage.costUsd > 0 ? ` · ${formatUsd(usage.costUsd)}` : ''}
                                  </span>
                                </>
                              ) : usage ? (
                                <>
                                  {resetText && <span className="usage-meta-sep">·</span>}
                                  <span>本周期暂无本地记录</span>
                                </>
                              ) : null}
                            </div>
                          </div>

                          <div className="usage-cycle-option-right">
                            <span className="usage-cycle-option-pct" data-tone={tone}>
                              剩 {formatPercent(item.remainingPercent)}
                            </span>
                            {selected && <Check size={13} className="usage-cycle-option-check" aria-hidden="true" />}
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </section>
              ))
            )}
          </div>

          <div className="usage-cycle-pop-foot">
            {onOpenQuotasTab ? (
              <button
                type="button"
                className="usage-cycle-link-btn"
                onClick={() => {
                  onOpenQuotasTab()
                  close()
                }}
              >
                <span>在「配额」中查看全部</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            ) : <span />}

            {activeItem && (
              <button
                type="button"
                className="usage-cycle-clear-btn"
                onClick={() => {
                  onSelect(null)
                  close()
                }}
              >
                <X size={11} aria-hidden="true" />
                <span>恢复常规范围</span>
              </button>
            )}
          </div>
        </div>
      )}
    </Dropdown>
  )
}
