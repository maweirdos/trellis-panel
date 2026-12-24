import { clsx } from 'clsx'
import { ArrowUpCircle, Check, Clock, EyeOff, RefreshCw, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import {
  AGENT_UPDATE_SNOOZE_PRESETS,
  checkForAgentUpdates,
  cycleSelectedUpdateCandidate,
  dismissAgentUpdate,
  dismissAgentUpdateTask,
  pauseAgentUpdateAutoDismiss,
  requestFocusRuntimeInConsole,
  retryAgentUpdate,
  setAgentUpdatePopoverOpen,
  snoozeAgentUpdate,
  startAgentUpdate,
  useAgentUpdateCenter,
  type AgentUpdateCandidate,
  type AgentUpdateTaskEntry
} from '@/acp/useAgentUpdateCenter'
import { hasIpc } from '@/api'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { MOTION_PAGE_MS, prefersReducedMotion, usePresence } from '@/my/motion'
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem } from '@/my/ui'
import { useApp } from '@/store'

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

function formatFailureSummary(task: AgentUpdateTaskEntry): string {
  const raw = task.error ?? task.phaseLabel
  if (task.outcome === 'unknown') return '更新状态待核对'
  if (/ETIMEDOUT|超时|timed? ?out/i.test(raw)) return '网络连接超时'
  if (/ECONN|ENOTFOUND|network|fetch failed/i.test(raw)) return '网络连接失败'
  if (/EACCES|EPERM|权限/i.test(raw)) return '安装目录权限受限'
  if (/EBUSY|占用/i.test(raw)) return '程序正在运行被占用'
  if (/不属于所选 npm|全局安装目录/i.test(raw)) return '非 npm 全局安装'
  const firstSentence = raw.split(/[；;。\n：:]/)[0]?.trim()
  return firstSentence && firstSentence.length <= 18 ? firstSentence : '点击查看失败详情'
}

function formatVersionTransition(currentVersion?: string, targetVersion?: string): string {
  if (currentVersion && targetVersion && currentVersion !== targetVersion) {
    return `${currentVersion} → ${targetVersion}`
  }
  return targetVersion ?? currentVersion ?? '发现可用更新'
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
      : formatFailureSummary(task)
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

interface UpdateCandidateCardProps {
  candidate: AgentUpdateCandidate
  index?: number
  total?: number
  onCycle?: () => void
  onOpenRuntime: (runtimeId: string) => void
}

function UpdateCandidateCard({
  candidate,
  index = 0,
  total = 1,
  onCycle,
  onOpenRuntime
}: UpdateCandidateCardProps): JSX.Element {
  const versionLine = formatVersionTransition(candidate.currentVersion, candidate.latestVersion)
  const heading = candidate.currentVersion && candidate.currentVersion !== candidate.latestVersion
    ? `${candidate.name} 更新`
    : `${candidate.name} ${candidate.latestVersion}`
  const detailTitle = candidate.canAutoUpdate
    ? `${heading}（${versionLine}），点击查看详情`
    : `${heading}（${candidate.blockedReason ?? '请前往 Runtime 中心查看更新方式'}）`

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
          title={detailTitle}
          onClick={() => onOpenRuntime(candidate.runtimeId)}
        >
          <span className="my-runtime-update-icon" aria-hidden="true">
            <ToolBrandIcon brand={candidate.brand} size={20} />
          </span>
          <span className="my-runtime-update-copy">
            <span className="my-runtime-update-title-row">
              <span className="my-runtime-update-title">{heading}</span>
            </span>
            <span className="my-runtime-update-subtitle">{versionLine}</span>
          </span>
        </button>

        <div className="my-runtime-update-actions">
          {total > 1 && onCycle && (
            <button
              type="button"
              className="my-runtime-update-pager"
              title={`切换下一个可更新 Agent（${index + 1}/${total}）`}
              aria-label={`切换可更新 Agent，当前第 ${index + 1} 项，共 ${total} 项`}
              onClick={onCycle}
            >
              {index + 1}/{total}
            </button>
          )}
          {candidate.canAutoUpdate ? (
            <button
              type="button"
              className="my-runtime-update-cta"
              onClick={() => void startAgentUpdate(candidate)}
            >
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

      <Dropdown
        placement="top"
        align="right"
        gap={6}
        width={184}
        className="my-runtime-update-dismiss-anchor"
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="my-runtime-update-dismiss is-nested"
            aria-label={`关闭或暂缓 ${candidate.name} ${candidate.latestVersion} 更新提示`}
            aria-haspopup="menu"
            aria-expanded={open}
            title="暂缓或跳过更新提醒"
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
                  snoozeAgentUpdate(candidate.targetId, preset.durationMs)
                }}
              >
                {preset.label}
              </DropdownItem>
            ))}
            <DropdownDivider />
            <DropdownItem
              icon={<EyeOff size={13} aria-hidden="true" />}
              onClick={() => {
                close()
                dismissAgentUpdate(candidate)
              }}
            >
              跳过 {candidate.latestVersion}
            </DropdownItem>
          </>
        )}
      </Dropdown>
    </div>
  )
}

type DockEntry =
  | { kind: 'task'; task: AgentUpdateTaskEntry }
  | { kind: 'candidate'; candidate: AgentUpdateCandidate; index: number; total: number }

/** 嵌入全站二级侧栏底部的轻量 Agent 更新停靠区：无更新时返回 null，退场时平滑收拢槽位。 */
export function RuntimeUpdateDock({ className }: { className?: string } = {}): JSX.Element | null {
  const { activeTasks, visibleCandidates, selectedIndex } = useAgentUpdateCenter()

  const handleOpenRuntime = useCallback((runtimeId: string) => {
    requestFocusRuntimeInConsole(runtimeId)
    if (useApp.getState().page !== 'machines') {
      useApp.getState().setPage('machines')
    }
  }, [])

  const primaryTask = activeTasks[0]
  const candidate = !primaryTask ? (visibleCandidates[selectedIndex] ?? visibleCandidates[0]) : undefined
  const activeEntry: DockEntry | null = !hasIpc
    ? null
    : primaryTask
      ? { kind: 'task', task: primaryTask }
      : candidate
        ? { kind: 'candidate', candidate, index: selectedIndex, total: visibleCandidates.length }
        : null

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
            <UpdateTaskCard key={entry.task.targetId} task={entry.task} onOpenRuntime={handleOpenRuntime} />
          ) : (
            <UpdateCandidateCard
              candidate={entry.candidate}
              index={entry.index}
              total={entry.total}
              onCycle={cycleSelectedUpdateCandidate}
              onOpenRuntime={handleOpenRuntime}
            />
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

/** 二级侧栏折叠时的优雅退化入口：一级图标栏带微角标按钮 + 左下角贴边浮卡。 */
export function RuntimeUpdateRailButton({ active }: RuntimeUpdateRailButtonProps): JSX.Element | null {
  const { activeTasks, visibleCandidates, checking, popoverOpen } = useAgentUpdateCenter()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<{ left: number; bottom: number } | null>(null)

  const runningCount = activeTasks.filter((task) => task.state === 'running').length
  const totalCount = activeTasks.length + visibleCandidates.length
  const visible = hasIpc && active && totalCount > 0

  const closePopover = useCallback(() => {
    setAgentUpdatePopoverOpen(false)
  }, [])

  const handleOpenRuntime = useCallback((runtimeId: string) => {
    setAgentUpdatePopoverOpen(false)
    requestFocusRuntimeInConsole(runtimeId)
    if (useApp.getState().page !== 'machines') {
      useApp.getState().setPage('machines')
    }
  }, [])

  useEffect(() => {
    if (!visible && popoverOpen) {
      setAgentUpdatePopoverOpen(false)
    }
  }, [visible, popoverOpen])

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current
    if (!trigger) return
    const rect = trigger.getBoundingClientRect()
    setCoords({
      left: Math.round(rect.right + 10),
      bottom: Math.max(12, Math.round(window.innerHeight - rect.bottom))
    })
  }, [])

  useLayoutEffect(() => {
    if (!visible || !popoverOpen) return
    updateCoords()
    window.addEventListener('resize', updateCoords)
    window.addEventListener('scroll', updateCoords, true)
    return () => {
      window.removeEventListener('resize', updateCoords)
      window.removeEventListener('scroll', updateCoords, true)
    }
  }, [visible, popoverOpen, updateCoords])

  useEffect(() => {
    if (!visible || !popoverOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      if (target instanceof Element && target.closest('.my-menu')) return
      closePopover()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closePopover()
        triggerRef.current?.focus()
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [visible, popoverOpen, closePopover])

  if (!visible) return null

  const label = runningCount > 0
    ? `正在更新 ${runningCount} 个 Agent`
    : `${visibleCandidates.length} 个 Agent 可更新`
  const portalRoot = triggerRef.current?.closest('.my-root') ?? document.querySelector('.my-root')

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={popoverOpen}
        data-running={runningCount > 0 ? 'true' : undefined}
        onClick={() => setAgentUpdatePopoverOpen(!popoverOpen)}
        className={clsx(
          'my-module-button my-nav-item my-runtime-update-rail-trigger relative grid shrink-0 place-items-center',
          popoverOpen && 'is-selected'
        )}
      >
        <ArrowUpCircle className="my-module-icon" aria-hidden="true" />
        {runningCount > 0 ? (
          <span className="my-runtime-update-rail-dot" aria-hidden="true" />
        ) : (
          <span className="my-module-badge" data-tone="info" aria-hidden="true">
            {totalCount > 9 ? '9+' : totalCount}
          </span>
        )}
      </button>

      {popoverOpen && coords && portalRoot && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Agent 更新"
          className="my-runtime-update-popover"
          style={{ left: coords.left, bottom: coords.bottom }}
        >
          <div className="my-runtime-update-popover-head">
            <span className="my-runtime-update-popover-title">Agent 更新</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="my-runtime-update-icon-btn"
                aria-label="重新检查 Agent 更新"
                title="重新检查更新"
                disabled={checking}
                onClick={() => void checkForAgentUpdates(true)}
              >
                <RefreshCw size={12} className={clsx(checking && 'motion-safe:animate-spin')} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="my-runtime-update-icon-btn"
                aria-label="收起 Agent 更新面板"
                title="收起"
                onClick={closePopover}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="my-runtime-update-popover-list">
            {activeTasks.map((task) => (
              <UpdateTaskCard key={task.targetId} task={task} onOpenRuntime={handleOpenRuntime} />
            ))}
            {visibleCandidates.map((candidate) => (
              <UpdateCandidateCard
                key={candidate.targetId}
                candidate={candidate}
                onOpenRuntime={handleOpenRuntime}
              />
            ))}
          </div>
        </div>,
        portalRoot
      )}
    </>
  )
}
