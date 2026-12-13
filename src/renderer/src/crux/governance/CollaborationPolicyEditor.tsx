import type { JSX } from 'react'
import { Plus } from 'lucide-react'
import { collaborationPolicySchema, type CollaborationPolicy } from '@shared/model-collaboration'
import { collaborationPolicyForStage } from '@shared/team-collaboration-policy'
import { normalizeFeedbackDiagnostic } from '../../my/FeedbackNotice'
import { Button, Checkbox, SummaryDisclosure } from '../../my/ui'
import { Field, Select, inputClass, textareaClass } from '../ui'
import { useCrux } from '../store'

type Step = CollaborationPolicy['steps'][number]
const kinds = { plan: '技术规划', implement: '编码实现', review: '独立审查', check: '本机检查' }
const modes = { locked: '锁定分工', adjustable: '允许本次调整' }

export function collaborationPolicyError(policy?: CollaborationPolicy): string {
  if (!policy) return ''
  if (policy.steps.every(step => step.kind === 'check')) return '请至少添加一个由模型执行的岗位。'
  for (const step of policy.steps) {
    const fields = [step.name, step.instruction, step.modelId, ...(step.options ?? []).map(option => option.value)]
    if (fields.some(value => typeof value === 'string' && (normalizeFeedbackDiagnostic(value) !== value || /-----BEGIN [\w ]*PRIVATE KEY-----/i.test(value))) ||
      step.options?.some(option => /password|passwd|secret|authorization|cookie|credential|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|^token$|^(?:runtime|machine|instance|provider|device)[-_ ]?id$|^origin$/i.test(option.id))) {
      return '团队流程不能包含凭据、服务地址或本机实例标识，请核对岗位设置。'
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
  if (issue.code === 'custom' && issue.path.length === 1) return issue.message
  if (typeof issue.path[1] === 'number') return `请核对岗位 ${issue.path[1] + 1} 的名称、模型和参数。参数名不能重复。`
  return '请核对并发数、重试次数与岗位依赖。'
}

function PolicyStages({ policy }: { policy: CollaborationPolicy }): JSX.Element | null {
  if (!policy.steps.some(step => step.kind === 'implement' || step.kind === 'check')) return null
  if (!policy.steps.some(step => step.kind === 'plan')) {
    return <p className="my-item-description">此分工用于开发阶段。技术规划需另行编写并确认。</p>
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

export function CollaborationPolicySummary({ policy }: { policy: CollaborationPolicy }): JSX.Element {
  const agents = useCrux(state => state.snapshot?.agents)
  return (
    <SummaryDisclosure
      className="min-w-0 text-my-xs text-my-secondary"
      summary={`多模型协作 · ${modes[policy.mode]} · ${policy.steps.length} 个岗位`}
    >
      <p className="my-item-description">最多并行 {policy.maxConcurrency} 步 · 最多重试 {policy.maxRetries} 次</p>
      <PolicyStages policy={policy} />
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
            {step.instruction && <p className="whitespace-pre-wrap">{step.instruction}</p>}
          </li>
        ))}
      </ol>
    </SummaryDisclosure>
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
      <Button size="sm" variant="ghost" disabled={!step.modelId || options.length >= 32} onClick={() => update({
        options: [...options, { id: options.length ? '' : 'reasoningEffort', value: '' }],
      })}><Plus size={13} />添加思考强度或模型参数</Button>
    </div>
  )
}

export function CollaborationPolicyEditor({ policy, spaceId, change }: {
  policy?: CollaborationPolicy
  spaceId: string
  change(policy?: CollaborationPolicy): void
}): JSX.Element {
  const agents = useCrux(state => state.snapshot?.agents)
  const available = agents?.filter(agent => agent.spaceId === spaceId && agent.enabled && !agent.archived) ?? []
  const error = collaborationPolicyError(policy)
  const updateStep = (step: Step, patch: Partial<Step>): void => {
    if (policy) change({ ...policy, steps: policy.steps.map(item => item === step ? { ...step, ...patch } : item) })
  }
  const addStep = (): void => {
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
  if (!policy) return <Button size="sm" variant="outline" onClick={addStep}><Plus size={13} />设置多模型协作</Button>
  return (
    <section aria-label="多模型协作" className="min-w-0 space-y-3 border-t border-my-line pt-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-my-sm font-medium text-my-primary">多模型协作</h4>
        <Button size="sm" variant="ghost" onClick={() => change()}>移除协作设置</Button>
      </header>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-36 flex-1">
          <Field label="执行人权限">
            <Select<CollaborationPolicy['mode']> value={policy.mode} onChange={mode => change({ ...policy, mode })} options={[
              { value: 'locked', label: modes.locked }, { value: 'adjustable', label: modes.adjustable },
            ]} />
          </Field>
        </div>
        <Field label="并行上限"><Select value={String(policy.maxConcurrency)} options={Array.from({ length: 8 }, (_, index) => String(index + 1))} onChange={value => change({ ...policy, maxConcurrency: Number(value) })} /></Field>
        <Field label="重试上限"><Select value={String(policy.maxRetries)} options={Array.from({ length: 9 }, (_, index) => String(index))} onChange={value => change({ ...policy, maxRetries: Number(value) })} /></Field>
      </div>
      <p className="my-item-description">{policy.mode === 'locked'
        ? '执行人只能补选未指定的 Agent、模型和本机引擎。'
        : '执行人可调整模型、Agent 和岗位指令。岗位类型、依赖、确认点和检查备注保持固定。'}</p>
      {!error && <PolicyStages policy={policy} />}
      <ol className="divide-y divide-my-line">
        {policy.steps.map((step, index) => {
          const label = `岗位 ${index + 1}`
          const update = (patch: Partial<Step>): void => updateStep(step, patch)
          const remove = (): void => change({
            ...policy,
            steps: policy.steps.filter(item => item !== step).map(item => ({
              ...item, dependsOn: item.dependsOn.filter(parent => parent !== step.id),
            })),
          })
          return (
            <li key={step.id} className="min-w-0 space-y-2.5 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="my-item-description">{index + 1}</span>
                <input className={`${inputClass} min-w-28 flex-1`} aria-label={`${label} 名称`} value={step.name} maxLength={100} onChange={event => update({ name: event.target.value })} />
                <Select<Step['kind']> ariaLabel={`${label} 类型`} className="max-w-36" value={step.kind}
                  options={(Object.keys(kinds) as Step['kind'][]).map(value => ({ value, label: kinds[value] }))}
                  onChange={kind => update({
                    kind, name: step.name === kinds[step.kind] ? kinds[kind] : step.name,
                    ...(kind === 'check' ? { agentId: undefined, modelId: undefined, options: undefined } : {}),
                    ...(kind === 'check' || step.kind === 'check' ? { instruction: '' } : {}),
                  })} />
                <Button size="sm" variant="ghost" aria-label={`移除${label}`} disabled={policy.steps.length === 1} onClick={remove}>移除</Button>
              </div>
              {step.kind !== 'check' && <>
                <div className="flex flex-wrap gap-3">
                  <div className="min-w-36 flex-1">
                    <Field label="团队 Agent">
                      <Select ariaLabel={`${label} 团队 Agent`} value={step.agentId ?? ''} onChange={value => update({ agentId: value || undefined })} options={[
                        { value: '', label: '按任务分配' },
                        ...(step.agentId && !available.some(agent => agent.id === step.agentId) ? [{ value: step.agentId, label: '原 Agent 不可用', disabled: true }] : []),
                        ...available.map(agent => ({ value: agent.id, label: agent.name })),
                      ]} />
                    </Field>
                  </div>
                  <div className="min-w-36 flex-1">
                    <Field label="原始模型 ID">
                      <input className={inputClass} aria-label={`${label} 原始模型 ID`} placeholder="启动时选择模型" value={step.modelId ?? ''} onChange={event => update({ modelId: event.target.value || undefined })} />
                    </Field>
                  </div>
                </div>
                <StepOptions step={step} update={update} />
              </>}
              <Field label={step.kind === 'check' ? '检查备注' : '岗位指令'} hint={step.kind === 'check' ? '在独立工作副本中运行 git diff --check，检查空白错误和冲突标记。' : undefined}>
                <textarea className={textareaClass} aria-label={`${label} ${step.kind === 'check' ? '检查备注' : '岗位指令'}`} rows={2} maxLength={8000} value={step.instruction} onChange={event => update({ instruction: event.target.value })} />
              </Field>
              {policy.steps.length > 1 && (
                <fieldset className="min-w-0">
                  <legend className="mb-1 text-my-xs text-my-secondary">等待以下岗位完成</legend>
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
              <label className="flex items-center gap-1.5 text-my-xs text-my-secondary">
                <Checkbox ariaLabel={`${label} 完成后需确认`} checked={Boolean(step.confirmAfter)} onChange={confirmAfter => update({ confirmAfter })} />完成后需人工确认
              </label>
            </li>
          )
        })}
      </ol>
      {error && <p role="alert" className="text-my-xs text-my-danger-text">{error}</p>}
      <Button size="sm" variant="outline" disabled={policy.steps.length >= 16} onClick={addStep}><Plus size={13} />添加岗位</Button>
    </section>
  )
}
