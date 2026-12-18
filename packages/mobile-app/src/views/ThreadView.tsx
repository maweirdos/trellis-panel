import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Edit3,
  FileDiff,
  FolderGit2,
  Loader2,
  MoreHorizontal,
  Pin,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Wrench,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { ApprovalCard, fromRuntimeRequest } from '@mobile/components/ApprovalCard'
import { BottomSheet } from '@mobile/components/BottomSheet'
import { MobileMarkdown } from '@mobile/components/MobileMarkdown'
import { formatClockTime, middleTruncate, randomUuid, runtimeModeLabel } from '@mobile/lib/format'
import {
  describeWorkItem,
  findActiveRun,
  findLatestCompletedOrActiveRun,
  pendingRuntimeRequests,
  summarizeRunWorkItems,
  type MobileWorkGroup,
} from '@mobile/lib/threadReducer'
import { haptics } from '@mobile/native/bridge'
import { useMobileStore } from '@mobile/store/mobileStore'
import type { ConversationProjectedWorkItem } from '@shared/conversation/command-runtime'
import { Button, DisclosureGrid, EmptyState } from '@workspace/controls/ui'

type RuntimeModeChoice = 'approval-required' | 'auto-accept-edits' | 'full-access'

const RUNTIME_MODE_OPTIONS: ReadonlyArray<{
  readonly id: RuntimeModeChoice
  readonly label: string
  readonly description: string
  readonly highRisk?: boolean
}> = [
  {
    id: 'approval-required',
    label: '审批执行',
    description: '执行命令和修改文件前先请求确认（推荐远程操控）',
  },
  {
    id: 'auto-accept-edits',
    label: '自动修改',
    description: '允许直接修改工作区文件，运行外部命令前仍需审批',
  },
  {
    id: 'full-access',
    label: '完全访问',
    description: '高权限自动放行命令与文件操作，请仅在受信任仓库使用',
    highRisk: true,
  },
]

function WorkLogCard({
  group,
  onOpenDiff,
}: {
  readonly group: MobileWorkGroup
  readonly onOpenDiff?: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [expandedItemIds, setExpandedItemIds] = useState<Record<string, boolean>>({})

  return (
    <div className="mobile-worklog">
      <button
        type="button"
        className="mobile-worklog-trigger"
        aria-expanded={open}
        onClick={() => {
          haptics.impactLight()
          setOpen((v) => !v)
        }}
      >
        {open ? (
          <ChevronDown size={15} className="shrink-0 text-my-tertiary" aria-hidden="true" />
        ) : (
          <ChevronRight size={15} className="shrink-0 text-my-tertiary" aria-hidden="true" />
        )}
        {group.hasRunning ? (
          <Loader2 size={14} className="shrink-0 animate-spin text-my-info-text" aria-hidden="true" />
        ) : (
          <Wrench size={14} className="shrink-0 text-my-tertiary" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1 truncate">{group.summary}</span>
        {group.changedFileCount > 0 && onOpenDiff && (
          <span
            role="button"
            tabIndex={0}
            className="mobile-status-pill shrink-0"
            data-tone="info"
            onClick={(e) => {
              e.stopPropagation()
              haptics.impactLight()
              onOpenDiff()
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                e.stopPropagation()
                onOpenDiff()
              }
            }}
          >
            查看 Diff
          </span>
        )}
      </button>

      <DisclosureGrid open={open}>
        <div className="mobile-worklog-items">
          {group.items.map((item) => {
            const info = describeWorkItem(item)
            const outputOpen = Boolean(expandedItemIds[item.id])
            return (
              <div key={item.id} className="mobile-worklog-row">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-my-primary">{info.title}</span>
                  <span
                    className="mobile-status-pill"
                    data-tone={
                      info.state === 'running'
                        ? 'info'
                        : info.state === 'failed'
                          ? 'danger'
                          : info.state === 'done'
                            ? 'success'
                            : undefined
                    }
                  >
                    {info.state === 'running'
                      ? '运行中'
                      : info.state === 'failed'
                        ? '失败'
                        : info.state === 'done'
                          ? '完成'
                          : '记录'}
                  </span>
                </div>
                {info.detail && (
                  <div className="break-all font-mono text-my-2xs text-my-secondary">
                    {info.detail}
                  </div>
                )}
                {info.output && (
                  <div>
                    <button
                      type="button"
                      className="text-my-2xs text-my-info-text"
                      onClick={() =>
                        setExpandedItemIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                      }
                    >
                      {outputOpen ? '收起输出' : '展开输出详情'}
                    </button>
                    {outputOpen && <pre className="mobile-worklog-output mt-1">{info.output}</pre>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </DisclosureGrid>
    </div>
  )
}

interface ThreadViewProps {
  readonly keyboardOpen: boolean
}

export function ThreadView({ keyboardOpen }: ThreadViewProps): JSX.Element {
  const activeThreadId = useMobileStore((s) => s.activeThreadId)
  const composingNewThread = useMobileStore((s) => s.composingNewThread)
  const detail = useMobileStore((s) => s.activeThreadDetail)
  const loadingThreadDetail = useMobileStore((s) => s.loadingThreadDetail)
  const loadingEarlierHistory = useMobileStore((s) => s.loadingEarlierHistory)
  const projects = useMobileStore((s) => s.projects)
  const drivers = useMobileStore((s) => s.drivers)
  const driverDescriptors = useMobileStore((s) => s.driverDescriptors)
  const codeFriendlyInput = useMobileStore((s) => s.codeFriendlyInput)

  const closeThread = useMobileStore((s) => s.closeThread)
  const setDiffSheetRunId = useMobileStore((s) => s.setDiffSheetRunId)
  const loadEarlierHistory = useMobileStore((s) => s.loadEarlierHistory)
  const ensureDriverDescriptor = useMobileStore((s) => s.ensureDriverDescriptor)
  const createAndStartThread = useMobileStore((s) => s.createAndStartThread)
  const sendThreadCommand = useMobileStore((s) => s.sendThreadCommand)
  const pushToast = useMobileStore((s) => s.pushToast)

  const snapshot = detail?.snapshot.thread.id === activeThreadId ? detail.snapshot : undefined
  const thread = snapshot?.thread

  // Draft composer state
  const [draftText, setDraftText] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [newProjectId, setNewProjectId] = useState<string>(() => {
    const active = projects.find((p) => p.isActive) ?? projects[0]
    return active?.projectId ?? ''
  })
  const [selectedInstanceId, setSelectedInstanceId] = useState<string>('')
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string | boolean>>({})
  const [draftRuntimeMode, setDraftRuntimeMode] = useState<RuntimeModeChoice>('approval-required')
  const [draftInteractionMode, setDraftInteractionMode] = useState<'default' | 'plan'>('default')

  // Sheets
  const [projectSheetOpen, setProjectSheetOpen] = useState(false)
  const [modelSheetOpen, setModelSheetOpen] = useState(false)
  const [optionSheetOpen, setOptionSheetOpen] = useState(false)
  const [modeSheetOpen, setModeSheetOpen] = useState(false)
  const [actionsSheetOpen, setActionsSheetOpen] = useState(false)
  const [actionsRunId, setActionsRunId] = useState<string>()
  const [renameMode, setRenameMode] = useState(false)
  const [renameText, setRenameText] = useState('')

  // Scroll tracking
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [nearBottom, setNearBottom] = useState(true)

  // Keep project default synced
  useEffect(() => {
    if (!newProjectId && projects.length > 0) {
      const preferred = projects.find((p) => p.isActive) ?? projects[0]
      setNewProjectId(preferred.projectId)
    }
  }, [projects, newProjectId])

  // Sync current model/driver/modes from loaded thread or first driver
  useEffect(() => {
    if (thread) {
      setSelectedInstanceId(thread.modelSelection.instanceId || thread.providerInstanceId)
      setSelectedModel(thread.modelSelection.model)
      const nextOpts: Record<string, string | boolean> = {}
      if (Array.isArray(thread.modelSelection.options)) {
        for (const entry of thread.modelSelection.options) {
          nextOpts[entry.id] = entry.value
        }
      }
      setSelectedOptions(nextOpts)
      setDraftRuntimeMode(
        thread.runtimeMode === 'full-access'
          ? 'full-access'
          : thread.runtimeMode === 'auto-accept-edits' || thread.runtimeMode === 'auto'
            ? 'auto-accept-edits'
            : 'approval-required',
      )
      setDraftInteractionMode(thread.interactionMode === 'plan' ? 'plan' : 'default')
      return
    }
    if (composingNewThread && !selectedInstanceId && drivers.length > 0) {
      setSelectedInstanceId(drivers[0].instanceId)
    }
  }, [thread, composingNewThread, drivers, selectedInstanceId])

  // Ensure descriptor for active driver
  useEffect(() => {
    if (!selectedInstanceId) return
    void ensureDriverDescriptor(selectedInstanceId).then((desc) => {
      if (!desc) return
      if (!selectedModel) {
        const def =
          desc.selectedModel ||
          desc.models.find((m) => m.isDefault)?.id ||
          desc.models[0]?.id ||
          ''
        if (def) setSelectedModel(def)
      }
    })
  }, [selectedInstanceId, ensureDriverDescriptor, selectedModel])

  // Auto-grow composer textarea cleanly
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }, [draftText])

  // Active run, latest run, pending runtime requests, work items grouped by runId
  const activeRun = useMemo(() => findActiveRun(snapshot), [snapshot])
  const latestRun = useMemo(() => findLatestCompletedOrActiveRun(snapshot), [snapshot])
  const queued = snapshot?.runs.some(run => run.status === 'queued' && !run.outcomeUnknown)
  const pendingReview = latestRun?.outcomeUnknown && !latestRun.completedAt
  const pendingReqs = useMemo(() => pendingRuntimeRequests(snapshot), [snapshot])

  const workGroupsByRunId = useMemo(() => {
    const map = new Map<string, MobileWorkGroup>()
    if (!snapshot?.turnItems?.length) return map
    const bucket = new Map<string, ConversationProjectedWorkItem[]>()
    for (const item of snapshot.turnItems) {
      const rId = 'runId' in item && typeof item.runId === 'string' ? item.runId : ''
      if (!rId) continue
      const list = bucket.get(rId) ?? []
      list.push(item)
      bucket.set(rId, list)
    }
    for (const [rId, items] of bucket.entries()) {
      map.set(rId, summarizeRunWorkItems(rId, items))
    }
    return map
  }, [snapshot?.turnItems])

  const totalChangedFiles = useMemo(() => {
    let count = 0
    for (const g of workGroupsByRunId.values()) count += g.changedFileCount
    return count
  }, [workGroupsByRunId])

  const hasDiffableRun = Boolean(
    latestRun && ((snapshot?.checkpoints?.length ?? 0) > 0 || totalChangedFiles > 0),
  )

  // Auto-scroll to bottom when messages stream and user hasn't scrolled up
  const lastMsgTextLen = snapshot?.messages.at(-1)?.text.length ?? 0
  const msgCount = snapshot?.messages.length ?? 0
  useEffect(() => {
    if (!nearBottom) return
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [msgCount, lastMsgTextLen, pendingReqs.length, nearBottom])

  const handleScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    setNearBottom(distFromBottom < 80)
  }

  const scrollToLatest = (): void => {
    const el = scrollRef.current
    if (!el) return
    haptics.impactLight()
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    setNearBottom(true)
  }

  const activeDescriptor = selectedInstanceId ? driverDescriptors[selectedInstanceId] : undefined
  const activeOptionEntries = useMemo(() => {
    if (!activeDescriptor) return []
    return activeDescriptor.options.filter(
      (opt) => (!opt.modelId || opt.modelId === selectedModel) && opt.choices.length > 0,
    )
  }, [activeDescriptor, selectedModel])

  const buildOptionPayload = (): Array<{ readonly id: string; readonly value: string | boolean }> | undefined => {
    const entries = Object.entries(selectedOptions).filter(
      ([, v]) => typeof v === 'boolean' || (typeof v === 'string' && v.trim().length > 0),
    )
    if (entries.length === 0) return undefined
    return entries.map(([id, value]) => ({ id, value }))
  }

  const handleSend = async (): Promise<void> => {
    const text = draftText.trim()
    if (!text || sending) return

    const instanceId = selectedInstanceId || drivers[0]?.instanceId
    const model =
      selectedModel ||
      activeDescriptor?.selectedModel ||
      activeDescriptor?.models.find((m) => m.isDefault)?.id ||
      activeDescriptor?.models[0]?.id

    if (!instanceId || !model) {
      pushToast('warn', '正在加载桌面可用模型，请稍候或在下方手动选择模型')
      setModelSheetOpen(true)
      return
    }

    setSending(true)
    try {
      if (composingNewThread || !activeThreadId) {
        const createdId = await createAndStartThread({
          projectId: newProjectId || undefined,
          text,
          instanceId,
          model,
          runtimeMode: draftRuntimeMode,
          interactionMode: draftInteractionMode,
          options: buildOptionPayload(),
        })
        if (createdId) {
          setDraftText('')
        }
      } else {
        const ok = await sendThreadCommand(activeThreadId, {
          type: 'message.dispatch',
          commandId: randomUuid(),
          threadId: activeThreadId,
          messageId: randomUuid(),
          text,
          instanceId,
          model,
          options: buildOptionPayload(),
        })
        if (ok) {
          haptics.impactMedium()
          setDraftText('')
          setNearBottom(true)
        }
      }
    } finally {
      setSending(false)
    }
  }

  const handleStop = async (force = false): Promise<void> => {
    if (!activeThreadId || !activeRun || activeRun.threadId !== activeThreadId || stopping) return
    if (force && actionsRunId !== activeRun.id) return
    setStopping(true)
    try {
      if (force) haptics.notificationWarning()
      else haptics.impactMedium()
      await sendThreadCommand(activeThreadId, {
        type: force ? 'thread.stop' : 'run.interrupt',
        commandId: randomUuid(),
        threadId: activeThreadId,
        runId: activeRun.id,
      })
      if (force) setActionsSheetOpen(false)
    } finally {
      setStopping(false)
    }
  }

  const handleSelectModel = async (instanceId: string, modelId: string): Promise<void> => {
    haptics.impactLight()
    setSelectedInstanceId(instanceId)
    setSelectedModel(modelId)
    setModelSheetOpen(false)
    if (activeThreadId && !composingNewThread) {
      await sendThreadCommand(activeThreadId, {
        type: 'provider.switch',
        commandId: randomUuid(),
        threadId: activeThreadId,
        instanceId,
        model: modelId,
        options: buildOptionPayload(),
      })
    }
  }

  const handleSelectRuntimeMode = async (mode: RuntimeModeChoice): Promise<void> => {
    haptics.impactLight()
    setDraftRuntimeMode(mode)
    setModeSheetOpen(false)
    if (activeThreadId && !composingNewThread) {
      await sendThreadCommand(activeThreadId, {
        type: 'thread.runtime-mode.set',
        commandId: randomUuid(),
        threadId: activeThreadId,
        runtimeMode: mode,
      })
    }
  }

  const handleTogglePlanMode = async (): Promise<void> => {
    const next: 'default' | 'plan' = draftInteractionMode === 'plan' ? 'default' : 'plan'
    haptics.impactLight()
    setDraftInteractionMode(next)
    if (activeThreadId && !composingNewThread) {
      await sendThreadCommand(activeThreadId, {
        type: 'thread.interaction-mode.set',
        commandId: randomUuid(),
        threadId: activeThreadId,
        interactionMode: next,
      })
    }
  }

  const selectedProjectObj = projects.find((p) => p.projectId === newProjectId) ?? projects[0]
  const currentModelDisplay = useMemo(() => {
    const found = activeDescriptor?.models.find((m) => m.id === selectedModel)
    return found?.displayName || selectedModel || '选择模型'
  }, [activeDescriptor, selectedModel])

  // Build ordered timeline items (messages + run worklog cards)
  const timelineBlocks = useMemo(() => {
    if (!snapshot) return []
    const renderedWorkRuns = new Set<string>()
    const blocks: Array<
      | { readonly kind: 'message'; readonly id: string; readonly msg: (typeof snapshot.messages)[number] }
      | { readonly kind: 'worklog'; readonly id: string; readonly group: MobileWorkGroup }
    > = []

    for (const msg of snapshot.messages) {
      if (msg.role === 'assistant' && msg.runId && !renderedWorkRuns.has(msg.runId)) {
        const group = workGroupsByRunId.get(msg.runId)
        if (group) {
          renderedWorkRuns.add(msg.runId)
          blocks.push({ kind: 'worklog', id: `work-${msg.runId}`, group })
        }
      }
      blocks.push({ kind: 'message', id: msg.id, msg })
    }

    // Append active/in-progress run's worklog if assistant message hasn't arrived yet
    for (const run of snapshot.runs) {
      if (!renderedWorkRuns.has(run.id)) {
        const group = workGroupsByRunId.get(run.id)
        if (group) {
          renderedWorkRuns.add(run.id)
          blocks.push({ kind: 'worklog', id: `work-${run.id}`, group })
        }
      }
    }

    return blocks
  }, [snapshot, workGroupsByRunId])

  const headerTitle = composingNewThread
    ? '新建对话'
    : thread?.title || '加载会话…'
  let statusLabel = currentModelDisplay
  if (activeRun) statusLabel = '执行中'
  else if (pendingReview) statusLabel = '派发待核对'
  else if (queued) statusLabel = snapshot?.queuePaused ? '队列已暂停' : '排队中'
  const headerSubtitle = composingNewThread
    ? selectedProjectObj
      ? `${selectedProjectObj.name} · 选择模型并直接发送`
      : '向桌面工作台发送首条指令'
    : [detail?.projectName, statusLabel].filter(Boolean).join(' · ')

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact Thread Top Bar */}
      <header className="mobile-topbar">
        <button
          type="button"
          className="mobile-touch-btn"
          aria-label="返回会话列表"
          onClick={() => {
            haptics.impactLight()
            closeThread()
          }}
        >
          <ArrowLeft size={19} aria-hidden="true" />
        </button>

        <div className="mobile-topbar-title-group">
          <h1 className="mobile-topbar-title">{headerTitle}</h1>
          <div className="mobile-topbar-subtitle">{headerSubtitle}</div>
        </div>

        {!composingNewThread && hasDiffableRun && latestRun && (
          <button
            type="button"
            className="mobile-filter-chip"
            aria-label="查看变更文件与 Diff"
            onClick={() => {
              haptics.impactLight()
              setDiffSheetRunId(latestRun.id)
            }}
          >
            <FileDiff size={14} aria-hidden="true" />
            <span className="tabular-nums">
              {totalChangedFiles > 0 ? `${totalChangedFiles} 文件` : 'Diff'}
            </span>
          </button>
        )}

        {!composingNewThread && thread && (
          <button
            type="button"
            className="mobile-touch-btn"
            aria-label="更多会话操作"
            onClick={() => {
              haptics.impactLight()
              setRenameMode(false)
              setRenameText(thread.title)
              setActionsRunId(activeRun?.id)
              setActionsSheetOpen(true)
            }}
          >
            <MoreHorizontal size={19} aria-hidden="true" />
          </button>
        )}
      </header>

      {/* Scrollable Timeline */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} onScroll={handleScroll} className="mobile-scroll-pane">
          {composingNewThread ? (
            <div className="px-4 py-10">
              <EmptyState
                icon={<Sparkles size={18} aria-hidden="true" />}
                title="远程启动新任务"
                description="在下方选择工程目录、模型与运行权限，发送后桌面端会立即在本地仓库执行。"
              />
            </div>
          ) : loadingThreadDetail && !snapshot ? (
            <div className="flex items-center justify-center py-16 text-my-sm text-my-tertiary">
              <Loader2 size={16} className="mr-2 animate-spin" aria-hidden="true" />
              <span>正在同步会话上下文…</span>
            </div>
          ) : (
            <div className="mobile-timeline-list">
              {snapshot?.historyCursor && (
                <div className="flex justify-center">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={loadingEarlierHistory}
                    onClick={() => void loadEarlierHistory()}
                  >
                    {loadingEarlierHistory ? '加载中…' : '加载更早消息'}
                  </Button>
                </div>
              )}

              {timelineBlocks.map((block) => {
                if (block.kind === 'worklog') {
                  return (
                    <WorkLogCard
                      key={block.id}
                      group={block.group}
                      onOpenDiff={() => setDiffSheetRunId(block.group.runId)}
                    />
                  )
                }

                const { msg } = block
                if (msg.role === 'user') {
                  return (
                    <div key={msg.id} className="mobile-msg-user-wrap">
                      <div className="mobile-msg-user-bubble whitespace-pre-wrap">
                        {msg.workTaskSourceText || msg.text}
                      </div>
                      <div className="mobile-msg-meta">
                        <span>{formatClockTime(msg.createdAt)}</span>
                      </div>
                    </div>
                  )
                }

                if (msg.role === 'system') {
                  return (
                    <div
                      key={msg.id}
                      className="rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2 text-my-xs text-my-secondary"
                    >
                      {msg.text}
                    </div>
                  )
                }

                return (
                  <div key={msg.id} className="flex flex-col gap-1">
                    <div className="mobile-msg-assistant">
                      <MobileMarkdown text={msg.text} streaming={msg.streaming} />
                    </div>
                    <div className="mobile-msg-meta">
                      <span>{formatClockTime(msg.updatedAt || msg.createdAt)}</span>
                      {msg.streaming && <span>生成中…</span>}
                    </div>
                  </div>
                )
              })}

              {/* Running indicator when active run hasn't emitted assistant text yet */}
              {activeRun &&
                (!snapshot?.messages.length ||
                  snapshot.messages.at(-1)?.role === 'user') && (
                  <div className="flex items-center gap-2 text-my-xs text-my-secondary">
                    <Loader2 size={14} className="animate-spin text-my-info-text" aria-hidden="true" />
                    <span>桌面 Agent 正在思考并准备执行…</span>
                  </div>
                )}
            </div>
          )}
        </div>

        {/* Floating return-to-latest pill */}
        {!composingNewThread && !nearBottom && (
          <button
            type="button"
            className="mobile-return-latest"
            onClick={scrollToLatest}
          >
            <ArrowDown size={14} aria-hidden="true" />
            <span>回到最新消息</span>
          </button>
        )}
      </div>

      {/* Docked Pending Approval / User-Input Gate directly above Composer */}
      {!composingNewThread && activeThreadId && pendingReqs.length > 0 && (
        <div className="flex-none border-t border-my-line bg-my-canvas px-3 pt-2.5">
          <ApprovalCard
            key={`${pendingReqs[0].requestId}:${pendingReqs[0].generation}`}
            item={fromRuntimeRequest(pendingReqs[0], activeThreadId)}
            compact
            onRespondApproval={async ({ threadId, requestId, generation, decision, optionId }) =>
              sendThreadCommand(threadId, {
                type: 'runtime-request.respond',
                commandId: randomUuid(),
                threadId,
                requestId,
                generation,
                decision,
                ...(optionId ? { optionId } : {}),
              })
            }
            onRespondUserInput={async ({ threadId, requestId, generation, answers }) =>
              sendThreadCommand(threadId, {
                type: 'runtime-request.respond',
                commandId: randomUuid(),
                threadId,
                requestId,
                generation,
                answers,
              })
            }
          />
          {pendingReqs.length > 1 && (
            <div className="mt-1 text-center text-my-2xs text-my-tertiary tabular-nums">
              还有 {pendingReqs.length - 1} 项审批排队等待处理
            </div>
          )}
        </div>
      )}

      {/* Hero Mobile Composer (16px outer / 10px inner concentric) */}
      <div className="mobile-composer-dock" data-keyboard-open={keyboardOpen ? 'true' : undefined}>
        <div className="mobile-composer-surface">
          <textarea
            ref={textareaRef}
            rows={1}
            className="mobile-composer-input"
            placeholder={
              composingNewThread
                ? '描述你要桌面端执行的开发任务…'
                : activeRun
                  ? '输入追加说明，或点击右侧停止按钮…'
                  : '继续输入指令…'
            }
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            autoCorrect={codeFriendlyInput ? 'off' : 'on'}
            autoCapitalize={codeFriendlyInput ? 'off' : 'sentences'}
            spellCheck={!codeFriendlyInput}
            onKeyDown={(e) => {
              // Touch Enter inserts newline; external hardware keyboard Cmd/Ctrl+Enter submits
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSend()
              }
            }}
          />

          <div className="mobile-composer-toolbar">
            <div className="mobile-chip-strip min-w-0 flex-1">
              {composingNewThread && projects.length > 0 && (
                <button
                  type="button"
                  className="mobile-composer-pill"
                  onClick={() => {
                    haptics.impactLight()
                    setProjectSheetOpen(true)
                  }}
                >
                  <FolderGit2 size={12} className="shrink-0" aria-hidden="true" />
                  <span className="truncate">
                    {selectedProjectObj ? middleTruncate(selectedProjectObj.name, 14) : '选择工程'}
                  </span>
                </button>
              )}

              <button
                type="button"
                className="mobile-composer-pill"
                onClick={() => {
                  haptics.impactLight()
                  setModelSheetOpen(true)
                }}
              >
                <Cpu size={12} className="shrink-0" aria-hidden="true" />
                <span className="truncate">{middleTruncate(currentModelDisplay, 16)}</span>
              </button>

              {activeOptionEntries.length > 0 && (
                <button
                  type="button"
                  className="mobile-composer-pill"
                  onClick={() => {
                    haptics.impactLight()
                    setOptionSheetOpen(true)
                  }}
                >
                  <SlidersHorizontal size={12} className="shrink-0" aria-hidden="true" />
                  <span>参数</span>
                </button>
              )}

              <button
                type="button"
                className="mobile-composer-pill"
                data-risk={draftRuntimeMode === 'full-access' ? 'high' : undefined}
                onClick={() => {
                  haptics.impactLight()
                  setModeSheetOpen(true)
                }}
              >
                <Shield size={12} className="shrink-0" aria-hidden="true" />
                <span>{runtimeModeLabel(draftRuntimeMode)}</span>
              </button>

              <button
                type="button"
                className="mobile-composer-pill"
                aria-pressed={draftInteractionMode === 'plan'}
                onClick={() => void handleTogglePlanMode()}
              >
                <span>{draftInteractionMode === 'plan' ? '规划模式：开' : '规划模式'}</span>
              </button>
            </div>

            {activeRun && !draftText.trim() ? (
              <button
                type="button"
                className="mobile-composer-send"
                data-kind="stop"
                aria-label="停止当前执行"
                disabled={stopping}
                onClick={() => void handleStop()}
              >
                <Square size={15} aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                className="mobile-composer-send"
                aria-label="发送消息"
                disabled={sending || !draftText.trim()}
                onClick={() => void handleSend()}
              >
                {sending ? (
                  <Loader2 size={17} className="animate-spin" aria-hidden="true" />
                ) : (
                  <ArrowUp size={18} aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Project Picker BottomSheet (New Thread) */}
      <BottomSheet
        open={projectSheetOpen}
        onClose={() => setProjectSheetOpen(false)}
        title="选择工作区工程"
        subtitle="新对话将在所选本地目录中启动"
      >
        <div className="flex flex-col gap-1">
          {projects.map((proj) => {
            const selected = proj.projectId === newProjectId
            return (
              <button
                key={proj.projectId}
                type="button"
                className="mobile-sheet-option"
                data-selected={selected ? 'true' : undefined}
                onClick={() => {
                  haptics.impactLight()
                  setNewProjectId(proj.projectId)
                  setProjectSheetOpen(false)
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{proj.name}</span>
                  <span className="block truncate font-mono text-my-2xs text-my-tertiary">
                    {middleTruncate(proj.cwd, 42)}
                  </span>
                </span>
                {selected && <Check size={15} className="shrink-0 text-my-primary" aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      </BottomSheet>

      {/* Driver & Model Picker BottomSheet */}
      <BottomSheet
        open={modelSheetOpen}
        onClose={() => setModelSheetOpen(false)}
        title="选择驱动与模型"
        subtitle="同步桌面端已配置的 Agent 驱动目录"
      >
        <div className="flex flex-col gap-3">
          {drivers.length === 0 ? (
            <div className="py-6 text-center text-my-sm text-my-tertiary">
              桌面端尚未返回可用模型驱动
            </div>
          ) : (
            drivers.map((driver) => {
              const desc = driverDescriptors[driver.instanceId]
              const isCurrentDriver = driver.instanceId === selectedInstanceId
              return (
                <div key={driver.instanceId} className="flex flex-col gap-1">
                  <div className="mobile-section-label">
                    <span>{driver.displayName || driver.driverKind}</span>
                    {!desc && (
                      <button
                        type="button"
                        className="text-my-info-text"
                        onClick={() => void ensureDriverDescriptor(driver.instanceId)}
                      >
                        加载模型
                      </button>
                    )}
                  </div>
                  {desc ? (
                    desc.models.map((model) => {
                      const selected = isCurrentDriver && model.id === selectedModel
                      return (
                        <button
                          key={`${driver.instanceId}:${model.id}`}
                          type="button"
                          className="mobile-sheet-option"
                          data-selected={selected ? 'true' : undefined}
                          onClick={() => void handleSelectModel(driver.instanceId, model.id)}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{model.displayName}</span>
                            {model.id !== model.displayName && (
                              <span className="block truncate font-mono text-my-2xs text-my-tertiary">
                                {model.id}
                              </span>
                            )}
                          </span>
                          {selected && (
                            <Check size={15} className="shrink-0 text-my-primary" aria-hidden="true" />
                          )}
                        </button>
                      )
                    })
                  ) : (
                    <button
                      type="button"
                      className="mobile-sheet-option"
                      onClick={() => void ensureDriverDescriptor(driver.instanceId)}
                    >
                      <span>点击拉取该驱动下的模型列表</span>
                    </button>
                  )}
                </div>
              )
            })
          )}
        </div>
      </BottomSheet>

      {/* Model Options / Reasoning Effort Picker BottomSheet */}
      <BottomSheet
        open={optionSheetOpen}
        onClose={() => setOptionSheetOpen(false)}
        title="推理与运行参数"
        subtitle="调整当前模型的推理深度或扩展参数"
      >
        <div className="flex flex-col gap-3">
          {activeOptionEntries.map((opt) => {
            const current = String(selectedOptions[opt.id] ?? opt.current ?? '')
            return (
              <div key={opt.id} className="flex flex-col gap-1.5">
                <div className="mobile-section-label">{opt.label}</div>
                <div className="flex flex-col gap-1">
                  {opt.choices.map((choice) => {
                    const selected = current === choice.value
                    return (
                      <button
                        key={choice.value}
                        type="button"
                        className="mobile-sheet-option"
                        data-selected={selected ? 'true' : undefined}
                        onClick={() => {
                          haptics.impactLight()
                          setSelectedOptions((prev) => ({ ...prev, [opt.id]: choice.value }))
                        }}
                      >
                        <span className="truncate">{choice.label}</span>
                        {selected && (
                          <Check size={15} className="shrink-0 text-my-primary" aria-hidden="true" />
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      </BottomSheet>

      {/* Runtime Mode Picker BottomSheet */}
      <BottomSheet
        open={modeSheetOpen}
        onClose={() => setModeSheetOpen(false)}
        title="运行权限模式"
        subtitle="控制 Agent 执行命令与编辑文件时的审批策略"
      >
        <div className="flex flex-col gap-1.5">
          {RUNTIME_MODE_OPTIONS.map((opt) => {
            const selected = draftRuntimeMode === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                className="mobile-sheet-option"
                data-selected={selected ? 'true' : undefined}
                onClick={() => void handleSelectRuntimeMode(opt.id)}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span>{opt.label}</span>
                    {opt.highRisk && (
                      <span className="mobile-status-pill" data-tone="danger">
                        高权限
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-my-2xs text-my-tertiary">
                    {opt.description}
                  </span>
                </span>
                {selected && <Check size={15} className="shrink-0 text-my-primary" aria-hidden="true" />}
              </button>
            )
          })}
        </div>
      </BottomSheet>

      {/* Thread Actions BottomSheet */}
      <BottomSheet
        open={actionsSheetOpen}
        onClose={() => setActionsSheetOpen(false)}
        title="会话管理"
        subtitle={detail?.projectRoot ? middleTruncate(detail.projectRoot, 44) : undefined}
      >
        {thread && activeThreadId && (
          <div className="flex flex-col gap-2">
            {renameMode ? (
              <form
                className="mobile-card flex flex-col gap-2.5 p-3"
                onSubmit={async (e) => {
                  e.preventDefault()
                  const nextTitle = renameText.trim()
                  if (!nextTitle) return
                  const ok = await sendThreadCommand(activeThreadId, {
                    type: 'thread.rename',
                    commandId: randomUuid(),
                    threadId: activeThreadId,
                    title: nextTitle,
                  })
                  if (ok) {
                    haptics.notificationSuccess()
                    setRenameMode(false)
                    setActionsSheetOpen(false)
                  }
                }}
              >
                <input
                  type="text"
                  className="my-input w-full"
                  value={renameText}
                  onChange={(e) => setRenameText(e.target.value)}
                  autoFocus
                />
                <div className="flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setRenameMode(false)}>
                    取消
                  </Button>
                  <Button type="submit" variant="primary" size="sm">
                    保存标题
                  </Button>
                </div>
              </form>
            ) : (
              <>
                <button
                  type="button"
                  className="mobile-sheet-option"
                  onClick={async () => {
                    haptics.impactLight()
                    await sendThreadCommand(activeThreadId, {
                      type: 'thread.pin',
                      commandId: randomUuid(),
                      threadId: activeThreadId,
                      pinned: !thread.pinnedAt,
                    })
                    setActionsSheetOpen(false)
                  }}
                >
                  <span className="flex items-center gap-2">
                    <Pin size={15} aria-hidden="true" />
                    <span>{thread.pinnedAt ? '取消置顶会话' : '置顶会话'}</span>
                  </span>
                </button>

                <button
                  type="button"
                  className="mobile-sheet-option"
                  onClick={() => setRenameMode(true)}
                >
                  <span className="flex items-center gap-2">
                    <Edit3 size={15} aria-hidden="true" />
                    <span>重命名会话</span>
                  </span>
                </button>

                {latestRun && (
                  <button
                    type="button"
                    className="mobile-sheet-option"
                    onClick={() => {
                      setActionsSheetOpen(false)
                      setDiffSheetRunId(latestRun.id)
                    }}
                  >
                    <span className="flex items-center gap-2">
                      <FileDiff size={15} aria-hidden="true" />
                      <span>查看最近一轮变更 Diff</span>
                    </span>
                  </button>
                )}

                {activeRun && actionsRunId === activeRun.id && (
                  <button
                    type="button"
                    className="mobile-sheet-option text-my-danger-text"
                    disabled={stopping}
                    onClick={() => void handleStop(true)}
                  >
                    <span className="flex items-center gap-2">
                      <Square size={15} aria-hidden="true" />
                      <span>强制终止当前会话运行</span>
                    </span>
                  </button>
                )}

                <button
                  type="button"
                  className="mobile-sheet-option"
                  onClick={async () => {
                    haptics.impactMedium()
                    const ok = await sendThreadCommand(activeThreadId, {
                      type: 'thread.archive',
                      commandId: randomUuid(),
                      threadId: activeThreadId,
                      archived: !thread.archivedAt,
                    })
                    if (ok) {
                      setActionsSheetOpen(false)
                      closeThread()
                    }
                  }}
                >
                  <span className="flex items-center gap-2">
                    <Archive size={15} aria-hidden="true" />
                    <span>{thread.archivedAt ? '取消归档' : '归档此会话'}</span>
                  </span>
                </button>
              </>
            )}
          </div>
        )}
      </BottomSheet>
    </div>
  )
}
