import { useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { Folder, Gauge } from 'lucide-react'
import { Dropdown, NumberTicker, Tooltip, useSmoothValue } from '../my/ui'
import { projectRootKey } from '../my/navigation'
import { useMy } from '../my/store'
import { useApp } from '../store'
import { useTaskExecutions } from '../crux/execution/useTaskExecutions'
import { ComposerUsageLimitsView, useComposerUsageLimits } from './ComposerUsageLimits'
import type { ConversationThreadProjection } from './useConversationThread'
import './conversation-enhancements.css'

export interface ComposerTelemetryBarProps {
  readonly root: string
  readonly source?: 'code' | 'native' | 'work' | 'task'
  readonly projection?: ConversationThreadProjection
  readonly activeProvider?: string
}

interface LiveRunTiming {
  readonly runId: string
  readonly sentAt: number
  firstOutputAt: number | null
  lastOutputAt: number | null
  lastLen: number
}

const MIN_DURATION_MS = 450
const MIN_TOKENS_LIVE = 10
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
}: ComposerTelemetryBarProps): JSX.Element | null {
  const usageLimits = useComposerUsageLimits(activeProvider)
  const taskSessions = useTaskExecutions((state) => state.sessions)
  const timingsRef = useRef<Map<string, LiveRunTiming>>(new Map())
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

  // 汇总当前活跃回合的流式输出字符长度，仅在真实请求输出中计算实时吐字速率
  const activeStreamInfo = useMemo(() => {
    if (!activeRunId || !projection) return null
    let text = ''
    let streaming = false
    for (const msg of projection.messages) {
      if (msg.runId === activeRunId && msg.role === 'assistant') {
        text += msg.text
        if (msg.streaming) streaming = true
      }
    }
    return { runId: activeRunId, text, len: text.length, streaming }
  }, [activeRunId, projection])

  useEffect(() => {
    if (!activeRun || !activeStreamInfo) return
    const now = Date.now()
    const map = timingsRef.current
    let entry = map.get(activeRun.id)
    if (!entry) {
      const started = parseMs(activeRun.startedAt) ?? parseMs(activeRun.requestedAt) ?? now
      entry = { runId: activeRun.id, sentAt: started, firstOutputAt: null, lastOutputAt: null, lastLen: 0 }
      map.set(activeRun.id, entry)
      if (map.size > 40) {
        const oldest = map.keys().next().value
        if (oldest) map.delete(oldest)
      }
    }
    if (activeStreamInfo.len > 0) {
      if (entry.firstOutputAt === null) {
        entry.firstOutputAt = now
      }
      if (activeStreamInfo.len > entry.lastLen) {
        entry.lastLen = activeStreamInfo.len
        entry.lastOutputAt = now
      }
    }
  }, [activeRun, activeStreamInfo])

  // 仅在流式输出进行时按 350ms 刷新实时速率，空闲零耗电
  useEffect(() => {
    if (!activeRunId) return
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 350)
    return () => window.clearInterval(timer)
  }, [activeRunId])

  // 仅在活跃请求真实吐字阶段展示 tok/s，空闲不显示历史误导值
  const liveSpeed = useMemo(() => {
    if (!activeRun || !activeStreamInfo || activeStreamInfo.len <= 0) return null
    const timing = timingsRef.current.get(activeRun.id)
    if (!timing || timing.firstOutputAt === null) return null
    const estTokens = Math.max(activeRun.usage?.outputTokens ?? 0, estimateStreamingTokens(activeStreamInfo.text))
    if (estTokens < MIN_TOKENS_LIVE) return null
    const elapsedMs = Math.max(0, liveNowMs - timing.firstOutputAt)
    if (elapsedMs < MIN_DURATION_MS) return null
    return {
      tokens: estTokens,
      ms: elapsedMs,
      rate: (estTokens * 1000) / elapsedMs,
      firstTokenMs: Math.max(0, timing.firstOutputAt - timing.sentAt),
    }
  }, [activeRun, activeStreamInfo, liveNowMs])

  const folderInfo = useMemo(
    () => resolveFriendlyDirectory(root, source, matchedRepoRoot),
    [root, source, matchedRepoRoot],
  )
  const primaryWin = usageLimits.primaryWindow
  const primaryRemPct = primaryWin?.remainingPercent ?? null
  const smoothPrimaryPct = useSmoothValue(primaryRemPct ?? 0, { disabled: primaryRemPct === null })
  const hasAnyMetric = Boolean(liveSpeed || primaryRemPct !== null)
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
                data-live="true"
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
                  <span className="text-my-xs font-medium text-my-primary">实时输出速度</span>
                  <span className="composer-speed-live-badge">生成中</span>
                </div>

                <div className="composer-speed-big tabular-nums">
                  <strong>~<NumberTicker value={formatRate(liveSpeed.rate)} /></strong>
                  <span className="text-my-xs text-my-tertiary">tok/s</span>
                </div>

                <dl className="composer-speed-dl tabular-nums">
                  <dt>本轮已输出</dt>
                  <dd>{exactFmt.format(liveSpeed.tokens)} tok · {formatSeconds(liveSpeed.ms)}</dd>
                  <dt>首字延迟</dt>
                  <dd>{formatSeconds(liveSpeed.firstTokenMs)}</dd>
                </dl>
              </div>
            )}
          </Dropdown>
        )}

        {/* 2. 官方剩余配额胶囊（与左侧栏圆环及配额页 100% 同口径、同四档语义色） */}
        {primaryWin && primaryRemPct !== null && (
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
