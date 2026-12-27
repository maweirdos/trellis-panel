import { clsx } from 'clsx'
import {
  X,
  Wand2,
  Loader2,
  ScrollText,
  BookOpenText,
  FileText,
  Archive,
  CheckCircle2,
  RefreshCw,
  Radio,
  FolderOpen,
  AlertTriangle,
  Library
} from 'lucide-react'
import { useLayoutEffect, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { MarkdownView } from '@/components/MarkdownView'
import { FeedbackNotice, summarizeFeedbackMessage } from '@/my/FeedbackNotice'
import { projectRootKey } from '@/my/navigation'
import { Button, CopyMorphIcon, DisclosureGrid, LazyStage, Modal, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionActive, useInteractionGuard } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { projectCli } from '@shared/contracts/project-tools'
import type { PlanResult, TaskPlan } from '@shared/types'
import { usePresence } from '@workspace/controls/presence'
import { Select } from './Select'

const LIB_ICON: Record<string, JSX.Element> = {
  requirements: <ScrollText size={11} />,
  spec: <BookOpenText size={11} />,
  wiki: <FileText size={11} />,
  archive: <Archive size={11} />
}
const LIB_CLS: Record<string, string> = {
  requirements: 'bg-my-label-yellow text-my-label-yellow-text',
  spec: 'bg-my-accent-subtle text-my-accent-text',
  wiki: 'bg-my-label-indigo text-my-label-indigo-text',
  archive: 'bg-my-label-purple text-my-label-purple-text'
}
const LIB_LABEL: Record<string, string> = {
  requirements: '需求库',
  spec: '规范库',
  wiki: 'Wiki',
  archive: '归档'
}

const TITLE_REQUIRED = '请填写需求标题'
type CopyTarget = 'handoff' | 'channel'

export interface PlanningSeed {
  title: string
  description: string
  jiraKey?: string
  jiraUrl?: string
}

/**
 * 规划工作台：需求/Jira issue → 知识库检索（spec/wiki/需求/归档）
 * → 应用内 AI 生成结构化计划 → 人工评审修订 → 一键落成 项目任务
 * （task.json + prd.md，产物清单如实展示）→ 确定性交接包（只核对与阅读）。
 */
export function PlanningModal({ seed, onClose }: { seed: PlanningSeed; onClose: () => void }): JSX.Element {
  const root = useApp((s) => projectRootKey(s.snapshot?.meta.root))
  // The caller owns the seed. A fresh click can reopen the same issue during exit.
  const [closingSeed, setClosingSeed] = useState<PlanningSeed | null>(null)
  const open = closingSeed !== seed
  const { mounted } = usePresence(open)
  const close = (): void => setClosingSeed(seed)
  useLayoutEffect(() => {
    if (!open && !mounted) onClose()
  }, [open, mounted, onClose])
  useLayoutEffect(() => useApp.subscribe((state, previous) => {
    // Observe every transition, including a batched A -> B -> A project switch.
    if (projectRootKey(state.snapshot?.meta.root) !== projectRootKey(previous.snapshot?.meta.root)) onClose()
  }), [onClose])
  return (
    <Modal open={open} onClose={close} width={896} placement="center" ariaLabel="AI 规划工作台">
      <PlanningSession key={JSON.stringify([root, seed.title, seed.description, seed.jiraKey, seed.jiraUrl])} seed={seed} close={close} />
    </Modal>
  )
}

function BusyIcon(): JSX.Element {
  return <span className="my-page-loading-indicator inline-flex" aria-hidden="true"><Loader2 size={14} className="motion-safe:animate-spin" /></span>
}

function PlanningSession({ seed, close }: { seed: PlanningSeed; close: () => void }): JSX.Element {
  const settings = useApp((s) => s.settings)
  const showTask = useApp((s) => s.showTask)
  const aiEnabled = settings?.ai.enabled ?? false
  const interactive = useInteractionActive()
  const canInteract = useInteractionGuard()
  const request = useRef(0)
  const pending = useRef(false)
  const alive = useRef(true)
  const content = useRef<HTMLDivElement>(null)
  const advanceFrom = useRef<Element | null>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const handoffPending = useRef(false)
  const root = projectRootKey(useApp.getState().snapshot?.meta.root)

  const [title, setTitle] = useState(seed.title)
  const [description, setDescription] = useState(seed.description)
  const [result, setResult] = useState<PlanResult | null>(null)
  const [plan, setPlan] = useState<TaskPlan | null>(null)
  const [subtasksText, setSubtasksText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [operation, setOperation] = useState<'generate' | 'create' | null>(null)
  const [createdDir, setCreatedDir] = useState<string | null>(null)
  const [createdFiles, setCreatedFiles] = useState<string[]>([])
  const [createdWarnings, setCreatedWarnings] = useState<string[]>([])
  const [handoff, setHandoff] = useState<{ text: string; issues: string[] } | null>(null)
  const [handoffLoading, setHandoffLoading] = useState(false)
  const [handoffError, setHandoffError] = useState<string | null>(null)
  const [copyTarget, setCopyTarget] = useState<CopyTarget | null>(null)
  const clipboard = useCopyFeedback(createdDir)
  const copying = clipboard.status === 'copying'
  const generating = operation === 'generate'
  const creating = operation === 'create'
  const phase = createdDir ? 'done' : plan ? 'review' : 'input'
  const notice = summarizeFeedbackMessage(useRetainedValue(error))
  const handoffNotice = summarizeFeedbackMessage(handoffError ?? undefined)

  useLayoutEffect(() => {
    alive.current = interactive
    if (interactive) {
      pending.current = false
      handoffPending.current = false
      setOperation(null)
      setHandoffLoading(false)
    }
    return () => { alive.current = false; request.current++ }
  }, [interactive])

  useLayoutEffect(() => {
    const trigger = advanceFrom.current
    advanceFrom.current = null
    if (!trigger || !canInteract() || (document.activeElement !== trigger && document.activeElement !== document.body)) return
    content.current?.scrollTo({ top: 0 })
    content.current?.querySelector<HTMLElement>('[data-step-focus]')?.focus({ preventScroll: true })
  }, [result, createdDir, canInteract])

  useLayoutEffect(() => {
    // Retry is replaced by the handoff contents. Leave a newer focus choice alone.
    if ((!handoff && !handoffError) || !canInteract() || document.activeElement !== document.body) return
    content.current?.querySelector<HTMLElement>('[data-handoff-action]')?.focus()
  }, [handoff, handoffError, canInteract])

  const owns = (ticket: number): boolean => alive.current && canInteract() && request.current === ticket && root === projectRootKey(useApp.getState().snapshot?.meta.root)

  const buildHandoff = async (dir: string, ticket = request.current): Promise<void> => {
    if (handoffPending.current || !owns(ticket)) return
    handoffPending.current = true
    setHandoffLoading(true)
    setHandoffError(null)
    try {
      const hb = await api.taskHandoffBuild(dir, '只核对与阅读，不开始实施', false)
      if (!owns(ticket)) return
      if (hb.ok) setHandoff({ text: hb.text, issues: hb.issues })
      else setHandoffError(hb.error || '交接材料生成失败')
    } catch (cause) {
      if (owns(ticket)) setHandoffError(cause instanceof Error ? cause.message : '交接材料生成失败')
    } finally {
      if (owns(ticket)) { handoffPending.current = false; setHandoffLoading(false) }
    }
  }

  const copyButton = (target: CopyTarget, text: string): JSX.Element => {
    const status = copyTarget === target ? clipboard.status : 'idle'
    const label = target === 'handoff' ? '复制完整交接材料' : '复制频道命令'
    const action = status === 'error' ? `重试${label}` : label
    return <Button variant="ghost" size="sm" className="shrink-0" aria-label={action} title={action} data-handoff-action={target === 'handoff' || undefined}
      aria-disabled={copying || undefined} aria-busy={status === 'copying' || undefined}
      onClick={() => {
        if (copying || !owns(request.current)) return
        setCopyTarget(target)
        void clipboard.copy(text)
      }}>
      <span className="relative inline-flex">
        <CopyMorphIcon size={14} copied={status === 'copied'} error={status === 'error'}
          className={clsx('motion-safe:transition-opacity duration-fast', status === 'copying' && 'opacity-0 delay-[var(--my-motion-loading-delay)]')} />
        {status === 'copying' && <span className="absolute inset-0 inline-flex"><BusyIcon /></span>}
      </span>
      {target === 'channel' && (status === 'error' ? '重试' : '复制')}
    </Button>
  }

  const generate = async (): Promise<void> => {
    if (pending.current || !aiEnabled || !owns(request.current)) return
    if (!title.trim()) {
      setError(TITLE_REQUIRED)
      titleInput.current?.focus()
      return
    }
    setError(null)
    pending.current = true
    const ticket = ++request.current
    const trigger = document.activeElement
    setOperation('generate')
    try {
      const res = await api.aiPlan({
        title: title.trim(),
        description: description.trim(),
        jiraKey: seed.jiraKey,
        jiraUrl: seed.jiraUrl
      })
      if (!owns(ticket)) return
      if (res.ok && res.plan) {
        advanceFrom.current = trigger
        setResult(res)
        setPlan(res.plan)
        setSubtasksText(res.plan.subtasks.map((s) => s.replace(/^\s*-\s*\[[ xX]\]\s*/, '')).join('\n'))
      } else {
        setError(res.error ?? '生成失败')
      }
    } catch (cause) {
      if (owns(ticket)) setError(cause instanceof Error ? cause.message : '生成失败，请重试')
    } finally {
      if (owns(ticket)) { pending.current = false; setOperation(null) }
    }
  }

  const create = async (): Promise<void> => {
    if (!plan || pending.current || !owns(request.current)) return
    pending.current = true
    const ticket = ++request.current
    setError(null)
    const trigger = document.activeElement
    setOperation('create')
    const subtasks = subtasksText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => `- [ ] ${l.replace(/^-\s*/, '')}`)
    try {
      const res = await api.taskCreateFromPlan({
        ...plan,
        subtasks,
        jiraKey: seed.jiraKey,
        jiraUrl: seed.jiraUrl
      })
      if (!owns(ticket)) return
      if (res.ok && res.dirName) {
        advanceFrom.current = trigger
        setCreatedDir(res.dirName)
        setCreatedFiles(res.files ?? [])
        setCreatedWarnings(res.warnings ?? [])
        await buildHandoff(res.dirName, ticket)
      } else {
        setError(res.error ?? '创建失败')
      }
    } catch (cause) {
      if (owns(ticket)) setError(cause instanceof Error ? cause.message : '创建失败')
    } finally {
      if (owns(ticket)) { pending.current = false; setOperation(null) }
    }
  }

  return (
    <div className="flex max-h-[inherit] flex-col overflow-hidden">
      {/* 头部 */}
      <div className="flex shrink-0 items-center gap-2 border-b border-my-line px-5 py-3">
        <Wand2 size={15} className="shrink-0 text-my-icon-accent" />
        <span className="text-my-sm font-medium text-my-primary">AI 规划工作台</span>
        {seed.jiraKey && <span className="my-chip bg-my-label-indigo font-mono text-my-label-indigo-text">{seed.jiraKey}</span>}
        <span role="status" className={clipboard.status === 'error' ? 'truncate text-my-xs text-my-danger-text' : 'sr-only'}>
          {clipboard.status === 'error' ? '复制失败，请重试' : clipboard.status === 'copied' ? '已复制' : ''}
        </span>
        <Button variant="ghost" className="ml-auto justify-center px-1.5" onClick={close} aria-label="关闭规划工作台" title="关闭">
          <X size={14} />
        </Button>
      </div>

      {!aiEnabled && (
        <div className="flex items-center gap-2 border-b border-my-line-warning bg-my-warning-subtle px-5 py-2.5 text-my-xs text-my-warning-text">
          <AlertTriangle size={13} /> 应用内 AI 未启用
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => { useApp.getState().setPage('settings'); close() }}>去设置</Button>
        </div>
      )}

      <DisclosureGrid open={!!error} mode="flow" className="shrink-0">
        <div id="planning-error" className="my-scrollbar max-h-32 overflow-y-auto px-5 pt-2">
          <FeedbackNotice variant="bar-compact" title={notice.summary ?? '操作失败，请重试'} diagnostic={notice.diagnostic} />
        </div>
      </DisclosureGrid>
      <div ref={content} className="my-scrollbar min-h-0 flex-1 overflow-y-auto p-5">
        <LazyStage layout="flow" revealKey={phase}>
          {/* Step 1: 输入 */}
          {phase === 'input' && (
            <div className="space-y-3">
              <label className="block">
                <span className="my-item-title mb-1 block">需求标题</span>
                <input ref={titleInput} autoFocus readOnly={generating} value={title}
                  aria-invalid={error === TITLE_REQUIRED || undefined} aria-describedby={error === TITLE_REQUIRED ? 'planning-error' : undefined}
                  onChange={(e) => {
                    setTitle(e.target.value)
                    if (error === TITLE_REQUIRED && e.target.value.trim()) setError(null)
                  }} className="my-input h-8 px-2 py-0 text-my-sm" />
              </label>
              <label className="block">
                <span className="my-item-title mb-1 block">需求描述</span>
                <textarea readOnly={generating} value={description} onChange={(e) => setDescription(e.target.value)} rows={7} className="my-input my-scrollbar resize-none px-2 py-1.5 font-mono text-my-sm" />
              </label>
            </div>
          )}

          {/* Step 2: 评审 */}
          {phase === 'review' && plan && (
            <fieldset disabled={creating || generating} className="min-w-0 space-y-4">
              {/* KB 来源 */}
              <div>
                <div className="mb-1.5 flex items-center gap-2 text-my-xs font-medium uppercase tracking-wide text-my-tertiary">
                  <Library size={11} /> 知识库来源 · {result?.sources.length ?? 0} 篇
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(result?.sources ?? []).map((s) => (
                    <button
                      key={s.path}
                      onClick={() => void api.revealInExplorer(s.path)}
                      title={s.path}
                      className={clsx('my-chip hover:opacity-80', LIB_CLS[s.library] ?? 'bg-my-layer-2 text-my-secondary')}
                    >
                      {LIB_ICON[s.library]} {LIB_LABEL[s.library] ?? s.library} · {s.title.slice(0, 24)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-3 md:grid-cols-3">
                <label className="block">
                  <span className="my-item-title mb-1 block">任务标题</span>
                  <input data-step-focus value={plan.title} onChange={(e) => setPlan({ ...plan, title: e.target.value })} className="my-input h-8 px-2 py-0 text-my-sm" />
                </label>
                <label className="block">
                  <span className="my-item-title mb-1 block">优先级</span>
                  <Select
                    value={plan.priority}
                    onChange={(val) => setPlan({ ...plan, priority: val })}
                    options={['P0', 'P1', 'P2', 'P3']}
                    className="w-full"
                  />
                </label>
                <label className="block">
                  <span className="my-item-title mb-1 block">工作流（可选）</span>
                  <Select
                    value={plan.workflow ?? ''}
                    onChange={(val) => setPlan({ ...plan, workflow: val || null })}
                    options={[
                      { value: '', label: '（不指定）' },
                      ...(result?.workflows ?? []).map((w) => ({ value: w, label: w }))
                    ]}
                    className="w-full"
                  />
                </label>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block">
                  <span className="my-item-title mb-1 block">分支建议</span>
                  <input value={plan.branch ?? ''} onChange={(e) => setPlan({ ...plan, branch: e.target.value })} className="my-input h-8 px-2 py-0 font-mono text-my-sm" />
                </label>
                <label className="block">
                  <span className="my-item-title mb-1 block">范围 / 模块（可选）</span>
                  <input value={plan.scope ?? ''} onChange={(e) => setPlan({ ...plan, scope: e.target.value || null })} className="my-input h-8 px-2 py-0 text-my-sm" />
                </label>
              </div>
              <label className="block">
                <span className="my-item-title mb-1 block">PRD 草稿</span>
                <div className="my-scrollbar max-h-56 overflow-y-auto rounded-my-base border border-my-line bg-my-canvas p-3">
                  <MarkdownView content={plan.description} />
                </div>
                <textarea value={plan.description} onChange={(e) => setPlan({ ...plan, description: e.target.value })} rows={3} className="my-input my-scrollbar mt-1.5 resize-none px-2 py-1.5 font-mono text-my-xs" title="编辑 PRD 原文" />
              </label>
              <label className="block">
                <span className="my-item-title mb-1 block">子任务（每行一条）</span>
                <textarea value={subtasksText} onChange={(e) => setSubtasksText(e.target.value)} rows={5} className="my-input my-scrollbar resize-none px-2 py-1.5 font-mono text-my-sm" />
              </label>
              {plan.questions.length > 0 && (
                <div className="rounded-my-base border border-my-line-warning bg-my-warning-subtle p-3">
                  <div className="mb-1 flex items-center gap-1.5 text-my-xs font-medium text-my-warning-text">
                    <AlertTriangle size={11} /> 待确认问题
                  </div>
                  <ul className="space-y-0.5 text-my-xs leading-5 text-my-warning-text">
                    {plan.questions.map((q, i) => <li key={i}>· {q}</li>)}
                  </ul>
                </div>
              )}
            </fieldset>
          )}

          {/* Step 3: 完成 + 衔接 */}
          {phase === 'done' && createdDir && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 rounded-my-base border border-my-line-accent-subtle bg-my-accent-subtle p-4">
                <CheckCircle2 size={18} className="shrink-0 text-my-icon-accent" />
                <div className="min-w-0">
                  <div className="my-item-title break-all" role="status">{createdDir}</div>
                  {createdFiles.length > 0 && <div className="my-item-description break-all">{createdFiles.join('、')}</div>}
                </div>
                <Button data-step-focus variant="outline" className="ml-auto shrink-0" onClick={() => { showTask(createdDir); close() }}>
                  <FolderOpen size={12} /> 打开任务
                </Button>
              </div>
              {createdWarnings.length > 0 && (
                <div className="rounded-my-base border border-my-line-warning bg-my-warning-subtle p-3 text-my-xs leading-5 text-my-warning-text">
                  <div className="mb-1 flex items-center gap-1.5 font-medium"><AlertTriangle size={11} /> 部分产物未写入</div>
                  {createdWarnings.map((w, i) => <div key={i}>· {w}</div>)}
                </div>
              )}
              <div>
                <div className="mb-2 text-my-xs font-medium text-my-tertiary">交接材料 · 只读核对</div>
                <div className={handoffLoading ? 'h-24 overflow-hidden rounded-my-base' : undefined}>
                  <LazyStage loading={handoffLoading} label="正在生成交接材料" animateOnlyAfterLoad>
                    {handoff ? (
                      <div className="space-y-1.5">
                        {handoff.issues.length > 0 && (
                          <div className="rounded-my-base border border-my-line-warning bg-my-warning-subtle p-2.5 text-my-2xs leading-4 text-my-warning-text">
                            已知读取问题：{handoff.issues.join('；')}
                          </div>
                        )}
                        <div className="flex items-start gap-2 rounded-my-base border border-my-line bg-my-layer-1 p-2.5">
                          <pre className="my-scrollbar min-h-16 max-h-44 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-all font-mono text-my-2xs leading-4 text-my-secondary">{handoff.text}</pre>
                          {copyButton('handoff', handoff.text)}
                        </div>
                      </div>
                    ) : (
                      <FeedbackNotice variant="bar-compact" title={handoffNotice.summary ?? '交接材料暂不可用'} diagnostic={handoffNotice.diagnostic}
                        actions={<Button data-handoff-action variant="ghost" size="sm" onClick={() => void buildHandoff(createdDir)}>重试</Button>} />
                    )}
                  </LazyStage>
                </div>
              </div>
              <div className="flex items-center gap-2 rounded-my-base border border-my-line bg-my-layer-1 p-3">
                <Radio size={13} className="shrink-0 text-my-icon-accent" />
                <div className="min-w-0 flex-1 truncate text-my-xs text-my-secondary">
                  <code className="font-mono text-my-2xs">channel create {createdDir}-exec --task {createdDir}</code>
                </div>
                {copyButton('channel', `${projectCli} channel create ${createdDir}-exec --task ${createdDir} --by panel-ui`)}
                <Button variant="outline" size="sm" className="shrink-0" onClick={() => { useApp.getState().setPage('channels'); close() }}>
                  去 AI 频道
                </Button>
              </div>
            </div>
          )}
        </LazyStage>
      </div>
      {phase !== 'done' && (
        <footer className={clsx('flex shrink-0 flex-wrap items-center gap-2 border-t border-my-line px-5 py-3', phase === 'review' && 'justify-end')}>
          {phase === 'input' ? (
            <Button variant="primary" disabled={!aiEnabled} aria-disabled={generating || undefined} aria-busy={generating || undefined} onClick={() => void generate()}>
              {generating ? <BusyIcon /> : <Wand2 size={14} />} 生成计划
            </Button>
          ) : <>
            <Button variant="ghost" size="sm" disabled={!aiEnabled} aria-disabled={!!operation || undefined} aria-busy={generating || undefined} onClick={() => void generate()}>
              {generating ? <BusyIcon /> : <RefreshCw size={14} />} 重新生成
            </Button>
            <Button variant="primary" aria-busy={creating || undefined} aria-disabled={!!operation || undefined} onClick={() => void create()}>
              {creating ? <BusyIcon /> : <CheckCircle2 size={14} />} 创建项目任务
            </Button>
          </>}
        </footer>
      )}
    </div>
  )
}
