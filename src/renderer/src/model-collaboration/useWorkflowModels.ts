import { useEffect } from 'react'
import type { CollaborationPlan, CollaborationPolicy } from '@shared/model-collaboration'
import type { ConversationModelCatalog } from '../conversation-workbench/useConversationModelCatalog'
import { matchCatalogModelForRuntime } from '../crux/agent-chat-bridge'
import { useCollaborationPlatform } from '../crux/collaboration-platform-store'
import { resolveRuntimeInstanceId, useLocalExecutionSlot } from '../crux/local-execution-slot'
import { useCrux } from '../crux/store'
import { useApp } from '../store'
import { modelIssue } from './workbench-model'

/** Resolve only the user's own bound native runtime. External model selection stays explicit. */
export function useWorkflowModels(
  enabled: boolean, plan: CollaborationPlan, policy: CollaborationPolicy | undefined,
  catalog: ConversationModelCatalog, team: boolean, change: (next: CollaborationPlan) => void,
  resolved?: (next: CollaborationPlan) => void,
): void {
  const slots = useLocalExecutionSlot()
  const agents = useCrux(state => state.snapshot?.agents)
  const configs = useCollaborationPlatform(state => state.runtimeLaunchConfigs)
  const defaults = useApp(state => state.settings?.acp?.runtimeDefaults)
  useEffect(() => {
    if (!enabled || !policy) return
    if (catalog.status === 'failed') { resolved?.(plan); return }
    if (catalog.status !== 'ready') return
    const pending = new Set<string>()
    const steps = plan.steps.map(step => {
      if (step.kind === 'check' || step.target || plan.crewId && !step.agentId) return step
      const agent = agents?.find(item => item.id === step.agentId && item.enabled && !item.archived)
      if (step.agentId && !agent) return step
      const slot = agent ? slots.resolveAgentSlot(agent.id, agent).slot : slots.defaultSlot
      const instanceId = resolveRuntimeInstanceId(slot.runtimeKind, slot.runtimeId)
      const instance = catalog.instances.find(entry => entry.instanceId === instanceId)
      if (!instance || !instanceId || instance.driverKind === 'api') return step
      if (!instance.read || instance.read.status === 'loading' ||
        instance.read.status === 'ready' && instance.read.refreshing) { pending.add(instanceId); return step }
      const preferred = policy.steps.find(item => item.id === step.id)
      const model = matchCatalogModelForRuntime(catalog, instanceId, preferred?.modelId ?? slot.model, configs, defaults?.[instanceId]?.modelId)
      if (!model) return step
      const source = catalog.models.find(entry => entry.id === model.id && entry.instanceId === instanceId)
      const options = preferred?.modelId && policy.mode === 'locked' ? preferred.options : preferred?.options ?? model.options
      const target = { instanceId, modelId: model.id, providerId: source?.providerId, options: options?.map(({ id, value }) => ({ id, value })) }
      return modelIssue(catalog, plan.steps, step, team, target) ? step : { ...step, target }
    })
    for (const instanceId of pending) {
      if (!catalog.instances.find(entry => entry.instanceId === instanceId)?.read) void catalog.ensure(instanceId)
    }
    if (steps.some((step, index) => step !== plan.steps[index])) change({ ...plan, steps })
    else if (!pending.size) resolved?.(plan)
  }, [enabled, plan, policy, catalog, team, slots, agents, configs, defaults, change, resolved])
}
