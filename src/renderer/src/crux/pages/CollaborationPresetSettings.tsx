import { useState, type JSX } from 'react'
import { Network } from 'lucide-react'
import type { CruxAgent, CruxCrew } from '@shared/crux'
import { canReadTaskSpace } from '@workspace/collaboration/task-detail/task-access'
import { api, hasIpc } from '../../api'
import { CollaborationWorkbench } from '../../model-collaboration/Workbench'
import { createCollaborationPlan } from '../../model-collaboration/presets'
import { Button } from '../../my/ui'
import type { LocalExecutionSlot } from '../local-execution-slot'
import { useCrux } from '../store'

type Props = { agent: CruxAgent; slot: LocalExecutionSlot } | { crew: CruxCrew }

export function CollaborationPresetSettings(props: Props): JSX.Element | null {
  const snapshot = useCrux(state => state.snapshot)
  const context = useCrux(state => state.workspaceContext)
  const [open, setOpen] = useState(false)
  const entity = 'crew' in props ? props.crew : props.agent
  if (!hasIpc || !Object.hasOwn(api, 'modelCollaboration') || !api.modelCollaboration ||
    !snapshot || !canReadTaskSpace(snapshot, context, entity.spaceId)) return null
  const crew = 'crew' in props ? props.crew : undefined
  const slot = 'slot' in props ? props.slot : undefined
  const roster = crew && [crew.captain, ...crew.members].filter(member => member.kind === 'agent')
  const agents = snapshot.agents.filter(agent => agent.enabled && !agent.archived && agent.spaceId === entity.spaceId &&
    (roster ? roster.some(member => member.id === agent.id) : agent.id === entity.id)).map(({ id, name }) => ({ id, name }))
  const model = slot?.runtimeId && slot.model && slot.model !== 'follow-runtime'
    ? { instanceId: slot.runtimeId, modelId: slot.model } : undefined
  const initialPlan = createCollaborationPlan('relay', model)
  initialPlan.name = `${entity.name}的协作`.slice(0, 100)
  if ('agent' in props) initialPlan.steps[0].agentId = props.agent.id
  const unavailable = entity.archived || !agents.length || snapshot.spaces.find(space => space.id === entity.spaceId)?.archived
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-my-base border border-my-line bg-[var(--my-bg-panel)] p-3">
      <Network size={16} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
      <div className="min-w-32 flex-1">
        <p className="my-item-title">多模型协作</p>
        <p className="my-item-description">{unavailable ? '请先启用空间和岗位 Agent。' : '分工与模型组合仅保存在本机。'}</p>
      </div>
      <Button size="sm" variant="outline" disabled={unavailable} onClick={() => setOpen(true)}>配置组合</Button>
      <CollaborationWorkbench open={open && !unavailable} onClose={() => setOpen(false)}
        cwd="" agents={agents} crewId={crew?.id} initialModel={model} initialPlan={initialPlan} saveOnly />
    </div>
  )
}
