import { useEffect, useState, type JSX } from 'react'
import { FileText, History, Network, RefreshCw } from 'lucide-react'
import type { CruxSnapshot, CruxTask } from '@shared/crux'
import type { CruxWorkspaceContext } from '@shared/crux-remote'
import type { CollaborationExpectation, CollaborationPolicy, CollaborationTeamRef } from '@shared/model-collaboration'
import { isExternalPanelTask, type TaskExecutionMessage, type TaskExecutionSession } from '@shared/task-execution-session'
import { taskInputCanonical } from '@shared/team-canonical'
import { collaborationPolicyForStage, matchesCollaborationApproval } from '@shared/team-collaboration-policy'
import type { TeamGovernanceApi } from '@shared/team-governance'
import type { TaskInputRead } from '@shared/team-task-inputs'
import { canReadTaskSpace } from '@workspace/collaboration/task-detail/task-access'
import { api, hasIpc } from '../../api'
import { CollaborationWorkbench, useWorkflowStartGuard, workflowStartIntent, type WorkflowStartIntent } from '../../model-collaboration/Workbench'
import { createCollaborationPlan } from '../../model-collaboration/presets'
import { useWorkbenchScope } from '../../model-collaboration/workbench-scope'
import { projectChoices, projectRootKey } from '../../my/navigation'
import { Button, DropdownItem, LabeledDisclosure, Modal, Tooltip } from '../../my/ui'
import { useApp } from '../../store'
import { useInteractionActive, useInteractionGuard } from '../../utils/interaction-scope'
import { nativeDevelopmentApi } from '../development/bridge'
import { useCrux } from '../store'
import { CollaborationPlanPicker } from './CollaborationPlanPicker'
import { reviewCollaborationHead } from './collaboration-handoff'

type Purpose = 'configure' | 'runs' | 'review' | 'implement' | 'select'
type Request = { owner: string; purpose: Purpose; selected?: TaskExecutionMessage; startIntent?: WorkflowStartIntent; originalRoot?: string }
type ReviewedInputs = {
  policy?: CollaborationPolicy
  version?: string
  expectation?: CollaborationExpectation
  materialVersions?: string[]
  materialBundle?: TaskInputRead['current']
  startIssue?: string
  resourceIssue?: string
}

function restriction(snapshot: CruxSnapshot | null, context: CruxWorkspaceContext, task: CruxTask | undefined, session?: TaskExecutionSession): string {
  if (!hasIpc || !Object.hasOwn(api, 'modelCollaboration') || !api.modelCollaboration) return '请在支持多模型协作的桌面端打开。'
  if (context.state !== 'connected' || !context.connectionId || !context.projectId || !context.instanceId ||
    !context.epoch || !context.actorId || context.authorizationRevision === undefined ||
    !context.key || context.key === 'local') return '请先连接原团队。'
  if (!task || !snapshot || !canReadTaskSpace(snapshot, context, task.spaceId) ||
    !snapshot.tasks.some(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt) ||
    session && (session.workspaceKey !== context.key || session.spaceId !== task.spaceId ||
      session.taskId !== task.id || session.taskCreatedAt !== task.createdAt)) return '请返回有权限的原任务。'
  return ''
}

function startRestriction(snapshot: CruxSnapshot, task: CruxTask, actorId: CruxWorkspaceContext['actorId']): string {
  if (!task.workflow) return '请先为任务安排技术规划或开发阶段。'
  if (task.workflow.handlerId !== actorId || !task.assigneeGeneration) return '仅当前任务处理人可执行协作。'
  if (!snapshot.tasks.some(item => item.id === task.id && item.updatedAt === task.updatedAt)) return '请重新打开原任务核对最新要求。'
  const status = snapshot.taskStatuses.find(item => item.spaceId === task.spaceId && item.id === task.statusId)
  if (!status || task.completedAt || task.triagePending || ['done', 'cancelled'].includes(status.category) ||
    snapshot.spaces.find(item => item.id === task.spaceId)?.archived) return '当前任务或空间不可执行。'
  if (task.workflow?.stage !== 'planning' && task.workflow?.stage !== 'developing') return '请在技术规划或开发阶段启动协作。'
  if (task.workflow.stage === 'developing' && task.workKind === 'code') {
    const approved = approvedPlan(task)
    const delivery = task.workflow.deliveryState
    if (!approved?.body?.trim() || delivery && (delivery.approvedBaselineId !== delivery.currentBaselineId ||
      approved.deliveryLinks?.baselineId !== delivery.currentBaselineId)) return '请先确认当前需求基线的技术方案。'
  }
  return ''
}

function approvedPlan(task: CruxTask) {
  return task.workflow?.history.filter(event => event.action === 'approve_plan').at(-1)
}

function authorizedRoot(path: string | undefined): string {
  if (!path) return ''
  const state = useApp.getState()
  const roots = projectChoices(state.snapshot?.meta.root ?? null, state.settings?.recentProjects ?? [])
  return roots.find(root => projectRootKey(root) === projectRootKey(path)) ?? ''
}

async function preparedRoot(team: CollaborationTeamRef, task: CruxTask): Promise<string> {
  if (task.workKind === 'general') {
    const work = await api.conversationWorkRoot().catch(() => null)
    return work?.ok ? work.root : ''
  }
  const bridge = nativeDevelopmentApi()
  if (!bridge) return ''
  const result = await bridge.status({ workspaceKey: team.workspaceKey, taskId: team.taskId }).catch(() => null)
  if (!result?.ok || !result.prepared || result.reviewRequired || result.workspaceKey !== team.workspaceKey ||
    result.taskId !== team.taskId || result.local.archived || result.local.development?.taskCreatedAt !== team.taskCreatedAt ||
    result.local.resourceBinding?.taskCreatedAt !== team.taskCreatedAt) return ''
  return authorizedRoot(result.local.projectRoot)
}

function materialVersions(read: TaskInputRead): string[] {
  const bundle = read.current
  if (!bundle) return read.legacySummary ? [`任务摘要 · ${read.legacySummary.title} · ${read.legacySummary.bodyDigest.slice(0, 10)}`] : []
  const names = { prd: 'PRD', design: '设计', implement: '实施计划', 'delivery-note': '交付说明' }
  return [
    ...(bundle.template ? [`流程 · ${bundle.template.title} · v${bundle.template.number}`] : []),
    ...bundle.documents.map(document => `${names[document.kind]} · ${document.title} · ${document.bodyDigest.slice(0, 10)}`),
    ...bundle.rules.map(rule => `规则 · ${rule.title} · v${rule.number} · ${rule.bodyDigest.slice(0, 10)}`),
  ]
}

async function reviewInputs(team: CollaborationTeamRef, context: CruxWorkspaceContext, task: CruxTask,
  snapshot: CruxSnapshot, request: Request): Promise<ReviewedInputs> {
  if (request.purpose === 'runs' && task.workflow?.handlerId !== context.actorId) {
    return { startIssue: '处理人已变化。你可以查看记录、停止原协作或核对回执。' }
  }
  const governance = Object.hasOwn(api, 'cruxGovernance') && api.cruxGovernance
  if (!governance) throw new Error('当前客户端无法核对团队流程。')
  const reply = await governance.inputs(team).catch(() => null)
  if (!reply?.ok) throw new Error('读取团队流程失败，请检查连接和任务权限。')
  const read = reply.value
  if (read.taskCreatedAt !== team.taskCreatedAt || read.taskId !== team.taskId || read.spaceId !== team.spaceId ||
    read.projectId !== context.projectId || read.instanceId !== context.instanceId || read.epoch !== context.epoch ||
    read.authorizationRevision !== context.authorizationRevision) throw new Error('任务或团队授权已变化，请重新打开原任务。')
  if (request.purpose === 'select') return {}
  const settings = read.current?.template?.settings
  const adopted = settings?.kind === 'workflow-template' ? settings.collaboration : undefined
  const stage = task.workflow?.stage
  let policy: CollaborationPolicy | undefined
  try {
    policy = collaborationPolicyForStage(adopted, stage)
    const problem = startRestriction(snapshot, task, context.actorId)
    if (problem) throw new Error(problem)
    if (!task.assigneeGeneration || stage !== 'planning' && stage !== 'developing') throw new Error('请重新打开原任务核对阶段和处理人。')
    const expectation: CollaborationExpectation = {
      stage, taskUpdatedAt: task.updatedAt, assignmentGeneration: task.assigneeGeneration,
      approvalId: approvedPlan(task)?.id ?? null, inputRevision: read.revision,
      bundleDigest: read.current?.digest ?? null, authorizationRevision: read.authorizationRevision,
    }
    const version = await reviewVersion(governance, team, read, task, request, policy)
    return { policy, version, expectation, materialBundle: read.current, materialVersions: materialVersions(read) }
  } catch (cause) {
    if (request.purpose !== 'runs') throw cause
    return { policy: policy ?? adopted, startIssue: cause instanceof Error ? cause.message : '无法核对任务材料，请重新打开协作。' }
  }
}

async function reviewVersion(governance: TeamGovernanceApi, team: CollaborationTeamRef, read: TaskInputRead,
  task: CruxTask, { purpose, selected }: Request, policy?: CollaborationPolicy): Promise<string | undefined> {
  const settings = read.current?.template?.settings
  const template = settings?.kind === 'workflow-template' ? settings : undefined
  const stage = task.workflow?.stage
  if (read.admission.status !== 'ready' || !read.current && !read.legacySummary) throw new Error('请在工作记录中核对已采用的材料与规则。')
  const node = template?.nodes.find(item => item.stage === stage)
  if (template && !node) throw new Error('当前阶段不在已采用的团队流程中。')
  if (node?.inputs.some(kind => !read.current?.documents.some(document => document.kind === kind))) {
    throw new Error('当前阶段的必需材料尚未采纳，请在工作记录中选择流程与材料。')
  }
  if (template?.execution && !policy && stage !== 'planning') throw new Error('当前流程要求单独执行，请从原任务执行或先采用协作流程。')
  if (policy && (purpose === 'review' || stage === 'planning' || task.workKind !== 'code') &&
    policy.steps.some(step => step.kind === 'implement' || step.kind === 'check')) {
    throw new Error(stage === 'planning' ? '当前流程没有独立的规划岗位，请先在工作记录中编写并确认技术方案。'
      : '当前流程要求开发后审查，请从多模型协作执行完整分工。')
  }
  if (purpose === 'implement' && policy && !policy.steps.some(step => step.kind === 'implement')) {
    throw new Error('已采用的协作流程中没有开发岗位。')
  }
  if (!selected && (stage !== 'developing' || task.workKind !== 'code')) return
  const approved = approvedPlan(task)
  const fixed = read.current?.documents.filter(document => document.kind === 'implement') ?? []
  if (selected && stage !== 'planning' && !matchesCollaborationApproval(selected.text, approved?.body)) {
    throw new Error('所选版本与任务已批准的方案不一致。请先在原任务核对并批准这一版。')
  }
  if (fixed.length > 1) throw new Error('已采用多份技术方案，请先在工作记录中确定本次版本。')
  if (fixed.length) {
    const reference = fixed[0]
    const result = await governance.readDocument({ ...team, reference }).catch(() => null)
    if (!result?.ok || result.value.taskId !== team.taskId || result.value.taskCreatedAt !== team.taskCreatedAt ||
      result.value.spaceId !== team.spaceId || result.value.instanceId !== read.instanceId ||
      result.value.epoch !== read.epoch || result.value.projectId !== read.projectId ||
      result.value.authorizationRevision !== read.authorizationRevision ||
      taskInputCanonical(result.value.reference) !== taskInputCanonical(reference) ||
      !matchesCollaborationApproval(result.value.text, selected?.text ?? approved?.body)) throw new Error('所选版本与任务已采用的实施计划不一致，请重新核对。')
    return `《${reference.title}》（输入 r${read.revision}）`
  }
  if (!approved || stage === 'planning' || template?.nodes.some(item => item.stage === 'planning' && item.outputs.includes('implement'))) {
    throw new Error('请先将所选方案保存为团队材料，批准并采用该版本。')
  }
  return '已批准的技术方案'
}

async function prepareCollaboration(team: CollaborationTeamRef, context: CruxWorkspaceContext, task: CruxTask,
  snapshot: CruxSnapshot, request: Request) {
  try {
    const inputs = await reviewInputs(team, context, task, snapshot, request)
    const head = inputs.expectation ? await reviewCollaborationHead(team, context, inputs.expectation.stage === 'planning') : undefined
    if (head?.executionHead && inputs.expectation) inputs.expectation.executionHead = head.executionHead
    if (request.startIntent && !head?.occupied && task.workKind === 'code' && Object.hasOwn(api, 'cruxResources') && api.cruxResources) {
      const result = await api.cruxResources.task({ workspaceKey: team.workspaceKey, taskId: task.id })
      if (!result.ok) throw new Error(result.error)
      const resource = result.value
      if (resource.projectId !== context.projectId || resource.instanceId !== context.instanceId || resource.epoch !== context.epoch ||
        resource.authorizationRevision !== context.authorizationRevision || resource.spaceId !== task.spaceId ||
        resource.taskId !== task.id || resource.taskCreatedAt !== task.createdAt || resource.taskUpdatedAt !== task.updatedAt) {
        throw new Error('任务或团队授权发生变化，请回到原任务核对。')
      }
      if (resource.availability !== 'available' || !resource.resource || resource.resource.disabled ||
        resource.selection?.resourceId !== resource.resource.resourceId) {
        inputs.resourceIssue = resource.canSelect ? '请先为这条任务选择可用的团队仓库。' : '请联系任务负责人选择可用的团队仓库。'
      }
    }
    return { inputs, head }
  } catch (cause) {
    if (request.purpose !== 'runs') throw cause
    const inputs: ReviewedInputs = { startIssue: '当前无法核对启动条件。你可以查看记录、停止原协作或核对回执。' }
    return { inputs, head: undefined }
  }
}

function TaskCollaborationDialog({ task, context, snapshot, request, onClose, onSelectPlan, onOpenResources }: {
  task: CruxTask
  context: CruxWorkspaceContext
  snapshot: CruxSnapshot
  request: Request
  onClose(): void
  onSelectPlan?(text: string): void
  onOpenResources?(): void
}): JSX.Element {
  const [team] = useState<CollaborationTeamRef>(() => ({
    workspaceKey: context.key, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt,
  }))
  const [prepared, setPrepared] = useState<ReviewedInputs & { cwd: string; head?: Awaited<ReturnType<typeof reviewCollaborationHead>> }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const { current, valid } = useWorkbenchScope(true, team)
  const [origin] = useState({ task, context, snapshot })
  const { purpose } = request
  useWorkflowStartGuard(request.startIntent)
  useEffect(() => {
    if (!current()) return
    let cancelled = false
    setError('')
    const formerHandler = purpose === 'runs' && origin.task.workflow?.handlerId !== origin.context.actorId
    const root = formerHandler && origin.task.workKind === 'code'
      ? authorizedRoot(request.originalRoot ?? useApp.getState().snapshot?.meta.root)
      : preparedRoot(team, origin.task)
    void Promise.all([root, prepareCollaboration(team, origin.context, origin.task, origin.snapshot, request)])
      .then(([cwd, { inputs, head }]) => {
        if (!cancelled && current()) setPrepared({ cwd: cwd || authorizedRoot(request.originalRoot), ...inputs, head })
      }).catch((cause: unknown) => {
        if (!cancelled && current()) setError(cause instanceof Error ? cause.message : '暂时无法核对任务流程。')
      })
    return () => { cancelled = true }
  }, [current, origin, purpose, request, retry, team])

  const executor = task.executor
  const crew = executor?.kind === 'crew' ? snapshot.crews.find(item =>
    item.id === executor.id && item.spaceId === task.spaceId && !item.archived) : undefined
  const members = crew && [crew.captain, ...crew.members].filter(item => item.kind === 'agent')
  const agents = snapshot.agents.filter(agent => agent.spaceId === task.spaceId && agent.enabled && !agent.archived &&
    (!agent.exclusiveCrewId || agent.exclusiveCrewId === crew?.id) &&
    (!executor || (executor.kind === 'agent' ? executor.id === agent.id : members?.some(item => item.id === agent.id))))
    .map(({ id, name }) => ({ id, name }))
  const executorIssue = executor && (!agents.length || executor.kind === 'crew' && !crew) ? '任务指派的 Agent 或小队不可用，请先核对任务分配。' : ''
  const missingExecutor = purpose !== 'runs' && purpose !== 'select' && executorIssue
  if (!valid || !prepared || missingExecutor || prepared.resourceIssue) {
    const problem = !valid ? '任务阶段、分配或团队授权已变化，请重新打开协作并核对。' : missingExecutor || error || prepared?.resourceIssue
    return (
      <Modal open placement="center" width={420} ariaLabel="核对团队协作" onClose={onClose}>
        <div className="space-y-3 px-6 py-5">
          <h2 className="text-my-md font-semibold text-my-primary">多模型协作</h2>
          <p role={problem ? 'alert' : 'status'} className="my-item-description">{problem || '正在核对任务流程和本机目录…'}</p>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={onClose}>关闭</Button>
            {valid && !missingExecutor && prepared?.resourceIssue && onOpenResources &&
              <Button size="sm" variant="soft" onClick={() => {
                if (!current()) return
                onClose()
                onOpenResources()
              }}>查看代码资源</Button>}
            {valid && error && !missingExecutor && <Button size="sm" variant="soft" onClick={() => setRetry(value => value + 1)}><RefreshCw size={13} />重试</Button>}
          </div>
        </div>
      </Modal>
    )
  }
  if (purpose === 'select') {
    return <CollaborationPlanPicker team={team} cwd={prepared.cwd} onClose={onClose} onSelect={text => {
      if (!current() || !onSelectPlan) return
      onSelectPlan(text)
      onClose()
    }} />
  }
  const planning = task.workflow?.stage === 'planning'
  const title = prepared.materialBundle?.requirement?.brief.title ?? origin.task.title
  const goal = purpose === 'review' ? `独立审查${prepared.version ?? '任务改动'}，核对验收标准和风险。${title}`
    : prepared.version ? `按${prepared.version}实施并核对验收标准。${title}` : title
  const initialPlan = prepared.policy ? undefined
    : purpose === 'review' || task.workKind !== 'code' ? createCollaborationPlan('compare')
      : createCollaborationPlan(planning ? 'relay' : 'review')
  if (planning && initialPlan?.steps[0].kind === 'plan') {
    initialPlan.name = '技术规划'
    initialPlan.steps = initialPlan.steps.slice(0, 1)
  }
  return (
    <CollaborationWorkbench open onClose={onClose} cwd={prepared.cwd} team={team} goal={goal} initialPlan={initialPlan} startIntent={request.startIntent}
      managedRoot={task.workKind === 'general' ? prepared.cwd : undefined}
      handoff={prepared.head?.preview} occupied={prepared.head?.occupied} localExecutionId={prepared.head?.localExecutionId}
      expectation={prepared.expectation} materialVersions={prepared.materialVersions} materialBundle={prepared.materialBundle}
      startIssue={prepared.startIssue || executorIssue}
      agents={agents} crewId={crew?.id} assignedAgentId={executor?.kind === 'agent' ? executor.id : undefined}
      policy={prepared.policy} initialView={purpose === 'runs' ? 'runs' : 'configure'} />
  )
}

export function useTaskCollaboration(task?: CruxTask, session?: TaskExecutionSession, disabled = false, onSelectPlan?: (text: string) => void, onOpenResources?: () => void) {
  const context = useCrux(state => state.workspaceContext)
  const snapshot = useCrux(state => state.snapshot)
  const active = useInteractionActive()
  const [request, setRequest] = useState<Request>()
  const current = useInteractionGuard()
  const blocked = restriction(snapshot, context, task, session)
  const startBlocked = blocked || (task && snapshot ? startRestriction(snapshot, task, context.actorId) : '')
  const owner = JSON.stringify([context.key, context.projectId, context.connectionId, context.instanceId, context.epoch,
    context.actorId, task?.spaceId, task?.id, task?.createdAt, session?.id])
  const visible = Boolean(task && (session ? session.workspaceKey !== 'local' : context.state !== 'local'))
  const reason = (purpose: Purpose): string => {
    if (purpose === 'runs') return blocked
    if (purpose === 'select' && !startBlocked && (!onSelectPlan || task?.workflow?.stage !== 'planning')) return '请在技术规划阶段选择方案。'
    if (purpose === 'implement' && !startBlocked && (task?.workflow?.stage !== 'developing' || task.workKind !== 'code')) {
      return '请先在原任务中批准技术方案并进入开发阶段。'
    }
    return startBlocked
  }
  const valid = Boolean(request && active && request.owner === owner && !blocked)
  useEffect(() => { if (request && !valid) setRequest(undefined) }, [request, valid])
  const open = (purpose: Purpose, selected?: TaskExecutionMessage, digest?: string): void => {
    if (!visible || !current() || request || disabled || reason(purpose)) return
    if (!selected && (purpose === 'implement' || purpose === 'review' && session?.intent === 'plan')) return
    setRequest({ owner, purpose, selected, startIntent: digest && task ? workflowStartIntent(digest, task.updatedAt) : undefined,
      originalRoot: purpose === 'runs' ? session?.workspace.repoRoot : undefined })
  }
  const menuItems = (close: () => void): JSX.Element | null => visible ? (
    <>
      <DropdownItem icon={<Network size={14} />} disabled={disabled || Boolean(startBlocked)} description={startBlocked || undefined}
        onClick={() => { close(); open('configure') }}>多模型协作</DropdownItem>
      <DropdownItem icon={<History size={14} />} disabled={disabled || Boolean(blocked)}
        onClick={() => { close(); open('runs') }}>协作记录</DropdownItem>
    </>
  ) : null
  const button = (purpose: Purpose, selected?: TaskExecutionMessage, title?: string, digest?: string): JSX.Element | null => {
    if (!visible) return null
    const problem = reason(purpose) || (!selected && (purpose === 'implement' || purpose === 'review' && session?.intent === 'plan') ? '请先选择一版方案。' : '')
    const label = title ?? { configure: '多模型协作', runs: '协作记录', implement: '按此版协作开发', review: '协作审查', select: '从协作选方案' }[purpose]
    const control = <Button size="sm" variant={digest ? 'soft' : purpose === 'runs' ? 'ghost' : 'outline'} disabled={disabled || Boolean(problem)}
      aria-label={problem ? `${label}，${problem}` : label} onClick={() => open(purpose, selected, digest)}>
      {purpose === 'runs' ? <History size={13} /> : purpose === 'select' ? <FileText size={13} /> : <Network size={13} />}{label}
    </Button>
    return problem ? <Tooltip label={problem}><span className="inline-flex">{control}</span></Tooltip> : control
  }
  const dialog = valid && request && task && snapshot
    ? <TaskCollaborationDialog task={task} context={context} snapshot={snapshot} request={request} onClose={() => setRequest(undefined)}
      onSelectPlan={onSelectPlan} onOpenResources={onOpenResources} />
    : null
  return { visible, menuItems, button, dialog }
}

export function TaskCollaborationActions({ task, session, disabled, historyOnly }: {
  task: CruxTask; session?: TaskExecutionSession; disabled?: boolean; historyOnly?: boolean
}): JSX.Element | null {
  const collaboration = useTaskCollaboration(task, session, disabled)
  if (!collaboration.visible) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      {!historyOnly && collaboration.button('configure')}
      {collaboration.button('runs')}
      {collaboration.dialog}
    </div>
  )
}

export function TaskWorkflowCollaboration({ task, inputs, disabled, onSelectPlan, onOpenMaterial, onOpenInputs, onOpenResources }: {
  task: CruxTask
  inputs?: TaskInputRead | null
  disabled: boolean
  onSelectPlan(text: string): void
  onOpenMaterial(): void
  onOpenInputs?(): void
  onOpenResources?(): void
}): JSX.Element | null {
  const collaboration = useTaskCollaboration(task, undefined, disabled, onSelectPlan, onOpenResources)
  if (!collaboration.visible) return null
  const planning = task.workflow?.stage === 'planning'
  const developing = task.workflow?.stage === 'developing' && task.workKind === 'code'
  const template = inputs?.current?.template
  const settings = template?.settings.kind === 'workflow-template' ? template.settings : undefined
  const policy = settings?.collaboration
  const desktop = hasIpc && Object.hasOwn(api, 'modelCollaboration') && !!api.modelCollaboration
  const implementationOnly = policy && !policy.steps.some(step => step.kind === 'plan') &&
    policy.steps.some(step => step.kind === 'implement' || step.kind === 'check')
  const singleExecution = settings?.execution && !policy
  const canStart = desktop && inputs !== null && (planning && !implementationOnly ||
    task.workflow?.stage === 'developing' && !singleExecution)
  const needsPlan = settings?.nodes.some(node =>
    node.stage === 'planning' && node.outputs.includes('implement') || node.stage === 'developing' && node.inputs.includes('implement'))
  if (!desktop && !template) return null
  const fixed = inputs?.current?.documents.find(document => document.kind === 'implement')
  const reviewOnly = developing && policy && !policy.steps.some(step => step.kind === 'implement')
  const heading = planning ? '协作规划' : reviewOnly ? '按流程检查' : developing ? '按批准方案协作开发' : '多模型协作'
  return <section className="min-w-0 space-y-2" aria-label="团队任务协作">
    {template && <p className="my-item-title break-words">{template.title} · v{template.number}
      {policy && (policy.mode === 'locked' ? ' · 锁定分工' : ' · 允许本次调整')}</p>}
    {inputs?.current && <LabeledDisclosure label={`本轮依据 · 第 ${inputs.current.revision} 版`}>
      <div className="my-item-description mt-1 space-y-1 break-words">
        {materialVersions(inputs).map((label, index) => <p key={index}>{label}</p>)}
        <p className="break-all">输入修订 {inputs.revision} · {inputs.current.digest}</p>
      </div>
    </LabeledDisclosure>}
    {inputs?.legacySummary && !inputs.current && <p className="my-item-description">沿用原任务摘要</p>}
    {planning && <p className="my-item-description break-words">{fixed
      ? `已采用《${fixed.title}》 · ${fixed.bodyDigest.slice(0, 10)}。确认技术方案后可进入开发。`
      : needsPlan ? '请先提交实施计划评审，采用批准版本后确认技术方案。'
        : '可直接填写并确认技术方案，也可以采用已批准的实施计划。'}</p>}
    {reviewOnly ? <p className="my-item-description">当前流程只做检查。需要交付代码时，请选择包含编码实现岗位的流程。</p>
      : developing && approvedPlan(task) && <p className="my-item-description break-words">开发前会核对当前批准的方案{fixed ? `与《${fixed.title}》 · ${fixed.bodyDigest.slice(0, 10)}` : ''}。</p>}
    <div className="flex flex-wrap items-center gap-2">
      {canStart && (policy && inputs?.current
        ? <>
          {collaboration.button('configure', undefined, planning ? '开始协作规划' : reviewOnly ? '开始检查' :
            developing ? '开始协作开发' : '按流程开始', inputs.current.digest)}
          {collaboration.button('configure', undefined, '调整分工')}
        </>
        : collaboration.button('configure', undefined, heading))}
      {desktop && planning && collaboration.button('select')}
      {planning && <Button size="sm" variant="outline" disabled={disabled} onClick={onOpenMaterial}>技术方案与评审</Button>}
      {onOpenInputs && <Button size="sm" variant="outline" onClick={onOpenInputs}>选择流程与材料</Button>}
      {desktop && collaboration.button('runs')}
    </div>
    {collaboration.dialog}
  </section>
}

export function LocalSessionReview({ session, selected, disabled }: {
  session: TaskExecutionSession; selected?: TaskExecutionMessage; disabled: boolean
}): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const snapshot = useCrux(state => state.snapshot)
  const [request, setRequest] = useState<{ cwd: string; goal: string }>()
  if (session.workspaceKey !== 'local' || context.key !== 'local' || context.state !== 'local' ||
    !hasIpc || !Object.hasOwn(api, 'modelCollaboration') || !api.modelCollaboration || !snapshot ||
    !isExternalPanelTask(session) && !snapshot.tasks.some(task => task.id === session.taskId &&
      task.spaceId === session.spaceId && task.createdAt === session.taskCreatedAt)) return null
  const launch = (): void => {
    if (session.intent === 'plan' && !selected) return
    const { workspace, brief } = session
    const cwd = authorizedRoot(workspace.isolation === 'worktree' ? workspace.worktreePath : workspace.repoRoot)
    const goal = selected ? `独立审查所选方案，核对验收标准和风险。\n\n${selected.text}`
      : `独立审查「${brief.taskTitle}」的改动，核对验收标准和风险。`
    setRequest({ cwd, goal })
  }
  return (
    <>
      <Button size="sm" variant="outline" disabled={disabled || session.intent === 'plan' && !selected} onClick={launch}>
        <Network size={13} />协作审查
      </Button>
      {request && <CollaborationWorkbench open onClose={() => setRequest(undefined)} cwd={request.cwd} goal={request.goal}
        initialPlan={createCollaborationPlan('compare')} />}
    </>
  )
}
