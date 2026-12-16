import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleHelp,
  Compass,
  Play,
  Rocket,
  RotateCcw,
  Sparkles,
  Trophy,
  X
} from 'lucide-react'
import { useCrux } from '../../crux/store'
import { useApp } from '../../store'
import { useMy } from '../store'
import { Button, DisclosureGrid, Modal, Segmented } from '../ui'
import {
  GuideCelebrationBurst,
  GuideModuleScene,
  GuideMiniRing,
  GuideProgressRing
} from './GuideMotionScenes'
import {
  computeGuideXpSummary,
  GUIDE_MODULES,
  GUIDE_SHORTCUT_GROUPS,
  navigateToGuideTarget,
  readGuideContext,
  reconcileModuleProgress,
  resolveActiveGuideModule,
  useGuideStore
} from './index'
import { useGuideMilestones } from './milestones'
import type { GuideModuleId, GuideSceneId } from './types'

const MILESTONES_GROUP_ID = 'milestones'

type NextRecommendation =
  | {
      kind: 'milestone'
      id: string
      title: string
      points: number
      sceneId: 'milestones'
      stepIndex: number
      run: () => void
    }
  | {
      kind: 'step'
      moduleId: GuideModuleId
      stepId: string
      title: string
      points: number
      sceneId: GuideSceneId
      stepIndex: number
      run: () => void
    }

function getSceneTitle(sceneId: GuideSceneId): string {
  if (sceneId === 'milestones') return '起步里程碑'
  return GUIDE_MODULES.find((mod) => mod.sceneId === sceneId)?.title ?? '探索指引'
}

/**
 * V4 精修双栏探索枢纽弹窗（880px）：
 * - 始终透传 `open={centerOpen}` 给共享 `<Modal>`，确保退场动效完整运行
 * - 左侧成长主舞台（`bg-sidebar`）：SVG XP 进度环 + 彩蛋对话气泡 + 段位 + 单一主焦点「下一步」直达按钮 + 可点击状态驱动场景卡
 * - 右侧任务手风琴（`bg-canvas` 下沉底托 + `bg-panel` 卡片）：精简折叠头 + 展开动作栏 + 等宽对齐 XP 列与发丝分隔线
 * - 底部通栏统一页脚：全局完成计数、内联二次确认重置与首次设置向导入口
 */
export function GuideCenterModal(): JSX.Element {
  const centerOpen = useGuideStore((s) => s.centerOpen)
  const centerTab = useGuideStore((s) => s.centerTab)
  const selectedModuleId = useGuideStore((s) => s.selectedModuleId)
  const progress = useGuideStore((s) => s.progress)
  const lastReward = useGuideStore((s) => s.lastReward)
  const closeCenter = useGuideStore((s) => s.closeCenter)
  const setCenterTab = useGuideStore((s) => s.setCenterTab)
  const startTour = useGuideStore((s) => s.startTour)
  const toggleStepCompleted = useGuideStore((s) => s.toggleStepCompleted)
  const resetAllProgress = useGuideStore((s) => s.resetAllProgress)

  // 订阅影响路由匹配的轻状态，确保弹窗打开期间「当前」标记与上下文同步
  const page = useApp((s) => s.page)
  const projectRoot = useApp((s) => s.snapshot?.meta.root ?? null)
  const cruxModule = useCrux((s) => s.module)
  const currentSpaceId = useCrux((s) => s.currentSpaceId)
  const workspaceState = useCrux((s) => s.workspaceContext.state)
  const settingsView = useMy((s) => s.settingsView)

  // 实时数据驱动的 5 项起步里程碑（直接由 ./milestones 引入，保持启动闭包干净）
  const milestones = useGuideMilestones(closeCenter)

  const [confirmResetAll, setConfirmResetAll] = useState(false)
  const [burstKey, setBurstKey] = useState(0)
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set())
  const [previewSceneId, setPreviewSceneId] = useState<GuideSceneId>('workspace')
  const [focusedStepIndex, setFocusedStepIndex] = useState<number | null>(null)

  const userToggledMilestonesRef = useRef(false)
  const prevOpenRef = useRef(false)
  const prevRewardNonceRef = useRef(lastReward?.nonce ?? 0)
  const prevMilestoneDoneRef = useRef(milestones.completedCount)

  const ctx = useMemo(
    () => readGuideContext(),
    [centerOpen, page, projectRoot, cruxModule, currentSpaceId, workspaceState, settingsView]
  )

  const reconciledByModule = useMemo(
    () =>
      new Map(
        GUIDE_MODULES.map((mod) => [mod.id, reconcileModuleProgress(mod, progress[mod.id])])
      ),
    [progress]
  )

  const manualCompletedCount = useMemo(() => {
    let completed = 0
    for (const mod of GUIDE_MODULES) {
      completed += reconciledByModule.get(mod.id)?.completedCount ?? 0
    }
    return completed
  }, [reconciledByModule])

  const xp = useMemo(
    () =>
      computeGuideXpSummary(
        GUIDE_MODULES,
        progress,
        milestones.available ? milestones.steps : []
      ),
    [progress, milestones.available, milestones.steps]
  )

  const matchedRouteModule = useMemo(
    () => GUIDE_MODULES.find((mod) => mod.matchesRoute(ctx)) ?? null,
    [ctx]
  )

  const primaryModuleId = useMemo<GuideModuleId>(() => {
    if (matchedRouteModule) return matchedRouteModule.id
    if (GUIDE_MODULES.some((mod) => mod.id === selectedModuleId)) return selectedModuleId
    return resolveActiveGuideModule(ctx).id
  }, [matchedRouteModule, selectedModuleId, ctx])

  const defaultSceneId = useMemo<GuideSceneId>(() => {
    if (milestones.available && milestones.completedCount < milestones.totalCount) {
      return 'milestones'
    }
    const targetMod = matchedRouteModule ?? resolveActiveGuideModule(ctx)
    return targetMod.sceneId
  }, [milestones.available, milestones.completedCount, milestones.totalCount, matchedRouteModule, ctx])

  const milestoneDoneStates = useMemo(
    () => (milestones.available ? milestones.steps.map((step) => step.done) : undefined),
    [milestones.available, milestones.steps]
  )

  // 计算唯一智能「下一步推荐」：优先未完成实时里程碑 -> 当前路由模块未完成步骤 -> 其余模块首个未完成步骤
  const nextRecommendation = useMemo<NextRecommendation | null>(() => {
    if (milestones.available) {
      const idx = milestones.steps.findIndex((step) => !step.done)
      if (idx >= 0) {
        const step = milestones.steps[idx]
        return {
          kind: 'milestone',
          id: step.id,
          title: step.title,
          points: step.points,
          sceneId: 'milestones',
          stepIndex: idx,
          run: step.runAction
        }
      }
    }

    const activeMod =
      matchedRouteModule ??
      GUIDE_MODULES.find((mod) => mod.id === primaryModuleId) ??
      resolveActiveGuideModule(ctx)

    const findFirstIncompleteInModule = (
      mod: (typeof GUIDE_MODULES)[number]
    ): NextRecommendation | null => {
      const rec = reconciledByModule.get(mod.id) ?? reconcileModuleProgress(mod, progress[mod.id])
      const idx = mod.steps.findIndex((step) => !rec.completedStepIds.includes(step.id))
      if (idx < 0) return null
      const step = mod.steps[idx]
      return {
        kind: 'step',
        moduleId: mod.id,
        stepId: step.id,
        title: step.title,
        points: step.points,
        sceneId: mod.sceneId,
        stepIndex: idx,
        run: () => startTour(mod.id, step.id)
      }
    }

    const fromActive = findFirstIncompleteInModule(activeMod)
    if (fromActive) return fromActive

    for (const mod of GUIDE_MODULES) {
      if (mod.id === activeMod.id) continue
      const candidate = findFirstIncompleteInModule(mod)
      if (candidate) return candidate
    }

    return null
  }, [
    milestones.available,
    milestones.steps,
    matchedRouteModule,
    primaryModuleId,
    ctx,
    reconciledByModule,
    progress,
    startTour
  ])

  // 每次弹窗打开时重置默认展开分组、预览场景与聚焦步骤；关闭时清空二次确认状态
  useEffect(() => {
    const justOpened = centerOpen && !prevOpenRef.current
    prevOpenRef.current = centerOpen

    if (!centerOpen) {
      setConfirmResetAll(false)
      setFocusedStepIndex(null)
      userToggledMilestonesRef.current = false
      return
    }

    if (justOpened) {
      userToggledMilestonesRef.current = false
      setFocusedStepIndex(null)
      const initialExpanded = new Set<string>()
      const milestonesIncomplete =
        milestones.available && milestones.completedCount < milestones.totalCount

      if (milestonesIncomplete) {
        initialExpanded.add(MILESTONES_GROUP_ID)
      }

      if (matchedRouteModule) {
        initialExpanded.add(matchedRouteModule.id)
      } else {
        initialExpanded.add(primaryModuleId)
      }

      if (!milestonesIncomplete) {
        const firstIncomplete = GUIDE_MODULES.find(
          (mod) => !(reconciledByModule.get(mod.id)?.isCompleted ?? false)
        )
        if (firstIncomplete) {
          initialExpanded.add(firstIncomplete.id)
        }
      }

      setExpandedGroups(initialExpanded)
      setPreviewSceneId(defaultSceneId)
    }
  }, [
    centerOpen,
    milestones.available,
    milestones.completedCount,
    milestones.totalCount,
    matchedRouteModule,
    primaryModuleId,
    reconciledByModule,
    defaultSceneId
  ])

  // 若弹窗已打开后 milestones 异步加载就绪且尚未全部完成，自动展开起步里程碑（尊重用户手动操作）
  useEffect(() => {
    if (!centerOpen || !milestones.available || userToggledMilestonesRef.current) return
    if (milestones.completedCount < milestones.totalCount) {
      setExpandedGroups((prev) => {
        if (prev.has(MILESTONES_GROUP_ID)) return prev
        const next = new Set(prev)
        next.add(MILESTONES_GROUP_ID)
        return next
      })
    }
  }, [centerOpen, milestones.available, milestones.completedCount, milestones.totalCount])

  // 监听弹窗打开期间新触发的 XP 奖励事件（含勾选步骤完成），触发微粒子庆祝
  useEffect(() => {
    const nextNonce = lastReward?.nonce ?? 0
    if (centerOpen && nextNonce > prevRewardNonceRef.current) {
      setBurstKey((k) => k + 1)
    }
    prevRewardNonceRef.current = nextNonce
  }, [centerOpen, lastReward])

  // 监听弹窗打开期间实时里程碑新点亮，同步触发微粒子庆祝
  useEffect(() => {
    if (centerOpen && milestones.available && milestones.completedCount > prevMilestoneDoneRef.current) {
      setBurstKey((k) => k + 1)
    }
    prevMilestoneDoneRef.current = milestones.completedCount
  }, [centerOpen, milestones.available, milestones.completedCount])

  const toggleGroup = useCallback((groupId: string, sceneId: GuideSceneId): void => {
    if (groupId === MILESTONES_GROUP_ID) {
      userToggledMilestonesRef.current = true
    }
    setPreviewSceneId(sceneId)
    setFocusedStepIndex(null)
    setExpandedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
  }, [])

  const handleOpenOnboarding = (): void => {
    if (!ctx.hasIpc) return
    closeCenter()
    window.dispatchEvent(new Event('crux-open-onboarding'))
  }

  const handleSceneCardClick = (): void => {
    if (previewSceneId === 'milestones') {
      const nextMilestone =
        milestones.steps.find((step) => !step.done) ?? milestones.steps[0]
      if (nextMilestone) {
        nextMilestone.runAction()
        return
      }
      startTour(primaryModuleId)
      return
    }
    startTour(previewSceneId)
  }

  const isMaster = xp.percent >= 100
  const previewTitle = getSceneTitle(previewSceneId)
  const milestonesExpanded = expandedGroups.has(MILESTONES_GROUP_ID)
  const milestonesComplete =
    milestones.totalCount > 0 && milestones.completedCount >= milestones.totalCount
  const nextWillLevelUp = Boolean(
    nextRecommendation &&
      xp.nextRankLabel &&
      xp.xpToNextRank > 0 &&
      nextRecommendation.points >= xp.xpToNextRank
  )

  return (
    <Modal
      open={centerOpen}
      onClose={closeCenter}
      width={880}
      placement="center"
      ariaLabel="帮助与指引"
    >
      <div className="my-guide-center-modal my-guide-center">
        <header className="my-guide-header">
          <div className="my-guide-header-identity">
            <span className="my-guide-header-icon" aria-hidden="true">
              <CircleHelp size={15} />
            </span>
            <h2 className="my-guide-header-title">帮助与指引</h2>
          </div>

          <div className="my-guide-header-actions">
            <Segmented value={centerTab} size="sm" ariaLabel="切换帮助视图">
              <button
                type="button"
                className="my-segment my-segment-label whitespace-nowrap"
                aria-pressed={centerTab === 'guides'}
                onClick={() => setCenterTab('guides')}
              >
                探索指引
              </button>
              <button
                type="button"
                className="my-segment my-segment-label whitespace-nowrap"
                aria-pressed={centerTab === 'shortcuts'}
                onClick={() => setCenterTab('shortcuts')}
              >
                快捷键
              </button>
            </Segmented>
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭帮助与指引"
              onClick={closeCenter}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        {centerTab === 'guides' ? (
          <div className="my-guide-stage my-scrollbar">
            {/* 左侧：动态成长主舞台 */}
            <aside className="my-guide-hero-stage" aria-label="探索成长概览">
              <div className="my-guide-hero-stack">
                <div className="my-guide-hero-top">
                  <div className="my-guide-ring-wrap">
                    <GuideProgressRing
                      earnedXp={xp.earnedXp}
                      totalXp={xp.totalXp}
                      percent={xp.percent}
                      size={144}
                      strokeWidth={8}
                      interactive
                      xpToNextRank={xp.xpToNextRank}
                      nextRankLabel={xp.nextRankLabel}
                      nextStepTitle={nextRecommendation?.title ?? null}
                    />
                    <GuideCelebrationBurst burstKey={burstKey} />
                  </div>

                  <div className="my-guide-rank-block">
                    <span
                      className="my-guide-rank-pill"
                      data-master={isMaster ? 'true' : undefined}
                    >
                      {isMaster ? (
                        <Trophy size={13} className="my-guide-rank-pill-icon" aria-hidden="true" />
                      ) : (
                        <Sparkles size={13} className="my-guide-rank-pill-icon" aria-hidden="true" />
                      )}
                      <span>{xp.rank.label}</span>
                    </span>

                    <p className="my-guide-rank-sub">
                      {nextWillLevelUp && xp.nextRankLabel ? (
                        <>完成即可升级「{xp.nextRankLabel}」</>
                      ) : xp.nextRankLabel ? (
                        <>
                          再获 <span className="my-guide-rank-xp tabular-nums">{xp.xpToNextRank} ◆</span> 升级「{xp.nextRankLabel}」
                        </>
                      ) : (
                        '全部探索里程碑已达成'
                      )}
                    </p>
                  </div>
                </div>

                {nextRecommendation && (
                  <Button
                    variant="primary"
                    size="md"
                    className="my-guide-next-btn"
                    onClick={() => nextRecommendation.run()}
                    onMouseEnter={() => {
                      setPreviewSceneId(nextRecommendation.sceneId)
                      setFocusedStepIndex(nextRecommendation.stepIndex)
                    }}
                    onMouseLeave={() => setFocusedStepIndex(null)}
                    onFocus={() => {
                      setPreviewSceneId(nextRecommendation.sceneId)
                      setFocusedStepIndex(nextRecommendation.stepIndex)
                    }}
                    onBlur={() => setFocusedStepIndex(null)}
                  >
                    <span className="my-guide-next-btn-label">继续：{nextRecommendation.title}</span>
                    <span className="my-guide-next-btn-tail">
                      <span className="my-guide-next-btn-xp tabular-nums">
                        +{nextRecommendation.points} ◆
                      </span>
                      <ArrowRight size={13} className="my-guide-next-btn-arrow" aria-hidden="true" />
                    </span>
                  </Button>
                )}

                <button
                  type="button"
                  className="my-guide-scene-card"
                  onClick={handleSceneCardClick}
                  aria-label={`开始「${previewTitle}」实操引导`}
                >
                  <div className="my-guide-scene-frame">
                    <GuideModuleScene
                      sceneId={previewSceneId}
                      active={centerOpen && centerTab === 'guides'}
                      milestoneDoneStates={milestoneDoneStates}
                      focusedStepIndex={focusedStepIndex}
                    />
                  </div>
                  <span className="my-guide-scene-caption">
                    <span className="my-guide-scene-name">{previewTitle}</span>
                    <span className="my-guide-scene-cta">
                      <span>点击开始</span>
                      <ArrowUpRight size={12} aria-hidden="true" />
                    </span>
                  </span>
                </button>
              </div>
            </aside>

            {/* 右侧：可折叠探索任务手风琴 */}
            <div className="my-guide-quests-pane my-scrollbar">
              <div className="my-guide-quests-stack">
                {milestones.available && (
                  <section
                    className="my-guide-quest-group"
                    data-group="milestones"
                    data-expanded={milestonesExpanded ? 'true' : undefined}
                    data-complete={milestonesComplete ? 'true' : undefined}
                    onMouseEnter={() => setPreviewSceneId('milestones')}
                    onMouseLeave={() => setFocusedStepIndex(null)}
                    onFocusCapture={() => setPreviewSceneId('milestones')}
                    onBlurCapture={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setFocusedStepIndex(null)
                      }
                    }}
                  >
                    <div className="my-guide-quest-head">
                      <button
                        type="button"
                        className="my-guide-quest-toggle"
                        aria-expanded={milestonesExpanded}
                        onClick={() => toggleGroup(MILESTONES_GROUP_ID, 'milestones')}
                      >
                        <span className="my-guide-quest-icon" aria-hidden="true">
                          <Rocket size={15} />
                        </span>
                        <span className="my-item-title my-guide-quest-name">起步里程碑</span>
                        <span className="my-guide-quest-meta">
                          <span className="my-guide-ratio tabular-nums">
                            {milestones.completedCount}/{milestones.totalCount}
                          </span>
                          <GuideMiniRing
                            completed={milestones.completedCount}
                            total={milestones.totalCount}
                            size={18}
                          />
                          <ChevronRight
                            size={14}
                            className="my-disclosure-chevron my-guide-quest-chevron"
                            data-open={milestonesExpanded || undefined}
                            aria-hidden="true"
                          />
                        </span>
                      </button>
                    </div>

                    <DisclosureGrid mode="flow" open={milestonesExpanded}>
                      <div className="my-guide-quest-list">
                        {milestones.steps.map((step, idx) => (
                          <div
                            key={step.id}
                            className="my-guide-quest-row"
                            data-done={step.done ? 'true' : undefined}
                            title={step.cue}
                            onMouseEnter={() => {
                              setPreviewSceneId('milestones')
                              setFocusedStepIndex(idx)
                            }}
                            onFocusCapture={() => {
                              setPreviewSceneId('milestones')
                              setFocusedStepIndex(idx)
                            }}
                          >
                            <div className="my-guide-quest-row-left">
                              <span
                                className="my-guide-milestone-mark"
                                data-done={step.done ? 'true' : undefined}
                                aria-hidden="true"
                              >
                                {step.done ? <Check size={11} strokeWidth={2.5} /> : null}
                              </span>
                              <span className="my-guide-quest-title">{step.title}</span>
                            </div>

                            <div className="my-guide-quest-row-right">
                              <span className="my-guide-xp-slot">
                                <span
                                  className="my-guide-xp-text tabular-nums"
                                  data-earned={step.done ? 'true' : undefined}
                                >
                                  <span>+{step.points}</span>
                                  <span className="my-guide-xp-gem" aria-hidden="true">◆</span>
                                </span>
                              </span>
                              <span className="my-guide-action-slot" aria-hidden={step.done ? true : undefined}>
                                {!step.done ? (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="my-guide-row-action"
                                    onClick={() => step.runAction()}
                                  >
                                    {step.ctaLabel}
                                  </Button>
                                ) : null}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </DisclosureGrid>
                  </section>
                )}

                {GUIDE_MODULES.map((mod) => {
                  const Icon = mod.icon
                  const rec =
                    reconciledByModule.get(mod.id) ?? reconcileModuleProgress(mod, progress[mod.id])
                  const isCurrent = mod.id === primaryModuleId
                  const isRouteMatched = matchedRouteModule?.id === mod.id
                  const isExpanded = expandedGroups.has(mod.id)
                  const tourCtaLabel = rec.isCompleted
                    ? '重走一遍'
                    : rec.completedCount > 0
                      ? '继续实操引导'
                      : '开始实操引导'

                  return (
                    <section
                      key={mod.id}
                      className="my-guide-quest-group"
                      data-current={isCurrent ? 'true' : undefined}
                      data-expanded={isExpanded ? 'true' : undefined}
                      data-complete={rec.isCompleted ? 'true' : undefined}
                      onMouseEnter={() => setPreviewSceneId(mod.sceneId)}
                      onMouseLeave={() => setFocusedStepIndex(null)}
                      onFocusCapture={() => setPreviewSceneId(mod.sceneId)}
                      onBlurCapture={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setFocusedStepIndex(null)
                        }
                      }}
                    >
                      <div className="my-guide-quest-head">
                        <button
                          type="button"
                          className="my-guide-quest-toggle"
                          aria-expanded={isExpanded}
                          onClick={() => toggleGroup(mod.id, mod.sceneId)}
                        >
                          <span className="my-guide-quest-icon" aria-hidden="true">
                            <Icon size={15} />
                          </span>
                          <span className="my-item-title my-guide-quest-name">{mod.title}</span>
                          {isRouteMatched && (
                            <span className="my-guide-current-pill">当前</span>
                          )}
                          {rec.hasFlowUpdate && (
                            <span
                              className="my-guide-update-dot"
                              title="该模块引导已更新"
                              aria-label="已更新"
                            />
                          )}
                          <span className="my-guide-quest-meta">
                            <span className="my-guide-ratio tabular-nums">
                              {rec.completedCount}/{rec.totalSteps}
                            </span>
                            <GuideMiniRing
                              completed={rec.completedCount}
                              total={rec.totalSteps}
                              size={18}
                            />
                            <ChevronRight
                              size={14}
                              className="my-disclosure-chevron my-guide-quest-chevron"
                              data-open={isExpanded || undefined}
                              aria-hidden="true"
                            />
                          </span>
                        </button>
                      </div>

                      <DisclosureGrid mode="flow" open={isExpanded}>
                        <div className="my-guide-quest-body">
                          <div className="my-guide-quest-list">
                            {mod.steps.map((step, idx) => {
                              const isDone = rec.completedStepIds.includes(step.id)
                              return (
                                <div
                                  key={step.id}
                                  className="my-guide-quest-row"
                                  data-done={isDone ? 'true' : undefined}
                                  title={step.cue}
                                  onMouseEnter={() => {
                                    setPreviewSceneId(mod.sceneId)
                                    setFocusedStepIndex(idx)
                                  }}
                                  onFocusCapture={() => {
                                    setPreviewSceneId(mod.sceneId)
                                    setFocusedStepIndex(idx)
                                  }}
                                >
                                  <div className="my-guide-quest-row-left">
                                    <button
                                      type="button"
                                      role="checkbox"
                                      aria-checked={isDone}
                                      aria-label={isDone ? `取消完成「${step.title}」` : `标记完成「${step.title}」`}
                                      className="my-guide-check-btn"
                                      data-done={isDone ? 'true' : undefined}
                                      onClick={() => toggleStepCompleted(mod.id, step.id)}
                                    >
                                      {isDone ? <Check size={11} strokeWidth={2.5} aria-hidden="true" /> : null}
                                    </button>
                                    <span className="my-guide-quest-title">{step.title}</span>
                                    {step.shortcutHint && (
                                      <kbd className="my-kbd shrink-0">{step.shortcutHint}</kbd>
                                    )}
                                  </div>

                                  <div className="my-guide-quest-row-right">
                                    <span className="my-guide-xp-slot">
                                      <span
                                        className="my-guide-xp-text tabular-nums"
                                        data-earned={isDone ? 'true' : undefined}
                                      >
                                        <span>+{step.points}</span>
                                        <span className="my-guide-xp-gem" aria-hidden="true">◆</span>
                                      </span>
                                    </span>
                                    <span className="my-guide-action-slot">
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        className="my-guide-row-action"
                                        title={`实操体验：${step.cue}`}
                                        onClick={() => startTour(mod.id, step.id)}
                                      >
                                        <Play size={11} aria-hidden="true" />
                                        <span>体验</span>
                                      </Button>
                                    </span>
                                  </div>
                                </div>
                              )
                            })}
                          </div>

                          <div className="my-guide-quest-actionbar">
                            <Button
                              variant="soft"
                              size="sm"
                              className="my-guide-module-tour-btn"
                              onClick={() => startTour(mod.id)}
                            >
                              {rec.isCompleted ? (
                                <RotateCcw size={12} aria-hidden="true" />
                              ) : (
                                <Play size={12} aria-hidden="true" />
                              )}
                              <span>{tourCtaLabel}</span>
                            </Button>

                            {mod.entryRoute.kind !== 'none' && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="my-guide-module-nav-btn"
                                onClick={() => {
                                  closeCenter()
                                  navigateToGuideTarget(mod.entryRoute)
                                }}
                              >
                                <span>前往该模块</span>
                                <ArrowUpRight size={13} aria-hidden="true" />
                              </Button>
                            )}
                          </div>
                        </div>
                      </DisclosureGrid>
                    </section>
                  )
                })}
              </div>
            </div>
          </div>
        ) : (
          <div className="my-guide-shortcuts-pane my-scrollbar">
            <div className="my-guide-shortcuts-grid">
              {GUIDE_SHORTCUT_GROUPS.map((group) => (
                <section
                  key={group.id}
                  className="my-guide-shortcut-group"
                  aria-label={group.title}
                >
                  <div className="my-guide-shortcut-group-head">{group.title}</div>
                  <div>
                    {group.items.map((item) => (
                      <div key={item.id} className="my-guide-shortcut-row">
                        <div className="min-w-0 flex-1">
                          <div className="my-item-title">{item.label}</div>
                          {item.context && (
                            <div className="my-item-description mt-0.5">{item.context}</div>
                          )}
                        </div>
                        <div className="my-guide-shortcut-keys" aria-label={item.keys.join(' + ')}>
                          {item.keys.map((key) => (
                            <kbd key={key} className="my-kbd">
                              {key}
                            </kbd>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </div>
        )}

        <footer className="my-guide-modal-footer">
          <div className="my-guide-modal-footer-left">
            <span className="my-guide-footer-summary tabular-nums">
              已完成 {xp.completedItems} / {xp.totalItems} 项
            </span>
            {manualCompletedCount > 0 && (
              confirmResetAll ? (
                <span className="my-guide-footer-confirm-group">
                  <button
                    type="button"
                    className="my-guide-footer-confirm-btn"
                    onClick={() => {
                      resetAllProgress()
                      setConfirmResetAll(false)
                    }}
                  >
                    确认重置?
                  </button>
                  <button
                    type="button"
                    className="my-guide-footer-action"
                    onClick={() => setConfirmResetAll(false)}
                  >
                    取消
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className="my-guide-footer-action"
                  onClick={() => setConfirmResetAll(true)}
                >
                  重置
                </button>
              )
            )}
          </div>

          <div className="my-guide-modal-footer-right">
            <button
              type="button"
              className="my-guide-footer-action"
              disabled={!ctx.hasIpc}
              title={!ctx.hasIpc ? '桌面客户端内可重新打开首次设置向导' : '重新打开首次初始化设置向导'}
              onClick={handleOpenOnboarding}
            >
              <Compass size={13} aria-hidden="true" />
              <span>首次设置向导</span>
            </button>
          </div>
        </footer>
      </div>
    </Modal>
  )
}

export default GuideCenterModal
