import { ArrowDown, ArrowUp, Undo2 } from 'lucide-react'
import { useState, type JSX } from 'react'
import { Field, Select, textareaClass } from '@/crux/ui'
import { Button, Checkbox, LabeledDisclosure } from '@/my/ui'
import { previewWorkflow, suggestWorkflow, workflowChanges, type DraftStep, type WorkflowDraft } from '@shared/workflow/draft'
import { describeFlow, flowIssue, type StepFlowRule } from '@shared/workflow/dynamic'
import { workflowOutputNames as outputLabels, type PortableWorkflowDefinition } from '@shared/workflow/portable-definition'

type Suggestion = { original?: WorkflowDraft; next: WorkflowDraft; includeSteps: boolean; includeLimit: boolean }

export function ExecutionDefinitionPreview({ definition, collaboration }: {
  definition: PortableWorkflowDefinition
  collaboration?: boolean
}): JSX.Element {
  const { nodes, roles } = definition
  const name = (id?: string) => nodes.find(node => node.id === id)?.name ?? id
  return <LabeledDisclosure label={`顺序执行 · ${definition.name} · ${nodes.length} 步`}>
    <div className="my-item-description mt-2 min-w-0 space-y-2 break-words">
      {collaboration && <p>当前任务使用协作分工。顺序定义单独保留，原有回跳与工具不并入协作步骤。</p>}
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

export function WorkflowComposer({ value, change, disabled, validate }: {
  value?: WorkflowDraft
  change(next?: WorkflowDraft): void
  disabled?: boolean
  validate?(next: WorkflowDraft): string
}): JSX.Element {
  const [text, setText] = useState('')
  const [suggestion, setSuggestion] = useState<Suggestion>()
  const [undo, setUndo] = useState<{ original?: WorkflowDraft; applied: WorkflowDraft; description: string }>()
  const proposed = suggestion && proposedDraft(suggestion)
  const canChoose = suggestion?.original && (suggestion.original.maxConcurrency !== suggestion.next.maxConcurrency ||
    suggestion.original.maxRetries !== suggestion.next.maxRetries) &&
    suggestion.next.steps.some((step, index) => step !== suggestion.original?.steps[index])
  const limitLabel = suggestion?.original && suggestion.original.maxRetries !== suggestion.next.maxRetries
    ? suggestion.original.maxConcurrency !== suggestion.next.maxConcurrency ? '调整并发和重试上限' : '调整重试上限'
    : '调整并发数'
  const [error, setError] = useState('')
  const stale = suggestion && (suggestion.original?.steps !== value?.steps ||
    suggestion.original?.maxConcurrency !== value?.maxConcurrency || suggestion.original?.maxRetries !== value?.maxRetries)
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
  return <LabeledDisclosure label={value ? '用一句话调整流程' : '用一句话起草流程'} defaultOpen={!value}>
    <div className="mt-2 min-w-0 space-y-2">
      <textarea className={textareaClass} aria-label="描述流程" value={text} rows={2} maxLength={2000}
        placeholder="分别检查受影响模块，最多同时四个，最后让我确认" disabled={disabled}
        onChange={event => { setText(event.target.value); setError(''); setSuggestion(undefined) }} />
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" disabled={disabled || !text.trim()} onClick={preview}>预览改动</Button>
        {undo && value?.steps === undo.applied.steps && value.maxConcurrency === undo.applied.maxConcurrency &&
          value.maxRetries === undo.applied.maxRetries && <Button variant="ghost" size="sm" disabled={disabled} onClick={() => {
          change(undo.original)
          setText(undo.description)
          setUndo(undefined)
          setSuggestion(undefined)
        }}><Undo2 size={13} />撤销调整</Button>}
      </div>
      {error && <p role="alert" className="text-my-xs text-my-warning-text">{error}</p>}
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
        {stale && <p role="status" className="my-item-description">步骤已修改，请重新预览。</p>}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="soft" disabled={disabled || stale || !suggestion.includeLimit && !suggestion.includeSteps} onClick={() => {
            const issue = validate?.(proposed)
            if (issue) { setError(issue); return }
            setUndo({ original: value, applied: proposed, description: text })
            change(proposed)
            setText('')
            setSuggestion(undefined)
          }}>应用到草稿</Button>
          <Button size="sm" variant="ghost" onClick={() => setSuggestion(undefined)}>取消</Button>
        </div>
      </div>}
    </div>
  </LabeledDisclosure>
}

export function WorkflowDifferences({ previous, next }: { previous?: WorkflowDraft; next: WorkflowDraft }): JSX.Element | null {
  const changes = workflowChanges(previous, next)
  if (!changes.length) return null
  return <ul className="my-item-description space-y-1 break-words" aria-label="流程变更" aria-live="polite">
    {changes.map((change, index) => <li key={index}>{change}</li>)}
  </ul>
}

export function FlowFields({ step, steps, update, disabled }: {
  step: DraftStep; steps: DraftStep[]; update(flow?: StepFlowRule): void; disabled?: boolean
}): JSX.Element | null {
  const flow = step.flow
  const sources = steps.filter(parent => step.dependsOn.includes(parent.id) && !parent.flow &&
    (parent.kind === 'plan' || parent.kind === 'review') && parent.id !== step.id)
  if (!flow && (!sources.length || step.kind === 'check')) return null
  const source = flow?.source ?? sources[0]?.id
  const mode = flow?.type === 'when' ? flow.equals : flow?.type ?? 'fixed'
  const label = step.name || '当前岗位'
  if (disabled) return flow ? <p className="my-item-description">{describeFlow(flow)}</p> : null
  return <div className="flex min-w-0 flex-wrap items-end gap-2">
    <Field label="何时执行">
      <Select ariaLabel={`${label}执行条件`} value={mode} options={[
        { value: 'fixed', label: '前置完成后执行' },
        { value: 'known-api', label: '接口调查有结论后' },
        { value: 'needs-api', label: '需要补充接口时' }, { value: 'existing-api', label: '已有接口足够时' },
        { value: 'each', label: '逐项检查', disabled: step.kind !== 'review' },
        { value: 'proposal', label: '先确认范围，再逐项检查', disabled: step.kind !== 'review' },
      ]} onChange={value => {
        if (value === 'fixed') update()
        else if (value === 'needs-api' || value === 'existing-api' || value === 'known-api') update({ version: 1, type: 'when', equals: value, source })
        else if (value === 'each' || value === 'proposal') update({
          version: 1, source, scope: 'affected', empty: 'skip', limit: 16,
          ...(flow && flow.type !== 'when' && flow), type: value,
        })
      }} />
    </Field>
    {flow && <Field label="依据">
      <Select ariaLabel={`${label}结果来源`} value={flow.source} options={sources.map(item => ({ value: item.id, label: item.name }))}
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
      {flow.exclude?.map(name => <Button key={name} size="sm" variant="outline" onClick={() => {
        const exclude = flow.exclude?.filter(item => item !== name)
        update({ ...flow, exclude: exclude?.length ? exclude : undefined })
      }}>取消排除「{name}」</Button>)}
    </>}
  </div>
}

export function WorkflowPreview({ plan }: { plan: WorkflowDraft }): JSX.Element {
  const [scenario, setScenario] = useState<'unknown' | 'needs-api' | 'existing-api'>('unknown')
  const error = flowIssue(plan.steps)
  if (error) return <p role="alert" className="text-my-xs text-my-warning-text">{error.message}</p>
  const conditional = plan.steps.some(step => step.flow?.type === 'when')
  const stages = previewWorkflow(plan, scenario)
  const statuses = { wait: '待调查', blocked: '等待前置结果', skip: '跳过', run: '' }
  return <LabeledDisclosure label="试算执行顺序">
    <div className="my-item-description mt-2 space-y-2">
      {conditional && <Select ariaLabel="假设调查结果" value={scenario} onChange={setScenario} options={[
        { value: 'unknown', label: '待调查' }, { value: 'existing-api', label: '已有接口足够' }, { value: 'needs-api', label: '需要补充接口' },
      ]} />}
      <p>最多同时 {plan.maxConcurrency} 项，每项最多重试 {plan.maxRetries} 次</p>
      {!plan.steps.some(step => step.kind === 'implement') && <p>本流程只做规划或检查。要交付代码，请添加编码实现岗位。</p>}
      <ol className="space-y-1">{stages.map((stage, index) => <li key={index} className="break-words">
        {index ? '随后' : '先'}{stage.filter(entry => entry.status === 'run').length > plan.maxConcurrency && '按并发上限依次安排'}{stage.map(({ step, status }) => {
          const batch = step.flow && step.flow.type !== 'when' ? `${describeFlow(step.flow)}，数量待扫描` : ''
          return [step.name, statuses[status], batch, step.confirmAfter && '需确认'].filter(Boolean).join(' · ')
        }).join('、')}</li>)}</ol>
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
    <Button size="sm" variant="ghost" aria-label={`上移${steps[index].name}`} disabled={index === 0}
      onClick={() => move(index - 1)}><ArrowUp size={14} /></Button>
    <Button size="sm" variant="ghost" aria-label={`下移${steps[index].name}`} disabled={index === steps.length - 1}
      onClick={() => move(index + 1)}><ArrowDown size={14} /></Button>
  </>
}
