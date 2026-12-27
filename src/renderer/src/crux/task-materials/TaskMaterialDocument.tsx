import { BookOpen, CheckCircle2, ChevronRight, FileText, Send } from 'lucide-react'
import { useContext, useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { Field, inputClass, textareaClass } from '@/crux/ui'
import { Button, DisclosureGrid, SummaryDisclosure, Tabs } from '@/my/ui'
import { TeamMarkdown } from '@/team/TeamMarkdown'
import type { TeamTaskMaterialView } from '@shared/team-task-materials'
import { useEscLayer } from '@workspace/controls/use-esc-layer'
import { TASK_MATERIAL_LABELS, taskMaterialTime } from '@workspace/collaboration/task-materials/material-presentation'
import { TaskDocumentScope } from './task-document-scope'

export type MaterialSaveState = 'clean' | 'dirty' | 'saving' | 'saved' | 'unknown' | 'error' | 'conflict'
const SAVE_LABEL: Record<MaterialSaveState, string> = {
  clean: '共享草稿已加载', dirty: '有未保存修改', saving: '正在保存草稿…', saved: '草稿已保存',
  unknown: '保存结果待核对', error: '未确认保存成功', conflict: '并发草稿已保留，待合并'
}
export interface TaskMaterialDocumentProps {
  view: TeamTaskMaterialView
  actorId: string
  title: string
  text: string
  saveState: MaterialSaveState
  busy: boolean
  writable: boolean
  changed: boolean
  reviewStale?: boolean
  sourceChanged?: boolean
  addition?: string
  onAppend?(): void
  onDiscard?(): void
  adoptedVersion?: string
  onAdopt?(): void
  onReload?(): void
  initialMode?: 'read' | 'edit'
  onChange(value: { title: string; text: string }): void
  onSave(): void
  onSubmit(): void
  onDecide(action: 'approve' | 'reject', reason?: string): void
  onSelectVersion(versionId: string): void
}

function ReturnForChanges({ busy, onDecide }: Pick<TaskMaterialDocumentProps, 'busy' | 'onDecide'>): JSX.Element {
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const trigger = useRef<HTMLButtonElement | null>(null)
  const id = useId()
  const documents = useContext(TaskDocumentScope)
  const canDismiss = open && !busy && (!documents || documents.open)
  const [tabVisible, setTabVisible] = useState(true)
  useLayoutEffect(() => {
    if (!canDismiss) return
    // 工作记录切页只切换外层 hidden，文档编辑器继续挂载以保留草稿。
    const tab = trigger.current?.closest<HTMLElement>('[role="tabpanel"]')
    if (!tab) return
    const sync = (): void => setTabVisible(!tab.hidden)
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(tab, { attributes: true, attributeFilter: ['hidden'] })
    return () => observer.disconnect()
  }, [canDismiss])
  const cancel = (): void => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  useEscLayer(canDismiss && tabVisible, { kind: 'modal', id, onClose: cancel })
  return <>
    <Button size="sm" variant="outline" disabled={busy} aria-expanded={open} onClick={event => {
      trigger.current = event.currentTarget
      setOpen(value => !value)
    }}>
      <ChevronRight size={12} className="my-disclosure-chevron" data-open={open} aria-hidden="true" />
      退回修改
    </Button>
    <DisclosureGrid mode="flow" open={open} className="w-full">
      <div className="space-y-2 pt-2">
        <Field label="需要修改的内容">
          <textarea autoFocus className={textareaClass} rows={3} maxLength={2000} value={reason}
            disabled={busy} onChange={event => setReason(event.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>取消</Button>
          <Button size="sm" disabled={busy || !reason.trim()} onClick={() => onDecide('reject', reason.trim())}>
            确认退回
          </Button>
        </div>
      </div>
    </DisclosureGrid>
  </>
}

/** A fixed selected version and a mutable draft remain separate even while approval metadata refreshes. */
export function TaskMaterialDocument(props: TaskMaterialDocumentProps): JSX.Element {
  const { view, actorId, title, text, saveState, busy, writable, changed, onChange, onSave, onSubmit, onDecide, onSelectVersion } = props
  const [mode, setMode] = useState<'read' | 'edit' | 'source'>(props.initialMode ?? 'read')
  const [originOpen, setOriginOpen] = useState(false)
  const statusId = useId()
  const document = view.document, selected = view.selected
  const currentDraft = document.draft.versionId === selected.versionId
  const editor = writable && currentDraft && document.editorIds.includes(actorId)
  const displayMode = mode === 'edit' && !editor ? 'read' : mode
  const pending = document.latestSubmission?.status === 'pending' ? document.latestSubmission : null
  const canDecide = writable && !changed && !props.reviewStale && document.approverIds.includes(actorId) && pending?.versionId === selected.versionId && pending.bodyDigest === selected.bodyDigest
  const canSubmit = editor && !changed && !props.reviewStale && !pending && document.latestSubmission?.versionId !== selected.versionId && saveState !== 'unknown' && saveState !== 'conflict'
  const submission = view.submission ?? [document.latestSubmission, document.approved].find(item => item?.versionId === selected.versionId)
  const approved = submission?.status === 'approved' && !view.withdrawn
  const adoptedVersion = props.adoptedVersion
  const adopted = adoptedVersion === selected.versionId
  const displayedText = displayMode === 'read' && changed ? text : view.text
  return <article className="min-w-0 space-y-4" aria-label={`${TASK_MATERIAL_LABELS[document.kind]}正文`}>
    <header className="flex flex-wrap items-start gap-3">
      <FileText size={18} className="mt-0.5 shrink-0 text-my-icon-secondary" />
      <div className="min-w-0 flex-1"><h3 className="break-words text-my-md font-medium text-my-primary">{selected.title}</h3>
        <p className="mt-1 text-my-xs text-my-tertiary">{TASK_MATERIAL_LABELS[document.kind]} · 阅读 v{selected.number} · {taskMaterialTime(selected.createdAt)}{currentDraft ? ' · 当前共享草稿' : ' · 固定历史版本'}</p>
      </div>
      {view.withdrawn ? <span className="text-my-xs text-my-warning-text">批准已撤回</span>
        : approved && <span className="inline-flex items-center gap-1 text-my-xs text-my-success-text"><CheckCircle2 size={13} />{adopted ? '本轮已采用' : '已批准'}</span>}
      {adoptedVersion && !adopted && <Button size="sm" variant="ghost" disabled={busy || changed}
        onClick={() => onSelectVersion(adoptedVersion)}>查看本轮采用版</Button>}
    </header>
    {props.reviewStale && !changed && <div role="status" className="flex flex-wrap items-center gap-2 text-my-xs text-my-warning-text">
      评审信息已有变化，请重新阅读此版本。
      <Button size="sm" variant="outline" disabled={busy} onClick={props.onReload}>重新阅读 v{selected.number}</Button>
    </div>}
    <SummaryDisclosure summary="查看版本依据" className="my-item-description">
      <div className="space-y-1 break-all tabular-nums">
        <p>当前版本 · v{selected.number} · {selected.bodyDigest}</p>
        {submission && <p>提交记录 · {taskMaterialTime(submission.submittedAt)} · {submission.submissionId}</p>}
        {submission?.decidedAt && <p>评审时间 · {taskMaterialTime(submission.decidedAt)}</p>}
        {selected.requirementOrigin && <p>源自任务描述与验收项 · {new Date(selected.requirementOrigin.taskUpdatedAt).toLocaleString()} · {selected.requirementOrigin.sourceDigest}</p>}
        {selected.executionOrigin && <p>来源节点 · {selected.executionOrigin.nodeId} · 第 {selected.executionOrigin.attempt} 次尝试 · {selected.executionOrigin.artifactVersionId}</p>}
        {selected.references.map((item, index) => <p key={index}>{item.kind === 'creation' ? `设计版本 · ${item.revisionId}` : `材料 · v${item.version}`} · {item.bodyDigest}</p>)}
      </div>
    </SummaryDisclosure>
    {selected.origin && <div className="rounded-my-base border border-my-line p-3 text-my-xs text-my-tertiary" aria-label="材料版本来源">
      <button type="button" aria-expanded={originOpen} onClick={() => setOriginOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-left transition-colors hover:text-my-primary">
        <ChevronRight size={12} className="my-disclosure-chevron" data-open={originOpen} />
        <span>版本来源 · 设备上报</span>
      </button>
      <DisclosureGrid mode="flow" open={originOpen}>
        <div>
          <p className="mt-2">v{selected.number} · 本机文件与模型执行未核验</p>
          <dl className="mt-3 space-y-2">
            <div><dt>上报设备</dt><dd className="break-all text-my-secondary"><code>{selected.origin.deviceId}</code></dd></div>
            <div><dt>文件</dt><dd className="text-my-secondary">{selected.origin.file}</dd></div>
            <div><dt>原输入</dt><dd className="break-all text-my-secondary"><code>{selected.origin.inputVersion}</code></dd></div>
            <div><dt>尝试 · 代次 {selected.origin.generation}</dt><dd className="break-all text-my-secondary"><code>{selected.origin.attemptId}</code></dd></div>
            {selected.origin.inputBundle && <><div><dt>原包修订 r{selected.origin.inputBundle.revision}</dt><dd className="break-all text-my-secondary"><code>{selected.origin.inputBundle.bundleId}</code></dd></div><div><dt>原包摘要</dt><dd className="break-all text-my-secondary"><code>{selected.origin.inputBundle.digest}</code></dd></div></>}
          </dl>
        </div>
      </DisclosureGrid>
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      <Tabs tabs={[{ id: 'read', label: '阅读' }, ...(editor ? [{ id: 'edit', label: '编辑草稿' }] : []), { id: 'source', label: '原文' }]} active={displayMode} onChange={(next) => { if (next === 'read' || next === 'source' || next === 'edit' && editor) setMode(next) }} />
      <div className="ml-auto flex flex-wrap gap-2">
        {!currentDraft && <Button size="sm" disabled={busy || changed} onClick={() => onSelectVersion(document.draft.versionId)}>查看当前草稿</Button>}
        {document.approved && document.approved.versionId !== selected.versionId && <Button size="sm" disabled={busy || changed} onClick={() => onSelectVersion(document.approved?.versionId ?? selected.versionId)}>查看批准版</Button>}
      </div>
    </div>
    {selected.disposition === 'conflict' && <p role="status" className="rounded-my-base bg-my-warning-subtle p-3 text-my-xs text-my-warning-text">并发副本 · 请比较后合并</p>}
    {displayMode === 'edit' && editor ? <div key="edit" className="my-subview-stage space-y-3">
      {props.addition && <div className="space-y-2 rounded-my-base bg-my-layer-1 p-3">
        <p className="my-item-description">{document.kind === 'prd' ? '任务中已确认的补充和验收项' : '本轮采用的范围和验收项'}</p>
        <p className="my-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-words text-my-sm text-my-secondary">{props.addition}</p>
        <Button variant="outline" size="sm" disabled={busy} onClick={props.onAppend}>带入本机草稿</Button>
      </div>}
      <Field label="文档标题"><input className={inputClass} value={title} maxLength={300} onChange={(event) => onChange({ title: event.target.value, text })} /></Field>
      <Field label="草稿正文"><textarea className={textareaClass} rows={18} value={text} onChange={(event) => onChange({ title, text: event.target.value })} aria-describedby={statusId} /></Field>
      <div className="flex flex-wrap items-center gap-2">
        <p id={statusId} role="status" className="flex-1 text-my-xs text-my-tertiary">
          <span key={saveState} className="my-phase-swap">{SAVE_LABEL[saveState]}</span>
        </p>
        {props.onDiscard && <Button size="sm" variant="ghost" disabled={busy} onClick={props.onDiscard}>取消本次编辑</Button>}
        <Button size="sm" variant="primary" disabled={busy || !changed || props.sourceChanged || !title.trim() || !text.trim() || saveState === 'unknown' || saveState === 'conflict'} onClick={onSave}>保存共享草稿</Button>
      </div>
    </div> : displayMode === 'source' ? <pre className="my-subview-stage my-scrollbar max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-my-base bg-my-layer-1 p-3 text-my-xs text-my-secondary">{view.text}</pre>
      : <div key="read" className="my-subview-stage my-scrollbar max-h-96 overflow-auto rounded-my-base border border-my-line p-4">{changed && <p role="status" className="mb-3 text-my-xs text-my-warning-text">未保存的修改</p>}<TeamMarkdown text={displayedText} identity={`${document.projectId}:${document.taskId}:${document.documentId}:${selected.versionId}:${changed ? 'draft' : selected.bodyDigest}`} /></div>}
    <footer className="flex flex-wrap items-center gap-x-2 border-t border-my-line pt-3">
      {canSubmit && <Button size="sm" variant="primary" disabled={busy} onClick={onSubmit}><Send size={14} />提交此版本评审</Button>}
      {props.onAdopt && !props.reviewStale && !changed && !adopted && (canDecide || approved) &&
        <Button size="sm" variant="primary" disabled={busy} onClick={props.onAdopt}>{canDecide ? '预览批准并采用' : '预览本轮采用'}</Button>}
      {canDecide && <>
        <Button size="sm" variant={props.onAdopt ? 'outline' : 'primary'} disabled={busy} onClick={() => onDecide('approve')}>
          <CheckCircle2 size={14} />批准此版本
        </Button>
        <ReturnForChanges key={pending.submissionId} busy={busy} onDecide={onDecide} />
      </>}
      {pending && !canDecide && <span className="inline-flex items-center gap-1 text-my-xs text-my-tertiary"><BookOpen size={13} />待评审{pending.versionId !== selected.versionId && <Button size="sm" variant="ghost" disabled={busy || changed} onClick={() => onSelectVersion(pending.versionId)}>阅读评审版</Button>}</span>}
      {submission?.status === 'rejected' && <p className="w-full whitespace-pre-wrap break-words text-my-xs text-my-warning-text">退回原因 · {submission.reason}</p>}
    </footer>
  </article>
}
