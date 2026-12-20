import { ArrowDown, ArrowUp, ChevronRight, CircleDashed, CirclePause, CornerDownRight, FastForward, GitBranch, PenLine, Undo2 } from 'lucide-react'
import { useRef, useState, type ComponentProps, type JSX, type ReactNode } from 'react'
import { Field, Select, textareaClass } from '@/crux/ui'
import { Button, Checkbox, DisclosureGrid, LabeledDisclosure, Tooltip, useRetainedValue } from '@/my/ui'
import { previewWorkflow, suggestWorkflow, workflowChanges, type DraftStep, type WorkflowDraft } from '@shared/workflow/draft'
import { describeFlow, flowIssue, type StepFlowRule } from '@shared/workflow/dynamic'
import { workflowOutputNames as outputLabels, type PortableWorkflowDefinition } from '@shared/workflow/portable-definition'
import './workflow-editor.css'

type Suggestion = { original?: WorkflowDraft; next: WorkflowDraft; includeSteps: boolean; includeLimit: boolean }

export function WorkflowAction({ reason, ...props }: ComponentProps<typeof Button> & { reason?: string }): JSX.Element {
  if (!reason) return <Button {...props} />
  return <Tooltip label={reason} wrap>
    <span tabIndex={0} className="inline-flex max-w-full" aria-label={reason}>
      <Button {...props} disabled />
    </span>
  </Tooltip>
}

export function ExecutionDefinitionPreview({ definition, collaboration }: {
  definition: PortableWorkflowDefinition
  collaboration?: boolean
}): JSX.Element {
  const { nodes, roles } = definition
  const name = (id?: string) => nodes.find(node => node.id === id)?.name ?? id
  return <LabeledDisclosure label={`${collaboration ? '顺序流程（未启用）' : '顺序执行'} · ${definition.name} · ${nodes.length} 步`}>
    <div className="my-item-description mt-2 min-w-0 space-y-2 break-words">
      <ol className="list-decimal space-y-2 pl-5">
        {nodes.map(node => {
          if (node.kind === 'gate') {
            const criteria = [
              node.check.contains && `包含「${node.check.contains}」`,
              node.check.notContains && `排除「${node.check.notContains}」`,
              node.check.minLength !== undefined && `至少 ${node.check.minLength} 字符`,
            ].filter(Boolean)
            const failure = node.onFail === 'goto' ? `失败后返回「${name(node.gotoNodeId)}」，最多重试 ${node.maxRetries ?? 1} 次`
              : node.onFail === 'abort' ? '失败时停止' : '失败后继续'
            return <li key={node.id}>{node.name} · 核对「{name(node.check.nodeId)}」的 {node.check.outputId}
              {criteria.length > 0 && <p>{criteria.join('、')}</p>}
              <p>{failure}{node.feedbackTo && `，反馈给「${name(node.feedbackTo)}」`}</p>
            </li>
          }
          const role = node.kind === 'agent' && roles.find(entry => entry.id === node.roleId)
          return <li key={node.id}>
            {node.name} · {node.kind === 'agent' ? `岗位 ${node.roleId}` : `工具 ${node.tool}`}
            {role && role.instructions && <p className="whitespace-pre-wrap">{role.instructions}</p>}
            {node.kind === 'agent' && node.instruction && <p className="whitespace-pre-wrap">{node.instruction}</p>}
            {node.outputs.length > 0 && <p>交付{node.outputs.map(output =>
              `${outputLabels[output.kind] ?? output.kind}（${output.id}${output.required ? '，必需' : '，可选'}）`).join('、')}</p>}
          </li>
        })}
      </ol>
    </div>
  </LabeledDisclosure>
}

function proposedDraft({ original, next, includeLimit, includeSteps }: Suggestion): WorkflowDraft {
  return {
    ...next,
    steps: original && !includeSteps ? original.steps : next.steps,
    maxConcurrency: original && !includeLimit ? original.maxConcurrency : next.maxConcurrency,
    maxRetries: original && !includeLimit ? original.maxRetries : next.maxRetries,
  }
}

export function WorkflowComposer({ value, change, disabled, validate, actions, prompt }: {
  value?: WorkflowDraft
  change(next?: WorkflowDraft, description?: string): void
  disabled?: boolean
  validate?(next: WorkflowDraft): string
  actions?: ReactNode
  prompt?: { text: string; change(text: string): void }
}): JSX.Element {
  const [localText, setLocalText] = useState('')
  const text = prompt?.text ?? localText
  const [expanded, setExpanded] = useState(!!text)
  const toggle = useRef<HTMLButtonElement>(null)
  const [pending, setSuggestion] = useState<Suggestion>()
  const suggestion = useRetainedValue(pending)
  const [undo, setUndo] = useState<{ original?: WorkflowDraft; applied: WorkflowDraft; description: string }>()
  const proposed = suggestion && proposedDraft(suggestion)
  const canChoose = suggestion?.original && (suggestion.original.maxConcurrency !== suggestion.next.maxConcurrency ||
    suggestion.original.maxRetries !== suggestion.next.maxRetries) &&
    suggestion.next.steps.some((step, index) => step !== suggestion.original?.steps[index])
  const limitLabel = suggestion?.original && suggestion.original.maxRetries !== suggestion.next.maxRetries
    ? suggestion.original.maxConcurrency !== suggestion.next.maxConcurrency ? '调整并发和重试上限' : '调整重试上限'
    : '调整并发数'
  const [error, setError] = useState('')
  const stale = pending && (pending.original?.steps !== value?.steps ||
    pending.original?.maxConcurrency !== value?.maxConcurrency || pending.original?.maxRetries !== value?.maxRetries)
  function preview(): void {
    setError('')
    try {
      const next = suggestWorkflow(text, value)
      const issue = validate?.(next)
      if (issue) throw Error(issue)
      setSuggestion({ original: value, next, includeSteps: true, includeLimit: true })
    } catch (cause) {
      setSuggestion(undefined)
      setError(cause instanceof Error ? cause.message : '请补充检查范围或确认方式。')
    }
  }
  const canUndo = undo && value?.steps === undo.applied.steps && value.maxConcurrency === undo.applied.maxConcurrency &&
    value.maxRetries === undo.applied.maxRetries
  const applyIssue = stale ? '岗位或上限已变更，请重新预览。'
    : suggestion && !suggestion.includeLimit && !suggestion.includeSteps ? '请选择要应用的改动。' : ''
  return <div className="min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-2">
      {value ? <button type="button" ref={toggle} className="workflow-toggle" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        <ChevronRight size={13} className="my-disclosure-chevron" data-open={expanded || undefined} />
        用一句话调整流程
      </button> : <h4 className="my-item-title flex items-center gap-2">
        <PenLine size={15} className="text-my-icon-secondary" />用一句话起草流程
      </h4>}
      {canUndo && <Button variant="ghost" size="sm" disabled={disabled} onClick={() => {
        change(undo.original, undo.description)
        setLocalText(undo.description)
        setExpanded(true)
        setUndo(undefined)
        setSuggestion(undefined)
        setError('')
      }}><Undo2 size={13} />撤销调整</Button>}
    </div>
    <DisclosureGrid mode="flow" open={!value || expanded}>
      <div className="mt-2 min-w-0 space-y-2">
        <textarea className={textareaClass} aria-label="描述流程" value={text} rows={2} maxLength={2000} aria-invalid={!!error}
          placeholder={value ? '调整要求' : '流程目标与条件'} disabled={disabled}
          onChange={event => {
            if (prompt) prompt.change(event.target.value)
            else setLocalText(event.target.value)
            setError('')
            setSuggestion(undefined)
          }} />
        {(!pending || stale) && <div className="flex flex-wrap items-center gap-2">
          <WorkflowAction variant="soft" size="sm" disabled={disabled}
            reason={!text.trim() ? '请先填写流程要求' : ''} onClick={preview}>预览改动</WorkflowAction>
          {!value && actions}
        </div>}
        {error && <p role="alert" className="text-my-xs text-my-warning-text">{error}</p>}
        <DisclosureGrid mode="flow" open={!!pending}>
          {suggestion && proposed && <div className="space-y-2">
            {canChoose && <div className="flex flex-wrap gap-3">
              <label className="my-item-description inline-flex items-center gap-1.5">
                <Checkbox ariaLabel="调整步骤" checked={suggestion.includeSteps}
                  onChange={includeSteps => setSuggestion({ ...suggestion, includeSteps })} />调整步骤
              </label>
              <label className="my-item-description inline-flex items-center gap-1.5">
                <Checkbox ariaLabel={limitLabel} checked={suggestion.includeLimit}
                  onChange={includeLimit => setSuggestion({ ...suggestion, includeLimit })} />{limitLabel}
              </label>
            </div>}
            <WorkflowDifferences previous={suggestion.original} next={proposed} />
            {stale && <p role="status" className="text-my-xs text-my-warning-text">{applyIssue}</p>}
            <div className="flex flex-wrap gap-2">
              <WorkflowAction size="sm" variant="soft" disabled={disabled || !pending} reason={applyIssue} onClick={() => {
                const issue = validate?.(proposed)
                if (issue) { setError(issue); return }
                setUndo({ original: value, applied: proposed, description: text })
                change(proposed, '')
                setLocalText('')
                setExpanded(false)
                setSuggestion(undefined)
                requestAnimationFrame(() => toggle.current?.focus({ preventScroll: true }))
              }}>应用到草稿</WorkflowAction>
              <Button size="sm" variant="ghost" onClick={() => { setSuggestion(undefined); setError('') }}>取消</Button>
            </div>
          </div>}
        </DisclosureGrid>
      </div>
    </DisclosureGrid>
  </div>
}

export function WorkflowDifferences({ previous, next }: { previous?: WorkflowDraft; next: WorkflowDraft }): JSX.Element | null {
  const changes = workflowChanges(previous, next)
  if (!changes.length) return null
  return <ul className="my-item-description space-y-1 break-words" aria-label="流程变更" aria-live="polite">
    {changes.map((change, index) => <li key={index} className="flex items-start gap-1.5">
      <CornerDownRight size={13} className="mt-0.5 shrink-0 text-my-icon-tertiary" />
      <span className="min-w-0">{change}</span>
    </li>)}
  </ul>
}

export function FlowFields({ step, steps, update, disabled }: {
  step: DraftStep; steps: DraftStep[]; update(flow?: StepFlowRule): void; disabled?: boolean
}): JSX.Element | null {
  const flow = step.flow
  const sources = steps.filter(parent => step.dependsOn.includes(parent.id) && !parent.flow &&
    (parent.kind === 'plan' || parent.kind === 'review') && parent.id !== step.id)
  if (!flow && (!sources.length || step.kind === 'check')) return null
  const source = sources.find(parent => parent.id === flow?.source)?.id ?? sources[0]?.id
  const canBranch = sources.length > 0 && step.kind !== 'check'
  const mode = flow?.type === 'when' ? flow.equals : flow?.type ?? 'fixed'
  const label = step.name || '当前岗位'
  if (disabled) return flow ? <p className="my-item-description">{describeFlow(flow)}</p> : null
  return <div className="workflow-fields">
    <Field label="何时执行">
      <Select ariaLabel={`${label}执行条件`} value={mode} options={[
        { value: 'fixed', label: '前置完成后执行' },
        { value: 'known-api', label: '接口调查有结论后', disabled: !canBranch },
        { value: 'needs-api', label: '需要补充接口时', disabled: !canBranch }, { value: 'existing-api', label: '已有接口足够时', disabled: !canBranch },
        { value: 'each', label: '逐项检查', disabled: !canBranch || step.kind !== 'review' },
        { value: 'proposal', label: '先确认范围，再逐项检查', disabled: !canBranch || step.kind !== 'review' },
      ]} onChange={value => {
        if (value === 'fixed') update()
        else if (value === 'needs-api' || value === 'existing-api' || value === 'known-api') update({ version: 1, type: 'when', equals: value, source })
        else if (value === 'each' || value === 'proposal') update({
          version: 1, scope: 'affected', empty: 'skip', limit: 16,
          ...(flow && flow.type !== 'when' && flow), source, type: value,
        })
      }} />
    </Field>
    {flow && <Field label="依据">
      <Select ariaLabel={`${label}结果来源`} value={flow.source} disabled={!sources.length} options={[
        ...(!sources.some(item => item.id === flow.source) ? [{ value: flow.source, label: '请重选前置岗位', disabled: true }] : []),
        ...sources.map(item => ({ value: item.id, label: item.name })),
      ]}
        onChange={source => update({ ...flow, source })} />
    </Field>}
    {flow && flow.type !== 'when' && <>
      <Field label="检查范围"><Select ariaLabel={`${label}检查范围`} value={flow.scope}
        options={[{ value: 'affected', label: '全部受影响模块' }, { value: 'list', label: '只查列表' }]}
        onChange={scope => update({ ...flow, scope })} /></Field>
      <Field label="最多项数"><Select ariaLabel={`${label}展开上限`} value={String(flow.limit)}
        options={Array.from({ length: 32 }, (_, index) => String(index + 1))}
        onChange={value => update({ ...flow, limit: Number(value) })} /></Field>
      <Field label="未发现对象"><Select ariaLabel={`${label}空清单处理`} value={flow.empty}
        options={[{ value: 'skip', label: '跳过' }, { value: 'confirm', label: '等我确认' }]}
        onChange={empty => update({ ...flow, empty })} /></Field>
      {flow.exclude?.map(name => <Button key={name} size="sm" variant="outline" className="workflow-exclusion" onClick={() => {
        const exclude = flow.exclude?.filter(item => item !== name)
        update({ ...flow, exclude: exclude?.length ? exclude : undefined })
      }}>取消排除「{name}」</Button>)}
    </>}
  </div>
}

export function WorkflowPreview({ plan, defaultOpen = false }: { plan: WorkflowDraft; defaultOpen?: boolean }): JSX.Element {
  const [scenario, setScenario] = useState<'unknown' | 'needs-api' | 'existing-api'>('unknown')
  const error = flowIssue(plan.steps)
  if (error) return <p role="alert" className="text-my-xs text-my-warning-text">{error.message}</p>
  const conditional = plan.steps.some(step => step.flow?.type === 'when')
  const stages = previewWorkflow(plan, scenario)
  const statuses = { wait: '待调查', blocked: '等待前置结果', skip: '跳过', run: '执行' }
  const icons = { wait: CirclePause, blocked: CircleDashed, skip: FastForward, run: CornerDownRight }
  const work = plan.steps.some(step => step.kind === 'implement') ? '代码交付'
    : plan.steps.some(step => step.kind === 'check') ? '本机检查' : '只读'
  return <LabeledDisclosure label={<span className="my-item-title flex items-center gap-2">
    <GitBranch size={15} className="text-my-icon-secondary" />试算执行顺序
  </span>} defaultOpen={defaultOpen}>
    <div className="my-item-description mt-2 space-y-2">
      <p className="tabular-nums">{work} · 并行上限 {plan.maxConcurrency} · 重试上限 {plan.maxRetries}</p>
      {conditional && <Field label="假设调查结果"><Select ariaLabel="假设调查结果" value={scenario} onChange={setScenario} options={[
        { value: 'unknown', label: '待调查' }, { value: 'existing-api', label: '已有接口足够' }, { value: 'needs-api', label: '需要补充接口' },
      ]} /></Field>}
      <ol aria-label="执行顺序" aria-live="polite" className="workflow-stages">
        {stages.map((stage, index) => {
          const runnable = stage.filter(entry => entry.status === 'run').length
          return <li key={index}>
            <span className="workflow-level tabular-nums">{index + 1}</span>
            <div className="min-w-0 space-y-1">
              {runnable > 1 && <p>{runnable > plan.maxConcurrency ? '分批执行' : '可并行'}</p>}
              {stage.map(({ step, status }) => {
                const Icon = icons[status]
                const batch = step.flow && step.flow.type !== 'when' ? step.flow : undefined
                return <div key={step.id} className="min-w-0 break-words">
                  <div className="flex flex-wrap items-center gap-x-2">
                    <span className={status === 'run' ? 'my-item-title' : 'text-my-secondary'}>{step.name}</span>
                    <span key={status} className="my-phase-swap">
                      <span className="flex items-center gap-1"><Icon size={13} />{status === 'run' && batch ? '数量待扫描' : statuses[status]}</span>
                    </span>
                    {step.confirmAfter && (status === 'run' || status === 'skip') && <span>需确认</span>}
                  </div>
                  {batch && status === 'run' && <p>{describeFlow(batch)}</p>}
                </div>
              })}
            </div>
          </li>
        })}
      </ol>
    </div>
  </LabeledDisclosure>
}

export function OrderControls<T extends DraftStep>({ steps, index, change }: {
  steps: T[]; index: number; change(next: T[]): void
}): JSX.Element {
  function move(to: number): void {
    const next = [...steps]
    next.splice(to, 0, ...next.splice(index, 1))
    change(next)
  }
  return <>
    <WorkflowAction size="sm" variant="ghost" aria-label={`上移${steps[index].name}`} reason={index === 0 ? '已在首位' : ''}
      onClick={() => move(index - 1)}><ArrowUp size={14} /></WorkflowAction>
    <WorkflowAction size="sm" variant="ghost" aria-label={`下移${steps[index].name}`} reason={index === steps.length - 1 ? '已在末位' : ''}
      onClick={() => move(index + 1)}><ArrowDown size={14} /></WorkflowAction>
  </>
}
