import type { JSX } from 'react'
import { isCollaborationApi } from '@shared/collaboration-file-scope'
import {
  collaborationDocumentNames, collaborationMaterialScope, requiresApprovedPlan, type CollaborationMaterial,
} from '@shared/collaboration-materials'
import type { CruxTaskStage } from '@shared/crux'
import type { CollaborationPlan } from '@shared/model-collaboration'
import type { TaskInputBundle } from '@shared/team-task-inputs'
import type { ConversationModelCatalog } from '../conversation-workbench/useConversationModelCatalog'
import { Checkbox, LabeledDisclosure } from '../my/ui'

type ScopeProps = {
  plan: CollaborationPlan
  bundle: TaskInputBundle | null
  stage?: CruxTaskStage
  approvalId?: string | null
  catalog?: Pick<ConversationModelCatalog, 'instances'>
  agents?: readonly { id: string; name: string }[]
  disabled?: boolean
  onChange(plan: CollaborationPlan): void
}

function materialLabel(reference: CollaborationMaterial): string {
  const kind = 'documentId' in reference
    ? collaborationDocumentNames[reference.kind]
    : reference.settings.kind === 'rule' ? '规则' : '流程'
  const version = 'number' in reference ? ` · v${reference.number}` : ''
  return `${kind} · ${reference.title}${version} · ${reference.bodyDigest.slice(0, 10)}`
}

export function CollaborationMaterialScope({
  plan, bundle, stage, approvalId, catalog, agents, disabled, onChange,
}: ScopeProps): JSX.Element | null {
  const steps = plan.steps.filter(step => step.kind !== 'check')
  if (!steps.length) return null
  return <section className="min-w-0 space-y-2" aria-label="各岗位发送范围">
    <p className="my-item-description">每步包含目标、任务正文、验收项和岗位说明，另附已有反馈、交接信息和本步补充。相同正文只发送一份。取消可选项后，任务正文和必需项中的相同内容仍会发送。</p>
    {steps.map(step => {
      const { choices, includeApproval, issue } = collaborationMaterialScope(bundle, stage, step)
      const mandatory = choices.filter(choice => choice.required)
      const optional = choices.filter(choice => !choice.required)
      const requiredDigests = new Set(mandatory.map(choice => choice.reference.bodyDigest))
      const implementation = choices.find(({ reference }) => 'kind' in reference && reference.kind === 'implement')
      const showApproval = includeApproval && (requiresApprovedPlan(stage, step) || approvalId)
      const optionalCount = optional.length ? ` · 可选 ${optional.filter(choice => choice.selected).length} / ${optional.length} 项` : ''
      const { target } = step
      const api = isCollaborationApi(target?.instanceId)
      const instance = catalog?.instances.find(item => item.instanceId === target?.instanceId)
      const recipient = target ? [instance?.displayName ?? target.instanceId, target.providerId, target.modelId]
        .filter((value, index, items) => value && items.indexOf(value) === index).join(' · ') : '待选模型'
      const agent = agents?.find(item => item.id === step.agentId)
      const scope = [
        step.agentId && `${agent?.name ?? step.agentId} 的指令和技能正文`,
        plan.crewId && '小队指令',
        step.dependsOn.length && '前置结果和文件名',
        step.flow && step.flow.type !== 'when' && `每项单独发送，最多 ${step.flow.limit} 项`,
      ].filter(Boolean).join('、')
      function toggle(versionId: string, checked: boolean): void {
        if (disabled) return
        const optionalMaterialVersionIds = optional.filter(choice =>
          choice.reference.versionId === versionId ? checked : choice.selected).map(choice => choice.reference.versionId)
        onChange({ ...plan, steps: plan.steps.map(item => item.id === step.id ? { ...item, optionalMaterialVersionIds } : item) })
      }
      return <div key={step.id} className="min-w-0 space-y-1 break-words border-t border-my-line pt-2">
        <p className="my-item-title break-all" title={target?.instanceId}>{step.name} · {api && '外发至 '}{recipient}</p>
        {scope && <p className="my-item-description">{scope}</p>}
        {showApproval && <p className="my-item-description">
          {implementation && !implementation.required ? '随所选实施计划发送批准记录' : '必需 · 已批准方案'}
          {implementation?.required && '（与实施计划共用正文）'}
        </p>}
        {api && step.kind === 'implement' && <p className="my-item-description break-all">
          {step.apiFiles?.length ? `发送已有文件正文 · ${step.apiFiles.join('、')}` : '待指定发送的工程文件'}
        </p>}
        {issue && <p role="alert" className="text-my-xs text-my-warning-text">{issue}</p>}
        {!!choices.length && <LabeledDisclosure key={String(api)} defaultOpen={api}
          label={`本步材料 · 必需 ${mandatory.length} 项${optionalCount}`}>
          <ul className="mt-2 space-y-1.5">
            {choices.map(({ reference, required, selected }) => {
              const label = materialLabel(reference)
              return <li className="my-item-description break-all" key={reference.versionId}>
                {required ? `必需 · ${label}` : <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox checked={selected} disabled={disabled} ariaLabel={`${step.name} · ${label}`}
                    onChange={checked => toggle(reference.versionId, checked)} />
                  <span>{label}{requiredDigests.has(reference.bodyDigest) && '（与必需项正文相同）'}</span>
                </label>}
              </li>
            })}
          </ul>
        </LabeledDisclosure>}
      </div>
    })}
  </section>
}
