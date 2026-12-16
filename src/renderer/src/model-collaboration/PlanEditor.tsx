import { useId, useLayoutEffect, useRef, useState, type JSX } from 'react'
import {
  ArrowDownToLine, Check, ChevronDown, CircleAlert, FileCheck2, GitFork, LockKeyhole,
  MessagesSquare, Plus, SlidersHorizontal, Trash2, Undo2, Workflow
} from 'lucide-react'
import { isCollaborationApi, isCollaborationFile, validCollaborationFiles } from '@shared/collaboration-api-models'
import type { CollaborationPlan, CollaborationPolicy, CollaborationStep, CollaborationTarget } from '@shared/model-collaboration'
import type { ConversationModelCatalog } from '../conversation-workbench/useConversationModelCatalog'
import { useCrux } from '../crux/store'
import { FlowFields, WorkflowComposer, WorkflowPreview } from '../crux/governance/WorkflowComposer'
import { flowIssue } from '@shared/workflow/dynamic'
import { Field, Select, inputClass, textareaClass } from '../crux/ui'
import { Button, Dropdown, DropdownItem, Switch } from '../my/ui'
import { useInteractionActive } from '../utils/interaction-scope'
import { createCollaborationPlan, presetNames, type PlanPreset } from './presets'
import { dependsOn, orderSteps, StepFlow, withoutStep } from './StepFlow'
import { StepModel, usePlanCatalog } from './StepModel'
import './plan-editor.css'

const MAX_STEPS = 16
const presetIcons = { relay: Workflow, parallel: GitFork, review: FileCheck2, compare: MessagesSquare, custom: SlidersHorizontal }
const stepKinds: { value: CollaborationStep['kind']; label: string }[] = [
  { value: 'plan', label: '规划 · 只读' },
  { value: 'implement', label: '开发 · 工作副本' },
  { value: 'review', label: '评审 · 只读' },
  { value: 'check', label: '本机检查' }
]

interface PlanEditorProps {
  value: CollaborationPlan
  onChange: (plan: CollaborationPlan) => void
  cwd: string
  catalog?: ConversationModelCatalog
  agents?: readonly { id: string; name: string }[]
  assignedAgentId?: string
  disabled?: boolean
  policy?: CollaborationPolicy
  initialModel?: CollaborationTarget
}

function Dependencies({ step, steps, editable, onChange }: {
  step: CollaborationStep
  steps: CollaborationStep[]
  editable: boolean
  onChange: (parents: string[]) => void
}): JSX.Element {
  const missing = step.dependsOn.filter(id => !steps.some(item => item.id === id))
  const candidates = steps.filter(item => step.dependsOn.includes(item.id) ||
    (editable && item.id !== step.id && !dependsOn(steps, item, step.id)))
  return <div role="group" aria-label="前置步骤" className="flex min-w-0 flex-wrap items-center gap-1">
    <span className="mr-1 text-my-xs text-my-secondary">前置步骤</span>
    {!step.dependsOn.length && <span className="my-item-description">无</span>}
    {candidates.map(item => {
      const checked = step.dependsOn.includes(item.id)
      const label = item.name || '未命名步骤'
      return <button key={item.id} type="button" className="collaboration-dependency my-nav-item rounded-my-base"
        aria-pressed={checked} disabled={!editable} title={label}
        onClick={() => onChange(checked ? step.dependsOn.filter(id => id !== item.id) : [...step.dependsOn, item.id])}>
        {checked ? <Check size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
        <span className="truncate">{label}</span>
      </button>
    })}
    {missing.map(id => <Button key={id} size="sm" variant="outline" disabled={!editable}
      onClick={() => onChange(step.dependsOn.filter(parent => parent !== id))}>移除失效依赖 {id}</Button>)}
  </div>
}

function limits(minimum: number, maximum: number) {
  return Array.from({ length: maximum - minimum + 1 }, (_, index) => String(index + minimum))
}

function needsFileList(step: CollaborationStep): boolean {
  return step.kind === 'implement' && isCollaborationApi(step.target?.instanceId)
}

function ApiFiles({ files, noticeId, disabled, onChange }: {
  files?: string[]
  noticeId: string
  disabled: boolean
  onChange: (files?: string[]) => void
}): JSX.Element {
  const messageId = useId()
  const [draft, setDraft] = useState<{ files?: string[]; text: string }>()
  const text = draft && draft.files === files ? draft.text : files?.join('\n') ?? ''
  const count = files?.length ?? 0
  const valid = validCollaborationFiles(files)
  const invalidRow = text.split('\n').findIndex(path => path && !isCollaborationFile(path))
  const error = !count || valid ? '' : count > 8 ? `已列出 ${count} 个文件，最多 8 个。`
    : invalidRow >= 0 ? `第 ${invalidRow + 1} 行无效。请用 / 分隔相对路径，避开隐藏文件、密钥和上级目录。`
    : '文件路径重复，大小写不同也视为同一路径。'
  return <div className="min-w-0 space-y-1">
    <Field label="可修改的文本文件" hint="每行一个工程相对路径，共 1–8 个。已有文件合计不超过 64 KiB，可新建文件。路径不随组合保存。">
      <textarea className={`${textareaClass} font-mono`} rows={3} spellCheck={false} required disabled={disabled}
        placeholder={'src/app.ts\nsrc/components/Header.tsx'} value={text}
        aria-invalid={!valid} aria-describedby={`${noticeId} ${messageId}`} onChange={event => {
          const text = event.target.value
          const paths = text.split('\n').filter(Boolean)
          const files = paths.length ? paths : undefined
          setDraft({ text, files })
          onChange(files)
        }} />
    </Field>
    <p id={messageId} role="status" className={error ? 'text-my-xs text-my-warning-text' : 'my-item-description'}>
      {error || '仅在隔离工作副本中生成清单内的改动。你确认后才会继续。'}
    </p>
  </div>
}

export function PlanEditor(props: PlanEditorProps): JSX.Element {
  return props.catalog ? <PlanFields {...props} catalog={props.catalog} /> : <StandalonePlanEditor {...props} />
}

function StandalonePlanEditor(props: PlanEditorProps): JSX.Element {
  const catalog = usePlanCatalog(props.cwd, props.value.steps)
  return <PlanFields {...props} catalog={catalog} />
}

function PlanFields({ value, onChange, cwd, agents, assignedAgentId, disabled = false, policy, initialModel, catalog }:
  PlanEditorProps & { catalog: ConversationModelCatalog }): JSX.Element {
  const active = useInteractionActive()
  const noticeId = useId()
  const [selected, setSelected] = useState('')
  const [undo, setUndo] = useState<{
    before: CollaborationPlan; after: CollaborationPlan; stepId: string; operation: string; cwd: string
  }>()
  const nameRef = useRef<HTMLInputElement>(null)
  const focusNewStep = useRef(false)
  const flow = orderSteps(value.steps)
  const step = value.steps.find(item => item.id === selected) ?? flow.ordered[0]
  const apiDevelopment = step && needsFileList(step)
  const visibleFlow = { ...flow, ordered: flow.ordered.map(item => needsFileList(item) ? { ...item, confirmAfter: true } : item) }
  const locked = policy?.mode === 'locked'
  const fixed = locked ? policy.steps.find(item => item.id === step?.id) : undefined
  const editable = !disabled && active
  const canEditGraph = editable && !policy
  const canUndo = canEditGraph && undo?.after.steps === value.steps && undo.cwd === cwd && undo.after.crewId === value.crewId
  const canAdd = canEditGraph && value.steps.length < MAX_STEPS
  const lastModel = step?.kind !== 'check' && value.steps.filter(item => item.kind !== 'check').length === 1
  const crew = useCrux(state => value.crewId ? state.snapshot?.crews.find(item => item.id === value.crewId) : undefined)
  const roles = agents?.filter(agent => !crew || [crew.captain, ...crew.members].some(member =>
    member.kind === 'agent' && member.id === agent.id))
  const unavailableRole = step?.agentId && !roles?.some(item => item.id === step.agentId)
  const unassigned = value.steps.filter(item => item.kind !== 'check' && !item.target).length

  useLayoutEffect(() => {
    if (!focusNewStep.current) return
    focusNewStep.current = false
    nameRef.current?.focus()
    nameRef.current?.select()
  }, [value.steps])

  function change(patch: Partial<CollaborationPlan>): void {
    if (!editable) return
    setUndo(undefined)
    onChange({ ...value, ...patch })
  }

  function update(patch: Partial<CollaborationStep>): void {
    setSelected(step.id)
    change({ steps: value.steps.map(item => item.id === step.id ? { ...item, ...patch } : item) })
  }

  function replace(plan: CollaborationPlan, nextId: string, operation: string): void {
    if (!canEditGraph) return
    setUndo({ before: value, after: plan, stepId: step?.id, operation, cwd })
    setSelected(nextId)
    onChange(plan)
  }

  function applyPreset(kind: PlanPreset): void {
    const plan = createCollaborationPlan(kind, initialModel)
    replace({ ...plan, crewId: value.crewId }, plan.steps[0].id, '套用模板')
  }

  function add(parallel: boolean): void {
    if (!canAdd) return
    const next: CollaborationStep = {
      id: crypto.randomUUID(), name: `步骤 ${value.steps.length + 1}`, kind: 'plan', instruction: '',
      dependsOn: !step ? [] : parallel ? [...step.dependsOn] : [step.id]
    }
    const steps = value.steps.map(item => parallel && item.dependsOn.includes(step.id)
      ? { ...item, dependsOn: [...item.dependsOn, next.id] } : item)
    focusNewStep.current = true
    replace({ ...value, steps: [...steps, next] }, next.id, '添加步骤')
  }

  function remove(): void {
    const steps = withoutStep(value.steps, step)
    const next = flow.ordered[flow.ordered.indexOf(step) + 1] ?? steps.at(-1)
    if (!next || lastModel) return
    focusNewStep.current = true
    replace({ ...value, steps }, next.id, '删除步骤')
  }

  return <section className="collaboration-plan-editor min-w-0 space-y-3" aria-label="协作流程">
    {!policy && <WorkflowComposer value={value} disabled={!canEditGraph}
      validate={next => flowIssue(next.steps)?.message ?? ''}
      change={next => {
        if (!next) return
        const updated = next.steps.map(item => {
          if (value.steps.some(previous => previous.id === item.id) || item.kind === 'check') return item
          return { ...item, target: initialModel ?? step?.target }
        })
        const added = updated.find(item => !value.steps.some(original => original.id === item.id))
        replace({ ...value, ...next, steps: updated }, added?.id ?? step.id, '流程调整')
      }} />}
    {!flow.invalid && <WorkflowPreview plan={value} />}
    <div className="collaboration-plan-settings">
      <Field label="流程名称">
        <input className={inputClass} value={value.name} disabled={!editable} maxLength={100} required
          aria-invalid={!value.name.trim()} onChange={event => change({ name: event.target.value })} />
      </Field>
      {!policy && <Dropdown disabled={!editable} width={190} trigger={({ open, toggle }) =>
        <Button variant="ghost" disabled={!editable} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
          <Workflow size={15} aria-hidden="true" />套用模板<ChevronDown size={13} aria-hidden="true" />
        </Button>}>
        {close => <>{(Object.keys(presetNames) as PlanPreset[]).map(kind => {
          const Icon = presetIcons[kind]
          return <DropdownItem key={kind} icon={<Icon size={15} />} onClick={() => { close(); applyPreset(kind) }}>
            {presetNames[kind]}
          </DropdownItem>
        })}</>}
      </Dropdown>}
      <Field label="并发上限">
        <Select className="w-full tabular-nums" disabled={!editable || locked}
          value={String(value.maxConcurrency)} options={limits(1, policy?.maxConcurrency ?? 8)}
          onChange={count => change({ maxConcurrency: Number(count) })} />
      </Field>
      <Field label="重试上限">
        <Select className="w-full tabular-nums" disabled={!editable || locked}
          value={String(value.maxRetries)} options={limits(0, policy?.maxRetries ?? 8)}
          onChange={count => change({ maxRetries: Number(count) })} />
      </Field>
    </div>
    {policy && <p className="my-item-description flex items-center gap-1">
      <LockKeyhole size={13} aria-hidden="true" />{locked ? '本轮流程已锁定' : '本轮步骤和确认点已固定'}
    </p>}
    <div className="collaboration-plan-body rounded-my-base border border-my-line bg-my-panel">
      <div className="collaboration-flow-pane min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-1 px-1.5">
          <span className="text-my-sm font-medium text-my-primary">执行顺序</span>
          <span role="status" className="my-item-description tabular-nums">{unassigned ? `${unassigned} 步待选模型` : `共 ${value.steps.length} 步`}</span>
        </div>
        {step && <StepFlow flow={visibleFlow} selected={step.id} onSelect={setSelected} catalog={catalog}
          roles={roles} concurrent={value.maxConcurrency > 1} />}
        {flow.invalid && <p role="alert" className="text-my-xs text-my-warning-text">请核对重复、缺失或循环的依赖。</p>}
        {flow.parallel.size > 1 && value.maxConcurrency === 1 &&
          <p className="my-item-description px-1.5">并发上限为 1，同阶段步骤将依次执行。</p>}
        {!policy && <div className="flex flex-wrap items-center gap-1">
          {value.steps.length < MAX_STEPS ? <>
            <Button size="sm" variant="ghost" disabled={!canAdd} onClick={() => add(false)} aria-label={step ? '添加后续步骤' : '添加步骤'}>
              <ArrowDownToLine size={14} aria-hidden="true" />{step ? '后续步骤' : '添加步骤'}
            </Button>
            {step && <Button size="sm" variant="ghost" disabled={!canAdd} onClick={() => add(true)}
              aria-label="添加并行步骤" title="与当前步骤共享前置步骤，后续步骤等待两者完成">
              <GitFork size={14} aria-hidden="true" />并行步骤
            </Button>}
          </> : <span className="my-item-description">最多 {MAX_STEPS} 步</span>}
          {canUndo && <Button variant="ghost" size="sm" onClick={() => {
            focusNewStep.current = true
            setSelected(undo.stepId)
            setUndo(undefined)
            onChange(undo.before)
          }}><Undo2 size={13} aria-hidden="true" />撤销{undo.operation}</Button>}
        </div>}
      </div>
      {step && <div className="collaboration-step-fields min-w-0 space-y-3" role="group" aria-label="步骤设置">
        <div className="collaboration-step-heading">
          <Field label="步骤名称">
            <input ref={nameRef} className={inputClass} disabled={!editable || locked} value={step.name} maxLength={100}
              required aria-invalid={!step.name.trim()} onChange={event => update({ name: event.target.value })} />
          </Field>
          <Field label="工作范围">
            <Select<CollaborationStep['kind']> className="w-full" value={step.kind} disabled={!canEditGraph}
              options={stepKinds.map(item => ({ ...item, disabled: lastModel && item.value === 'check' }))}
              onChange={kind => {
                if (kind === step.kind) return
                if (kind === 'check') {
                  const steps = value.steps.map(item => item.id === step.id
                    ? { ...item, kind, agentId: undefined, target: undefined, apiFiles: undefined, optionalMaterialVersionIds: undefined } : item)
                  replace({ ...value, steps }, step.id, '切换到本机检查')
                } else update({ kind, apiFiles: undefined })
              }} />
          </Field>
          {step.kind !== 'check' && (roles?.length || step.agentId || value.crewId) ? <Field label="岗位角色">
            <Select className="w-full" value={step.agentId ?? assignedAgentId ?? ''} disabled={!editable || Boolean(fixed?.agentId || assignedAgentId)}
              options={[
                { value: '', label: value.crewId ? '选择小队成员' : '不指定角色', disabled: Boolean(value.crewId) },
                ...(unavailableRole ? [{ value: step.agentId ?? '', label: '原角色不可用', disabled: true }] : []),
                ...(roles ?? []).map(role => ({ value: role.id, label: role.name }))
              ]} onChange={agentId => {
                if (agentId !== (step.agentId ?? '')) update({
                  agentId: agentId || undefined, target: undefined, apiFiles: undefined, optionalMaterialVersionIds: [],
                })
              }} />
          </Field> : null}
        </div>
        {step.kind !== 'check' ? <>
          {value.crewId && !roles?.length && <p role="status" className="text-my-xs text-my-warning-text">小队没有可用角色。</p>}
          <StepModel key={step.id} catalog={catalog} cwd={cwd} target={step.target} kind={step.kind} disabled={!editable}
            fixed={fixed} fileNoticeId={noticeId} onChange={target => update({
              target, apiFiles: apiDevelopment && target.instanceId === step.target?.instanceId &&
                target.providerId === step.target.providerId ? step.apiFiles : undefined
            })} />
          {apiDevelopment && <ApiFiles key={`${step.id}:${step.target?.instanceId}`} files={step.apiFiles}
            noticeId={noticeId} disabled={!editable} onChange={apiFiles => update({ apiFiles })} />}
        </> : <p className="my-item-description">在独立工作副本中运行 <code>git diff --check</code>，检查空白错误和冲突标记。</p>}
        <Field label={step.kind === 'check' ? '检查备注' : '岗位说明'}>
          <textarea className={textareaClass} rows={2} maxLength={8000} value={step.instruction}
            disabled={!editable || locked || Boolean(policy && step.kind === 'check')}
            onChange={event => update({ instruction: event.target.value })} />
        </Field>
        <Dependencies step={step} steps={value.steps} editable={canEditGraph} onChange={dependsOn => update({ dependsOn })} />
        <FlowFields step={step} steps={value.steps} disabled={!canEditGraph} update={flow => update({ flow })} />
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Switch checked={apiDevelopment || Boolean(step.confirmAfter)} label="完成后需人工确认" disabled={!canEditGraph || apiDevelopment}
            onChange={confirmAfter => update({ confirmAfter })} />
          <span className="my-item-title">完成后需人工确认</span>
          {!policy && value.steps.length > 1 && <Button variant="ghost" size="sm" className="ml-auto"
            disabled={!canEditGraph || lastModel} onClick={remove} title="后续步骤会继承此步骤的前置依赖">
            <Trash2 size={13} aria-hidden="true" />删除步骤
          </Button>}
        </div>
        {lastModel && value.steps.length > 1 && <p className="my-item-description flex items-center gap-1">
          <CircleAlert size={13} aria-hidden="true" />至少保留一个由模型执行的步骤。
        </p>}
      </div>}
    </div>
  </section>
}
