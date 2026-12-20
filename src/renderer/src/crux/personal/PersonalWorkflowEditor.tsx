import type { JSX } from 'react'
import { CollaborationPolicyEditor, collaborationPolicyError } from '@/crux/governance/CollaborationPolicyEditor'
import { WorkflowAction } from '@/crux/governance/WorkflowComposer'
import { useCrux } from '@/crux/store'
import { Field, Select, inputClass, textareaClass } from '@/crux/ui'
import { Button, Checkbox, SummaryDisclosure } from '@/my/ui'
import type { CollaborationPolicy } from '@shared/model-collaboration'
import { workflowRoleIssue } from '@shared/team-collaboration-policy'
import type { GovernancePackage, GovernanceSettings } from '@shared/team-governance'
import { workflowDraftFields, type WorkflowFields } from '@shared/workflow/draft'

export type PersonalDraft = {
  base: GovernancePackage | null
  epoch: string
  commandId: string
  title: string
  text: string
  description?: string
  generated?: WorkflowFields
  settings: GovernanceSettings
}

export function newPersonalDraft(kind: GovernanceSettings['kind'], epoch: string): PersonalDraft {
  const settings: GovernanceSettings = kind === 'rule' ? {
    kind, obligation: 'recommended', priority: 100, conflictKey: '',
    applicability: { modules: [], paths: [], stages: [], taskTypeIds: [] }
  } : {
    kind, preset: 'custom',
    nodes: [{ stage: 'developing', label: '实施', inputs: [], outputs: [], approvalRole: 'none' }],
    execution: {
      contractVersion: 2, definitionId: crypto.randomUUID(), revision: 1, name: '本机实施',
      roles: [{ id: 'developer', instructions: '', requiredCapabilities: [] }],
      nodes: [{ id: 'implement', kind: 'agent', phaseId: 'development', name: '实施', stage: 'implement',
        roleId: 'developer', instruction: '', requiredCapabilities: [], outputs: [] }]
    }
  }
  return { base: null, epoch, commandId: crypto.randomUUID(), title: '', text: '', settings }
}

export function PersonalWorkflowEditor({ draft, change, save, back, spaceId, busy }: {
  draft: PersonalDraft
  change(next: PersonalDraft): void
  save(publish: boolean): void
  back(): void
  spaceId: string
  busy: boolean
}): JSX.Element {
  const snapshot = useCrux(state => state.snapshot)
  const { settings, base } = draft
  const rule = settings.kind === 'rule' ? settings : null
  const workflow = settings.kind === 'workflow-template' ? settings : null
  const policy = workflow?.collaboration
  const issue = collaborationPolicyError(policy) || (policy && snapshot && workflowRoleIssue(policy, spaceId, snapshot))
  const types = snapshot?.taskTypes.filter(type => type.spaceId === spaceId) ?? []
  const patch = (update: Partial<PersonalDraft>): void => change({ ...draft, ...update, commandId: crypto.randomUUID() })
  const updatePolicy = (collaboration?: CollaborationPolicy, description = draft.description): void => {
    if (!workflow) return
    const next = { ...workflow }
    if (!collaboration) {
      delete next.collaboration
      patch({ settings: next, description, ...workflowDraftFields(draft) })
      return
    }
    next.collaboration = collaboration
    if (!next.nodes[0].label.trim()) {
      next.nodes = next.nodes.map((node, index) => index === 0 ? { ...node, label: '实施' } : node)
    }
    patch({ settings: next, description, ...workflowDraftFields(draft, collaboration) })
  }
  const name = rule ? '规则' : '流程'
  const saveIssue = issue || (!draft.title.trim() ? `请填写${name}名称` : !draft.text.trim() ? `请填写${rule ? '规则正文' : '执行说明'}`
    : workflow && !policy && !workflow.nodes[0].label.trim() ? '请填写步骤名称' : '')
  return <fieldset disabled={busy} className="min-w-0 space-y-4 border-0">
    {workflow && <CollaborationPolicyEditor policy={policy} spaceId={spaceId} change={updatePolicy}
      prompt={{ text: draft.description ?? '', change: description => change({ ...draft, description }) }} />}
    <Field label={`${name}名称`}>
      <input className={inputClass} aria-label={`${name}名称`} value={draft.title} maxLength={300} onChange={event => patch({ title: event.target.value })} />
    </Field>
    <Field label={rule ? '规则正文' : '执行说明'}>
      <textarea className={textareaClass} aria-label={rule ? '规则正文' : '执行说明'} rows={rule ? 6 : 3} value={draft.text} maxLength={4000} onChange={event => patch({ text: event.target.value })} />
    </Field>
    {rule && <>
      <label className="flex items-center gap-2 text-my-sm text-my-secondary">
        <Checkbox checked={rule.obligation === 'required'} ariaLabel="匹配时必须采用" onChange={checked =>
          patch({ settings: { ...rule, obligation: checked ? 'required' : 'recommended' } })} />
        匹配时必须采用
      </label>
      <Field label="适用任务">
        <Select value={rule.applicability.taskTypeIds[0] ?? ''} options={[
          { value: '', label: '所有类型' }, ...types.map(type => ({ value: type.id, label: type.name }))
        ]} onChange={id => patch({ settings: { ...rule, applicability: { ...rule.applicability, taskTypeIds: id ? [id] : [] } } })} />
      </Field>
      <SummaryDisclosure summary="推荐条件与冲突">
        <div className="space-y-3 pt-2">
          <Field label="任务关键词（逗号分隔）">
            <input className={inputClass} value={rule.applicability.actions?.join('，') ?? ''} onChange={event =>
              patch({ settings: { ...rule, applicability: { ...rule.applicability, actions: event.target.value.split(/[,，]/) } } })} />
          </Field>
          <Field label="冲突项">
            <input className={inputClass} value={rule.conflictKey} maxLength={100} onChange={event =>
              patch({ settings: { ...rule, conflictKey: event.target.value } })} />
          </Field>
          <Field label="优先级">
            <input type="number" className={inputClass} min={0} max={1000} value={rule.priority} onChange={event =>
              patch({ settings: { ...rule, priority: Number(event.target.value) } })} />
          </Field>
        </div>
      </SummaryDisclosure>
    </>}
    {workflow && !policy && <Field label="步骤名称">
      <input className={inputClass} maxLength={100} value={workflow.nodes[0].label} onChange={event => {
        const label = event.target.value
        patch({ settings: { ...workflow, nodes: workflow.nodes.map((node, index) => index === 0 ? { ...node, label } : node) } })
      }} />
    </Field>}
    <div className="flex flex-wrap items-center gap-2">
      <WorkflowAction size="sm" variant="primary" disabled={busy} reason={saveIssue} onClick={() => save(true)}>保存并启用</WorkflowAction>
      <WorkflowAction size="sm" variant="outline" disabled={busy} reason={saveIssue} onClick={() => save(false)}>保存草稿</WorkflowAction>
      <Button size="sm" variant="ghost" onClick={back}>返回</Button>
      {base && <span className="my-item-description">基于 v{base.draft.number}</span>}
    </div>
  </fieldset>
}
