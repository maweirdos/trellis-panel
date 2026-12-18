import './task-materials.css'
import { ChevronRight, FileText, Plus, RefreshCw } from 'lucide-react'
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { api } from '@/api'
import { useTaskDraft, useTaskDraftField } from '@/crux/pages/task-detail/task-drafts'
import { taskSourceKey, useTaskSource, useTaskSurfaceGeneration } from '@/crux/pages/task-detail/use-task-source'
import { useCrux } from '@/crux/store'
import { Field, inputClass, textareaClass, Select } from '@/crux/ui'
import { Button, Checkbox, DisclosureGrid, Switch } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type { CruxMaterialPending } from '@shared/crux-task-materials'
import type { TaskInputRead } from '@shared/team-task-inputs'
import type { TeamTaskMaterialCommand, TeamTaskMaterialKind, TeamTaskMaterialList, TeamTaskMaterialMetadata, TeamTaskMaterialReceipt, TeamTaskMaterialView } from '@shared/team-task-materials'
import { TASK_MATERIAL_LABELS, initialTaskMaterial, taskMaterialDigest } from '@workspace/collaboration/task-materials/material-presentation'
import { TaskMaterialDocument, type MaterialSaveState } from './TaskMaterialDocument'
import { TaskMaterialHistory } from './TaskMaterialHistory'
import { TaskDocumentScope } from './task-document-scope'
import { documentSource, initialPlan, planBasis, suggestedAddition } from './task-document-suggestions'

function DraftConflictDisclosure({ text }: { text: string }): JSX.Element {
  const [open, setOpen] = useState(false)
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-left transition-colors hover:text-my-primary">
      <ChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
      <span>我的未提交正文</span>
    </button>
    <DisclosureGrid open={open}><pre className="my-scrollbar mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">{text}</pre></DisclosureGrid>
  </div>
}

type Draft = { documentId: string; baseDraftRevision: number; baseVersionId: string; title: string; text: string; fromCollaboration?: boolean; source?: string }
type CreateDraft = { kind: TeamTaskMaterialKind; title: string; text: string; approverId: string; requirementOrigin?: { taskUpdatedAt: string; sourceDigest: string }; source?: string }
const message = (cause: unknown): string => cause instanceof Error ? cause.message : '任务材料暂不可用，请重试。'

export interface TaskMaterialEntryRequest { requestId: number; kind: TeamTaskMaterialKind; mode?: 'work' | 'review'; documentId?: string; versionId?: string; planText?: string; creationReference?: { creationId: string; revisionId: string; bodyDigest: string } }
export interface TaskMaterialReviewState {
  state: 'loading' | 'ready' | 'unavailable'
  document: TeamTaskMaterialMetadata | null
  versionNumber?: number
  refreshing: boolean
  incomplete: boolean
  error?: string
}
interface TaskMaterialsProps {
  snapshot: CruxSnapshot
  task: CruxTask
  entryRequest?: TaskMaterialEntryRequest
  onReviewState?(state: TaskMaterialReviewState): void
  onCommitted?(receipt: TeamTaskMaterialReceipt): void
  onPlanHandled?(requestId: number): void
  onOpenInputs?(): void
}

export function TaskMaterials(props: TaskMaterialsProps): JSX.Element {
  const documents = useContext(TaskDocumentScope)
  const last = useRef<number | undefined>(undefined)
  const { onReviewState, entryRequest, onPlanHandled } = props
  useEffect(() => {
    if (documents) onReviewState?.(documents.review)
  }, [documents?.review, onReviewState])
  useEffect(() => {
    if (!documents || !entryRequest || last.current === entryRequest.requestId) return
    last.current = entryRequest.requestId
    documents.showEditor(entryRequest)
    if (entryRequest.planText) onPlanHandled?.(entryRequest.requestId)
  }, [documents?.showEditor, entryRequest, onPlanHandled])
  if (!documents) return <TaskDocumentEditor {...props} />
  return <Button variant="ghost" size="sm" onClick={() => documents.showEditor()}>查看需求与文档</Button>
}

export function TaskDocumentEditor(props: TaskMaterialsProps): JSX.Element {
  const { snapshot, task } = props
  const context = useCrux((state) => state.workspaceContext)
  const generation = useTaskSurfaceGeneration()
  return <Materials key={`${taskSourceKey(snapshot, context)}:${task.id}:${task.createdAt}:${generation}`} {...props} />
}

function Materials({ snapshot, task, entryRequest, onReviewState, onCommitted, onPlanHandled, onOpenInputs }: TaskMaterialsProps): JSX.Element {
  const documents = useContext(TaskDocumentScope)
  const inputs = documents?.inputs
  const context = useCrux((state) => state.workspaceContext)
  const active = useInteractionActive()
  const owner = useTaskSource({ spaceId: task.spaceId, taskId: task.id })
  const currentOwner = useRef(owner); currentOwner.current = owner
  const scope = useMemo(() => ({ workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }), [context.key, task.id, task.spaceId, task.createdAt])
  const bridge = api && Object.hasOwn(api, 'cruxMaterials') ? api.cruxMaterials : undefined
  const draftScope = useTaskDraft(snapshot, context, { kind: 'details', spaceId: task.spaceId, task, creationContext: ['shared-task-materials'] })
  const [draft, setDraft] = useTaskDraftField<Draft | null>(draftScope, 'editor', null)
  const [creation, setCreation] = useTaskDraftField<CreateDraft | null>(draftScope, 'create', null)
  const [intent, setIntent] = useTaskDraftField<TeamTaskMaterialCommand | null>(draftScope, 'command', null)
  const [list, setList] = useState<TeamTaskMaterialList | null>(null)
  const [view, setView] = useState<TeamTaskMaterialView | null>(null)
  const [readRevision, setReadRevision] = useState<number>()
  const [pending, setPending] = useState<CruxMaterialPending[]>([])
  const [directoryLoading, setDirectoryLoading] = useState(false), [reading, setReading] = useState(false)
  const loading = directoryLoading || reading
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [directoryError, setDirectoryError] = useState('')
  const [notice, setNotice] = useState(''), [saveState, setSaveState] = useState<MaterialSaveState>('clean')
  const [autoSave, setAutoSave] = useState(!draft?.fromCollaboration && !draft?.source)
  const [access, setAccess] = useState<{ documentId: string; revision: number; editors: string[]; approvers: string[] } | null>(null)
  const flight = useRef(false), reads = useRef(0), directoryReads = useRef(0), editGeneration = useRef(0), mounted = useRef(false)
  const latest = useRef({ draft, view, intent, creation }); latest.current = { draft, view, intent, creation }
  const handledEntry = useRef(0)
  const latestEntry = useRef(entryRequest); latestEntry.current = entryRequest
  const announcedCommits = useRef(new Set<string>())
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; reads.current++; directoryReads.current++ } }, [])
  const actor = context.actorId ?? ''
  const isShared = context.state !== 'local'
  const writable = context.state === 'connected' && owner.canWrite() && Boolean(bridge)
  const members = snapshot.members.filter((member) => snapshot.spaces.find((space) => space.id === task.spaceId)?.memberIds.includes(member.id))
  const canCreate = writable && (task.creatorId === actor || (task.workflow ? task.workflow.handlerId === actor : task.assigneeIds.includes(actor)) || snapshot.spaces.find((space) => space.id === task.spaceId)?.ownerId === actor)
  const changed = Boolean(draft && view && draft.documentId === view.document.documentId && (draft.title !== view.selected.title || draft.text !== view.text))
  const stale = Boolean(draft && view && draft.documentId === view.document.documentId && draft.baseDraftRevision !== view.document.draftRevision)
  const reviewStale = Boolean(view && (view.document.revision !== readRevision || view.authorizationRevision !== list?.authorizationRevision ||
    view.authorizationRevision !== context.authorizationRevision || directoryError))
  const originStale = Boolean(creation?.requirementOrigin && (creation.requirementOrigin.sourceDigest !== inputs?.adoption?.fence.sourceDigest ||
    creation.requirementOrigin.taskUpdatedAt !== inputs?.adoption?.fence.taskUpdatedAt))
  const currentSource = inputs?.adoption?.fence.taskUpdatedAt === task.updatedAt &&
    inputs?.authorizationRevision === context.authorizationRevision && inputs?.instanceId === context.instanceId &&
    inputs?.epoch === context.epoch && inputs?.projectId === context.projectId ? documentSource(inputs, task) : undefined
  const waitingForSource = Boolean(documents && (!inputs || inputs.adoption && !currentSource))
  const candidateSource = creation?.source ?? draft?.source
  const sourceChanged = Boolean(candidateSource && candidateSource !== currentSource)
  const plan = currentSource && planBasis(inputs)
  const addition = useMemo(() => {
    if (!documents || !inputs || !view || !currentSource || draft || creation || reviewStale ||
      view.selected.versionId !== view.document.draft.versionId || !view.document.editorIds.includes(actor)) return ''
    return suggestedAddition(view.document.kind, view.text, inputs, documents.confirmed)
  }, [documents?.confirmed, inputs, view, currentSource, draft, creation, reviewStale, actor])
  const adopted = inputs?.current?.documents.find(item => item.documentId === view?.document.documentId)
  const canAdopt = writable && inputs?.adoption?.canAdopt && !['testing', 'acceptance', 'needs_info', 'done'].includes(task.workflow?.stage ?? '')
  async function readBasis(expected?: string): Promise<TaskInputRead> {
    const result = await api.cruxGovernance?.inputs(scope)
    const live = useCrux.getState()
    const original = live.snapshot?.tasks.find(item => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId)
    if (!result?.ok || !original || !currentOwner.current.canWrite() || live.workspaceContext.state !== 'connected' ||
      result.value.instanceId !== context.instanceId || result.value.epoch !== context.epoch || result.value.projectId !== context.projectId ||
      live.workspaceContext.authorizationRevision !== context.authorizationRevision || result.value.authorizationRevision !== context.authorizationRevision ||
      !documentSource(result.value, original) || expected && (documentSource(result.value, original) !== expected ||
        result.value.adoption?.fence.taskUpdatedAt !== original.updatedAt)) {
      throw Error('任务依据或访问权限已变化，请刷新本轮依据并核对。')
    }
    return result.value
  }

  async function beginDraft(kind: TeamTaskMaterialKind): Promise<void> {
    const generation = editGeneration.current
    const ticket = ++reads.current
    setNotice('')
    setError('')
    setReading(true)
    try {
      // A just-committed adoption may still be travelling through the task snapshot.
      const basis = inputs?.adoption && (kind === 'prd' || kind === 'implement') ? await readBasis() : inputs
      if (!currentOwner.current.canWrite() || reads.current !== ticket || editGeneration.current !== generation ||
        latest.current.draft || latest.current.intent || latest.current.creation || flight.current) return
      const source = basis?.adoption
      const template = initialTaskMaterial(kind, source?.brief.title ?? task.title)
      const selectedPlan = kind === 'implement' && planBasis(basis)
      if (kind === 'prd' && source) {
        const { title, description, acceptanceCriteria } = source.brief
        const text = [`# ${title}`, description, '## 验收标准', acceptanceCriteria.map(item => `- ${item}`).join('\n')].filter(Boolean).join('\n\n')
        setCreation({ kind, title: template.title, text, approverId: '',
          requirementOrigin: { taskUpdatedAt: source.fence.taskUpdatedAt, sourceDigest: source.fence.sourceDigest } })
      } else if (selectedPlan) {
        setCreation({ kind, title: template.title, text: initialPlan(template.title, selectedPlan), approverId: '', source: documentSource(basis, task) })
      } else setCreation({ kind, ...template, approverId: '' })
      editGeneration.current++
    } catch (cause) {
      if (currentOwner.current.owns() && reads.current === ticket) setError(message(cause))
    } finally {
      if (mounted.current && reads.current === ticket) setReading(false)
    }
  }

  const load = useCallback(async (requireClear = false): Promise<TeamTaskMaterialList | null> => {
    if (!bridge || !isShared || !currentOwner.current.owns()) return null
    const ticket = ++directoryReads.current
    setDirectoryLoading(true); setDirectoryError('')
    try {
      const [documents, operations] = await Promise.all([bridge.list({ ...scope, limit: 20 }), bridge.pending(scope)])
      if (!currentOwner.current.owns() || ticket !== directoryReads.current) return null
      if (!documents.ok) { if (documents.code !== 'NETWORK_UNAVAILABLE') { setList(null); setView(null) }; throw Error(documents.error) }
      setList(documents.value)
      // Directory refreshes carry current ACL and review state, while the reader
      // keeps its explicitly selected, digest-verified version and body.
      setView((current) => {
        if (!current) return current
        const document = documents.value.page.items.find((item) => item.documentId === current.document.documentId)
        if (document && document.revision < current.document.revision) return current
        return document ? { ...current, document } : documents.value.page.hasMore ? current : null
      })
      if (operations.ok) setPending(operations.value)
      else setError(operations.error)
      if (requireClear && (!operations.ok || operations.value.length)) {
        setNotice('请先核对材料待处理操作，再选择方案。')
        return null
      }
      return documents.value
    } catch (cause) { if (currentOwner.current.owns() && ticket === directoryReads.current) { setError(message(cause)); setDirectoryError(message(cause)) }; return null }
    finally { if (mounted.current && ticket === directoryReads.current) setDirectoryLoading(false) }
  }, [bridge, scope, isShared])
  useEffect(() => { if (active) void load() }, [active, load, task.updatedAt, context.authorizationRevision, context.revision, context.state])
  useEffect(() => {
    if (!isShared || !onReviewState) return
    const listed = list?.page.items.find((item) => item.kind === 'prd') ?? null
    const opened = view?.document.kind === 'prd' ? view.document : null
    const document = opened && (!listed || opened.revision > listed.revision) ? opened : listed
    const review = document?.latestSubmission ?? document?.approved
    const versionNumber = review ? document?.draft.versionId === review.versionId ? document.draft.number : view?.selected.versionId === review.versionId ? view.selected.number : undefined : document?.draft.number
    onReviewState({ state: !bridge || directoryError ? 'unavailable' : list ? 'ready' : 'loading', document, versionNumber,
      refreshing: directoryLoading, incomplete: Boolean(list?.page.hasMore), ...(!bridge ? { error: '当前客户端未加载共享材料能力。' } : directoryError ? { error: directoryError } : {}) })
  }, [isShared, onReviewState, list, view, bridge, directoryError, directoryLoading])

  async function open(documentId: string, versionId?: string, preserveDraft = false): Promise<TeamTaskMaterialView | null> {
    if (!bridge || !currentOwner.current.owns()) return null
    const ticket = ++reads.current
    const inputGeneration = editGeneration.current
    const resuming = !latest.current.view && latest.current.draft?.documentId === documentId
    setReading(true); setError('')
    try {
      const result = await bridge.read({ ...scope, documentId, ...(versionId ? { versionId } : {}) })
      if (!currentOwner.current.owns() || ticket !== reads.current) return null
      if (!result.ok) { if (result.code !== 'NETWORK_UNAVAILABLE') setView(null); throw Error(result.error) }
      const next = result.value
      if (next.instanceId !== context.instanceId || next.epoch !== context.epoch || next.document.projectId !== context.projectId ||
        next.document.taskId !== task.id || next.document.taskCreatedAt !== task.createdAt || next.document.spaceId !== task.spaceId ||
        next.document.documentId !== documentId || versionId && next.selected.versionId !== versionId) throw Error('返回的材料不属于原任务或选定版本。')
      if (!preserveDraft && inputGeneration !== editGeneration.current) return null
      setReadRevision(next.document.revision)
      setView(next)
      if (!preserveDraft && !resuming && inputGeneration === editGeneration.current) { setDraft(null); setSaveState('clean'); editGeneration.current++ }
      else if (resuming) {
        const retained = latest.current.draft
        setSaveState(latest.current.intent ? 'unknown' : retained && (retained.text !== next.text || retained.title !== next.selected.title) ? 'dirty' : 'clean')
      }
      return next
    } catch (cause) { if (currentOwner.current.owns() && ticket === reads.current) setError(message(cause)); return null }
    finally { if (mounted.current && ticket === reads.current) setReading(false) }
  }

  async function accept(receipt: TeamTaskMaterialReceipt, original: TeamTaskMaterialCommand | null, submittedGeneration: number): Promise<void> {
    if (!currentOwner.current.owns()) return
    if (receipt.taskId !== scope.taskId || receipt.spaceId !== scope.spaceId || receipt.taskCreatedAt !== scope.taskCreatedAt || receipt.epoch !== context.epoch) throw Error('材料回执不属于原任务。')
    // Material commits advance the workspace head. Refresh both native/Web client
    // caches and the visible source before a following workflow command can use CAS.
    const refreshed = await useCrux.getState().run('刷新材料评审工作区', async () => currentOwner.current.owns()
      ? api.crux.snapshot() : { ok: false as const, error: '原材料工作区已变化，请回原任务核对。' })
    if (!currentOwner.current.owns()) return
    if (!refreshed?.ok) setError(`材料操作已有回执，工作区刷新尚未确认。${refreshed && !refreshed.ok ? refreshed.error : '请重新加载原工作区后再交接任务。'}`)
    if (!announcedCommits.current.has(receipt.commandId)) { announcedCommits.current.add(receipt.commandId); onCommitted?.(receipt) }
    if (receipt.outcome === 'conflict-preserved') {
      setSaveState('conflict'); setAutoSave(false)
      setNotice('并发修改已另存为候选，当前共享草稿没有被覆盖。请先比较，再明确合并。')
      const next = await open(receipt.documentId, receipt.versionId ?? undefined, true)
      if (next) setIntent((current) => current?.commandId === receipt.commandId ? null : current)
    } else {
      if (receipt.action === 'setAccess') {
        setAccess(null)
        setIntent((current) => current?.commandId === receipt.commandId ? null : current)
        setNotice('文档协作者已更新。')
        await open(receipt.documentId, latest.current.view?.selected.versionId, true)
        await load()
        return
      }
      // A body read can be slower than the acknowledgement. Keep the live editor
      // until that read completes, then acknowledge only the submitted input.
      setNotice('已收到原操作回执，正在核对正文…')
      const next = await open(receipt.documentId, receipt.versionId ?? undefined, true)
      if (!next) {
        if (currentOwner.current.owns()) {
          setAutoSave(false); setSaveState('unknown')
          setNotice('原操作已有回执，正文尚未核对；请保留修改并核对原结果。')
        }
        await load()
        return
      }
      setIntent((current) => current?.commandId === receipt.commandId ? null : current)
      setNotice(receipt.action === 'approve' ? '此固定版本已批准，任务阶段保持原状态。' : receipt.action === 'submit' ? '此固定版本已提交评审。' : receipt.action === 'reject' ? '已记录退回意见。' : '共享草稿已保存。')
      if (original?.action === 'create' && latest.current.creation?.kind === original.kind && latest.current.creation.title === original.title
        && latest.current.creation.text === original.text && original.approverIds.includes(latest.current.creation.approverId)) setCreation(null)
      const editingContinued = editGeneration.current !== submittedGeneration
      if (editingContinued && latest.current.draft?.documentId === receipt.documentId && original?.action === 'saveDraft' && receipt.versionId) {
        setDraft({ ...latest.current.draft, baseDraftRevision: receipt.draftRevision, baseVersionId: receipt.versionId })
        setSaveState('dirty')
      } else if (!editingContinued) { setDraft(null); setSaveState('saved') }
      else if (!latest.current.draft && (!latest.current.intent || latest.current.intent.commandId === receipt.commandId)) setSaveState('saved')
    }
    await load()
  }

  async function execute(command: TeamTaskMaterialCommand): Promise<void> {
    if (!bridge || !writable || flight.current || latest.current.intent) return
    flight.current = true; setBusy(true); setError(''); setNotice(''); setIntent(command)
    const submitted = editGeneration.current
    if (command.action === 'saveDraft') setSaveState('saving')
    try {
      const result = await bridge.command({ ...scope, command })
      if (!currentOwner.current.owns()) return
      if (!result.ok) {
        if (!result.outcomeUnknown) setIntent(null)
        setAutoSave(false); setSaveState(result.outcomeUnknown ? 'unknown' : 'error'); setError(result.error)
        return
      }
      await accept(result.value.result, command, submitted)
    } catch (cause) { if (currentOwner.current.owns()) { setError(message(cause)); setAutoSave(false); setSaveState('unknown') } }
    finally { flight.current = false; if (mounted.current) setBusy(false); void load() }
  }

  async function recover(commandId: string, retry = false): Promise<void> {
    if (!bridge || !currentOwner.current.owns() || flight.current) return
    flight.current = true; setBusy(true); setError('')
    try {
      const result = retry ? await bridge.retry({ ...scope, commandId }) : await bridge.reconcile({ ...scope, commandId })
      if (!currentOwner.current.owns()) return
      if (!result.ok) throw Error(result.error)
      const value = result.value
      const receipt = value && ('result' in value ? value.result : value)
      if (receipt) await accept(receipt, latest.current.intent?.commandId === commandId ? latest.current.intent : null, -1)
      else setNotice('尚无确定回执；这不表示原操作被取消。可以继续核对，或明确使用原内容重试。')
    } catch (cause) { if (currentOwner.current.owns()) setError(message(cause)) }
    finally { flight.current = false; if (mounted.current) setBusy(false); void load() }
  }

  async function save(preserveConflict = false): Promise<void> {
    const editor = latest.current.draft, current = latest.current.view
    if (!editor || !current || editor.documentId !== current.document.documentId || !writable || flight.current || latest.current.intent ||
      !current.document.editorIds.includes(actor) || !preserveConflict && editor.baseDraftRevision !== current.document.draftRevision ||
      !context.epoch || editor.source && editor.source !== currentSource) return
    const references = [...current.selected.references]
    const creationReference = latestEntry.current?.creationReference
    if (creationReference && current.document.kind === 'design' && !references.some((reference) => reference.kind === 'creation' && reference.creationId === creationReference.creationId && reference.revisionId === creationReference.revisionId)) references.push({ kind: 'creation', ...creationReference })
    const generation = editGeneration.current
    try {
      const expectedDigest = await taskMaterialDigest(editor.text)
      if (editor.source) await readBasis(editor.source)
      if (!currentOwner.current.canWrite() || generation !== editGeneration.current || flight.current || latest.current.intent) return
      await execute({ action: 'saveDraft', commandId: crypto.randomUUID(), expectedEpoch: context.epoch, spaceId: task.spaceId, taskCreatedAt: task.createdAt,
        documentId: editor.documentId, expectedDraftRevision: editor.baseDraftRevision, title: editor.title, text: editor.text, expectedDigest, references })
    } catch (cause) { if (currentOwner.current.owns()) { setError(message(cause)); setAutoSave(false) } }
  }
  useEffect(() => {
    if (!writable || !autoSave || !changed || stale || !active || busy || intent || saveState === 'unknown' || saveState === 'conflict' || !draft?.title.trim() || !draft.text.trim() || draft.source) return
    const timer = window.setTimeout(() => { void save() }, 1000)
    return () => window.clearTimeout(timer)
    // The captured draft identity/value determines the next bounded autosave.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [writable, autoSave, changed, stale, active, busy, intent, saveState, draft, context.epoch])

  async function create(): Promise<void> {
    if (!creation || !canCreate || !actor || !context.epoch || !creation.approverId || flight.current || intent || originStale || sourceChanged) return
    const captured = creation, generation = editGeneration.current
    try {
      const expectedDigest = await taskMaterialDigest(captured.text)
      if (captured.source) await readBasis(captured.source)
      if (!currentOwner.current.canWrite() || generation !== editGeneration.current || flight.current || latest.current.intent) return
      await execute({ action: 'create', commandId: crypto.randomUUID(), expectedEpoch: context.epoch, spaceId: task.spaceId, taskCreatedAt: task.createdAt,
        ...(captured.requirementOrigin ? { requirementOrigin: captured.requirementOrigin } : {}),
        kind: captured.kind, title: captured.title, text: captured.text, expectedDigest, references: latestEntry.current?.creationReference && captured.kind === 'design' ? [{ kind: 'creation' as const, ...latestEntry.current.creationReference }] : [], editorIds: [actor], approverIds: [captured.approverId] })
    } catch (cause) { if (currentOwner.current.owns()) setError(message(cause)) }
  }
  useEffect(() => {
    if (!entryRequest || entryRequest.requestId === handledEntry.current || !active || loading || busy || !currentOwner.current.owns()) return
    if (waitingForSource && !entryRequest.documentId && !entryRequest.planText && entryRequest.mode !== 'review' &&
      (entryRequest.kind === 'prd' || entryRequest.kind === 'implement')) return
    handledEntry.current = entryRequest.requestId
    const planText = entryRequest.kind === 'implement' ? entryRequest.planText : undefined
    if (planText) onPlanHandled?.(entryRequest.requestId)
    // Opening a work area must not replace an existing edit or unresolved command.
    if (latest.current.draft || latest.current.creation || latest.current.intent) { setNotice('当前编辑或原操作仍保留，请先保存或核对，再打开另一份材料。'); return }
    setNotice('')
    void (async () => {
      const current = await load(Boolean(planText))
      if (!current || !currentOwner.current.owns() || latestEntry.current?.requestId !== entryRequest.requestId) return
      if (latest.current.draft || latest.current.creation || latest.current.intent) { setNotice('当前编辑或原操作仍保留，请先保存或核对，再打开另一份材料。'); return }
      if (entryRequest.documentId) { await open(entryRequest.documentId, entryRequest.versionId); return }
      const existing = current.page.items.find((item) => item.kind === entryRequest.kind)
      if (planText) {
        const canFill = (): boolean => {
          const state = useCrux.getState()
          const live = state.snapshot?.tasks.find(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt)
          return currentOwner.current.canWrite() && latestEntry.current?.requestId === entryRequest.requestId &&
            state.workspaceContext.state === 'connected' && state.workspaceContext.actorId === actor &&
            live?.workflow?.stage === 'planning' && live.workflow.handlerId === actor && live.assigneeGeneration === task.assigneeGeneration &&
            !latest.current.creation && !latest.current.draft && !latest.current.intent && !flight.current
        }
        if (!canFill() || current.page.hasMore || current.instanceId !== context.instanceId || current.epoch !== context.epoch ||
          current.authorizationRevision !== context.authorizationRevision || current.projectId !== context.projectId ||
          current.taskId !== task.id || current.taskCreatedAt !== task.createdAt || current.spaceId !== task.spaceId) {
          setNotice('请先核对原任务和材料目录，再选择方案。')
          return
        }
        if (!existing && canCreate) {
          setCreation({ kind: 'implement', title: initialTaskMaterial('implement', task.title).title, text: planText, approverId: '' })
        } else if (existing) {
          const next = await open(existing.documentId, existing.draft.versionId, true)
          if (!next || !canFill()) return
          if (next.instanceId !== current.instanceId || next.epoch !== current.epoch || next.authorizationRevision !== current.authorizationRevision ||
            next.document.projectId !== current.projectId || next.document.kind !== 'implement' ||
            !next.document.editorIds.includes(actor) || next.document.latestSubmission?.status === 'pending' ||
            next.document.draftRevision !== existing.draftRevision || next.document.draft.versionId !== next.selected.versionId) {
            setNotice('请先核对当前实施计划的编辑权限、草稿版本和待评审版本。')
            return
          }
          if (next.text === planText) { setNotice('当前共享草稿已是所选方案。'); return }
          setAutoSave(false)
          setDraft({ documentId: existing.documentId, baseDraftRevision: existing.draftRevision, baseVersionId: next.selected.versionId,
            title: next.selected.title, text: planText, fromCollaboration: true })
          setSaveState('dirty')
        } else { setNotice('当前账号无法创建实施计划。'); return }
        editGeneration.current++
        setNotice('所选方案已填入本机草稿，核对后请手动保存并提交评审。')
        return
      }
      if (existing) {
        const review = entryRequest.mode === 'review' ? existing.latestSubmission?.status === 'pending' ? existing.latestSubmission : existing.approved : null
        await open(existing.documentId, review?.versionId)
      }
      else if (entryRequest.mode === 'review') setNotice(`尚无${TASK_MATERIAL_LABELS[entryRequest.kind]}共享材料，请先创建或核对材料目录。`)
      else if (canCreate && !current.page.hasMore) await beginDraft(entryRequest.kind)
    })()
  }, [entryRequest, active, loading, busy, canCreate, load, waitingForSource])
  function decide(action: 'submit' | 'approve' | 'reject', reason?: string): void {
    if (!view || !context.epoch || !writable || changed || intent || reviewStale || loading || readRevision === undefined) return
    const base = { commandId: crypto.randomUUID(), expectedEpoch: context.epoch, spaceId: task.spaceId, taskCreatedAt: task.createdAt, documentId: view.document.documentId, expectedRevision: readRevision }
    if (action === 'submit') void execute({ ...base, action, expectedDraftRevision: view.document.draftRevision, versionId: view.selected.versionId, bodyDigest: view.selected.bodyDigest })
    else {
      const submission = view.document.latestSubmission
      if (!submission || submission.status !== 'pending' || submission.versionId !== view.selected.versionId || submission.bodyDigest !== view.selected.bodyDigest) return
      if (action === 'approve') void execute({ ...base, action, submissionId: submission.submissionId, bodyDigest: submission.bodyDigest })
      else if (reason) void execute({ ...base, action, submissionId: submission.submissionId, bodyDigest: submission.bodyDigest, reason })
    }
  }

  if (!isShared) return <section className="rounded-my-base border border-my-line p-3 text-my-xs text-my-tertiary" aria-label="任务共享材料">连接团队服务后，可共享需求、设计和实施文档；现有本机材料仍保留。</section>
  return <section className="task-materials min-w-0 space-y-3 rounded-my-base border border-my-line p-3" aria-label="任务共享材料">
    <header className="flex flex-wrap items-center gap-2"><FileText size={16} /><h3 className="flex-1 text-my-sm font-medium text-my-primary">共享材料与评审</h3><Button size="sm" variant="ghost" aria-label="刷新任务材料" disabled={!bridge || loading || busy} onClick={() => void load()}><RefreshCw size={14} /></Button></header>
    {!bridge ? <p role="status" className="text-my-xs text-my-secondary">当前客户端尚未加载团队材料能力，请更新并重新打开。</p> : <>
      {error && <p role="alert" className="collab-inline-error">{error}</p>}{notice && <p role="status" className="text-my-xs text-my-secondary">{notice}</p>}
      {context.state === 'offline' && <p role="status" className="text-my-xs text-my-warning-text">{changed || creation ? '离线修改仅保留在当前页，尚未安全保存；关闭或刷新可能丢失。' : '当前离线，正在显示上次已核对的材料。'}</p>}
      {loading && !list && <p role="status" className="text-my-xs text-my-tertiary">正在读取任务材料…</p>}
      {list && <div className="flex flex-wrap gap-2">{list.page.items.map(item => {
        const fixed = inputs?.current?.documents.find(doc => doc.documentId === item.documentId)
        const reviewing = item.latestSubmission?.status === 'pending' ? item.latestSubmission : null
        const version = draft?.documentId === item.documentId ? item.draft.versionId : fixed?.versionId ?? reviewing?.versionId ?? item.approved?.versionId
        return <Button key={item.documentId} size="sm" variant={view?.document.documentId === item.documentId ? 'neutral' : 'outline'}
          disabled={busy || Boolean(creation || intent) || changed || Boolean(draft && draft.documentId !== item.documentId)}
          onClick={() => void open(item.documentId, version)}>
          {TASK_MATERIAL_LABELS[item.kind]}{fixed && inputs?.withdrawnVersions?.includes(fixed.versionId) ? ' · 已撤回' : fixed ? ' · 本轮采用' : item.approved ? ' · 已批准' : ''}
          {reviewing ? ' · 待审' : item.draft.versionId !== fixed?.versionId && item.draft.versionId !== item.approved?.versionId ? ` · 草稿 v${item.draft.number}` : ''}
        </Button>
      })}
        {canCreate && !list.page.hasMore && (Object.keys(TASK_MATERIAL_LABELS) as TeamTaskMaterialKind[]).filter((kind) => !list.page.items.some((item) => item.kind === kind)).map((kind) => <Button key={kind} size="sm" variant="ghost"
          disabled={busy || loading || Boolean(creation || draft || intent) || changed || waitingForSource && (kind === 'prd' || kind === 'implement')}
          onClick={() => void beginDraft(kind)}><Plus size={13} />{TASK_MATERIAL_LABELS[kind]}</Button>)}
      </div>}
      {waitingForSource && canCreate && <p role="status" className="my-item-description">任务与本轮依据尚未同步，请在「本轮采用与规则」中核对。</p>}
      {list?.page.hasMore && <p role="status" className="text-my-xs text-my-warning-text">材料目录尚不完整，请重新核对后再创建同类材料。</p>}
      {(creation?.kind ?? view?.document.kind) === 'implement' && inputs?.adoption && !plan &&
        <p role="status" className="my-item-description">请先核对本轮依据，再把确认的范围和验收项带入实施计划。</p>}
      {sourceChanged && <div role="status" className="space-y-2 rounded-my-base bg-my-warning-subtle p-3 text-my-xs text-my-warning-text">
        <p>请重新核对带入的依据，当前编辑仍保留。</p>
        {inputs?.adoption && currentSource && <>
          <p className="whitespace-pre-wrap break-words">{inputs.adoption.brief.description}</p>
          {inputs.adoption.brief.acceptanceCriteria.map((value, index) => <p key={index} className="break-words">{value}</p>)}
          {plan && <p className="break-words">{plan.label}</p>}
          {((creation?.kind ?? view?.document.kind) === 'prd' || plan) &&
            <Button size="sm" disabled={busy || !writable || Boolean(intent)} onClick={() => {
              if (creation) setCreation({ ...creation, source: currentSource })
              else if (draft) setDraft({ ...draft, source: currentSource })
              editGeneration.current++
            }}>已核对，保留我的编辑</Button>}
        </>}
      </div>}
      {creation && <div className="space-y-3 rounded-my-base bg-my-layer-1 p-3">
        <h4 className="text-my-sm font-medium">创建{TASK_MATERIAL_LABELS[creation.kind]}共享草稿</h4>
        <p className="my-item-description">保存后，能访问此任务和所引材料的成员可阅读下方正文。评审人可以批准或退回。</p>
        {originStale && inputs?.adoption && <div className="space-y-2 rounded-my-base bg-my-warning-subtle p-3 text-my-xs text-my-warning-text">
          <p>任务来源已更新，请把下面的内容与草稿比较。</p>
          <p className="whitespace-pre-wrap break-words">{inputs.adoption.brief.description}</p>
          {inputs.adoption.brief.acceptanceCriteria.map((value, index) => <p key={index}>{value}</p>)}
          <Button size="sm" disabled={busy || Boolean(intent)} onClick={() => {
            if (!inputs.adoption) return
            const { taskUpdatedAt, sourceDigest } = inputs.adoption.fence
            setCreation({ ...creation, requirementOrigin: { taskUpdatedAt, sourceDigest } })
            editGeneration.current++
          }}>已核对，保留我的草稿</Button>
        </div>}
        <Field label="标题"><input autoFocus className={inputClass} value={creation.title} disabled={busy} maxLength={300} onChange={(event) => { setCreation({ ...creation, title: event.target.value }); editGeneration.current++ }} /></Field>
        <Field label="正文"><textarea className={textareaClass} rows={12} value={creation.text} disabled={busy} onChange={(event) => { setCreation({ ...creation, text: event.target.value }); editGeneration.current++ }} /></Field>
        <Field label="评审人"><Select value={creation.approverId} disabled={busy} onChange={(val) => { setCreation({ ...creation, approverId: val }); editGeneration.current++ }} options={[{ value: '', label: '请选择空间成员' }, ...members.map((member) => ({ value: member.id, label: member.name }))]} /></Field>
        <div className="flex justify-end gap-2"><Button size="sm" variant="ghost" disabled={busy || Boolean(intent)} onClick={() => {
          editGeneration.current++
          setCreation(null)
        }}>取消</Button><Button size="sm" variant="primary" disabled={!canCreate || busy || originStale || sourceChanged || Boolean(intent) || !creation.title.trim() || !creation.text.trim() || !creation.approverId} onClick={() => void create()}>创建共享草稿</Button></div>
      </div>}
      {view && !creation && <>
        {(canCreate || view.document.ownerId === actor && writable) && <Button size="sm" variant="ghost" disabled={busy || Boolean(intent)} onClick={() => setAccess({ documentId: view.document.documentId, revision: view.document.revision, editors: [...view.document.editorIds], approvers: [...view.document.approverIds] })}>管理文档协作者</Button>}
        {access?.documentId === view.document.documentId && <div className="space-y-3 rounded-my-base bg-my-layer-1 p-3" aria-label="文档协作者设置">
          <fieldset className="min-w-0 space-y-2" disabled={busy || Boolean(intent)}><legend className="text-my-xs font-medium">可编辑草稿</legend><div className="flex flex-wrap gap-3">{members.map((member) => <label key={member.id} className="flex items-center gap-2 text-my-xs"><Checkbox checked={access.editors.includes(member.id)} onChange={(checked) => setAccess({ ...access, editors: checked ? [...access.editors, member.id] : access.editors.filter((id) => id !== member.id) })} />{member.name}</label>)}</div></fieldset>
          <fieldset className="min-w-0 space-y-2" disabled={busy || Boolean(intent)}><legend className="text-my-xs font-medium">可批准或退回</legend><div className="flex flex-wrap gap-3">{members.map((member) => <label key={member.id} className="flex items-center gap-2 text-my-xs"><Checkbox checked={access.approvers.includes(member.id)} onChange={(checked) => setAccess({ ...access, approvers: checked ? [...access.approvers, member.id] : access.approvers.filter((id) => id !== member.id) })} />{member.name}</label>)}</div></fieldset>
          {access.revision !== view.document.revision && <p role="status" className="text-my-xs text-my-warning-text">协作者设置的原版本已变化，请重新打开并核对。</p>}
          <div className="flex justify-end gap-2"><Button size="sm" variant="ghost" disabled={busy} onClick={() => setAccess(null)}>取消</Button><Button size="sm" disabled={!writable || busy || Boolean(intent) || !context.epoch || !access.editors.length || !access.approvers.length || access.revision !== view.document.revision} onClick={() => { if (context.epoch) void execute({ action: 'setAccess', commandId: crypto.randomUUID(), expectedEpoch: context.epoch, spaceId: task.spaceId, taskCreatedAt: task.createdAt, documentId: access.documentId, expectedRevision: access.revision, editorIds: access.editors, approverIds: access.approvers }) }}>保存协作者</Button></div>
        </div>}
        {view.document.editorIds.includes(actor) && <div className="flex flex-wrap items-center gap-2 text-my-xs text-my-secondary">
          <span>自动保存草稿</span>
          <Switch label="自动保存共享草稿" checked={autoSave} disabled={!writable || busy || Boolean(intent || draft?.source) || stale || saveState === 'conflict'} onChange={setAutoSave} />
          {draft?.source && <span>已带入本机草稿，手动保存后对可读此材料的成员可见。</span>}
        </div>}
        {(stale || saveState === 'conflict') && draft && <div className="space-y-2 rounded-my-base bg-my-warning-subtle p-3 text-my-xs text-my-warning-text">
          <p>共享草稿已变化，请比较双方的修改。</p>
          {stale && saveState !== 'conflict' && writable && view.document.editorIds.includes(actor) &&
            <Button size="sm" disabled={busy || sourceChanged || Boolean(intent)} onClick={() => void save(true)}>将我的修改另存为并发副本</Button>}
          <Button size="sm" disabled={busy || loading} onClick={() => void open(view.document.documentId, view.document.draft.versionId, true)}>读取当前共享稿</Button>
          {view.selected.versionId === view.document.draft.versionId && <div className="space-y-2">
            <pre className="my-scrollbar max-h-52 overflow-auto whitespace-pre-wrap break-words">{view.text}</pre>
            <Button size="sm" disabled={busy || Boolean(intent) || !writable} onClick={() => {
              setDraft({ ...draft, baseDraftRevision: view.document.draftRevision, baseVersionId: view.selected.versionId })
              setSaveState('dirty')
              setAutoSave(false)
            }}>已核对，按当前版本继续编辑</Button>
          </div>}
          <DraftConflictDisclosure text={draft.text} />
        </div>}
        <TaskMaterialDocument key={`${view.document.documentId}:${entryRequest?.requestId ?? 0}`} view={inputs?.withdrawnVersions?.includes(view.selected.versionId) ? { ...view, withdrawn: true } : view} actorId={actor} initialMode={entryRequest?.kind === view.document.kind && entryRequest.mode !== 'review' ? 'edit' : 'read'} title={draft?.documentId === view.document.documentId ? draft.title : view.selected.title}
          text={draft?.documentId === view.document.documentId ? draft.text : view.text} saveState={stale ? 'conflict' : saveState} busy={busy || loading || Boolean(intent)} writable={writable} changed={changed}
          reviewStale={reviewStale} adoptedVersion={adopted?.versionId} sourceChanged={sourceChanged}
          addition={pending.length ? undefined : addition}
          onAppend={() => {
            if (!addition || !currentSource || latest.current.draft || latest.current.intent || flight.current || !currentOwner.current.canWrite()) return
            editGeneration.current++
            setAutoSave(false)
            setDraft({ documentId: view.document.documentId, baseDraftRevision: view.document.draftRevision, baseVersionId: view.selected.versionId,
              title: view.selected.title, text: `${view.text}\n\n${addition}`, source: currentSource })
            setSaveState('dirty')
          }}
          onDiscard={draft?.source && !stale && saveState !== 'conflict' ? () => {
            editGeneration.current++
            setDraft(null)
            setSaveState('clean')
            setError('')
          } : undefined}
          onReload={() => void open(view.document.documentId, view.selected.versionId)}
          onAdopt={canAdopt && inputs && documents ? () => documents.showInputs({ document: view, inputs }) : undefined}
          onChange={value => {
            if (!currentOwner.current.canWrite()) return
            editGeneration.current++
            if (!flight.current && !intent && !stale && value.title === view.selected.title && value.text === view.text) {
              setDraft(null)
              setSaveState('clean')
              return
            }
            setDraft({
              documentId: view.document.documentId, baseDraftRevision: draft?.baseDraftRevision ?? view.document.draftRevision,
              baseVersionId: draft?.baseVersionId ?? view.selected.versionId, fromCollaboration: draft?.fromCollaboration, source: draft?.source, ...value
            })
            setSaveState('dirty')
          }}
          onSave={() => void save()} onSubmit={() => decide('submit')} onDecide={decide} onSelectVersion={(versionId) => { if (!changed) void open(view.document.documentId, versionId) }} />
        {!reviewStale && <TaskMaterialHistory key={`${view.document.documentId}:${view.document.revision}:${view.selected.versionId}:${view.authorizationRevision}`}
          bridge={bridge} scope={scope} view={view} busy={busy || changed || Boolean(intent)} onSelect={id => void open(view.document.documentId, id)}
          onMerge={writable && view.document.editorIds.includes(actor) && view.selected.versionId === view.document.draft.versionId ? candidate => {
            editGeneration.current++
            setDraft({ documentId: view.document.documentId, baseDraftRevision: view.document.draftRevision, baseVersionId: view.selected.versionId,
              title: candidate.selected.title, text: candidate.text })
            setAutoSave(false)
            setSaveState('dirty')
            setNotice('并发副本已放入本机草稿，请核对修改后保存。')
          } : undefined} />}
        {!inputs?.adoption && onOpenInputs && view.document.kind === 'implement' && view.document.approved?.versionId === view.selected.versionId &&
          !changed && <Button size="sm" variant="outline" disabled={busy} onClick={() => onOpenInputs()}>选择已批准的实施计划</Button>}
      </>}
      {(intent || pending.length > 0) && <div className="space-y-2 border-t border-my-line pt-3" aria-label="材料待核对操作"><h4 className="text-my-xs font-medium">待核对操作</h4>{[...new Set([...(intent ? [intent.commandId] : []), ...pending.map((item) => item.commandId)])].map((id) => <div key={id} data-command-id={id} className="flex flex-wrap items-center gap-2 text-my-xs"><span className="min-w-0 flex-1">{pending.find((item) => item.commandId === id)?.error ?? '原操作结果待核对'}</span><Button size="sm" disabled={busy} onClick={() => void recover(id)}>核对原结果</Button><Button size="sm" disabled={busy || !writable} onClick={() => void recover(id, true)}>以原内容重试</Button></div>)}</div>}
    </>}
  </section>
}
