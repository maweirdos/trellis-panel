import { Workflow } from 'lucide-react'
import { useEffect, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { PersonalWorkflowRun } from '@/crux/execution/PersonalWorkflowRun'
import { CollaborationPolicySummary } from '@/crux/governance/CollaborationPolicyEditor'
import { WorkflowAction } from '@/crux/governance/WorkflowComposer'
import { useTaskDraft, useTaskDraftField } from '@/crux/pages/task-detail/task-drafts'
import { useTaskSource } from '@/crux/pages/task-detail/use-task-source'
import { useCrux } from '@/crux/store'
import { Drawer, Field, Select, formatCollaborationTime } from '@/crux/ui'
import { Button, Checkbox, ContentClamp, DisclosureGrid, LazyStage, SummaryDisclosure, useRetainedValue } from '@/my/ui'
import { useApp } from '@/store'
import { stableCommandId } from '@/utils/stable-command-id'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import { personalCollaborationId } from '@shared/personal-workflow'
import { taskInputCanonical } from '@shared/team-canonical'
import type { GovernanceCommand, GovernancePackage, GovernanceReply, GovernanceVersion, TeamGovernanceApi } from '@shared/team-governance'
import type { TaskInputBundle, TaskInputCandidates, TaskInputRead } from '@shared/team-task-inputs'
import { PersonalTaskTransfer } from './PersonalTaskTransfer'
import { newPersonalDraft, PersonalWorkflowEditor, type PersonalDraft } from './PersonalWorkflowEditor'

type Catalog = { read: TaskInputRead; candidates: TaskInputCandidates; packages: GovernancePackage[] }
type Choices = { template: string; rules: string[]; documents: string[] }
type Props = { task: CruxTask; disabled: boolean }

function value<T>(reply: GovernanceReply<T>): T {
  if (!reply.ok) throw new Error(reply.error)
  return reply.value
}

function pickVersion({ packageId, versionId }: GovernanceVersion) {
  return { packageId, versionId }
}

function fixed(input: TaskInputBundle | null): Choices {
  return {
    template: input?.template?.versionId ?? '', rules: input?.rules.map(rule => rule.versionId) ?? [],
    documents: input?.documents.map(doc => doc.versionId) ?? []
  }
}

function required(rule: GovernanceVersion): boolean {
  return rule.settings.kind === 'rule' && rule.settings.obligation === 'required'
}

function withPrevious(available: GovernanceVersion[], previous: GovernanceVersion[]): GovernanceVersion[] {
  return [...available, ...previous.filter(version => !available.some(ref => ref.versionId === version.versionId))]
}

function versionName(version: GovernanceVersion): string {
  return `${version.title} · v${version.number}`
}

function savedSettings(draft: PersonalDraft) {
  const { settings, base } = draft
  if (settings.kind === 'rule') {
    const actions = [...new Set(settings.applicability.actions?.map(action => action.trim()).filter(Boolean))]
    return { ...settings, applicability: { ...settings.applicability, actions } }
  }
  const definition = settings.execution
  if (!definition || definition.nodes.length !== 1 || definition.nodes[0].kind !== 'agent') return settings
  return { ...settings, execution: {
    ...definition, revision: (base?.draft.number ?? 0) + 1, name: draft.title.trim(),
    nodes: [{ ...definition.nodes[0], name: settings.nodes[0].label }]
  } }
}

export function PersonalTaskWorkflows({ task, disabled }: Props): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const snapshot = useCrux(state => state.snapshot)
  if (!snapshot || context.state !== 'local' || !context.actorId || !api?.cruxGovernance ||
    !snapshot.spaces.some(space => space.id === task.spaceId && space.memberIds.includes(context.actorId ?? ''))) return null
  return <PersonalTaskPanel key={JSON.stringify([context.actorId, task.spaceId, task.id, task.createdAt])}
    task={task} disabled={disabled} governance={api.cruxGovernance} actorId={context.actorId} snapshot={snapshot} />
}

function PersonalTaskPanel({ task, disabled, governance, actorId, snapshot }: Props & {
  governance: TeamGovernanceApi
  actorId: string
  snapshot: CruxSnapshot
}): JSX.Element {
  const { spaceId } = task
  const context = useCrux(state => state.workspaceContext)
  const source = useTaskSource({ taskId: task.id, spaceId, embedded: true })
  const taskScope = { workspaceKey: 'local', spaceId, taskId: task.id, taskCreatedAt: task.createdAt }
  const scope = { workspaceKey: 'local', spaceId }
  const draftScope = useTaskDraft(snapshot, context, { kind: 'workflow', task, spaceId, creationContext: ['personal'] })
  const [draft, setDraft] = useTaskDraftField<PersonalDraft | null>(draftScope, 'personalEditor', null)
  const [editing, setEditing] = useState(false)
  const [catalog, setCatalog] = useState<Catalog>()
  const [choices, setChoices] = useState<Choices>(() => fixed(null))
  const [preview, setPreview] = useState<{ name: string; text: string }>()
  const visiblePreview = useRetainedValue(preview)
  const [history, setHistory] = useState<TaskInputBundle>()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const editor = useRef<HTMLDivElement>(null)
  const running = useRef(false)
  const request = useRef(0)
  const read = catalog?.read
  const current = read?.current ?? null
  const candidates = catalog?.candidates
  const settings = current?.template?.settings
  const collaborationId = personalCollaborationId(task)
  const locked = disabled || busy
  const focusPending = useRef(false)
  useEffect(() => { focusPending.current = open }, [editing, open])
  useEffect(() => {
    if (!focusPending.current || busy) return
    const panel = editor.current
    const target = editing ? panel?.querySelector<HTMLElement>('[aria-label="描述流程"], input')
      : panel?.querySelector<HTMLElement>('button:not(:disabled)')
    if (target) {
      target.focus()
      focusPending.current = false
    }
  }, [editing, open, busy, catalog])
  const load = async (reset: boolean): Promise<void> => {
    const ticket = ++request.current
    const [inputs, available, first] = await Promise.all([
      governance.inputs(taskScope), governance.candidates(taskScope), governance.list({ ...scope, limit: 100 })
    ])
    if (ticket !== request.current || !source.owns()) return
    const read = value(inputs)
    const candidates = value(available)
    const list = value(first)
    const packages = [...list.page.items]
    if (list.page.nextCursor) packages.push(...value(await governance.list({ ...scope, cursor: list.page.nextCursor, limit: 100 })).page.items)
    if (ticket !== request.current || !source.owns()) return
    if (read.epoch !== candidates.epoch || read.epoch !== list.epoch) throw new Error('本机工作区已变化，请重开任务。')
    setCatalog({ read, candidates, packages })
    if (reset || !catalog || catalog.read.epoch !== read.epoch || catalog.read.revision !== read.revision ||
      catalog.read.adoption?.fence.taskUpdatedAt !== read.adoption?.fence.taskUpdatedAt) {
      const recommended = new Set(candidates.ruleRecommendations.filter(item => item.recommended).map(item => item.versionId))
      const selected = fixed(read.current)
      selected.documents = candidates.documents.filter(doc => !read.current ||
        read.current.documents.some(previous => previous.documentId === doc.documentId) ||
        task.sharedMaterials?.some(item => item.documentId === doc.documentId)).map(doc => doc.versionId)
      for (const item of candidates.rules) {
        if (!required(item) && (read.current || !recommended.has(item.versionId))) continue
        if (!read.current?.rules.some(rule => rule.packageId === item.packageId)) selected.rules.push(item.versionId)
      }
      setChoices(selected)
      setHistory(undefined)
      setPreview(undefined)
    }
  }
  useEffect(() => {
    if (!open && catalog?.read.adoption?.fence.taskUpdatedAt === task.updatedAt) return
    void load(false).catch(cause => {
      if (source.owns()) {
        setCatalog(undefined)
        setError(cause instanceof Error ? cause.message : '读取本机采用记录失败。')
      }
    })
    return () => { request.current++ }
  }, [task.updatedAt, open])
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (running.current || !source.owns()) return
    running.current = true
    setBusy(true)
    setError('')
    try { await work() }
    catch (cause) { if (source.owns()) setError(cause instanceof Error ? cause.message : '操作未完成，请重试。') }
    finally {
      running.current = false
      if (source.owns()) setBusy(false)
    }
  }
  const execute = async (command: GovernanceCommand) => {
    if (!source.canWrite()) throw new Error('请回原任务继续编辑。')
    return value(await governance.command({ ...scope, command })).result
  }
  const enable = async (epoch: string, packageId: string, versionId: string, revision: number, submitted: boolean,
    kind: GovernancePackage['kind']): Promise<void> => {
    const envelope = { spaceId, expectedEpoch: epoch, packageId, versionId }
    const expectedRevision = submitted ? revision : (await execute({
      ...envelope, action: 'submit', expectedRevision: revision, commandId: await stableCommandId(`local-submit:${versionId}:${revision}`)
    })).revision
    try {
      await execute({ ...envelope, action: 'publish', expectedRevision, commandId: await stableCommandId(`local-publish:${versionId}:${expectedRevision}`) })
    } finally { await load(false) }
    const replaced = new Set(rules.filter(rule => rule.packageId === packageId).map(rule => rule.versionId))
    setChoices(previous => kind === 'workflow-template' ? { ...previous, template: versionId }
      : { ...previous, rules: [...previous.rules.filter(id => !replaced.has(id)), versionId] })
  }
  const save = async (publish: boolean): Promise<void> => {
    if (!draft || !draft.title.trim() || !draft.text.trim()) throw new Error('请填写名称和正文。')
    const content = {
      commandId: draft.commandId, expectedEpoch: draft.epoch, spaceId,
      title: draft.title.trim(), text: draft.text, settings: savedSettings(draft)
    }
    const result = await execute(draft.base
      ? { ...content, action: 'saveDraft', packageId: draft.base.packageId, expectedRevision: draft.base.revision }
      : { ...content, action: 'create', maintainerIds: [actorId], approverIds: [actorId] })
    if (!source.owns()) return
    setDraft(null)
    setEditing(false)
    await load(false)
    if (!publish || !result.versionId) return
    await enable(draft.epoch, result.packageId, result.versionId, result.revision, false, draft.settings.kind)
  }
  const edit = async (pkg: GovernancePackage): Promise<void> => {
    const view = value(await governance.read({ ...scope, packageId: pkg.packageId }))
    if (!source.owns()) return
    const { title, settings } = view.selected
    setDraft({ base: view.package, commandId: crypto.randomUUID(), title, text: view.text, settings, epoch: view.epoch })
    setEditing(true)
  }
  const show = async (version: GovernanceVersion): Promise<void> => {
    const view = value(await governance.read({ ...scope, ...pickVersion(version) }))
    if (source.owns()) setPreview({ name: versionName(view.selected), text: view.text })
  }
  const rules = withPrevious(candidates?.rules ?? [], current?.rules ?? [])
  const templates = withPrevious(candidates?.templates ?? [], current?.template ? [current.template] : [])
  const template = templates.find(item => item.versionId === choices.template)
  const policy = template?.settings.kind === 'workflow-template' && template.settings.collaboration
  const selected = rules.filter(rule => choices.rules.includes(rule.versionId))
  const selectedDocuments = candidates?.documents.filter(doc => choices.documents.includes(doc.versionId)) ?? []
  const changed = choices.template !== (current?.template?.versionId ?? '') ||
    taskInputCanonical(selected.map(item => item.versionId).sort()) !== taskInputCanonical(fixed(current).rules.sort()) ||
    taskInputCanonical(selectedDocuments.map(item => item.versionId).sort()) !== taskInputCanonical(fixed(current).documents.sort())
  const showDocument = async (reference: TaskInputBundle['documents'][number]): Promise<void> => {
    const view = value(await governance.readDocument({ ...taskScope, reference }))
    if (source.owns()) setPreview({ name: `${reference.title} · ${reference.bodyDigest.slice(0, 10)}`, text: view.text })
  }
  const adopt = async (): Promise<void> => {
    if (!read?.adoption?.canAdopt || !source.canWrite() || !candidates) return
    const command = {
      action: 'adopt' as const, expectedEpoch: read.epoch, expectedRevision: read.revision, spaceId, taskCreatedAt: task.createdAt,
      documents: selectedDocuments.map(({ documentId, versionId }) => ({ documentId, versionId })),
      rules: selected.map(pickVersion), template: template ? pickVersion(template) : null, adoption: { fence: read.adoption.fence }
    }
    const commandId = await stableCommandId(taskInputCanonical({ taskId: task.id, command }))
    if (!source.canWrite()) return
    value(await governance.adopt({ ...taskScope, command: { ...command, commandId } }))
    if (!source.owns()) return
    await useCrux.getState().run('读取本机采用结果', () => api.crux.snapshot())
    await load(true)
    if (policy && source.owns()) setOpen(false)
  }
  const create = (kind: GovernancePackage['kind']): void => {
    if (!read) return
    setError('')
    setDraft(newPersonalDraft(kind, read.epoch))
    setEditing(true)
  }
  const discard = (): void => {
    const original = draftScope.snapshot()
    draftScope.discard()
    setEditing(false)
    if (!original) return
    useApp.getState().pushToast({
      kind: 'info', title: '已放弃本次编辑', durationMs: 6000,
      action: { label: '撤销', onClick: () => {
        if (source.owns() && draftScope.restore(original)) setEditing(true)
      } }
    })
  }
  return <section id={collaborationId} tabIndex={-1} aria-label="个人任务流程" className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}><Workflow size={14} />本机规则与流程</Button>
      {current && <span className="my-item-description break-words">{[current.template && versionName(current.template),
        current.rules.length > 0 && `${current.rules.length} 条规则`, current.documents.length > 0 && `${current.documents.length} 份材料`,
        `第 ${current.revision} 次采用`].filter(Boolean).join(' · ')}</span>}
      {read && <PersonalTaskTransfer task={task} governance={governance} epoch={read.epoch} disabled={locked} source={source} />}
    </div>
    {!open && error && <p className="collab-inline-error" role="alert">{error}</p>}
    {!collaborationId && read?.admission.blockers.map(blocker => <p key={blocker} role="status" className="text-my-xs text-my-warning-text">{blocker}</p>)}
    {read && (read.personalWorkflowHistory || settings?.kind === 'workflow-template' && settings.collaboration) &&
      <PersonalWorkflowRun key={JSON.stringify([read.instanceId, read.projectId, task.spaceId, task.id, task.createdAt])}
        task={task} inputs={read} disabled={locked || read.admission.status !== 'ready'} />}
    <Drawer open={open} width={660} title="本机规则与流程" onClose={() => setOpen(false)}>
      <div ref={editor} className="min-w-0 space-y-4">
        <LazyStage layout="flow" loading={!catalog && !error && !editing} revealKey={editing ? 'editor' : 'catalog'}
          label="读取本机规则与流程" contentClassName="min-w-0 space-y-4">
        {editing && draft ? <PersonalWorkflowEditor draft={draft} change={setDraft} save={publish => void run(() => save(publish))}
          spaceId={spaceId} busy={locked} back={() => {
            if (!draft.base && !draft.title.trim() && !draft.text.trim() && !draft.description?.trim() &&
              !(draft.settings.kind === 'workflow-template' && draft.settings.collaboration)) setDraft(null)
            setError('')
            setEditing(false)
          }} /> : catalog && read && candidates && <>
          <div className="flex flex-wrap items-center gap-2">
            {draft ? <>
              <Button size="sm" disabled={locked} onClick={() => setEditing(true)}>继续编辑</Button>
              <Button size="sm" variant="ghost" disabled={locked} onClick={discard}>放弃本次编辑</Button>
            </> : <>
              <Button variant="soft" size="sm" disabled={locked} onClick={() => create('rule')}>新建规则</Button>
              <Button variant="soft" size="sm" disabled={locked} onClick={() => create('workflow-template')}>新建流程</Button>
            </>}
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(() => load(true))}>重新读取</Button>
          </div>
          <Field label="本轮流程">
            <Select value={choices.template} disabled={locked} options={[{ value: '', label: '沿用任务安排' },
              ...templates.map(item => ({ value: item.versionId, label: versionName(item) }))]}
              onChange={id => setChoices({ ...choices, template: id })} />
          </Field>
          {template && <Button size="sm" variant="ghost" onClick={() => void run(() => show(template))}>查看流程正文</Button>}
          {policy && template && <CollaborationPolicySummary policy={policy} spaceId={spaceId}
            selection={{ taskId: task.id, taskCreatedAt: task.createdAt, template, documents: selectedDocuments }}
            previous={settings?.kind === 'workflow-template' && template?.versionId !== current?.template?.versionId ? settings.collaboration : undefined} />}
          {rules.map(rule => <div key={rule.versionId} className="flex flex-wrap items-center gap-2">
            <Checkbox ariaLabel={versionName(rule)} checked={choices.rules.includes(rule.versionId)} disabled={locked} onChange={checked => {
              const other = choices.rules.filter(id => !rules.some(item => item.packageId === rule.packageId && item.versionId === id))
              setChoices({ ...choices, rules: checked ? [...other, rule.versionId] : other })
            }} />
            <span className="my-item-title min-w-0 flex-1 break-words">{versionName(rule)}</span>
            <span className="my-item-description">{required(rule) ? '必需' : '可选'}</span>
            <Button variant="ghost" size="sm" onClick={() => void run(() => show(rule))}>查看</Button>
          </div>)}
          {candidates.documents.map(doc => <div key={doc.documentId} className="flex flex-wrap items-center gap-2">
            <Checkbox ariaLabel={`固定${doc.title}`} checked={choices.documents.includes(doc.versionId)}
              disabled={locked || task.sharedMaterials?.some(item => item.documentId === doc.documentId)}
              onChange={checked => setChoices({ ...choices, documents: checked
                ? [...choices.documents, doc.versionId] : choices.documents.filter(id => id !== doc.versionId) })} />
            <span className="my-item-title min-w-0 flex-1 break-words">固定{doc.title}</span>
            <Button size="sm" variant="ghost" onClick={() => void run(() => showDocument(doc))}>查看正文</Button>
          </div>)}
          {candidates.blockers.map(problem => <p key={problem} className="collab-inline-error">{problem}</p>)}
          {read.adoption?.canAdopt && changed && <div className="flex flex-wrap items-center gap-2">
            <WorkflowAction size="sm" variant="primary" disabled={locked} reason={candidates.blockers[0]} onClick={() => void run(adopt)}>确认本轮采用</WorkflowAction>
            {current && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setChoices(fixed(current))}>恢复当前选择</Button>}
          </div>}
          {catalog.packages.length > 0 && <SummaryDisclosure summary="管理本机规则与流程" defaultOpen={!current}>
            <div className="divide-y divide-my-line">{catalog.packages.map(pkg => <div key={pkg.packageId} className="flex flex-wrap items-center gap-2 py-2">
              <span className="my-item-title min-w-0 flex-1 break-words">{versionName(pkg.draft)}</span>
              <span className="my-item-description">{pkg.status === 'published' ? '已启用' : pkg.status === 'disabled' ? '已停用' : '草稿'}</span>
              <WorkflowAction size="sm" variant="ghost" disabled={locked} reason={draft ? '请先保存或放弃本次编辑' : ''} onClick={() => void run(() => edit(pkg))}>编辑</WorkflowAction>
              {['draft', 'review'].includes(pkg.status) && <Button size="sm" variant="outline" disabled={locked}
                onClick={() => void run(() => enable(read.epoch, pkg.packageId, pkg.draft.versionId, pkg.revision, pkg.status === 'review', pkg.kind))}>启用</Button>}
            </div>)}</div>
          </SummaryDisclosure>}
          {current && <SummaryDisclosure summary="查看采用记录">
            <div className="space-y-2 pt-2">
              <Select ariaLabel="采用版本" value={String(history?.revision ?? current.revision)}
                options={Array.from({ length: current.revision }, (_, index) => ({ value: String(current.revision - index), label: `第 ${current.revision - index} 次采用` }))}
                onChange={revision => void run(async () => setHistory(value(await governance.inputRevision({ ...taskScope, revision: Number(revision) }))))} />
              <p className="my-item-description">{formatCollaborationTime(new Date((history ?? current).adoptedAt).toISOString())}</p>
              {(history ?? current).documents.map(doc =>
                <Button key={doc.versionId} variant="ghost" size="sm" onClick={() => void run(() => showDocument(doc))}>{doc.title}</Button>)}
              {[...(history ?? current).rules, (history ?? current).template].map(item => item &&
                <Button key={item.versionId} variant="ghost" size="sm" onClick={() => void run(() => show(item))}>{versionName(item)}</Button>)}
            </div>
          </SummaryDisclosure>}
          <DisclosureGrid mode="flow" open={!!preview}>
            <section className="space-y-2 rounded-my-base border border-my-line bg-my-panel p-3">
              <h3 className="my-item-title">{visiblePreview?.name}</h3>
              <ContentClamp>
                <p className="whitespace-pre-wrap break-words text-my-sm text-my-secondary">{visiblePreview?.text}</p>
              </ContentClamp>
              <Button size="sm" variant="ghost" onClick={() => setPreview(undefined)}>收起正文</Button>
            </section>
          </DisclosureGrid>
        </>}
        </LazyStage>
        {error && <div role="alert" className="collab-inline-error">{error}
          {!catalog && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => load(true))}>重试</Button>}
        </div>}
      </div>
    </Drawer>
  </section>
}
