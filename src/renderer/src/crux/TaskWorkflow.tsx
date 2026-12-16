import { useShallow } from 'zustand/react/shallow'
import { useContext, useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { ArrowRight, Check, CheckCheck, ChevronRight, CircleCheck, ClipboardCheck, Code2, FileQuestion, FileText, Loader2, MoreHorizontal, Palette, Pencil, Play, RotateCcw, Send, ShieldCheck, Users, X, type LucideIcon } from 'lucide-react'
import type { CruxExecutorRef, CruxSnapshot, CruxTask, CruxTaskAction, CruxTaskStage, CruxTaskWorkKind, CruxTransitionTaskInput } from '@shared/crux'
import type { CruxWorkLocal } from '@shared/crux-work'
import type { CruxTestDelivery } from '@shared/crux-task-progress'
import type { ProductTaskApi, ProductTaskResults } from '@shared/product-task-entry'
import type { TaskMaterialInputReference } from '@shared/task-material-inputs'
import { taskInputCanonical } from '@shared/team-canonical'
import { generalWorkIsFixed, requiresWorkflowCodeDelivery, taskInputTransitionFence, type TaskInputRead } from '@shared/team-task-inputs'
import { currentTaskTestSubmission, getCruxTaskActions, getCruxTaskStageMetadata, isCruxTriageManager } from '@shared/crux-domain/workflow'
import { api, hasIpc } from '../api'
import { DesktopTaskLocator } from './development/DesktopTaskLocator'
import { Button, Checkbox, DisclosureGrid, Dropdown, DropdownItem, Modal, ModalPresence, Tooltip } from '../my/ui'
import { useInteractionGuard, useInteractionSignal } from '../utils/interaction-scope'
import { TeamMarkdown } from '../team/TeamMarkdown'
import { availableExecutionTargets, useCrux } from './store'
import { Field, inputClass, textareaClass } from './ui'
import { Select } from '../components/Select'
import { openLocalWork } from './local-work'
import { nativeDevelopmentApi } from './development/bridge'
import { TaskDevelopmentCard } from './development/TaskDevelopmentCard'
import { productTaskApi, testHandoffBlocker } from './development/product-task-api'
import { outputNames } from './development/product-task-launch'
import { TaskExecutionResults } from './TaskExecutionResults'
import { TaskPlanningCard } from './development/TaskPlanningCard'
import { TaskWorkflowCollaboration } from './execution/TaskCollaboration'
import { EditorTaskBridge } from './EditorBridge'
import type { TaskSourceOwner } from './pages/task-detail/use-task-source'
import { useTaskDraft, useTaskDraftField } from './pages/task-detail/task-drafts'
import { TaskMaterials, type TaskMaterialEntryRequest, type TaskMaterialReviewState } from './task-materials/TaskMaterials'
import { TaskDocumentScope } from './task-materials/task-document-scope'
import { ManualDesignDraft, WorkflowWorkbench } from './workflow-stage/WorkflowWorkbench'
import { WorkflowAgentSetup } from './workflow-stage/WorkflowAgentSetup'
import { WorkflowSpaceMembers } from './workflow-stage/WorkflowSpaceMembers'
import { recipientRole, workflowActionBlocker, workflowInputIdentity, workflowNeedsInputCheck, workflowRecipients } from '@workspace/collaboration/workflow-stage/recipients'
import { DesignRevisionPicker } from './workflow-stage/DesignRevisionPicker'
import { designReferenceBody, matchesDesignReference, taskDesignReference, type DesignReference } from '@workspace/collaboration/workflow-stage/design-reference'
import { AssignedTaskNextStep } from './workflow-stage/AssignedTaskNextStep'
import { hasAssignedNextStep, workflowActionLabel } from '@workspace/collaboration/workflow-stage/action-labels'
import { buildTaskTestRun, TaskTestRunFields, type TestRunDraft } from './workflow-stage/TaskTestRunFields'
import './workflow-stage/workflow-stage.css'

function WorkflowDetailsDisclosure({ label, defaultOpen = false, className = '', summaryClassName = '', children }: {
  label: string; defaultOpen?: boolean; className?: string; summaryClassName?: string; children: ReactNode
}): JSX.Element {
  const [open, setOpen] = useState(defaultOpen)
  return <div className={className}>
    <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={`inline-flex cursor-pointer items-center gap-1 text-left transition-colors hover:text-my-primary ${summaryClassName}`.trim()}>
      <ChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
      <span>{label}</span>
    </button>
    <DisclosureGrid open={open}>{children}</DisclosureGrid>
  </div>
}

const ACTION_ICONS: Record<CruxTaskAction, LucideIcon> = {
  accept: Check, arrange: Users, request_info: FileQuestion, supplement: Pencil, decline: X,
  start_design: Palette, submit_design: Send, approve_design: CheckCheck, return_design: RotateCcw,
  begin_development: Play, approve_plan: ClipboardCheck, submit_test: Send, return_development: RotateCcw,
  pass_test: ShieldCheck, accept_delivery: CheckCheck, return_delivery: RotateCcw, submit_delivery: Send, reassign: Users
}
const BODY_LABELS: Partial<Record<CruxTaskAction, string>> = {
  request_info: '需要补充的内容', supplement: '补充说明', decline: '不采纳原因', submit_design: '设计内容与评审重点',
  approve_design: '交接说明（选填）', return_design: '调整意见', approve_plan: '实现方案与检查范围',
  submit_test: '改动说明与检查结果', return_development: '复现步骤、实际结果与预期', pass_test: '测试记录（选填）',
  accept_delivery: '验收说明或证据', return_delivery: '未满足的验收点', submit_delivery: '产出链接或交付说明', reassign: '交接说明（选填）'
}
const BODY_REQUIRED = new Set<CruxTaskAction>(['request_info', 'supplement', 'decline', 'submit_design', 'return_design', 'approve_plan', 'submit_test', 'return_development', 'accept_delivery', 'return_delivery', 'submit_delivery'])
const HANDED = new Set<CruxTaskAction>(['arrange', 'reassign', 'request_info', 'supplement', 'submit_design', 'approve_design', 'return_design', 'submit_test', 'return_development', 'pass_test', 'return_delivery', 'submit_delivery'])
function deliverySummary(value: ProductTaskResults | CruxTestDelivery): string {
  const source = 'source' in value ? value.source : value.codeSource
  const outputs = new Set(value.artifacts.map(item => outputNames[item.kind] ?? item.title))
  if (source?.kind === 'selected-files') {
    outputs.delete('工程文件')
    const paths = Object.values(source.targetPaths ?? {})
    outputs.add(paths.length === 1 && paths[0].length < 100 ? paths[0] : `${source.files.length} 个工程文件`)
  }
  if (source?.kind === 'git-commit') outputs.add(`提交 ${source.commit.slice(0, 12)}`)
  return `请核对本轮${outputs.size ? [...outputs].join('、') : '执行成果'}，按验收标准逐项测试并记录结果。`
}

function reviewedDelivery(value: ProductTaskResults | null) {
  if (!value?.executionId) return undefined
  return { executionId: value.executionId, manifest: value.manifest, checkpoint: value.checkpoint }
}

async function recheckDelivery(client: ProductTaskApi, query: Parameters<ProductTaskApi['results']>[0],
  expected: ProductTaskResults | null, inputs?: TaskInputRead): Promise<string | undefined> {
  const reply = await client.results(query)
  if (!reply.ok) return reply.error
  const blocker = testHandoffBlocker(reply.value, inputs)
  if (blocker) return blocker
  if (taskInputCanonical(reviewedDelivery(reply.value) ?? null) !== taskInputCanonical(reviewedDelivery(expected) ?? null)) {
    return '提测版本已更新，请关闭后刷新本轮成果。'
  }
}

function actorId(snapshot: CruxSnapshot): string | null {
  const context = useCrux.getState().workspaceContext
  return context.actorId ?? (context.state === 'local' ? snapshot.members.find((member) => member.role === 'owner')?.id ?? null : null)
}

function WorkflowRail({ task, cancelled }: { task: CruxTask; cancelled: boolean }): JSX.Element {
  const stage = task.workflow?.stage
  const stageIndex = (value: CruxTaskStage | undefined): number => !value || ['accepted', 'needs_info'].includes(value) ? 0 : ['design_ready', 'designing', 'design_review'].includes(value) ? 1 : ['dev_ready', 'planning', 'developing'].includes(value) ? 2 : value === 'testing' ? 3 : 4
  const current = task.triagePending ? 0 : stageIndex(stage === 'needs_info' ? task.workflow?.resumeStage : stage)
  const visited = new Set((task.workflow?.history ?? []).flatMap((event) => [stageIndex(event.fromStage), stageIndex(event.toStage)]))
  const steps = (task.workKind === 'general'
    ? [{ label: '接纳', icon: FileText, index: 0 }, { label: '处理', icon: Pencil, index: 2 }, { label: '验收', icon: ShieldCheck, index: 4 }]
    : [{ label: '接纳', icon: FileText, index: 0 }, { label: '设计', icon: Palette, index: 1 }, { label: '开发', icon: Code2, index: 2 }, { label: '测试', icon: ClipboardCheck, index: 3 }, { label: '验收', icon: ShieldCheck, index: 4 }]).filter((step) => step.index !== 1 || !task.workflow?.history.some((event) => event.action === 'arrange' && event.toStage === 'dev_ready'))
  return <ol className="collab-stage-rail" aria-label="任务交接阶段">{steps.map(({ label, icon: Icon, index }, i) => {
    const complete = visited.has(index) && (index < current || stage === 'done')
    const skipped = index < current && !visited.has(index)
    return <li key={label} data-state={cancelled ? 'cancelled' : complete ? 'complete' : skipped ? 'skipped' : index === current ? 'current' : 'upcoming'} aria-current={!cancelled && stage !== 'done' && index === current ? 'step' : undefined}><span className="collab-stage-icon">{cancelled ? <X size={14} /> : complete ? <Check size={14} /> : <Icon size={14} />}</span><span>{label}{skipped ? '（未经过）' : ''}</span>{i < steps.length - 1 && <ArrowRight size={12} className="collab-stage-arrow" aria-hidden="true" />}</li>
  })}</ol>
}

export function TaskWorkflow({ snapshot, task, source, resourceRefresh = 0, workflowInputs, onOpenInputs, onOpenResources, onMaterialCommitted, collaborationDisabled }: { snapshot: CruxSnapshot; task: CruxTask; source: TaskSourceOwner; resourceRefresh?: number; workflowInputs?: TaskInputRead | null; onOpenInputs?(): void; onOpenResources?(): void; onMaterialCommitted?(): void; collaborationDisabled?: boolean }): JSX.Element {
  const { workspaceContext, busy, run, developmentRevision } = useCrux(useShallow((s) => ({ workspaceContext: s.workspaceContext, busy: s.busy, run: s.run, developmentRevision: s.developmentRevision })))
  const actor = actorId(snapshot)
  const [executionResultsRevision, setExecutionResultsRevision] = useState(0)
  const [nativeResults, setNativeResults] = useState<ProductTaskResults | null>(null)
  const [planningOccupied, setPlanningOccupied] = useState(false)
  const [planningOwnerRevision, setPlanningOwnerRevision] = useState(0)
  const planningOwner = useRef<boolean | null>(null)
  const [dialog, setDialog] = useState<{ action: CruxTaskAction; stage: CruxTaskStage | undefined; body?: string; plan?: TaskMaterialInputReference; inputs?: TaskInputRead; delivery?: ProductTaskResults; webDelivery?: CruxTestDelivery | null } | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [openDevelopment, setOpenDevelopment] = useState(0)
  const [locatorOpen, setLocatorOpen] = useState(false)
  const [materialEntry, setMaterialEntry] = useState<TaskMaterialEntryRequest>()
  const documents = useContext(TaskDocumentScope)
  const [localReview, setLocalReview] = useState<TaskMaterialReviewState>({ state: 'loading', document: null, refreshing: true, incomplete: false })
  const reviewState = documents?.review ?? localReview
  const [success, setSuccess] = useState<{ updatedAt: string; message: string } | null>(null)
  const workbench = useRef<HTMLDivElement>(null)
  const collaboration = useRef<HTMLDivElement>(null)
  const materials = useRef<HTMLDivElement>(null)
  const development = useRef<HTMLDivElement>(null)
  const [materialsOpen, setMaterialsOpen] = useState(false)
  const [developmentOpen, setDevelopmentOpen] = useState(task.workflow?.stage === 'developing')
  useEffect(() => { setDevelopmentOpen(task.workflow?.stage === 'developing') }, [task.workflow?.stage])
  const mounted = useRef(true)
  const inFlight = useRef(false)
  const canInteract = useInteractionGuard()
  const interactionSignal = useInteractionSignal()
  const scopeKey = workspaceContext.key
  const handler = task.workflow?.handlerId ?? task.assigneeIds[0]
  const writable = hasIpc && !snapshot.spaces.find((space) => space.id === task.spaceId)?.archived
  const owns = (): boolean => {
    const current = useCrux.getState()
    return mounted.current && canInteract() && !interactionSignal?.aborted && source.canWrite() && current.developmentRevision === developmentRevision && Boolean(current.snapshot &&
      current.snapshot.tasks.some((item) => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId &&
        item.workKind === task.workKind && (item.workflow?.handlerId ?? item.assigneeIds[0]) === handler))
  }
  const canHandle = Boolean(writable && actor && (handler === actor || ((task.triagePending || !task.workflow || task.workflow.stage === 'accepted') && (task.creatorId === actor || isCruxTriageManager(snapshot, task.spaceId, actor)))))
  const canTransfer = Boolean(writable && actor && isCruxTriageManager(snapshot, task.spaceId, actor))
  const roles = task.workflow?.deliveryState?.roles
  const canAct = (action: CruxTaskAction): boolean => canHandle || Boolean(writable && actor && roles &&
    (['pass_test', 'return_development'].includes(action) ? roles.testOwnerId === actor : ['accept_delivery', 'return_delivery'].includes(action) && (task.workKind === 'general' ? roles.acceptanceOwnerId : roles.testOwnerId) === actor))
  const canInspectBinding = Boolean(canHandle && handler === actor && task.workKind === 'code')
  const hasBegunDevelopment = Boolean(task.workflow && (['planning', 'developing', 'testing', 'acceptance', 'done'].includes(task.workflow.stage) || task.workflow.history.some((event) => event.action === 'begin_development')))
  const showDevelopment = (canInspectBinding || workspaceContext.state !== 'local' && task.workKind === 'code') && !task.triagePending && (task.workflow?.stage === 'dev_ready' || hasBegunDevelopment)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { setNativeResults(null) }, [task.id, task.createdAt, task.updatedAt])
  function completed(action: CruxTaskAction, updated: CruxSnapshot): void {
    if (!source.owns()) return
    const next = updated.tasks.find((item) => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId)
    if (!next?.workflow) return
    const nextHandler = updated.members.find((item) => item.id === next.workflow?.handlerId)?.name ?? '待核对处理人'
    const ended = next.workflow.stage === 'done'
    const cancelled = updated.taskStatuses.find((item) => item.id === next.statusId)?.category === 'cancelled'
    setError('')
    const stage = getCruxTaskStageMetadata(next.workflow.stage).label
    const message = action === 'arrange' && hasAssignedNextStep(task)
      ? `${stage} · 处理人：${nextHandler}`
      : `${workflowActionLabel(action, task)}已确认 · ${cancelled ? '任务已取消' : `当前${stage}`} · ${ended ? `最后处理同事：${nextHandler}` : `由 ${nextHandler} 接续处理`}`
    setSuccess({ updatedAt: next.updatedAt, message })
    setDialog(null)
    requestAnimationFrame(() => {
      if (!source.owns()) return
      const target = action === 'approve_plan' ? usesCollaboration ? collaboration.current : development.current : workbench.current
      target?.focus({ preventScroll: true })
      target?.scrollIntoView({ block: 'nearest' })
    })
  }
  function openMaterial(kind: TaskMaterialEntryRequest['kind'], mode: 'work' | 'review' = 'work', planText?: string): void {
    if (!source.owns()) return
    if (documents) {
      documents.showEditor({ kind, mode, planText })
      return
    }
    setMaterialsOpen(true)
    setMaterialEntry((current) => ({ kind, mode, requestId: (current?.requestId ?? 0) + 1, planText }))
    requestAnimationFrame(() => { if (source.owns()) materials.current?.scrollIntoView({ block: 'nearest' }) })
  }
  function actionBlocker(action: CruxTaskAction): string | null {
    if (action === 'submit_test' && nativeResults?.device?.pendingRemainingWork !== undefined) {
      return '请先在执行成果中核对上次设备交接。'
    }
    const blocked = workflowActionBlocker(snapshot, task, action, actor, workflowInputs)
    const settings = workflowInputs?.current?.template?.settings
    if (blocked || action !== 'approve_plan' || settings?.kind !== 'workflow-template' || !settings.collaboration) return blocked
    const needsPlan = settings.nodes.some(node => node.stage === 'planning' && node.outputs.includes('implement') ||
      node.stage === 'developing' && node.inputs.includes('implement'))
    if (needsPlan && !workflowInputs?.current?.documents.some(document => document.kind === 'implement')) {
      return '请先在“选择流程与材料”中采纳已批准的实施计划。'
    }
    return null
  }
  const openDesign = (): void => openMaterial('design')
  async function enterPlanning(prepared: CruxWorkLocal): Promise<void> {
    if (!owns()) return
    if (task.workflow?.stage === 'dev_ready') {
      const result = await run(workflowActionLabel('begin_development', task), async () => owns()
        ? api.crux.transitionTask({ taskId: task.id, action: 'begin_development', expectedStage: task.workflow?.stage, expectedUpdatedAt: task.updatedAt })
        : { ok: false as const, error: '原任务来源已不可操作，请重新打开。' })
      if (!owns()) return
      if (!result?.ok) throw Error(result && !result.ok ? result.error : '操作尚未完成，请核对任务后重试')
    }
    setError('')
    await openLocalWork(scopeKey, task.id, prepared)
  }
  async function begin(): Promise<void> {
    if (!owns() || inFlight.current || useCrux.getState().busy) return
    const team = workspaceContext.state !== 'local' ? productTaskApi() : null
    if (!team && !nativeDevelopmentApi()) {
      setLocatorOpen(true)
      return
    }
    setDevelopmentOpen(true)
    if (team && task.workflow?.stage === 'dev_ready') {
      inFlight.current = true; setPending(true); setError('')
      try {
        const entry = await team.read({ workspaceKey: scopeKey, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt })
        if (!owns()) return
        if (!entry?.ok) { setError(entry && !entry.ok ? entry.error : '开发环境尚未核对。'); return }
        if (entry.value.owner === 'native') {
          const result = await run(workflowActionLabel('begin_development', task), () => api.crux.transitionTask({ taskId: task.id, action: 'begin_development', expectedStage: task.workflow?.stage, expectedUpdatedAt: task.updatedAt,
            ...(task.workflow?.deliveryState && { expectedDeliveryRevision: task.workflow.deliveryState.revision }) }))
          if (!source.owns()) return
          if (!result?.ok) { setError(result && !result.ok ? result.error : '操作未完成，请核对原任务。'); return }
          completed('begin_development', result.data)
        }
      } catch (cause) { if (source.owns()) setError(cause instanceof Error ? cause.message : '开发环境尚未核对。'); return }
      finally { inFlight.current = false; if (mounted.current) setPending(false) }
    }
    setError(''); setOpenDevelopment((value) => value + 1)
  }
  async function invoke(action: CruxTaskAction): Promise<void> {
    if (!owns() || inFlight.current || useCrux.getState().busy) return
    const blocker = actionBlocker(action)
    if (blocker) { setError(blocker); return }
    if (action === 'begin_development') { await begin(); return }
    if (action === 'approve_plan' && workspaceContext.state === 'connected' && api.cruxGovernance) {
      if (planningOccupied) { setError('请先停止并核对原规划清理。'); return }
      inFlight.current = true; setPending(true); setError('')
      try {
        const query = { workspaceKey: scopeKey, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }
        const inputs = await api.cruxGovernance.inputs(query)
        if (!source.owns()) return
        if (!inputs.ok) throw Error(inputs.error)
        if (workflowInputs && workflowInputIdentity(workflowInputs) !== workflowInputIdentity(inputs.value)) {
          throw Error('采用的流程或材料已变化，请重新核对任务输入。')
        }
        const plans = inputs.value.current?.documents.filter(reference => reference.kind === 'implement') ?? []
        if (plans.length === 1) {
          const plan = plans[0], document = await api.cruxGovernance.readDocument({ ...query, reference: plan })
          if (!source.owns()) return
          if (!document.ok) throw Error(document.error)
          if (taskInputCanonical(document.value.reference) !== taskInputCanonical(plan)) throw Error('原技术方案固定版本已变化，请重新核对任务输入。')
          setDialog({ action, stage: task.workflow?.stage, body: document.value.text, plan, inputs: inputs.value })
        } else if (plans.length > 1) throw Error('任务采用了多份技术方案，请先在采用输入中明确本次方案。')
        else setDialog({ action, stage: task.workflow?.stage, inputs: inputs.value })
      } catch (cause) { if (source.owns()) setError(cause instanceof Error ? cause.message : '已采用方案读取失败。') }
      finally { inFlight.current = false; if (mounted.current) setPending(false) }
      return
    }
    if (action === 'submit_test' && handoffReady && designatedTester && nativeResults && workflowInputs) {
      inFlight.current = true
      setPending(true); setError('')
      try {
        const result = await run('人工确认并交给测试', async () => {
          if (!owns()) return { ok: false as const, error: '原任务来源已不可操作，请重新打开。' }
          const native = productTaskApi()
          if (!native?.finish) return { ok: false as const, error: '当前客户端无法核对原执行交付，请更新后重试。' }
          const query = { workspaceKey: scopeKey, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }
          const inputs = await api.cruxGovernance?.inputs(query)
          if (!owns() || !inputs?.ok || workflowInputIdentity(workflowInputs) !== workflowInputIdentity(inputs.value)) {
            return { ok: false as const, error: '任务采用的材料、流程或职责已变化，请重新核对后提测。' }
          }
          const current = useCrux.getState().snapshot
          if (!current || !workflowRecipients(current, task, action, undefined, false, inputs.value)
            .some(item => item.member.id === designatedTester && item.member.id !== actor)) {
            return { ok: false as const, error: '请重新选择本轮的独立测试人员。' }
          }
          const stale = await recheckDelivery(native, query, nativeResults, inputs.value)
          if (stale || !owns()) return { ok: false as const, error: stale || '原任务来源已变化。' }
          const finish = await native.finish({ ...query, expectedDelivery: reviewedDelivery(nativeResults) })
          if (!owns()) return { ok: false as const, error: '原任务来源已变化，请重新打开。' }
          if (!finish.ok) return { ok: false as const, error: finish.error }
          const delivery = reviewedDelivery(finish.value)
          if (!delivery?.manifest || !delivery.checkpoint || !finish.value.finalized ||
            taskInputCanonical(delivery) !== taskInputCanonical(reviewedDelivery(nativeResults))) return { ok: false as const, error: '交付版本已更新，请查看当前成果后再提测。' }
          if (finish.value.handoffPreflight?.ready !== true) return { ok: false as const, error: finish.value.handoffPreflight?.blockers[0] ?? '原执行交付尚未齐备。' }
          const blocker = workflowActionBlocker(current, task, action, actor, inputs.value)
          if (blocker) return { ok: false as const, error: blocker }
          const transition: CruxTransitionTaskInput = { taskId: task.id, action, expectedStage: task.workflow?.stage, expectedUpdatedAt: task.updatedAt,
            body: deliverySummary(finish.value), assigneeId: designatedTester,
            ...(task.workflow?.deliveryState ? { expectedDeliveryRevision: task.workflow.deliveryState.revision, deliveryId: task.workflow.deliveryState.currentDeliveryId } : {}),
            executionDelivery: { executionId: delivery.executionId, manifest: delivery.manifest, checkpoint: delivery.checkpoint },
            expectedInputs: taskInputTransitionFence(inputs.value) }
          return api.crux.transitionTask(transition)
        })
        if (!source.owns()) return
        if (result?.ok) completed(action, result.data)
        else setError(result && !result.ok ? result.error : '提测尚未完成，请核对结果后重试')
      } finally { inFlight.current = false; if (mounted.current) setPending(false) }
      return
    }
    if (action === 'submit_test') {
      if (needsDesktop) {
        inFlight.current = true
        setPending(true)
        setError('')
        try {
          if (!api.cruxProgress?.testDelivery) throw Error('当前客户端无法核对交付，请更新后重试。')
          const reply = await api.cruxProgress.testDelivery({ workspaceKey: scopeKey, taskId: task.id,
            taskCreatedAt: task.createdAt, spaceId: task.spaceId, requiresCode })
          if (!owns()) return
          if (!reply.ok) throw Error(reply.error)
          if (!reply.value && requiresCode) {
            throw Error('本轮代码还没有交付，请在桌面完成开发并确认交付清单。')
          }
          if (reply.value && reply.value.reference.executionId === previousTest?.executionDelivery?.executionId) {
            throw Error('上次交付已退回，请在原任务完成修正并确认新的交付。')
          }
          setDialog({ action, stage: task.workflow?.stage, inputs: workflowInputs ?? undefined, webDelivery: reply.value,
            ...(reply.value && { body: deliverySummary(reply.value) }) })
          return
        } catch (cause) {
          if (source.owns()) setError(cause instanceof Error ? cause.message : '无法核对交付，请稍后重试。')
          return
        } finally {
          inFlight.current = false
          if (mounted.current) setPending(false)
        }
      }
      setDialog({ action, stage: task.workflow?.stage, ...(nativeResults?.executionId ? { body: deliverySummary(nativeResults), delivery: nativeResults } : {}) })
      return
    }
    if (action === 'start_design' || action === 'accept') {
      inFlight.current = true
      setPending(true); setError('')
      try {
        const result = await run(workflowActionLabel(action, task), async () => owns()
          ? api.crux.transitionTask({ taskId: task.id, action, expectedStage: task.workflow?.stage, expectedUpdatedAt: task.updatedAt })
          : { ok: false as const, error: '原任务来源已不可操作，请重新打开。' })
        if (!source.owns()) return
        if (result?.ok) { completed(action, result.data); if (action === 'start_design') openDesign() }
        else setError(result && !result.ok ? result.error : '操作未完成')
      } finally { inFlight.current = false; if (mounted.current) setPending(false) }
      return
    }
    setDialog({ action, stage: task.workflow?.stage })
  }
  const cancelled = snapshot.taskStatuses.find((status) => status.id === task.statusId)?.category === 'cancelled'
  const closed = cancelled || snapshot.taskStatuses.find((status) => status.id === task.statusId)?.category === 'done'
  const actions = !closed ? getCruxTaskActions(task) : []
  const reviewingPrd = reviewState.state === 'ready' && reviewState.document?.latestSubmission?.status === 'pending'
  const primaryCandidate = task.triagePending && actions.includes('arrange') && canHandle ? 'arrange' : actions.find((action) => canAct(action) && !['request_info', 'decline', 'return_design', 'return_development', 'return_delivery', 'reassign'].includes(action))
  const previousTest = task.workflow?.history.slice().reverse().find(item => item.action === 'submit_test' && item.executionDelivery)
  const handoffBlocker = testHandoffBlocker(nativeResults, workflowInputs)
  const deliveryReady = Boolean(nativeResults?.executionId && !handoffBlocker && nativeResults.device?.pendingRemainingWork === undefined &&
    nativeResults.executionId !== previousTest?.executionDelivery?.executionId &&
    (nativeResults.finalized || nativeResults.nativeCleanupConfirmed === true
    && nativeResults.artifacts.length && ['confirmed', 'needs-code'].includes(nativeResults.sync?.state ?? '')))
  const requiresCode = requiresWorkflowCodeDelivery(workflowInputs?.current)
  const needsDesktop = workspaceContext.state !== 'local' && !productTaskApi() && !nativeDevelopmentApi()
  const checkingInputs = workflowInputs === null && Boolean(onOpenInputs)
  const deferDelivery = primaryCandidate === 'submit_test' && workspaceContext.state !== 'local' &&
    (checkingInputs || Boolean(task.executor || requiresCode || handoffBlocker) && Boolean(productTaskApi()) && !deliveryReady)
  const primary = deferDelivery ? undefined : primaryCandidate
  const secondary = actions.filter((action) => canAct(action) && action !== primaryCandidate && !['request_info', 'decline', 'reassign'].includes(action))
  const more = actions.filter((action) => (['request_info', 'decline', 'reassign'].includes(action) ||
    deferDelivery && !requiresCode && !handoffBlocker && !checkingInputs && action === 'submit_test') && (canHandle || canTransfer && action === 'reassign'))
  const executionFirst = showDevelopment && ['developing', 'testing', 'acceptance', 'done'].includes(task.workflow?.stage ?? '')
  const adoptedTemplate = workflowInputs?.current?.template?.settings
  const usesCollaboration = adoptedTemplate?.kind === 'workflow-template' && Boolean(adoptedTemplate.collaboration)
  const developmentCard = showDevelopment && !needsDesktop && <TaskDevelopmentCard snapshot={snapshot} task={task} resourceRefresh={resourceRefresh} usesCollaboration={usesCollaboration}
    planningOwnerRevision={planningOwnerRevision} openRequest={openDevelopment} onOpenInputs={onOpenInputs}
    onOpenAssignment={canHandle && actions.includes('reassign') ? () => void invoke('reassign') : undefined}
    onOpenResources={onOpenResources} onExecutionChanged={() => setExecutionResultsRevision(revision => revision + 1)}
    onEnter={enterPlanning} />
  const deliveryState = task.workflow?.deliveryState
  const eligibleTesters = primaryCandidate === 'submit_test'
    ? workflowRecipients(snapshot, task, 'submit_test', undefined, false, workflowInputs)
      .filter(({ member }) => member.id !== actor && (deliveryState ? member.id === deliveryState.roles.testOwnerId : member.projectRoles?.includes('tester'))) : []
  const designatedTester = eligibleTesters.length === 1 ? eligibleTesters[0].member.id : undefined
  const handoffReady = Boolean(deliveryReady && workflowInputs && nativeResults?.handoffPreflight?.ready && (!deliveryState || deliveryState.currentDeliveryId))
  function actionButton(action: CruxTaskAction, primaryAction = false): JSX.Element {
    if (requiresCode && generalWorkIsFixed(task) && (action === 'arrange' || action === 'submit_delivery') && onOpenInputs) {
      return <Button key={action} size="sm" variant="outline" disabled={pending || busy} onClick={onOpenInputs}>核对日常工作流程</Button>
    }
    if (action === 'arrange' && hasAssignedNextStep(task)) return <AssignedTaskNextStep
      key={JSON.stringify([task.id, task.createdAt, handler, task.workflow?.history.at(-1)?.id])}
      task={task} source={source} disabled={pending || busy || workflowInputs === null && Boolean(onOpenInputs)}
      designFirst={workflowInputs?.current?.template?.settings.kind === 'workflow-template' &&
        workflowInputs.current.template.settings.nodes.some(node => node.stage === 'designing' || node.stage === 'design_ready' || node.stage === 'design_review')}
      onCompleted={updated => completed(action, updated)} />
    const Icon = ACTION_ICONS[action]
    const unavailable = action === 'begin_development' && !nativeDevelopmentApi() && !productTaskApi()
    const label = action === 'submit_test' && handoffReady && designatedTester
      ? `确认交给${snapshot.members.find(member => member.id === designatedTester)?.name ?? '负责人'}测试`
      : action === 'submit_test' && needsDesktop && requiresCode ? '核对交付并提测'
      : action === 'arrange' && task.triagePending ? '分配负责人' : workflowActionLabel(action, task)
    const blocker = actionBlocker(action)
    return <Tooltip key={action} label={blocker ?? (action === 'approve_plan' && planningOccupied ? '请先停止并核对原规划清理' : unavailable ? '查看原团队、空间与任务的桌面定位信息' : label)} side="bottom"><Button variant={primaryAction ? 'primary' : 'outline'} size="sm" disabled={pending || busy || Boolean(blocker) || action === 'approve_plan' && planningOccupied} onClick={() => void invoke(action)}>{pending && primaryAction ? <Loader2 size={14} className="animate-spin" /> : <Icon size={14} />}{unavailable ? '在桌面继续开发' : label}</Button></Tooltip>
  }
  const workbenchView = <div key="workbench" ref={workbench} tabIndex={-1}><WorkflowWorkbench snapshot={snapshot} task={task} cancelled={cancelled} canHandle={canHandle || actions.some(canAct)} onMaterialWork={openMaterial} onOpenInputs={onOpenInputs} shared={workspaceContext.state !== 'local'} reviewState={reviewState} actorId={actor} writable={Boolean(writable && workspaceContext.state === 'connected')} actions={<>
      {primary && actionButton(primary, !reviewingPrd)}{secondary.map((action) => actionButton(action))}
      {more.length > 0 && <Dropdown align="right" width={170} trigger={({ toggle }) => <Button size="sm" variant="ghost" onClick={toggle} aria-label="更多流程操作"><MoreHorizontal size={16} /></Button>}>{close => more.map((action) => <DropdownItem key={action} disabled={busy || pending} onClick={() => { close(); void invoke(action) }} icon={<span>{action === 'decline' ? <X size={14} /> : action === 'reassign' ? <Users size={14} /> : <FileQuestion size={14} />}</span>}>{workflowActionLabel(action, task)}</DropdownItem>)}</Dropdown>}
    </>} /></div>
  const collaborationPanel = workspaceContext.state !== 'local' && task.workflow && <div key="collaboration" ref={collaboration} tabIndex={-1}>
      <TaskWorkflowCollaboration task={task} inputs={workflowInputs}
        disabled={Boolean(collaborationDisabled || busy || pending)} onOpenInputs={onOpenInputs} onOpenResources={onOpenResources}
        onOpenMaterial={() => openMaterial('implement')} onSelectPlan={text => {
          if (owns() && task.workflow?.stage === 'planning') openMaterial('implement', 'work', text)
        }} />
      <EditorTaskBridge task={task} context={workspaceContext} />
    </div>
  const collaborationFirst = usesCollaboration || task.workflow?.stage === 'planning'
  return <section className="collab-task-workflow" aria-label="任务流程">
    {(closed || !hasAssignedNextStep(task)) && <WorkflowRail task={task} cancelled={cancelled} />}
    {success?.updatedAt === task.updatedAt && <p role="status" className="workflow-transition-result"><CircleCheck size={17} /><span>{success.message}</span></p>}
    {collaborationFirst && collaborationPanel}
    {!executionFirst && workbenchView}
    {showDevelopment && workspaceContext.state !== 'local' && <TaskPlanningCard key={`planning:${scopeKey}:${actor}:${task.id}:${task.createdAt}`} snapshot={snapshot} task={task} onOwnerChange={occupied => {
      setPlanningOccupied(occupied)
      if (planningOwner.current !== null && planningOwner.current !== occupied) setPlanningOwnerRevision(revision => revision + 1)
      planningOwner.current = occupied
    }} onOpenMaterial={receipt => {
      if (!source.owns()) return
      setMaterialsOpen(true)
      setMaterialEntry(current => ({ kind: 'implement', mode: 'work', requestId: (current?.requestId ?? 0) + 1, documentId: receipt.documentId, versionId: receipt.versionId ?? undefined }))
      onMaterialCommitted?.()
      requestAnimationFrame(() => { if (source.owns()) materials.current?.scrollIntoView({ block: 'nearest' }) })
    }} />}
    {needsDesktop && (showDevelopment || usesCollaboration) && <Modal open={locatorOpen} width={460} placement="center"
      ariaLabel="在桌面继续开发" onClose={() => setLocatorOpen(false)}>
      <div className="space-y-4 p-5">
        <h3 className="my-item-title">在桌面继续开发</h3>
        <DesktopTaskLocator snapshot={snapshot} task={task} context={workspaceContext} available={source.available} ownsSource={source.owns} />
        <div className="flex justify-end"><Button size="sm" variant="outline" onClick={() => setLocatorOpen(false)}>关闭</Button></div>
      </div>
    </Modal>}
    {needsDesktop && (showDevelopment || usesCollaboration) && ['planning', 'developing'].includes(task.workflow?.stage ?? '') &&
      <div><Button size="sm" variant="outline" onClick={() => setLocatorOpen(true)}>在桌面继续开发</Button></div>}
    {usesCollaboration ? developmentCard : showDevelopment && !needsDesktop && <div key={task.workflow?.stage} ref={development} tabIndex={-1} className="space-y-3">
      <button type="button" aria-expanded={developmentOpen} onClick={() => setDevelopmentOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-left transition-colors hover:text-my-primary">
        <ChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${developmentOpen ? 'rotate-90' : ''}`} />
        <span>工程与执行</span>
      </button>
      <DisclosureGrid open={developmentOpen}>
        {developmentCard}
      </DisclosureGrid>
    </div>}
    <TaskExecutionResults key={`results:${scopeKey}:${actor}:${task.id}:${task.createdAt}:${workspaceContext.authorizationRevision}:${currentTaskTestSubmission(task)?.executionDelivery?.manifest.versionId ?? ''}`} task={task} inputs={workflowInputs} refreshRevision={executionResultsRevision} onRead={setNativeResults} />
    {executionFirst && workbenchView}
    {!collaborationFirst && collaborationPanel}
    <div ref={materials} className="workflow-stage-materials">
      <button type="button" aria-expanded={materialsOpen} onClick={() => setMaterialsOpen((v) => !v)} className="inline-flex cursor-pointer items-center gap-1 text-left transition-colors hover:text-my-primary">
        <ChevronRight size={12} className={`shrink-0 transition-transform duration-150 ${materialsOpen ? 'rotate-90' : ''}`} />
        <span>阶段材料与版本</span>
      </button>
      <DisclosureGrid open={materialsOpen}>
        {workspaceContext.state === 'local' && task.workflow?.stage === 'designing' && <ManualDesignDraft snapshot={snapshot} task={task} openRequest={materialEntry?.requestId ?? 0} disabled={!canHandle || busy || pending} onSubmit={(body) => { if (owns()) setDialog({ action: 'submit_design', stage: task.workflow?.stage, body }) }} />}
        <TaskMaterials snapshot={snapshot} task={task} entryRequest={materialEntry} onReviewState={documents ? undefined : setLocalReview}
          onOpenInputs={onOpenInputs} onPlanHandled={requestId => setMaterialEntry(current => current?.requestId === requestId ? { ...current, planText: undefined } : current)}
          onCommitted={() => { if (source.owns()) onMaterialCommitted?.() }} />
      </DisclosureGrid>
    </div>
    {error && <div className="collab-inline-error" role="alert">{error}</div>}
    <ModalPresence value={dialog}>{(activeDialog) => <WorkflowActionDialog key={`${scopeKey}:${actor}:${task.id}:${activeDialog.action}${activeDialog.plan ? `:${taskInputCanonical(activeDialog.plan)}` : ''}`} source={source} snapshot={snapshot} task={task} workflowInputs={activeDialog.inputs ?? workflowInputs} action={activeDialog.action} expectedStage={activeDialog.stage} initialBody={activeDialog.body} initialPlan={activeDialog.plan} delivery={activeDialog.delivery} webDelivery={activeDialog.webDelivery} onEditPlan={plan => {
      if (!source.owns()) return
      setMaterialsOpen(true)
      setDialog(null)
      setMaterialEntry(current => ({ kind: 'implement', mode: 'work', requestId: (current?.requestId ?? 0) + 1, documentId: plan.documentId }))
      requestAnimationFrame(() => { if (source.owns()) materials.current?.scrollIntoView({ block: 'nearest' }) })
    }} onClose={() => setDialog(null)} onCompleted={(updated) => completed(activeDialog.action, updated)} />}</ModalPresence>
  </section>
}

function WorkflowActionDialog({ snapshot, task, source, workflowInputs, action, expectedStage, initialBody, initialPlan, delivery, webDelivery, onEditPlan, onClose, onCompleted }: { snapshot: CruxSnapshot; task: CruxTask; source: TaskSourceOwner; workflowInputs?: TaskInputRead | null; action: CruxTaskAction; expectedStage: CruxTaskStage | undefined; initialBody?: string; initialPlan?: TaskMaterialInputReference; delivery?: ProductTaskResults; webDelivery?: CruxTestDelivery | null; onEditPlan?(plan: TaskMaterialInputReference): void; onClose: () => void; onCompleted: (snapshot: CruxSnapshot) => void }): JSX.Element {
  const { workspaceContext, busy, run } = useCrux(useShallow((s) => ({ workspaceContext: s.workspaceContext, busy: s.busy, run: s.run })))
  const canInteract = useInteractionGuard()
  const interactionSignal = useInteractionSignal()
  const inFlight = useRef(false)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [identity] = useState(() => ({ actor: actorId(snapshot), updatedAt: task.updatedAt,
    delivery: currentTaskTestSubmission(task)?.executionDelivery, revision: task.workflow?.deliveryState?.revision }))
  const [originalInputIdentity] = useState(() => workflowInputs ? workflowInputIdentity(workflowInputs) : null)
  const { agents, crews } = availableExecutionTargets(snapshot, task.spaceId)
  const planReference = action === 'approve_plan' ? initialPlan : undefined
  const fixedPlanBody = planReference ? initialBody ?? '' : undefined
  const creationContext: unknown[] = [action, expectedStage, task.workflow?.history.at(-1)?.id]
  if (delivery || identity.delivery || webDelivery) creationContext.push(webDelivery?.reference ?? reviewedDelivery(delivery ?? null) ?? identity.delivery)
  const draft = useTaskDraft(snapshot, workspaceContext, { kind: 'workflow', spaceId: task.spaceId, task,
    creationContext: planReference ? [...creationContext, taskInputCanonical(planReference)] : creationContext,
    base: JSON.stringify([task.title, task.description, task.acceptanceCriteria, task.workKind, task.iterationIds, task.assigneeIds, task.executor]) })
  const [body, setBody] = useTaskDraftField(draft, 'body', initialBody ?? '')
  const template = workflowInputs?.current?.template?.settings
  const requiresCode = requiresWorkflowCodeDelivery(workflowInputs?.current)
  const codeAssignment = action === 'arrange' && requiresCode
  const directDevelopment = template?.kind === 'workflow-template' &&
    !template.nodes.some(node => ['design_ready', 'designing', 'design_review'].includes(node.stage)) &&
    template.nodes.some(node => node.stage === 'developing')
  const [recipient, setRecipient] = useTaskDraftField(draft, 'recipient', () => {
    if (action === 'arrange' && directDevelopment) {
      const candidates = workflowRecipients(snapshot, task, action, task.workKind === 'general' && !codeAssignment ? undefined : 'development',
        workspaceContext.state === 'local', workflowInputs)
      const preferred = candidates.filter(candidate => candidate.suggested)
      if (preferred.length === 1) return preferred[0].member.id
      if (candidates.length === 1) return candidates[0].member.id
    }
    if (!['pass_test', 'submit_test', 'return_development', 'return_delivery'].includes(action)) return ''
    const candidates = workflowRecipients(snapshot, task, action, undefined, workspaceContext.state === 'local', workflowInputs)
    const handler = task.workflow?.handlerId ?? task.assigneeIds[0]
    if (action === 'submit_test' && (delivery || webDelivery || requiresCode)) {
      const testers = candidates.filter(item => item.suggested && item.member.id !== identity.actor)
      return testers.length === 1 ? testers[0].member.id : ''
    }
    if (action === 'return_development' || action === 'return_delivery') {
      const producer = currentTaskTestSubmission(task)?.actorId
      return producer && identity.delivery && candidates.some(item => item.member.id === producer) ? producer : ''
    }
    if (action !== 'pass_test') return ''
    return candidates.length === 1 && candidates[0].member.id === handler ? handler : ''
  })
  const [target, setTarget] = useTaskDraftField(draft, 'target', task.executor ? `${task.executor.kind}:${task.executor.id}` : 'manual')
  const [design, setDesign] = useTaskDraftField<DesignReference | null>(draft, 'design', () => action === 'approve_design' ? taskDesignReference(task) : null)
  const [version, setVersion] = useTaskDraftField(draft, 'version', task.iterationIds[0] ?? '')
  const [nextStage, setNextStage] = useTaskDraftField<'design_ready' | 'dev_ready'>(draft, 'nextStage', directDevelopment ? 'dev_ready' : 'design_ready')
  const [draftKind, setWorkKind] = useTaskDraftField<CruxTaskWorkKind>(draft, 'workKind', task.workKind ?? 'code')
  const workKind = codeAssignment ? 'code' : draftKind
  const [criteria, setCriteria] = useTaskDraftField(draft, 'criteria', (task.acceptanceCriteria ?? []).join('\n'))
  const fixedDelivery = task.workflow?.deliveryState
  const testedExecution = currentTaskTestSubmission(task)?.executionDelivery
  const latestTest = fixedDelivery?.testRuns.filter(run => run.deliveryId === fixedDelivery.currentDeliveryId && run.baselineId === fixedDelivery.currentBaselineId).at(-1)
  const testDelivery = fixedDelivery?.deliveries.find(delivery => delivery.id === fixedDelivery.currentDeliveryId
    && delivery.baselineId === fixedDelivery.currentBaselineId && delivery.environment && delivery.testPackage)
  const testDraftKey = `test:${testDelivery?.id ?? ''}`
  const [testDraft, setTestDraft] = useTaskDraftField<TestRunDraft>(draft, testDraftKey, {})
  const testEditor = Boolean(testDelivery && ['pass_test', 'return_development'].includes(action)
    && (fixedDelivery?.roles.testOwnerId ?? task.workflow?.handlerId) === identity.actor)
  const testing = testEditor && Object.keys(testDraft).length > 0
  const [checked, setChecked] = useTaskDraftField<string[]>(draft, 'checked', [])
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [creatingAgent, setCreatingAgent] = useState(false)
  const [configuringMembers, setConfiguringMembers] = useState(false)
  const [agentNotice, setAgentNotice] = useState('')
  const [nativeResults, setNativeResults] = useState<ProductTaskResults | null>(delivery ?? null)
  const [checkingDelivery, setCheckingDelivery] = useState(action === 'submit_test' && workspaceContext.state === 'connected')
  const [deliveryError, setDeliveryError] = useState('')
  const [codeKind, setCodeKind] = useTaskDraftField<'captured' | 'git-commit'>(draft, 'codeKind', 'captured')
  const [codeBase, setCodeBase] = useTaskDraftField(draft, 'codeBase', '')
  const [codeCommit, setCodeCommit] = useTaskDraftField(draft, 'codeCommit', '')
  useEffect(() => {
    if (action !== 'submit_test' || workspaceContext.state !== 'connected') return
    const client = productTaskApi()
    if (!client?.results) { setCheckingDelivery(false); return }
    let current = true
    void client.results({ workspaceKey: workspaceContext.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt })
      .then(reply => {
        if (!current || !source.owns()) return
        if (!reply.ok) throw Error(reply.error)
        if (delivery && taskInputCanonical(reviewedDelivery(delivery)) !== taskInputCanonical(reviewedDelivery(reply.value) ?? null)) {
          throw Error('交付版本已变化，请关闭后刷新本轮成果。')
        }
        const blocker = testHandoffBlocker(reply.value, workflowInputs)
        if (blocker) throw Error(blocker)
        setNativeResults(reply.value)
      }).catch(cause => {
        if (current && source.owns()) setDeliveryError(cause instanceof Error ? cause.message : '提测版本无法核对，请重新打开。')
      }).finally(() => { if (current) setCheckingDelivery(false) })
    return () => { current = false }
  }, [action, workspaceContext.key, workspaceContext.state, task.id, task.createdAt])
  const responsibility = action === 'arrange' && workKind !== 'general' ? nextStage === 'design_ready' ? 'design' : 'development' : undefined
  const recipients = workflowRecipients(snapshot, task, action, responsibility, workspaceContext.state === 'local', workflowInputs)
    .filter(item => action !== 'submit_test' || !webDelivery && !nativeResults?.executionId && !requiresCode ||
      item.member.id !== identity.actor)
  const inputBlocker = workflowActionBlocker(snapshot, task, action, identity.actor, workflowInputs)
  const requiredRole = task.workflow?.deliveryState ? ['submit_test', 'pass_test'].includes(action) && task.workKind !== 'general' ? 'testOwnerId' : action === 'submit_delivery' ? 'acceptanceOwnerId' : undefined : undefined
  const needsRoleMatch = ['approve_design', 'submit_test', 'return_development'].includes(action) || action === 'return_delivery' && task.workKind !== 'general' || Boolean(responsibility)
  const missingRole = recipients.length > 0 && needsRoleMatch && !recipients.some((candidate) => candidate.suggested)
  const noRecipient = action === 'submit_test' && (webDelivery || nativeResults?.executionId || requiresCode)
    ? '请让另一位符合测试要求的空间成员接收交付。'
    : responsibility === 'development' && template?.kind === 'workflow-template' &&
      template.nodes.some(node => node.stage === 'planning' && node.approvalRole === 'development')
      ? '请在工作区为负责同事分配开发角色，再将其加入当前空间。'
      : '暂无符合条件的空间成员，请由空间管理员补充成员或指定负责人。'
  const recipientLabel = action === 'return_delivery' && task.workKind === 'general' ? '负责同事' : recipientRole(action)
  const stageChanged = task.workflow?.stage !== expectedStage
  const deliveryChanged = Boolean((action === 'submit_test' && workspaceContext.state === 'connected' || identity.delivery && ['pass_test', 'accept_delivery', 'return_development', 'return_delivery'].includes(action)) &&
    (identity.updatedAt !== task.updatedAt || identity.revision !== fixedDelivery?.revision ||
      taskInputCanonical(testedExecution ?? null) !== taskInputCanonical(identity.delivery ?? null)))
  const assigning = action === 'arrange' || action === 'reassign'
  const owns = (): boolean => {
    const current = useCrux.getState()
    return mounted.current && canInteract() && !interactionSignal?.aborted && source.canWrite() && Boolean(current.snapshot &&
      current.snapshot.tasks.some((item) => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId))
  }
  function selectTarget(value: string): void {
    setTarget(value)
  }
  function suggestArrangementRecipient(stage: 'design_ready' | 'dev_ready', kind: CruxTaskWorkKind): void {
    if (action !== 'arrange' || kind === 'general') return
    const candidates = workflowRecipients(snapshot, task, action, stage === 'dev_ready' ? 'development' : 'design',
      workspaceContext.state === 'local', workflowInputs)
    if (candidates.some(candidate => candidate.member.id === recipient)) return
    const suggestions = candidates.filter((candidate) => candidate.suggested)
    setRecipient(suggestions.length === 1 ? suggestions[0].member.id : candidates.length === 1 ? candidates[0].member.id : '')
  }
  async function save(): Promise<void> {
    if (!owns() || useCrux.getState().busy || inFlight.current || creatingAgent || configuringMembers || stageChanged || draft.stale) return
    if (checkingDelivery || deliveryError || deliveryChanged) { setError(deliveryError || '交付版本待核对，请刷新后再试。'); return }
    if (inputBlocker) { setError(inputBlocker); return }
    setError('')
    const handoffBody = fixedPlanBody ?? [body.trim(), design && ['submit_design', 'approve_design'].includes(action) ? designReferenceBody(design) : ''].filter(Boolean).join('\n\n')
    if (BODY_REQUIRED.has(action) && !handoffBody) { setError(action === 'decline' && task.workflow && !task.triagePending ? '请填写取消原因' : '请填写本次交接内容，或选择共享设计固定版本'); return }
    if (testedExecution && action === 'pass_test' && !handoffBody) { setError('请填写此交付版本的实际测试结果。'); return }
    if (HANDED.has(action) && !recipients.some((candidate) => candidate.member.id === recipient)) { setError(`请明确选择本空间的${recipientLabel}；原处理人不会自动代收。`); return }
    const acceptance = criteria.split('\n').map((item) => item.trim()).filter(Boolean)
    if (action === 'arrange' && !acceptance.length) { setError('请补充至少一项验收标准'); return }
    const testRun = testing && testDelivery ? buildTaskTestRun(testDelivery, body, testDraft) : null
    if (testing && !testRun) { setError('请填写本轮测试说明并逐项记录实际结果。'); return }
    if (action === 'pass_test' && (fixedDelivery ? !latestTest && !testRun : !task.acceptanceCriteria?.length || task.acceptanceCriteria.some(criterion => !checked.includes(criterion)))) {
      setError(fixedDelivery ? '请先记录当前交付版本的测试结果。' : '请逐项确认验收标准')
      return
    }
    let executor: CruxExecutorRef | null | undefined
    if (assigning) {
      const [kind, id] = target.split(':')
      const entry = kind === 'agent' ? agents.find((item) => item.id === id) : kind === 'crew' ? crews.find((item) => item.id === id) : undefined
      if (target !== 'manual' && !entry) { setError('原执行配置已不可用，请重新选择。'); return }
      executor = entry && (kind === 'agent' || kind === 'crew') ? { kind, id: entry.id, name: entry.name } : null
    }
    const input: CruxTransitionTaskInput = { taskId: task.id, action, expectedStage, expectedUpdatedAt: task.updatedAt,
      ...(handoffBody ? { body: handoffBody } : action === 'pass_test' ? { body: latestTest ? `确认本轮测试记录 ${latestTest.id}` : checked.map((criterion) => `✓ ${criterion}`).join('\n') } : {}),
      ...(HANDED.has(action) && recipient ? { assigneeId: recipient } : {}),
      ...(task.workflow?.deliveryState ? { expectedDeliveryRevision: task.workflow.deliveryState.revision } : {}),
      ...(action === 'arrange' ? { executor, workKind, acceptanceCriteria: acceptance, ...(workKind === 'code' ? { nextStage } : {}), ...(!task.iterationIds.length && version ? { iterationId: version } : {}) } : {}),
      ...(action === 'reassign' ? { executor } : {}),
      ...(action === 'supplement' && !task.acceptanceCriteria?.length && acceptance.length ? { acceptanceCriteria: acceptance } : {}),
      ...((action === 'approve_plan' || action === 'submit_delivery') && !task.acceptanceCriteria?.length && acceptance.length ? { acceptanceCriteria: acceptance } : {}),
      ...(fixedDelivery && ['submit_test', 'submit_delivery', 'pass_test', 'accept_delivery', 'return_development', 'return_delivery'].includes(action) ? { deliveryId: fixedDelivery.currentDeliveryId } : {}),
      ...(testedExecution && ['pass_test', 'accept_delivery', 'return_development', 'return_delivery'].includes(action) ? { executionDelivery: testedExecution } : {}),
      ...(testRun ? { testRun } : action === 'pass_test' ? fixedDelivery ? { testRunId: latestTest?.id } : { checkedCriteria: checked } : {}),
      ...(fixedDelivery && action === 'accept_delivery' ? { testRunId: fixedDelivery.passedTestRunId } : {}) }
    inFlight.current = true
    setSubmitting(true)
    const acknowledge = draft.acknowledge()
    try {
      const result = await run(workflowActionLabel(action, task), async () => {
        if (!owns()) return { ok: false as const, error: '原任务来源已不可操作，请重新打开。' }
        let reviewedInputs: TaskInputRead | undefined
        if (workspaceContext.state === 'connected' && workflowNeedsInputCheck(action)) {
          const bridge = api.cruxGovernance
          if (!bridge || !originalInputIdentity) return { ok: false as const, error: '任务流程尚未核对，请关闭交接并核对任务输入。' }
          const inputs = await bridge.inputs({ workspaceKey: workspaceContext.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt })
          if (!owns()) return { ok: false as const, error: '原任务来源已变化，请重新打开。' }
          if (!inputs.ok) return { ok: false as const, error: inputs.error }
          if (workflowInputIdentity(inputs.value) !== originalInputIdentity) return { ok: false as const, error: '任务采用的材料、流程或职责已变化，草稿已保留，请关闭后重新核对。' }
          const currentSnapshot = useCrux.getState().snapshot
          if (!currentSnapshot) return { ok: false as const, error: '原任务来源已不可操作。' }
          const blocker = workflowActionBlocker(currentSnapshot, task, action, identity.actor, inputs.value)
          if (blocker) return { ok: false as const, error: blocker }
          if (HANDED.has(action) && !workflowRecipients(currentSnapshot, task, action, responsibility, false, inputs.value).some(candidate => candidate.member.id === recipient)) return { ok: false as const, error: '所选同事不符合当前任务的交接职责，请重新选择。' }
          input.expectedInputs = taskInputTransitionFence(inputs.value)
          reviewedInputs = inputs.value
        }
        if (action === 'approve_plan' && workspaceContext.state === 'connected') {
          const bridge = api.cruxGovernance
          if (!bridge || !reviewedInputs) return { ok: false as const, error: '当前客户端无法核对原技术方案。' }
          const query = { workspaceKey: workspaceContext.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }
          const plans = reviewedInputs.current?.documents.filter(reference => reference.kind === 'implement') ?? []
          if (planReference) {
            if (plans.length !== 1 || taskInputCanonical(plans[0]) !== taskInputCanonical(planReference)) return { ok: false as const, error: '已采用的技术方案版本已变化，请关闭后重新核对。' }
            const document = await bridge.readDocument({ ...query, reference: planReference })
            if (!owns()) return { ok: false as const, error: '原任务来源已变化。' }
            if (!document.ok) return { ok: false as const, error: document.error }
            if (taskInputCanonical(document.value.reference) !== taskInputCanonical(planReference) || document.value.text !== fixedPlanBody) return { ok: false as const, error: '原技术方案固定版本或正文无法核对。' }
            input.body = document.value.text
          } else if (plans.length) return { ok: false as const, error: '任务已采用技术方案，请关闭后确认该固定版本。' }
        }
        if (design && ['submit_design', 'approve_design'].includes(action)) {
          const bridge = api && Object.hasOwn(api, 'cruxMaterials') ? api.cruxMaterials : undefined
          if (!bridge) return { ok: false as const, error: '当前客户端无法核对设计材料，草稿已保留。' }
          const result = await bridge.read({ workspaceKey: workspaceContext.key, taskId: task.id, taskCreatedAt: task.createdAt, spaceId: task.spaceId, documentId: design.documentId, versionId: design.versionId })
          if (!owns()) return { ok: false as const, error: '原任务来源已不可操作，请重新打开。' }
          if (!result.ok) return { ok: false as const, error: result.error }
          if (!matchesDesignReference(result.value, task, design) || result.value.epoch !== workspaceContext.epoch) return { ok: false as const, error: '原设计版本无法核对，请重新选择。' }
          if (action === 'approve_design' && (result.value.document.approved?.versionId !== design.versionId || result.value.document.approved.bodyDigest !== design.bodyDigest)) return { ok: false as const, error: '请先在共享材料中批准此固定设计版本，再确认开发交接。' }
          input.body = [body.trim(), `共享设计：${result.value.selected.title} · v${result.value.selected.number}`, designReferenceBody(design)].filter(Boolean).join('\n\n')
        }
        if (action === 'submit_test' && webDelivery !== undefined) {
          const reply = await api.cruxProgress?.testDelivery?.({ workspaceKey: workspaceContext.key, taskId: task.id,
            taskCreatedAt: task.createdAt, spaceId: task.spaceId, requiresCode })
          if (!owns() || !reply?.ok) return { ok: false as const, error: reply && !reply.ok ? reply.error : '原任务来源已变化。' }
          if (taskInputCanonical(reply.value?.reference ?? null) !== taskInputCanonical(webDelivery?.reference ?? null)) {
            return { ok: false as const, error: '提测版本已更新，请关闭后刷新本轮成果。' }
          }
          if (webDelivery) input.executionDelivery = webDelivery.reference
        } else if (action === 'submit_test' && workspaceContext.state === 'connected') {
          const native = productTaskApi()
          if (!native?.finish) return { ok: false as const, error: '当前客户端无法核对原执行交付，请更新后重试。' }
          const query = { workspaceKey: workspaceContext.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt }
          const stale = await recheckDelivery(native, query, nativeResults, reviewedInputs)
          if (stale || !owns()) return { ok: false as const, error: stale || '原任务来源已变化。' }
          if (codeKind === 'git-commit' && (!nativeResults?.repositoryId || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(codeBase.trim()) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(codeCommit.trim()))) return { ok: false as const, error: '请填写代码基线与交付提交的完整对象编号。' }
          const result = await native.finish({ ...query,
            expectedDelivery: reviewedDelivery(nativeResults),
            ...(codeKind === 'git-commit' && nativeResults?.repositoryId ? { code: { kind: 'git-commit' as const, repositoryId: nativeResults.repositoryId, base: codeBase.trim(), commit: codeCommit.trim() } } : {}) })
          if (!owns()) return { ok: false as const, error: '原任务来源已变化，请重新打开。' }
          if (!result.ok) return { ok: false as const, error: result.error }
          const { executionId, finalized, manifest, checkpoint } = result.value
          if (!nativeResults || executionId !== nativeResults.executionId || nativeResults.manifest && (manifest?.versionId !== nativeResults.manifest.versionId || manifest.digest !== nativeResults.manifest.digest)
            || nativeResults.checkpoint && (checkpoint?.versionId !== nativeResults.checkpoint.versionId || checkpoint.digest !== nativeResults.checkpoint.digest)) {
            return { ok: false as const, error: '提测版本已更新，请关闭后刷新本轮成果。' }
          }
          if (executionId && nativeResults.canFinish && (!finalized || !manifest || !checkpoint)) {
            return { ok: false as const, error: '请先核对当前执行的固定成果和代码版本。' }
          }
          if (finalized && executionId && manifest && checkpoint) {
            input.executionDelivery = { executionId, manifest, checkpoint }
          }
        }
        const result = await api.crux.transitionTask(input)
        if (result.ok) acknowledge()
        return result
      })
      if (!owns()) return
      if (result?.ok) onCompleted(result.data)
      else setError(result && !result.ok ? result.error : '操作尚未完成，请核对结果后重试')
    }
    catch (cause) { if (owns()) setError(cause instanceof Error ? cause.message : '交接失败') }
    finally { inFlight.current = false; if (mounted.current) setSubmitting(false) }
  }
  return <Modal open onClose={onClose} width={560} ariaLabel={workflowActionLabel(action, task)} placement="center"><div className="collab-flow-dialog-header"><h2>{action === 'arrange' && task.triagePending ? '接纳并安排' : workflowActionLabel(action, task)}</h2><Button variant="ghost" size="sm" onClick={onClose} aria-label="关闭交接"><X size={16} /></Button></div>
    <div className="collab-flow-dialog-body my-scrollbar"><fieldset disabled={busy || submitting || stageChanged} className="flex min-w-0 flex-col gap-4">
      {assigning && <div className="space-y-3"><Field label="执行配置"><Select className="w-full" value={target} onChange={(val) => selectTarget(val)} options={[{ value: 'manual', label: '人工处理' }, ...(target !== 'manual' && ![...agents.map((item) => `agent:${item.id}`), ...crews.map((item) => `crew:${item.id}`)].includes(target) ? [{ value: target, label: '原执行配置已不可用，请重新选择', disabled: true }] : []), ...crews.map((crew) => ({ value: `crew:${crew.id}`, label: `小队 · ${crew.name}` })), ...agents.map((agent) => ({ value: `agent:${agent.id}`, label: `Agent · ${agent.name}` }))] } /></Field>
        <div className="flex flex-wrap items-center gap-2"><p className="min-w-0 flex-1 text-my-xs text-my-tertiary">{agents.length ? '此处保存执行配置；实际启动需在工作区确认。' : '本空间暂无可独立指派的 Agent，可先创建。'}</p><Button size="sm" variant="outline" disabled={busy || submitting} onClick={() => setCreatingAgent((value) => !value)}>新建空间 Agent</Button></div>
        {agentNotice && <p role="status" className="text-my-xs text-my-secondary">{agentNotice}</p>}
        {creatingAgent && <WorkflowAgentSetup snapshot={snapshot} task={task} onClose={() => setCreatingAgent(false)} onCreated={(id) => { if (owns()) { setTarget(`agent:${id}`); setCreatingAgent(false); setAgentNotice('空间 Agent 已创建并选用；交接草稿已保留。') } }} />}
      </div>}
      {action === 'arrange' && <>
        <div className={codeAssignment ? 'space-y-2' : 'grid grid-cols-2 gap-3'}>
          {!codeAssignment && <Field label="工作内容"><Select className="w-full" value={workKind} onChange={(val) => {
            const kind = val === 'general' ? 'general' : 'code'
            setWorkKind(kind)
            suggestArrangementRecipient(nextStage, kind)
          }} options={[{ value: 'code', label: '研发工作' }, { value: 'general', label: '日常工作' }]} /></Field>}
          {workKind === 'code' && <Field label="下一步"><Select className="w-full" value={nextStage} onChange={(val) => {
            const stage = val === 'dev_ready' ? 'dev_ready' : 'design_ready'
            setNextStage(stage)
            suggestArrangementRecipient(stage, workKind)
          }} options={[{ value: 'design_ready', label: '先做设计' }, { value: 'dev_ready', label: '直接开发' }]} /></Field>}
        </div>
        {!task.iterationIds.length && <Field label="版本（选填）"><Select className="w-full" value={version} onChange={(val) => setVersion(val)} options={[{ value: '', label: '未排期' }, ...snapshot.iterations.filter((item) => item.spaceId === task.spaceId && item.status !== 'completed').map((item) => ({ value: item.id, label: item.name }))]} /></Field>}
        <Field label="验收标准"><textarea className={textareaClass} value={criteria} onChange={(event) => setCriteria(event.target.value)} placeholder="每行一项" /></Field></>}
      {action === 'pass_test' && (fixedDelivery
        ? <p className="my-item-description">{latestTest ? `本轮测试记录 · ${latestTest.id}` : '当前交付尚无测试记录。'}</p>
        : <div className="flex flex-col gap-3">{(task.acceptanceCriteria ?? []).map((criterion) => <label key={criterion} className="flex items-start gap-2 text-my-sm"><Checkbox checked={checked.includes(criterion)} onChange={(next) => setChecked((previous) => next ? [...previous, criterion] : previous.filter((item) => item !== criterion))} /><span>{criterion}</span></label>)}</div>)}
      {testEditor && testDelivery && <WorkflowDetailsDisclosure label="记录本轮测试结果" defaultOpen={!latestTest} className="space-y-2" summaryClassName="my-item-title">
        <TaskTestRunFields delivery={testDelivery} value={testDraft} onChange={setTestDraft} />
      </WorkflowDetailsDisclosure>}
      {webDelivery && <p className="my-item-description">本轮交付 · {webDelivery.outputCount} 项成果 · {webDelivery.reference.manifest.digest.slice(0, 12)}</p>}
      {testedExecution && ['pass_test', 'return_development', 'accept_delivery', 'return_delivery'].includes(action) &&
        <p className="my-item-description break-words">本轮交付 · {testedExecution.manifest.digest.slice(0, 12)}</p>}
      {['submit_design', 'approve_design'].includes(action) && <DesignRevisionPicker task={task} purpose={action === 'approve_design' ? 'approve' : 'submit'} value={design} onChange={setDesign} disabled={submitting || busy} />}
      {planReference ? <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2"><span className="my-item-title min-w-0 flex-1 break-words">{planReference.title}</span>{onEditPlan && <Button size="sm" variant="ghost" onClick={() => { if (owns()) onEditPlan(planReference) }}><Pencil size={13} />修改材料</Button>}</div>
        <div aria-label="已采用的技术方案" className="my-scrollbar max-h-72 overflow-auto"><TeamMarkdown text={fixedPlanBody ?? ''} identity={`${planReference.documentId}:${planReference.versionId}:${planReference.bodyDigest}`} /></div>
      </div> : BODY_LABELS[action] && <Field label={action === 'decline' && task.workflow && !task.triagePending ? '取消原因' : action === 'pass_test' && testedExecution ? '实际测试结果' : BODY_LABELS[action] ?? '交接说明'}><textarea autoFocus className={textareaClass} rows={action === 'submit_design' ? 8 : 4} placeholder={action === 'submit_design' ? '可直接编写设计方案、关键交互与评审重点，或关联上方共享设计版本。' : undefined} value={body} onChange={(event) => setBody(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void save() } }} /></Field>}
      {action === 'submit_test' && nativeResults?.canFinish && !nativeResults.checkpoint && <div className="space-y-3">
        <Field label="交付代码"><Select className="w-full" value={codeKind} onChange={(val) => setCodeKind(val === 'git-commit' ? 'git-commit' : 'captured')} options={[{ value: 'captured', label: '本次捕获的工程文件' }, { value: 'git-commit', label: '已核实的 Git 提交' }]} /></Field>
        {codeKind === 'git-commit' && <><Field label="代码基线"><input className={inputClass} value={codeBase} onChange={event => setCodeBase(event.target.value)} placeholder="完整对象编号" /></Field><Field label="交付提交"><input className={inputClass} value={codeCommit} onChange={event => setCodeCommit(event.target.value)} placeholder="完整对象编号" /></Field></>}
      </div>}
      {checkingDelivery && <p role="status" className="my-item-description">正在核对本轮交付…</p>}
      {(deliveryError || deliveryChanged) && <p role="alert" className="collab-inline-error">{deliveryError || '交付版本已变化，请关闭后核对当前成果。'}</p>}
      {action === 'submit_test' && nativeResults?.executionId && !nativeResults.handoffPreflight.ready && <div role="status" className="space-y-1">{nativeResults.handoffPreflight.blockers.map(blocker => <p key={blocker} className="text-my-xs text-my-warning-text">{blocker}</p>)}</div>}
      {['supplement', 'approve_plan', 'submit_delivery'].includes(action) && !task.acceptanceCriteria?.length && <Field label={action === 'submit_delivery' ? '验收要确认的结果' : '测试要验证的结果'}><textarea className={textareaClass} value={criteria} onChange={(event) => setCriteria(event.target.value)} placeholder="每行一项" /></Field>}
      {HANDED.has(action) && <Field label={action === 'arrange' ? workKind === 'general' ? '负责同事' : nextStage === 'design_ready' ? '设计负责人' : '开发负责人' : recipientLabel}>
        <Select className="w-full" value={recipient} onChange={setRecipient} options={[
          { value: '', label: '请选择空间成员' },
          ...(recipient && !recipients.some((candidate) => candidate.member.id === recipient) ? [{ value: recipient, label: '原处理人已不可选，请重新选择', disabled: true }] : []),
          ...recipients.map(({ member, reason }) => ({ value: member.id, label: `${member.name}${member.id === identity.actor ? '（自己）' : ''} · ${reason}` }))
        ]} />
        <p className="mt-1 text-my-xs text-my-tertiary">{!recipients.length ? noRecipient : recipient
          ? recipients.find((candidate) => candidate.member.id === recipient)?.reason ?? '请重新核对接收人。'
          : '负责同事接收任务并确认交接，Agent 按执行配置工作。'}</p>
      </Field>}
      {HANDED.has(action) && <div className="space-y-3">{requiredRole && !recipients.length ? <p role="status" className="text-my-xs text-my-warning-text">此任务尚无可接收交付的指定{requiredRole === 'testOwnerId' ? '测试' : '验收'}负责人，请先核对空间成员与任务职责。</p> : missingRole && <p role="status" className="text-my-xs text-my-warning-text">未找到{responsibility === 'design' ? '设计' : action === 'submit_test' ? '测试' : '开发'}职责匹配的空间成员。可添加同事，或明确指定本空间成员负责本次工作。</p>}<Button size="sm" variant="outline" onClick={() => setConfiguringMembers((value) => !value)}>{requiredRole ? '配置任务交付负责人' : workspaceContext.canManage ? '添加空间成员' : '查看空间成员'}</Button>{configuringMembers && <WorkflowSpaceMembers snapshot={snapshot} task={task} requiredRole={requiredRole} onClose={() => setConfiguringMembers(false)} />}</div>}
    </fieldset>{draft.stale && <div role="alert" className="collab-inline-error"><span>任务内容已更新，草稿已保留。</span><WorkflowDetailsDisclosure label="查看当前任务" className="w-full"><div className="mt-1 space-y-1"><p className="whitespace-pre-wrap break-words">{task.title}{task.description ? `\n${task.description}` : ''}</p><ul className="list-disc pl-4">{task.acceptanceCriteria?.map((criterion, index) => <li key={index}>{criterion}</li>)}</ul></div></WorkflowDetailsDisclosure><Button size="sm" disabled={busy || submitting || stageChanged} onClick={() => { if (owns()) draft.review() }}>已核对，继续编辑</Button></div>}{stageChanged && <div role="alert" className="collab-inline-error">任务阶段已更新，请关闭后核对当前进度。</div>}{(error || inputBlocker) && <div role="alert" className="collab-inline-error">{error || inputBlocker}</div>}</div>
    <footer className="collab-flow-dialog-footer">{draft.hasDraft && <Button variant="ghost" className="mr-auto" disabled={busy || submitting} onClick={() => { if (owns()) { draft.discard(); onClose() } }}>放弃草稿</Button>}<Button variant="outline" onClick={onClose}>{action === 'decline' && task.workflow && !task.triagePending ? '返回' : '取消'}</Button><Button variant="primary" disabled={busy || submitting || creatingAgent || configuringMembers || stageChanged || draft.stale || Boolean(inputBlocker || deliveryError || deliveryChanged || checkingDelivery)} onClick={() => void save()}>{submitting && <Loader2 size={14} className="animate-spin" />}{action === 'arrange' ? '确认安排' : action === 'reassign' ? '确认转交' : action === 'submit_test' ? '人工确认并交给测试' : workflowActionLabel(action, task)}</Button></footer>
  </Modal>
}
