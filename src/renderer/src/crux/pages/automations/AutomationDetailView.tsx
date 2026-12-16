import { useEffect, useMemo, useState, type JSX } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Copy,
  FolderOpen,
  MoreHorizontal,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Terminal,
  Trash2,
  Unlink,
} from 'lucide-react'
import type {
  CruxAgent,
  CruxAutomation,
  CruxAutomationExecutionConfig,
  CruxAutomationPermissionMode,
  CruxAutomationThreadMode,
  CruxAutomationTriggerKind,
  CruxAutomationWorkspaceMode,
  CruxCrew,
  CruxMember,
  CruxProject,
  CruxTaskStatus,
} from '@shared/crux'
import {
  AUTOMATION_TIME_LIMIT_OPTIONS,
  DEFAULT_AUTOMATION_TIME_LIMIT_MINUTES,
  DEFAULT_PRECHECK_TIMEOUT_SECONDS,
  PERMISSION_MODE_META,
  type AutomationStarterTemplate,
} from '@shared/crux-automation-runtime'
import {
  DEFAULT_AUTOMATION_SCHEDULE,
  describeScheduleProblem,
  formatDurationMs,
  formatRelativeCountdown,
  formatSchedulePreview,
  nextAutomationRuns,
  normalizeAutomationSchedule,
  validateAutomationSchedule,
  type CruxAutomationSchedule,
} from '@shared/crux-automation-schedule'
import { api } from '../../../api'
import { confirmDialog } from '../../../components/Dialogs'
import { Button, DisclosureGrid, Dropdown, DropdownItem, Switch, Tooltip } from '../../../my/ui'
import { openFocusedConversationInHome } from '../../execution/navigation'
import { statusDisplayName, useCrux } from '../../store'
import { Field, Select, inputClass, textareaClass } from '../../ui'
import { RunHistoryPanel, runOutcomeMeta } from './RunHistoryPanel'
import { ScheduleBuilder } from './ScheduleBuilder'
import type { AutomationRuntimeController } from './useAutomationRuntime'

const TRIGGER_KIND_OPTIONS: ReadonlyArray<{ readonly value: CruxAutomationTriggerKind; readonly label: string }> = [
  { value: 'schedule', label: '定时计划' },
  { value: 'task_created', label: '新任务创建' },
  { value: 'task_status', label: '状态变更' },
  { value: 'comment', label: '评论关键词' },
]

const PERMISSION_LEVELS: readonly CruxAutomationPermissionMode[] = [
  'approval-required',
  'auto-accept-edits',
  'auto',
  'full-access',
]

function basenameOf(rawPath: string): string {
  const cleaned = rawPath.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || rawPath
}

interface DraftValues {
  readonly name: string
  readonly enabled: boolean
  readonly triggerKind: CruxAutomationTriggerKind
  readonly triggerValue: string
  readonly schedule: CruxAutomationSchedule
  readonly targetValue: string
  readonly projectId: string
  readonly instruction: string
  readonly workspaceMode: CruxAutomationWorkspaceMode
  readonly workingDirectory: string
  readonly engineInstanceId: string
  readonly modelId: string
  readonly runtimeMode: CruxAutomationPermissionMode
  readonly interactionMode: 'default' | 'plan'
  readonly threadMode: CruxAutomationThreadMode
  readonly timeLimitMinutes: number
  readonly precheckCommand: string
  readonly precheckTimeoutSeconds: number
  readonly writeBackTaskComment: boolean
  readonly notifyInbox: boolean
  readonly clearBoundThread: boolean
}

function buildInitialDraft(args: {
  existing: CruxAutomation | null
  template: AutomationStarterTemplate | null
  duplicateFrom: CruxAutomation | null
  statuses: readonly CruxTaskStatus[]
  agents: readonly CruxAgent[]
  members: readonly CruxMember[]
}): DraftValues {
  const source = args.existing ?? args.duplicateFrom
  const defaultTarget = args.agents[0]
    ? `agent:${args.agents[0].id}`
    : args.members[0]
      ? `member:${args.members[0].id}`
      : 'none:'

  if (source) {
    const schedule = normalizeAutomationSchedule(source.trigger) ?? DEFAULT_AUTOMATION_SCHEDULE
    const exec = source.execution
    return {
      name: args.duplicateFrom ? `${source.name}（副本）` : source.name,
      enabled: args.duplicateFrom ? false : source.enabled,
      triggerKind: source.trigger.kind,
      triggerValue: source.trigger.value ?? (source.trigger.kind === 'task_status' ? args.statuses[0]?.id ?? '' : ''),
      schedule: structuredClone(schedule),
      targetValue: `${source.target.kind}:${source.target.id ?? ''}`,
      projectId: source.projectId ?? '',
      instruction: source.instruction ?? '',
      workspaceMode: exec?.workspaceMode ?? 'managed',
      workingDirectory: exec?.workingDirectory ?? '',
      engineInstanceId: exec?.engineInstanceId ?? '',
      modelId: exec?.modelId ?? '',
      runtimeMode: exec?.runtimeMode ?? 'approval-required',
      interactionMode: exec?.interactionMode ?? 'default',
      threadMode: exec?.threadMode ?? 'new_thread',
      timeLimitMinutes: exec?.timeLimitMinutes ?? DEFAULT_AUTOMATION_TIME_LIMIT_MINUTES,
      precheckCommand: exec?.precheckCommand ?? '',
      precheckTimeoutSeconds: exec?.precheckTimeoutSeconds ?? DEFAULT_PRECHECK_TIMEOUT_SECONDS,
      writeBackTaskComment: exec?.writeBackTaskComment ?? true,
      notifyInbox: exec?.notifyInbox ?? true,
      clearBoundThread: false,
    }
  }

  if (args.template) {
    const tpl = args.template
    const schedule = normalizeAutomationSchedule(tpl.trigger) ?? DEFAULT_AUTOMATION_SCHEDULE
    const exec = tpl.execution
    return {
      name: tpl.name,
      enabled: true,
      triggerKind: tpl.trigger.kind,
      triggerValue: tpl.trigger.value ?? (tpl.trigger.kind === 'task_status' ? args.statuses[0]?.id ?? '' : ''),
      schedule: structuredClone(schedule),
      targetValue: defaultTarget,
      projectId: '',
      instruction: tpl.instruction,
      workspaceMode: exec.workspaceMode ?? 'managed',
      workingDirectory: exec.workingDirectory ?? '',
      engineInstanceId: exec.engineInstanceId ?? '',
      modelId: exec.modelId ?? '',
      runtimeMode: exec.runtimeMode ?? 'approval-required',
      interactionMode: exec.interactionMode ?? 'default',
      threadMode: exec.threadMode ?? 'new_thread',
      timeLimitMinutes: exec.timeLimitMinutes ?? DEFAULT_AUTOMATION_TIME_LIMIT_MINUTES,
      precheckCommand: exec.precheckCommand ?? '',
      precheckTimeoutSeconds: exec.precheckTimeoutSeconds ?? DEFAULT_PRECHECK_TIMEOUT_SECONDS,
      writeBackTaskComment: exec.writeBackTaskComment ?? true,
      notifyInbox: exec.notifyInbox ?? true,
      clearBoundThread: false,
    }
  }

  return {
    name: '',
    enabled: true,
    triggerKind: 'schedule',
    triggerValue: '09:00',
    schedule: structuredClone(DEFAULT_AUTOMATION_SCHEDULE),
    targetValue: defaultTarget,
    projectId: '',
    instruction: '',
    workspaceMode: 'managed',
    workingDirectory: '',
    engineInstanceId: '',
    modelId: '',
    runtimeMode: 'approval-required',
    interactionMode: 'default',
    threadMode: 'new_thread',
    timeLimitMinutes: DEFAULT_AUTOMATION_TIME_LIMIT_MINUTES,
    precheckCommand: '',
    precheckTimeoutSeconds: DEFAULT_PRECHECK_TIMEOUT_SECONDS,
    writeBackTaskComment: true,
    notifyInbox: true,
    clearBoundThread: false,
  }
}

export interface AutomationDetailViewProps {
  readonly spaceId: string
  readonly existing: CruxAutomation | null
  readonly template: AutomationStarterTemplate | null
  readonly duplicateFrom: CruxAutomation | null
  readonly statuses: readonly CruxTaskStatus[]
  readonly projects: readonly CruxProject[]
  readonly agents: readonly CruxAgent[]
  readonly crews: readonly CruxCrew[]
  readonly members: readonly CruxMember[]
  readonly runtime: AutomationRuntimeController
  readonly onBack: () => void
  readonly onCreated: (automationId: string) => void
  readonly onDuplicate: (automation: CruxAutomation) => void
}

export function AutomationDetailView({
  spaceId,
  existing,
  template,
  duplicateFrom,
  statuses,
  projects,
  agents,
  crews,
  members,
  runtime,
  onBack,
  onCreated,
  onDuplicate,
}: AutomationDetailViewProps): JSX.Element {
  const runCrux = useCrux((s) => s.run)
  const busy = useCrux((s) => s.busy)
  const shared = useCrux((s) => s.workspaceContext.state !== 'local')

  const initialDraft = useMemo(
    () => buildInitialDraft({ existing, template, duplicateFrom, statuses, agents, members }),
    // 仅在切换目标实体/模板时重建初始草稿
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [existing?.id, template?.id, duplicateFrom?.id],
  )

  const [draft, setDraft] = useState<DraftValues>(initialDraft)
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() => Boolean(initialDraft.precheckCommand))
  const [saving, setSaving] = useState(false)
  const [runningNow, setRunningNow] = useState(false)
  const [stoppingNow, setStoppingNow] = useState(false)

  // 当已有规则在外部刷新（如启停开关）且用户未修改对应字段时同步 enabled 状态
  useEffect(() => {
    if (!existing) return
    setDraft((prev) => (prev.enabled === existing.enabled ? prev : { ...prev, enabled: existing.enabled }))
  }, [existing?.enabled, existing])

  // 打开已有规则详情页时自动清除该规则的未读标记
  const unseenCount = useMemo(
    () => (existing ? existing.runs.filter((item) => item.seen === false).length : 0),
    [existing],
  )
  useEffect(() => {
    if (!existing || unseenCount === 0) return
    void runtime.markSeen({ automationId: existing.id })
  }, [existing, unseenCount, runtime])

  // 加载本机可用引擎与模型列表
  const engineQueryCwd =
    draft.workspaceMode === 'repo' && draft.workingDirectory.trim()
      ? draft.workingDirectory.trim()
      : undefined
  useEffect(() => {
    if (!runtime.desktopCapable) return
    void runtime.refreshEngines(engineQueryCwd, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime.desktopCapable, engineQueryCwd])

  // Escape 快速返回列表（输入框/文本域中不拦截）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }
      onBack()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onBack])

  const patch = <K extends keyof DraftValues>(key: K, value: DraftValues[K]): void => {
    setDraft((prev) => ({ ...prev, [key]: value }))
  }

  const targetKind = draft.targetValue.split(':')[0] as 'agent' | 'crew' | 'member' | 'none'
  const isAgentTarget = targetKind === 'agent' || targetKind === 'crew'
  const isEventTrigger = draft.triggerKind !== 'schedule'

  const dirty = useMemo(
    () => !existing || JSON.stringify(draft) !== JSON.stringify(initialDraft),
    [existing, draft, initialDraft],
  )

  const liveRun = existing ? runtime.activeByAutomationId.get(existing.id) : undefined

  const scheduleUnchanged = Boolean(
    existing &&
    existing.trigger.kind === 'schedule' &&
    draft.triggerKind === 'schedule' &&
    JSON.stringify(normalizeAutomationSchedule(existing.trigger)) === JSON.stringify(draft.schedule),
  )

  const validationError = useMemo(() => {
    if (!draft.name.trim()) return '请填写自动化名称'
    if (draft.triggerKind === 'schedule') {
      const problem = validateAutomationSchedule(draft.schedule, runtime.nowMs, undefined, {
        allowPastOnce: scheduleUnchanged || !draft.enabled,
      })
      if (problem) return describeScheduleProblem(problem)
    } else if (draft.triggerKind === 'task_status' && !draft.triggerValue) {
      return '请选择触发的任务状态'
    } else if (draft.triggerKind === 'comment' && !draft.triggerValue.trim()) {
      return '请填写评论触发关键词'
    }
    if (isAgentTarget && !draft.instruction.trim()) {
      return '请填写交给 Agent 执行的具体指令'
    }
    if (isAgentTarget && draft.workspaceMode === 'repo' && !draft.workingDirectory.trim()) {
      return '请选择或填写本机项目目录'
    }
    return null
  }, [draft, runtime.nowMs, scheduleUnchanged, isAgentTarget])

  const selectedEngine = useMemo(
    () => runtime.engines.find((item) => item.instanceId === draft.engineInstanceId),
    [runtime.engines, draft.engineInstanceId],
  )

  const nextRunAt = useMemo(() => {
    if (!existing || !existing.enabled || existing.trigger.kind !== 'schedule') return null
    const schedule = normalizeAutomationSchedule(existing.trigger)
    if (!schedule) return null
    const after = Math.max(existing.checkedThrough ?? 0, runtime.nowMs)
    return nextAutomationRuns(schedule, after, { count: 1 })[0]?.at ?? null
  }, [existing, runtime.nowMs])

  const promptStats = useMemo(() => {
    const text = draft.instruction
    const lines = text ? text.split(/\r?\n/).length : 0
    return { lines, chars: text.length }
  }, [draft.instruction])

  const submit = async (): Promise<void> => {
    if (validationError || saving) return
    const [kind, id] = draft.targetValue.split(':') as ['agent' | 'crew' | 'member' | 'none', string]
    const execution: CruxAutomationExecutionConfig | undefined = isAgentTarget
      ? {
          workspaceMode: draft.workspaceMode,
          ...(draft.workspaceMode === 'repo' && draft.workingDirectory.trim()
            ? { workingDirectory: draft.workingDirectory.trim() }
            : {}),
          ...(draft.engineInstanceId ? { engineInstanceId: draft.engineInstanceId } : {}),
          ...(draft.modelId ? { modelId: draft.modelId } : {}),
          runtimeMode: draft.runtimeMode,
          interactionMode: draft.interactionMode,
          threadMode: draft.threadMode,
          timeLimitMinutes: draft.timeLimitMinutes,
          ...(draft.precheckCommand.trim() ? { precheckCommand: draft.precheckCommand.trim() } : {}),
          ...(draft.precheckCommand.trim() ? { precheckTimeoutSeconds: draft.precheckTimeoutSeconds } : {}),
          writeBackTaskComment: draft.writeBackTaskComment,
          notifyInbox: draft.notifyInbox,
        }
      : { notifyInbox: draft.notifyInbox }

    const beforeIds = new Set(useCrux.getState().snapshot?.automations.map((a) => a.id) ?? [])
    setSaving(true)
    try {
      const result = await runCrux(existing ? '保存自动化' : '创建自动化', () =>
        api.crux.saveAutomation({
          id: existing?.id,
          spaceId: existing?.spaceId ?? spaceId,
          name: draft.name.trim(),
          enabled: draft.enabled,
          trigger:
            draft.triggerKind === 'schedule'
              ? { kind: 'schedule', schedule: draft.schedule }
              : {
                  kind: draft.triggerKind,
                  ...(draft.triggerKind === 'task_status' || draft.triggerKind === 'comment'
                    ? { value: draft.triggerValue.trim() }
                    : {}),
                },
          target: { kind, ...(id ? { id } : {}) },
          instruction: draft.instruction.trim() || undefined,
          projectId: draft.projectId || undefined,
          execution,
          ...(draft.clearBoundThread ? { clearBoundThread: true } : {}),
        }),
      )
      if (result?.ok) {
        if (!existing) {
          const created = result.data.automations.find((item) => !beforeIds.has(item.id))
          if (created) {
            onCreated(created.id)
          } else {
            onBack()
          }
        } else {
          setDraft((prev) => ({ ...prev, clearBoundThread: false }))
        }
      }
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (!existing) return
    const ok = await confirmDialog({
      title: `删除自动化「${existing.name}」？`,
      message: '删除后该规则将停止触发，运行记录一并移除（已生成的历史对话保留在对话列表中）。',
      confirmText: '删除规则',
      danger: true,
    })
    if (!ok) return
    const res = await runCrux('删除自动化', () => api.crux.removeAutomation({ id: existing.id }))
    if (res?.ok) onBack()
  }

  const handleRunNow = async (): Promise<void> => {
    if (!existing || runningNow) return
    setRunningNow(true)
    try {
      await runtime.runNow(existing.id)
    } finally {
      setRunningNow(false)
    }
  }

  const handleStopNow = async (): Promise<void> => {
    if (!existing || !liveRun || stoppingNow) return
    setStoppingNow(true)
    try {
      await runtime.stopRun(existing.id, liveRun.runId)
    } finally {
      setStoppingNow(false)
    }
  }

  const openActiveConversation = (): void => {
    if (!existing || !liveRun?.threadId || !liveRun.threadCwd) return
    openFocusedConversationInHome({
      threadId: liveRun.threadId,
      cwd: liveRun.threadCwd,
      source: liveRun.threadSource ?? 'work',
      ...(existing.target.kind === 'agent' && existing.target.id ? { agentId: existing.target.id } : {}),
      title: `自动化 · ${existing.name}`,
    })
  }

  const elapsedMs = liveRun ? Math.max(0, runtime.nowMs - Date.parse(liveRun.startedAt)) : 0

  return (
    <div className="auto-detail-shell">
      {/* 顶部操作条 */}
      <header className="auto-detail-bar">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft size={14} />
          <span>自动化</span>
        </Button>

        <span className="my-toolbar-divider" aria-hidden="true" />

        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <input
            type="text"
            aria-label="自动化规则名称"
            className="auto-title-input"
            placeholder="输入自动化规则名称，例如：早间受阻任务梳理"
            value={draft.name}
            autoFocus={!existing && !template && !duplicateFrom}
            onChange={(event) => patch('name', event.target.value)}
          />
          {existing ? (
            liveRun ? (
              <span
                className="auto-status-pill shrink-0 tabular-nums"
                data-tone={liveRun.outcome === 'waiting_approval' ? 'warning' : 'info'}
              >
                {runOutcomeMeta(liveRun.outcome).label}
                {elapsedMs > 0 ? ` · ${formatDurationMs(elapsedMs)}` : ''}
              </span>
            ) : (
              <span className="hidden shrink-0 text-my-xs tabular-nums text-my-tertiary sm:inline">
                {!existing.enabled
                  ? '已暂停'
                  : nextRunAt !== null
                    ? `下次 ${formatSchedulePreview(nextRunAt, runtime.nowMs)}（${formatRelativeCountdown(nextRunAt, runtime.nowMs)}）`
                    : '事件监听中'}
              </span>
            )
          ) : (
            <span className="shrink-0 rounded-my-base bg-my-layer-1 px-2 py-0.5 text-my-2xs text-my-tertiary">
              {template ? '来自示例 · 未保存' : duplicateFrom ? '副本草稿 · 未保存' : '新建规则 · 未保存'}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {existing && (
            <>
              {liveRun ? (
                <>
                  {liveRun.threadId && liveRun.threadCwd && (
                    <Button size="sm" variant="surface" onClick={openActiveConversation}>
                      <span>{liveRun.outcome === 'waiting_approval' ? '前往审批' : '查看运行中会话'}</span>
                      <ArrowUpRight size={13} />
                    </Button>
                  )}
                  <Button size="sm" variant="outline" disabled={stoppingNow} onClick={() => void handleStopNow()}>
                    <Square size={12} />
                    <span>{stoppingNow ? '停止中…' : '停止'}</span>
                  </Button>
                </>
              ) : (
                <Button
                  size="sm"
                  variant="surface"
                  disabled={busy || runningNow}
                  onClick={() => void handleRunNow()}
                >
                  <Play size={13} />
                  <span>{runningNow ? '启动中…' : '立即运行'}</span>
                </Button>
              )}

              <Switch
                checked={existing.enabled}
                label=""
                onChange={(enabled) => {
                  patch('enabled', enabled)
                  void runCrux('切换自动化状态', () => api.crux.toggleAutomation({ id: existing.id, enabled }))
                }}
              />

              <Dropdown
                align="right"
                width={156}
                trigger={({ toggle, open }) => (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label="更多操作"
                    aria-expanded={open}
                    onClick={toggle}
                  >
                    <MoreHorizontal size={14} />
                  </Button>
                )}
              >
                {(close) => (
                  <>
                    <DropdownItem
                      onClick={() => {
                        close()
                        onDuplicate(existing)
                      }}
                    >
                      <Copy size={13} />
                      <span>复制为新规则</span>
                    </DropdownItem>
                    <DropdownItem
                      danger
                      onClick={() => {
                        close()
                        void handleDelete()
                      }}
                    >
                      <Trash2 size={13} />
                      <span>删除规则</span>
                    </DropdownItem>
                  </>
                )}
              </Dropdown>
            </>
          )}

          {(!existing || dirty) && (
            <>
              {existing && (
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(initialDraft)}>
                  重置
                </Button>
              )}
              {!existing && (
                <Button size="sm" variant="ghost" disabled={saving} onClick={onBack}>
                  取消
                </Button>
              )}
              {validationError ? (
                <Tooltip label={validationError} wrap>
                  <span className="my-tooltip-anchor inline-flex">
                    <Button size="sm" variant="primary" disabled>
                      {existing ? '保存更改' : '创建自动化'}
                    </Button>
                  </span>
                </Tooltip>
              ) : (
                <Button size="sm" variant="primary" disabled={saving || busy} onClick={() => void submit()}>
                  {saving ? '保存中…' : existing ? '保存更改' : '创建自动化'}
                </Button>
              )}
            </>
          )}
        </div>
      </header>

      {/* 等待审批横幅 */}
      {existing && liveRun?.outcome === 'waiting_approval' && (
        <div role="status" className="auto-approval-banner">
          <ShieldAlert size={16} className="shrink-0 text-my-warning-text" />
          <div className="min-w-0 flex-1">
            <div className="text-my-xs font-medium text-my-primary">本次运行正在等待你的权限批准</div>
            <p className="text-my-2xs text-my-secondary">
              Agent 请求执行超出当前规则权限范围的操作；在审批完成前，该规则的后续计划触发会被自动跳过。
            </p>
          </div>
          {liveRun.threadId && liveRun.threadCwd && (
            <Button size="sm" variant="soft" onClick={openActiveConversation}>
              <span>打开会话审批</span>
              <ArrowUpRight size={13} />
            </Button>
          )}
        </div>
      )}

      {/* 双栏主体：左侧配置卡片，右侧实时运行记录 */}
      <div className="auto-detail-scroller my-scrollbar">
        <div className="auto-detail-grid">
          <div className="auto-config-column">
            {/* 1. 触发条件 */}
            <section className="auto-section-card">
              <header className="auto-section-head">
                <h2 className="text-my-sm font-medium text-my-primary">触发条件</h2>
                <span className="text-my-2xs text-my-tertiary">
                  {draft.triggerKind === 'schedule'
                    ? shared
                      ? '按团队服务时区触发'
                      : `按本机时区（${runtime.state.timeZone}）触发`
                    : '在当前空间发生匹配事件时触发'}
                </span>
              </header>
              <div className="auto-section-body space-y-4">
                <div className="my-segmented my-segmented-sm w-fit" role="tablist" aria-label="触发类型">
                  {TRIGGER_KIND_OPTIONS.map((opt) => {
                    const active = draft.triggerKind === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          patch('triggerKind', opt.value)
                          if (opt.value === 'task_status' && !statuses.some((s) => s.id === draft.triggerValue)) {
                            patch('triggerValue', statuses[0]?.id ?? '')
                          } else if (opt.value === 'comment' && !draft.triggerValue.trim()) {
                            patch('triggerValue', '@review')
                          }
                        }}
                        className={`my-segment ${active ? 'is-active' : ''}`}
                      >
                        {opt.label}
                      </button>
                    )
                  })}
                </div>

                {draft.triggerKind === 'schedule' ? (
                  <ScheduleBuilder
                    value={draft.schedule}
                    onChange={(next) => patch('schedule', next)}
                    nowMs={runtime.nowMs}
                    allowPastOnce={scheduleUnchanged || !draft.enabled}
                  />
                ) : (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {draft.triggerKind === 'task_status' && (
                      <Field label="当任务进入状态">
                        <Select
                          className="w-full"
                          value={draft.triggerValue}
                          onChange={(val) => patch('triggerValue', val)}
                          options={statuses.map((s) => ({ value: s.id, label: statusDisplayName(s) }))}
                        />
                      </Field>
                    )}
                    {draft.triggerKind === 'comment' && (
                      <Field label="评论包含关键词" hint="区分具体标记词，如 @review、@qa">
                        <input
                          className={inputClass}
                          value={draft.triggerValue}
                          onChange={(event) => patch('triggerValue', event.target.value)}
                          placeholder="@review"
                        />
                      </Field>
                    )}
                    {draft.triggerKind === 'task_created' && (
                      <Field label="触发事件">
                        <input className={inputClass} value="空间内创建任意新任务" readOnly disabled />
                      </Field>
                    )}
                    <Field label="限定专项范围（可选）">
                      <Select
                        className="w-full"
                        value={draft.projectId}
                        onChange={(val) => patch('projectId', val)}
                        options={[
                          { value: '', label: '当前空间全部任务' },
                          ...projects
                            .filter((p) => p.status !== 'archived')
                            .map((p) => ({ value: p.id, label: p.name })),
                        ]}
                      />
                    </Field>
                  </div>
                )}
              </div>
            </section>

            {/* 2. 执行对象与指令 */}
            <section className="auto-section-card">
              <header className="auto-section-head">
                <h2 className="text-my-sm font-medium text-my-primary">执行对象与指令</h2>
                <span className="text-my-2xs tabular-nums text-my-tertiary">
                  {promptStats.lines} 行 · {promptStats.chars} 字
                </span>
              </header>
              <div className="auto-section-body space-y-3.5">
                <Field label="交给谁执行">
                  <Select
                    className="w-full"
                    value={draft.targetValue}
                    onChange={(val) => patch('targetValue', val)}
                    options={[
                      ...agents.map((a) => ({ value: `agent:${a.id}`, label: `Agent · ${a.name}` })),
                      ...crews.map((c) => ({ value: `crew:${c.id}`, label: `小队 · ${c.name}` })),
                      ...members.map((m) => ({ value: `member:${m.id}`, label: `成员 · ${m.name}（收件箱提醒）` })),
                      { value: 'none:', label: '不指定（仅记录触发）' },
                    ]}
                  />
                </Field>

                <Field
                  label={isAgentTarget ? '执行指令（Prompt）' : '提醒内容'}
                  hint={
                    isAgentTarget
                      ? isEventTrigger
                        ? '触发时自动附带该任务的正文、验收标准和最近评论，无需重复粘贴。'
                        : '触发时自动附带当前空间的未完成/受阻/高优任务摘要与所选工作目录上下文。'
                      : '触发时发送至目标成员收件箱。'
                  }
                >
                  <textarea
                    className={textareaClass}
                    style={{ minHeight: '128px' }}
                    value={draft.instruction}
                    onChange={(event) => patch('instruction', event.target.value)}
                    placeholder={
                      isAgentTarget
                        ? '清晰描述每次触发时 Agent 要检查什么、产出什么格式、哪些事情不要自动做…'
                        : '输入要推送给成员的提醒内容…'
                    }
                  />
                </Field>
              </div>
            </section>

            {/* 3. 运行环境、权限与交付（仅 Agent / 小队目标可见） */}
            {isAgentTarget && (
              <section className="auto-section-card">
                <header className="auto-section-head">
                  <h2 className="text-my-sm font-medium text-my-primary">运行环境与权限</h2>
                  <span className="text-my-2xs text-my-tertiary">只在你授予的目录和权限范围内行事</span>
                </header>
                <div className="auto-section-body space-y-4">
                  {/* 工作目录 */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="my-item-title">工作目录</div>
                        <div className="my-item-description">
                          文档梳理选托管工作区；代码检查、跑测试或改仓库选本机项目目录。
                        </div>
                      </div>
                      <div className="my-segmented my-segmented-sm" role="tablist" aria-label="工作目录模式">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={draft.workspaceMode === 'managed'}
                          onClick={() => patch('workspaceMode', 'managed')}
                          className={`my-segment ${draft.workspaceMode === 'managed' ? 'is-active' : ''}`}
                        >
                          托管工作区
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={draft.workspaceMode === 'repo'}
                          onClick={() => patch('workspaceMode', 'repo')}
                          className={`my-segment ${draft.workspaceMode === 'repo' ? 'is-active' : ''}`}
                        >
                          本机项目目录
                        </button>
                      </div>
                    </div>

                    {draft.workspaceMode === 'repo' && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <input
                            className={`${inputClass} flex-1 font-mono text-my-xs`}
                            value={draft.workingDirectory}
                            onChange={(event) => patch('workingDirectory', event.target.value)}
                            placeholder="选择或输入本机项目根目录绝对路径"
                          />
                          {runtime.desktopCapable && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                void runtime.pickDirectory().then((picked) => {
                                  if (picked) patch('workingDirectory', picked)
                                })
                              }}
                            >
                              <FolderOpen size={13} />
                              <span>选择目录</span>
                            </Button>
                          )}
                        </div>
                        {runtime.state.recentDirectories.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-my-2xs text-my-tertiary">最近项目：</span>
                            {runtime.state.recentDirectories.slice(0, 5).map((dir) => (
                              <button
                                key={dir}
                                type="button"
                                title={dir}
                                onClick={() => patch('workingDirectory', dir)}
                                className={`auto-dir-chip ${draft.workingDirectory === dir ? 'is-selected' : ''}`}
                              >
                                {basenameOf(dir)}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 引擎与模型 */}
                  {runtime.desktopCapable && (
                    <div className="grid grid-cols-1 gap-3 border-t border-my-line pt-3.5 sm:grid-cols-2">
                      <Field label="执行引擎">
                        <div className="flex items-center gap-1.5">
                          <Select
                            className="min-w-0 flex-1"
                            value={draft.engineInstanceId}
                            onChange={(val) => {
                              patch('engineInstanceId', val)
                              patch('modelId', '')
                            }}
                            options={[
                              { value: '', label: '自动匹配目标 Agent 引擎' },
                              ...runtime.engines.map((engine) => ({
                                value: engine.instanceId,
                                label: engine.unavailableReason
                                  ? `${engine.displayName}（不可用）`
                                  : engine.displayName,
                              })),
                            ]}
                          />
                          <Tooltip label="刷新引擎与模型">
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label="刷新引擎列表"
                              disabled={runtime.enginesLoading}
                              onClick={() => void runtime.refreshEngines(engineQueryCwd, true)}
                            >
                              <RefreshCw size={13} className={runtime.enginesLoading ? 'animate-spin' : undefined} />
                            </Button>
                          </Tooltip>
                        </div>
                      </Field>

                      <Field label="模型">
                        <Select
                          className="w-full"
                          disabled={!selectedEngine || selectedEngine.models.length === 0}
                          value={draft.modelId}
                          onChange={(val) => patch('modelId', val)}
                          options={[
                            {
                              value: '',
                              label: selectedEngine?.selectedModel
                                ? `默认（${selectedEngine.selectedModel}）`
                                : '使用引擎默认模型',
                            },
                            ...(selectedEngine?.models ?? []).map((model) => ({
                              value: model.id,
                              label: model.displayName,
                            })),
                          ]}
                        />
                      </Field>
                      {runtime.enginesError && (
                        <p className="text-my-2xs text-my-danger-text sm:col-span-2">{runtime.enginesError}</p>
                      )}
                    </div>
                  )}

                  {/* 权限边界 */}
                  <div className="space-y-2 border-t border-my-line pt-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="my-item-title">无人值守权限上限</div>
                        <div className="my-item-description">超出上限的操作会自动暂停并通知你到会话中批准。</div>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="权限档位">
                      {PERMISSION_LEVELS.map((mode) => {
                        const meta = PERMISSION_MODE_META[mode]
                        const selected = draft.runtimeMode === mode
                        return (
                          <button
                            key={mode}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            onClick={() => patch('runtimeMode', mode)}
                            className="auto-perm-option"
                            data-selected={selected || undefined}
                            data-danger={meta.danger || undefined}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="my-item-title">{meta.label}</span>
                              <span className="auto-radio-dot" data-selected={selected || undefined} />
                            </div>
                            <p className="my-item-description mt-0.5 text-left">{meta.description}</p>
                          </button>
                        )
                      })}
                    </div>

                    {draft.runtimeMode === 'full-access' && (
                      <div role="note" className="auto-danger-note">
                        <AlertTriangle size={14} className="shrink-0" />
                        <span>
                          完全访问模式下，自动化会在无人值守时直接修改文件与执行终端命令；建议仅在已做 Git 隔离或可信项目目录启用。
                        </span>
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-3 pt-1">
                      <div>
                        <div className="my-item-title">只读分析模式（Plan）</div>
                        <div className="my-item-description">
                          强制 Agent 仅阅读检索与输出方案/报告，不尝试直接写代码。
                        </div>
                      </div>
                      <Switch
                        checked={draft.interactionMode === 'plan'}
                        label=""
                        onChange={(on) => patch('interactionMode', on ? 'plan' : 'default')}
                      />
                    </div>
                  </div>

                  {/* 会话策略与超时 */}
                  <div className="space-y-3 border-t border-my-line pt-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="my-item-title">会话策略</div>
                        <div className="my-item-description">
                          每次新建会话可避免历史干扰；复用同一会话适合持续日报或周报追踪。
                        </div>
                      </div>
                      <div className="my-segmented my-segmented-sm" role="tablist" aria-label="会话策略">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={draft.threadMode === 'new_thread'}
                          onClick={() => patch('threadMode', 'new_thread')}
                          className={`my-segment ${draft.threadMode === 'new_thread' ? 'is-active' : ''}`}
                        >
                          每次新建会话
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={draft.threadMode === 'continue'}
                          onClick={() => patch('threadMode', 'continue')}
                          className={`my-segment ${draft.threadMode === 'continue' ? 'is-active' : ''}`}
                        >
                          复用同一会话
                        </button>
                      </div>
                    </div>

                    {existing?.boundThreadId && draft.threadMode === 'continue' && !draft.clearBoundThread && (
                      <div className="flex items-center justify-between gap-2 rounded-my-base bg-my-layer-3 px-3 py-2 text-my-xs text-my-secondary">
                        <span className="truncate">当前已绑定续聊会话，下次运行将继续追加到该线程。</span>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => patch('clearBoundThread', true)}
                        >
                          <Unlink size={12} />
                          <span>解绑重开</span>
                        </Button>
                      </div>
                    )}

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <Field label="单次超时上限" hint="超时自动中止，防止无人值守卡死">
                        <Select
                          className="w-full"
                          value={String(draft.timeLimitMinutes)}
                          onChange={(val) => patch('timeLimitMinutes', Number(val) || DEFAULT_AUTOMATION_TIME_LIMIT_MINUTES)}
                          options={AUTOMATION_TIME_LIMIT_OPTIONS.map((minutes) => ({
                            value: String(minutes),
                            label: minutes >= 60 ? `${minutes / 60} 小时` : `${minutes} 分钟`,
                          }))}
                        />
                      </Field>
                    </div>

                    {isEventTrigger && (
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="my-item-title">自动写回任务评论</div>
                          <div className="my-item-description">执行完成后把 Agent 结论摘要回写到触发任务的评论区。</div>
                        </div>
                        <Switch
                          checked={draft.writeBackTaskComment}
                          label=""
                          onChange={(on) => patch('writeBackTaskComment', on)}
                        />
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="my-item-title">结果推送收件箱</div>
                        <div className="my-item-description">执行完成、失败或超时后在收件箱生成可追溯条目。</div>
                      </div>
                      <Switch
                        checked={draft.notifyInbox}
                        label=""
                        onChange={(on) => patch('notifyInbox', on)}
                      />
                    </div>
                  </div>
                </div>
              </section>
            )}

            {/* 4. 高级：0-Token 前置检查脚本 */}
            {isAgentTarget && (
              <section className="auto-section-card">
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((open) => !open)}
                  className="auto-disclosure-trigger"
                >
                  <Terminal size={14} className="shrink-0 text-my-icon-tertiary" />
                  <span className="my-item-title flex-1 text-left">
                    0-Token 前置检查脚本（Precheck）
                    {draft.precheckCommand.trim() && (
                      <span className="ml-2 rounded-my-base bg-my-layer-3 px-1.5 py-0.5 text-my-2xs text-my-secondary">
                        已配置
                      </span>
                    )}
                  </span>
                  <ChevronRight
                    size={14}
                    className="my-disclosure-chevron text-my-icon-tertiary"
                    data-open={advancedOpen || undefined}
                  />
                </button>
                <DisclosureGrid open={advancedOpen}>
                  <div className="auto-section-body space-y-3 border-t border-my-line">
                    <p className="my-item-description">
                      自动触发前先在工作目录执行该 Shell 命令：退出码为 0 才唤醒模型，非 0 则记录为「前置检查跳过」且不消耗 Token。手动点击「立即运行」会故意跳过前置检查，方便调试提示词。
                    </p>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_120px]">
                      <Field label="检查命令">
                        <input
                          className={`${inputClass} font-mono text-my-xs`}
                          spellCheck={false}
                          placeholder="例如：git status --porcelain | findstr ."
                          value={draft.precheckCommand}
                          onChange={(event) => patch('precheckCommand', event.target.value)}
                        />
                      </Field>
                      <Field label="超时（秒）">
                        <input
                          type="number"
                          min={5}
                          max={120}
                          className={`${inputClass} tabular-nums`}
                          value={draft.precheckTimeoutSeconds}
                          onChange={(event) => {
                            const num = Number(event.target.value)
                            patch('precheckTimeoutSeconds', Number.isFinite(num) ? Math.min(120, Math.max(5, num)) : 30)
                          }}
                        />
                      </Field>
                    </div>
                  </div>
                </DisclosureGrid>
              </section>
            )}
          </div>

          {/* 右栏：运行历史与输出检查 */}
          <div className="auto-runs-column">
            <RunHistoryPanel
              automation={existing}
              liveRun={liveRun}
              nowMs={runtime.nowMs}
              desktopCapable={runtime.desktopCapable}
              onStopRun={runtime.stopRun}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
