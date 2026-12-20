import { Plus, X } from 'lucide-react'
import { useContext, useRef, type JSX } from 'react'
import { textareaClass } from '@/crux/ui'
import { Button, SummaryDisclosure } from '@/my/ui'
import type { GovernanceVersion } from '@shared/team-governance'
import { requiresPlanReviewOnSwitch, requiresWorkflowCodeDelivery, type TaskInputBundle, type TaskInputRead } from '@shared/team-task-inputs'
import { TASK_MATERIAL_LABELS } from '@workspace/collaboration/task-materials/material-presentation'
import { TaskDocumentScope } from './task-document-scope'
import { taskBriefChanged } from './task-document-suggestions'

export function TaskCriteriaEditor({ criteria, disabled, limit, suggested, onChange }: {
  criteria: string[]; disabled: boolean; limit: number; suggested: boolean; onChange(values: string[]): void
}): JSX.Element {
  const items = criteria.length ? criteria : ['']
  const documents = useContext(TaskDocumentScope)
  const suggestions = [...new Set(documents?.confirmed.map(note => note.body.trim()))]
    .filter(text => !items.some(item => item.trim() === text))
  const available = items.findIndex(item => !item.trim())
  const group = useRef<HTMLFieldSetElement>(null)
  const update = (values: string[], index: number): void => {
    onChange(values)
    requestAnimationFrame(() => group.current?.querySelectorAll('textarea')[index]?.focus())
  }
  return <fieldset ref={group} className="min-w-0 space-y-2" disabled={disabled}>
    <legend className="text-my-sm font-medium text-my-primary">验收项
      {suggested && <span className="ml-2 text-my-xs font-normal text-my-secondary">建议 · 待确认</span>}
    </legend>
    {items.map((item, index) => <div key={index} className="flex min-w-0 items-start gap-2">
      <textarea rows={2} className={`${textareaClass} flex-1`} aria-label={`验收项 ${index + 1}`} value={item}
        required aria-invalid={!item.trim() || item.length > limit || items.some((value, i) => i < index && value.trim() === item.trim())}
        placeholder="预期结果" maxLength={limit}
        onChange={event => onChange(items.map((value, i) => i === index ? event.target.value : value))} />
      {items.length > 1 && <Button size="sm" variant="ghost" aria-label={`移除验收项 ${index + 1}`}
        onClick={() => update(items.filter((_, i) => i !== index), Math.min(index, items.length - 2))}><X size={14} /></Button>}
    </div>)}
    <Button size="sm" variant="ghost" disabled={items.length >= 100} onClick={() => update([...items, ''], items.length)}>
      <Plus size={14} />添加验收项
    </Button>
    {suggestions.length > 0 && <div className="space-y-2">
      <p className="my-item-description">已确认补充</p>
      {suggestions.map(text => <div key={text} className="flex flex-wrap items-start gap-2">
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-my-sm text-my-secondary">{text}</p>
        {text.length > limit ? <span className="my-item-description">超过 {limit} 字，请拆成多项。</span> :
          <Button size="sm" variant="outline" disabled={available < 0 && items.length >= 100}
            onClick={() => update(available < 0 ? [...items, text] : items.map((value, i) => i === available ? text : value), available < 0 ? items.length : available)}>
            加入验收项
          </Button>}
      </div>)}
    </div>}
  </fieldset>
}

function versionChange(selected: GovernanceVersion, prior?: GovernanceVersion | null): string {
  const label = `${selected.title} · v${selected.number}`
  if (!prior || prior.versionId === selected.versionId) return label
  return `${prior.title} · v${prior.number} → ${label}`
}

export function TaskAdoptionReview({ inputs, criteria, documents, rules, template, impact }: {
  inputs: TaskInputRead; criteria: string[]; documents: TaskInputBundle['documents']; rules: GovernanceVersion[]
  template?: GovernanceVersion; impact?: { baseline: boolean; plan: boolean }
}): JSX.Element {
  const { current, adoption } = inputs
  const previous = current?.requirement?.brief ?? inputs.legacySummary
  const original = previous?.acceptanceCriteria ?? adoption?.brief.acceptanceCriteria ?? []
  const removed = original.filter(item => !criteria.includes(item))
  const droppedDocuments = current?.documents.filter(item => !documents.some(doc => item.documentId === doc.documentId)) ?? []
  const droppedRules = current?.rules.filter(item => !rules.some(rule => item.packageId === rule.packageId)) ?? []
  const description = adoption?.brief.description
  const reviewPlan = adoption?.fence.stage === 'developing' && adoption.approvedPlan && requiresPlanReviewOnSwitch(current?.template, template)
  const resetPlan = reviewPlan || impact?.plan || taskBriefChanged(inputs)
  return <div className="min-w-0 space-y-2 break-words text-my-xs text-my-secondary">
    {adoption && <>
      <p className="my-item-title">{adoption.brief.title}</p>
      {previous && previous.title !== adoption.brief.title && <p>此前的任务标题 · {previous.title}</p>}
      {previous && previous.description !== description && <SummaryDisclosure summary="此前的任务描述">
        <p className="whitespace-pre-wrap">{previous.description}</p>
      </SummaryDisclosure>}
      {description && <p className="whitespace-pre-wrap">{description}</p>}
      <ul className="space-y-1">
        {removed.map((text, i) => <li key={i}>移除 · <del>{text}</del></li>)}
        {criteria.map((text, i) => <li key={i} className="whitespace-pre-wrap">{original.includes(text) ? '验收' : '新增验收'} · {text}</li>)}
      </ul>
      {adoption.brief.sources.map(source => <p key={source.id}>共享附件 · {source.files.map(file => file.name).join('、')}</p>)}
    </>}
    <ul className="space-y-1">
      {documents.map(doc => {
        const prior = current?.documents.find(item => item.documentId === doc.documentId)
        return <li key={doc.documentId}>{TASK_MATERIAL_LABELS[doc.kind]} · {doc.title} · {prior && prior.versionId !== doc.versionId && `${prior.bodyDigest.slice(0, 10)} → `}{doc.bodyDigest.slice(0, 10)}</li>
      })}
      {rules.map(rule => <li key={rule.packageId}>{versionChange(rule, current?.rules.find(item => item.packageId === rule.packageId))}</li>)}
      {template && <li>流程 · {versionChange(template, current?.template)}</li>}
      {[...droppedDocuments, ...droppedRules].map(item => <li key={item.versionId}>移除 · {item.title}</li>)}
      {current?.template && !template && <li>移除流程 · {current.template.title} · v{current.template.number}</li>}
    </ul>
    {(adoption?.fence.stage === null || adoption?.fence.stage === 'accepted') && requiresWorkflowCodeDelivery({ template: template ?? null }) &&
      <p>完成条件 · 代码交付、测试通过、验收通过</p>}
    {impact?.baseline && (current || adoption?.fence.baselineId) && <p>变更的验收项需要重新检查。</p>}
    {resetPlan && adoption?.approvedPlan && <p className="text-my-warning-text">
      {reviewPlan ? '新流程调整了材料或审批要求，任务将回到技术规划，请重新确认实施方案。' : '实施方案需要重新确认。'}
    </p>}
    {resetPlan && adoption?.currentDelivery && <p className="text-my-warning-text">原交付转为历史记录，需要重新交付。</p>}
    {resetPlan && adoption?.passedTest && <p className="text-my-warning-text">原测试通过记录失效，需要复测。</p>}
    {adoption?.fence.activeExecutionId && <p className="text-my-warning-text">正在进行的执行将失去提交权限。请在原任务核对执行状态和已修改的文件。</p>}
  </div>
}
