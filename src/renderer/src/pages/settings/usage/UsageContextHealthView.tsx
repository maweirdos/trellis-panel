import { useId, useMemo, useState, type CSSProperties, type JSX } from 'react'
import type {
  UsageAgentContextHealth,
  UsageContextHealthSummary,
  UsageSessionContextTrace,
} from '../../../../../shared/model-usage'
import { EmptyState, Segmented, Tooltip } from '../../../my/ui'
import { ToolBrandIcon } from '../../../components/ToolBrandIcon'
import {
  formatCompactTokens,
  formatPercent,
  formatRelativeTime,
  formatRequestCount,
  formatUsd,
} from './format'

export interface UsageContextHealthViewProps {
  readonly summary: UsageContextHealthSummary | undefined
}

function scoreTone(score: number): 'good' | 'info' | 'warn' {
  if (score >= 85) return 'good'
  if (score >= 65) return 'info'
  return 'warn'
}

function buildPlainDiagnosis(agent: UsageAgentContextHealth): {
  readonly text: string
  readonly tone: 'good' | 'warn' | 'info'
} {
  const highCache = agent.cacheHitRate >= 80
  const lowCache = agent.cacheHitRate < 50
  const fastGrowth = agent.avgGrowthPerTurn >= 10_000
  const heavyLong = agent.focusScore <= 12 || agent.maxStepInput >= 400_000
  const heavyStart = agent.medianInitialInput >= 45_000

  if (lowCache && heavyLong) {
    return {
      tone: 'warn',
      text: `缓存复用偏低（${formatPercent(agent.cacheHitRate)}）且长上下文较多，建议在切换任务时开启新会话减少重复输入。`,
    }
  }
  if (fastGrowth) {
    const prefix = highCache ? '缓存复用表现稳定，但' : ''
    return {
      tone: 'warn',
      text: `${prefix}每轮上下文增长偏快（+${formatCompactTokens(agent.avgGrowthPerTurn)}/轮），长任务建议适时分段或新开会话。`,
    }
  }
  if (heavyLong) {
    const prefix = highCache ? '缓存复用良好，' : ''
    return {
      tone: 'info',
      text: `${prefix}长上下文对话占比较高（最高 ${formatCompactTokens(agent.maxStepInput)}），聚焦单任务可进一步减轻开销。`,
    }
  }
  if (heavyStart) {
    return {
      tone: 'info',
      text: `单次会话初始输入偏大（约 ${formatCompactTokens(agent.medianInitialInput)}），可精简常驻上下文或按需加载文档。`,
    }
  }
  if (lowCache) {
    return {
      tone: 'warn',
      text: `当前缓存命中率约 ${formatPercent(agent.cacheHitRate)}，保持连续对话上下文稳定有助于提升命中率。`,
    }
  }
  return {
    tone: 'good',
    text: '缓存复用与上下文体量均保持健康，单轮输入轻快平稳。',
  }
}

/** 生成不越界的平滑三次贝塞尔路径（单调斜率插值，告别生硬锯齿折线） */
function buildSmoothSplinePath(pts: ReadonlyArray<{ readonly x: number; readonly y: number }>): string {
  if (pts.length === 0) return ''
  if (pts.length === 1) return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`
  if (pts.length === 2) {
    return `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)} L ${pts[1]!.x.toFixed(1)} ${pts[1]!.y.toFixed(1)}`
  }

  const n = pts.length
  const slopes: number[] = new Array(n - 1)
  for (let i = 0; i < n - 1; i += 1) {
    const dx = pts[i + 1]!.x - pts[i]!.x
    slopes[i] = dx !== 0 ? (pts[i + 1]!.y - pts[i]!.y) / dx : 0
  }

  const tangents: number[] = new Array(n)
  tangents[0] = slopes[0]!
  tangents[n - 1] = slopes[n - 2]!
  for (let i = 1; i < n - 1; i += 1) {
    const prev = slopes[i - 1]!
    const next = slopes[i]!
    tangents[i] = prev * next <= 0 ? 0 : (prev + next) / 2
  }

  const parts: string[] = [`M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`]
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = pts[i]!
    const p1 = pts[i + 1]!
    const dx = (p1.x - p0.x) / 3
    const c1x = p0.x + dx
    const c1y = p0.y + tangents[i]! * dx
    const c2x = p1.x - dx
    const c2y = p1.y - tangents[i + 1]! * dx
    parts.push(`C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`)
  }
  return parts.join(' ')
}

/** 精致径向评分仪（54px / 5px 笔触）：常规/优秀统一走 Stripe 靛紫，仅偏低时亮琥珀，进场平滑扫弧 */
function ScoreRing({ score, grade }: { readonly score: number; readonly grade: string }): JSX.Element {
  const size = 54
  const stroke = 5
  const r = size / 2 - stroke
  const circ = 2 * Math.PI * r
  const ratio = Math.max(0, Math.min(1, score / 100))
  const dashOffset = circ * (1 - ratio)
  const tone = scoreTone(score)

  return (
    <div className="usage-ctx-score-lockup" data-tone={tone}>
      <div className="usage-ring-wrap" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--my-bg-layer-3)" strokeWidth={stroke} />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            strokeWidth={stroke}
            strokeDasharray={circ}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
            className="usage-ctx-score-arc usage-ring-enter"
            style={{
              '--ring-circ': `${circ.toFixed(2)}`,
              '--ring-offset': `${dashOffset.toFixed(2)}`,
            } as CSSProperties}
          />
        </svg>
        <span className="usage-ctx-score-num">{score}</span>
      </div>
      <span className="usage-ctx-score-grade">{grade}</span>
    </div>
  )
}

/** 工整平滑曲线 + 统一水平基线：全行统一 160×28 坐标轨道，入场自左向右平滑绘出 */
function SessionCurve({
  curve,
  extremePeak,
  gradientId,
  delayMs,
}: {
  readonly curve: readonly number[]
  readonly extremePeak: boolean
  readonly gradientId: string
  readonly delayMs: number
}): JSX.Element {
  const w = 160
  const h = 28
  const padX = 4
  const padTop = 4
  const baseY = h - 3
  const plotH = baseY - padTop
  const maxVal = curve.reduce((m, v) => (v > m ? v : m), 0)
  const stroke = 'var(--my-usage-series-1)'

  if (curve.length <= 1 || maxVal <= 0) {
    return (
      <svg className="usage-ctx-spark" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
        <line x1={padX} y1={baseY} x2={w - padX} y2={baseY} stroke="var(--my-border-subtle)" strokeWidth="1" />
        <circle cx={w / 2} cy={baseY - plotH / 2} r="2.2" fill={stroke} opacity="0.65" />
      </svg>
    )
  }

  let peakIdx = 0
  const pts = curve.map((v, idx) => {
    if (v >= (curve[peakIdx] ?? 0)) peakIdx = idx
    const x = padX + (idx / (curve.length - 1)) * (w - padX * 2)
    const y = baseY - (v / maxVal) * plotH
    return { x, y }
  })
  const line = buildSmoothSplinePath(pts)
  const first = pts[0]
  const last = pts[pts.length - 1]
  const peakPt = pts[peakIdx]
  const area = first && last
    ? `${line} L ${last.x.toFixed(1)} ${baseY.toFixed(1)} L ${first.x.toFixed(1)} ${baseY.toFixed(1)} Z`
    : ''

  return (
    <svg className="usage-ctx-spark" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.18" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      <line x1={padX} y1={baseY} x2={w - padX} y2={baseY} stroke="var(--my-border-subtle)" strokeWidth="1" />
      {area && (
        <path
          d={area}
          fill={`url(#${gradientId})`}
          className="usage-spark-area"
          style={{ animationDelay: `${delayMs + 140}ms` }}
        />
      )}
      <path
        d={line}
        pathLength={100}
        fill="none"
        stroke={stroke}
        strokeWidth="1.65"
        strokeLinejoin="round"
        strokeLinecap="round"
        className="usage-spark-line"
        style={{ animationDelay: `${delayMs}ms` }}
      />
      {peakPt && (
        <circle
          cx={peakPt.x}
          cy={peakPt.y}
          r={extremePeak ? '2.7' : '2.1'}
          fill={extremePeak ? 'var(--my-meter-caution)' : stroke}
          className="usage-spark-dot"
          style={{ animationDelay: `${delayMs + 280}ms` }}
        />
      )}
    </svg>
  )
}

function AgentHealthCard({ agent }: { readonly agent: UsageAgentContextHealth }): JSX.Element {
  const diagnosis = buildPlainDiagnosis(agent)
  const primaryModel = agent.topModels[0] ?? null
  const extraModelsCount = Math.max(0, agent.topModels.length - 1)

  const dimensions = [
    { label: '缓存复用', score: agent.cacheScore, max: 35 },
    { label: '起步开销', score: agent.startupScore, max: 25 },
    { label: '增长平稳', score: agent.growthScore, max: 20 },
    { label: '对话聚焦', score: agent.focusScore, max: 20 },
  ]

  const denom = agent.tokens.totalTokens
  const tokenSegs = [
    { key: 'cached', label: '缓存读取', value: agent.tokens.cachedInputTokens, share: denom > 0 ? (agent.tokens.cachedInputTokens / denom) * 100 : 0 },
    { key: 'uncached', label: '新输入', value: agent.tokens.uncachedInputTokens, share: denom > 0 ? (agent.tokens.uncachedInputTokens / denom) * 100 : 0 },
    { key: 'cacheWrite', label: '缓存写入', value: agent.tokens.cacheWriteTokens, share: denom > 0 ? (agent.tokens.cacheWriteTokens / denom) * 100 : 0 },
    { key: 'output', label: '输出', value: agent.tokens.outputTokens, share: denom > 0 ? (agent.tokens.outputTokens / denom) * 100 : 0 },
  ].filter((s) => s.value > 0)

  return (
    <article className="usage-ctx-card">
      {/* 层级 1：身份 + 评分环 */}
      <header className="usage-ctx-card-head">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="usage-icon-tile">
            <ToolBrandIcon brand={agent.brand} size={18} />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <h3 className="text-my-sm font-medium text-my-primary truncate">{agent.label}</h3>
            <span className="text-my-2xs text-my-tertiary tabular-nums">
              {agent.sessions} 个会话 · {formatRequestCount(agent.events)} 次请求
            </span>
          </div>
        </div>
        <ScoreRing score={agent.score} grade={agent.grade} />
      </header>

      {/* 层级 2：3 枚核心大数字 */}
      <div className="usage-ctx-hero-row">
        <div className="usage-ctx-hero-stat">
          <span className="usage-ctx-hero-label">缓存命中</span>
          <span className="usage-ctx-hero-val" data-good={agent.cacheHitRate >= 80 ? 'true' : undefined}>
            {formatPercent(agent.cacheHitRate)}
          </span>
        </div>
        <div className="usage-ctx-hero-stat">
          <span className="usage-ctx-hero-label">常规输入</span>
          <span className="usage-ctx-hero-val">{formatCompactTokens(agent.medianStepInput)}</span>
        </div>
        <div className="usage-ctx-hero-stat">
          <span className="usage-ctx-hero-label">最高峰值</span>
          <span className="usage-ctx-hero-val">{formatCompactTokens(agent.maxStepInput)}</span>
        </div>
      </div>

      {/* 层级 3：加厚 7px 工整 4 维进度条（同源靛紫阶 + 仅短板亮琥珀，进场级联舒展） */}
      <div className="usage-ctx-dim-grid" aria-label="四项健康维度评分">
        {dimensions.map((dim, idx) => {
          const pct = Math.round((dim.score / dim.max) * 100)
          const dimTone = pct >= 75 ? 'strong' : pct >= 50 ? 'mid' : 'warn'
          return (
            <div key={dim.label} className="usage-ctx-dim-item">
              <div className="usage-ctx-dim-head">
                <span className="usage-ctx-dim-label">{dim.label}</span>
                <span className="usage-ctx-dim-val">{dim.score}/{dim.max}</span>
              </div>
              <div className="usage-ctx-dim-track" aria-hidden="true">
                <span
                  className="usage-ctx-dim-fill usage-bar-grow-x"
                  data-tone={dimTone}
                  style={{ width: `${pct}%`, animationDelay: `${idx * 45}ms` }}
                />
              </div>
            </div>
          )
        })}
      </div>

      {/* 层级 4：加厚 8px 同源 Token 构成条（靛紫=缓存读取 / 清蓝=新输入 / 岩灰=写入 / 琥珀=输出） */}
      {tokenSegs.length > 0 && (
        <div className="usage-ctx-comp-wrap">
          <div className="usage-ctx-comp-track usage-bar-grow-x" role="img" aria-label="Token 构成比例" style={{ animationDelay: '180ms' }}>
            {tokenSegs.map((seg) => (
              <span
                key={seg.key}
                className="usage-ctx-comp-seg"
                data-kind={seg.key}
                style={{ flexGrow: Math.max(0.8, seg.share), flexBasis: 0 }}
              />
            ))}
          </div>
          <div className="usage-ctx-comp-legend">
            {tokenSegs.map((seg) => (
              <span key={seg.key} className="inline-flex items-center gap-1">
                <span className="usage-ctx-comp-dot" data-kind={seg.key} aria-hidden="true" />
                <span>{seg.label}</span>
                <span className="text-my-secondary">{formatPercent(seg.share)}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 层级 5：无框柔底一句话诊断 */}
      <p className="usage-ctx-diagnosis" data-tone={diagnosis.tone}>
        <span className="usage-ctx-diagnosis-dot" aria-hidden="true" />
        <span>{diagnosis.text}</span>
      </p>

      <footer className="usage-ctx-foot">
        <span className="usage-ctx-foot-metrics">
          起步 {formatCompactTokens(agent.medianInitialInput)}
          {agent.avgGrowthPerTurn > 0 ? ` · 每轮 +${formatCompactTokens(agent.avgGrowthPerTurn)}` : ''}
          {' · '}
          均长 {agent.avgTurnsPerSession} 轮
        </span>
        {primaryModel && (
          <Tooltip label={agent.topModels.join('、')} wrap>
            <span className="usage-ctx-foot-model font-mono truncate">
              {primaryModel}
              {extraModelsCount > 0 ? ` +${extraModelsCount}` : ''}
            </span>
          </Tooltip>
        )}
      </footer>
    </article>
  )
}

export function UsageContextHealthView({ summary }: UsageContextHealthViewProps): JSX.Element {
  const uid = useId().replace(/:/g, '')
  const [agentFilter, setAgentFilter] = useState<string>('all')

  const agents = summary?.agents ?? []
  const sessions = summary?.sessions ?? []

  const filteredSessions = useMemo(() => {
    if (agentFilter === 'all') return sessions
    return sessions.filter((s) => s.providerId === agentFilter)
  }, [agentFilter, sessions])

  if (agents.length === 0) {
    return (
      <div className="usage-card">
        <div className="usage-card-body">
          <EmptyState
            size="compact"
            title="当前时间范围内暂无上下文分析数据"
            description="切换到更长时间范围（如 7 天或 30 天）以查看各智能体的缓存复用与会话增长情况。"
          />
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <section className="usage-ctx-agent-grid" aria-label="各智能体上下文效率">
        {agents.map((agent) => (
          <AgentHealthCard key={agent.providerId} agent={agent} />
        ))}
      </section>

      <section className="usage-card" aria-label="高消耗会话">
        <div className="usage-card-header">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="usage-card-title shrink-0">高消耗会话</h2>
            <span className="text-my-2xs text-my-tertiary truncate">
              按峰值排序 · 曲线展示会话内输入变化
            </span>
          </div>
          {agents.length > 1 && (
            <Segmented value={agentFilter} size="sm" ariaLabel="按智能体筛选会话">
              <button
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={agentFilter === 'all'}
                onClick={() => setAgentFilter('all')}
              >
                全部
              </button>
              {agents.map((a) => (
                <button
                  key={a.providerId}
                  type="button"
                  className="my-segment my-segment-label"
                  aria-pressed={agentFilter === a.providerId}
                  onClick={() => setAgentFilter(a.providerId)}
                >
                  {a.label}
                </button>
              ))}
            </Segmented>
          )}
        </div>

        {/* 固定 6 列对齐表头与数据行，彻底杜绝数字与曲线左右错位 */}
        <div className="usage-ctx-sessions" role="list">
          <div className="usage-ctx-session-head" aria-hidden="true">
            <span>会话与模型</span>
            <span className="is-center">输入趋势</span>
            <span className="is-num">最高峰值</span>
            <span className="is-num">轮次与压缩</span>
            <span className="is-num">消耗</span>
            <span className="is-num">活跃</span>
          </div>
          {filteredSessions.map((sess: UsageSessionContextTrace, idx: number) => {
            const extremePeak = sess.peakInputTokens >= 450_000
            return (
              <div key={`${sess.providerId}:${sess.sessionId}`} role="listitem" className="usage-ctx-session-row">
                <div className="usage-ctx-session-id">
                  <span className="usage-icon-tile usage-icon-tile-sm">
                    <ToolBrandIcon brand={sess.brand} size={14} />
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <Tooltip label={`会话 ID：${sess.sessionId}`}>
                      <span className="my-item-title truncate font-mono">{sess.shortId}</span>
                    </Tooltip>
                    <span className="text-my-2xs text-my-tertiary truncate font-mono">{sess.primaryModel}</span>
                  </div>
                </div>

                <div className="usage-ctx-session-curve">
                  <Tooltip label={`最高输入 ${formatCompactTokens(sess.peakInputTokens)} · 缓存命中 ${formatPercent(sess.cacheHitRate)}`}>
                    <div>
                      <SessionCurve
                        curve={sess.curve}
                        extremePeak={extremePeak}
                        gradientId={`${uid}-sp-${idx}`}
                        delayMs={Math.min(idx * 35, 220)}
                      />
                    </div>
                  </Tooltip>
                </div>

                <span className="usage-ctx-col-num usage-ctx-peak" data-heavy={extremePeak ? 'true' : undefined}>
                  {formatCompactTokens(sess.peakInputTokens)}
                </span>

                <span className="usage-ctx-col-num text-my-xs text-my-secondary">
                  {formatRequestCount(sess.events)} 轮
                  {sess.compactionCount > 0 ? ` · 压 ${sess.compactionCount}` : ''}
                </span>

                <span className="usage-ctx-col-num text-my-xs font-medium text-my-primary">
                  {sess.costUsd !== null ? formatUsd(sess.costUsd) : formatCompactTokens(sess.totalTokens)}
                </span>

                <span className="usage-ctx-col-num text-my-2xs text-my-tertiary">
                  {formatRelativeTime(sess.lastActivityAt)}
                </span>
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}
