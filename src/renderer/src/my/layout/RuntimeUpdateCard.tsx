import { clsx } from 'clsx'
import { ArrowUpCircle, Check, Clock, EyeOff, LoaderCircle, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  AGENT_UPDATE_SNOOZE_PRESETS,
  cancelQueuedAgentUpdate,
  checkForAgentUpdates,
  dismissAgentUpdate,
  dismissAgentUpdateTask,
  pauseAgentUpdateAutoDismiss,
  requestFocusRuntimeInConsole,
  retryAgentUpdate,
  snoozeAgentUpdate,
  startAgentUpdate,
  useAgentUpdateCenter,
  type AgentUpdateCandidate,
  type AgentUpdateCenterSnapshot,
  type AgentUpdateTaskEntry
} from '@/acp/useAgentUpdateCenter'
import { hasIpc } from '@/api'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { MOTION_PAGE_MS, MOTION_POP_EXIT_MS, prefersReducedMotion, usePresence } from '@/my/motion'
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem, useGlideHighlight } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionActive } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'

interface RgbColor {
  r: number
  g: number
  b: number
}

function parseHexColor(raw: string): RgbColor | null {
  const value = raw.trim()
  const hex = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const digits = hex[1]
    if (digits.length === 3) {
      return {
        r: parseInt(digits[0] + digits[0], 16),
        g: parseInt(digits[1] + digits[1], 16),
        b: parseInt(digits[2] + digits[2], 16),
      }
    }
    return {
      r: parseInt(digits.slice(0, 2), 16),
      g: parseInt(digits.slice(2, 4), 16),
      b: parseInt(digits.slice(4, 6), 16),
    }
  }
  const rgb = value.match(/^rgba?\(\s*(\d+)\s*[,\s]\s*(\d+)\s*[,\s]\s*(\d+)/i)
  if (rgb) {
    return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]) }
  }
  return null
}

function readWavePalette(canvas: HTMLCanvasElement): {
  base: RgbColor
  lip: RgbColor
  isLight: boolean
} {
  const host = canvas.closest('.my-root') ?? document.documentElement
  const theme = host.getAttribute('data-my-theme') ?? 'light'
  const styles = getComputedStyle(host)
  const base = parseHexColor(styles.getPropertyValue('--my-bg-info-primary')) ?? { r: 64, g: 146, b: 224 }
  const lip = parseHexColor(styles.getPropertyValue('--my-txt-info-primary')) ?? base
  return { base, lip, isLight: theme === 'light' }
}

function rgba(color: RgbColor, alpha: number): string {
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${alpha.toFixed(3)})`
}

/** 垂直中线有机柔光波涛（零斜面、零死白描边；ratio=1 时自动淹没至右边界之外 100% 填满整卡）。 */
function OceanWaveCanvas({
  fillRatio,
  state
}: {
  fillRatio: number
  state: 'running' | 'succeeded'
}): JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const targetRatioRef = useRef(fillRatio)
  const displayRatioRef = useRef(state === 'succeeded' ? 1 : Math.max(0.1, fillRatio))
  const stateRef = useRef(state)
  const [fading, setFading] = useState(false)
  const reduced = prefersReducedMotion()

  targetRatioRef.current = state === 'succeeded' ? 1 : fillRatio
  stateRef.current = state

  useEffect(() => {
    if (state !== 'succeeded') {
      setFading(false)
      return
    }
    if (!reduced) return
    const timer = window.setTimeout(() => setFading(true), 240)
    return () => window.clearTimeout(timer)
  }, [state, reduced])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let rafId = 0
    let disposed = false
    let lastTs = performance.now()
    let fullReachedAt: number | null = stateRef.current === 'succeeded' && displayRatioRef.current >= 0.996
      ? lastTs
      : null
    let fadeTriggered = false
    let palette = readWavePalette(canvas)
    let lastThemeCheck = lastTs

    const drawFrame = (now: number): void => {
      if (disposed) return
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000))
      lastTs = now

      if (now - lastThemeCheck > 400) {
        palette = readWavePalette(canvas)
        lastThemeCheck = now
      }

      const target = Math.max(0.08, Math.min(1, targetRatioRef.current))
      const lerpSpeed = stateRef.current === 'succeeded' ? 12 : 6.5
      if (reduced) {
        displayRatioRef.current = target
      } else {
        displayRatioRef.current += (target - displayRatioRef.current) * Math.min(1, dt * lerpSpeed)
        if (Math.abs(target - displayRatioRef.current) < 0.002) displayRatioRef.current = target
      }

      if (stateRef.current === 'succeeded') {
        if (displayRatioRef.current >= 0.996 && fullReachedAt === null) {
          fullReachedAt = now
        }
        if (!reduced && !fadeTriggered && fullReachedAt !== null && now - fullReachedAt >= 220) {
          fadeTriggered = true
          setFading(true)
        }
      } else {
        fullReachedAt = null
        fadeTriggered = false
      }

      const rect = canvas.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        const pw = Math.round(rect.width * dpr)
        const ph = Math.round(rect.height * dpr)
        if (canvas.width !== pw || canvas.height !== ph) {
          canvas.width = pw
          canvas.height = ph
        }
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.save()
          ctx.scale(dpr, dpr)
          const W = rect.width
          const H = rect.height
          ctx.clearRect(0, 0, W, H)

          const ratio = displayRatioRef.current
          const t = reduced ? 0.6 : now / 1000
          const mainAmp = 3.6
          const backAmp = 3.1
          const backOffset = 3.2
          const overscan = mainAmp + backOffset + 8
          // 当 ratio 接近 1（满格）时把波浪中线平滑推进到 W + overscan，确保波谷彻底越过卡片右边缘 100% 填满
          const fullBlend = Math.max(0, Math.min(1, (ratio - 0.92) / 0.08))
          const baseX = W * ratio + fullBlend * overscan
          const edgeAmpScale = 1 - fullBlend * 0.85
          const effMainAmp = mainAmp * edgeAmpScale
          const effBackAmp = backAmp * edgeAmpScale

          const { base, lip, isLight } = palette
          const steps = 40

          const buildPoints = (centerX: number, amp: number, cycles: number, phase: number, altPhase: number): Array<[number, number]> => {
            const pts: Array<[number, number]> = []
            for (let i = 0; i <= steps; i++) {
              const ny = i / steps
              const y = ny * H
              const w1 = Math.sin(ny * Math.PI * 2 * cycles - phase) * (amp * 0.72)
              const w2 = Math.sin(ny * Math.PI * 2 * (cycles * 0.62) + altPhase) * (amp * 0.36)
              pts.push([centerX + w1 + w2, y])
            }
            return pts
          }

          const traceFill = (pts: ReadonlyArray<[number, number]>): void => {
            ctx.beginPath()
            ctx.moveTo(0, 0)
            for (const [x, y] of pts) ctx.lineTo(x, y)
            ctx.lineTo(0, H)
            ctx.closePath()
          }

          // 层 1：半透明柔雾远浪
          const backPts = buildPoints(
            baseX + backOffset * (1 - fullBlend * 0.5),
            effBackAmp,
            0.88,
            t * 1.05 + 2.2,
            t * 0.65 + 0.9
          )
          traceFill(backPts)
          const backGrad = ctx.createLinearGradient(0, 0, Math.max(24, baseX + backOffset + effBackAmp + 4), 0)
          backGrad.addColorStop(0, rgba(base, isLight ? 0.015 : 0.04))
          backGrad.addColorStop(1, rgba(base, isLight ? 0.062 : 0.13))
          ctx.fillStyle = backGrad
          ctx.fill()

          // 层 2：通透主浪体（100% 垂直中线推进）
          const mainPts = buildPoints(baseX, effMainAmp, 1.0, t * 1.55, t * 0.85 + 1.4)
          traceFill(mainPts)
          const mainGrad = ctx.createLinearGradient(0, 0, Math.max(24, baseX + effMainAmp + 4), 0)
          mainGrad.addColorStop(0, rgba(base, isLight ? 0.032 : 0.15))
          mainGrad.addColorStop(0.68, rgba(base, isLight ? 0.072 : 0.23))
          mainGrad.addColorStop(1, rgba(base, isLight ? 0.125 : 0.32))
          ctx.fillStyle = mainGrad
          ctx.fill()

          // 层 3：前缘内侧 16px 极柔水光渐亮（零死白硬描边，满格后自然淡隐）
          if (fullBlend < 0.98) {
            ctx.save()
            traceFill(mainPts)
            ctx.clip()
            ctx.globalAlpha = 1 - fullBlend
            const lipGrad = ctx.createLinearGradient(Math.max(0, baseX - 18), 0, baseX + effMainAmp + 2, 0)
            lipGrad.addColorStop(0, rgba(lip, 0))
            lipGrad.addColorStop(1, rgba(lip, isLight ? 0.11 : 0.18))
            ctx.fillStyle = lipGrad
            ctx.fillRect(Math.max(0, baseX - 20), 0, effMainAmp + 26, H)
            ctx.restore()
          }

          ctx.restore()
        }
      }

      // 满格填满并淡出结束后主动停帧，零后台 GPU/CPU 占用
      const fadeDone = fullReachedAt !== null && now - fullReachedAt > 820
      if (!reduced && !fadeDone) {
        rafId = window.requestAnimationFrame(drawFrame)
      }
    }

    drawFrame(performance.now())
    return () => {
      disposed = true
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [reduced, reduced ? fillRatio : 0, state === 'running' ? 'running' : 'done'])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={clsx('my-runtime-update-wave-canvas', fading && 'is-fading')}
    />
  )
}

function formatRunningSubtitle(task: AgentUpdateTaskEntry): string {
  if (task.phase === 'installing' && task.commandSummary) return task.commandSummary
  if (task.commandSummary && (task.phase === 'verifying' || task.phase === 'refreshing')) {
    return task.phaseLabel
  }
  return task.commandSummary ?? task.detail ?? task.phaseLabel
}

function formatFailureSummary(task: AgentUpdateTaskEntry): string | null {
  const raw = task.error ?? task.phaseLabel
  if (task.outcome === 'unknown') return '更新状态待核对'
  if (/ETIMEDOUT|超时|timed? ?out/i.test(raw)) return '网络连接超时'
  if (/ECONN|ENOTFOUND|network|fetch failed/i.test(raw)) return '网络连接失败'
  if (/EACCES|EPERM|权限/i.test(raw)) return '安装目录权限受限'
  if (/EBUSY|占用/i.test(raw)) return '程序正在运行被占用'
  if (/不属于所选 npm|全局安装目录/i.test(raw)) return '非 npm 全局安装'
  const firstSentence = raw.split(/[；;。\n：:]/)[0]?.trim()
  return firstSentence && firstSentence.length <= 18 ? firstSentence : null
}

function formatVersionTransition(currentVersion?: string, targetVersion?: string): string {
  if (currentVersion && targetVersion && currentVersion !== targetVersion) {
    return `${currentVersion} → ${targetVersion}`
  }
  return targetVersion ?? currentVersion ?? '发现可用更新'
}

/** 版本变化里只加深真正变动的那几段。 */
function VersionChange({ candidate }: { candidate: AgentUpdateCandidate }): JSX.Element {
  const { currentVersion, latestVersion } = candidate
  if (!currentVersion || currentVersion === latestVersion) return <>{latestVersion}</>
  let start = 0
  while (start < latestVersion.length && currentVersion[start] === latestVersion[start]) start += 1
  while (start > 0 && !/[.-]/.test(latestVersion[start - 1])) start -= 1
  return (
    <>
      {currentVersion} → {latestVersion.slice(0, start)}
      <em className="my-runtime-update-changed">{latestVersion.slice(start)}</em>
    </>
  )
}

interface UpdateTaskCardProps {
  task: AgentUpdateTaskEntry
  onOpenRuntime: (runtimeId: string) => void
}

function UpdateTaskCard({ task, onOpenRuntime }: UpdateTaskCardProps): JSX.Element {
  const isRunning = task.state === 'running'
  const isSucceeded = task.state === 'succeeded'
  const isFailed = task.state === 'failed'
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!isSucceeded) {
      pauseAgentUpdateAutoDismiss(task.targetId, false)
      return
    }
    pauseAgentUpdateAutoDismiss(task.targetId, hovered || focused)
    return () => {
      pauseAgentUpdateAutoDismiss(task.targetId, false)
    }
  }, [task.targetId, isSucceeded, hovered, focused])

  const subtitle = isRunning
    ? formatRunningSubtitle(task)
    : isSucceeded
      ? formatVersionTransition(task.currentVersion, task.targetVersion)
      : formatFailureSummary(task) ?? '点击查看失败详情'
  const title = isRunning
    ? `正在更新 ${task.name}`
    : isSucceeded
      ? `${task.name} 已更新`
      : `${task.name} 更新失败`
  const tooltipText = isRunning
    ? [task.phaseLabel, task.commandSummary, '点击前往 Runtime 中心查看实时日志'].filter(Boolean).join('\n')
    : isFailed
      ? [task.error ?? task.phaseLabel, '点击前往 Runtime 中心查看完整诊断'].filter(Boolean).join('\n')
      : `${title}（${subtitle}）`

  return (
    <div
      className="my-runtime-update-slot"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      <div
        className="my-runtime-update-card"
        data-state={task.state}
        role={isFailed ? 'alert' : 'status'}
        aria-live={isFailed ? 'assertive' : 'polite'}
        aria-label={`${title}，${subtitle}`}
      >
        {(isRunning || isSucceeded) && (
          <OceanWaveCanvas
            fillRatio={task.fillRatio}
            state={isSucceeded ? 'succeeded' : 'running'}
          />
        )}
        {isSucceeded && <span className="my-runtime-update-done-flash" aria-hidden="true" />}

        <button
          type="button"
          className="my-runtime-update-main"
          title={tooltipText}
          onClick={() => onOpenRuntime(task.consoleRuntimeId)}
        >
          <span className="my-runtime-update-icon" aria-hidden="true">
            <ToolBrandIcon brand={task.brand} size={20} />
            {isFailed && <span className="my-runtime-update-fail-dot" />}
          </span>
          <span className="my-runtime-update-copy">
            <span className="my-runtime-update-title-row">
              <span className="my-runtime-update-title">{title}</span>
            </span>
            <span className="my-runtime-update-subtitle">{subtitle}</span>
          </span>
        </button>

        {isSucceeded && (
          <div className="my-runtime-update-actions">
            <span className="my-runtime-update-status-mark" aria-hidden="true">
              <Check size={11} strokeWidth={2.6} />
            </span>
          </div>
        )}

        {isFailed && (
          <div className="my-runtime-update-actions">
            {task.outcome !== 'unknown' && (
              <button
                type="button"
                className="my-runtime-update-cta is-secondary"
                onClick={() => retryAgentUpdate(task)}
              >
                重试
              </button>
            )}
          </div>
        )}
      </div>

      {(isFailed || isSucceeded) && (
        <button
          type="button"
          className="my-runtime-update-dismiss"
          aria-label={`关闭 ${task.name} 更新提示`}
          title="关闭提示"
          onClick={() => dismissAgentUpdateTask(task.targetId)}
        >
          <X size={10} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}

interface SnoozeMenuProps {
  candidates: readonly AgentUpdateCandidate[]
  label: string
}

function SnoozeMenu({ candidates, label }: SnoozeMenuProps): JSX.Element {
  return (
    <Dropdown
      placement="top"
      align="right"
      gap={6}
      width={candidates.length > 1 ? 224 : 184}
      className="my-runtime-update-dismiss-anchor"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="my-runtime-update-dismiss is-nested"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          title="暂缓或跳过"
          onClick={toggle}
        >
          <X size={10} aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <>
          <DropdownHeader>暂缓提醒</DropdownHeader>
          {AGENT_UPDATE_SNOOZE_PRESETS.map((preset) => (
            <DropdownItem
              key={preset.id}
              icon={<Clock size={13} aria-hidden="true" />}
              onClick={() => {
                close()
                for (const candidate of candidates) snoozeAgentUpdate(candidate.targetId, preset.durationMs)
              }}
            >
              {preset.label}
            </DropdownItem>
          ))}
          <DropdownDivider />
          {candidates.map((candidate) => (
            <DropdownItem
              key={candidate.targetId}
              icon={<EyeOff size={13} aria-hidden="true" />}
              onClick={() => {
                close()
                dismissAgentUpdate(candidate)
              }}
            >
              {candidates.length > 1 ? `跳过 ${candidate.name} ${candidate.latestVersion}` : `跳过 ${candidate.latestVersion}`}
            </DropdownItem>
          ))}
        </>
      )}
    </Dropdown>
  )
}

interface UpdateCandidateCardProps {
  candidate: AgentUpdateCandidate
  onOpenRuntime: (runtimeId: string) => void
}

function UpdateCandidateCard({ candidate, onOpenRuntime }: UpdateCandidateCardProps): JSX.Element {
  const versionLine = formatVersionTransition(candidate.currentVersion, candidate.latestVersion)

  return (
    <div className="my-runtime-update-slot">
      <div
        className="my-runtime-update-card"
        data-state="available"
        role="region"
        aria-label={`${candidate.name} 有新版本 ${candidate.latestVersion}`}
      >
        <button
          type="button"
          className="my-runtime-update-main"
          title={candidate.blockedReason ?? `${candidate.name} ${versionLine}`}
          onClick={() => onOpenRuntime(candidate.runtimeId)}
        >
          <span className="my-runtime-update-icon" aria-hidden="true">
            <ToolBrandIcon brand={candidate.brand} size={20} />
          </span>
          <span className="my-runtime-update-copy">
            <span className="my-runtime-update-title-row">
              <span className="my-runtime-update-title">{candidate.name}</span>
            </span>
            <span className="my-runtime-update-subtitle"><VersionChange candidate={candidate} /></span>
          </span>
        </button>

        <div className="my-runtime-update-actions">
          {candidate.canAutoUpdate ? (
            <button type="button" className="my-runtime-update-cta" onClick={() => startAgentUpdate(candidate)}>
              更新
            </button>
          ) : (
            <button
              type="button"
              className="my-runtime-update-cta is-secondary"
              title={candidate.blockedReason}
              onClick={() => onOpenRuntime(candidate.runtimeId)}
            >
              查看
            </button>
          )}
        </div>
      </div>

      <SnoozeMenu candidates={[candidate]} label={`关闭或暂缓 ${candidate.name} 更新提示`} />
    </div>
  )
}

type UpdateItem = { targetId: string; runtimeId: string; name: string; brand: string } & (
  | { kind: 'task'; task: AgentUpdateTaskEntry }
  | { kind: 'queued'; candidate: AgentUpdateCandidate }
  | { kind: 'available'; candidate: AgentUpdateCandidate }
)

/** 按名称排序，条目在可更新、排队、更新中之间切换时原地变化，不换位置。 */
function collectUpdateItems({ activeTasks, queued, visibleCandidates }: AgentUpdateCenterSnapshot): UpdateItem[] {
  const fromCandidate = (kind: 'queued' | 'available') => (candidate: AgentUpdateCandidate): UpdateItem => ({
    kind,
    candidate,
    targetId: candidate.targetId,
    runtimeId: candidate.runtimeId,
    name: candidate.name,
    brand: candidate.brand
  })
  return [
    ...activeTasks.map((task): UpdateItem => ({
      kind: 'task',
      task,
      targetId: task.targetId,
      runtimeId: task.consoleRuntimeId,
      name: task.name,
      brand: task.brand
    })),
    ...queued.map(fromCandidate('queued')),
    ...visibleCandidates.map(fromCandidate('available'))
  ].sort((left, right) => left.name.localeCompare(right.name))
}

function updatableCandidates(items: readonly UpdateItem[]): AgentUpdateCandidate[] {
  return items.flatMap((item) => item.kind === 'available' && item.candidate.canAutoUpdate ? [item.candidate] : [])
}

type RowState = 'available' | 'blocked' | 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown'

function resolveRowState(item: UpdateItem): RowState {
  if (item.kind === 'available') return item.candidate.canAutoUpdate ? 'available' : 'blocked'
  if (item.kind === 'queued') return 'queued'
  if (item.task.state === 'failed' && item.task.outcome === 'unknown') return 'unknown'
  return item.task.state
}

function isRunningItem(item: UpdateItem): boolean {
  return item.kind === 'task' && item.task.state === 'running'
}

function isFailedItem(item: UpdateItem): boolean {
  return item.kind === 'task' && item.task.state === 'failed'
}

function retryableTasks(items: readonly UpdateItem[]): AgentUpdateTaskEntry[] {
  return items.flatMap((item) => item.kind === 'task' && item.task.state === 'failed' && item.task.outcome !== 'unknown' ? [item.task] : [])
}

function UpdateRowDetail({ item }: { item: UpdateItem }): JSX.Element {
  if (item.kind === 'queued') return <>排队中</>
  if (item.kind === 'available') return <VersionChange candidate={item.candidate} />
  if (item.task.state === 'running') return <>{item.task.phaseLabel}</>
  if (item.task.state === 'failed') return <>{formatFailureSummary(item.task) ?? '更新失败'}</>
  return <>{item.task.targetVersion ?? '已更新'}</>
}

interface UpdateRowActionProps {
  item: UpdateItem
  state: RowState
  onOpenRuntime: (runtimeId: string) => void
}

function UpdateRowAction({ item, state, onOpenRuntime }: UpdateRowActionProps): JSX.Element {
  if (state === 'running') {
    return <LoaderCircle size={16} className="my-runtime-update-spinner motion-safe:animate-spin" role="img" aria-label="正在更新" />
  }
  if (state === 'succeeded') {
    return <Check size={16} className="my-runtime-update-done" role="img" aria-label="已更新" />
  }
  if (item.kind === 'queued') {
    return (
      <button
        type="button"
        className="my-runtime-update-icon-btn"
        aria-label={`取消排队 ${item.name}`}
        title="取消排队"
        onClick={() => cancelQueuedAgentUpdate(item.targetId)}
      >
        <X size={12} aria-hidden="true" />
      </button>
    )
  }
  const label = state === 'available' ? '更新' : state === 'failed' ? '重试' : '查看'
  return (
    <button
      type="button"
      className="my-runtime-update-row-action"
      aria-label={`${label} ${item.name}`}
      onClick={() => {
        if (item.kind === 'available' && state === 'available') startAgentUpdate(item.candidate)
        else if (item.kind === 'task' && state === 'failed') retryAgentUpdate(item.task)
        else onOpenRuntime(item.runtimeId)
      }}
    >
      {label}
    </button>
  )
}

interface UpdateRowsProps {
  items: readonly UpdateItem[]
  onOpenRuntime: (runtimeId: string) => void
}

/** 每个工具一行、各带自己的操作；侧栏卡片浮层与图标栏浮层共用。 */
function UpdateRows({ items, onOpenRuntime }: UpdateRowsProps): JSX.Element {
  const listRef = useRef<HTMLDivElement | null>(null)
  const hoveredRef = useRef<HTMLDivElement | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const glide = useGlideHighlight(listRef, hoveredRef, hoveredId)
  const succeededIds = items
    .flatMap((item) => item.kind === 'task' && item.task.state === 'succeeded' ? [item.targetId] : [])
    .join('\n')

  // 列表展开期间不收走已完成项，避免下面的行滑到指针下被误点。
  useEffect(() => {
    if (!succeededIds) return
    const targetIds = succeededIds.split('\n')
    for (const targetId of targetIds) pauseAgentUpdateAutoDismiss(targetId, true)
    return () => {
      for (const targetId of targetIds) pauseAgentUpdateAutoDismiss(targetId, false)
    }
  }, [succeededIds])

  return (
    <div ref={listRef} className="my-runtime-update-rows my-scrollbar" onPointerLeave={() => setHoveredId(null)}>
      <div
        className="my-glide-pill"
        data-visible={glide.visible ? 'true' : undefined}
        data-instant={glide.instant ? 'true' : undefined}
        style={glide.style}
        aria-hidden="true"
      />
      {items.map((item) => {
        const state = resolveRowState(item)
        return (
          <div
            key={item.targetId}
            ref={item.targetId === hoveredId ? hoveredRef : undefined}
            className="my-runtime-update-row"
            data-state={state}
            onPointerEnter={() => setHoveredId(item.targetId)}
          >
            <button
              type="button"
              className="my-runtime-update-main"
              title={item.kind === 'task' ? (item.task.error ?? item.task.commandSummary) : item.candidate.blockedReason}
              onClick={() => onOpenRuntime(item.runtimeId)}
            >
              <span className="my-runtime-update-icon" aria-hidden="true">
                <ToolBrandIcon brand={item.brand} size={22} />
                {isFailedItem(item) && <span className="my-runtime-update-fail-dot" />}
              </span>
              <span className="my-runtime-update-copy">
                <span className="my-runtime-update-title">{item.name}</span>
                <span className="my-runtime-update-subtitle"><UpdateRowDetail item={item} /></span>
              </span>
            </button>
            <span key={state} className="my-phase-swap my-runtime-update-row-end">
              <UpdateRowAction item={item} state={state} onOpenRuntime={onOpenRuntime} />
            </span>
          </div>
        )
      })}
    </div>
  )
}

interface GroupSummary {
  title: string
  detail?: string
  failed?: boolean
}

function summarizeUpdates(items: readonly UpdateItem[], batch: AgentUpdateCenterSnapshot['batch']): GroupSummary {
  const running = items.find(isRunningItem)
  if (running) {
    return {
      title: batch && batch.total > 1 ? `正在更新 ${Math.min(batch.done + 1, batch.total)}/${batch.total}` : '正在更新',
      detail: running.name
    }
  }
  const failed = items.filter(isFailedItem).length
  const pending = items.filter((item) => item.kind !== 'task').length
  if (pending > 0) return { title: `${pending} 个更新`, detail: failed > 0 ? `${failed} 个失败` : undefined, failed: failed > 0 }
  if (failed > 0) return { title: `${failed} 个更新失败` }
  return { title: `${items.length} 个已更新` }
}

interface UpdateAllButtonProps {
  items: readonly UpdateItem[]
  batch: AgentUpdateCenterSnapshot['batch']
}

/** 整组唯一的主操作：更新中显示转圈，只剩失败项时变为重试。 */
function UpdateAllButton({ items, batch }: UpdateAllButtonProps): JSX.Element | null {
  if (batch !== null || items.some(isRunningItem)) {
    return (
      <span className="my-runtime-update-busy">
        <LoaderCircle size={16} className="my-runtime-update-spinner motion-safe:animate-spin" role="img" aria-label="正在更新" />
      </span>
    )
  }
  const updatable = updatableCandidates(items)
  if (updatable.length > 0) {
    return (
      <button type="button" className="my-runtime-update-cta" onClick={() => updatable.forEach(startAgentUpdate)}>
        {updatable.length > 1 ? '全部更新' : '更新'}
      </button>
    )
  }
  const retryable = retryableTasks(items)
  if (retryable.length === 0) return null
  return (
    <button type="button" className="my-runtime-update-cta" onClick={() => retryable.forEach(retryAgentUpdate)}>
      重试
    </button>
  )
}

function openRuntimeConsole(runtimeId: string): void {
  requestFocusRuntimeInConsole(runtimeId)
  if (useApp.getState().page !== 'machines') {
    useApp.getState().setPage('machines')
  }
}

const HOVER_OPEN_DELAY_MS = 90
const HOVER_CLOSE_DELAY_MS = 240
const PANEL_GAP = 10
const PANEL_WIDTH = 304
const PANEL_MAX_HEIGHT = 348
const VISIBLE_MARKS = 2

interface PanelPosition {
  left: number
  bottom: number
  maxHeight: number
}

interface UpdateGroupCardProps {
  items: readonly UpdateItem[]
  batch: AgentUpdateCenterSnapshot['batch']
}

/** 多个更新：一行汇总，指针移入即在侧旁展开逐项列表；点击与键盘同样可开。 */
function UpdateGroupCard({ items, batch }: UpdateGroupCardProps): JSX.Element {
  const interactive = useInteractionActive()
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<PanelPosition | null>(null)
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null)
  const activeOpen = open && interactive && items.length > 1
  const presence = usePresence(activeOpen, MOTION_POP_EXIT_MS)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const hoverTimerRef = useRef<number | null>(null)
  const keyboardRef = useRef(false)
  const layerId = useId()

  const settle = useCallback((next: boolean): void => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = null
    if (!next) keyboardRef.current = false
    setOpen(next)
  }, [])

  const scheduleHover = (event: ReactPointerEvent, next: boolean): void => {
    if (event.pointerType !== 'mouse' || (!next && keyboardRef.current)) return
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = window.setTimeout(() => settle(next), next ? HOVER_OPEN_DELAY_MS : HOVER_CLOSE_DELAY_MS)
  }

  const closeAndRestore = useCallback((): void => {
    if (panelRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true })
    settle(false)
  }, [settle])

  useEffect(() => () => {
    if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current)
  }, [])

  useEffect(() => {
    if (!interactive) settle(false)
  }, [interactive, settle])

  useEscLayer(activeOpen, { kind: 'modal', id: `runtime-updates-${layerId}`, onClose: closeAndRestore })

  useLayoutEffect(() => {
    if (!activeOpen) return
    const place = (): void => {
      const card = cardRef.current
      if (!card) return
      const rect = card.getBoundingClientRect()
      setPortalRoot(card.closest<HTMLElement>('.my-root'))
      setPosition({
        left: Math.max(8, Math.min(rect.right + PANEL_GAP, window.innerWidth - PANEL_WIDTH - 8)),
        bottom: window.innerHeight - rect.bottom,
        maxHeight: Math.min(PANEL_MAX_HEIGHT, rect.bottom - 8)
      })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [activeOpen])

  useEffect(() => {
    if (!activeOpen) return
    const dismissOutside = (event: Event): void => {
      const target = event.target as Node
      if (cardRef.current?.contains(target) || panelRef.current?.contains(target)) return
      settle(false)
    }
    window.addEventListener('pointerdown', dismissOutside, true)
    window.addEventListener('focusin', dismissOutside)
    return () => {
      window.removeEventListener('pointerdown', dismissOutside, true)
      window.removeEventListener('focusin', dismissOutside)
    }
  }, [activeOpen, settle])

  // 键盘打开后进入列表；操作按钮因状态变化被替换时，焦点留在列表内。
  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!activeOpen || !keyboardRef.current || !panel) return
    const focused = document.activeElement
    if (focused === triggerRef.current) panel.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    else if (!focused || focused === document.body) panel.focus({ preventScroll: true })
  })

  const handlePanelKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.key !== 'Tab') return
    const controls = [...(panelRef.current?.querySelectorAll<HTMLElement>('button') ?? [])]
    const edge = event.shiftKey ? controls[0] : controls.at(-1)
    if (document.activeElement !== edge) return
    event.preventDefault()
    closeAndRestore()
  }

  const summary = summarizeUpdates(items, batch)
  const busy = batch !== null || items.some(isRunningItem)
  const rank = (item: UpdateItem): number => isRunningItem(item) ? 0 : item.kind === 'queued' ? 1 : item.kind === 'available' ? 2 : isFailedItem(item) ? 3 : 4
  const unfinished = items.filter((item) => item.kind !== 'task' || item.task.state !== 'succeeded')
  const ordered = [...(unfinished.length > 0 ? unfinished : items)].sort((left, right) => rank(left) - rank(right))
  const marks = ordered.slice(0, VISIBLE_MARKS)
  const hiddenCount = busy ? 0 : ordered.length - marks.length
  const pending = items.flatMap((item) => item.kind === 'available' ? [item.candidate] : [])

  return (
    <div className="my-runtime-update-slot is-group">
      <div
        ref={cardRef}
        className="my-runtime-update-card"
        data-open={activeOpen || undefined}
        role="group"
        aria-label="Agent 更新"
        onPointerEnter={(event) => scheduleHover(event, true)}
        onPointerLeave={(event) => scheduleHover(event, false)}
      >
        <button
          ref={triggerRef}
          type="button"
          className="my-runtime-update-main"
          aria-haspopup="dialog"
          aria-expanded={activeOpen}
          aria-label={`${summary.title}：${items.map((item) => item.name).join('、')}`}
          onClick={(event) => {
            if (items.length === 1) {
              openRuntimeConsole(items[0].runtimeId)
              return
            }
            const fromKeyboard = event.detail === 0
            keyboardRef.current = fromKeyboard
            settle(fromKeyboard ? !activeOpen : true)
          }}
        >
          <span className="my-runtime-update-marks" aria-hidden="true">
            {marks.map((item) => (
              <span key={item.targetId} className="my-runtime-update-icon" data-waiting={(busy && !isRunningItem(item)) || undefined}>
                <ToolBrandIcon brand={item.brand} size={22} />
                {isFailedItem(item) && <span className="my-runtime-update-fail-dot" />}
              </span>
            ))}
            {hiddenCount > 0 && <span className="my-runtime-update-more">+{hiddenCount}</span>}
          </span>
          <span className="my-runtime-update-copy" role="status">
            <span key={`${summary.title}\n${summary.detail ?? ''}`} className="my-phase-swap my-runtime-update-summary">
              <span className="my-runtime-update-title">{summary.title}</span>
              {summary.detail && (
                <span className="my-runtime-update-subtitle" data-failed={summary.failed || undefined}>{summary.detail}</span>
              )}
            </span>
          </span>
        </button>
        <div className="my-runtime-update-actions">
          <UpdateAllButton items={items} batch={batch} />
        </div>
      </div>

      {!busy && pending.length > 0 && <SnoozeMenu candidates={pending} label="关闭或暂缓更新提示" />}
      {!busy && pending.length === 0 && (
        <button
          type="button"
          className="my-runtime-update-dismiss"
          aria-label="关闭更新提示"
          title="关闭提示"
          onClick={() => { for (const item of items) dismissAgentUpdateTask(item.targetId) }}
        >
          <X size={10} aria-hidden="true" />
        </button>
      )}

      {presence.mounted && position && portalRoot && createPortal(
        <div
          ref={panelRef}
          role="dialog"
          aria-label="Agent 更新"
          tabIndex={-1}
          className="my-menu my-pop my-runtime-update-panel no-drag"
          data-placement="right"
          data-align="right"
          data-state={presence.state}
          aria-hidden={presence.state === 'closing' || undefined}
          style={{ ...position, width: PANEL_WIDTH }}
          onPointerEnter={(event) => scheduleHover(event, true)}
          onPointerLeave={(event) => scheduleHover(event, false)}
          onKeyDown={handlePanelKeyDown}
        >
          <UpdateRows
            items={items}
            onOpenRuntime={(runtimeId) => {
              settle(false)
              openRuntimeConsole(runtimeId)
            }}
          />
        </div>,
        portalRoot
      )}
    </div>
  )
}

type DockEntry =
  | { kind: 'task'; task: AgentUpdateTaskEntry }
  | { kind: 'candidate'; candidate: AgentUpdateCandidate }
  | { kind: 'group'; items: readonly UpdateItem[]; batch: AgentUpdateCenterSnapshot['batch'] }

function resolveDockEntry(center: AgentUpdateCenterSnapshot): DockEntry | null {
  const items = collectUpdateItems(center)
  if (!hasIpc || items.length === 0) return null
  const [only] = items
  const inBatch = center.batch !== null && center.batch.total > 1
  if (items.length > 1 || inBatch || only.kind === 'queued') return { kind: 'group', items, batch: center.batch }
  return only.kind === 'task' ? { kind: 'task', task: only.task } : { kind: 'candidate', candidate: only.candidate }
}

/** 嵌入全站二级侧栏底部的轻量 Agent 更新停靠区：无更新时返回 null，退场时平滑收拢槽位。 */
export function RuntimeUpdateDock({ className }: { className?: string } = {}): JSX.Element | null {
  const activeEntry = resolveDockEntry(useAgentUpdateCenter())
  const presence = usePresence(activeEntry !== null, MOTION_PAGE_MS)
  const retainedRef = useRef<DockEntry | null>(null)
  if (activeEntry !== null) retainedRef.current = activeEntry
  const entry = activeEntry ?? retainedRef.current

  if (!presence.mounted || !entry) return null

  return (
    <div
      className={clsx('my-runtime-update-dock-slot', className)}
      data-state={presence.state}
      aria-hidden={presence.state === 'closing' || undefined}
    >
      <div className="my-runtime-update-dock-slot-inner">
        <div className="my-runtime-update-dock" data-state={presence.state}>
          {entry.kind === 'task' ? (
            <UpdateTaskCard key={entry.task.targetId} task={entry.task} onOpenRuntime={openRuntimeConsole} />
          ) : entry.kind === 'candidate' ? (
            <UpdateCandidateCard candidate={entry.candidate} onOpenRuntime={openRuntimeConsole} />
          ) : (
            <UpdateGroupCard items={entry.items} batch={entry.batch} />
          )}
        </div>
      </div>
    </div>
  )
}

interface RuntimeUpdateRailButtonProps {
  /** 仅当二级侧栏收起或当前页面无二级侧栏时，在一级窄图标栏展示快捷角标与浮卡。 */
  active: boolean
}

/** 二级侧栏折叠时的优雅退化入口：一级图标栏带微角标按钮，点开同一份更新列表。 */
export function RuntimeUpdateRailButton({ active }: RuntimeUpdateRailButtonProps): JSX.Element | null {
  const center = useAgentUpdateCenter()
  const items = collectUpdateItems(center)

  if (!hasIpc || !active || items.length === 0) return null

  const running = items.some(isRunningItem)
  const summary = summarizeUpdates(items, center.batch)

  return (
    <Dropdown
      placement="right"
      align="right"
      gap={PANEL_GAP}
      width={PANEL_WIDTH}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          aria-label={summary.title}
          title={summary.title}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-running={running ? 'true' : undefined}
          onClick={toggle}
          className={clsx(
            'my-module-button my-nav-item my-runtime-update-rail-trigger relative grid shrink-0 place-items-center',
            open && 'is-selected'
          )}
        >
          <ArrowUpCircle className="my-module-icon" aria-hidden="true" />
          {running ? (
            <span className="my-runtime-update-rail-dot" aria-hidden="true" />
          ) : (
            <span className="my-module-badge" data-tone="info" aria-hidden="true">
              {items.length > 9 ? '9+' : items.length}
            </span>
          )}
        </button>
      )}
    >
      {(close) => (
        <>
          <div className="my-runtime-update-panel-head">
            <span className="my-runtime-update-title">{summary.title}</span>
            <button
              type="button"
              className="my-runtime-update-icon-btn"
              aria-label="重新检查 Agent 更新"
              title="重新检查更新"
              disabled={center.checking}
              onClick={() => void checkForAgentUpdates(true)}
            >
              <RefreshCw size={12} className={clsx(center.checking && 'motion-safe:animate-spin')} aria-hidden="true" />
            </button>
            {items.length > 1 && <UpdateAllButton items={items} batch={center.batch} />}
          </div>
          <UpdateRows
            items={items}
            onOpenRuntime={(runtimeId) => {
              close()
              openRuntimeConsole(runtimeId)
            }}
          />
        </>
      )}
    </Dropdown>
  )
}
