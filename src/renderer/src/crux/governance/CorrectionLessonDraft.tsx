import { StickyNote } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { useTaskDraft, useTaskDraftField } from '@/crux/pages/task-detail/task-drafts'
import { Field, inputClass, textareaClass } from '@/crux/ui'
import { Button, Modal, ModalPresence, SummaryDisclosure } from '@/my/ui'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { DesktopTeamGovernanceApi } from '@shared/team-governance'
import { LESSON_TEXT_LIMIT, lessonSourceRefSchema, type LessonRecord, type LessonSourceInput, type LessonSuggestion } from '@shared/team-lessons'
import { containsPrivateLessonData } from '@shared/team-rule-safety'
import { GovernanceRecovery, useGovernanceCommands } from './governance-state'

type DraftFields = { title: string; text: string; repos: string; paths: string; actions: string; exclusions: string; base: number | null }
const statusLabel: Record<LessonRecord['status'], string> = { draft: '草稿', submitted: '已提交审核', returned: '待补充', approved: '已发布', ignored: '已忽略' }
const split = (value: string): string[] => [...new Set(value.split(/[,，\n]/).map(item => item.trim()).filter(Boolean))]
const scopeFields = [{ key: 'repos', label: '仓库' }, { key: 'paths', label: '相对目录' }, { key: 'actions', label: '适用动作' }, { key: 'exclusions', label: '排除动作' }] as const

function formatScopeSummary(values: DraftFields, repositoryScope?: { id: string; name: string }): { summary: string; configuredCount: number } {
  const repos = split(values.repos).map(id => (repositoryScope && repositoryScope.id === id ? repositoryScope.name : id))
  const paths = split(values.paths)
  const actions = split(values.actions)
  const exclusions = split(values.exclusions)
  const parts: string[] = []
  let configuredCount = 0
  if (repos.length) { configuredCount++; parts.push(`仓库：${repos.join('、')}`) }
  if (paths.length) { configuredCount++; parts.push(`目录：${paths.slice(0, 2).join('、')}${paths.length > 2 ? ` 等 ${paths.length} 项` : ''}`) }
  if (actions.length) { configuredCount++; parts.push(`适用：${actions.join('、')}`) }
  if (exclusions.length) { configuredCount++; parts.push(`排除：${exclusions.join('、')}`) }
  return {
    configuredCount,
    summary: parts.length ? parts.join(' · ') : '当前空间通用',
  }
}

export function CorrectionLessonDraft(props: {
  api: DesktopTeamGovernanceApi; context: CruxWorkspaceContext; snapshot: CruxSnapshot; task: CruxTask
  source: LessonSourceInput; suggestion?: LessonSuggestion; repositoryScope?: { id: string; name: string }; canWrite(): boolean
}): JSX.Element | null {
  const [open, setOpen] = useState(false)
  const key = JSON.stringify(['crux.lesson.hidden.v1', props.context.key, props.context.actorId, props.context.epoch,
    props.source.task, props.source.executionId, props.suggestion?.key])
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(key) === '1' } catch { return false }
  })
  const trigger = useRef<HTMLButtonElement | null>(null)
  const show = (button: HTMLButtonElement): void => {
    if (!props.canWrite()) return
    trigger.current = button
    setOpen(true)
  }
  const close = (): void => {
    setOpen(false)
    requestAnimationFrame(() => {
      const button = trigger.current
      const focused = document.activeElement
      if (props.canWrite() && button?.isConnected && !button.closest('[inert]') && (focused === document.body || focused?.closest('[role="dialog"][aria-label="纠偏便签"]'))) {
        button.focus({ preventScroll: true })
      }
    })
  }
  if (props.suggestion && hidden) return null
  return <>
    {props.suggestion ? <div className="flex flex-wrap items-center gap-2 rounded-my-base border border-my-line bg-my-layer-1 p-2">
      <StickyNote size={15} className="shrink-0 text-my-icon-secondary" />
      <span className="my-item-title min-w-0 flex-1 break-words">{props.suggestion.title}</span>
      <Button size="sm" variant="ghost" onClick={event => show(event.currentTarget)}>查看纠偏便签</Button>
      <Button size="sm" variant="ghost" onClick={() => {
        try { localStorage.setItem(key, '1') } catch { /* Keep the decision for this open task. */ }
        setHidden(true)
      }}>忽略建议</Button>
    </div> : <Button size="sm" variant="ghost" onClick={event => show(event.currentTarget)}><StickyNote size={14} />留给组里</Button>}
    <ModalPresence value={open ? true : null}>{(visible) => <DraftDialog {...props} open={visible && open} close={close} />}</ModalPresence>
  </>
}

function DraftDialog({ api, context, snapshot, task, source, suggestion, repositoryScope, canWrite, open, close }: Parameters<typeof CorrectionLessonDraft>[0] & {
  open: boolean; close(): void
}): JSX.Element {
  const draft = useTaskDraft(snapshot, context, { kind: 'workflow', spaceId: task.spaceId, task,
    creationContext: ['correction-lesson', source.executionId, source.nodeId, source.attempt, source.correctionKey] })
  const [edited, setEdited] = useTaskDraftField<DraftFields | null>(draft, 'lesson', null)
  const scope = { workspaceKey: context.key, spaceId: task.spaceId }
  const [record, setRecord] = useState<LessonRecord | null>(null), [epoch, setEpoch] = useState(''), [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0), [loading, setLoading] = useState(true), [saving, setSaving] = useState(false)
  const openNow = useRef(open), operation = useRef(false); openNow.current = open
  const titleInput = useRef<HTMLInputElement>(null)
  const commands = useGovernanceCommands(api, { ...scope, lane: 'lessons' }, () => setRefresh(value => value + 1))
  const { executionId, nodeId, attempt, correctionKey } = source
  useEffect(() => {
    if (!open) return
    let current = true
    setLoading(true); setError('')
    const load = async (): Promise<void> => {
      let cursor: string | undefined, latest: LessonRecord | null = null, currentEpoch = ''
      do {
        const reply = await api.lessons({ ...scope, taskId: task.id, cursor, limit: 50 })
        if (!current || !canWrite()) return
        if (!reply.ok) throw Error(reply.error)
        if (reply.value.instanceId !== context.instanceId || reply.value.projectId !== context.projectId || reply.value.spaceId !== task.spaceId
          || reply.value.epoch !== context.epoch) throw Error('原空间或服务版本已变化，请重新进入任务。')
        currentEpoch = reply.value.epoch
        for (const item of reply.value.page.items) {
          if (item.createdById !== context.actorId || item.source.executionId !== executionId || item.source.nodeId !== nodeId
            || item.source.task.taskCreatedAt !== task.createdAt || item.source.task.taskId !== task.id
            || item.source.checkpoint?.digest !== source.checkpoint?.digest || item.source.checkpoint?.versionId !== source.checkpoint?.versionId
            || item.source.attempt !== attempt || item.source.correctionKey !== correctionKey) continue
          if (!latest || item.createdAt > latest.createdAt) latest = item
        }
        const next = reply.value.page.nextCursor ?? undefined
        if (next && next === cursor) throw Error('便签列表暂无法继续读取，请刷新。')
        cursor = next
      } while (cursor)
      if (current && canWrite()) { setRecord(latest); setEpoch(currentEpoch) }
    }
    void load().catch(cause => { if (current) setError(cause instanceof Error ? cause.message : '便签暂不可读。') })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [api, scope.workspaceKey, scope.spaceId, context.actorId, task.id, executionId, nodeId, attempt, correctionKey, refresh, open])
  useEffect(() => {
    const input = titleInput.current
    if (open && !loading && input && input.closest('[role="dialog"]') === document.activeElement) input.focus({ preventScroll: true })
  }, [open, loading])
  const content = record ?? suggestion
  const values = edited ?? { title: content?.title ?? '', text: content?.text ?? '', base: record?.revision ?? null,
    repos: content ? content.applicability.repos?.join('，') ?? '' : repositoryScope?.id ?? '', paths: content?.applicability.paths.join('，') ?? '',
    actions: content?.applicability.actions?.join('，') ?? '', exclusions: content?.applicability.exclusions?.join('，') ?? '' }
  const stale = values.base !== (record?.revision ?? null)
  const editable = !record || record.status === 'draft' || record.status === 'returned'
  const blocked = !open || !epoch || Boolean(error) || loading || saving || commands.locked
  const sensitive = [values.title, values.text, values.actions, values.paths, values.repos, values.exclusions].some(containsPrivateLessonData)
  const scopeInfo = formatScopeSummary(values, repositoryScope)
  const disclosureKey = `${record?.lessonId ?? suggestion?.key ?? 'draft'}:${record?.status ?? 'new'}`
  const change = (key: Exclude<keyof DraftFields, 'base'>, value: string): void => setEdited({ ...values, [key]: value })
  const publish = async (): Promise<void> => {
    if (!canWrite() || blocked || sensitive || stale || !editable || operation.current || !values.title.trim() || !values.text.trim()) return
    const id = record?.lessonId ?? crypto.randomUUID(), acknowledged = draft.acknowledge(['lesson'])
    operation.current = true; setSaving(true)
    try {
      const saved = await commands.submit({ action: 'save', commandId: crypto.randomUUID(), expectedEpoch: epoch, lessonId: id,
        expectedRevision: record?.revision ?? null, title: values.title, text: values.text,
        applicability: { modules: record?.applicability.modules ?? [], stages: record?.applicability.stages ?? [], taskTypeIds: record?.applicability.taskTypeIds ?? [],
          repos: split(values.repos), paths: split(values.paths), actions: split(values.actions), exclusions: split(values.exclusions) },
        source: record ? lessonSourceRefSchema.parse({ task: record.source.task, executionId: record.source.executionId,
          nodeId: record.source.nodeId, attempt: record.source.attempt, ...(record.source.checkpoint ? { checkpoint: record.source.checkpoint } : {}),
          ...(record.source.correctionKey ? { correctionKey: record.source.correctionKey } : {}) }) : source })
      if (!saved || !('lessonId' in saved)) return
      acknowledged()
      if (!canWrite() || !openNow.current) return
      await commands.submit({ action: 'submit', commandId: crypto.randomUUID(), expectedEpoch: epoch, lessonId: id, expectedRevision: saved.revision })
    } finally { operation.current = false; setSaving(false) }
  }
  const spaceName = snapshot.spaces.find(space => space.id === task.spaceId)?.name ?? task.spaceId
  return <Modal open={open} placement="center" width={600} ariaLabel="纠偏便签" onClose={close}>
    <form className="flex max-h-[var(--my-modal-max-height)] min-h-0 flex-col" onSubmit={event => { event.preventDefault(); void publish() }}>
      <header className="shrink-0 space-y-1 border-b border-my-line p-4">
        <h2 className="text-my-title font-medium">纠偏便签</h2>
        <p className="my-item-description break-words">{spaceName} · {task.id} · 第 {attempt} 次尝试</p>
      </header>
      <div className="my-scrollbar min-h-0 flex-1 space-y-3 overflow-auto p-4">
        {loading && <p role="status" className="my-item-description">正在读取原便签…</p>}
        {error && <div className="flex flex-wrap items-center gap-2"><p role="alert" className="my-item-description flex-1 break-words">{error}</p><Button size="sm" onClick={() => setRefresh(value => value + 1)}>重读便签</Button></div>}
        {record && <p role="status" className="text-my-sm text-my-secondary">{statusLabel[record.status]}{record.decisionReason ? ` · ${record.decisionReason}` : ''}</p>}
        {editable && !loading && !error && <fieldset className="min-w-0 space-y-3" disabled={blocked}>
          {stale && <div className="space-y-2" role="alert"><p className="text-my-sm text-my-warning-text">便签已变化，请比较后再提交。</p>
            {record && <p className="whitespace-pre-wrap break-words text-my-sm">{record.title} · {record.text}</p>}
            <Button size="sm" onClick={() => setEdited({ ...values, base: record?.revision ?? null })}>保留我的编辑</Button></div>}
          <Field label="标题"><input ref={titleInput} className={inputClass} required maxLength={300} value={values.title} onChange={event => change('title', event.target.value)} /></Field>
          <Field label="团队可见提醒"><textarea className={textareaClass} rows={3} required maxLength={LESSON_TEXT_LIMIT} value={values.text} onChange={event => change('text', event.target.value)} /></Field>
          {sensitive && <p role="alert" className="text-my-xs text-my-warning-text">请移除疑似凭据或个人联系方式。</p>}
          <p className="my-item-description break-words">提交后，能查看原任务的空间成员可阅读便签。审批发布后，新任务可采用这项检查。</p>
          {source.checkpoint && <p className="my-item-description break-all">来源代码检查点 {source.checkpoint.digest.slice(0, 12)}</p>}
          <div className="space-y-2 rounded-my-base border border-my-line bg-my-panel-header px-3 py-2">
            <p className="break-words text-my-xs text-my-secondary">{scopeInfo.summary}</p>
            <SummaryDisclosure
              key={disclosureKey}
              defaultOpen={record?.status === 'returned'}
              summary={scopeInfo.configuredCount > 0 ? `调整生效范围与排除条件（已配置 ${scopeInfo.configuredCount} 项）` : '调整生效范围与排除条件（可选）'}
            >
              <div className="grid min-w-0 gap-3 pt-1 sm:grid-cols-2">{scopeFields.map(({ key, label }) => <Field key={key} label={label}
                hint={key === 'repos' && repositoryScope && split(values.repos).includes(repositoryScope.id) ? repositoryScope.name : undefined}>
                <input className={inputClass} placeholder="多项用逗号分开" value={values[key]} onChange={event => change(key, event.target.value)} />
              </Field>)}</div>
            </SummaryDisclosure>
          </div>
        </fieldset>}
        {!editable && record && <div className="space-y-2"><h3 className="my-item-title break-words">{record.title}</h3><p className="whitespace-pre-wrap break-words text-my-sm">{record.text}</p></div>}
        <GovernanceRecovery commands={commands} />
        {commands.error && !commands.locked && <Button size="sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}>核对当前便签</Button>}
      </div>
      <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-my-line p-4">
        <Button size="sm" variant="ghost" onClick={close}>关闭</Button>
        {editable && <Button type="submit" size="sm" variant="primary" disabled={blocked || sensitive || stale || !values.title.trim() || !values.text.trim()}>{saving ? '正在提交…' : '提交给组里'}</Button>}
      </footer>
    </form>
  </Modal>
}
