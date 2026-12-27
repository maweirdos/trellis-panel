import { useEffect, useMemo, useState } from 'react'
import { hasIpc } from '@/api'
import { useConversationModelCatalog, type ConversationModelCatalog } from '@/conversation-workbench/useConversationModelCatalog'
import { useCrux } from '@/crux/store'
import { useMy } from '@/my/store'
import { useApp } from '@/store'
import type { ConversationDriverSummary } from '@shared/conversation/driverCatalog'
import type { AcpAgentStatus, Settings } from '@shared/types'
import { runtimeConnectionState, runtimeHealthLabel as inventoryLabel } from './runtime-status'

export function runtimeInstanceId(agent: AcpAgentStatus): string {
  return agent.runtimeId ?? agent.id
}

/** Settings a model catalog can depend on. Which model is the default never changes what an engine offers. */
function catalogSettings(settings: Settings | null): string {
  const launches = Object.entries(settings?.acp?.runtimeDefaults ?? {})
    .map(([id, { modelId: _chosen, ...launch }]) => [id, launch] as const)
    .filter(([, launch]) => Object.keys(launch).length > 0)
  return JSON.stringify({ ...settings, acp: { ...settings?.acp, runtimeDefaults: Object.fromEntries(launches) } })
}

export function useRuntimeSettingsCatalog(root: string, active: boolean, agents: readonly AcpAgentStatus[], purpose: 'runtime-console' | 'runtime-panel') {
  const workspace = useCrux(state => state.workspaceContext)
  const settings = useApp(state => state.settings)
  const settingsKey = useMemo(() => catalogSettings(settings), [settings])
  const generation = useApp(state => state.snapshot?.projectGeneration)
  const project = useApp(state => state.snapshot?.meta.root)
  const inventory = useMemo(() => !agents.length ? null : JSON.stringify(agents.map(agent => [
    runtimeInstanceId(agent), agent.launchKind, agent.enabled, agent.available, agent.setupRequired,
    agent.executable, agent.command, agent.args, agent.nodePath, agent.adapterVersion, agent.openCodeServerConfigured
  ])), [agents])
  const [discovery, setDiscovery] = useState({ inventory, revision: 0 })
  if (inventory !== discovery.inventory) {
    const firstRead = purpose === 'runtime-console' && discovery.inventory === null && discovery.revision === 0
    setDiscovery({ inventory, revision: firstRead ? 0 : discovery.revision + 1 })
  }
  const scope = JSON.stringify([purpose, project, generation, workspace.key, workspace.actorId, workspace.instanceId,
    workspace.epoch, workspace.authorizationRevision, workspace.state === 'access-revoked', settingsKey, discovery.revision])
  const enabled = active && hasIpc && Boolean(root)
  const catalog = useConversationModelCatalog(root, enabled, scope)
  useEffect(() => {
    if (enabled) void catalog.refresh()
  }, [enabled, catalog.refresh])
  const sdk = catalog.instances.find(driver => driver.instanceId === 'pi' && driver.driverKind === 'pi'
    && agents.some(agent => runtimeInstanceId(agent) === driver.instanceId && agent.launchKind === 'sdk' && agent.enabled))
  useEffect(() => {
    if (enabled && sdk && !sdk.read) void catalog.ensure(sdk.instanceId)
  }, [enabled, sdk, catalog.ensure])
  const dsh = catalog.instances.find(driver => driver.instanceId === 'dsh' && driver.driverKind === 'acp')
  useEffect(() => {
    if (enabled && dsh && !dsh.read && agents.some(agent => runtimeInstanceId(agent) === 'dsh'
      && agent.enabled && agent.available && agent.launchKind === 'native')) void catalog.ensure(dsh.instanceId)
  }, [enabled, agents, dsh, catalog.ensure])
  return catalog
}

export function runtimeHealthLabel(agent: AcpAgentStatus | undefined): string {
  if (!agent || !agent.enabled || agent.launchKind === 'custom') return inventoryLabel(agent)
  if (agent.launchKind === 'sdk') {
    if (agent.health === 'adapter_missing') return 'SDK 入口缺失'
    if (agent.health === 'executable_missing' || !agent.nodePath) return 'Node 不可用'
    return agent.available && !agent.setupRequired ? 'SDK 已检测' : inventoryLabel(agent)
  }
  if (runtimeInstanceId(agent) === 'opencode') return inventoryLabel(agent)
  if (agent.health === 'auth_required') return '需要登录'
  if (agent.verification?.ok && agent.available && !agent.setupRequired) {
    return agent.verification.protocolVersion ? `ACP v${agent.verification.protocolVersion} 握手通过` : 'ACP 握手通过'
  }
  if (agent.health === 'ready') return agent.verification?.ok === false ? '握手失败' : '已安装，按需连接'
  return inventoryLabel(agent)
}

export function canTestRuntime(agent: AcpAgentStatus): boolean {
  return agent.enabled && agent.available && !agent.setupRequired && agent.launchKind !== 'sdk'
    && agent.launchKind !== 'custom' && runtimeInstanceId(agent) !== 'opencode'
}

export function canInstallRuntime(agent: AcpAgentStatus): boolean {
  const id = runtimeInstanceId(agent)
  if (id === 'antigravity' && !agent.available && agent.health !== 'incompatible') return false
  return agent.enabled && (agent.launchKind === 'managed' || agent.launchKind === 'native')
    && !agent.setupBlockedReason && agent.updateStatus !== 'ahead'
}

export function runtimeTaskAccess(driver: ConversationDriverSummary): string {
  const access = driver.taskAccess
  if (!access) return '任务权限未确认'
  const purposes = [['discussion', '任务讨论'], ['planning', '规划'], ['execution', '托管执行']] as const
  return [true, false].flatMap(allowed => {
    const names = purposes.filter(([key]) => access[key] === allowed).map(([, label]) => label)
    return names.length ? [`${names.join('、')}${allowed ? '可用' : '未开放'}`] : []
  }).join(' · ')
}

function loginRequired(message: string): boolean {
  return /需要?登录|未登录|登录.*(?:过期|失效)|认证失败|auth(?:entication)?[_ -]required|unauthorized|unauthenticated|\b401\b/i.test(message)
}

export function runtimeIssue(id: string, message: string): string {
  if (/限流|请求过多|频率过高|\b429\b|rate.limit|too many requests/i.test(message)) return '请求受限，请稍后重试'
  if (/超时|timed? ?out|ETIMEDOUT/i.test(message)) return '请求超时，请检查连接后重试'
  if (/网络|network|ECONN|ENOTFOUND|fetch failed/i.test(message)) return '网络连接失败，请检查网络或代理后重试'
  if (loginRequired(message)) {
    switch (id) {
      case 'antigravity': return '请在本机终端运行 agy login 登录后重试'
      case 'pi-acp': return '请在 Pi CLI 中运行 /login 登录后重试'
      case 'dsh': return '请运行 dsh web 登录后重试'
      case 'zcode': return '请在 ZCode 中登录后重试'
      case 'opencode': return '请在 OpenCode 中运行 /connect 登录后重试'
      case 'pi': return '请检查模型供应商的凭据后重试'
      default: return '请在对应引擎中登录后重试'
    }
  }
  return message
}

export function conversationSource(id: string, driver: ConversationDriverSummary | undefined, protocol?: number): string {
  switch (driver?.driverKind) {
    case 'codex': return '原生 app-server'
    case 'claudeCode': return 'Claude Agent SDK'
    case 'opencode': return '原生 HTTP v2'
    case 'pi': return '内置 SDK'
    case 'acp': {
      const acp = protocol ? `ACP v${protocol}` : 'ACP'
      if (id === 'zcode') return `${acp} · ZCode app-server`
      if (id === 'pi-acp') return `${acp} · 社区适配器与 Pi CLI`
      return id.startsWith('local-') ? `本地 ${acp}` : acp
    }
    default: return driver?.driverKind ?? '未登记对话引擎'
  }
}

export function runtimeSettingsState(agent: AcpAgentStatus, catalog: ConversationModelCatalog, modelId?: string) {
  const id = runtimeInstanceId(agent)
  const driver = agent.launchKind === 'custom'
    ? undefined : catalog.instances.find(instance => instance.instanceId === id)
  const read = driver?.read
  const descriptor = read?.status === 'ready' && !read.descriptor.provisional ? read.descriptor : undefined
  const refreshError = read?.status === 'ready' && descriptor ? read.refreshError : undefined
  const error = read?.status === 'ready' ? read.error ?? (!descriptor ? read.refreshError : undefined) : read?.status === 'failed' ? read.error : catalog.error
  const native = driver?.driverKind === 'codex' || driver?.driverKind === 'claudeCode' || driver?.driverKind === 'opencode'
  const sdk = agent.launchKind === 'sdk'
  const detection = runtimeHealthLabel(agent)
  const installed = agent.available && !agent.setupRequired && (!sdk || Boolean(agent.nodePath))
  const canRead = Boolean(driver && agent.enabled && (native && driver.driverKind !== 'opencode' || installed))
  const loading = catalog.status === 'loading' || read?.status === 'loading'
  const refreshing = read?.status === 'ready' && read.refreshing
  const unsupported = descriptor?.actions.chat.state === 'unsupported'
  const missingModel = Boolean(modelId && descriptor && !descriptor.models.some(model => model.id === modelId))
  const empty = descriptor?.models.length === 0
  const needsLogin = !native && agent.health === 'auth_required' || loginRequired(error ?? refreshError ?? '')
  const modelReady = canRead && Boolean(descriptor) && !error && !(driver?.driverKind === 'acp' && refreshError)
    && !needsLogin && !empty && !unsupported && !missingModel
  const needsAttention = !agent.enabled || catalog.status === 'ready' && !driver || Boolean(error || refreshError || descriptor?.catalogWarning || unsupported || missingModel || empty)
    || (!native || driver?.driverKind === 'opencode') && (!installed || runtimeConnectionState(agent) === 'error')
  const source = conversationSource(id, driver, descriptor?.protocolVersion ?? (agent.verification?.ok ? agent.verification.protocolVersion : undefined))
  const status = !agent.enabled ? '已停用'
    : loading ? '正在读取…'
    : needsLogin ? '需登录' : error ? driver ? '目录读取失败' : '登记读取失败'
    : catalog.status === 'idle' ? '对话登记待确认'
    : !driver ? '未登记对话引擎'
    : !canRead ? detection
    : refreshing ? '正在刷新目录…'
    : refreshError ? '上次读取的模型目录'
    : !descriptor ? '尚未获取模型'
    : empty ? sdk ? '请在 Crux 中添加供应商，并启用至少一个模型' : '引擎未返回模型'
    : unsupported ? descriptor.actions.chat.detail
    : missingModel ? '默认模型不在当前目录中'
    : `目录中有 ${descriptor.models.length} 个模型`
  return {
    id, driver, descriptor, error, refreshError, canRead, loading, refreshing, modelReady, needsAttention, status, detection, native,
    name: driver?.displayName?.trim() || (sdk && id === 'pi' ? 'Pi SDK' : agent.name),
    source: catalog.status === 'ready' ? source : '对话登记待确认',
    taskAccess: driver && runtimeTaskAccess(driver),
    account: needsLogin ? '需登录' : '登录状态未知'
  }
}

export function openLocalProviders(): void {
  useMy.getState().setSettingsView('providers')
  useApp.getState().setPage('settings')
}
