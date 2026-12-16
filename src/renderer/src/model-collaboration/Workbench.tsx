import { useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { Bookmark, FolderOpen, Play, X } from 'lucide-react'
import { isCollaborationApi, validCollaborationFiles } from '@shared/collaboration-api-models'
import { collaborationMaterialScope } from '@shared/collaboration-materials'
import type { CruxTaskStage } from '@shared/crux'
import type { TaskInputBundle } from '@shared/team-task-inputs'
import type {
  CollaborationExpectation, CollaborationPlan, CollaborationPolicy, CollaborationRun, CollaborationSource, CollaborationTarget,
  CollaborationTeamRef, PersonalWorkflowRef
} from '@shared/model-collaboration'
import { api, hasIpc } from '../api'
import { flowIssue } from '@shared/workflow/dynamic'
import { reuseWorkflow } from '@shared/workflow/draft'
import type { ConversationModelCatalog } from '../conversation-workbench/useConversationModelCatalog'
import { useCrux } from '../crux/store'
import type { CollaborationPreview } from '../crux/execution/collaboration-handoff'
import { copyRunStructure } from '../crux/governance/workflow-reuse'
import { Field, Select, inputClass, textareaClass } from '../crux/ui'
import { FeedbackNotice } from '../my/FeedbackNotice'
import { projectNameFromPath, projectRootKey } from '../my/navigation'
import { Button, EmptyState, LabeledDisclosure, Modal, Segmented, Tooltip } from '../my/ui'
import { useApp } from '../store'
import { InteractionScope, useInteractionActive } from '../utils/interaction-scope'
import { PlanEditor } from './PlanEditor'
import { CollaborationMaterialScope } from './CollaborationMaterialScope'
import { createCollaborationPlan } from './presets'
import { RunPanel } from './RunPanel'
import { usePlanCatalog } from './StepModel'
import { useCollaborationCommand } from './useCollaborationRuns'
import { modelIssue } from './workbench-model'
import { useWorkflowModels } from './useWorkflowModels'
import { matchesRun, useWorkbenchScope } from './workbench-scope'
import { readPresets, savePreset, withoutApiFiles, workbenchDrafts, type WorkbenchDraft } from './workbench-storage'
import './workbench.css'

export function workflowStartIntent(digest: string, taskUpdatedAt: string) {
  const revision = useApp.getState().projectOpenRevision
  let consumed = false
  return {
    digest, taskUpdatedAt,
    active: () => !consumed && revision === useApp.getState().projectOpenRevision,
    consume: () => { consumed = true },
  }
}
export type WorkflowStartIntent = ReturnType<typeof workflowStartIntent>

/** A delayed directory or permission lookup must not outlive the initiating view. */
export function useWorkflowStartGuard(intent?: WorkflowStartIntent): void {
  const active = useInteractionActive()
  useLayoutEffect(() => {
    if (!intent) return
    if (!active || document.hidden) {
      intent.consume()
      return
    }
    document.addEventListener('visibilitychange', intent.consume)
    return () => document.removeEventListener('visibilitychange', intent.consume)
  }, [intent, active])
}

interface WorkbenchProps {
  open: boolean
  onClose: () => void
  cwd: string
  managedRoot?: string
  team?: CollaborationTeamRef
  personal?: PersonalWorkflowRef
  personalInput?: CollaborationRun['personalInput']
  personalStage?: CruxTaskStage
  expectation?: CollaborationExpectation
  materialVersions?: readonly string[]
  materialBundle?: TaskInputBundle | null
  startIssue?: string
  occupied?: string
  localExecutionId?: string
  handoff?: CollaborationPreview
  startIntent?: WorkflowStartIntent
  goal?: string
  source?: CollaborationSource
  initialModel?: CollaborationTarget
  initialPlan?: CollaborationPlan
  agents?: readonly { id: string; name: string }[]
  assignedAgentId?: string
  crewId?: string
  policy?: CollaborationPolicy
  initialView?: 'configure' | 'runs'
  saveOnly?: boolean
  onStarted?: (run: CollaborationRun) => void
}

function planForScope(props: WorkbenchProps, planning: boolean, saved?: CollaborationPlan): CollaborationPlan {
  const { policy, initialModel, initialPlan, crewId } = props
  if (!policy && !saved && props.source && !planning) {
    const { steps, ...settings } = createCollaborationPlan('review', initialModel)
    return { ...settings, name: '按方案开发', crewId, steps: [steps[0]] }
  }
  const selected = saved ?? initialPlan
  if (!policy) {
    const plan = selected ?? createCollaborationPlan(planning ? 'compare' : 'relay', initialModel)
    if (!props.assignedAgentId) return { ...plan, crewId }
    return {
      ...plan, crewId,
      steps: plan.steps.map(step => step.kind === 'check' || step.agentId === props.assignedAgentId ? step
        : { ...step, agentId: props.assignedAgentId, target: undefined, apiFiles: undefined }),
    }
  }
  const locked = policy.mode === 'locked'
  return {
    name: selected?.name ?? props.materialBundle?.template?.title.slice(0, 100) ?? (props.personal ? '本机流程' : '团队流程'),
    crewId,
    maxConcurrency: locked || !selected ? policy.maxConcurrency : Math.min(selected.maxConcurrency, policy.maxConcurrency),
    maxRetries: locked || !selected ? policy.maxRetries : Math.min(selected.maxRetries, policy.maxRetries),
    steps: policy.steps.map(({ modelId, options, ...step }) => {
      if (step.kind === 'check') return step
      const match = selected?.steps.find(item => item.id === step.id && item.kind === step.kind)
      const agentId = locked && step.agentId ? step.agentId : props.assignedAgentId ?? match?.agentId ?? step.agentId
      const target = match?.agentId === agentId ? match?.target : undefined
      const fixed = modelId && (locked || !match)
      return {
        ...step,
        agentId,
        instruction: !locked && match ? match.instruction : step.instruction,
        name: !locked && match ? match.name : step.name,
        target: fixed ? target?.modelId === modelId ? { ...target, options } : undefined : target
      }
    })
  }
}

function planIssue(plan: CollaborationPlan, planning: boolean, agents: WorkbenchProps['agents'],
  catalog: ConversationModelCatalog, team: boolean): string {
  if (!plan.name.trim()) return '请填写组合名称。'
  if (!plan.steps.some(step => step.kind !== 'check')) return '请添加使用模型的步骤。'
  const flowError = flowIssue(plan.steps)
  if (flowError) return flowError.message
  for (const step of plan.steps) {
    if (!step.name.trim()) return '请填写步骤名称。'
    if (planning && (step.kind === 'implement' || step.kind === 'check')) return '规划阶段仅支持制定方案和评审。'
    if (step.kind === 'implement' && isCollaborationApi(step.target?.instanceId)) {
      if (!validCollaborationFiles(step.apiFiles)) return `请为“${step.name}”填写 1 至 8 个有效且不重复的工程相对路径。`
    } else if (step.apiFiles !== undefined) return `“${step.name}”仅在使用 API 开发时可以指定文件。`
    if (plan.crewId && step.kind !== 'check' && !step.agentId) return `请为“${step.name}”选择小队成员。`
    if (step.agentId && agents?.filter(agent => agent.id === step.agentId).length !== 1) return `“${step.name}”的角色已不可用，请重新选择。`
    const problem = modelIssue(catalog, plan.steps, step, team)
    if (problem) return problem
  }
  return ''
}

export function CollaborationWorkbench(props: WorkbenchProps): JSX.Element {
  const active = useInteractionActive()
  const root = projectRootKey(props.cwd)
  const previousRoot = useRef(root)
  useLayoutEffect(() => {
    if (props.open && active) previousRoot.current = root
  }, [props.open, active, root])
  const identity = JSON.stringify([props.team, props.personal, props.personalInput, props.crewId, props.assignedAgentId, props.cwd, props.source?.threadId,
    props.source?.messageId, props.source?.runId, props.source?.managed, props.policy, props.initialPlan, props.saveOnly,
    props.saveOnly && !props.crewId ? props.agents?.[0]?.id : undefined])
  return <Modal open={props.open} onClose={props.onClose} placement="center" width={1000} ariaLabel="多模型协作">
    <InteractionScope active={props.open && active}>
      <WorkbenchSession {...props} key={identity} open={props.open && active} projectChanged={previousRoot.current !== root} />
    </InteractionScope>
  </Modal>
}

function WorkbenchSession(props: WorkbenchProps & { projectChanged: boolean }): JSX.Element {
  const { open, onClose, saveOnly, crewId } = props
  const [team] = useState(props.team)
  const [expectation] = useState(props.expectation)
  const owner = useWorkbenchScope(open, team, crewId, saveOnly && !crewId ? props.agents?.[0]?.id : undefined)
  const bridge = hasIpc && Object.hasOwn(api, 'modelCollaboration') && api.modelCollaboration
  const [source] = useState(props.source)
  const fixedProject = Boolean(source && (!source.managed || team))
  const [draftKey] = useState(() => JSON.stringify([owner.key, team, props.personal, props.personalInput, expectation, saveOnly, props.cwd, source,
    props.goal, props.policy, props.assignedAgentId, props.initialModel, props.initialPlan]))
  const [view, setView] = useState(() => {
    if (saveOnly) return 'configure'
    if (props.startIntent && workbenchDrafts.peek(draftKey)?.selected) return 'runs'
    return props.initialView ?? 'configure'
  })
  const [preparation, setPreparation] = useState(() =>
    props.startIntent?.active() && props.policy && props.cwd && props.initialView !== 'runs' &&
    props.startIntent.digest === (expectation?.bundleDigest ?? props.personalInput?.digest) &&
    props.startIntent.taskUpdatedAt === (expectation?.taskUpdatedAt ?? props.personalInput?.taskUpdatedAt) &&
    !props.handoff && (!props.occupied || props.localExecutionId) && !props.startIssue &&
    !props.projectChanged && !workbenchDrafts.has(draftKey) ? 'history' : 'idle')
  const stage = team ? owner.stage : props.personalStage
  const planning = stage === 'planning'
  const [draft, setDraft] = useState<WorkbenchDraft>(() => {
    const cached = workbenchDrafts.get(draftKey)
    const initial = cached ?? { cwd: props.cwd, goal: props.goal ?? '', plan: planForScope(props, planning) }
    if (props.projectChanged) return { ...initial, cwd: props.cwd, selected: undefined, plan: withoutApiFiles(initial.plan) }
    return cached && cached.projectRevision !== useApp.getState().projectOpenRevision
      ? { ...initial, plan: withoutApiFiles(initial.plan) } : initial
  })
  const [storage, setStorage] = useState(() => {
    try {
      return { entries: bridge && owner.valid ? readPresets(owner.owner, crewId) : [], error: '' }
    } catch {
      return { entries: [], error: '本机组合读取失败，原记录已保留。' }
    }
  })
  const [saveOpen, setSaveOpen] = useState(false)
  const [presetName, setPresetName] = useState('')
  const [saveError, setSaveError] = useState('')
  const [notice, setNotice] = useState('')
  const [directoryError, setDirectoryError] = useState('')
  const [picking, setPicking] = useState(false)
  const pickerBusy = useRef(false)
  const dirty = useRef(workbenchDrafts.has(draftKey))
  const { cwd, goal, plan } = draft
  const managed = Boolean(props.managedRoot && projectRootKey(props.managedRoot) === projectRootKey(cwd))
  useLayoutEffect(() => {
    if (!bridge || !owner.current()) return
    if (dirty.current) workbenchDrafts.set(draftKey, { ...draft, projectRevision: useApp.getState().projectOpenRevision })
    return useApp.subscribe((state, before) => {
      if (!owner.current() || pickerBusy.current || state.projectOpenRevision === before.projectOpenRevision) return
      setDraft(current => ({ ...current, plan: withoutApiFiles(current.plan) }))
    })
  }, [bridge, draft, draftKey, owner.current])
  const scope = useMemo(() => ({ cwd, team, personal: props.personal }), [cwd, team, props.personal])
  const command = useCollaborationCommand(JSON.stringify([owner.owner, team ?? props.personal, projectRootKey(cwd), 'start']), owner.current)
  const busy = Boolean(command.busy) || picking
  const crew = useCrux(state => crewId ? state.snapshot?.crews.find(item => item.id === crewId) : undefined)
  const agents = crew ? props.agents?.filter(agent => [crew.captain, ...crew.members].some(member =>
    member.kind === 'agent' && member.id === agent.id)) : props.agents
  const teamIssue = team && (props.occupied || props.startIssue || !expectation || expectation.stage !== owner.stage ||
    expectation.taskUpdatedAt !== owner.task?.updatedAt || expectation.assignmentGeneration !== owner.task.assigneeGeneration ||
    expectation.authorizationRevision !== owner.authorizationRevision ||
    expectation.approvalId !== (owner.task.workflow?.history.filter(event => event.action === 'approve_plan').at(-1)?.id ?? null))
    ? props.occupied || props.startIssue || '请重新打开原任务，核对阶段、授权和已采用的材料版本。' : ''
  const catalog = usePlanCatalog(bridge && owner.valid && open && view === 'configure' && !teamIssue && preparation !== 'history' ? cwd : '', plan.steps)
  const needsProject = source?.managed && projectRootKey(cwd) === projectRootKey(props.cwd) &&
    plan.steps.some(step => step.kind === 'implement' || step.kind === 'check')
  const materialIssue = props.materialBundle && plan.steps.map(step =>
    collaborationMaterialScope(props.materialBundle ?? null, stage, step).issue).find(Boolean)
  const sendsToApi = plan.steps.some(step => isCollaborationApi(step.target?.instanceId))
  const blocker = teamIssue || props.startIssue || owner.restriction || materialIssue || (source && team ? '团队任务不能使用个人对话的方案。'
    : needsProject ? '请先选择本机 Git 工程，再按 Work 方案开发或检查。'
    : !cwd.trim() ? fixedProject ? '请从原对话重新打开工程。' : '请选择本机工程。' : !goal.trim() ? '请填写协作目标。'
    : goal.trim().length > 24000 ? '协作目标最多 24000 字。' : planIssue(plan, planning, agents, catalog, Boolean(team)))
  const previous = storage.entries.find(entry => entry.name === presetName.trim())
  const preparing = preparation !== 'idle' && (!teamIssue || Boolean(props.localExecutionId)) && !props.startIssue && owner.valid && open
  useLayoutEffect(() => {
    if (!props.startIntent) return
    const cancel = (): void => {
      props.startIntent?.consume()
      setPreparation('idle')
    }
    if (!preparing || document.hidden) {
      cancel()
      return
    }
    document.addEventListener('visibilitychange', cancel)
    return () => document.removeEventListener('visibilitychange', cancel)
  }, [preparing, props.startIntent])
  useLayoutEffect(() => {
    if (!bridge || !preparing || preparation !== 'history' || !owner.current()) return
    let live = true
    const current = () => live && owner.current() && props.startIntent?.active() && !document.hidden
    void bridge.list(scope).then(result => {
      if (!current()) return
      if (!result.ok) throw new Error(result.error)
      const existing = result.value.find(run => {
        if (run.released || !matchesRun(run, cwd, team, scope.personal)) return false
        if (props.localExecutionId) return run.executionId === props.localExecutionId
        if (!run.pendingAction && (run.status === 'completed' || run.status === 'stopped')) return false
        return !!run.personal || run.expectation?.bundleDigest === props.startIntent?.digest &&
          run.expectation?.stage === expectation?.stage && run.expectation?.assignmentGeneration === expectation?.assignmentGeneration
      })
      if (existing) {
        setDraft(previous => ({ ...previous, selected: existing.id }))
        setView('runs')
        setPreparation('idle')
      } else setPreparation(props.localExecutionId ? 'idle' : 'models')
    }).catch(() => {
      if (!current()) return
      setNotice('无法核对上次运行，请先查看运行记录。')
      setPreparation('idle')
    }).finally(() => {
      if (live && !props.startIntent?.active()) setPreparation('idle')
    })
    return () => { live = false }
  }, [bridge, cwd, expectation, owner.current, preparation, preparing, props.localExecutionId, props.startIntent, scope, team])
  function finishPreparation(): boolean {
    const ready = props.startIntent?.active() ?? false
    props.startIntent?.consume()
    setPreparation('idle')
    return ready
  }
  useWorkflowModels(Boolean(bridge && owner.valid && open && !busy && view === 'configure' && !teamIssue && cwd && preparation !== 'history'),
    plan, props.policy, catalog, Boolean(team), next => update({ plan: next }, false), preparing && preparation === 'models' ? () => {
      if (!finishPreparation() || blocker || document.hidden || !owner.current()) return
      if (sendsToApi) return
      void start()
    } : undefined)

  function update(patch: Partial<WorkbenchDraft>, edited = true): void {
    if (!owner.current()) return
    if (edited) dirty.current = true
    setDraft(current => ({ ...current, ...patch }))
    setNotice('')
  }

  async function chooseProject(): Promise<void> {
    if (!owner.current() || fixedProject || busy || pickerBusy.current) return
    pickerBusy.current = true
    setPicking(true)
    setDirectoryError('')
    const revision = useApp.getState().projectOpenRevision
    try {
      const selected = await api.pickProject()
      if (!selected || !owner.current() || revision !== useApp.getState().projectOpenRevision) return
      await useApp.getState().openProjectPath(selected, { keepPage: true })
      const state = useApp.getState()
      if (!owner.current() || state.projectOpenRevision !== revision + 1) return
      const root = state.snapshot?.meta.root
      if (state.openError || !root || projectRootKey(root) !== projectRootKey(selected)) {
        setDirectoryError(state.openError || '无法确认所选工程，请重新选择。')
        return
      }
      const changed = projectRootKey(root) !== projectRootKey(cwd)
      update({ cwd: root, selected: undefined, plan: changed ? withoutApiFiles(plan) : plan })
    } catch (cause) {
      if (owner.current()) setDirectoryError(cause instanceof Error ? cause.message : '无法打开工程。')
    } finally {
      pickerBusy.current = false
      setPicking(false)
    }
  }

  async function start(): Promise<void> {
    if (!bridge || blocker || busy || pickerBusy.current || saveOnly || view !== 'configure' || document.hidden || !owner.current()) return
    const input = { ...scope, ...(team && { expectation }), personalInput: props.personalInput, goal: goal.trim(), plan: { ...plan, crewId }, source }
    const run = await command.submit('正在启动…', input, commandId => bridge.start({ ...input, commandId }),
      (result, commandId) => result.id === commandId && matchesRun(result, cwd, team, props.personal))
    if (!run || !owner.current()) return
    update({ selected: run.id })
    setView('runs')
    props.onStarted?.(run)
  }

  function save(): void {
    if (!owner.current() || !presetName.trim() || !saveOpen) return
    try {
      const named = { ...plan, crewId, name: presetName.trim() }
      const entries = savePreset(owner.owner, named, previous)
      setStorage({ entries, error: '' })
      update({ plan: named })
      setNotice(`已保存“${named.name}”`)
      setSaveOpen(false)
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : '无法写入本机组合。')
    }
  }

  const available = Boolean(bridge && owner.valid)
  if (preparing && bridge) return <div className="flex flex-wrap items-center gap-3 p-5">
    <span role="status" className="my-item-title min-w-0 flex-1 break-words">正在核对「{goal}」的{preparation === 'history' ? '运行记录' : '岗位和模型'}…</span>
    <Button size="sm" variant="outline" onClick={finishPreparation}>调整分工</Button>
    <Button size="sm" variant="ghost" onClick={() => { finishPreparation(); onClose() }}>取消</Button>
  </div>
  return <div className="model-workbench flex min-h-0 flex-col bg-my-panel text-my-primary">
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-my-line px-6 py-3">
      <h2 className="shrink-0 text-my-md font-semibold text-my-primary">多模型协作</h2>
      {available && <span className="my-chip max-w-40 bg-my-layer-1 text-my-secondary" title={owner.name}>
        <span className="truncate">{owner.name}</span>
      </span>}
      <div className="ml-auto flex items-center gap-2">
        {available && !saveOnly && <Segmented value={view} size="sm" className="text-my-secondary" ariaLabel="协作视图">
          {(['configure', 'runs'] as const).map(tab => <button key={tab} type="button" className="my-segment my-segment-label whitespace-nowrap"
            aria-pressed={view === tab} disabled={busy} onClick={() => setView(tab)}>
            {tab === 'configure' ? '配置' : '运行记录'}
          </button>)}
        </Segmented>}
        <button type="button" className="my-icon-control" aria-label="关闭协作工作台" onClick={onClose}><X size={16} /></button>
      </div>
    </header>
    {!available ? <EmptyState size="compact" title={bridge ? '当前账号、空间或任务已变化' : '请在支持协作的桌面端打开'}
      description={bridge ? '请从原入口重新打开，核对权限。' : undefined} /> : <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-6 py-2">
        <span className="my-item-description">工作目录</span>
        {fixedProject ? <span className="my-item-title min-w-0 flex-1 truncate" title={cwd}>
          {cwd || '请从原对话重新打开工程。'}
        </span> : <Tooltip label={cwd || '选择并打开本机工程'} wrap>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void chooseProject()}
            aria-label={cwd ? `更换本机工程，当前为 ${cwd}` : '选择本机工程'}>
            <FolderOpen size={15} aria-hidden="true" />
            <span className="model-workbench-path truncate">{picking ? '正在打开…' : managed ? '默认工作目录' : cwd ? projectNameFromPath(cwd) : '选择本机工程…'}</span>
          </Button>
        </Tooltip>}
        {!fixedProject && cwd && !managed && <span className="my-item-description min-w-0 flex-1 truncate" title={cwd}>{cwd}</span>}
      </div>
      {directoryError && <FeedbackNotice variant="bar-compact" title="工程打开失败" description={directoryError} />}
      {view === 'configure' && (teamIssue || props.startIssue)
        ? <EmptyState size="compact" title="暂时无法启动协作" description={teamIssue || props.startIssue}
          action={team && <Button size="sm" variant="outline" onClick={() => setView('runs')}>查看协作记录</Button>} /> : view === 'configure' ? <>
        <div className="my-scrollbar min-h-0 flex-1 overflow-y-auto px-6 pb-4">
          <div className="flex min-w-0 flex-col gap-3.5">
            {props.personal && <LabeledDisclosure label="本机任务与本轮材料">
              <ul className="my-item-description mt-2 space-y-1 break-words">
                {props.materialVersions?.map((version, index) => <li key={index}>{version}</li>)}
              </ul>
            </LabeledDisclosure>}
            {props.handoff && <section aria-label="接续原任务" className="min-w-0 space-y-1 break-words">
              <p className="my-item-title">{props.handoff.route}</p>
              <p className="my-item-description">{props.handoff.status}</p>
              {props.handoff.code && <p className="my-item-description">{props.handoff.code}</p>}
              {props.handoff.remaining && <p className="my-item-description whitespace-pre-wrap">剩余工作　{props.handoff.remaining}</p>}
            </section>}
            {team && expectation && <section aria-label="本次固定输入" className="min-w-0 space-y-1">
              <p className="my-item-title break-words tabular-nums">
                {expectation.stage === 'planning' ? '技术规划' : '开发'} · {props.materialBundle ? `本轮依据第 ${props.materialBundle.revision} 版` : '原任务摘要'}
              </p>
              <LabeledDisclosure label="核对材料和版本">
                <ul className="my-item-description mt-2 space-y-1 break-words">
                  {props.materialVersions?.map((version, index) => <li key={index}>{version}</li>)}
                  <li>输入修订 · {expectation.inputRevision}</li>
                  {expectation.approvalId && <li>批准事件 · {expectation.approvalId}</li>}
                  {expectation.bundleDigest && <li className="break-all">输入摘要 · {expectation.bundleDigest}</li>}
                </ul>
              </LabeledDisclosure>
            </section>}
            {!saveOnly && <Field label="协作目标">
              <textarea className={textareaClass} rows={2} value={goal} disabled={busy}
                placeholder="说明要解决的问题和验收条件" onChange={event => update({ goal: event.target.value })} />
            </Field>}
            {source && <LabeledDisclosure label="已固定的方案原文">
              <div className="model-workbench-text my-scrollbar mt-2">{source.text}</div>
            </LabeledDisclosure>}
            {storage.error && <FeedbackNotice variant="compact" title={storage.error} />}
            {storage.entries.length > 0 && <div className="flex flex-wrap items-center gap-2">
              <Select ariaLabel="载入本机组合" placeholder="载入本机组合" size="sm" className="max-w-full"
                value="" disabled={busy} options={storage.entries.map(entry => entry.name)}
                onChange={name => {
                  const saved = storage.entries.find(item => item.name === name)
                  if (saved) update({ plan: planForScope(props, planning, saved) })
                }} />
              {props.policy && <span className="my-item-description">仅载入当前流程允许的设置</span>}
            </div>}
            <PlanEditor key={cwd} value={plan} cwd={cwd} catalog={catalog} onChange={next => update({ plan: { ...next, crewId } })}
              disabled={busy || !open} agents={agents} policy={props.policy} assignedAgentId={props.assignedAgentId} initialModel={props.initialModel} />
            {(props.personal || team) && <LabeledDisclosure key={String(sendsToApi)} defaultOpen={sendsToApi}
              label={sendsToApi ? '核对外发目标和材料' : '调整各岗位的材料'}>
              <CollaborationMaterialScope plan={plan} bundle={props.materialBundle ?? null} stage={stage}
                approvalId={expectation?.approvalId} catalog={catalog} agents={agents} disabled={busy || !open}
                onChange={plan => update({ plan })} />
            </LabeledDisclosure>}
          </div>
        </div>
        {command.error && <FeedbackNotice variant="bar-compact" title="协作启动未确认" description={command.error} />}
        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-my-line px-6 py-3">
          <span role="status" className="my-item-description mr-auto min-w-0">{[notice, !saveOnly && blocker].filter(Boolean).join(' · ')}</span>
          <Button variant={saveOnly ? 'primary' : 'outline'} disabled={busy || Boolean(storage.error)} onClick={() => {
            setPresetName(plan.name)
            setSaveError('')
            setSaveOpen(true)
          }}><Bookmark size={14} aria-hidden="true" />保存组合</Button>
          {!saveOnly && <Tooltip label={blocker || '按当前分工启动协作'}>
            <Button variant="primary" disabled={busy || Boolean(blocker)} aria-busy={Boolean(command.busy)}
              onClick={() => void start()}><Play size={14} aria-hidden="true" />{command.busy ?? props.handoff?.action ?? '启动协作'}</Button>
          </Tooltip>}
        </footer>
      </> : cwd.trim() ? <RunPanel key={cwd} scope={scope} owner={owner.key} current={owner.current}
        selected={draft.selected} onSelect={selected => update({ selected }, false)} restriction={owner.restriction || props.startIssue || ''}
        policy={props.policy} expectation={expectation} onConfigure={() => setView('configure')}
        onReuse={team || props.personal ? copyRunStructure : !props.policy ? run => {
          update({ plan: { ...reuseWorkflow(run.plan), name: '复用的流程', crewId } })
          setView('configure')
          setNotice('已复用步骤和确认点，请核对本次分工。')
        } : undefined} /> :
        <EmptyState size="compact" title={fixedProject ? '请从原对话重新打开工程' : '选择本机工程后查看运行记录'} icon={<FolderOpen size={18} />} />}
      <Modal open={saveOpen && open} onClose={() => setSaveOpen(false)} placement="center" ariaLabel="保存本机组合" width={420}>
        <form className="flex flex-col gap-3.5 px-6 py-5 text-my-primary" onSubmit={event => { event.preventDefault(); save() }}>
          <h3 className="text-my-md font-semibold">保存本机组合</h3>
          <Field label="组合名称" hint={`保存在本机 · ${owner.name}，仅包含步骤、角色和模型设置。`}>
            <input className={inputClass} autoFocus value={presetName} maxLength={100}
              onChange={event => { setPresetName(event.target.value); setSaveError('') }} />
          </Field>
          {plan.steps.some(step => step.kind === 'implement' && isCollaborationApi(step.target?.instanceId)) &&
            <p className="my-item-description">API 开发的文件清单不会保存，载入后需在当前工程重新填写。</p>}
          {previous && <p className="text-my-xs text-my-warning-text">将覆盖本机同名组合。</p>}
          {saveError && <FeedbackNotice variant="compact" title="组合未保存" description={saveError} />}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setSaveOpen(false)}>取消</Button>
            <Button variant="primary" type="submit" disabled={!presetName.trim()}>{previous ? '确认覆盖' : '保存'}</Button>
          </div>
        </form>
      </Modal>
    </>}
  </div>
}
