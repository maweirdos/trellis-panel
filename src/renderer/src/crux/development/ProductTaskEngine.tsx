import { useEffect, useRef, type JSX } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { openLocalProviders } from '@/acp/runtime-settings'
import { api } from '@/api'
import { ConversationModelPicker } from '@/conversation-workbench/ConversationModelPicker'
import type { ComposerModel } from '@/conversation-workbench/useComposerSend'
import { unavailableModelReason, useConversationModelCatalog } from '@/conversation-workbench/useConversationModelCatalog'
import { matchCatalogModelForRuntime, resolveCatalogPresetOptions } from '@/crux/agent-chat-bridge'
import { useCollaborationPlatform } from '@/crux/collaboration-platform-store'
import { useLocalExecutionSlot } from '@/crux/local-execution-slot'
import { useTaskDraftField, type TaskDraft } from '@/crux/pages/task-detail/task-drafts'
import { Button } from '@/my/ui'
import { useApp } from '@/store'
import type { CruxAgent } from '@shared/crux'
import { productTaskEngineSchema, type ProductTaskEngine, type ProductTaskView } from '@shared/product-task-entry'

async function executionCatalog(instanceId?: string) {
  if (!api.taskPlanning?.catalog) throw Error('当前客户端无法读取开发模型。')
  const result = await api.taskPlanning.catalog({ purpose: 'execution', instanceId })
  if (result.ok && result.value.purpose !== 'execution') throw Error('引擎未提供开发模型。')
  return result
}

const catalogSource = {
  async list() {
    const result = await executionCatalog()
    return result.ok ? { ok: true as const, drivers: result.value.drivers.filter(driver => driver.taskAccess?.execution) } : result
  },
  async describe(instanceId: string) {
    const result = await executionCatalog(instanceId)
    if (!result.ok) return result
    const { drivers, descriptor } = result.value
    if (!descriptor || !drivers.some(driver => driver.instanceId === instanceId && driver.taskAccess?.execution)) {
      throw Error('原实例未提供可用的开发模型。')
    }
    return { ok: true as const, descriptor }
  },
}

type Route = 'acp' | 'conversation'
type Choice = { route: 'acp'; model: string } | { route: 'conversation'; model: ComposerModel | null }

export function useProductTaskEngine(draft: TaskDraft, agent: CruxAgent | undefined, view: ProductTaskView | undefined,
  enabled: boolean) {
  const defaults = useApp(state => state.settings?.acp?.runtimeDefaults)
  const settingsRevision = useApp(state => state.settingsRevision)
  const configs = useCollaborationPlatform(state => state.runtimeLaunchConfigs)
  const slot = useLocalExecutionSlot(useShallow(state => agent ? state.resolveAgentSlot(agent.id, agent).slot : undefined))
  const [choice, setChoice] = useTaskDraftField<Choice | null>(draft, 'engine', null)
  const original = view?.successor ? view.engine : undefined
  const configuredAcp = defaults?.codex?.modelId
  const boundAcp = slot?.runtimeId === 'codex' && configuredAcp && (slot.model === 'follow-runtime' || slot.model === configuredAcp)
  const route: Route = choice?.route ?? (original ? original.conversation ? 'conversation' : 'acp' : boundAcp ? 'acp' : 'conversation')
  const expectedAcp = choice?.route === 'acp' ? choice.model : original ? view?.codexAcpModel : configuredAcp
  const selectedAcp = route === 'acp' ? expectedAcp : undefined
  const catalog = useConversationModelCatalog('', enabled && route === 'conversation', `${draft.key}:${settingsRevision}`, undefined, catalogSource)
  const instanceId = choice?.route === 'conversation' && choice.model ? choice.model.instanceId : original?.conversation?.instanceId ?? slot?.runtimeId
  const { status, refresh, ensure, instances } = catalog
  useEffect(() => {
    if (enabled && route === 'conversation' && status === 'idle') void refresh()
  }, [enabled, route, status, refresh])
  useEffect(() => {
    if (instanceId && instances.some(item => item.instanceId === instanceId && !item.read)) void ensure(instanceId)
  }, [instanceId, instances, ensure])
  const retained = original?.conversation
  const preferred = retained ? {
    instanceId: retained.instanceId, id: retained.model, displayName: retained.model, options: retained.options,
  } : matchCatalogModelForRuntime(catalog, instanceId, slot?.model ?? 'follow-runtime', configs, instanceId ? defaults?.[instanceId]?.modelId : undefined)
  const model = choice?.route === 'conversation' ? choice.model : preferred
  const driver = instances.find(item => item.instanceId === model?.instanceId)
  const reason = model ? unavailableModelReason(catalog, model) : undefined
  const ready = !reason && driver?.read?.status === 'ready' && !driver.read.refreshing && !driver.read.refreshError &&
    catalog.models.some(item => item.instanceId === model?.instanceId && item.id === model.id)
  const parsed = productTaskEngineSchema.safeParse(route === 'acp'
    ? selectedAcp && selectedAcp === configuredAcp && { agentId: 'codex' }
    : model && ready && { agentId: driver?.driverKind, conversation: { instanceId: model.instanceId, model: model.id, options: model.options } })
  const engine: ProductTaskEngine | undefined = parsed.success ? parsed.data : undefined
  const issue = route === 'acp'
    ? !configuredAcp ? '请先设置 Codex ACP 默认模型并测试连接。' : configuredAcp !== selectedAcp ? '原 Codex ACP 模型已变化，请重新选择。' : ''
    : reason || catalog.error || (status === 'ready' && !instances.length ? '未找到可在此工程开发的引擎。'
      : driver?.read?.status === 'ready' && !driver.read.refreshing && !engine ? '模型配置无法核实，请重新选择。' : '')
  const chooseModel = (next: ComposerModel): void => setChoice({
    route: 'conversation', model: { ...next, options: next.options ?? resolveCatalogPresetOptions(catalog, next, configs) },
  })
  return { route, engine, selectedAcp, configuredAcp, catalog, model, issue, chooseModel, setChoice }
}

export function ProductTaskEnginePicker({ selection, disabled }: {
  selection: ReturnType<typeof useProductTaskEngine>
  disabled: boolean
}): JSX.Element {
  const anchor = useRef<HTMLDivElement>(null)
  const { route, selectedAcp, configuredAcp, catalog, model, issue, chooseModel, setChoice } = selection
  return <div className="min-w-0 space-y-1">
    <div ref={anchor} className="flex min-w-0 flex-wrap items-center gap-2">
      {route === 'acp' ? <>
        <span className="my-item-title break-all">Codex ACP · {selectedAcp ?? '模型待配置'}</span>
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setChoice({ route: 'conversation', model: null })}>选择原生模型</Button>
      </> : <>
        <ConversationModelPicker anchor={anchor} catalog={catalog} value={model} onChange={chooseModel} disabled={disabled}
          onOpenModelSettings={openLocalProviders} />
        {configuredAcp && <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setChoice({ route: 'acp', model: configuredAcp })}>使用 Codex ACP</Button>}
      </>}
    </div>
    {issue && <div role="status" className="flex flex-wrap items-center gap-1 text-my-xs text-my-warning-text">
      {issue}
      {configuredAcp && route === 'acp' && configuredAcp !== selectedAcp &&
        <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setChoice({ route: 'acp', model: configuredAcp })}>改用 {configuredAcp}</Button>}
      <Button size="sm" variant="ghost" onClick={openLocalProviders}>模型设置</Button>
    </div>}
  </div>
}
