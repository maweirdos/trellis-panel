import { ArrowLeft, BookOpen, ChevronRight, FileText, RefreshCw, X } from 'lucide-react'
import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { api } from '@/api'
import { PatchReviewGuide } from '@/my/git/GitReviewGuide'
import { Button, DisclosureGrid, Modal, ModalPresence } from '@/my/ui'
import { TeamMarkdown } from '@/team/TeamMarkdown'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { currentTaskTestSubmission } from '@shared/crux-domain/workflow'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { CruxTestDelivery } from '@shared/crux-task-progress'
import { taskSignal } from '@shared/crux-task-sync'
import type { ProductTaskResults } from '@shared/product-task-entry'
import { taskInputCanonical } from '@shared/team-canonical'
import type { ExecutionArtifactRef } from '@shared/team-execution-artifacts'
import { supportsCorrectionLessons } from '@shared/team-governance'
import type { TaskInputRead } from '@shared/team-task-inputs'
import { TaskRuleDelivery } from './TaskRuleDelivery'
import { previousExecutionReason, productTaskApi } from './development/product-task-api'
import { outputNames as kindNames } from './development/product-task-launch'
import { DeviceHandoff } from './execution/TaskContinuation'
import { CorrectionLessonDraft } from './governance/CorrectionLessonDraft'
import { SpaceGovernancePanel, type GovernanceEditorDraft, type GovernanceLessonSource } from './governance/SpaceGovernancePanel'
import { useTaskDraft, useTaskDraftField } from './pages/task-detail/task-drafts'
import { useTaskSource } from './pages/task-detail/use-task-source'
import { useCrux } from './store'

function ResultsDisclosure({ label, className = '', children }: { label: string; className?: string; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false)
  return <div className={className}>
    <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-left transition-colors hover:text-my-primary">
      <ChevronRight size={12} className="my-disclosure-chevron shrink-0" data-open={open} />
      <span>{label}</span>
    </button>
    <DisclosureGrid open={open} mode="flow">{children}</DisclosureGrid>
  </div>
}

const syncLabels = { captured: '本地已保存', pending: '待同步', unknown: '同步结果待核对', denied: '共享权限不可用', failed: '同步未完成', 'needs-code': '共享成果已确认 · 待补齐代码来源', confirmed: '共享成果已确认' } as const

/** Task-level fixed output reading remains present after development handoff. */
export function TaskExecutionResults({ task, inputs, refreshRevision = 0, onRead }: {
  task: CruxTask; inputs?: TaskInputRead | null; refreshRevision?: number; onRead?(value: ProductTaskResults | null): void
}): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext), client = productTaskApi()
  const deliverySignal = taskSignal(context.taskSignals, task, 'delivery')
  const snapshot = useCrux(state => state.snapshot)
  const source = useTaskSource({ spaceId: task.spaceId, taskId: task.id })
  const [value, setValue] = useState<ProductTaskResults | null>(null), [error, setError] = useState('')
  const [submitted, setSubmitted] = useState<CruxTestDelivery | null>(null)
  const submission = currentTaskTestSubmission(task)?.executionDelivery
  const historical = !submission && previousExecutionReason(value, inputs)
  const browser = !client && submission && api?.cruxProgress?.testDelivery ? api.cruxProgress : null
  const [loading, setLoading] = useState(false), [refresh, setRefresh] = useState(0)
  const [selected, setSelected] = useState<{ ref: ExecutionArtifactRef; title: string; kind: string; text?: string; error?: string } | null>(null)
  const [lesson, setLesson] = useState<GovernanceLessonSource | null>(null), [editingRule, setEditingRule] = useState(false)
  const readerHeader = useRef<HTMLDivElement>(null)
  const sequence = useRef(0), reading = useRef(0)
  const query = { workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }
  useEffect(() => {
    if (!client && !browser || context.state !== 'connected' || !source.available) {
      reading.current++
      setValue(null); setSubmitted(null); setSelected(null); onRead?.(null)
      return
    }
    let active = true
    const ticket = ++sequence.current
    setLoading(true)
    const current = () => active && ticket === sequence.current && source.owns()
    async function load() {
      if (client) {
        const reply = await client.results(query)
        if (!current()) return
        if (!reply.ok) throw Error(reply.error)
        const { executionId, manifest, checkpoint } = reply.value
        if (submission && taskInputCanonical({ executionId, manifest, checkpoint }) !== taskInputCanonical(submission)) {
          throw Error('执行成果与本轮提测版本不一致，请刷新原任务后核对。')
        }
        setValue(reply.value); onRead?.(reply.value)
      } else if (browser?.testDelivery && submission) {
        const reply = await browser.testDelivery({ ...query, submission })
        if (!current()) return
        if (!reply.ok) throw Error(reply.error)
        if (!reply.value) throw Error('未找到本轮提测的交付版本。')
        setSubmitted(reply.value)
      }
      setError('')
    }
    void load().catch(cause => {
      if (current()) {
        reading.current++
        setValue(null); setSubmitted(null); setSelected(null); setLesson(null)
        setError(cause instanceof Error ? cause.message : '成果读取失败。'); onRead?.(null)
      }
    })
      .finally(() => { if (active && source.owns()) setLoading(false) })
    return () => { active = false }
  }, [client, browser, context.key, context.state, task.id, task.spaceId, task.createdAt, task.updatedAt, refresh, refreshRevision, deliverySignal, source.available, onRead])
  useEffect(() => {
    if (historical || !value?.sync || value.sync.nextAttemptAt === null || !source.available || context.state !== 'connected') return
    const timer = setTimeout(() => setRefresh(current => current + 1), 3000)
    return () => clearTimeout(timer)
  }, [value, source.available, context.state, historical])
  async function read(ref: ExecutionArtifactRef, title: string, kind: string): Promise<void> {
    if (!source.owns()) return
    const ticket = ++reading.current
    setLesson(null); setEditingRule(false)
    setSelected({ ref, title, kind })
    try {
      const reply = client ? await client.artifact({ ...query, ref })
        : submission && await browser?.testArtifact?.({ ...query, submission, ref })
      if (!reply) throw Error('请重新核对本轮交付。')
      if (!source.owns() || ticket !== reading.current) return
      setSelected(reply.ok ? { ref, title, kind, text: reply.value.text } : { ref, title, kind, error: reply.error })
    } catch (cause) {
      if (source.owns() && ticket === reading.current) setSelected({ ref, title, kind, error: cause instanceof Error ? cause.message : '原成果暂不可读。' })
    }
  }
  const completed = snapshot?.taskStatuses.some(status => status.id === task.statusId && status.spaceId === task.spaceId && status.category === 'done')
    && (!task.workflow || task.workflow.stage === 'done')
  const governance = api && Object.hasOwn(api, 'cruxGovernance') ? api.cruxGovernance : undefined
  const canPromote = Boolean(completed && selected?.text !== undefined && !selected.error
    && ['implementation-report', 'general'].includes(selected.kind) && governance && context.instanceId && context.projectId && context.actorId && source.canWrite())
  const backToResult = (): void => {
    setEditingRule(false)
    requestAnimationFrame(() => readerHeader.current?.querySelector<HTMLButtonElement>('[aria-label="沉淀规范"]')?.focus({ preventScroll: true }))
  }
  if (!client && !browser || context.state !== 'connected') return null
  const delivery = submitted ? { ...submitted.reference, codeSource: submitted.source, artifacts: submitted.artifacts } : value
  if (!error && !submission && !delivery?.executionId && !delivery?.artifacts.length && !value?.previous && !value?.sync &&
    !value?.correctionLesson && !value?.correctionLessons?.length && !selected && !value?.device) return null
  const files = delivery?.codeSource?.kind === 'selected-files' ? delivery.codeSource : undefined
  return <section aria-label="执行成果" className="mt-3 min-w-0 space-y-2 border-t border-my-line pt-3">
    <header className="flex flex-wrap items-center gap-2"><h3 className="flex-1 text-my-sm font-medium text-my-primary">执行成果</h3>
      <span role="status" className="text-my-xs text-my-secondary">{error ? '成果待核对' : historical ? '历史成果' : submitted ? '与提测版本一致' : value?.finalized ? '执行交付已确认' : value?.sync ? syncLabels[value.sync.state] : loading && !value ? '正在读取…' : value?.artifacts.length ? '共享成果已确认' : '暂无已确认成果'}</span>
      <Button size="sm" variant="ghost" aria-label="刷新执行成果" disabled={loading || !source.available} onClick={() => setRefresh(current => current + 1)}><RefreshCw size={13} className={loading ? 'animate-spin motion-reduce:animate-none' : undefined} /></Button>
    </header>
    {historical && <p className="my-item-description">{historical}</p>}
    {delivery?.manifest && <ResultsDisclosure label={`${historical ? '原执行清单' : '本轮交付'} · ${delivery.artifacts.length} 项成果`} className="text-my-xs text-my-secondary">
      <div className="mt-2 space-y-1 break-all">
        <p>原执行　{delivery.executionId}</p>
        <p>交付清单　{delivery.manifest.versionId} · {delivery.manifest.digest}</p>
        {delivery.checkpoint && <p>检查点　{delivery.checkpoint.versionId} · {delivery.checkpoint.digest}</p>}
        {delivery.codeSource?.kind === 'git-commit' && <p>Git 提交　{delivery.codeSource.commit}</p>}
        {delivery.codeSource?.kind === 'git-patch' && <p>补丁摘要　{delivery.codeSource.patch.bodyDigest}</p>}
        {files?.files.map(ref => <p key={ref.versionId}>工程文件摘要　{ref.bodyDigest}</p>)}
      </div>
    </ResultsDisclosure>}
    {!historical && client && value && source.available && snapshot && <DeviceHandoff key={`${context.key}:${task.createdAt}:${value.executionId}`}
      value={value} snapshot={snapshot} context={context} task={task} client={client} query={query}
      canWrite={source.canWrite} refresh={() => setRefresh(current => current + 1)} />}
    {delivery?.artifacts.map(item => <div key={item.ref.versionId} className="flex min-w-0 items-center gap-2">
      <FileText size={14} className="shrink-0 text-my-icon-secondary" />
      <span className="min-w-0 flex-1"><span className="my-item-title break-all">{files?.targetPaths?.[item.ref.versionId] ?? kindNames[item.kind] ?? item.title}</span>{' '}<span className="my-item-description whitespace-nowrap">{item.byteLength.toLocaleString()} B</span></span>
      <Button size="sm" variant="ghost" disabled={!source.available} onClick={() => void read(item.ref, files?.targetPaths?.[item.ref.versionId] ?? kindNames[item.kind] ?? item.title, item.kind)}>阅读固定版本</Button>
    </div>)}
    {value?.previous && <ResultsDisclosure label="上次固定交付" className="text-my-xs text-my-secondary"><div className="mt-2 space-y-1">
      {value.previous.artifacts.map(item => <div key={item.ref.versionId} className="flex min-w-0 items-center gap-2"><FileText size={14} className="shrink-0 text-my-icon-secondary" /><span className="my-item-title min-w-0 flex-1 break-words">{kindNames[item.kind] ?? item.title}</span><Button size="sm" variant="ghost" disabled={!source.available} onClick={() => void read(item.ref, kindNames[item.kind] ?? item.title, item.kind)}>阅读上次固定版本</Button></div>)}
    </div></ResultsDisclosure>}
    {!completed && value && supportsCorrectionLessons(governance) && snapshot && source.canWrite() &&
      [...(value.correctionLessons ?? []), ...(value.correctionLesson ? [value.correctionLesson] : [])].map(lesson =>
        <CorrectionLessonDraft key={`${lesson.source.executionId}:${lesson.source.nodeId}:${lesson.source.attempt}:${lesson.source.correctionKey ?? 'manual'}`}
          api={governance} context={context} snapshot={snapshot} task={task} {...lesson} canWrite={source.canWrite} />)}
    {value && <TaskRuleDelivery value={value} task={task} context={context} source={source} loading={loading}
      reload={() => setRefresh(current => current + 1)} openReport={(ref, title) => void read(ref, title, 'check-report')} />}
    {!historical && value?.sync?.error && <p role="status" className="break-words text-my-xs text-my-warning-text">{value.sync.error}</p>}
    {error && <p role="alert" className="break-words text-my-xs text-my-danger-text">{error}</p>}
    <ModalPresence value={source.available ? selected : null}>{(currentSelected) => <Modal open placement="center" width={editingRule ? 1040 : currentSelected.kind === 'source-patch' ? 1020 : 800} ariaLabel={editingRule ? '沉淀规范' : currentSelected.title} onClose={() => { if (editingRule) backToResult(); else { reading.current++; setSelected(null); setLesson(null) } }}>
      <div ref={readerHeader} className="flex flex-wrap items-center gap-2 border-b border-my-line p-3">
        {editingRule && <Button size="sm" variant="ghost" onClick={backToResult}><ArrowLeft size={14} />返回成果</Button>}
        <h2 className="min-w-0 flex-1 text-my-title font-medium">{editingRule ? '沉淀规范' : currentSelected.title}</h2>
        {!editingRule && canPromote && <Button aria-label="沉淀规范" size="sm" variant="ghost" onClick={() => {
          if (!source.canWrite() || !context.instanceId || !context.projectId) return
          setLesson({ task: { instanceId: context.instanceId, projectId: context.projectId, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt }, artifact: currentSelected.ref, title: `${task.title} · ${currentSelected.title}` })
          setEditingRule(true)
        }}><BookOpen size={14} />沉淀规范</Button>}
        <button type="button" className="my-icon-control" aria-label={editingRule ? '返回成果阅读' : '关闭成果'} onClick={() => { if (editingRule) backToResult(); else { reading.current++; setSelected(null); setLesson(null) } }}><X size={16} /></button>
      </div>
      <div className="my-scrollbar max-h-[70vh] overflow-y-auto p-4">
      <div hidden={editingRule}>
        {currentSelected.error ? <p role="alert" className="text-my-sm text-my-danger-text">{currentSelected.error}</p> : currentSelected.text === undefined ? <p role="status" className="text-my-sm text-my-secondary">正在读取固定版本…</p>
          : currentSelected.kind === 'source-patch' ? <PatchReviewGuide patchText={currentSelected.text} />
          : currentSelected.kind === 'selected-file' ? <pre className="whitespace-pre-wrap break-words font-mono text-my-sm text-my-primary">{currentSelected.text}</pre>
            : <TeamMarkdown text={currentSelected.text} identity={`${context.key}:${task.id}:${currentSelected.ref.versionId}`} />}
        <ResultsDisclosure label="版本详情" className="mt-4 text-my-xs text-my-secondary"><dl className="mt-2 space-y-1 break-all"><div>执行：{currentSelected.ref.executionId}</div><div>版本：{currentSelected.ref.versionId}</div><div>摘要：{currentSelected.ref.bodyDigest}</div></dl></ResultsDisclosure>
      </div>
      {lesson && snapshot && governance && context.actorId && <div hidden={!editingRule}>
        <TaskLessonEditor key={`${lesson.task.taskCreatedAt}:${lesson.artifact.versionId}`} snapshot={snapshot} context={context} task={task} lesson={lesson} active={editingRule && source.canWrite()} />
      </div>}
      </div>
    </Modal>}</ModalPresence>
  </section>
}

function TaskLessonEditor({ snapshot, context, task, lesson, active }: {
  snapshot: CruxSnapshot; context: CruxWorkspaceContext; task: CruxTask; lesson: GovernanceLessonSource; active: boolean
}): JSX.Element | null {
  const draft = useTaskDraft(snapshot, context, { kind: 'workflow', spaceId: task.spaceId, task,
    creationContext: ['rule-lesson', lesson.task.instanceId, lesson.task.projectId, lesson.artifact.executionId, lesson.artifact.artifactId, lesson.artifact.versionId, lesson.artifact.bodyDigest] })
  const [editor, setEditor] = useTaskDraftField<GovernanceEditorDraft | null>(draft, 'governance-editor', null)
  const space = snapshot.spaces.find(item => item.id === task.spaceId)
  const governance = api && Object.hasOwn(api, 'cruxGovernance') ? api.cruxGovernance : undefined
  if (!governance || !context.actorId || !space) return null
  return <SpaceGovernancePanel api={governance} workspaceKey={context.key} spaceId={task.spaceId} actorId={context.actorId}
    people={snapshot.members.filter(member => space.memberIds.includes(member.id)).map(member => ({ id: member.id, name: member.name }))}
    canManage={!space.archived && (context.canManage || space.ownerId === context.actorId)}
    lessonSource={lesson} lessonDraft={editor} onLessonDraftChange={setEditor} active={active} />
}
