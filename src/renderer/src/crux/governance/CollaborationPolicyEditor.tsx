import { ClipboardList, Code2, FileSearch, ListChecks, Plus, Undo2 } from 'lucide-react'
import { useRef, useState, type JSX, type ReactNode } from 'react'
import { useCrux } from '@/crux/store'
import { Field, Select, inputClass, textareaClass } from '@/crux/ui'
import { normalizeFeedbackDiagnostic } from '@/my/FeedbackNotice'
import { Button, Checkbox, DisclosureGrid, NumberTicker, SummaryDisclosure, useFlipList } from '@/my/ui'
import { collaborationPolicySchema, type CollaborationPolicy } from '@shared/model-collaboration'
import type { TaskMaterialInputReference } from '@shared/task-material-inputs'
import { collaborationPolicyForStage, workflowRoleIssue } from '@shared/team-collaboration-policy'
import type { GovernanceVersion } from '@shared/team-governance'
import { generalWorkIsFixed } from '@shared/team-task-inputs'
import { describeFlow } from '@shared/workflow/dynamic'
import { FlowFields, OrderControls, WorkflowAction, WorkflowComposer, WorkflowDifferences, WorkflowPreview } from './WorkflowComposer'
import { copiedRunStructure } from './workflow-reuse'

type Step = CollaborationPolicy['steps'][number]
const kinds = { plan: '技术规划', implement: '编码实现', review: '独立审查', check: '本机检查' }
const kindIcons = { plan: ClipboardList, implement: Code2, review: FileSearch, check: ListChecks }
const modes = { locked: '锁定分工', adjustable: '允许本次调整' }

export function collaborationPolicyError(policy?: CollaborationPolicy): string {
  if (!policy) return ''
  if (policy.steps.every(step => step.kind === 'check')) return '请至少添加一个由模型执行的岗位。'
  for (const step of policy.steps) {
    const fields = [step.name, step.instruction, step.modelId, ...(step.options ?? []).map(option => option.value)]
    if (fields.some(value => typeof value === 'string' && (normalizeFeedbackDiagnostic(value) !== value || /-----BEGIN [\w ]*PRIVATE KEY-----/i.test(value))) ||
      step.options?.some(option => /password|passwd|secret|authorization|cookie|credential|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|^token$|^(?:runtime|machine|instance|provider|device)[-_ ]?id$|^origin$/i.test(option.id))) {
      return '流程不能包含凭据、服务地址或本机实例标识，请核对岗位设置。'
    }
  }
  const result = collaborationPolicySchema.safeParse(policy)
  if (result.success) {
    try {
      collaborationPolicyForStage(result.data, 'planning')
      collaborationPolicyForStage(result.data, 'developing')
      return ''
    } catch (cause) {
      return cause instanceof Error ? cause.message : '请核对规划和开发的前置岗位。'
    }
  }
  const issue = result.error.issues[0]
  if (issue.code === 'custom') return issue.message
  if (typeof issue.path[1] === 'number') return `请核对岗位 ${issue.path[1] + 1} 的名称、模型和参数。参数名不能重复。`
  return '请核对并发数、重试次数与岗位依赖。'
}

function PolicyStages({ policy }: { policy: CollaborationPolicy }): JSX.Element | null {
  const personal = useCrux(state => state.workspaceContext.state === 'local')
  if (personal) return null
  if (!policy.steps.some(step => step.kind === 'implement' || step.kind === 'check')) return null
  if (!policy.steps.some(step => step.kind === 'plan')) {
    return <p className="my-item-description">开发阶段 · 方案另行确认</p>
  }
  try {
    const planning = collaborationPolicyForStage(policy, 'planning')
    const developing = collaborationPolicyForStage(policy, 'developing')
    return <div className="my-item-description space-y-1 break-words">
      <p>只读规划 · {planning?.steps.map(step => step.name).join('、')}</p>
      <p>确认方案后开发 · {developing?.steps.map(step => step.name).join('、')}</p>
    </div>
  } catch {
    return <p className="text-my-xs text-my-warning-text">规划和开发岗位的依赖需要调整。</p>
  }
}

type TaskPreview = {
  taskId: string
  taskCreatedAt: string
  template: GovernanceVersion
  documents: TaskMaterialInputReference[]
}

function TaskPolicyPreview({ selection, spaceId }: { selection: TaskPreview; spaceId: string }): JSX.Element | null {
  const snapshot = useCrux(state => state.snapshot)
  const personal = useCrux(state => state.workspaceContext.state === 'local')
  const task = snapshot?.tasks.find(item => item.id === selection.taskId &&
    item.spaceId === spaceId && item.createdAt === selection.taskCreatedAt)
  const settings = selection.template.settings
  if (!task || !snapshot || settings.kind !== 'workflow-template' || !settings.collaboration) return null
  const stage = task.workflow?.stage
  let phase = stage === 'planning' ? 'planning' : 'developing'
  let policy
  try {
    policy = collaborationPolicyForStage(settings.collaboration, personal && !stage ? undefined : phase)
    if (phase === 'planning' && policy?.steps.some(step => step.kind === 'implement' || step.kind === 'check')) {
      phase = 'developing'
      policy = collaborationPolicyForStage(settings.collaboration, phase)
    }
  } catch (cause) {
    return <p role="alert" className="text-my-xs text-my-warning-text">{cause instanceof Error ? cause.message : '请核对本阶段依赖。'}</p>
  }
  if (!policy) return null
  const node = settings.nodes.find(entry => entry.stage === phase)
  const assignee = task.executor
  const crew = assignee?.kind === 'crew' && snapshot.crews.find(item =>
    item.id === assignee.id && item.spaceId === spaceId && !item.archived)
  const handler = snapshot.members.find(person => person.id === task.workflow?.handlerId)
  const issues = new Set<string>()
  const labels = { prd: 'PRD', design: '设计', implement: '实施计划', 'delivery-note': '交付说明' }
  if (!personal && !node) issues.add(`模板缺少${phase === 'planning' ? '规划' : '开发'}阶段，请核对正式阶段。`)
  for (const input of node?.inputs ?? []) {
    if (!selection.documents.some(item => item.kind === input)) issues.add(`请先选择已批准的${labels[input]}。`)
  }
  if (assignee?.kind === 'crew' && !crew) issues.add('原小队已不可用，请核对任务指派。')
  const needsProject = policy.steps.some(step => step.kind === 'implement' || step.kind === 'check')
  const switchToCode = !personal && task.workKind === 'general' && !generalWorkIsFixed(task) && policy.steps.some(step => step.kind === 'implement')
  if (task.workKind === 'general' && needsProject && !switchToCode) {
    issues.add('日常工作只能使用只读岗位，请选择规划或审查流程。')
  }
  const roles = policy.steps.map(step => {
    if (step.kind === 'check') return { step, name: 'Git 差异检查' }
    const id = policy.mode === 'locked' && step.agentId ? step.agentId
      : assignee?.kind === 'agent' ? assignee.id : step.agentId
    const agent = snapshot.agents.find(item => item.id === id && item.spaceId === spaceId && item.enabled && !item.archived)
    if (id && (!agent || agent.exclusiveCrewId && (!crew || agent.exclusiveCrewId !== crew.id) ||
      assignee?.kind === 'agent' && assignee.id !== id ||
      crew && ![crew.captain, ...crew.members].some(item => item.kind === 'agent' && item.id === id))) {
      issues.add(`请核对“${step.name}”与任务所指派的角色。`)
    }
    return { step, name: agent?.name ?? (crew ? `从${crew.name}选择` : '按本机设置') }
  })
  const current = phase === stage || personal && !stage
  const phaseName = node?.label ?? (phase === 'planning' ? '技术规划' : '开发')
  return <div className="my-item-description min-w-0 space-y-1 break-words">
    <p>{current ? '本阶段' : '进入' + phaseName + '后'}{handler && current && `由${handler.name}处理`} · {roles.map(({ step }) => step.name).join('、')}</p>
    {stage === 'planning' && phase === 'developing' && <p>开发前待确认技术方案</p>}
    {switchToCode && <p>此流程需要交付代码。采用后将按研发工作安排。</p>}
    {[...issues].map(issue => <p key={issue} role="status" className="text-my-warning-text">{issue}</p>)}
    <SummaryDisclosure summary="查看本任务的分工">
      <ol className="space-y-1">
        {roles.map(({ step, name }) => <li key={step.id}>{step.name} · {name}
          {step.flow && ` · ${describeFlow(step.flow)}`}{step.confirmAfter && ' · 完成后需确认'}</li>)}
      </ol>
      <WorkflowPreview plan={policy} />
    </SummaryDisclosure>
  </div>
}

export function CollaborationPolicySummary({ policy, previous, spaceId, selection }: {
  policy: CollaborationPolicy; previous?: CollaborationPolicy; spaceId?: string; selection?: TaskPreview
}): JSX.Element {
  const agents = useCrux(state => state.snapshot?.agents)
  const issue = useCrux(state => spaceId && state.snapshot ? workflowRoleIssue(policy, spaceId, state.snapshot) : '')
  return (
    <>
    {issue && <p role="alert" className="text-my-xs text-my-warning-text">{issue}</p>}
    {previous && <WorkflowDifferences previous={previous} next={policy} />}
    {selection && spaceId && <TaskPolicyPreview spaceId={spaceId} selection={selection} />}
    <SummaryDisclosure
      className="min-w-0 text-my-xs text-my-secondary"
      summary={`多模型协作 · ${modes[policy.mode]} · ${policy.steps.length} 个岗位`}
    >
      <PolicyStages policy={policy} />
      <WorkflowPreview plan={policy} />
      <ol className="divide-y divide-my-line">
        {policy.steps.map((step, index) => (
          <li key={step.id} className="space-y-1 break-words py-2">
            <div className="my-item-title">{index + 1}. {step.name} · {kinds[step.kind]}{step.confirmAfter && ' · 完成后需确认'}</div>
            {step.kind !== 'check' && (
              <p className="my-item-description break-all">
                {step.agentId && `${agents?.find(agent => agent.id === step.agentId)?.name ?? 'Agent 待核对'} · `}
                {step.modelId ?? '启动时选择模型'}
                {step.options?.map(option => ` · ${option.id} = ${option.value}`).join('')}
              </p>
            )}
            {step.dependsOn.length > 0 && <p>等待 {step.dependsOn.map(parent => policy.steps.find(item => item.id === parent)?.name).join('、')}</p>}
            {step.flow && <p>{describeFlow(step.flow)}</p>}
            {step.instruction && <p className="whitespace-pre-wrap">{step.instruction}</p>}
          </li>
        ))}
      </ol>
    </SummaryDisclosure>
    </>
  )
}

function StepOptions({ step, update }: { step: Step; update(patch: Partial<Step>): void }): JSX.Element {
  const options = step.options ?? []
  return (
    <div className="space-y-1.5">
      {options.map((option, index) => {
        const label = `${step.name} 参数 ${index + 1}`
        const edit = (patch: Partial<typeof option>): void => update({
          options: options.map((item, position) => position === index ? { ...item, ...patch } : item),
        })
        return (
          <div key={index} className="flex flex-wrap items-center gap-2">
            <input className={`${inputClass} min-w-28 flex-1`} aria-label={`${label} 名称`} placeholder="原始参数名" maxLength={256} value={option.id} onChange={event => edit({ id: event.target.value })} />
            {typeof option.value === 'boolean'
              ? <Checkbox ariaLabel={`${label} 开启`} checked={option.value} onChange={value => edit({ value })} />
              : <input className={`${inputClass} min-w-24 flex-1`} aria-label={`${label} 值`} placeholder="原始选项值" maxLength={256} value={option.value} onChange={event => edit({ value: event.target.value })} />}
            <Button size="sm" variant="ghost" aria-label={`移除${label}`} onClick={() => update({ options: options.length === 1 ? undefined : options.filter(item => item !== option) })}>移除参数</Button>
          </div>
        )
      })}
      <WorkflowAction size="sm" variant="ghost" reason={!step.modelId ? '请先填写模型 ID' : options.length >= 32 ? '最多 32 个模型参数' : ''} onClick={() => update({
        options: [...options, { id: options.length ? '' : 'reasoningEffort', value: '' }],
      })}><Plus size={13} />添加模型参数</WorkflowAction>
    </div>
  )
}

export function CollaborationPolicyEditor({ policy, spaceId, change, prompt, preset }: {
  policy?: CollaborationPolicy
  spaceId: string
  change(policy?: CollaborationPolicy, description?: string): void
  prompt?: { text: string; change(text: string): void }
  preset?: ReactNode
}): JSX.Element {
  const agents = useCrux(state => state.snapshot?.agents)
  const available = agents?.filter(agent => agent.spaceId === spaceId && agent.enabled && !agent.archived) ?? []
  const agentLabel = useCrux(state => state.workspaceContext.state === 'local' ? '本机 Agent' : '团队 Agent')
  const [showCopy, setShowCopy] = useState(false)
  const [removed, setRemoved] = useState<{ original: CollaborationPolicy; next?: CollaborationPolicy }>()
  const list = useRef<HTMLOListElement>(null)
  useFlipList(list, JSON.stringify(policy?.steps.map(step => step.id) ?? []))
  const remove = (original: CollaborationPolicy, next?: CollaborationPolicy): void => {
    setRemoved({ original, next })
    change(next)
  }
  const copied = !policy ? copiedRunStructure(spaceId) : undefined
  const roleIssue = useCrux(state => policy && state.snapshot ? workflowRoleIssue(policy, spaceId, state.snapshot) : '')
  const error = collaborationPolicyError(policy) || roleIssue
  const updateStep = (step: Step, patch: Partial<Step>): void => {
    if (policy) change({ ...policy, steps: policy.steps.map(item => item === step ? { ...step, ...patch } : item) })
  }
  const addStep = (): void => {
    setShowCopy(false)
    if (!policy) {
      change({
        mode: 'adjustable', maxConcurrency: 2, maxRetries: 0,
        steps: [
          { id: 'plan', name: kinds.plan, kind: 'plan', instruction: '', dependsOn: [], confirmAfter: true },
          { id: 'implement', name: kinds.implement, kind: 'implement', instruction: '', dependsOn: ['plan'] },
          { id: 'review', name: kinds.review, kind: 'review', instruction: '', dependsOn: ['implement'] },
        ],
      })
      return
    }
    const { steps } = policy
    change({
      ...policy,
      steps: [...steps, { id: crypto.randomUUID(), name: kinds.review, kind: 'review', instruction: '', dependsOn: steps.slice(-1).map(step => step.id) }],
    })
  }
  return (
    <section aria-label="多模型协作" className="workflow-editor min-w-0 space-y-3">
      <WorkflowComposer value={policy} prompt={prompt}
        validate={next => collaborationPolicyError({ mode: policy?.mode ?? 'adjustable', ...next })}
        change={(next, description) => change(next && { mode: policy?.mode ?? 'adjustable', ...next }, description)}
        actions={<>
          <Button size="sm" variant="ghost" onClick={addStep}><Plus size={13} />手动设置岗位</Button>
          {preset}
          {copied && <Button size="sm" variant="ghost" aria-expanded={showCopy} onClick={() => setShowCopy(!showCopy)}>
            预览上次复用的分工
          </Button>}
        </>} />
      {removed && removed.next === policy && <Button size="sm" variant="ghost" onClick={() => {
        change(removed.original)
        setRemoved(undefined)
      }}><Undo2 size={13} />撤销移除</Button>}
      <DisclosureGrid mode="flow" open={!!copied && showCopy}>
        {copied && <div className="space-y-2">
          <WorkflowDifferences next={copied} />
          <WorkflowPreview plan={copied} />
          <Button size="sm" variant="soft" onClick={() => {
            change({ ...copied, mode: 'adjustable' })
            setShowCopy(false)
          }}>采用这份分工</Button>
        </div>}
      </DisclosureGrid>
      {policy && <div className="workflow-layout">
        <div className="min-w-0 space-y-2">
          <header className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="my-item-title">岗位分工 · <NumberTicker value={policy.steps.length} /></h4>
            <WorkflowAction size="sm" variant="ghost" reason={policy.steps.length >= 16 ? '最多 16 个岗位' : ''} onClick={addStep}>
              <Plus size={13} />添加岗位
            </WorkflowAction>
          </header>
          <SummaryDisclosure summary={`${modes[policy.mode]} · 并行 ${policy.maxConcurrency} · 重试 ${policy.maxRetries}`}>
            <div className="workflow-fields">
              <div className="min-w-0">
                <Field label="执行人权限">
                  <Select<CollaborationPolicy['mode']> value={policy.mode} onChange={mode => change({ ...policy, mode })} options={[
                    { value: 'locked', label: modes.locked }, { value: 'adjustable', label: modes.adjustable },
                  ]} />
                </Field>
              </div>
              <Field label="并行上限"><Select value={String(policy.maxConcurrency)} options={Array.from({ length: 8 }, (_, index) => String(index + 1))} onChange={value => change({ ...policy, maxConcurrency: Number(value) })} /></Field>
              <Field label="重试上限"><Select value={String(policy.maxRetries)} options={Array.from({ length: 9 }, (_, index) => String(index))} onChange={value => change({ ...policy, maxRetries: Number(value) })} /></Field>
            </div>
            <p className="my-item-description mt-2">{policy.mode === 'locked'
              ? '执行人仅可补选未指定的 Agent、模型和本机引擎。'
              : '执行人可调整模型、Agent 和岗位指令。'}</p>
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => remove(policy)}>移除协作设置</Button>
          </SummaryDisclosure>
          <ol ref={list} className="divide-y divide-my-line">
            {policy.steps.map((step, index) => {
              const label = `岗位 ${index + 1}`
              const update = (patch: Partial<Step>): void => updateStep(step, patch)
              const removeStep = (): void => remove(policy, {
                ...policy,
                steps: policy.steps.filter(item => item !== step).map(item => ({
                  ...item, dependsOn: item.dependsOn.filter(parent => parent !== step.id),
                })),
              })
              const Icon = kindIcons[step.kind]
              const agent = step.agentId && (available.find(agent => agent.id === step.agentId)?.name ?? '岗位待核对')
              const detail = [agent || (step.name !== kinds[step.kind] && kinds[step.kind]),
                step.flow && describeFlow(step.flow), step.confirmAfter && '完成后需确认'].filter(Boolean).join(' · ')
              return (
                <li key={step.id} data-flip-id={step.id} className="min-w-0 py-1">
                  <SummaryDisclosure summaryClassName="workflow-toggle w-full" summary={<>
                    <Icon size={15} className="shrink-0 text-my-icon-secondary" />
                    <span className="workflow-role min-w-0 flex-1">
                      <span className="my-item-title break-words">{step.name || label}</span>
                      {detail && <span className="my-item-description break-words">{detail}</span>}
                    </span>
                  </>}>
                    <div className="min-w-0 space-y-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="my-item-description">{label}</span>
                        <input className={`${inputClass} min-w-28 flex-1`} aria-label={`${label} 名称`} value={step.name} maxLength={100} onChange={event => update({ name: event.target.value })} />
                        <Select<Step['kind']> ariaLabel={`${label} 类型`} className="max-w-36" value={step.kind}
                          options={(Object.keys(kinds) as Step['kind'][]).map(value => ({ value, label: kinds[value] }))}
                          onChange={kind => update({
                            kind, name: step.name === kinds[step.kind] ? kinds[kind] : step.name,
                            ...(kind === 'check' ? { agentId: undefined, modelId: undefined, options: undefined } : {}),
                            ...(kind === 'check' || step.kind === 'check' ? { instruction: '' } : {}),
                          })} />
                        <OrderControls steps={policy.steps} index={index} change={steps => change({ ...policy, steps })} />
                        <WorkflowAction size="sm" variant="ghost" aria-label={`移除${label}`} reason={policy.steps.length === 1 ? '至少保留一个岗位' : ''}
                          onClick={removeStep}>移除</WorkflowAction>
                      </div>
                      {step.kind !== 'check' && <>
                        <div className="workflow-fields">
                          <div className="min-w-0">
                            <Field label={agentLabel}>
                              <Select ariaLabel={`${label} ${agentLabel}`} value={step.agentId ?? ''} onChange={value => update({ agentId: value || undefined })} options={[
                                { value: '', label: '按任务分配' },
                                ...(step.agentId && !available.some(agent => agent.id === step.agentId) ? [{ value: step.agentId, label: '原 Agent 不可用', disabled: true }] : []),
                                ...available.map(agent => ({ value: agent.id, label: agent.name })),
                              ]} />
                            </Field>
                          </div>
                          <SummaryDisclosure summary={step.modelId ? `模型 · ${step.modelId}` : '指定模型与参数'} className="min-w-0 break-all text-my-xs text-my-secondary">
                            <Field label="模型 ID">
                              <input className={inputClass} aria-label={`${label} 原始模型 ID`} value={step.modelId ?? ''}
                                onChange={event => update({ modelId: event.target.value || undefined })} />
                            </Field>
                            {(step.modelId || step.options) && <StepOptions step={step} update={update} />}
                          </SummaryDisclosure>
                        </div>
                      </>}
                      <Field label={step.kind === 'check' ? '检查备注' : '岗位指令'}>
                        <textarea className={textareaClass} aria-label={`${label} ${step.kind === 'check' ? '检查备注' : '岗位指令'}`} rows={2} maxLength={8000} value={step.instruction} onChange={event => update({ instruction: event.target.value })} />
                      </Field>
                      {policy.steps.length > 1 && (
                        <fieldset className="min-w-0">
                          <legend className="mb-1 text-my-xs text-my-secondary">前置岗位</legend>
                          <div className="flex flex-wrap gap-2">
                            {policy.steps.map((parent, position) => parent !== step && (
                              <label key={parent.id} className="flex min-w-0 items-center gap-1.5 text-my-xs text-my-secondary">
                                <Checkbox ariaLabel={`${label} 等待岗位 ${position + 1}`} checked={step.dependsOn.includes(parent.id)}
                                  onChange={checked => update({ dependsOn: checked ? [...step.dependsOn, parent.id] : step.dependsOn.filter(id => id !== parent.id) })} />
                                <span className="truncate">{position + 1}. {parent.name}</span>
                              </label>
                            ))}
                          </div>
                        </fieldset>
                      )}
                      <FlowFields step={step} steps={policy.steps} update={flow => update({ flow })} />
                      <label className="flex items-center gap-1.5 text-my-xs text-my-secondary">
                        <Checkbox ariaLabel={`${label} 完成后需确认`} checked={Boolean(step.confirmAfter)} onChange={confirmAfter => update({ confirmAfter })} />完成后需人工确认
                      </label>
                    </div>
                  </SummaryDisclosure>
                </li>
              )
            })}
          </ol>
        </div>
        <div className="workflow-preview min-w-0 space-y-2">
          {error ? <p role="alert" className="text-my-xs text-my-danger-text">{error}</p> : <>
            <WorkflowPreview plan={policy} defaultOpen />
            <PolicyStages policy={policy} />
          </>}
        </div>
      </div>}
    </section>
  )
}
