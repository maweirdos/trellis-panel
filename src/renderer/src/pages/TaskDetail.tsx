import { clsx } from 'clsx'
import {
  X,
  FolderOpen,
  ExternalLink,
  SquarePen,
  FileText,
  GitCompare,
  Save,
  RotateCcw,
  RefreshCw,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  ArrowUpRight,
  ArrowDownLeft,
  Plus,
  Settings2,
  Maximize2,
  Paperclip,
  ArrowLeft,
  PanelRightOpen,
} from 'lucide-react'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api, hasIpc } from '@/api'
import { ArtifactCopyButton } from '@/components/ArtifactCopyButton'
import { confirmDialog } from '@/components/Dialogs'
import { Select } from '@/components/Select'
import { PriorityBadge, StatusBadge, JiraChip } from '@/components/badges'
import { developmentPanelPosition, saveDevelopmentPanelPosition } from '@/crux/development/context'
import { PageContent, PageLayout } from '@/my/layout/PageLayout'
import { WorkItemIntegrations } from '@/my/pages/integrations/WorkItemIntegrations'
import { Button, Checkbox, DisclosureGrid, ModalPresence, NumberTicker, Segmented, ShimmerText, SummaryDisclosure, useRetainedValue } from '@/my/ui'
import { usePresence } from '@/my/motion'
import { ObservationPanel } from '@/observation/ObservationPanel'
import { DocumentReader } from '@/reader/DocumentReader'
import { TASK_MATERIAL_GROUPS, taskMaterialGroup, type TaskMaterialGroup } from '@/reader/task-materials'
import { useApp } from '@/store'
import { fmtBytes, parseSubtask, taskDateLabel } from '@/utils/format'
import { useEscLayer } from '@/utils/use-esc-layer'
import { useInteractionGuard, useInteractionSignal } from '@/utils/interaction-scope'
import { usePointerResize } from '@/utils/use-pointer-resize'
import type { FileEntry, GitLabTaskStatus, TaskGitInfo, TaskInfo, TaskPatch } from '@shared/types'
import { relativePathUnderRoot } from '@workspace/reader/reader-paths'
import { DiffModal } from './DiffModal'

function Row({ label, modified, children }: { label: string; modified?: boolean; children: React.ReactNode }): JSX.Element {
  return (
    <div className="flex items-start gap-3 py-1.5">
      <span className="my-item-title w-16 shrink-0 pt-0.5">
        {label}
        {modified && <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-my-warning align-middle" title="待保存修改" />}
      </span>
      <div className="min-w-0 flex-1 text-my-xs text-my-primary">{children}</div>
    </div>
  )
}

/* ---------------- 文档优先：任务产物（PRD / Design …）直接在抽屉里阅读 ---------------- */

/** PRD / Design 排最前，其余按名称 */
function docWeight(name: string): number {
  if (/prd|requirement|需求/i.test(name)) return 0
  if (/design|方案|tech/i.test(name)) return 1
  return 2
}

function docLabel(name: string): string {
  const base = name.split('/').pop() ?? name
  const stem = base.replace(/\.[^.]+$/, '')
  if (/^prd$/i.test(stem)) return 'PRD'
  if (/^design$/i.test(stem)) return 'Design'
  return stem
}

/** 子目录同名文件（如 a/check.md、b/check.md）标签去重：加父目录前缀 */
function docLabels(names: string[]): Map<string, string> {
  const stems = names.map((n) => docLabel(n))
  const counts = new Map<string, number>()
  for (const s of stems) counts.set(s, (counts.get(s) ?? 0) + 1)
  return new Map(
    names.map((n, i) => {
      const stem = stems[i]
      if ((counts.get(stem) ?? 0) <= 1) return [n, stem]
      const parent = n.split('/').slice(-2, -1)[0]
      return [n, parent ? `${parent}/${stem}` : stem]
    })
  )
}

/** 预览和完整工作区共用阅读会话，复制由当前展示版本独占。 */
const DocPane = React.memo(function DocPane({
  file,
  taskRef,
  presentation
}: {
  file: FileEntry
  taskRef: string
  presentation: 'preview' | 'workspace'
}): JSX.Element {
  const projectRoot = useApp((s) => s.snapshot?.meta.root ?? '')
  const openArtifact = useApp((s) => s.openArtifact)
  const relativePath = relativePathUnderRoot(projectRoot, file.path)
  const viewer = (
    <Button variant="ghost" size="sm" onClick={() => openArtifact(file, true)} title="在产物查看器中打开（固定标签）">
      <ArrowUpRight size={12} /> 打开产物
    </Button>
  )

  return (
    <div data-task-document={file.path}>
      {relativePath !== null ? (
        <DocumentReader
          workspaceId={projectRoot}
          taskRef={taskRef}
          relativePath={relativePath}
          variant={presentation === 'workspace' ? 'full' : 'compact'}
          headerExtra={viewer}
        />
      ) : (
        <div className="flex items-center gap-2 text-my-sm text-my-secondary">
          <span>文件在当前项目外</span>
          {viewer}
        </div>
      )}
    </div>
  )
})


function FieldRow({
  field,
  label,
  value,
  pendingValue,
  onChange,
  multiline,
  options,
  display
}: {
  field: string
  label: string
  value: string
  pendingValue: string | null | undefined
  onChange: (field: string, v: string) => void
  multiline?: boolean
  options?: Array<{ value: string; label: string }>
  display?: (v: string) => string
}): JSX.Element {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const shown = pendingValue ?? value
  const modified = pendingValue !== undefined && pendingValue !== null && pendingValue !== value

  useLayoutEffect(() => {
    if (editing || !restoreFocus.current) return
    restoreFocus.current = false
    trigger.current?.focus({ preventScroll: true })
  }, [editing])

  const finish = (next?: string): void => {
    if (next !== undefined && next !== shown) onChange(field, next)
    restoreFocus.current = true
    setEditing(false)
  }

  const handleKey = (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const confirm = event.key === 'Enter' && (!multiline || event.ctrlKey || event.metaKey)
    if (!confirm && event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    finish(confirm ? draft : undefined)
  }

  return (
    <Row label={label} modified={modified}>
      {editing ? (
        <div className="space-y-1.5">
          {options ? (
            <Select
              autoFocus
              value={draft}
              onChange={finish}
              onBlur={() => setEditing(false)}
              className="h-8 w-full"
              ariaLabel={label}
              options={options}
            />
          ) : multiline ? (
            <textarea
              autoFocus
              rows={3}
              aria-label={label}
              onKeyDown={handleKey}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="my-input min-h-[72px] resize-y px-2.5 py-1.5 text-my-sm"
            />
          ) : (
            <input
              autoFocus
              aria-label={label}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKey}
              className="my-input h-8 px-2.5 py-0 text-my-sm"
            />
          )}
          {!options && (
            <div className="flex gap-1.5">
              <Button variant="soft" size="sm" onClick={() => finish(draft)}>
                确认
              </Button>
              <Button variant="ghost" size="sm" onClick={() => finish()}>
                取消
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="group flex items-start gap-1.5">
          <span className={clsx('min-w-0 flex-1 whitespace-pre-wrap break-words', modified && 'text-my-accent-text')}>
            {(display ? display(shown) : shown) || <span className="text-my-placeholder">—</span>}
            {modified && value && (
              <span className="ml-1.5 text-my-2xs text-my-placeholder line-through">{display ? display(value) : value}</span>
            )}
          </span>
          <button
            ref={trigger}
            type="button"
            aria-label={`编辑${label}`}
            onClick={() => { setDraft(shown); setEditing(true) }}
            className="my-icon-control shrink-0"
            title="编辑"
          >
            <SquarePen size={12} />
          </button>
        </div>
      )}
    </Row>
  )
}

const HANDOFF_INTENTS = ['只核对与阅读，不开始实施', '继续该任务的实施'] as const
type HandoffResult = Awaited<ReturnType<typeof api.taskHandoffBuild>>

function HandoffSection({ dirName, status }: { dirName: string; status: string }): JSX.Element {
  const [intent, setIntent] = useState<string>(HANDOFF_INTENTS[0])
  const [includePrd, setIncludePrd] = useState(false)
  const [result, setResult] = useState<HandoffResult | null>(null)
  const [building, setBuilding] = useState(false)
  const [failed, setFailed] = useState(false)
  const receipt = useRetainedValue(result)
  const signal = useInteractionSignal()

  const invalidate = (): void => {
    setResult(null)
    setFailed(false)
  }
  const build = async (): Promise<void> => {
    if (building) return
    invalidate()
    setBuilding(true)
    try {
      const res = await api.taskHandoffBuild(dirName, intent, includePrd)
      if (signal?.aborted) return
      if (res.ok) setResult(res)
      else setFailed(true)
    } catch {
      if (!signal?.aborted) setFailed(true)
    } finally {
      setBuilding(false)
    }
  }

  const commands: Record<string, string> = {
    '': `start ${dirName}`,
    planning: `start ${dirName}`,
    in_progress: 'finish',
    review: `archive ${dirName}`,
    completed: `archive ${dirName}`,
    done: `archive ${dirName}`
  }
  const stage = status.toLowerCase()
  const command = Object.hasOwn(commands, stage) ? commands[stage] : null
  const rows = receipt ? receipt.files.length + receipt.gitLines.length + receipt.openQuestions.length : 0

  return (
    <div className="py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="my-item-title">接续与交接</span>
        {command && (
          <SummaryDisclosure summary="工作流命令" className="min-w-0 text-my-xs text-my-secondary">
            <code className="break-all">python .trellis/scripts/task.py {command}</code>
          </SummaryDisclosure>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={intent}
          disabled={building}
          onChange={value => { setIntent(value); invalidate() }}
          className="max-w-52"
          size="sm"
          ariaLabel="交接意图"
          options={HANDOFF_INTENTS.map((item) => ({ value: item, label: item }))}
        />
        <label className="flex items-center gap-1.5 text-my-xs text-my-secondary">
          <Checkbox checked={includePrd} disabled={building} onChange={value => { setIncludePrd(value); invalidate() }} />
          携带 PRD 原文（分享时一并发送）
        </label>
        <Button size="sm" variant="outline" onClick={() => void build()} aria-busy={building} aria-disabled={building}>
          <FileText size={12} />
          <ShimmerText active={building}>{failed ? '重试生成' : '生成交接材料'}</ShimmerText>
        </Button>
      </div>
      {failed && <p role="alert" className="mt-1 text-my-xs text-my-danger-text">交接材料生成失败，请重试</p>}
      <DisclosureGrid open={result !== null} animated={rows <= 40} innerClassName="pt-2">
        {receipt && (
          <div className="space-y-2 text-my-xs text-my-secondary">
            {receipt.issues.length > 0 && (
              <p className="break-words text-my-warning-text">{receipt.issues.join('；')}</p>
            )}
            {receipt.gitLines.length > 0 && (
              <div>
                <p className="my-item-title mb-1">Git 变更</p>
                {receipt.gitLines.map((line, index) => (
                  <p key={index} className="truncate font-mono text-my-2xs leading-4" title={line}>{line}</p>
                ))}
              </div>
            )}
            <p className="break-words">检查记录 · {receipt.checkFiles.join('、') || '无'} · 未完成子任务 {receipt.uncheckedSubtasks.length}</p>
            {receipt.openQuestions.length > 0 && (
              <div>
                <p className="mb-1 font-medium text-my-warning-text">待确认 · {receipt.openQuestions.length}</p>
                {receipt.openQuestions.map((question, index) => (
                  <p key={index} className="break-words leading-5">{question}</p>
                ))}
              </div>
            )}
            <div>
              <p className="my-item-title mb-1">阅读清单 · {receipt.files.length}</p>
              <ul className="space-y-0.5">
                {receipt.files.map(file => <li key={file} className="truncate font-mono text-my-2xs" title={file}>{file}</li>)}
              </ul>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-my-line pt-2">
              <span className="my-item-title">完整交接材料</span>
              <ArtifactCopyButton label="复制完整交接材料" ownerKey={dirName} text={receipt.text} isCurrent={() => result === receipt} />
            </div>
          </div>
        )}
      </DisclosureGrid>
    </div>
  )
}


export function TaskDetail({ presentation, openTaskDir, archived }: {
  presentation: 'preview' | 'workspace'
  openTaskDir: string
  archived: boolean
}): JSX.Element | null {
  const snapshot = useApp((s) => s.snapshot)
  const settings = useApp((s) => s.settings)
  const showTask = useApp((s) => s.showTask)
  const pushToast = useApp((s) => s.pushToast)
  const inboxRemove = useApp((s) => s.inboxRemove)
  const materialTarget = useApp((s) => s.taskMaterialTarget)
  const workspace = presentation === 'workspace'

  /** 当前选中视图：null = 自动（首选文档），'info' = 详情字段，其余 = 产物文件路径 */
  const [sel, setSel] = useState<string | null>(() => developmentPanelPosition(snapshot?.meta.root, openTaskDir)?.selection ?? null)
  const [materialGroup, setMaterialGroup] = useState<TaskMaterialGroup>(() => developmentPanelPosition(snapshot?.meta.root, openTaskDir)?.materialGroup ?? 'all')
  const [contextOpen, setContextOpen] = useState(() => developmentPanelPosition(snapshot?.meta.root, openTaskDir)?.contextOpen ?? false)
  const [pending, setPending] = useState<TaskPatch>(() => developmentPanelPosition(snapshot?.meta.root, openTaskDir)?.pending ?? {})
  const [showDiff, setShowDiff] = useState(() => developmentPanelPosition(snapshot?.meta.root, openTaskDir)?.showDiff ?? false)
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const canInteract = useInteractionGuard()
  const signal = useInteractionSignal()

  const contextPresence = usePresence(contextOpen)
  const pendingCount = Object.keys(pending).length
  const actionsPresence = usePresence(pendingCount > 0)
  const visibleCount = useRetainedValue(pendingCount || null)
  const [git, setGit] = useState<TaskGitInfo | null>(null)
  const [gitLoading, setGitLoading] = useState(false)
  const [newBranch, setNewBranch] = useState('')
  const [showAllCommits, setShowAllCommits] = useState(false)
  /** drawer widths, draggable — 看文档用宽幅、改字段用窄幅，分开记忆 */
  const [widths, setWidths] = useState(() => {
    const n = Number(localStorage.getItem('crux.drawerWidth'))
    const d = Number(localStorage.getItem('crux.drawerDocWidth'))
    return {
      field: n >= 360 && n <= 1400 ? n : 460,
      doc: d >= 520 && d <= 1600 ? d : Math.min(920, Math.round(window.innerWidth * 0.62))
    }
  })
  /** task.json mtime captured when the drawer opened — for conflict detection */
  const [openedMtime, setOpenedMtime] = useState<number | undefined>(undefined)

  /* ----- drawer interactions: Esc 关闭走全局 Esc 层（preview；编辑字段时不抢），左缘拖拽调宽 ----- */
  useEscLayer(true, {
    kind: 'preview',
    // A consumed layer must register again on preview/workspace transition.
    id: `task-detail-${presentation}`,
    // 焦点在输入控件内时 Esc 交给字段自身（如取消编辑），不关抽屉——守卫在 Esc 层派发前生效
    deferWhenInputFocused: true,
    onClose: () => {
      if (workspace) useApp.getState().returnFromWorkspace()
      else showTask(null)
    }
  })
  useEscLayer(contextOpen, {
    kind: 'overlay',
    id: 'task-detail-context',
    deferWhenInputFocused: true,
    onClose: () => setContextOpen(false)
  })

  /* S0 G2 第三片（AC1）：展开为完整工作区——记录来源页面与滚动位置，返回时恢复 */
  const expandToWorkspace = (): void => {
    const st = useApp.getState()
    if (!openTaskDir || workspace) return
    const pageScroll = document.querySelector<HTMLElement>('[data-page-scroll]')
    st.expandTaskWorkspace({
      fromPage: st.page,
      taskDir: openTaskDir,
      archived,
      scrollTop: pageScroll?.scrollTop ?? 0
    })
  }

  useEffect(() => {
    const saved = developmentPanelPosition(snapshot?.meta.root, openTaskDir)
    setSel(saved?.selection ?? null)
    setMaterialGroup(saved?.materialGroup ?? 'all')
    setContextOpen(saved?.contextOpen ?? false)
    setPending(saved?.pending ?? {})
    setShowDiff(saved?.showDiff ?? false)
    setGit(null)
    setShowAllCommits(false)
    setOpenedMtime(saved?.openedMtime ?? task?.taskJsonMtime)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTaskDir, archived])
  useEffect(() => {
    saveDevelopmentPanelPosition(snapshot?.meta.root, openTaskDir, { selection: sel, materialGroup, contextOpen, pending, showDiff, openedMtime })
  }, [sel, materialGroup, contextOpen, pending, showDiff, openedMtime, snapshot?.meta.root, openTaskDir])

  // load git info when drawer opens or a rescan lands (30s-cached in main)
  const scannedAt = useApp((s) => s.snapshot?.scannedAt)
  useEffect(() => {
    if (!hasIpc) return
    if (!openTaskDir || archived) return
    let alive = true
    setGitLoading(true)
    api.gitTaskInfo(openTaskDir).then((g) => {
      if (!alive) return
      setGit(g)
      setGitLoading(false)
    }).catch(() => { if (alive) setGitLoading(false) })
    return () => { alive = false }
  }, [openTaskDir, archived, scannedAt])

  const task: TaskInfo | undefined = useMemo(
    () =>
      snapshot
        ? archived
          ? snapshot.archived.find((t) => t.path === openTaskDir)
          : snapshot.tasks.find((t) => t.dirName === openTaskDir)
        : undefined,
    [snapshot, archived, openTaskDir]
  )

  /* 文档优先：PRD / Design 排前，直接在抽屉里阅读 */
  const docs = useMemo(
    () =>
      (task?.artifacts ?? [])
        .filter((f) => f.kind === 'file')
        .sort((a, b) => docWeight(a.name) - docWeight(b.name) || a.name.localeCompare(b.name)),
    [task]
  )
  const activeDoc = sel === 'info' ? undefined : (docs.find((d) => d.path === sel) ?? docs[0])
  const showInfo = !activeDoc
  const labels = useMemo(() => docLabels(docs.map((d) => d.name)), [docs])
  const visibleDocs = materialGroup === 'all' ? docs : docs.filter((d) => taskMaterialGroup(d.name) === materialGroup)
  useEffect(() => {
    if (materialTarget === null) return
    if (docs.some((d) => d.path === materialTarget)) {
      setSel(materialTarget)
      setMaterialGroup('all')
    }
    useApp.getState().setTaskMaterialTarget(null)
  }, [materialTarget, docs])
  /** 当前生效宽度：读文档宽幅 / 改字段窄幅（拖拽手柄各自记忆） */
  const widthMode = activeDoc ? 'doc' : 'field'
  const width = widths[widthMode]
  const resizeHandle = useRef<HTMLDivElement>(null)
  const displayedWidth = (): number => resizeHandle.current?.parentElement?.offsetWidth ?? width
  const minimum = activeDoc ? 520 : 360
  const maximum = activeDoc ? 1600 : 1400
  const widthKey = activeDoc ? 'crux.drawerDocWidth' : 'crux.drawerWidth'
  const clampWidth = (value: number): number => Math.round(Math.max(minimum, Math.min(maximum, value)))
  const setWidth = (value: number): void => {
    const next = clampWidth(value)
    setWidths(current => current[widthMode] === next ? current : { ...current, [widthMode]: next })
  }
  const { bindings, resizing } = usePointerResize({
    axis: 'x',
    direction: -1,
    enabled: !workspace,
    owner: widthMode,
    getValue: displayedWidth,
    onChange: setWidth,
    onCancel: () => setWidth(width)
  })

  /* ----- GitLab connector: MR + pipeline status for the task branch ----- */
  const gitlabEnabled = settings?.gitlab?.enabled && !!settings?.gitlab?.baseUrl && !!settings?.gitlab?.project
  const [gl, setGl] = useState<GitLabTaskStatus | null>(null)
  const [glBusy, setGlBusy] = useState(false)
  useEffect(() => {
    if (!hasIpc) return
    if (!gitlabEnabled || !openTaskDir || archived) return
    let alive = true
    api.gitlabTaskStatus(openTaskDir).then((status) => { if (alive) setGl(status) }).catch(() => undefined)
    return () => { alive = false }
  }, [gitlabEnabled, openTaskDir, archived, scannedAt, task?.record?.branch])

  if (!task) return null
  const r = task.record
  const jiraKey = typeof r?.meta?.jiraKey === 'string' ? (r.meta.jiraKey as string) : null
  const jiraUrl = typeof r?.meta?.jiraUrl === 'string' ? (r.meta.jiraUrl as string) : null

  const setField = (field: string, v: string): void => {
    setSaveError(null)
    setPending((p) => {
      const next = { ...p, [field]: v } as TaskPatch
      const oldVal = r ? (r as unknown as Record<string, unknown>)[field] : undefined
      if (String(next[field as keyof TaskPatch]) === String(oldVal ?? '')) {
        delete next[field as keyof TaskPatch]
      }
      return next
    })
  }

  const saveAll = async (): Promise<void> => {
    if (!pendingCount || savingRef.current || !canInteract()) return
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    try {
      const res = await api.updateTask(task.path, pending, openedMtime)
      if (signal?.aborted || !canInteract()) return
      if (res.conflict) await useApp.getState().refresh()
      if (signal?.aborted || !canInteract()) return
      const latest = useApp.getState().snapshot
      if (latest?.meta.root !== snapshot?.meta.root || latest?.projectGeneration !== snapshot?.projectGeneration) return
      const current = (archived ? latest?.archived : latest?.tasks)?.find(item => item.path === task.path)
      if (!current) return
      if (res.conflict) {
        setOpenedMtime(current.taskJsonMtime)
        setSaveError('任务已更改，请核对修改后重试')
        setShowDiff(true)
        return
      }
      if (!res.ok) {
        setSaveError('保存失败，请重试')
        return
      }
      setOpenedMtime(current.taskJsonMtime)
      // 只移除这次确实写入的字段。请求期间继续编辑的内容仍属于当前草稿。
      setPending(draft => Object.fromEntries(Object.entries(draft).filter(([field, value]) =>
        res.ignored?.includes(field) || value !== pending[field as keyof TaskPatch]
      )))
      if (res.ignored?.length) {
        setSaveError('部分字段未写入，请核对修改')
        return
      }
      setShowDiff(false)
      pushToast({ kind: 'success', title: '任务已保存', body: task.dirName })
    } catch {
      if (!signal?.aborted && canInteract()) setSaveError('保存结果待核对，请刷新任务')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const toggleSubtask = (index: number, checked: boolean): void => {
    if (!r) return
    setSaveError(null)
    setPending(draft => {
      const subtasks = [...(draft.subtasks ?? r.subtasks)]
      const original = r.subtasks[index]
      if (original === undefined) return draft
      subtasks[index] = checked === parseSubtask(original).done ? original : original.replace(/\[[ xX]\]/, checked ? '[x]' : '[ ]')
      const next: TaskPatch = { ...draft, subtasks }
      if (subtasks.length === r.subtasks.length && subtasks.every((item, i) => item === r.subtasks[i])) delete next.subtasks
      return next
    })
  }


  const deleteTodo = async (): Promise<void> => {
    if (r?.status !== 'planning') return
    const confirmed = await confirmDialog({
      title: `确定删除待办“${r?.title ?? task.dirName}”吗？`,
      message: '删除本地待办，保留 Jira 问题。',
      danger: true
    }, signal)
    if (!confirmed || signal?.aborted || !canInteract()) return
    const res = await api.deleteTask(task.path, task.taskJsonMtime)
    if (signal?.aborted || !canInteract()) return
    if (res.ok) {

      inboxRemove(task.dirName)
      showTask(null)
      pushToast({ kind: 'success', title: '待办已删除', body: task.dirName })
    } else if (res.conflict) {
      pushToast({ kind: 'warn', title: '删除冲突', body: res.error })
      await useApp.getState().refresh()
    } else {
      pushToast({ kind: 'error', title: '删除待办失败', body: res.error })
    }
  }

  return (
    <PageLayout variant="full"
      data-task-detail-presentation={presentation}
      className={clsx('relative flex h-full min-w-0 shrink-0 flex-col', actionsPresence.mounted && 'my-page-with-bottom-actions', workspace ? 'w-full bg-my-surface-1' : 'bg-my-canvas')}
      style={workspace ? undefined : { width, maxWidth: '100%' }}
    >
      {/* 左缘拖拽调宽手柄 */}
      {!workspace && <div
        ref={resizeHandle}
        {...bindings}
        role="separator"
        aria-orientation="vertical"
        aria-label="任务预览宽度"
        aria-valuemin={minimum}
        aria-valuemax={maximum}
        aria-valuenow={width}
        tabIndex={0}
        className={clsx(
          'absolute inset-y-0 left-0 z-30 w-1.5 touch-none cursor-ew-resize transition-colors hover:bg-my-line-strong focus-visible:bg-my-line-strong',
          resizing && 'bg-my-line-strong'
        )}
        onPointerUp={event => {
          const commit = event.currentTarget.hasPointerCapture(event.pointerId)
          bindings.onPointerUp(event)
          if (commit) localStorage.setItem(widthKey, String(width))
        }}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing || resizing) return
          const step = event.shiftKey ? 40 : 10
          const current = displayedWidth()
          const next = event.key === 'ArrowLeft' ? current + step : event.key === 'ArrowRight' ? current - step
            : event.key === 'Home' ? minimum : event.key === 'End' ? maximum : null
          if (next === null) return
          event.preventDefault()
          event.stopPropagation()
          setWidth(next)
          localStorage.setItem(widthKey, String(clampWidth(next)))
        }}
      />}
      <div className="my-page-toolbar-row items-start">
        {workspace && (
          <Button variant="ghost" size="sm" onClick={() => { useApp.getState().returnFromWorkspace() }} title="返回来源视图的任务预览">
            <ArrowLeft size={14} /> 返回
          </Button>
        )}
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            {r && <StatusBadge status={pending.status ?? r.status} />}
            {r && <PriorityBadge priority={pending.priority ?? r.priority} />}
            {jiraKey && <JiraChip jiraKey={jiraKey} />}
            <span className="font-mono text-my-2xs text-my-tertiary">
              {taskDateLabel(task.dirName, task.date)}
              {archived ? ' · 已归档' : ''}
            </span>
          </div>
          <h2 className="my-item-title line-clamp-2">
            {pending.title ?? r?.title ?? task.dirName}
          </h2>
          <div className="my-item-description mt-0.5 font-mono">{task.dirName}</div>
        </div>
        {!workspace && (
          <Button variant="ghost" size="sm" onClick={expandToWorkspace} title="展开为中央任务工作区">
            <Maximize2 size={14} />
          </Button>
        )}
        <button type="button" aria-expanded={contextOpen} aria-controls="task-context-panel" onClick={() => setContextOpen((open) => !open)} title="任务属性、关联与上下文回执" className={clsx('my-control my-control-sm shrink-0', contextOpen ? 'bg-my-accent-subtle text-my-accent-text' : 'text-my-secondary hover:bg-my-layer-1-hover')}>
          <PanelRightOpen size={14} /> 上下文
        </button>
        <Button variant="ghost" size="sm" onClick={() => showTask(null)} title="关闭任务">
          <X size={15} />
        </Button>
      </div>

      <div className="shrink-0 border-b border-my-line bg-my-layer-1 px-3 py-2">
        <div className="my-scrollbar mb-2 overflow-x-auto">
          <Segmented size="sm" value={materialGroup} ariaLabel="材料浏览分组">
            {TASK_MATERIAL_GROUPS.map((group) => (
              <button key={group.id} type="button" aria-pressed={materialGroup === group.id}
                onClick={() => setMaterialGroup(group.id)} className="my-segment my-segment-label shrink-0 whitespace-nowrap">
                {group.label}
              </button>
            ))}
          </Segmented>
        </div>

        <div className="my-scrollbar flex max-h-24 flex-wrap items-center gap-1 overflow-y-auto" aria-label="任务材料">
          {visibleDocs.map((d) => {
            const on = activeDoc?.path === d.path
            const isMd = /\.(md|markdown)$/i.test(d.name)
            return (
              <button
                key={d.path}
                type="button"
                aria-pressed={on}
                data-development-material={d.path}
                aria-current={on ? 'page' : undefined}
                onClick={() => setSel(d.path)}
                title={`${d.name} · ${fmtBytes(d.size)}`}
                className={clsx(
                  'flex items-center gap-1 rounded-my-base border px-2 py-1 text-my-xs transition-colors',
                  on
                    ? 'border-my-line-accent bg-my-accent-subtle text-my-accent-text'
                    : 'border-my-line text-my-secondary hover:bg-my-layer-1-hover'
                )}
              >
                <FileText size={11} className={isMd ? 'text-my-icon-accent' : 'text-my-icon-tertiary'} />
                {labels.get(d.name) ?? docLabel(d.name)}
              </button>
            )
          })}
          {visibleDocs.length === 0 && <span className="px-1 text-my-xs text-my-secondary">暂无材料</span>}
          <button
            type="button"
            aria-pressed={showInfo}
            onClick={() => setSel('info')}
            className={clsx(
              'flex items-center gap-1 rounded-my-base border px-2 py-1 text-my-xs transition-colors',
              showInfo
                ? 'border-my-line-accent bg-my-accent-subtle text-my-accent-text'
                : 'border-transparent text-my-tertiary hover:bg-my-layer-1-hover hover:text-my-secondary'
            )}
          >
            <Settings2 size={11} /> 详情
          </button>
          {task.artifacts.length > docs.length && (
            <span className="ml-auto flex shrink-0 items-center gap-1 text-my-2xs text-my-tertiary" title="其余产物见「详情」底部">
              <Paperclip size={10} /> {task.artifacts.length - docs.length}
            </span>
          )}
        </div>
      </div>

      <div className="my-scrollbar min-h-0 flex-1 scroll-pb-[var(--my-page-bottom-inset)] overflow-y-auto">
        <PageContent variant={workspace ? 'centered' : 'full'}>
        {activeDoc && (
          <DocPane
            key={activeDoc.path}
            file={activeDoc}
            taskRef={task.dirName}
            presentation={presentation}
          />
        )}

        {showInfo && (
          <div className="my-subview-stage space-y-1 divide-y divide-my-line">
            {task.parseError && (
              <div className="mb-2 rounded-my-base border border-my-line-danger bg-my-danger-subtle px-3 py-2 text-my-xs text-my-danger-text">
                task.json 解析失败：{task.parseError}
              </div>
            )}
            {r ? (
              <>
                <FieldRow field="title" label="标题" value={r.title} pendingValue={pending.title} onChange={setField} />
                <FieldRow
                  field="priority"
                  label="优先级"
                  value={r.priority}
                  pendingValue={pending.priority}
                  onChange={setField}
                  options={[
                    { value: 'P0', label: '紧急 P0' },
                    { value: 'P1', label: '高 P1' },
                    { value: 'P2', label: '中 P2' },
                    { value: 'P3', label: '低 P3' }
                  ]}
                />
                <FieldRow field="assignee" label="负责人" value={r.assignee} pendingValue={pending.assignee} onChange={setField} />
                <FieldRow field="branch" label="分支" value={r.branch ?? ''} pendingValue={pending.branch} onChange={setField} />
                <FieldRow field="pr_url" label="PR 链接" value={r.pr_url ?? ''} pendingValue={pending.pr_url} onChange={setField} />
                <FieldRow
                  field="description"
                  label="描述"
                  value={r.description}
                  pendingValue={pending.description}
                  onChange={setField}
                  multiline
                />
                <FieldRow field="notes" label="备注" value={r.notes} pendingValue={pending.notes} onChange={setField} multiline />

                {r.subtasks.length > 0 && (
                  <div className="py-1.5">
                    <div className="mb-1.5 text-my-xs text-my-tertiary">子任务</div>
                    <div className="space-y-1">
                      {(pending.subtasks ?? r.subtasks).map((s, i) => {
                        const { done, text, isCheckable } = parseSubtask(s)
                        return (
                          <div key={i} className="flex items-start gap-2 text-my-xs text-my-primary">
                            {isCheckable ? (
                              <Checkbox checked={done} onChange={value => toggleSubtask(i, value)} ariaLabel={text} />

                            ) : null}
                            <span className={clsx(done && 'text-my-tertiary line-through')}>{text}</span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 py-2 text-my-xs leading-5 text-my-secondary">
                  {[
                    ['创建者', r.creator],
                    ['创建时间', r.createdAt],
                    ['完成时间', r.completedAt],
                    ['基础分支', r.base_branch],
                    ['任务类型', r.dev_type],
                    ['范围 / 包', [r.scope, r.package].filter(Boolean).join(' / ')],
                    ['提交', r.commit],
                    ['工作树', r.worktree_path],
                    ['父任务', r.parent],
                    ['关联子任务', r.children.join('、')]
                  ].map(([label, value]) => value && (
                    <React.Fragment key={label}>
                      <dt>{label}</dt>
                      <dd className="break-words text-right tabular-nums text-my-primary">{value}</dd>
                    </React.Fragment>
                  ))}
                </dl>


                {r.relatedFiles.length > 0 && (
                  <div className="py-1.5">
                    <div className="mb-1.5 text-my-xs text-my-tertiary">相关文件</div>
                    <div className="space-y-0.5">
                      {r.relatedFiles.map((f) => (
                        <div key={f} className="break-all font-mono text-my-xs text-my-secondary">· {f}</div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Git 集成 */}
                <WorkItemIntegrations key={task.path} taskDir={task.path} />
                {!archived && (
                  <div className="pt-3">
                    <div className="mb-1.5 flex items-center gap-1.5 text-my-xs text-my-tertiary">
                      <GitBranch size={12} /> Git 状态
                      {gitLoading && <RefreshCw size={10} className="animate-spin" />}
                    </div>
                    {git?.error ? (
                      <div className="text-my-xs text-my-tertiary">{git.error}</div>
                    ) : git ? (
                      <div className="space-y-1.5 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2.5 text-my-xs">
                        <div className="flex items-center gap-2">
                          <span className="my-chip bg-my-layer-2 font-mono text-my-secondary">{r.branch ?? '无分支'}</span>
                          {git.ahead > 0 && (
                            <span className="my-chip border border-my-label-indigo-border text-my-label-indigo-text">
                              <ArrowUpRight size={10} /> 领先 {git.ahead}
                            </span>
                          )}
                          {git.behind > 0 && (
                            <span className="my-chip border border-my-label-orange-border text-my-label-orange-text">
                              <ArrowDownLeft size={10} /> 落后 {git.behind}
                            </span>
                          )}
                          {git.worktreeDirty && <span className="my-chip border border-my-label-yellow-border text-my-label-yellow-text">有未提交改动</span>}
                        </div>
                        {git.merged && (
                          <div className="flex items-center gap-1.5 rounded-my-base bg-my-success-subtle px-2 py-1 text-my-success-text">
                            <GitMerge size={11} /> 分支已合入 {r.base_branch ?? '主分支'}
                          </div>
                        )}
                        {git.commits.length > 0 && (
                          <div className="space-y-1">
                            {(showAllCommits ? git.commits : git.commits.slice(0, 4)).map((c) => (
                              <div key={c.short} className="flex items-center gap-2 text-my-xs text-my-secondary">
                                <GitCommitHorizontal size={10} className="shrink-0" />
                                <span className="font-mono text-my-secondary">{c.short}</span>
                                <span className="min-w-0 flex-1 truncate" title={`${c.subject} · ${c.date}`}>
                                  {c.subject}
                                </span>
                                <span className="shrink-0">{c.author}</span>
                              </div>
                            ))}
                            {git.commits.length > 4 && (
                              <button
                                onClick={() => setShowAllCommits((v) => !v)}
                                className="text-my-xs text-my-accent-text underline"
                              >
                                {showAllCommits ? '收起提交记录' : `展开全部 ${git.commits.length} 条提交`}
                              </button>
                            )}
                          </div>
                        )}
                        {!r.branch && (
                          <div className="flex items-center gap-1.5 pt-0.5">
                            <input
                              value={newBranch}
                              onChange={(e) => setNewBranch(e.target.value)}
                              placeholder={`从 ${r.base_branch ?? 'main'} 新建分支…`}
                              className="my-input h-8 min-w-0 flex-1 px-2.5 py-0 font-mono text-my-sm"
                            />
                              <Button variant="outline" size="sm" disabled={!newBranch.trim()} onClick={async () => {
                                const res = await api.gitCreateBranch(newBranch.trim(), r?.base_branch ?? 'main')
                                if (res.ok) {
                                  const w = await api.updateTask(task.path, { branch: newBranch.trim() }, task.taskJsonMtime)
                                  if (w.ok) {
                                    setNewBranch('')
                                    pushToast({ kind: 'success', title: '分支已创建并关联', body: newBranch })
                                  } else {
                                    pushToast({ kind: 'warn', title: '分支已创建，关联失败', body: w.error })
                                  }
                                } else {
                                  pushToast({ kind: 'error', title: '建分支失败', body: res.error })
                                }
                              }}>
                                <Plus size={11} /> 创建
                              </Button>
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                )}

                {/* GitLab 连接器：MR / 流水线 */}
                {gitlabEnabled && r?.branch && (
                  <div className="pt-3">
                    <div className="mb-1.5 flex items-center gap-1.5 text-my-xs text-my-tertiary">
                      <GitMerge size={12} /> GitLab
                      {!gl && <RefreshCw size={10} className="animate-spin" />}
                    </div>
                    {gl && !gl.ok && (
                      <div className="text-my-xs text-my-tertiary">{gl.error}</div>
                    )}
                    {gl?.ok && (
                      <div className="flex flex-wrap items-center gap-1.5 rounded-my-base border border-my-line bg-my-layer-1 px-3 py-2.5 text-my-xs">
                        {gl.mr ? (
                          <button
                            onClick={() => {
                              const mr = gl.mr
                              if (mr) api.openExternal(mr.webUrl)
                            }}
                            className={clsx(
                              'my-chip border',
                              gl.mr.state === 'merged'
                                ? 'border-my-label-purple-border bg-my-label-purple text-my-label-purple-text'
                                : 'border-my-label-indigo-border bg-my-label-indigo text-my-label-indigo-text'
                            )}
                            title={`${gl.mr.title} → ${gl.mr.targetBranch}`}
                          >
                            <GitMerge size={10} /> MR !{gl.mr.iid} · {gl.mr.state === 'merged' ? '已合并' : '评审中'} ↗
                          </button>
                        ) : (
                          <span className="my-chip border border-my-line text-my-tertiary">无 MR</span>
                        )}
                        {gl.pipeline ? (
                          <button
                            onClick={() => {
                              const pipeline = gl.pipeline
                              if (pipeline) api.openExternal(pipeline.webUrl)
                            }}
                            className={clsx(
                              'my-chip border',
                              ['success', 'passed'].includes(gl.pipeline.status)
                                ? 'border-my-label-emerald-border bg-my-label-emerald text-my-label-emerald-text'
                                : ['failed'].includes(gl.pipeline.status)
                                  ? 'border-my-label-crimson-border bg-my-label-crimson text-my-label-crimson-text'
                                  : 'border-my-label-yellow-border bg-my-label-yellow text-my-label-yellow-text'
                            )}
                            title="打开流水线"
                          >
                            构建源码 ·{' '}
                            {gl.pipeline.status === 'success' || gl.pipeline.status === 'passed'
                              ? '成功'
                              : gl.pipeline.status === 'failed'
                                ? '失败'
                                : gl.pipeline.status === 'running'
                                  ? '运行中'
                                  : gl.pipeline.status}{' '}
                            ↗
                          </button>
                        ) : (
                          <span className="my-chip border border-my-line text-my-tertiary">无流水线</span>
                        )}
                        {!gl.mr && (
                          <button
                            disabled={glBusy}
                            onClick={async () => {
                              setGlBusy(true)
                              const res = await api.gitlabCreateMr(task.dirName)
                              setGlBusy(false)
                              if (res.ok && res.url) {
                                pushToast({ kind: 'success', title: 'MR 已创建', body: res.url })
                                api.openExternal(res.url)
                                setGl(await api.gitlabTaskStatus(task.dirName))
                              } else {
                                pushToast({ kind: 'error', title: '创建 MR 失败', body: res.error })
                              }
                            }}
                            className="my-chip border border-my-line-accent-subtle text-my-accent-text hover:bg-my-accent-subtle disabled:opacity-50"
                          >
                            <GitMerge size={10} /> {glBusy ? '创建中…' : '新建 MR'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-3">
                  {r?.status === 'planning' && (
                    <button
                      type="button"
                      onClick={() => void deleteTodo()}
                      className="my-control my-control-sm bg-my-danger-subtle text-my-danger-text hover:bg-my-danger-subtle-hover"
                    >
                      <X size={12} /> 删除待办
                    </button>
                  )}
                  <Button size="sm" variant="outline" onClick={() => api.revealInExplorer(task.path)}>
                    <FolderOpen size={12} /> 打开目录
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => api.openInEditor(task.path)}>
                    <ExternalLink size={12} /> 编辑器打开
                  </Button>
                  {jiraKey && (
                    <>
                      {jiraUrl && (
                        <Button size="sm" variant="outline" onClick={() => api.openExternal(jiraUrl)}>
                          <ExternalLink size={12} /> Jira {jiraKey}
                        </Button>
                      )}
                      {/* R0：从 Jira 同步（直写任务状态）已停用——任务阶段收归外部工作流 */}
                    </>
                  )}
                </div>
              </>
            ) : (
              <div className="py-6 text-center text-my-xs text-my-tertiary">缺少 task.json</div>
            )}

            {/* 全部产物：未知扩展名仍可选择，读取诊断由共享阅读器原样显示。 */}
            {task.artifacts.length > 0 && (
              <div className="py-3">
                <div className="mb-1.5 flex items-center gap-1.5 text-my-xs text-my-tertiary">
                  <Paperclip size={12} /> 产物文件 ({task.artifacts.length})
                </div>
                <div className="space-y-1">
                  {task.artifacts.map((f) => {
                    const clickable = f.kind === 'file'
                    return (
                      <button
                        key={f.path}
                        disabled={!clickable}
                        onClick={() => clickable && setSel(f.path)}
                        className={clsx(
                          'flex w-full items-center gap-2.5 rounded-my-base border border-transparent px-3 py-2 text-left transition-colors',
                          clickable
                            ? 'hover:border-my-line hover:bg-my-layer-1-hover'
                            : 'cursor-default opacity-60'
                        )}
                      >
                        <FileText size={13} className={clsx('shrink-0', /\.md$/i.test(f.name) ? 'text-my-icon-accent' : 'text-my-icon-tertiary')} />
                        <span className="my-item-title min-w-0 flex-1 truncate font-mono">{f.name}</span>
                        <span className="shrink-0 text-my-xs text-my-tertiary">{f.kind === 'file' ? fmtBytes(f.size) : '目录'}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* D1：接续与交接（生命周期命令提示 + 确定性交接包） */}
            {r && <HandoffSection dirName={task.dirName} status={r.status} />}
          </div>
        )}
        </PageContent>
      </div>

      {contextPresence.mounted && (
        <aside
          id="task-context-panel"
          aria-label="任务上下文"
          data-state={contextPresence.state}
          aria-hidden={!contextOpen || undefined}
          ref={element => element?.toggleAttribute('inert', !contextOpen)}
          className="my-task-context my-scrollbar absolute inset-y-0 right-0 z-30 w-[min(340px,100%)] overflow-y-auto border-l border-my-line-strong bg-my-layer-1 p-4 shadow-[var(--my-shadow-overlay-200)]"
        >
          <div className="mb-4 flex items-center justify-between">
            <h3 className="my-item-title">任务上下文</h3>
            <Button variant="ghost" size="sm" onClick={() => setContextOpen(false)} title="收起上下文"><X size={14} /></Button>
          </div>
          <dl className="mb-4 space-y-3 text-my-sm">
            <div><dt className="my-item-title">负责人</dt><dd className="mt-0.5 break-words text-my-primary">{r?.assignee || '未分配'}</dd></div>
            <div><dt className="my-item-title">创建者</dt><dd className="mt-0.5 text-my-primary">{r?.creator || '未知'}</dd></div>
            <div><dt className="my-item-title">任务目录</dt><dd className="mt-0.5 break-all font-mono text-my-xs text-my-primary">{task.path}</dd></div>
            {r?.branch && <div><dt className="my-item-title">关联分支</dt><dd className="mt-0.5 break-all font-mono text-my-xs text-my-primary">{r.branch}</dd></div>}
          </dl>
          <div className="mb-4 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => { setSel('info'); setContextOpen(false) }}><Settings2 size={12} /> 详细属性</Button>
            {jiraUrl && <Button size="sm" variant="outline" onClick={() => { void api.openExternal(jiraUrl) }}><ExternalLink size={12} /> Jira 来源</Button>}
            {r?.pr_url && <Button size="sm" variant="outline" onClick={() => { void api.openExternal(r.pr_url ?? '') }}><ExternalLink size={12} /> PR / MR</Button>}
          </div>
          {hasIpc && snapshot ? (
            <ObservationPanel workspaceId={snapshot.meta.root} taskRef={r?.id ? `task:${r.id}` : `dir:${relativePathUnderRoot(snapshot.meta.root, task.path) ?? `.trellis/tasks/${task.dirName}`}`} variant="compact" />
          ) : <p className="my-item-description">本机项目未连接</p>}
        </aside>
      )}

      {/* 待保存修改 footer */}
      {actionsPresence.mounted && visibleCount !== undefined && (
        <div
          className="my-pending-actions absolute inset-x-0 bottom-0 z-10 flex items-center gap-2 border-t border-my-line bg-my-layer-2 px-4 py-2.5"
          data-state={actionsPresence.state}
          aria-hidden={!pendingCount || undefined}
          ref={element => element?.toggleAttribute('inert', !pendingCount)}
        >
          {saveError && !showDiff
            ? <span role="alert" className="min-w-0 text-my-xs text-my-danger-text">{saveError}</span>
            : <span className="text-my-xs text-my-warning-text">
                <NumberTicker value={visibleCount} /> 处待保存修改
              </span>}
          <div className="ml-auto flex shrink-0 gap-1.5">
            <Button variant="ghost" size="sm" disabled={saving} onClick={() => { setSaveError(null); setPending({}) }} title="放弃全部修改">
              <RotateCcw size={12} /> 放弃
            </Button>
            <Button variant="outline" size="sm" disabled={saving} onClick={() => setShowDiff(true)}>
              <GitCompare size={12} /> 预览
            </Button>
            <Button variant="primary" size="sm" aria-busy={saving} aria-disabled={saving} className={saving ? 'my-work-running-sweep' : undefined} onClick={() => void saveAll()}>
              <Save size={12} /> 保存
            </Button>

          </div>
        </div>
      )}

      <ModalPresence value={showDiff && pendingCount > 0 && pending}>
        {changes => <DiffModal
          task={task}
          pending={changes}
          saving={saving}
          error={saveError}
          onCancel={() => setShowDiff(false)}
          onSave={() => void saveAll()}
        />}
      </ModalPresence>
    </PageLayout>
  )
}
