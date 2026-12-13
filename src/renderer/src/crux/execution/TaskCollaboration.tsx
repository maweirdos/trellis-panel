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
import { CollaborationWorkbench } from '../../model-collaboration/Workbench'
import { createCollaborationPlan } from '../../model-collaboration/presets'
import { useWorkbenchScope } from '../../model-collaboration/workbench-scope'
import { projectChoices, projectRootKey } from '../../my/navigation'
import { Button, DropdownItem, Modal, Tooltip } from '../../my/ui'
import { useApp } from '../../store'
import { useInteractionActive, useInteractionGuard } from '../../utils/interaction-scope'
import { nativeDevelopmentApi } from '../development/bridge'
import { useCrux } from '../store'
import { CollaborationPlanPicker } from './CollaborationPlanPicker'

type Purpose = 'configure' | 'runs' | 'review' | 'implement' | 'select'
type Request = { owner: string; purpose: Purpose; selected?: TaskExecutionMessage }
type ReviewedInputs = {
  policy?: CollaborationPolicy
  version?: string
  expectation?: CollaborationExpectation
  materialVersions?: string[]
  startIssue?: string
}

function restriction(snapshot: CruxSnapshot | null, context: CruxWorkspaceContext, task: CruxTask | undefined, session?: TaskExecutionSession): string {
  if (!hasIpc || !Object.hasOwn(api, 'modelCollaboration') || !api.modelCollaboration) return '请在支持多模型协作的桌面端打开。'
  if (context.state !== 'connected' || !context.connectionId || !context.projectId || !context.instanceId ||
    !context.epoch || !context.actorId || context.authorizationRevision === undefined ||
    !context.key || context.key === 'local') return '请先连接原团队。'
  if (!task || !snapshot || !canReadTaskSpace(snapshot, context, task.spaceId) ||
    !snapshot.tasks.some(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt && item.updatedAt === task.updatedAt) ||
    session && (session.workspaceKey !== context.key || session.spaceId !== task.spaceId ||
      session.taskId !== task.id || session.taskCreatedAt !== task.createdAt)) return '请返回有权限的原任务。'
  if (!task.workflow) return '请先为任务安排技术规划或开发阶段。'
  if (task.workflow.handlerId !== context.actorId || !task.assigneeGeneration) return '仅当前任务处理人可执行协作。'
  return ''
}

function startRestriction(snapshot: CruxSnapshot, task: CruxTask): string {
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

async function preparedRoot(team: CollaborationTeamRef): Promise<string> {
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
    const problem = startRestriction(snapshot, task)
    if (problem) throw new Error(problem)
    if (!task.assigneeGeneration || stage !== 'planning' && stage !== 'developing') throw new Error('请重新打开原任务核对阶段和处理人。')
    const expectation: CollaborationExpectation = {
      stage, taskUpdatedAt: task.updatedAt, assignmentGeneration: task.assigneeGeneration,
      approvalId: approvedPlan(task)?.id ?? null, inputRevision: read.revision,
      bundleDigest: read.current?.digest ?? null, authorizationRevision: read.authorizationRevision,
    }
    const version = await reviewVersion(governance, team, read, task, request, policy)
    return { policy, version, expectation, materialVersions: materialVersions(read) }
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
  return `${approved.at} 批准的方案`
}

function TaskCollaborationDialog({ task, context, snapshot, request, onClose, onSelectPlan }: {
  task: CruxTask
  context: CruxWorkspaceContext
  snapshot: CruxSnapshot
  request: Request
  onClose(): void
  onSelectPlan?(text: string): void
}): JSX.Element {
  const [team] = useState<CollaborationTeamRef>(() => ({
    workspaceKey: context.key, spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt,
  }))
  const [prepared, setPrepared] = useState<ReviewedInputs & { cwd: string }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const { current, valid } = useWorkbenchScope(true, team)
  const [origin] = useState({ task, context, snapshot })
  const { purpose } = request
  useEffect(() => {
    if (!current()) return
    let cancelled = false
    setError('')
    void Promise.all([preparedRoot(team), reviewInputs(team, origin.context, origin.task, origin.snapshot, request)])
      .then(([cwd, inputs]) => {
        if (!cancelled && current()) setPrepared({ cwd, ...inputs })
      }).catch((cause: unknown) => {
        if (!cancelled && current()) setError(cause instanceof Error ? cause.message : '暂时无法核对任务流程。')
      })
    return () => { cancelled = true }
  }, [current, origin, request, retry, team])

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
  if (!valid || !prepared || missingExecutor) {
    const problem = !valid ? '任务阶段、分配或团队授权已变化，请重新打开协作并核对。' : missingExecutor || error
    return (
      <Modal open placement="center" width={420} ariaLabel="核对团队协作" onClose={onClose}>
        <div className="space-y-3 px-6 py-5">
          <h2 className="text-my-md font-semibold text-my-primary">多模型协作</h2>
          <p role={problem ? 'alert' : 'status'} className="my-item-description">{problem || '正在核对任务流程和本机目录…'}</p>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={onClose}>关闭</Button>
            {valid && problem && !missingExecutor && <Button size="sm" variant="soft" onClick={() => setRetry(value => value + 1)}><RefreshCw size={13} />重试</Button>}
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
  const goal = purpose === 'review' ? `独立审查${prepared.version ?? '任务改动'}，核对验收标准和风险。${task.title}`
    : prepared.version ? `按${prepared.version}实施并核对验收标准。${task.title}` : task.title
  const initialPlan = prepared.policy ? undefined
    : purpose === 'review' || task.workKind !== 'code' ? createCollaborationPlan('compare')
      : createCollaborationPlan(planning ? 'relay' : 'review')
  if (planning && initialPlan?.steps[0].kind === 'plan') {
    initialPlan.name = '技术规划'
    initialPlan.steps = initialPlan.steps.slice(0, 1)
  }
  return (
    <CollaborationWorkbench open onClose={onClose} cwd={prepared.cwd} team={team} goal={goal} initialPlan={initialPlan}
      expectation={prepared.expectation} materialVersions={prepared.materialVersions} startIssue={prepared.startIssue || executorIssue}
      agents={agents} crewId={crew?.id} policy={prepared.policy} initialView={purpose === 'runs' ? 'runs' : 'configure'} />
  )
}

export function useTaskCollaboration(task?: CruxTask, session?: TaskExecutionSession, disabled = false, onSelectPlan?: (text: string) => void) {
  const context = useCrux(state => state.workspaceContext)
  const snapshot = useCrux(state => state.snapshot)
  const active = useInteractionActive()
  const [request, setRequest] = useState<Request>()
  const current = useInteractionGuard()
  const blocked = restriction(snapshot, context, task, session)
  const startBlocked = blocked || (task && snapshot ? startRestriction(snapshot, task) : '')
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
  const open = (purpose: Purpose, selected?: TaskExecutionMessage): void => {
    if (!visible || !current() || request || disabled || reason(purpose)) return
    if (!selected && (purpose === 'implement' || purpose === 'review' && session?.intent === 'plan')) return
    setRequest({ owner, purpose, selected })
  }
  const menuItems = (close: () => void): JSX.Element | null => visible ? (
    <>
      <DropdownItem icon={<Network size={14} />} disabled={disabled || Boolean(startBlocked)} description={startBlocked || undefined}
        onClick={() => { close(); open('configure') }}>多模型协作</DropdownItem>
      <DropdownItem icon={<History size={14} />} disabled={disabled || Boolean(blocked)}
        onClick={() => { close(); open('runs') }}>协作记录</DropdownItem>
    </>
  ) : null
  const button = (purpose: Purpose, selected?: TaskExecutionMessage, title?: string): JSX.Element | null => {
    if (!visible) return null
    const problem = reason(purpose) || (!selected && (purpose === 'implement' || purpose === 'review' && session?.intent === 'plan') ? '请先选择一版方案。' : '')
    const label = title ?? { configure: '多模型协作', runs: '协作记录', implement: '按此版协作开发', review: '协作审查', select: '从协作选方案' }[purpose]
    const control = <Button size="sm" variant={purpose === 'runs' ? 'ghost' : 'outline'} disabled={disabled || Boolean(problem)}
      aria-label={problem ? `${label}，${problem}` : label} onClick={() => open(purpose, selected)}>
      {purpose === 'runs' ? <History size={13} /> : purpose === 'select' ? <FileText size={13} /> : <Network size={13} />}{label}
    </Button>
    return problem ? <Tooltip label={problem}><span className="inline-flex">{control}</span></Tooltip> : control
  }
  const dialog = valid && request && task && snapshot
    ? <TaskCollaborationDialog task={task} context={context} snapshot={snapshot} request={request} onClose={() => setRequest(undefined)} onSelectPlan={onSelectPlan} />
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

export function TaskWorkflowCollaboration({ task, inputs, disabled, onSelectPlan, onOpenMaterial, onOpenInputs }: {
  task: CruxTask
  inputs?: TaskInputRead | null
  disabled: boolean
  onSelectPlan(text: string): void
  onOpenMaterial(): void
  onOpenInputs?(): void
}): JSX.Element | null {
  const collaboration = useTaskCollaboration(task, undefined, disabled, onSelectPlan)
  if (!collaboration.visible) return null
  const planning = task.workflow?.stage === 'planning'
  const developing = task.workflow?.stage === 'developing' && task.workKind === 'code'
  const template = inputs?.current?.template
  const policy = template?.settings.kind === 'workflow-template' ? template.settings.collaboration : undefined
  const fixed = inputs?.current?.documents.find(document => document.kind === 'implement')
  const heading = planning ? '协作规划' : developing ? '按批准方案协作开发' : '多模型协作'
  return <section className="min-w-0 space-y-2" aria-label="团队任务协作">
    {template && <p className="my-item-title break-words">{template.title} · v{template.number}
      {policy && (policy.mode === 'locked' ? ' · 锁定分工' : ' · 允许本次调整')}</p>}
    {inputs && (inputs.current || inputs.legacySummary) && <p className="my-item-description tabular-nums">
      固定输入 r{inputs.revision} · {inputs.current?.digest.slice(0, 10) ?? '原任务摘要'}
    </p>}
    {planning && <p className="my-item-description break-words">{fixed
      ? `已采用《${fixed.title}》 · ${fixed.bodyDigest.slice(0, 10)}。确认技术方案后可进入开发。`
      : '规划阶段只读。选用规划结果后，提交材料评审，再采纳批准版本并确认技术方案。'}</p>}
    {developing && approvedPlan(task) && <p className="my-item-description break-words">开发前会核对当前批准的方案{fixed ? `与《${fixed.title}》 · ${fixed.bodyDigest.slice(0, 10)}` : ''}。</p>}
    <div className="flex flex-wrap items-center gap-2">
      {collaboration.button('configure', undefined, heading)}
      {planning && collaboration.button('select')}
      {planning && <Button size="sm" variant="outline" disabled={disabled} onClick={onOpenMaterial}>技术方案与评审</Button>}
      {onOpenInputs && <Button size="sm" variant="outline" onClick={onOpenInputs}>选择流程与材料</Button>}
      {collaboration.button('runs')}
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
