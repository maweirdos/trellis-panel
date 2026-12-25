import './conversation-enhancements.css'
import { Folder, Gauge } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { resolveRuntimeInstanceId, useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { projectRootKey } from '@/my/navigation'
import { useMy } from '@/my/store'
import { Dropdown, NumberTicker, Tooltip, useSmoothValue } from '@/my/ui'
import { useApp } from '@/store'
import { ComposerUsageLimitsView, useComposerUsageLimits } from './ComposerUsageLimits'
import type { ConversationThreadProjection } from './useConversationThread'

export interface ComposerTelemetryBarProps {
  readonly root: string
  readonly source?: 'code' | 'native' | 'work' | 'task'
  readonly projection?: ConversationThreadProjection
  readonly activeProvider?: string
  /** 任务执行顶栏已展示当前仓库时隐藏底栏重复目录项。 */
  readonly hideDirectory?: boolean
}

function mapPrimaryRuntimeToQuotaId(runtimeId: string | undefined): string | null {
  if (!runtimeId) return null
  const normalized = runtimeId.trim().toLowerCase()
  if (normalized === 'codex') return 'codex'
  if (normalized === 'claude' || normalized === 'claude-code') return 'claude'
  if (normalized === 'antigravity') return 'antigravity'
  return null
}

interface SpeedSample {
  readonly at: number
  readonly tokens: number
}

interface LiveRunTiming {
  readonly runId: string
  readonly sentAt: number
  readonly observedFromStart: boolean
  firstOutputAt: number | null
  lastTokenAt: number | null
  lastTokens: number
  activeDeltaTokens: number
  activeOutputMs: number
  burstSamples: SpeedSample[]
  lastWindowRate: number | null
}

const MIN_WINDOW_MS = 350
const MIN_WINDOW_TOKENS = 4
const MIN_ACTIVE_MS = 400
const MIN_ACTIVE_TOKENS = 6
const ACTIVE_GAP_MS = 2_500
const SPEED_WINDOW_MS = 4_000
const UUID_LIKE_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/i
const INTERNAL_DIR_NAMES = new Set(['worktrees', 'worktree', 'sessions', 'workspaces', 'workspace', 'work', 'runs', 'tmp', 'temp'])
const exactFmt = new Intl.NumberFormat('zh-CN')

function parseMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/** 面向流式实时估算的中英混合 Token 估算器（中文字约 0.68 tok，ASCII/代码约 0.26 tok） */
function estimateStreamingTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1
  }
  const rest = text.length - cjk
  return Math.round(cjk * 0.68 + rest * 0.26)
}

function formatRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0'
  if (rate >= 100) return String(Math.round(rate))
  return rate.toFixed(1).replace(/\.0$/, '')
}

function formatSeconds(ms: number): string {
  const sec = ms / 1000
  if (sec < 10) return `${sec.toFixed(1)} 秒`
  return `${Math.round(sec)} 秒`
}

function folderBasename(path: string): string {
  const cleaned = path.trim().replace(/[\\/]+$/, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

function resolveFriendlyDirectory(
  root: string,
  source: ComposerTelemetryBarProps['source'],
  matchedRepoRoot: string | null,
): { readonly label: string; readonly tooltip: string } | null {
  const trimmed = root.trim()
  if (!trimmed) return null

  if (matchedRepoRoot) {
    const repoName = folderBasename(matchedRepoRoot)
    if (repoName && !UUID_LIKE_RE.test(repoName)) {
      return {
        label: repoName,
        tooltip: `隔离工作目录 · ${trimmed}`,
      }
    }
  }

  if (source === 'work') {
    return {
      label: '默认工作目录',
      tooltip: `Crux 默认托管目录 · ${trimmed}`,
    }
  }

  const base = folderBasename(trimmed)
  if (!base) return null
  if (!UUID_LIKE_RE.test(base)) {
    return { label: base, tooltip: trimmed }
  }

  // 目录尾段是 UUID（如隔离 worktree 或托管会话目录）：向上回溯真实项目名，否则回退为「默认工作目录」
  const segments = trimmed.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)
  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const seg = segments[i] ?? ''
    if (!seg || seg.endsWith(':') || UUID_LIKE_RE.test(seg) || INTERNAL_DIR_NAMES.has(seg.toLowerCase())) {
      continue
    }
    if (seg.toLowerCase() === 'crux' || seg.toLowerCase() === 'roaming' || seg.toLowerCase() === 'appdata') {
      break
    }
    return { label: seg, tooltip: `隔离工作目录 · ${trimmed}` }
  }

  return {
    label: '默认工作目录',
    tooltip: `Crux 默认工作目录 · ${trimmed}`,
  }
}

export function ComposerTelemetryBar({
  root,
  source,
  projection,
  activeProvider,
  hideDirectory = false,
}: ComposerTelemetryBarProps): JSX.Element | null {
  const usageLimits = useComposerUsageLimits(activeProvider)
  const taskSessions = useTaskExecutions((state) => state.sessions)
  const defaultSlot = useLocalExecutionSlot((state) => state.defaultSlot)
  const railQuotaProviderId = mapPrimaryRuntimeToQuotaId(
    resolveRuntimeInstanceId(defaultSlot.runtimeKind, defaultSlot.runtimeId),
  )
  const timingsRef = useRef<Map<string, LiveRunTiming>>(new Map())
  const [sampleRevision, setSampleRevision] = useState(0)
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now())

  const activeRun = projection?.activeRun ?? null
  const activeRunId = activeRun?.id ?? null

  const matchedRepoRoot = useMemo(() => {
    const targetKey = projectRootKey(root)
    if (!targetKey) return null
    for (const session of taskSessions) {
      if (projectRootKey(session.workspace.worktreePath) === targetKey && session.workspace.repoRoot) {
        return session.workspace.repoRoot
      }
      for (const child of session.workspace.childWorktrees ?? []) {
        if (projectRootKey(child.worktreePath) === targetKey && session.workspace.repoRoot) {
          return session.workspace.repoRoot
        }
      }
    }
    return null
  }, [root, taskSessions])

  // 汇总当前活跃回合的流式输出（含助手正文与思考过程），用于统计真实吐字速率
  const activeStreamInfo = useMemo(() => {
    if (!activeRunId || !projection) return null
    let textTokens = 0
    let streaming = false
    for (const msg of projection.messages) {
      if (msg.runId === activeRunId && msg.role === 'assistant') {
        textTokens += estimateStreamingTokens(msg.text)
        if (msg.streaming) streaming = true
      }
    }
    for (const item of projection.turnItems ?? []) {
      if (item.runId === activeRunId && item.type === 'reasoning') {
        textTokens += estimateStreamingTokens(item.text)
        if (item.streaming) streaming = true
      }
    }
    const waitingApproval = projection.runtimeRequests.some((req) => req.status === 'pending')
    return { runId: activeRunId, tokens: textTokens, streaming, waitingApproval }
  }, [activeRunId, projection])

  useEffect(() => {
    if (!activeRun || !activeStreamInfo) return
    const now = Date.now()
    const map = timingsRef.current
    let entry = map.get(activeRun.id)
    let changed = false
    if (!entry) {
      const started = parseMs(activeRun.startedAt) ?? parseMs(activeRun.requestedAt) ?? now
      const observedFromStart = activeStreamInfo.tokens === 0
      entry = {
        runId: activeRun.id,
        sentAt: started,
        observedFromStart,
        firstOutputAt: activeStreamInfo.tokens > 0 ? now : null,
        lastTokenAt: activeStreamInfo.tokens > 0 ? now : null,
        lastTokens: activeStreamInfo.tokens,
        activeDeltaTokens: 0,
        activeOutputMs: 0,
        burstSamples: activeStreamInfo.tokens > 0 ? [{ at: now, tokens: activeStreamInfo.tokens }] : [],
        lastWindowRate: null,
      }
      map.set(activeRun.id, entry)
      if (map.size > 40) {
        const oldest = map.keys().next().value
        if (oldest) map.delete(oldest)
      }
      changed = true
    } else if (activeStreamInfo.tokens > entry.lastTokens) {
      const deltaTokens = activeStreamInfo.tokens - entry.lastTokens
      if (entry.firstOutputAt === null) {
        entry.firstOutputAt = now
        entry.burstSamples = [{ at: now, tokens: activeStreamInfo.tokens }]
      } else {
        const gapMs = entry.lastTokenAt !== null ? Math.max(0, now - entry.lastTokenAt) : ACTIVE_GAP_MS + 1
        if (gapMs <= ACTIVE_GAP_MS) {
          // 连续吐字区间：累加真实吐字增量与活跃耗时，天然剔除工具执行与等待审批停顿
          entry.activeDeltaTokens += deltaTokens
          entry.activeOutputMs += gapMs
          entry.burstSamples.push({ at: now, tokens: activeStreamInfo.tokens })
          const cutoff = now - SPEED_WINDOW_MS
          while (entry.burstSamples.length > 2 && entry.burstSamples[1]!.at < cutoff) {
            entry.burstSamples.shift()
          }
          const first = entry.burstSamples[0]!
          const last = entry.burstSamples[entry.burstSamples.length - 1]!
          const windowMs = last.at - first.at
          const windowTokens = last.tokens - first.tokens
          if (windowMs >= MIN_WINDOW_MS && windowTokens >= MIN_WINDOW_TOKENS) {
            entry.lastWindowRate = (windowTokens * 1000) / windowMs
          }
        } else {
          // 经历工具执行或人工审批停顿后重新开始吐字：开启新吐字段锚点，不把停顿计入耗时
          entry.burstSamples = [{ at: now, tokens: activeStreamInfo.tokens }]
          entry.lastWindowRate = null
        }
      }
      entry.lastTokens = activeStreamInfo.tokens
      entry.lastTokenAt = now
      changed = true
    }
    if (changed) {
      setLiveNowMs(now)
      setSampleRevision((v) => v + 1)
    }
  }, [activeRun, activeStreamInfo])

  // 仅在最后一次吐字后安排一次停顿检测，将状态从「生成中」平滑切为「等待中」，绝不随墙钟拉低速率
  useEffect(() => {
    if (!activeRunId) return
    const entry = timingsRef.current.get(activeRunId)
    if (!entry?.lastTokenAt) return
    const remaining = ACTIVE_GAP_MS - (Date.now() - entry.lastTokenAt)
    if (remaining <= 0) return
    const timer = window.setTimeout(() => setLiveNowMs(Date.now()), remaining + 80)
    return () => window.clearTimeout(timer)
  }, [activeRunId, sampleRevision])

  // 仅基于真实活跃吐字段计算 tok/s；工具调用或审批等待期间保持最近真实速率，不再按总耗时衰减
  const liveSpeed = useMemo(() => {
    void sampleRevision
    if (!activeRun || !activeStreamInfo) return null
    const timing = timingsRef.current.get(activeRun.id)
    if (!timing || timing.lastTokenAt === null) return null
    const isActivelyGenerating = !activeStreamInfo.waitingApproval
      && (liveNowMs - timing.lastTokenAt <= ACTIVE_GAP_MS)
    const avgRate = timing.activeOutputMs >= MIN_ACTIVE_MS && timing.activeDeltaTokens >= MIN_ACTIVE_TOKENS
      ? (timing.activeDeltaTokens * 1000) / timing.activeOutputMs
      : null
    const rate = isActivelyGenerating
      ? (timing.lastWindowRate ?? avgRate)
      : (avgRate ?? timing.lastWindowRate)
    if (rate === null || !Number.isFinite(rate) || rate <= 0) return null
    const reportedTokens = Math.max(timing.lastTokens, activeRun.usage?.outputTokens ?? 0)
    return {
      tokens: reportedTokens,
      activeMs: timing.activeOutputMs,
      rate,
      isActivelyGenerating,
      firstTokenMs: timing.observedFromStart && timing.firstOutputAt !== null
        ? Math.max(0, timing.firstOutputAt - timing.sentAt)
        : null,
    }
  }, [activeRun, activeStreamInfo, liveNowMs, sampleRevision])

  const folderInfo = useMemo(
    () => (hideDirectory ? null : resolveFriendlyDirectory(root, source, matchedRepoRoot)),
    [hideDirectory, root, source, matchedRepoRoot],
  )
  const primaryWin = usageLimits.primaryWindow
  const primaryRemPct = primaryWin?.remainingPercent ?? null
  // 左侧一级栏已展示主力订阅配额时，健康态不再在底栏重复占一行；进入预警/告急或切换至非主力渠道时就地提示
  const redundantHealthyQuota = Boolean(
    railQuotaProviderId
    && usageLimits.providerId === railQuotaProviderId
    && usageLimits.tone === 'steady',
  )
  const showQuota = Boolean(primaryWin && primaryRemPct !== null && !redundantHealthyQuota)
  const smoothPrimaryPct = useSmoothValue(primaryRemPct ?? 0, { disabled: !showQuota })
  const hasAnyMetric = Boolean(liveSpeed || showQuota)
  if (!hasAnyMetric && !folderInfo) return null

  return (
    <div className="composer-telemetry-bar" aria-label="会话目录、速率与配额状态栏">
      <div className="composer-telemetry-left">
        {folderInfo && (
          <Tooltip label={folderInfo.tooltip} wrap>
            <span className="composer-telemetry-folder">
              <Folder size={12} aria-hidden="true" />
              <span className="truncate">{folderInfo.label}</span>
            </span>
          </Tooltip>
        )}
      </div>

      <div className="composer-telemetry-right">
        {/* 1. 仅在活跃请求生成中显示实时 tok/s 速率 */}
        {liveSpeed && (
          <Dropdown
            placement="top"
            align="right"
            width={248}
            gap={8}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className="composer-telemetry-btn"
                data-live={liveSpeed.isActivelyGenerating ? 'true' : undefined}
                aria-expanded={open}
                aria-label={`当前输出速度约 ${formatRate(liveSpeed.rate)} tok/s`}
                onClick={toggle}
              >
                <Gauge size={12} aria-hidden="true" />
                <span className="tabular-nums">~{formatRate(liveSpeed.rate)} tok/s</span>
              </button>
            )}
          >
            {() => (
              <div className="composer-speed-popover">
                <div className="composer-speed-head">
                  <span className="text-my-xs font-medium text-my-primary">输出速度</span>
                  <span
                    className="composer-speed-live-badge"
                    data-paused={!liveSpeed.isActivelyGenerating ? 'true' : undefined}
                  >
                    {liveSpeed.isActivelyGenerating ? '生成中' : '工具/等待中'}
                  </span>
                </div>

                <div className="composer-speed-big tabular-nums">
                  <strong>~<NumberTicker value={formatRate(liveSpeed.rate)} /></strong>
                  <span className="text-my-xs text-my-tertiary">tok/s</span>
                </div>

                <dl className="composer-speed-dl tabular-nums">
                  <dt>本轮已输出</dt>
                  <dd>
                    {exactFmt.format(liveSpeed.tokens)} tok
                    {liveSpeed.activeMs >= MIN_WINDOW_MS ? ` · 吐字 ${formatSeconds(liveSpeed.activeMs)}` : ''}
                  </dd>
                  {liveSpeed.firstTokenMs !== null && (
                    <>
                      <dt>首字延迟</dt>
                      <dd>{formatSeconds(liveSpeed.firstTokenMs)}</dd>
                    </>
                  )}
                </dl>
              </div>
            )}
          </Dropdown>
        )}

        {/* 2. 官方剩余配额胶囊（与左侧栏圆环及配额页 100% 同口径、同四档语义色） */}
        {showQuota && primaryWin && primaryRemPct !== null && (
          <Dropdown
            placement="top"
            align="right"
            width={364}
            gap={8}
            trigger={({ open, toggle }) => (
              <button
                type="button"
                className="composer-telemetry-btn"
                data-tone={usageLimits.tone}
                aria-expanded={open}
                aria-label={`${usageLimits.providerLabel ?? '账号'} ${primaryWin.label} 剩余 ${Math.round(primaryRemPct)}%`}
                onClick={toggle}
              >
                <span className="composer-quota-mini-track" aria-hidden="true">
                  <span
                    className="composer-quota-mini-fill"
                    data-tone={usageLimits.tone}
                    style={{ width: `${Math.max(4, Math.min(100, smoothPrimaryPct))}%` }}
                  />
                </span>
                <span className="tabular-nums">
                  {primaryWin.shortLabel} 剩 {Math.round(primaryRemPct)}%
                </span>
              </button>
            )}
          >
            {(close) => (
              <ComposerUsageLimitsView
                state={usageLimits}
                onOpenFullUsage={() => {
                  close()
                  useMy.getState().requestUsageTab('quotas')
                  useMy.getState().setSettingsView('usage')
                  useApp.getState().setPage('settings')
                }}
              />
            )}
          </Dropdown>
        )}
      </div>
    </div>
  )
}
