import { useEffect, useMemo, useState, type JSX } from 'react'
import { History, Play } from 'lucide-react'
import type { CruxTask } from '@shared/crux'
import { personalPolicyForTask, workflowRoleIssue } from '@shared/team-collaboration-policy'
import type { TaskInputRead } from '@shared/team-task-inputs'
import { cruxTaskToLaunchSubject } from '@workspace/collaboration/execution/subjects'
import { api, hasIpc } from '../../api'
import { CollaborationWorkbench, useWorkflowStartGuard, workflowStartIntent, type WorkflowStartIntent } from '../../model-collaboration/Workbench'
import { projectChoices, projectRootKey } from '../../my/navigation'
import { Button } from '../../my/ui'
import { useApp } from '../../store'
import { useCollaborationPlatform } from '../collaboration-platform-store'
import { useLocalExecutionSlot } from '../local-execution-slot'
import { useCrux } from '../store'
import { resolveCandidateRepo } from './launch-helpers'
import { useTaskExecutions } from './useTaskExecutions'

export function PersonalWorkflowRun({ task, inputs, disabled }: {
  task: CruxTask; inputs?: TaskInputRead | null; disabled?: boolean
}): JSX.Element | null {
  const context = useCrux(state => state.workspaceContext)
  const snapshot = useCrux(state => state.snapshot)
  const currentRoot = useApp(state => state.snapshot?.meta.root)
  const recent = useApp(state => state.settings?.recentProjects)
  const sessions = useTaskExecutions(state => state.sessions)
  const slots = useLocalExecutionSlot()
  const directories = useCollaborationPlatform(state => state.projectRepoMemory)
  const [managed, setManaged] = useState<string>()
  const [view, setView] = useState<'configure' | 'runs'>()
  const [startIntent, setStartIntent] = useState<WorkflowStartIntent>()
  useWorkflowStartGuard(startIntent)
  const bundle = inputs?.current
  const template = bundle?.template
  const settings = template?.settings
  const definition = settings?.kind === 'workflow-template' ? settings.collaboration : undefined
  const { policy, issue } = personalPolicyForTask(task, context.actorId ?? '', definition)
  const writes = policy?.steps.some(step => step.kind === 'implement')
  const needsCode = task.workKind === 'code' || writes || policy?.steps.some(step => step.kind === 'check')
  const projectKey = JSON.stringify(['workflow', inputs?.instanceId, inputs?.projectId, context.actorId, task.spaceId, task.id, task.createdAt])
  const executor = task.executor
  const crew = executor?.kind === 'crew' ? snapshot?.crews.find(item => item.id === executor.id && item.spaceId === task.spaceId) : undefined
  const agentId = executor?.kind === 'agent' ? executor.id : crew?.captain.kind === 'agent' ? crew.captain.id : undefined
  const agent = snapshot?.agents.find(item => item.id === agentId && item.spaceId === task.spaceId && item.enabled && !item.archived)
  const candidate = directories[projectKey] || (snapshot && resolveCandidateRepo(sessions,
    cruxTaskToLaunchSubject(task, snapshot, context.key), agent, agent && slots.resolveAgentSlot(agent.id, agent).slot,
    key => directories[key]))
  const root = candidate && projectChoices(currentRoot ?? null, recent ?? []).find(path =>
    projectRootKey(path) === projectRootKey(candidate))
  const useManaged = !root && (!needsCode || view === 'runs')
  useEffect(() => {
    if (!view || !hasIpc || !useManaged || managed !== undefined) return
    let current = true
    void api.conversationWorkRoot().then(result => {
      if (current) setManaged(result.ok ? result.root : '')
    }).catch(() => { if (current) setManaged('') })
    return () => { current = false }
  }, [managed, view, useManaged])
  const personal = useMemo(() => inputs && context.actorId ? {
    actorId: context.actorId, instanceId: inputs.instanceId, projectId: inputs.projectId,
    spaceId: task.spaceId, taskId: task.id, taskCreatedAt: task.createdAt,
  } : undefined, [inputs?.instanceId, inputs?.projectId, context.actorId, task.spaceId, task.id, task.createdAt])
  if (!hasIpc || !Object.hasOwn(api, 'modelCollaboration') || !api.modelCollaboration || context.state !== 'local' ||
      !personal || !snapshot || !inputs || inputs.taskId !== task.id || inputs.taskCreatedAt !== task.createdAt ||
      inputs.spaceId !== task.spaceId || !bundle || !definition && !inputs.personalWorkflowHistory) return null
  const crewId = crew?.id
  const agents = snapshot.agents.filter(agent => agent.spaceId === task.spaceId && agent.enabled && !agent.archived &&
    (!agent.exclusiveCrewId || agent.exclusiveCrewId === crewId) && (task.executor?.kind !== 'agent' || task.executor.id === agent.id))
  const problem = issue || (inputs.admission.status !== 'ready' ? inputs.admission.blockers.join(' ') || '请核对本轮采用的资料。'
    : executor?.kind === 'crew' && (!crew || crew.archived) ? '原小队已不可用，请先核对任务指派。'
      : policy ? workflowRoleIssue(policy, task.spaceId, snapshot) : '请先核对原任务流程。')
  function open(view: 'configure' | 'runs', intent?: WorkflowStartIntent): void {
    if (document.hidden) return
    setStartIntent(intent)
    setView(view)
  }
  function close(): void {
    startIntent?.consume()
    setStartIntent(undefined)
    setView(undefined)
  }
  return <section className="min-w-0 space-y-2" aria-label="本机任务流程">
    {policy && <p className="my-item-description break-words">{writes ? '按本轮材料在工程副本中开发，完成后可查看差异。' : '按本轮材料进行只读检查。'}
      {root && <span className="block break-all">{root}</span>}</p>}
    <div className="flex flex-wrap items-center gap-2">
      {policy && template && <>
        <Button size="sm" variant="soft" disabled={disabled || !!problem || !!view}
          onClick={() => open('configure', workflowStartIntent(bundle.digest, task.updatedAt))}>
          <Play size={13} />按「{template.title}」开始
        </Button>
        <Button size="sm" variant="ghost" disabled={disabled || !!problem} onClick={() => open('configure')}>调整分工</Button>
      </>}
      <Button size="sm" variant="ghost" onClick={() => open('runs')}><History size={13} />{policy ? '运行记录' : '原协作记录'}</Button>
    </div>
    {problem && definition && <p role="status" className="my-item-description">{problem}</p>}
    {view && useManaged && managed === undefined && <div className="flex flex-wrap items-center gap-2">
      <p role="status" className="my-item-description">正在打开任务工作目录…</p>
      <Button size="sm" variant="ghost" onClick={close}>取消</Button>
    </div>}
    {view && (!useManaged || managed !== undefined) && <CollaborationWorkbench open onClose={close} cwd={useManaged ? managed ?? '' : root ?? ''}
      personal={personal} initialView={view} startIntent={startIntent} personalStage={task.workflow?.stage}
      managedRoot={managed}
      onStarted={run => {
        setView('runs')
        if (projectRootKey(run.cwd) !== projectRootKey(managed ?? '')) {
          useCollaborationPlatform.getState().rememberProjectRepo(projectKey, run.cwd)
        }
      }}
      personalInput={{ digest: bundle.digest, taskUpdatedAt: task.updatedAt }} goal={task.title} policy={policy}
      materialBundle={bundle}
      agents={agents} crewId={crewId} assignedAgentId={task.executor?.kind === 'agent' ? task.executor.id : undefined}
      startIssue={problem || (disabled ? '本机任务暂时不可启动。' : '')}
      materialVersions={[...(template ? [`${template.title} · v${template.number}`] : []), ...bundle.documents.map(doc => doc.title),
        ...bundle.rules.map(rule => `${rule.title} · v${rule.number}`)]} />}
  </section>
}
