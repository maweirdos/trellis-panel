import { create } from 'zustand'
import type { CruxAgent, CruxRuntimeKind, CruxSnapshot } from '@shared/crux'
import {
  CONVERSATION_AGENT_WIRE_PREFIX_HEADER,
  CONVERSATION_AGENT_WIRE_USER_MARKER,
} from '../../../shared/conversation/agent-binding'
import { useApp } from '../store'
import { useMy } from '../my/store'
import { useLocalExecutionSlot } from './local-execution-slot'
import { useCrux, type CruxModule } from './store'
import type { ComposerModel } from '../conversation-workbench/useComposerSend'
import { turnOptionsForModel, type ConversationModelCatalog } from '../conversation-workbench/useConversationModelCatalog'
import type { RuntimeLaunchConfig } from './collaboration-platform-store'

export interface ConversationAgentContext {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly spaceId: string
  readonly spaceName: string
  readonly spaceKey: string
  readonly instructions: string
  readonly skills: ReadonlyArray<{ id: string; name: string; content: string }>
  readonly repositories: ReadonlyArray<{ name: string; url?: string }>
  readonly runtimeKind: CruxRuntimeKind
  readonly preferredModel: string
  readonly approvalPolicy: string
  readonly workingDirectory: 'repo' | 'temp'
}

export interface FocusedConversationTarget {
  readonly threadId: string
  readonly cwd: string
  readonly source: 'work' | 'code'
  readonly agentId?: string
  readonly sessionId?: string
  readonly title?: string
}

interface AgentChatBridgeState {
  selectedAgentId: string | null
  focusedThread: FocusedConversationTarget | null
  startNonce: number
  returnModule: CruxModule
  inspectAgentId: string | null
  selectAgent: (agentId: string | null) => void
  setInspectAgentId: (agentId: string | null) => void
  openFocusedThread: (target: FocusedConversationTarget) => void
  clearFocusedThread: () => void
  startAgentChat: (agentId: string | null, sharedFallback?: { runtimeKind?: CruxRuntimeKind; workingDirectory?: 'repo' | 'temp' }) => void
  selectAgentForCompanion: (
    agentId: string | null,
    sharedFallback?: { runtimeKind?: CruxRuntimeKind; workingDirectory?: 'repo' | 'temp' },
    options?: { freshThread?: boolean }
  ) => void
}

export const useAgentChatBridge = create<AgentChatBridgeState>()((set) => ({
  selectedAgentId: null,
  focusedThread: null,
  startNonce: 0,
  returnModule: 'all-agents',
  inspectAgentId: null,
  selectAgent: (selectedAgentId) => set({ selectedAgentId, focusedThread: null }),
  setInspectAgentId: (inspectAgentId) => set({ inspectAgentId }),
  openFocusedThread: (target) => {
    const crux = useCrux.getState()
    const currentModule = crux.module
    set((state) => ({
      selectedAgentId: target.agentId ?? null,
      focusedThread: target,
      returnModule: currentModule !== 'chat' ? currentModule : state.returnModule,
    }))
    if (useApp.getState().page !== 'crux') {
      useApp.getState().setPage('crux')
    }
    crux.setModule('chat')
  },
  clearFocusedThread: () => set({ focusedThread: null }),
  selectAgentForCompanion: (agentId, sharedFallback, options) => {
    if (agentId) {
      const { slot } = useLocalExecutionSlot.getState().resolveAgentSlot(agentId, sharedFallback)
      const hasProject = Boolean(useApp.getState().snapshot?.meta.root)
      if (slot.workingDirectory === 'repo' && hasProject) {
        useMy.getState().setChatWorkdirMode('directory')
      } else if (slot.workingDirectory === 'temp') {
        useMy.getState().setChatWorkdirMode('default')
      }
    }
    set((state) => ({
      selectedAgentId: agentId,
      focusedThread: null,
      startNonce: options?.freshThread ? state.startNonce + 1 : state.startNonce
    }))
  },
  startAgentChat: (agentId, sharedFallback) => {
    if (agentId) {
      const { slot } = useLocalExecutionSlot.getState().resolveAgentSlot(agentId, sharedFallback)
      const hasProject = Boolean(useApp.getState().snapshot?.meta.root)
      if (slot.workingDirectory === 'repo' && hasProject) {
        useMy.getState().setChatWorkdirMode('directory')
      } else if (slot.workingDirectory === 'temp') {
        useMy.getState().setChatWorkdirMode('default')
      }
    }
    const crux = useCrux.getState()
    const currentModule = crux.module
    set((state) => ({
      selectedAgentId: agentId,
      focusedThread: null,
      startNonce: state.startNonce + 1,
      returnModule: currentModule !== 'chat' ? currentModule : state.returnModule
    }))
    if (useApp.getState().page !== 'crux') {
      useApp.getState().setPage('crux')
    }
    crux.setModule('chat')
  }
}))

export function buildCruxAgentContext(snapshot: CruxSnapshot | null, agentId: string | null): ConversationAgentContext | null {
  if (!snapshot || !agentId) return null
  const agent = snapshot.agents.find((item) => item.id === agentId && !item.archived && item.enabled)
  if (!agent) return null
  const space = snapshot.spaces.find((item) => item.id === agent.spaceId && !item.archived)
  if (!space) return null
  const { slot } = useLocalExecutionSlot.getState().resolveAgentSlot(agent.id, {
    runtimeKind: agent.runtimeKind,
    workingDirectory: agent.workingDirectory
  })
  const skills = agent.skillIds
    .map((id) => snapshot.skills.find((skill) => skill.id === id))
    .filter((skill): skill is NonNullable<typeof skill> => Boolean(skill))
    .map((skill) => ({ id: skill.id, name: skill.name, content: skill.content }))
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    spaceId: space.id,
    spaceName: space.name,
    spaceKey: space.key,
    instructions: agent.instructions,
    skills,
    repositories: agent.repositories,
    runtimeKind: slot.runtimeKind,
    preferredModel: slot.model,
    approvalPolicy: slot.approvalPolicy,
    workingDirectory: slot.workingDirectory
  }
}

export function listChatEligibleAgents(snapshot: CruxSnapshot | null): Array<{ agent: CruxAgent; spaceName: string; spaceKey: string }> {
  if (!snapshot) return []
  const spaceMap = new Map(snapshot.spaces.filter((space) => !space.archived).map((space) => [space.id, space]))
  return snapshot.agents
    .filter((agent) => !agent.archived && agent.enabled && !agent.exclusiveCrewId && spaceMap.has(agent.spaceId))
    .map((agent) => {
      const space = spaceMap.get(agent.spaceId)!
      return { agent, spaceName: space.name, spaceKey: space.key }
    })
}

/** 构造发往底层 Daemon 原生系统/开发者通道的 Agent 岗位常驻指令（不写入用户气泡）。 */
export function formatAgentStandingInstructions(context: ConversationAgentContext): string {
  const lines: string[] = [
    `指定执行岗位：${context.name}`,
    `所属空间：${context.spaceName} (${context.spaceKey})`,
    context.description ? `职责描述：${context.description}` : '',
    '',
    '[岗位指令]',
    context.instructions.trim()
  ].filter((line, index, arr) => line !== '' || (index > 0 && arr[index - 1] !== ''))

  if (context.skills.length > 0) {
    lines.push('', '[启用技能约束]')
    for (const skill of context.skills) {
      lines.push(`- 技能「${skill.name}」:\n${skill.content.trim().slice(0, 4000)}`)
    }
  }
  if (context.repositories.length > 0) {
    lines.push('', `[关联代码库] ${context.repositories.map((repo) => repo.name).join('、')}`)
  }
  return lines.join('\n')
}

/** 兼容旧调用方保留（新链路一律改用 formatAgentStandingInstructions 走隐藏指令通道）。 */
export function formatAgentWirePrefix(context: ConversationAgentContext): string {
  return `${CONVERSATION_AGENT_WIRE_PREFIX_HEADER}\n${formatAgentStandingInstructions(context)}\n${CONVERSATION_AGENT_WIRE_USER_MARKER}`
}

/** 根据 Runtime 控制台预设（按模型或引擎默认）解析当前模型对应的思考强度选项。 */
export function resolveCatalogPresetOptions(
  catalog: ConversationModelCatalog,
  model: Pick<ComposerModel, 'instanceId' | 'id'>,
  runtimeLaunchConfigs?: Readonly<Record<string, RuntimeLaunchConfig>>,
): ComposerModel['options'] {
  if (!runtimeLaunchConfigs) return undefined
  const instance = catalog.instances.find((item) => item.instanceId === model.instanceId)
  if (!instance?.read || instance.read.status !== 'ready') return undefined
  const turnOptions = turnOptionsForModel(instance.read.descriptor, { ...model, displayName: model.id })
  const reasoningOpt = turnOptions.find((opt) => opt.category === 'reasoning' || opt.category === 'thought_level' || opt.id === 'reasoningEffort' || opt.id.endsWith(':effort'))
  if (!reasoningOpt || reasoningOpt.choices.length === 0) return undefined

  const driverKind = instance.driverKind?.toLowerCase() ?? ''
  const lookupKeys = [
    model.instanceId,
    driverKind === 'claudeagent' || driverKind === 'claudecode' ? 'claude-code' : driverKind,
    driverKind === 'claudeagent' || driverKind === 'claudecode' ? 'claude' : '',
  ].filter(Boolean)

  let presetEffort: string | undefined
  for (const key of lookupKeys) {
    const cfg = runtimeLaunchConfigs[key]
    const candidate = cfg?.reasoningEffortByModel?.[model.id] ?? cfg?.defaultReasoningEffort
    if (candidate && reasoningOpt.choices.some((choice) => choice.value === candidate)) {
      presetEffort = candidate
      break
    }
  }
  if (!presetEffort) return undefined
  return [{ id: reasoningOpt.id, value: presetEffort }]
}

/** 根据 Agent 本机执行槽指定的 Runtime 与模型偏好，从真实可用模型目录中自动匹配最佳实例并带入思考程度预设。 */
export function matchCatalogModelForRuntime(
  catalog: ConversationModelCatalog,
  runtimeKind: CruxRuntimeKind,
  preferredModel: string,
  runtimeLaunchConfigs?: Readonly<Record<string, RuntimeLaunchConfig>>,
): ComposerModel | null {
  if (catalog.models.length === 0) return null
  const matchesKind = (instanceId: string): boolean => {
    const instance = catalog.instances.find((item) => item.instanceId === instanceId)
    const token = `${instance?.driverKind ?? ''} ${instanceId}`.toLowerCase()
    if (runtimeKind === 'codex') return token.includes('codex')
    if (runtimeKind === 'claude-code') return token.includes('claude')
    return token.includes('pi') || (!token.includes('codex') && !token.includes('claude'))
  }
  const byRuntime = catalog.models.filter((model) => matchesKind(model.instanceId))
  const pool = byRuntime.length > 0 ? byRuntime : catalog.models
  let picked = pool[0]
  if (preferredModel && preferredModel !== 'follow-runtime') {
    const exact = pool.find((model) => model.id.toLowerCase() === preferredModel.toLowerCase() || model.displayName.toLowerCase().includes(preferredModel.toLowerCase()))
    if (exact) picked = exact
  }
  if (!picked) return null
  const presetOptions = resolveCatalogPresetOptions(catalog, picked, runtimeLaunchConfigs)
  return {
    instanceId: picked.instanceId,
    id: picked.id,
    displayName: picked.displayName,
    ...(presetOptions?.length ? { options: presetOptions } : {}),
  }
}
