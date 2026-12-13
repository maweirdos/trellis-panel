import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { ChevronDown, RefreshCw, Settings2 } from 'lucide-react'
import { cleanModelDisplayName } from '@shared/model-selection'
import type { AcpAgentStatus } from '../../../shared/types'
import { api, hasIpc } from '../api'
import { runtimeIssue, runtimeSettingsState, useRuntimeSettingsCatalog } from '../acp/runtime-settings'
import {
  ensureRuntimeInventoryLoaded,
  getRuntimeInventorySnapshot,
  publishRuntimeInventorySnapshot,
  subscribeRuntimeInventory
} from '../acp/useRuntimeInventoryRefresh'
import { ToolBrandIcon } from '../components/ToolBrandIcon'
import { Button, Dropdown, DropdownDivider, DropdownHeader, DropdownItem } from '../my/ui'
import { useApp } from '../store'
import { useInteractionActive } from '../utils/interaction-scope'
import { matchCatalogModelForRuntime } from './agent-chat-bridge'
import { resolveRuntimeDisplayName, toCruxRuntimeKind, type LocalExecutionSlot } from './local-execution-slot'
import { useCrux } from './store'

type AgentSelection = Pick<LocalExecutionSlot, 'runtimeKind' | 'runtimeId' | 'model' | 'workingDirectory'>
type RuntimeSelection = Pick<AgentSelection, 'runtimeKind' | 'model'> & { runtimeId: string }

export const hasAgentRuntimeCatalog = hasIpc && Object.hasOwn(api, 'conversationDrivers') && Object.hasOwn(api, 'conversationWorkRoot')

export function useAgentRuntimeSelection(open: boolean, slot: AgentSelection, detectedRuntimes: readonly AcpAgentStatus[]) {
  const active = useInteractionActive()
  const workspace = useCrux(state => state.workspaceContext)
  const project = useApp(state => state.snapshot?.meta.root)
  const defaultId = useApp(state => slot.runtimeId ? state.settings?.acp?.runtimeDefaults?.[slot.runtimeId]?.modelId : undefined)
  const inventory = useSyncExternalStore(subscribeRuntimeInventory, getRuntimeInventorySnapshot)
  const agents = inventory.length ? inventory : detectedRuntimes
  const enabled = active && open && hasAgentRuntimeCatalog && workspace.state !== 'access-revoked'
  const projectRoot = slot.workingDirectory === 'repo' ? project : undefined
  const [revision, setRevision] = useState(0)
  const generation = useApp(state => state.snapshot?.projectGeneration)
  const owner = useMemo(() => ({ enabled, projectRoot, revision }), [
    enabled, projectRoot, revision, generation, workspace.key, workspace.actorId, workspace.instanceId, workspace.epoch, workspace.authorizationRevision
  ])
  const currentOwner = useRef(owner)
  currentOwner.current = owner
  const [work, setWork] = useState<{ owner: typeof owner; root?: string; error?: string }>()
  const [scan, setScan] = useState<{ owner: typeof owner; pending: boolean; error?: string }>()
  const scanning = scan?.owner === owner && scan.pending

  useEffect(() => {
    if (!enabled) return
    void ensureRuntimeInventoryLoaded()
    if (projectRoot) return
    let current = true
    void api.conversationWorkRoot().then(result => {
      if (current) setWork(result.ok ? { owner, root: result.root } : { owner, error: result.error })
    }).catch(() => {
      if (current) setWork({ owner, error: '无法读取本机对话目录' })
    })
    return () => { current = false }
  }, [enabled, projectRoot, owner])

  const root = projectRoot || (work?.owner === owner && work.root) || ''
  const catalog = useRuntimeSettingsCatalog(root, enabled, agents, 'runtime-panel')
  const options = agents.filter(agent => agent.launchKind !== 'custom').map(agent => {
    const state = runtimeSettingsState(agent, catalog)
    const blocked = !state.canRead || agent.health === 'auth_required' ||
      (!state.native && (agent.health === 'incompatible' || agent.health === 'launch_error' || agent.health === 'directory_unavailable'))
    return { ...state, blocked, reason: agent.health === 'auth_required' ? runtimeIssue(state.id, '需要登录')
      : blocked && state.canRead ? state.detection : state.status }
  })
  const selected = options.find(option => option.id === slot.runtimeId)
  const readableId = selected && !selected.blocked ? selected.id : undefined
  useEffect(() => {
    if (readableId) void catalog.ensure(readableId)
  }, [readableId, catalog.ensure])

  const refresh = async (): Promise<void> => {
    if (!enabled || scanning) return
    if (!root) {
      setRevision(value => value + 1)
      return
    }
    void catalog.refresh(true)
    const previous = getRuntimeInventorySnapshot()
    setScan({ owner, pending: true })
    try {
      const result = await api.acpRuntimeRefresh()
      if (currentOwner.current !== owner) return
      if (!result.ok || !result.agents) throw new Error(result.error || '重新检测引擎失败')
      if (previous === getRuntimeInventorySnapshot()) publishRuntimeInventorySnapshot(result.agents)
      setScan({ owner, pending: false })
    } catch (error) {
      if (currentOwner.current === owner) setScan({ owner, pending: false, error: error instanceof Error ? error.message : '重新检测引擎失败' })
    }
  }

  const models = catalog.models.filter(model => model.instanceId === readableId)
  const follow = matchCatalogModelForRuntime(catalog, readableId, 'follow-runtime', undefined, defaultId)
  const match = slot.model === 'follow-runtime' ? follow : matchCatalogModelForRuntime(catalog, readableId, slot.model)
  const loading = scanning || catalog.status === 'loading' || selected?.loading || selected?.refreshing
  const error = (scan?.owner === owner && scan.error) || (work?.owner === owner && work.error) || catalog.error
  const message = !hasAgentRuntimeCatalog ? '请在桌面端选择本机引擎'
    : error || (!slot.runtimeId ? '请选择本机引擎'
      : !root || loading ? '正在读取…'
      : !selected ? '未检测到原引擎，请重新检测或另选引擎'
      : selected.blocked ? selected.reason
      : selected.error ? runtimeIssue(selected.id, selected.error)
      : !models.length ? selected.status
      : !match ? slot.model !== 'follow-runtime' ? '原模型不在当前目录中，请重新选择'
        : defaultId ? '设置中的默认模型不可用，请选择模型' : '引擎未指定默认模型，请选择模型'
      : '')
  return { slot, options, selected, models, follow, match, message, loading, scanning, refresh, catalog, readableId, retryInventory: Boolean(error) }
}

export function RuntimePicker({
  selection, machineName, onChange, onOpenMore, disabled = false, templateName
}: {
  selection: ReturnType<typeof useAgentRuntimeSelection>
  machineName: string
  onChange: (next: RuntimeSelection) => void
  onOpenMore?: () => void
  disabled?: boolean
  templateName?: string
}): JSX.Element {
  const { slot, options, selected, models, follow, match, message, loading, scanning, refresh, catalog, readableId } = selection
  if (!hasAgentRuntimeCatalog) return <span className="my-item-description">{message}</span>
  const name = selected?.name || templateName || resolveRuntimeDisplayName(slot)
  const modelName = (model: { displayName: string; id: string }): string =>
    cleanModelDisplayName(model.displayName, slot.runtimeId) || model.id
  const following = slot.model === 'follow-runtime'
  const label = following ? '跟随引擎默认' : match ? modelName(match) : slot.model
  const retryModels = readableId && !selection.retryInventory
  const refreshModels = (): void => {
    if (readableId && !loading) void catalog.ensure(readableId, true)
  }
  const selectModel = (model: string): void => {
    if (readableId && !loading) onChange({ runtimeId: readableId, runtimeKind: toCruxRuntimeKind(readableId), model })
  }
  const choices = models.map(model => ({ model, label: modelName(model), source: model.providerId || model.group }))
  const sources = new Map<string, Set<string | undefined>>()
  const collisions = new Set<string>()
  for (const choice of choices) {
    const providers = sources.get(choice.label) ?? new Set<string | undefined>()
    if (providers.has(choice.source)) collisions.add(choice.label)
    providers.add(choice.source)
    sources.set(choice.label, providers)
  }
  const sourceLabel = (choice: typeof choices[number]): string =>
    collisions.has(choice.label) || !choice.source ? choice.model.id : choice.source
  const current = choices.find(choice => choice.model.id === match?.id)
  const duplicateModel = current && (collisions.has(current.label) || (sources.get(current.label)?.size ?? 0) > 1)
  const duplicateEngine = selected && options.some(other => other.id !== selected.id && other.name === selected.name)
  const detail = [duplicateEngine && selected.id, selected?.source, following && current?.label, duplicateModel && sourceLabel(current)]
    .filter(Boolean).join(' · ')
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="collab-form-grid-2">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="my-item-title">本机引擎</span>
          <Dropdown width={320} disabled={disabled} trigger={({ toggle, open }) => (
            <button type="button" disabled={disabled} aria-label={`本机引擎，${name}`} aria-expanded={open} onClick={toggle}
              className="collab-runtime-trigger w-full">
              <ToolBrandIcon brand={slot.runtimeId ?? 'unknown'} size={15} />
              <span className="min-w-0 flex-1 truncate">{name}</span>
              <ChevronDown size={13} className="shrink-0 text-my-tertiary" />
            </button>
          )}>
            {close => (
              <>
                <DropdownHeader>{machineName}</DropdownHeader>
                {options.map(option => (
                  <DropdownItem key={option.id} selected={slot.runtimeId === option.id} disabled={option.blocked}
                    icon={<ToolBrandIcon brand={option.id} size={15} />}
                    description={[options.some(other => other.id !== option.id && other.name === option.name) && option.id,
                      option.blocked ? option.reason : option.source].filter(Boolean).join(' · ')}
                    onClick={() => {
                      close()
                      if (slot.runtimeId !== option.id) {
                        onChange({ runtimeId: option.id, runtimeKind: toCruxRuntimeKind(option.id), model: 'follow-runtime' })
                      }
                      if (!option.descriptor || option.error) void catalog.ensure(option.id, 'local')
                    }}>
                    {option.name}
                  </DropdownItem>
                ))}
                <DropdownDivider />
                <DropdownItem icon={<RefreshCw size={14} />} disabled={scanning || !hasIpc} onClick={() => void refresh()}>
                  {scanning ? '正在检测…' : '重新检测引擎'}
                </DropdownItem>
                {onOpenMore && <DropdownItem icon={<Settings2 size={14} />} onClick={() => { close(); onOpenMore() }}>
                  引擎设置
                </DropdownItem>}
              </>
            )}
          </Dropdown>
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="my-item-title">默认模型</span>
          <Dropdown width={340} align="right" disabled={disabled || !readableId} trigger={({ toggle, open }) => (
            <button type="button" disabled={disabled || !readableId} aria-label={`默认模型，${label}`} aria-expanded={open}
              className="collab-runtime-trigger w-full disabled:opacity-60" onClick={toggle}>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <ChevronDown size={13} className="shrink-0 text-my-tertiary" />
            </button>
          )}>
            {close => (
              <>
                <DropdownHeader>{name}</DropdownHeader>
                <DropdownItem selected={following} disabled={!follow || loading} description={follow && modelName(follow)}
                  onClick={() => { close(); selectModel('follow-runtime') }}>
                  跟随引擎默认
                </DropdownItem>
                {choices.map(choice => (
                  <DropdownItem key={choice.model.id} selected={slot.model === choice.model.id} disabled={loading}
                    description={sourceLabel(choice)}
                    onClick={() => { close(); selectModel(choice.model.id) }}>
                    {choice.label}
                  </DropdownItem>
                ))}
                <DropdownDivider />
                <DropdownItem icon={<RefreshCw size={14} />} disabled={loading} onClick={refreshModels}>
                  {loading ? '正在读取…' : models.length ? '刷新模型' : '读取模型'}
                </DropdownItem>
              </>
            )}
          </Dropdown>
        </div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span role="status" className="my-item-description min-w-0 flex-1 break-words">
          {message || (selected?.refreshError ? `刷新失败，保留上次的模型列表。${runtimeIssue(selected.id, selected.refreshError)}`
            : detail)}
        </span>
        {(message || selected?.refreshError) && !loading && <Button size="sm" variant="ghost" disabled={disabled}
          onClick={() => retryModels ? refreshModels() : void refresh()}>
          {retryModels ? '读取模型' : '重新检测'}
        </Button>}
      </div>
    </div>
  )
}
