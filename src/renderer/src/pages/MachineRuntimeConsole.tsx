import './machines.css'
import {
  Activity, AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronRight, CircleAlert, CircleArrowUp, CircleCheck, CircleDashed, Coffee,
  Download, ExternalLink, Eye, EyeOff, FolderOpen, Globe, HardDrive, Layers, Loader2, LocateFixed, Lock, Monitor,
  Palette, Play, Plus, Redo2, RefreshCw, RotateCcw, Search, Server, Settings2, Square, Star, Terminal, Trash2, Undo2, UsersRound, X, Zap
} from 'lucide-react'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type JSX } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { cleanRuntimeConfig, runtimeConfigError } from '@/acp/runtime-config'
import {
  canInstallRuntime, canTestRuntime, conversationSource, openLocalProviders, runtimeInstanceId, runtimeIssue,
  runtimeSettingsState, useRuntimeSettingsCatalog
} from '@/acp/runtime-settings'
import { runtimeConnectionState } from '@/acp/runtime-status'
import {
  consumeFocusRuntimeRequest,
  dismissAgentUpdateTask,
  retryAgentUpdate,
  startAgentUpdate,
  useAgentUpdateCenter
} from '@/acp/useAgentUpdateCenter'
import { getRuntimeInventorySnapshot, publishRuntimeInventorySnapshot, subscribeRuntimeInventory, useRuntimeInventoryRefresh } from '@/acp/useRuntimeInventoryRefresh'
import { api, hasIpc } from '@/api'
import { confirmDialog } from '@/components/Dialogs'
import { Select } from '@/components/Select'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { EffortLook } from '@/components/effort/EffortLook'
import { EffortAxis, EffortSlider } from '@/components/effort/EffortSlider'
import { AgentAvatar } from '@/crux/AgentAvatar'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import {
  useCollaborationPlatform,
  type CustomRuntimeConfig,
  type IsolationMode
} from '@/crux/collaboration-platform-store'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import {
  APPROVAL_OPTIONS_BY_RUNTIME,
  resolveRuntimeInstanceId,
  toCruxRuntimeKind,
  useLocalExecutionSlot,
  WORKDIR_MODE_OPTIONS,
  type LocalApprovalPolicy,
  type MachineVisibilityScope
} from '@/crux/local-execution-slot'
import { customRuntimeBrand, runtimePresets, type BrandedRuntime } from '@/crux/runtime-presets'
import { useCrux } from '@/crux/store'
import { useDaemonRecoveryEffect } from '@/daemon/useDaemonHealth'
import { FeedbackNotice, normalizeFeedbackDiagnostic } from '@/my/FeedbackNotice'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { ContextSidebarPane } from '@/my/layout/ContextRegion'
import { MOTION_NORMAL_MS, MOTION_PRESS_MS, MOTION_SLOW_MS, prefersReducedMotion } from '@/my/motion'
import { Button, CopyMorphIcon, DisclosureGrid, Dropdown, EmptyState, LazyStage, Modal, ModalPresence, Switch, Tooltip, useGlideHighlight } from '@/my/ui'
import { useApp } from '@/store'
import { useInteractionActive, useInteractionSignal } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { BUILTINS, BUNDLED, MANAGED_ADAPTERS, NATIVES } from '@shared/acp-runtime-catalog'
import type { CruxAgent, CruxWorkingDirectoryMode } from '@shared/crux'
import { isDaemonVersionError } from '@shared/daemon/health-errors'
import { isActiveTaskExecutionStatus } from '@shared/task-execution-session'
import type { DesktopTeamConnection } from '@shared/team-desktop'
import type { AcpAgentStatus, AcpProfileArg, AcpProfileEnvVar, AcpRuntimeDefaults, AcpRuntimeSetupPhase, AcpRuntimeSetupProgress } from '@shared/types'
import { formatRelativeTime } from '@/acp/conversation-selection'
import { RuntimeElapsed, RuntimeLink } from './RuntimeLink'
import { RuntimeChip, RuntimeDiagnostics, type RuntimeProbe } from './RuntimeSignal'

interface DaemonSummary {
  running: boolean
  pid?: number
  activeJobs?: number
  buildState?: 'current' | 'changed' | 'unknown'
  label: string
}

const builtinNames = Object.entries({ pi: { name: 'Pi SDK' }, ...BUILTINS, ...NATIVES, ...BUNDLED })

interface UnifiedRuntimeItem {
  id: string
  brand?: string
  name: string
  kind: 'builtin' | 'custom'
  protocolLabel: string
  agent?: AcpAgentStatus
  custom?: CustomRuntimeConfig
  details?: ReturnType<typeof runtimeSettingsState>
  probeError?: string
  awaitingVerification: boolean
  needsAttention: boolean
  updateAvailable: boolean
  hasUpdate: boolean
  version?: string
  railStatus: string
  statusText: string
  commandDisplay: string
  binaryLabel: string
  nodeLabel: string
}

type ModelSourceKind = 'native' | 'cc-switch' | 'magpie' | 'provider' | 'routing' | 'acp' | 'custom' | 'manual'

interface ModelEffortChoice {
  value: string
  label: string
}

interface ModelCatalogCardItem {
  id: string
  displayName: string
  sourceKind: ModelSourceKind
  sourceLabel: string
  groupKey: string
  groupLabel: string
  isEngineDefault?: boolean
  isManual?: boolean
  contextTag?: string
  effortChoices?: readonly ModelEffortChoice[]
  defaultEffort?: string
}

const SOURCE_FILTER_META: Readonly<Record<ModelSourceKind, { label: string; order: number }>> = {
  native: { label: '原生账号', order: 1 },
  'cc-switch': { label: 'CC Switch', order: 2 },
  magpie: { label: 'Magpie', order: 3 },
  provider: { label: '聚合渠道', order: 4 },
  routing: { label: '路由组', order: 5 },
  acp: { label: '引擎目录', order: 6 },
  custom: { label: '自定义代理', order: 7 },
  manual: { label: '手动声明', order: 8 }
}

const KEEP_AWAKE_OPTIONS: Array<{ value: '30m' | '1h' | '2h' | '5h' | 'permanent'; label: string }> = [
  { value: '30m', label: '30 分钟' },
  { value: '1h', label: '1 小时' },
  { value: '2h', label: '2 小时' },
  { value: '5h', label: '5 小时' },
  { value: 'permanent', label: '持续保持唤醒' }
]

interface SetupTaskView extends AcpRuntimeSetupProgress {
  outcome?: 'unknown' | 'not-admitted'
  commandId?: string
  /** 无法读取后台实时进度时（例如旧版后台服务）标记为本地降级等待态 */
  fallbackLocal?: boolean
}

const NATIVE_SETUP_STEPS: ReadonlyArray<{ phase: AcpRuntimeSetupPhase; label: string }> = [
  { phase: 'checking_env', label: '检查环境' },
  { phase: 'reading_version', label: '核对版本' },
  { phase: 'checking_registry', label: '查询仓库' },
  { phase: 'installing', label: '安装更新' },
  { phase: 'verifying', label: '核验版本' },
  { phase: 'refreshing', label: '刷新状态' }
]

const MANAGED_SETUP_STEPS: ReadonlyArray<{ phase: AcpRuntimeSetupPhase; label: string }> = [
  { phase: 'checking_env', label: '检查环境' },
  { phase: 'installing', label: '安装适配器' },
  { phase: 'verifying', label: '核验入口' },
  { phase: 'refreshing', label: '刷新状态' }
]

const SETUP_PHASE_ORDER: Readonly<Record<AcpRuntimeSetupPhase, number>> = {
  checking_env: 0,
  reading_version: 1,
  checking_registry: 2,
  installing: 3,
  verifying: 4,
  refreshing: 5,
  succeeded: 6,
  failed: -1
}

function formatSetupElapsed(startedAt: number, finishedAt: number | undefined, now: number): string {
  const elapsedMs = Math.max(0, (finishedAt ?? now) - startedAt)
  if (finishedAt !== undefined && elapsedMs < 60_000) {
    return `${(elapsedMs / 1000).toFixed(1)}s`
  }
  const totalSec = Math.floor(elapsedMs / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

function resolveSetupStepState(
  task: SetupTaskView,
  stepPhase: AcpRuntimeSetupPhase,
  failedAtPhase?: AcpRuntimeSetupPhase
): 'done' | 'active' | 'error' | 'pending' {
  if (task.state === 'succeeded') return 'done'
  if (task.state === 'failed') {
    const anchor = failedAtPhase && failedAtPhase !== 'failed' ? failedAtPhase : 'installing'
    const anchorOrder = SETUP_PHASE_ORDER[anchor] ?? 0
    const stepOrder = SETUP_PHASE_ORDER[stepPhase] ?? 0
    if (stepOrder < anchorOrder) return 'done'
    if (stepOrder === anchorOrder) return 'error'
    return 'pending'
  }
  const currentOrder = SETUP_PHASE_ORDER[task.phase] ?? 0
  const stepOrder = SETUP_PHASE_ORDER[stepPhase] ?? 0
  if (stepOrder < currentOrder) return 'done'
  if (stepOrder === currentOrder) return 'active'
  return 'pending'
}

function SetupLogConsole({ task, name }: { task: SetupTaskView; name: string }): JSX.Element {
  const active = useInteractionActive()
  const bodyRef = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const { status, copy } = useCopyFeedback(`${task.runtimeId}:${task.startedAt}`)

  useLayoutEffect(() => {
    const body = bodyRef.current
    if (active && following.current && body) body.scrollTop = body.scrollHeight
  }, [active, task.logs, task.commandId])

  const copyLogs = (): void => {
    const lines = [
      `[${name}] ${task.phaseLabel}`,
      ...(task.commandSummary ? [`Command: ${task.commandSummary}`] : []),
      ...(task.error ? [`Error: ${task.error}`] : []),
      ...(task.commandId ? [`Command ID: ${task.commandId}`] : []),
      ...task.logs
    ]
    void copy(lines.join('\n'))
  }

  return (
    <div className="mc-setup-console">
      <div className="mc-setup-console-bar">
        <span className="mc-setup-console-cmd" title={task.commandSummary ?? task.commandId}>
          {task.commandSummary ? `$ ${task.commandSummary}` : '执行输出'}
        </span>
        <button type="button" className="mc-setup-copy-btn shrink-0" onClick={copyLogs}
          aria-busy={status === 'copying'} aria-disabled={status === 'copying'}>
          <CopyMorphIcon size={12} copied={status === 'copied'} error={status === 'error'} />
          <span role="status" className="min-w-[4em]">{status === 'error' ? '重试复制' : status === 'copied' ? '已复制' : '复制日志'}</span>
        </button>
      </div>
      <div ref={bodyRef} className="mc-setup-console-body my-scrollbar overscroll-contain empty:hidden"
        tabIndex={0} role="log" aria-label={`${name} 执行日志`}
        onScroll={({ currentTarget }) => {
          following.current = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop <= 1
        }}>
        {task.logs.length === 0 && task.state === 'running' && !task.fallbackLocal && (
          <span className="mc-setup-console-empty">等待输出…</span>
        )}
        {task.logs.map((line, idx) => (
          <div key={`${idx}-${line.slice(0, 16)}`}
            className={`mc-setup-log-line${/npm\s+(?:ERR!|error)|^ERR!/i.test(line) ? ' is-err' : /^npm\s+warn/i.test(line) ? ' is-warn' : ''}`}>
            {line}
          </div>
        ))}
        {task.commandId && <div className="mc-setup-log-line is-meta">命令 ID：{task.commandId}</div>}
      </div>
    </div>
  )
}

function middleTruncatePath(raw: string, maxLen = 46): string {
  if (!raw || raw.length <= maxLen) return raw
  const sep = raw.includes('\\') ? '\\' : '/'
  const parts = raw.split(sep)
  if (parts.length <= 2) return `${raw.slice(0, 20)}…${raw.slice(-20)}`
  return `${parts[0]}${sep}…${sep}${parts.slice(-2).join(sep)}`
}

function extractBinaryLabel(raw: string, fallback: string): string {
  const clean = raw.trim()
  if (!clean) return fallback
  const firstToken = clean.split(/\s+/)[0] ?? clean
  const segments = firstToken.split(/[\\/]/)
  return segments[segments.length - 1] || fallback
}

function runtimeIndicator(item: UnifiedRuntimeItem, stopped: boolean): string {
  if (item.needsAttention) return 'is-warn'
  if (stopped) return 'is-offline'
  return item.awaitingVerification ? '' : 'is-ready'
}

function probeSource(agent: AcpAgentStatus): string {
  return JSON.stringify([
    runtimeInstanceId(agent), agent.enabled, agent.command, agent.executable, agent.args, agent.nodePath, agent.adapterVersion,
    agent.available, agent.setupRequired, agent.verification?.checkedAt, agent.lastVerification?.checkedAt
  ])
}

function parseModelDisplay(id: string, displayName: string): {
  cleanName: string
  contextTag?: string
  upstreamLabel?: string
  isRoutingGroup: boolean
} {
  let raw = (displayName || id).trim()
  const ccsCodex = /^ccs-([^/]+)\/(.+)$/i.exec(raw)
  let inferredUpstream: string | undefined
  if (ccsCodex) {
    inferredUpstream = ccsCodex[1]
    raw = ccsCodex[2]
  }
  const ccsClaude = /^ccs-claude-([^-]+)--(.+)$/i.exec(raw)
  if (ccsClaude) {
    inferredUpstream = ccsClaude[1]
    raw = ccsClaude[2]
  }
  const bracketPrefix = /^\[([^\]]+)\]\s*(.+)$/.exec(raw)
  if (bracketPrefix && !/^\d+(?:\.\d+)?[KM]$/i.test(bracketPrefix[1])) {
    inferredUpstream = inferredUpstream ?? bracketPrefix[1]
    raw = bracketPrefix[2]
  }

  let isRoutingGroup = false
  if (/\s*·\s*routing\s*group$/i.test(raw)) {
    isRoutingGroup = true
    raw = raw.replace(/\s*·\s*routing\s*group$/i, '').trim()
  }

  // 解析聚合网关常见的 "<ModelName> · <Upstream>" 格式（如 "DeepSeek-V4-Pro · DeepSeek" / "Claude Opus 5.5 · any"）
  const middleDotMatch = /^(.+?)\s*·\s*([^·]+)$/.exec(raw)
  if (middleDotMatch) {
    raw = middleDotMatch[1].trim()
    inferredUpstream = middleDotMatch[2].trim()
  }

  // 同时从显示名与原始 ID 中提取真实上下文标记（如 [1M] / [200K]）
  let contextTag: string | undefined
  const ctxMatch = /\s*\[(\d+(?:\.\d+)?[KM])\]/i.exec(raw)
  if (ctxMatch) {
    contextTag = ctxMatch[1].toUpperCase()
    raw = raw.replace(ctxMatch[0], '').trim()
  } else {
    const idCtxMatch = /\[(\d+(?:\.\d+)?[KM])\]/i.exec(id)
    if (idCtxMatch) contextTag = idCtxMatch[1].toUpperCase()
  }

  // 从 "<prefix>/<slug>" 原始 ID 中提取上游前缀
  const cleanIdForCompare = id.replace(/\[(\d+(?:\.\d+)?[KM])\]/gi, '').trim()
  const slashMatch = /^([^/]+)\/(.+)$/.exec(cleanIdForCompare)
  if (!inferredUpstream && slashMatch && !/^ccs-/i.test(slashMatch[1])) {
    inferredUpstream = slashMatch[1]
  }

  return {
    cleanName: raw || id,
    contextTag,
    upstreamLabel: inferredUpstream,
    isRoutingGroup
  }
}

const EFFORT_SHORT_LABELS: Readonly<Record<string, string>> = {
  none: '关',
  off: '关',
  disabled: '关',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
  ultra: '极限',
  persistent: '持续'
}

function normalizeEffortChoices(choices: readonly { value: string; label: string }[]): ModelEffortChoice[] {
  return choices.map((choice) => ({
    value: choice.value,
    label: EFFORT_SHORT_LABELS[choice.value.toLowerCase()] ?? EFFORT_SHORT_LABELS[choice.label.toLowerCase()] ?? choice.label
  }))
}

function isDaemonOutdatedMessage(message: string | undefined): boolean {
  return isDaemonVersionError(message)
}

function isDaemonUnavailableMessage(message: string | undefined): boolean {
  if (!message) return false
  return /No verified daemon is running|daemon.*not running|daemon is unavailable|守护进程.*已停止/i.test(message)
}

function formatDaemonActionError(raw: string): string {
  const text = raw.trim()
  if (!text) return '守护进程未返回有效结果，请查看后台服务日志。'
  if (/changed while hashing|changed during build verification|changed during owner startup|ENOENT.*daemon-host/i.test(text)) {
    return `后台构建产物正在写入或变动，请等构建完成后再点重启。（${text}）`
  }
  return text
}

function classifyDriverModelSource(
  model: { id: string; displayName: string; providerId?: string; group?: string },
  fallbackLabel: string,
  parsed: { isRoutingGroup: boolean; upstreamLabel?: string }
): { sourceKind: ModelSourceKind; sourceLabel: string; groupKey: string; groupLabel: string } {
  const group = (model.group ?? '').trim()
  const groupLower = group.toLowerCase()
  const providerId = (model.providerId ?? '').trim()
  const upstream = parsed.upstreamLabel?.trim()
  const ccsCodex = /^ccs-([^/]+)\//i.exec(model.id)
  const ccsClaude = /^ccs-claude-([^-]+)--/i.exec(model.id)
  const ccsKey = ccsCodex?.[1] ?? ccsClaude?.[1]
  const isMagpie = /magpie/i.test(group) || /magpie/i.test(providerId) || /magpie/i.test(ccsKey ?? '') || /magpie/i.test(upstream ?? '') || /magpie/i.test(model.id)

  if (parsed.isRoutingGroup) {
    return { sourceKind: 'routing', sourceLabel: '路由组', groupKey: 'routing:default', groupLabel: '路由组' }
  }
  if (groupLower === 'cc-switch' || ccsKey) {
    const channel = upstream || (providerId && providerId.toLowerCase() !== 'cc-switch' ? providerId : ccsKey)
    if (isMagpie) {
      return { sourceKind: 'magpie', sourceLabel: 'CC Switch · Magpie', groupKey: 'magpie:cc-switch', groupLabel: 'Magpie' }
    }
    const label = channel ? `CC Switch · ${channel}` : 'CC Switch'
    return { sourceKind: 'cc-switch', sourceLabel: label, groupKey: `cc-switch:${channel ?? 'default'}`, groupLabel: label }
  }
  if (groupLower === 'magpie' || isMagpie) {
    const label = upstream && !/magpie/i.test(upstream) ? `Magpie · ${upstream}` : 'Magpie'
    return { sourceKind: 'magpie', sourceLabel: label, groupKey: `magpie:${upstream ?? 'default'}`, groupLabel: label }
  }
  if (upstream) {
    return { sourceKind: 'provider', sourceLabel: upstream, groupKey: `provider:${upstream.toLowerCase()}`, groupLabel: upstream }
  }
  if (groupLower === 'native') {
    return { sourceKind: 'native', sourceLabel: '原生账号', groupKey: 'native:default', groupLabel: '原生账号' }
  }
  if (groupLower === 'custom') {
    const label = providerId || '自定义代理'
    return { sourceKind: 'custom', sourceLabel: label, groupKey: `custom:${label.toLowerCase()}`, groupLabel: label }
  }
  if (group) {
    return { sourceKind: 'acp', sourceLabel: group, groupKey: `acp:${group.toLowerCase()}`, groupLabel: group }
  }
  return { sourceKind: 'native', sourceLabel: fallbackLabel, groupKey: `native:${fallbackLabel}`, groupLabel: fallbackLabel }
}

type HostVisualState = 'online' | 'busy' | 'warn' | 'offline'

const consoleTabs = [
  { id: 'models', title: '模型与思考' },
  { id: 'env', title: '环境与参数' },
  { id: 'diag', title: '诊断记录' }
] as const

interface ModelState {
  modelId: string
  manual: string[]
  efforts: Record<string, string>
  defaultEffort?: string
}

interface ModelHistory {
  before: ModelState[]
  after: ModelState[]
  current: ModelState
}

function sameModelState(left: ModelState, right: ModelState): boolean {
  return left.modelId === right.modelId && left.defaultEffort === right.defaultEffort
    && (left.manual === right.manual || (left.manual.length === right.manual.length && left.manual.every((id, index) => id === right.manual[index])))
    && (left.efforts === right.efforts || (Object.keys(left.efforts).length === Object.keys(right.efforts).length
      && Object.entries(left.efforts).every(([id, value]) => value === right.efforts[id])))
}

function defaultModelName(item: UnifiedRuntimeItem, defaults?: Record<string, AcpRuntimeDefaults>): string {
  const id = item.custom?.manualModels[0] ?? defaults?.[item.id]?.modelId
  return id ? parseModelDisplay(id, id).cleanName : ''
}

interface RuntimeRole {
  agent: CruxAgent
  target?: ModelCatalogCardItem
  modelName: string
  label: string
}

function useRuntimeRoles(runtime: UnifiedRuntimeItem | null, models: readonly ModelCatalogCardItem[], defaultModel?: ModelCatalogCardItem): RuntimeRole[] {
  const agents = useCrux(state => state.snapshot?.agents)
  const agentMeta = useCollaborationPlatform(state => state.agentMeta)
  const bindings = useLocalExecutionSlot(useShallow(state => {
    const assigned = new Map<CruxAgent, string>()
    if (!runtime) return assigned
    for (const agent of agents ?? []) {
      if (agent.archived) continue
      const customId = agentMeta[agent.id]?.customRuntimeId
      const { slot } = state.resolveAgentSlot(agent.id, agent)
      const matches = customId ? customId === runtime.custom?.id : slot.runtimeId === runtime.id
      if (matches) assigned.set(agent, slot.model)
    }
    return assigned
  }))
  return Array.from(bindings, ([agent, model]) => {
    const pinned = model && model !== 'follow-runtime' ? model : null
    const target = pinned ? models.find(item => item.id === pinned) : defaultModel
    const modelName = target?.displayName || pinned || '跟随引擎默认'
    return { agent, target, modelName, label: `${agent.name} · ${modelName}` }
  })
}

function EffortLevel({ index, label }: { index: number; label: string }): JSX.Element {
  const [shown, setShown] = useState({ index, direction: 0 })
  if (shown.index !== index) setShown({ index, direction: Math.sign(index - shown.index) })
  return <span className="mc-level"><span key={index} data-direction={shown.direction}>{label}</span></span>
}

/** Shared selection background for the positioned list it is rendered into. */
function GlidePill({ target, activeKey, insetX }: { target: string; activeKey: string; insetX?: number }): JSX.Element {
  const [pill, setPill] = useState<HTMLElement | null>(null)
  const list = useRef<HTMLElement | null>(null)
  const row = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    list.current = pill?.parentElement ?? null
    row.current = list.current?.querySelector<HTMLElement>(target) ?? null
  })
  const glide = useGlideHighlight(list, row, activeKey, { enabled: pill !== null, insetX })
  return <span ref={setPill} className="my-glide-pill" data-visible={glide.visible} data-instant={glide.instant} style={glide.style} aria-hidden="true" />
}

type SeatMap = Map<string, DOMRect>

/** Follows the pointer across model rows as one continuous surface; owns its state so hovering never re-renders the page. */
function HoverPill({ layoutKey }: { layoutKey: string }): JSX.Element {
  const [pill, setPill] = useState<HTMLElement | null>(null)
  const [hovered, setHovered] = useState<{ row: HTMLElement; order: number } | null>(null)
  const list = useRef<HTMLElement | null>(null)
  const row = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    list.current = pill?.parentElement ?? null
    row.current = hovered?.row ?? null
    if (hovered && !hovered.row.isConnected) setHovered(null)
  })
  useEffect(() => {
    const area = pill?.parentElement
    if (!area) return
    const enter = (event: PointerEvent): void => {
      const next = event.pointerType === 'mouse' && event.target instanceof Element ? event.target.closest<HTMLElement>('.mc-model-row') : null
      setHovered(previous => previous?.row === next ? previous : next && { row: next, order: (previous?.order ?? 0) + 1 })
    }
    const leave = (): void => setHovered(null)
    area.addEventListener('pointerover', enter)
    area.addEventListener('pointerleave', leave)
    return () => {
      area.removeEventListener('pointerover', enter)
      area.removeEventListener('pointerleave', leave)
    }
  }, [pill])
  const glide = useGlideHighlight(list, row, hovered && `${hovered.order}|${layoutKey}`, { enabled: pill !== null })
  return <span ref={setPill} className="my-glide-pill mc-hover-pill" data-visible={glide.visible} data-instant={glide.instant} style={glide.style} aria-hidden="true" />
}

/** Leaves its screen position behind on unmount, so the same Agent can travel from there when another model picks it up. */
function SeatedAvatar({ agent, order, seats }: { agent: CruxAgent; order: number; seats: SeatMap }): JSX.Element {
  const seat = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const element = seat.current
    if (!element) return
    const origin = seats.get(agent.id)
    const home = element.getBoundingClientRect()
    const travel = prefersReducedMotion() ? null : element.animate(
      origin?.width ? { transform: [`translate(${origin.left - home.left}px, ${origin.top - home.top}px)`, 'none'] } : { opacity: [0, 1] },
      {
        duration: origin?.width ? MOTION_SLOW_MS : MOTION_NORMAL_MS,
        delay: order * MOTION_PRESS_MS,
        easing: getComputedStyle(element).getPropertyValue('--my-ease-spring').trim(),
        fill: 'backwards'
      })
    return () => {
      seats.set(agent.id, element.getBoundingClientRect())
      travel?.cancel()
    }
  }, [agent.id, order, seats])
  return <span ref={seat} className="mc-model-seat"><AgentAvatar avatarId={agent.avatarId} size={22} /></span>
}

function ModelRoles({ roles, seats }: { roles: readonly RuntimeRole[]; seats: SeatMap }): JSX.Element {
  const names = roles.map(role => role.agent.name).join('、')
  const visible = roles.length > 4 ? roles.slice(0, 3) : roles
  return (
    <Tooltip label={names} wrap>
      <span className="mc-model-roles" role="img" aria-label={`${roles.length} 个 Agent 在用：${names}`}>
        {visible.map(({ agent }, index) => <SeatedAvatar key={agent.id} agent={agent} order={index} seats={seats} />)}
        {(roles.length === 1 || roles.length > visible.length) &&
          <span className="mc-model-roles-note">{roles.length === 1 ? names : `+${roles.length - visible.length}`}</span>}
      </span>
    </Tooltip>
  )
}

function RuntimeRoles({ runtime, roles, onPreview, onManage }: {
  runtime: UnifiedRuntimeItem
  roles: readonly RuntimeRole[]
  onPreview: (id: string | null) => void
  onManage?: () => void
}): JSX.Element {
  const stackRef = useRef<HTMLDivElement>(null)
  const previewEvents = (agent: CruxAgent) => ({
    onPointerEnter: () => onPreview(agent.id),
    onPointerLeave: () => onPreview(null),
    onFocus: () => onPreview(agent.id),
    onBlur: () => onPreview(null)
  })
  const single = roles.length === 1 ? roles[0] : null
  const visible = roles.length > 5 ? roles.slice(0, 4) : roles
  const remaining = roles.length - visible.length
  const inspectAgent = (id: string): void => {
    if (!onManage) return
    useAgentChatBridge.getState().setInspectAgentId(id)
    onManage()
  }

  return (
    <section className="mc-roles" aria-label={`${runtime.name} 关联角色 ${roles.length}`}>
      {single ? (
        <button type="button" className="mc-role-profile" aria-label={single.label}
          disabled={!onManage} {...previewEvents(single.agent)} onClick={() => inspectAgent(single.agent.id)}
          onMouseEnter={event => {
            const lines = event.currentTarget.querySelectorAll('.truncate')
            const clipped = Array.from(lines).some(line => !line.clientWidth || line.scrollWidth > line.clientWidth)
            event.currentTarget.title = clipped ? single.label : ''
          }}>
          <span className="mc-role"><AgentAvatar avatarId={single.agent.avatarId} size={32} /></span>
          <span className="mc-role-details">
            <span className="my-item-title truncate">{single.agent.name}</span>
            <span className="my-item-description truncate">{single.modelName}</span>
          </span>
        </button>
      ) : roles.length > 0 && (
        <div className="mc-role-stack" ref={stackRef}>
          {visible.map(({ agent, label }) => (
            <Tooltip key={agent.id} label={label} side="bottom" wrap>
              <button type="button" className="mc-role" aria-label={agent.name} {...previewEvents(agent)}
                disabled={!onManage} onClick={() => inspectAgent(agent.id)}>
                <AgentAvatar avatarId={agent.avatarId} size={30} />
              </button>
            </Tooltip>
          ))}
          {remaining > 0 && (
            <Dropdown width={224} positionAnchorRef={stackRef} gap={8} onOpenChange={open => { if (!open) onPreview(null) }} trigger={({ open, toggle }) => (
              <button type="button" className="mc-role mc-role-more" aria-expanded={open}
                aria-label={`查看其余 ${remaining} 个关联角色`} onClick={toggle}>
                {remaining > 99 ? '99+' : `+${remaining}`}
              </button>
            )}>
              {close => (
                <div className="mc-pop-list my-scrollbar">
                  {roles.slice(visible.length).map(({ agent, label }) => (
                    <button key={agent.id} type="button" className="my-menu-item" title={label} disabled={!onManage}
                      {...previewEvents(agent)} onClick={() => { close(); inspectAgent(agent.id) }}>
                      <AgentAvatar avatarId={agent.avatarId} size={22} />
                      <span className="truncate">{agent.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </Dropdown>
          )}
        </div>
      )}
      {onManage && (
        <Tooltip label="管理角色" side="bottom">
          <button type="button" className="mc-roles-label" aria-label="管理角色" onClick={onManage}>
            <UsersRound size={15} />{!roles.length && '关联角色'}
          </button>
        </Tooltip>
      )}
    </section>
  )
}

export interface MachineRuntimeConsoleProps {
  onOpenModels?: () => void
  onOpenGateway?: () => void
  onOpenDaemonLogs?: () => void
  onManageAgents?: () => void
}

export function MachineRuntimeConsole({
  onOpenModels,
  onOpenDaemonLogs,
  onManageAgents
}: MachineRuntimeConsoleProps): JSX.Element {
  const active = useInteractionActive()
  const interactionSignal = useInteractionSignal()
  const pushToast = useApp((s) => s.pushToast)
  const settings = useApp((s) => s.settings)
  const saveSettings = useApp((s) => s.saveSettings)
  const snapshot = useCrux((s) => s.snapshot)
  const workspaceContext = useCrux((s) => s.workspaceContext)
  const sessions = useTaskExecutions((s) => s.sessions)
  const ensureExecutionsSubscribed = useTaskExecutions((s) => s.ensureSubscribed)

  const {
    defaultSlot,
    machineVisibility,
    allowedSpaceIds,
    conflictNotice,
    setDefaultSlot,
    setMachineVisibility,
    clearConflictNotice
  } = useLocalExecutionSlot(useShallow((s) => ({ defaultSlot: s.defaultSlot, machineVisibility: s.machineVisibility, allowedSpaceIds: s.allowedSpaceIds, conflictNotice: s.conflictNotice, setDefaultSlot: s.setDefaultSlot, setMachineVisibility: s.setMachineVisibility, clearConflictNotice: s.clearConflictNotice })))

  const {
    customRuntimes,
    runtimeLaunchConfigs,
    cleanupPolicy,
    keepAwake,
    upsertCustomRuntime,
    archiveCustomRuntime,
    setRuntimeLaunchConfig,
    setCleanupPolicy,
    setKeepAwake
  } = useCollaborationPlatform(useShallow((state) => ({
    customRuntimes: state.customRuntimes,
    runtimeLaunchConfigs: state.runtimeLaunchConfigs,
    cleanupPolicy: state.cleanupPolicy,
    keepAwake: state.keepAwake,
    upsertCustomRuntime: state.upsertCustomRuntime,
    archiveCustomRuntime: state.archiveCustomRuntime,
    setRuntimeLaunchConfig: state.setRuntimeLaunchConfig,
    setCleanupPolicy: state.setCleanupPolicy,
    setKeepAwake: state.setKeepAwake
  })))

  const [agents, setAgents] = useState<AcpAgentStatus[]>(getRuntimeInventorySnapshot)
  const [daemon, setDaemon] = useState<DaemonSummary | null>(null)
  const [daemonPendingAction, setDaemonPendingAction] = useState<'start' | 'stop' | 'restart' | null>(null)
  const daemonBusy = daemonPendingAction !== null
  const [daemonError, setDaemonError] = useState<string | null>(null)
  const [connections, setConnections] = useState<DesktopTeamConnection[]>([])
  const [checkingConnId, setCheckingConnId] = useState<string | null>(null)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [piChoice, setPiChoice] = useState<string>()
  const engineTarget = useApp(state => state.page === 'machines' && state.pageTarget?.kind === 'engine' ? state.pageTarget : null)
  const [searchQuery, setSearchQuery] = useState('')
  const [railSearchOpen, setRailSearchOpen] = useState(false)
  const railSearchButton = useRef<HTMLButtonElement>(null)
  const stageScroll = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const [statusFilter, setStatusFilter] = useState<'all' | 'attention'>('all')
  const [stageTab, setStageTab] = useState<'models' | 'env' | 'diag'>('models')
  const cartButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const tabListRef = useRef<HTMLDivElement | null>(null)
  const tabButtonRefs = useRef<Record<'models' | 'env' | 'diag', HTMLButtonElement | null>>({
    models: null,
    env: null,
    diag: null
  })
  const [tabSlider, setTabSlider] = useState<{ x: number; w: number; visible: boolean; animate: boolean }>({
    x: 0,
    w: 0,
    visible: false,
    animate: false
  })
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const [checkingRuntimeId, setCheckingRuntimeId] = useState<string | null>(null)
  const [rowError, setRowError] = useState<Record<string, string>>({})
  const [probeErrors, setProbeErrors] = useState<Record<string, { source: string; message: string }>>({})
  const [setupTasks, setSetupTasks] = useState<Record<string, SetupTaskView>>({})
  const [setupLastPhase, setSetupLastPhase] = useState<Record<string, AcpRuntimeSetupPhase>>({})
  const [setupLogsOpen, setSetupLogsOpen] = useState<Record<string, boolean>>({})
  const [setupNow, setSetupNow] = useState<number>(() => Date.now())
  const activeSetupCallRef = useRef<string | null>(null)
  const updateCenter = useAgentUpdateCenter()
  const [latencyHistory, setLatencyHistory] = useState<Record<string, RuntimeProbe[]>>({})
  const [sampleTime, setSampleTime] = useState<number | null>(null)
  const [focusSample, setFocusSample] = useState<number | null>(null)
  const [flashCmd, setFlashCmd] = useState(false)
  const commandTimer = useRef<number>()
  const [revealSecret, setRevealSecret] = useState(false)

  const [opsModalOpen, setOpsModalOpen] = useState(false)
  const [customModal, setCustomModal] = useState<CustomRuntimeConfig | 'new' | null>(null)
  const [manualModelDraft, setManualModelDraft] = useState('')
  const [modelSourceFilter, setModelSourceFilter] = useState<ModelSourceKind | 'all'>('all')
  const [modelSearchQuery, setModelSearchQuery] = useState('')
  const [effortPreview, setEffortPreview] = useState<{ modelId: string; index: number } | null>(null)
  const [hoverModelId, setHoverModelId] = useState<string | null>(null)
  const [previewAgentId, setPreviewAgentId] = useState<string | null>(null)
  const [addingModel, setAddingModel] = useState(false)
  const [savingDefaults, setSavingDefaults] = useState(false)
  /** The model just clicked, shown as chosen while it is being saved. */
  const [chosenModel, setChosenModel] = useState<{ runtimeId: string; modelId: string } | null>(null)
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  const [history, setHistory] = useState<Record<string, ModelHistory>>({})
  const [locatingModel, setLocatingModel] = useState(false)
  const modelListRef = useRef<HTMLDivElement>(null)
  const [seats] = useState<SeatMap>(() => new Map())
  useLayoutEffect(() => { seats.clear() })
  const [argDraft, setArgDraft] = useState('')
  const [envKeyDraft, setEnvKeyDraft] = useState('')
  const [envValDraft, setEnvValDraft] = useState('')
  const activeProjectRoot = useApp((s) => s.snapshot?.meta.root ?? '')
  const workOwner = useMemo(() => ({ project: activeProjectRoot }), [activeProjectRoot, workspaceContext.key, workspaceContext.actorId,
    workspaceContext.instanceId, workspaceContext.epoch, workspaceContext.authorizationRevision])
  const currentWorkOwner = useRef(workOwner)
  currentWorkOwner.current = workOwner
  const [workDirectory, setWorkDirectory] = useState<{ owner: typeof workOwner; root: string; error?: string }>()
  const workRoot = workDirectory?.owner === workOwner ? workDirectory.root : null
  useEffect(() => {
    if (!hasIpc || !active || workRoot !== null) return
    let current = true
    if (typeof api.conversationWorkRoot !== 'function') {
      setWorkDirectory({ owner: workOwner, root: workOwner.project })
      return
    }
    void api.conversationWorkRoot().then((res) => {
      if (current) setWorkDirectory(res.ok ? { owner: workOwner, root: res.root } : { owner: workOwner, root: '', error: res.error })
    }).catch((cause: unknown) => {
      if (current) setWorkDirectory({ owner: workOwner, root: '', error: cause instanceof Error ? cause.message : '无法读取本机对话目录' })
    })
    return () => { current = false }
  }, [active, workOwner, workRoot])
  const catalogRoot = workRoot ?? ''
  const daemonStopped = Boolean(hasIpc && daemon && !daemon.running && !daemonBusy)
  const catalogActive = active && hasIpc && Boolean(catalogRoot) && !daemonStopped && !daemonBusy
  const modelCatalog = useRuntimeSettingsCatalog(catalogRoot, catalogActive, agents, 'runtime-console')

  const liveRef = useRef(true)
  useEffect(() => active ? ensureExecutionsSubscribed() : undefined, [active, ensureExecutionsSubscribed])
  useEffect(() => {
    liveRef.current = true
    const unsub = subscribeRuntimeInventory(setAgents)
    return () => {
      liveRef.current = false
      unsub()
    }
  }, [])

  const inventory = useRuntimeInventoryRefresh({
    enabled: !daemonStopped,
    paused: pendingAction !== null,
    agents,
    isCurrent: () => liveRef.current,
    onChange: setAgents
  })

  const loadInfrastructure = useCallback(async (): Promise<void> => {
    if (!hasIpc) return
    try {
      const reply = await api.daemon?.status?.()
      let buildState: DaemonSummary['buildState']
      try {
        const recovery = await api.daemon?.inspectRecovery?.()
        if (recovery && typeof recovery === 'object' && 'ok' in recovery && recovery.ok && 'data' in recovery && recovery.data) {
          buildState = recovery.data.build
        }
      } catch { /* 旧版 preload 不支持 inspectRecovery 时忽略 */ }

      if (liveRef.current && reply && typeof reply === 'object' && 'ok' in reply && reply.ok && 'data' in reply && reply.data) {
        const info = reply.data as { running?: boolean; pid?: number | null; owner?: { pid?: number }; activeJobs?: number; state?: string }
        const running = info.running === true || info.state === 'running'
        const pid = typeof info.pid === 'number' ? info.pid : typeof info.owner?.pid === 'number' ? info.owner.pid : undefined
        setDaemon({
          running,
          pid,
          activeJobs: typeof info.activeJobs === 'number' ? info.activeJobs : 0,
          buildState,
          label: running ? (buildState === 'changed' ? '需重启更新' : '运行中') : '未启动'
        })
      } else if (liveRef.current) {
        setDaemon({ running: false, buildState, label: '已停止' })
      }
    } catch {
      if (liveRef.current) setDaemon({ running: false, label: '状态待检' })
    }
    try {
      const connReply = await api.teamDesktop?.connections?.()
      if (liveRef.current && connReply?.ok) {
        setConnections(connReply.value.filter((item) => item.state !== 'disconnected'))
      }
    } catch {
      // 未绑定远端团队服务时保持空列表
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void loadInfrastructure()
    if (!hasIpc || !api.teamDesktop?.onChanged) return
    return api.teamDesktop.onChanged(() => { void loadInfrastructure() })
  }, [active, loadInfrastructure])

  useDaemonRecoveryEffect(() => {
    void loadInfrastructure()
  }, active)

  useEffect(() => () => window.clearTimeout(commandTimer.current), [])
  const triggerCmdFlash = useCallback((): void => {
    window.clearTimeout(commandTimer.current)
    setFlashCmd(true)
    commandTimer.current = window.setTimeout(() => {
      if (liveRef.current) setFlashCmd(false)
    }, 460)
  }, [])

  const waitingForInventory = (inventory.reading || pendingAction === 'refresh') && !agents.length && !daemonStopped
  const previewInventory = waitingForInventory || Boolean(inventory.error && !agents.length && !daemonStopped)
  const zcodeAdapter = settings?.acp?.zcode?.adapter ?? 'bundled'
  const unifiedRuntimes = useMemo<UnifiedRuntimeItem[]>(() => {
    const builtins: UnifiedRuntimeItem[] = agents.filter(agent => agent.launchKind !== 'custom').map((agent) => {
      const id = runtimeInstanceId(agent)
      const details = runtimeSettingsState(agent, modelCatalog, settings?.acp?.runtimeDefaults?.[id]?.modelId)
      const updateAvailable = canInstallRuntime(agent) && (agent.available || agent.health === 'incompatible') && agent.updateStatus === 'available'
      const cliUpdateAvailable = Boolean(agent.cliUpdate && agent.cliUpdate.status === 'available' && agent.cliUpdate.latestVersion)
      const probeError = probeErrors[id]?.source === probeSource(agent) ? probeErrors[id].message : undefined
      const needsAttention = details.needsAttention || Boolean(probeError)
      const awaitingVerification = !details.modelReady && !needsAttention
      const community = id === 'zcode' && agent.launchKind === 'bundled' && zcodeAdapter === 'community'
      const rawCmd = community ? `${MANAGED_ADAPTERS.zcode.packageName}@${MANAGED_ADAPTERS.zcode.version}` : agent.executable || agent.command || id
      const binary = agent.executable ? agent.executable.split(/[\\/]/).at(-1) || id : extractBinaryLabel(rawCmd, id)
      const suffix = agent.adapterVersion ? `@${agent.adapterVersion.replace(/^v/, '')}` : ''
      return {
        id,
        brand: id === 'pi-acp' ? 'pi' : id,
        name: details.name,
        kind: 'builtin',
        protocolLabel: details.source,
        agent,
        details,
        probeError,
        awaitingVerification,
        needsAttention,
        updateAvailable,
        hasUpdate: updateAvailable || cliUpdateAvailable,
        version: agent.adapterVersion,
        railStatus: details.status,
        statusText: [details.source, details.detection, details.status].join(' · '),
        commandDisplay: rawCmd,
        binaryLabel: agent.launchKind === 'sdk' ? 'Pi SDK' : suffix && binary.endsWith(suffix) ? binary.slice(0, -suffix.length) : binary,
        nodeLabel: agent.nodePath ? middleTruncatePath(agent.nodePath, 26) : '未确认'
      }
    })
    if (previewInventory) {
      const overridden = new Set(settings?.acp?.agents?.map(agent => agent.id))
      const status = inventory.error ? '状态读取失败' : '正在读取本机状态…'
      const names = new Map<string, string>(builtinNames.map(([id, spec]) => [id, spec.name]))
      for (const driver of modelCatalog.instances) {
        if (driver.instanceId.startsWith('local-')) names.set(driver.instanceId, driver.displayName || driver.instanceId)
      }
      for (const [id, name] of names) {
        if (overridden.has(id)) continue
        const driver = modelCatalog.instances.find(instance => instance.instanceId === id)
        builtins.push({
          id, name: driver?.displayName?.trim() || name, brand: id === 'pi-acp' ? 'pi' : id,
          kind: 'builtin', protocolLabel: driver ? conversationSource(id, driver) : status,
          awaitingVerification: true, needsAttention: false, updateAvailable: false, hasUpdate: false,
          railStatus: status, statusText: status, commandDisplay: '', binaryLabel: '', nodeLabel: ''
        })
      }
    }
    const customs: UnifiedRuntimeItem[] = customRuntimes
      .filter((rt) => !rt.archived)
      .map((rt) => ({
        id: rt.id,
        brand: customRuntimeBrand(rt),
        name: rt.displayName,
        kind: 'custom',
        protocolLabel: '本机命令模板',
        custom: rt,
        awaitingVerification: true,
        needsAttention: !rt.command.trim(),
        updateAvailable: false,
        hasUpdate: false,
        railStatus: rt.command.trim() ? '仅命令模板' : '待补命令',
        statusText: '命令模板未登记为对话引擎',
        commandDisplay: rt.command,
        binaryLabel: extractBinaryLabel(rt.command, rt.displayName),
        nodeLabel: '本地命令'
      }))
    return [...builtins, ...customs]
  }, [agents, customRuntimes, modelCatalog.instances, modelCatalog.status, modelCatalog.error, probeErrors, settings?.acp, zcodeAdapter, previewInventory, inventory.error])

  const defaultRuntimeId = useMemo(() => {
    const id = resolveRuntimeInstanceId(defaultSlot.runtimeKind, defaultSlot.runtimeId)
    return unifiedRuntimes.find(item => item.id === id && item.kind === 'builtin')?.id ?? null
  }, [defaultSlot.runtimeId, defaultSlot.runtimeKind, unifiedRuntimes])

  useLayoutEffect(() => {
    if (active && engineTarget) {
      if (!unifiedRuntimes.some(item => item.id === engineTarget.id)) {
        if (waitingForInventory) return
        if (useApp.getState().consumePageTarget(engineTarget)) pushToast({ kind: 'warn', title: '该引擎已不可用' })
      } else if (selectedId !== engineTarget.id || searchQuery || statusFilter !== 'all') {
        setSearchQuery('')
        setRailSearchOpen(false)
        setStatusFilter('all')
        setSelectedId(engineTarget.id)
        return
      } else {
        if (useApp.getState().consumePageTarget(engineTarget)) {
          cartButtonRefs.current.get(engineTarget.id)?.scrollIntoView({ block: 'nearest' })
        }
        return
      }
    }
    if ((waitingForInventory && !defaultRuntimeId) || (selectedId && unifiedRuntimes.some((item) => item.id === selectedId))) return
    setSelectedId(defaultRuntimeId ?? unifiedRuntimes[0]?.id ?? null)
  }, [active, engineTarget, defaultRuntimeId, selectedId, unifiedRuntimes, pushToast, searchQuery, statusFilter, waitingForInventory])

  const selected = unifiedRuntimes.find(item => item.id === selectedId) ?? null
  const piSdk = unifiedRuntimes.find(item => item.id === 'pi')
  const piCli = unifiedRuntimes.find(item => item.id === 'pi-acp')
  const selectedPi = selected && (selected === piSdk || selected === piCli)
  const preferPiCli = defaultRuntimeId === 'pi-acp' || (defaultRuntimeId !== 'pi' && piCli?.agent?.available && !piSdk?.details?.modelReady)
  const piEntry = selectedPi ? selectedId : piChoice ?? (preferPiCli ? 'pi-acp' : 'pi')
  const showTemplates = templatesOpen || selected?.kind === 'custom'
  const templateCount = unifiedRuntimes.filter(item => item.kind === 'custom').length
  const listedRuntimes = useMemo(() => piSdk && piCli
    ? unifiedRuntimes.filter(item => item !== piCli).map(item => item === piSdk && piEntry === 'pi-acp' ? piCli : item)
    : unifiedRuntimes, [unifiedRuntimes, piSdk, piCli, piEntry])
  const filteredRuntimes = useMemo(() => {
    const tokens = searchQuery.normalize('NFKC').trim().toLowerCase().split(/\s+/)
    const items = searchQuery.trim() ? unifiedRuntimes : listedRuntimes
    return items.filter((item) => {
      if (item.kind === 'custom' && !showTemplates && !searchQuery.trim() && statusFilter === 'all') return false
      if (statusFilter === 'attention' && !item.needsAttention) return false
      const model = defaultModelName(item, settings?.acp?.runtimeDefaults)
      const names = `${item.name} ${item.id} ${item.protocolLabel} ${item.commandDisplay} ${model}`.normalize('NFKC').toLowerCase()
      return tokens.every(token => names.includes(token))
    })
  }, [searchQuery, settings?.acp?.runtimeDefaults, statusFilter, unifiedRuntimes, listedRuntimes, showTemplates])

  const attentionCount = listedRuntimes.filter((item) => item.needsAttention).length
  const activeRunCount = sessions.filter((session) => isActiveTaskExecutionStatus(session.status)).length
  const activeConnections = connections.filter((item) => item.state === 'active' && !item.accessLocked)
  const availableSpaces = snapshot?.spaces.filter((space) => !space.archived) ?? []
  const machineTitle = activeConnections[0]?.deviceName || workspaceContext.projectName || '本机'

  const recordProbe = (id: string, agents: AcpAgentStatus[] | undefined, previousAgent: AcpAgentStatus | undefined, ms: number | null, error?: string): void => {
    const result = agents?.find(agent => (agent.runtimeId ?? agent.id) === id)?.verification
    if (!liveRef.current || !result || result.ok !== (ms !== null) || result.checkedAt === previousAgent?.verification?.checkedAt) return
    const sample = { at: result.checkedAt, ms, error }
    setLatencyHistory(previous => {
      const samples = previous[id] ?? []
      const continuous = samples.at(-1)?.at === (previousAgent?.verification ?? previousAgent?.lastVerification)?.checkedAt
      return { ...previous, [id]: [...(continuous ? samples.slice(-39) : []), sample] }
    })
  }

  const testRuntime = async (agent: AcpAgentStatus, current: () => boolean) => {
    const id = runtimeInstanceId(agent)
    setProbeErrors(previous => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    const started = performance.now()
    let result: Awaited<ReturnType<typeof api.acpRuntimeTestConnection>>
    try {
      result = await api.acpRuntimeTestConnection(id)
    } catch (cause) {
      result = { ok: false, error: cause instanceof Error ? cause.message : '连接检测异常，请重试' }
    }
    const elapsed = Math.round(performance.now() - started)
    if (!current()) return
    const updated = result.agents?.find(item => runtimeInstanceId(item) === id)
    const message = !result.ok || !result.probe?.ok
      ? normalizeFeedbackDiagnostic(result.probe?.error || result.error || '未收到有效的 ACP 握手结果，请重试')
      : !updated?.verification?.ok ? '未取得当前配置的握手记录，请重新检测' : undefined
    if (message) {
      setProbeErrors(previous => ({ ...previous, [id]: { source: probeSource(updated ?? agent), message } }))
    }
    recordProbe(id, result.agents, agent, message ? null : elapsed, message)
    return { agents: updated ? result.agents : undefined, message }
  }

  const handleGlobalRefresh = async (): Promise<void> => {
    if (pendingAction) return
    inventory.invalidate()
    setPendingAction('refresh')
    let source = getRuntimeInventorySnapshot()
    const current = (): boolean => liveRef.current && !interactionSignal?.aborted && currentWorkOwner.current === workOwner
      && document.visibilityState === 'visible' && source === getRuntimeInventorySnapshot()
    try {
      if (!hasIpc) {
        pushToast({ kind: 'info', title: '当前为浏览器预览模式，无法执行本机探测' })
        return
      }
      const res = await api.acpRuntimeRefresh()
      if (!current()) return
      if (!res.ok || !res.agents) throw new Error(res.error ?? '未取得引擎列表')
      source = res.agents
      publishRuntimeInventorySnapshot(source)
      const failures: string[] = []
      // The explicit scan visits one engine at a time. Each response can replace the list.
      for (const candidate of res.agents) {
        if (!current()) return
        const id = runtimeInstanceId(candidate)
        const agent = source.find(item => runtimeInstanceId(item) === id)
        if (!agent || !canTestRuntime(agent) || runtimeConnectionState(agent) !== 'detected'
          || !['managed', 'native', 'bundled'].includes(agent.launchKind ?? '')) continue
        setCheckingRuntimeId(id)
        const checked = await testRuntime(agent, current)
        if (!checked || !current()) return
        if (checked.message) failures.push(agent.name)
        if (checked.agents) {
          source = checked.agents
          publishRuntimeInventorySnapshot(source)
        }
      }
      setCheckingRuntimeId(null)
      await loadInfrastructure()
      if (current()) pushToast(failures.length
        ? { kind: 'error', title: '部分引擎未通过连接验证', body: failures.join('、') }
        : { kind: 'success', title: '本机引擎检测完成' })
    } catch (error) {
      if (current()) pushToast({ kind: 'error', title: '探测未完成', body: error instanceof Error ? error.message : '请稍后重试' })
    } finally {
      if (liveRef.current) {
        setCheckingRuntimeId(null)
        setPendingAction(null)
      }
    }
  }

  const handleTestConnection = async (item: UnifiedRuntimeItem): Promise<void> => {
    if (!hasIpc || pendingAction || !item.agent || !canTestRuntime(item.agent)) return
    inventory.invalidate()
    const source = getRuntimeInventorySnapshot()
    const current = (): boolean => liveRef.current && !interactionSignal?.aborted && currentWorkOwner.current === workOwner
      && source === getRuntimeInventorySnapshot()
    setPendingAction(`test:${item.id}`)
    try {
      const res = await testRuntime(item.agent, current)
      if (!res || !current()) return
      if (res.agents) publishRuntimeInventorySnapshot(res.agents)
      if (res.message && currentEngine.current !== item.id) pushToast({ kind: 'error', title: `${item.name} 连接检测失败`, body: res.message })
    } finally {
      if (liveRef.current) setPendingAction(null)
    }
  }

  const syncSetupStatus = useCallback(async (targetId?: string): Promise<AcpRuntimeSetupProgress[]> => {
    if (!hasIpc || typeof api.acpRuntimeSetupStatus !== 'function') return []
    try {
      const reply = await api.acpRuntimeSetupStatus(targetId)
      if (!reply?.ok || !Array.isArray(reply.tasks)) {
        if (targetId && liveRef.current) {
          setSetupTasks((prev) => {
            const cur = prev[targetId]
            if (!cur || cur.state !== 'running' || cur.fallbackLocal) return prev
            return { ...prev, [targetId]: { ...cur, fallbackLocal: true } }
          })
        }
        return []
      }
      if (!liveRef.current) return reply.tasks
      if (reply.tasks.length > 0) {
        setSetupTasks((prev) => {
          const next = { ...prev }
          for (const task of reply.tasks!) {
            const existing = prev[task.runtimeId]
            // 保留本地已确认的终态（含 outcome/commandId），仅在后台仍在运行或更新更晚时覆盖
            if (existing && existing.state !== 'running' && task.state !== 'running' && (existing.finishedAt ?? 0) > (task.finishedAt ?? 0)) {
              continue
            }
            next[task.runtimeId] = { ...task, fallbackLocal: false }
          }
          return next
        })
        setSetupLastPhase((prev) => {
          let changed = false
          const next = { ...prev }
          for (const task of reply.tasks!) {
            if (task.phase !== 'failed' && task.phase !== 'succeeded' && next[task.runtimeId] !== task.phase) {
              next[task.runtimeId] = task.phase
              changed = true
            }
          }
          return changed ? next : prev
        })
      }
      return reply.tasks
    } catch {
      if (targetId && liveRef.current) {
        setSetupTasks((prev) => {
          const cur = prev[targetId]
          if (!cur || cur.state !== 'running' || cur.fallbackLocal) return prev
          return { ...prev, [targetId]: { ...cur, fallbackLocal: true } }
        })
      }
      return []
    }
  }, [])

  // 首次进入页面时恢复后台可能正在进行的安装/升级进度（例如切换模块或重启窗口后）
  useEffect(() => {
    if (!active || !hasIpc || typeof api.acpRuntimeSetupStatus !== 'function') return
    let current = true
    void syncSetupStatus().then((tasks) => {
      if (!current || !liveRef.current) return
      const running = tasks.find((task) => task.state === 'running')
      if (running) {
        setPendingAction((prev) => prev ?? `setup:${running.runtimeId}`)
      }
    })
    return () => { current = false }
  }, [active, syncSetupStatus])

  useEffect(() => {
    const request = updateCenter.focusRuntimeRequest
    if (!active || !request) return
    setSelectedId(request.runtimeId)
    consumeFocusRuntimeRequest(request.nonce)
  }, [active, updateCenter.focusRuntimeRequest])

  const activeSetupRuntimeId = useMemo(() => {
    if (pendingAction?.startsWith('setup:')) return pendingAction.slice('setup:'.length)
    return Object.values(setupTasks).find((task) => task.state === 'running')?.runtimeId
      ?? updateCenter.activeTasks.find((task) => task.state === 'running')?.targetId
      ?? null
  }, [pendingAction, setupTasks, updateCenter.activeTasks])

  // 仅当存在运行中的升级/安装任务时驱动等宽秒表与后台阶段轮询
  useEffect(() => {
    if (!active || !activeSetupRuntimeId) return
    setSetupNow(Date.now())
    const clock = window.setInterval(() => {
      if (liveRef.current) setSetupNow(Date.now())
    }, 1000)
    const poll = window.setInterval(() => {
      void syncSetupStatus(activeSetupRuntimeId).then(async (tasks) => {
        const matched = tasks.find((task) => task.runtimeId === activeSetupRuntimeId)
        if (!matched || matched.state === 'running' || !liveRef.current) return
        // 如果该任务并非当前组件主动 await 的调用（例如切页或重挂恢复），结束后自动同步引擎清单并释放锁定态
        if (activeSetupCallRef.current === activeSetupRuntimeId) return
        setPendingAction((prev) => (prev === `setup:${activeSetupRuntimeId}` ? null : prev))
        const discovered = await api.acpAgents().catch(() => null)
        if (discovered?.ok && discovered.agents && liveRef.current) setAgents(discovered.agents)
      })
    }, 450)
    return () => {
      window.clearInterval(clock)
      window.clearInterval(poll)
    }
  }, [active, activeSetupRuntimeId, syncSetupStatus])

  const changeZcodeAdapter = async (adapter: 'bundled' | 'community'): Promise<void> => {
    if (!hasIpc || pendingAction || daemonStopped || interactionSignal?.aborted) return
    const isCurrent = (): boolean => liveRef.current && !interactionSignal?.aborted && currentWorkOwner.current === workOwner
    const community = adapter === 'community'
    if (community && settings?.acp?.runtimeDefaults?.zcode?.args?.length) {
      pushToast({ kind: 'error', title: '社区适配器不支持附加参数', body: '请先移除 ZCode 的附加参数，再切换适配器。' })
      return
    }
    const spec = MANAGED_ADAPTERS.zcode
    const accepted = await confirmDialog({
      title: community ? '使用 ZCode 社区适配器？' : '切回 ZCode 内置适配器？',
      message: (community
        ? `Crux 会在应用目录安装 ${spec.packageName}@${spec.version}。这个第三方程序会使用本机 ZCode 登录和项目目录，连接官方服务。`
        : '') + '切换后请重新获取模型。原会话和角色保留原绑定，可能需要切回才能继续。',
      confirmText: community ? '安装并使用' : '切回内置'
    }, interactionSignal)
    if (!accepted || !isCurrent() || currentEngine.current !== 'zcode' || activeSetupCallRef.current) return
    inventory.invalidate()
    activeSetupCallRef.current = 'zcode'
    setPendingAction(community ? 'setup:zcode' : 'adapter:zcode')
    try {
      if (community) {
        const result = await api.acpRuntimeSetup('zcode')
        await syncSetupStatus('zcode')
        if (!result.ok) throw new Error(result.error ?? '社区适配器安装未完成')
      }
      if (!isCurrent()) return
      const acp = useApp.getState().settings?.acp
      const current = acp?.zcode
      if ((current?.adapter ?? 'bundled') !== zcodeAdapter || community && acp?.runtimeDefaults?.zcode?.args?.length) {
        throw new Error('适配器设置已变化，请重新选择')
      }
      if (!await saveSettings({ acp: { zcode: { ...current, adapter } } })) return
      if (!isCurrent()) return
      const snapshot = getRuntimeInventorySnapshot()
      const revision = useApp.getState().settingsRevision
      const result = await api.acpAgents()
      if (!isCurrent() || revision !== useApp.getState().settingsRevision || snapshot !== getRuntimeInventorySnapshot()) return
      if (!result.ok || !result.agents) throw new Error(result.error ?? '设置已保存，请重新探测引擎')
      if (useApp.getState().settings?.acp?.zcode?.adapter === adapter) {
        publishRuntimeInventorySnapshot(result.agents)
        setProbeErrors(previous => { const next = { ...previous }; delete next.zcode; return next })
        pushToast({ kind: 'success', title: `已选择${community ? '社区' : '内置'}适配器，请重新获取模型` })
      }
    } catch (cause) {
      if (isCurrent()) pushToast({ kind: 'error', title: 'ZCode 适配器切换未完成', body: cause instanceof Error ? cause.message : '请重新探测' })
    } finally {
      activeSetupCallRef.current = null
      if (liveRef.current) setPendingAction(null)
    }
  }

  const handleSetupRuntime = async (item: UnifiedRuntimeItem): Promise<void> => {
    if (item.id === 'zcode') return changeZcodeAdapter('community')
    if (!hasIpc || pendingAction || !item.agent || !canInstallRuntime(item.agent)) return
    const intent: 'install' | 'upgrade' = item.updateAvailable ? 'upgrade' : 'install'
    const startedAt = Date.now()
    activeSetupCallRef.current = item.id
    setPendingAction(`setup:${item.id}`)
    setSetupNow(startedAt)
    setRowError((prev) => { const next = { ...prev }; delete next[item.id]; return next })
    setSetupLastPhase((prev) => ({ ...prev, [item.id]: 'checking_env' }))
    setSetupTasks((prev) => ({
      ...prev,
      [item.id]: {
        runtimeId: item.id,
        intent,
        state: 'running',
        phase: 'checking_env',
        phaseLabel: intent === 'upgrade' ? '正在连接后台服务准备升级…' : '正在连接后台服务准备安装…',
        detail: item.agent?.latestVersion
          ? `目标版本 v${item.agent.latestVersion}`
          : '正在核验 Node.js 与 npm 运行环境',
        currentVersion: item.version,
        targetVersion: item.agent?.latestVersion,
        startedAt,
        updatedAt: startedAt,
        logs: []
      }
    }))
    try {
      const res = await api.acpRuntimeSetup(item.id)
      const latestSnapshots = await syncSetupStatus(item.id)
      const latestBackend = latestSnapshots.find((task) => task.runtimeId === item.id)
      const finishedAt = Date.now()

      if (res.outcome === 'unknown') {
        const msg = res.error ?? '后台返回了未确认结果，请先点击「探测」核对当前版本，确认前不要重复升级。'
        if (liveRef.current) {
          setSetupTasks((prev) => ({
            ...prev,
            [item.id]: {
              ...(latestBackend ?? prev[item.id]),
              runtimeId: item.id,
              intent,
              state: 'failed',
              phase: 'failed',
              phaseLabel: '操作结果未确认',
              outcome: 'unknown',
              commandId: res.commandId,
              error: msg,
              pid: undefined,
              startedAt: latestBackend?.startedAt ?? prev[item.id]?.startedAt ?? startedAt,
              updatedAt: finishedAt,
              finishedAt,
              logs: latestBackend?.logs ?? prev[item.id]?.logs ?? []
            }
          }))
        }
        pushToast({ kind: 'warn', title: `${item.name} 状态待核对`, body: msg })
        return
      }

      let nextAgents = res.agents
      if (res.ok && !nextAgents) {
        const discovered = await api.acpAgents().catch(() => null)
        if (discovered?.ok && discovered.agents) nextAgents = discovered.agents
      }
      if (nextAgents && liveRef.current) setAgents(nextAgents)

      if (!res.ok) {
        const msg = res.error ?? (intent === 'upgrade' ? '升级未完成，请检查网络或 npm 镜像配置后重试' : '安装未完成，请检查网络或运行环境后重试')
        if (liveRef.current) {
          setRowError((prev) => ({ ...prev, [item.id]: msg }))
          setSetupTasks((prev) => ({
            ...prev,
            [item.id]: {
              ...(latestBackend ?? prev[item.id]),
              runtimeId: item.id,
              intent,
              state: 'failed',
              phase: 'failed',
              phaseLabel: intent === 'upgrade' ? '升级失败' : '安装失败',
              outcome: res.outcome === 'not-admitted' ? 'not-admitted' : undefined,
              commandId: res.commandId,
              error: msg,
              pid: undefined,
              startedAt: latestBackend?.startedAt ?? prev[item.id]?.startedAt ?? startedAt,
              updatedAt: finishedAt,
              finishedAt,
              logs: latestBackend?.logs ?? prev[item.id]?.logs ?? []
            }
          }))
        }
        pushToast({ kind: 'error', title: `${item.name} ${intent === 'upgrade' ? '升级失败' : '安装失败'}`, body: msg })
        return
      }

      const updatedAgent = nextAgents?.find((agent) => (agent.runtimeId ?? agent.id) === item.id)
      const finalVersion = updatedAgent?.adapterVersion ?? latestBackend?.targetVersion ?? item.agent?.latestVersion
      const successDetail = intent === 'upgrade' && item.version && finalVersion && item.version !== finalVersion
        ? `已从 v${item.version} 升级至 v${finalVersion}`
        : finalVersion
          ? `当前版本 v${finalVersion}`
          : '已完成更新并同步引擎状态'
      if (liveRef.current) {
        setSetupTasks((prev) => ({
          ...prev,
          [item.id]: {
            ...(latestBackend ?? prev[item.id]),
            runtimeId: item.id,
            intent,
            state: 'succeeded',
            phase: 'succeeded',
            phaseLabel: intent === 'upgrade' ? '升级已完成' : '安装已完成',
            detail: successDetail,
            currentVersion: latestBackend?.currentVersion ?? item.version,
            targetVersion: finalVersion,
            error: undefined,
            pid: undefined,
            startedAt: latestBackend?.startedAt ?? prev[item.id]?.startedAt ?? startedAt,
            updatedAt: finishedAt,
            finishedAt,
            logs: latestBackend?.logs ?? prev[item.id]?.logs ?? []
          }
        }))
      }
      pushToast({
        kind: 'success',
        title: intent === 'upgrade' && finalVersion ? `${item.name} 已升级至 v${finalVersion}` : `${item.name} 已完成${intent === 'upgrade' ? '升级' : '安装'}`
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : '后台安装或升级请求异常，请查看服务日志后重试'
      const finishedAt = Date.now()
      if (liveRef.current) {
        setRowError((prev) => ({ ...prev, [item.id]: msg }))
        setSetupTasks((prev) => ({
          ...prev,
          [item.id]: {
            ...(prev[item.id] ?? { runtimeId: item.id, intent, startedAt, logs: [] }),
            runtimeId: item.id,
            intent,
            state: 'failed',
            phase: 'failed',
            phaseLabel: intent === 'upgrade' ? '升级请求异常' : '安装请求异常',
            error: msg,
            pid: undefined,
            updatedAt: finishedAt,
            finishedAt
          }
        }))
      }
      pushToast({ kind: 'error', title: `${item.name} 操作异常`, body: msg })
    } finally {
      if (activeSetupCallRef.current === item.id) activeSetupCallRef.current = null
      if (liveRef.current) setPendingAction(null)
    }
  }

  const handleDismissSetupTask = (runtimeId: string): void => {
    dismissAgentUpdateTask(runtimeId)
    setSetupTasks((prev) => {
      const cur = prev[runtimeId]
      if (!cur || cur.state === 'running') return prev
      const next = { ...prev }
      delete next[runtimeId]
      return next
    })
    setSetupLogsOpen((prev) => {
      if (!(runtimeId in prev)) return prev
      const next = { ...prev }
      delete next[runtimeId]
      return next
    })
  }

  const handlePickPath = async (item: UnifiedRuntimeItem): Promise<void> => {
    if (!hasIpc || pendingAction || item.kind !== 'builtin') return
    setPendingAction(`path:${item.id}`)
    try {
      const res = await api.acpRuntimePathPick(item.id)
      if (!liveRef.current || interactionSignal?.aborted) return
      if (res.agents) publishRuntimeInventorySnapshot(res.agents)
      if (!res.cancelled && res.ok) {
        setLatencyHistory(previous => ({ ...previous, [item.id]: [] }))
        triggerCmdFlash()
        pushToast({ kind: 'success', title: `${item.name} 可执行路径已更新` })
      } else if (!res.cancelled && !res.ok) {
        pushToast({ kind: 'error', title: '路径更新失败', body: res.error ?? '请重新选择可执行文件' })
      }
    } catch (error) {
      if (liveRef.current && !interactionSignal?.aborted) pushToast({ kind: 'error', title: '路径更新失败', body: error instanceof Error ? error.message : '请重试' })
    } finally {
      if (liveRef.current) setPendingAction(null)
    }
  }

  const handlePickGlobalNode = async (): Promise<void> => {
    if (!hasIpc || pendingAction) return
    setPendingAction('node')
    try {
      const res = await api.acpRuntimeNodePick()
      if (!liveRef.current || interactionSignal?.aborted) return
      if (res.agents) publishRuntimeInventorySnapshot(res.agents)
      if (!res.cancelled && res.ok) pushToast({ kind: 'success', title: '全局 Node 路径已更新' })
      if (!res.cancelled && !res.ok) pushToast({ kind: 'error', title: 'Node 路径更新失败', body: res.error ?? '请重新选择 Node' })
    } catch (error) {
      if (liveRef.current && !interactionSignal?.aborted) pushToast({ kind: 'error', title: 'Node 路径更新失败', body: error instanceof Error ? error.message : '请重试' })
    } finally {
      if (liveRef.current) setPendingAction(null)
    }
  }

  const handleDaemonAction = async (action: 'start' | 'restart' | 'stop'): Promise<void> => {
    if (!hasIpc || !api.daemon || daemonBusy) return
    const runningWorkCount = Math.max(daemon?.activeJobs ?? 0, activeRunCount)
    if ((action === 'stop' || action === 'restart') && runningWorkCount > 0) {
      const ok = await confirmDialog({
        title: action === 'stop' ? '停止本机后台服务？' : '重启本机后台服务？',
        message: action === 'stop'
          ? `当前检测到 ${runningWorkCount} 个运行中的后台任务，停止将中断它们，可随时在此重新启动。`
          : `当前检测到 ${runningWorkCount} 个运行中的后台任务，重启会先安全停止旧进程再加载新版本。`,
        confirmText: action === 'stop' ? '停止任务并关闭服务' : '停止任务并重启',
        danger: true
      })
      if (!ok) return
    }
    setDaemonPendingAction(action)
    setDaemonError(null)
    let succeeded = false
    try {
      const reply = action === 'start'
        ? await api.daemon.start()
        : action === 'stop'
          ? await api.daemon.stop()
          : api.daemon.switchNow
            ? await api.daemon.switchNow({ force: true })
            : await api.daemon.restart()
      const failed = !reply || typeof reply !== 'object' || ('ok' in reply && !reply.ok)
      if (failed) {
        const message = formatDaemonActionError(
          reply && typeof reply === 'object' && 'error' in reply ? String(reply.error ?? '') : ''
        )
        if (liveRef.current) setDaemonError(message)
        pushToast({ kind: 'error', title: '守护进程操作失败', body: message })
      } else {
        succeeded = true
        setRowError({})
        if (liveRef.current) {
          if (action === 'stop') {
            setDaemon({ running: false, activeJobs: 0, buildState: undefined, label: '已停止' })
          } else {
            const info = ('data' in reply && reply.data && typeof reply.data === 'object'
              ? reply.data
              : null) as { running?: boolean; pid?: number | null; owner?: { pid?: number }; activeJobs?: number; activeCount?: number; state?: string; phase?: string } | null
            const running = info ? (info.running === true || info.state === 'running' || info.phase === 'ready') : true
            const pid = info
              ? (typeof info.pid === 'number' ? info.pid : typeof info.owner?.pid === 'number' ? info.owner.pid : undefined)
              : undefined
            setDaemon({
              running,
              pid,
              activeJobs: typeof info?.activeJobs === 'number' ? info.activeJobs : (typeof info?.activeCount === 'number' ? info.activeCount : 0),
              buildState: running ? 'current' : undefined,
              label: running ? '运行中' : '未启动'
            })
          }
        }
        pushToast({
          kind: 'success',
          title: action === 'start' ? '本机后台服务已启动' : action === 'stop' ? '本机后台服务已停止' : '本机后台服务已重启并加载最新版本'
        })
      }
    } catch (error) {
      const message = formatDaemonActionError(error instanceof Error ? error.message : String(error))
      if (liveRef.current) setDaemonError(message)
      pushToast({ kind: 'error', title: '守护进程操作失败', body: message })
    } finally {
      if (liveRef.current) setDaemonPendingAction(null)
    }
    if (succeeded && action !== 'stop') {
      void (async () => {
        const refreshed = await api.acpAgents().catch(() => null)
        if (refreshed?.agents && liveRef.current) setAgents(refreshed.agents)
        if (catalogRoot) {
          void modelCatalog.refresh(true)
        }
        await loadInfrastructure().catch(() => undefined)
      })()
    } else if (!succeeded) {
      void loadInfrastructure().catch(() => undefined)
    }
  }

  const handleHeartbeat = async (connectionId: string): Promise<void> => {
    if (!hasIpc || !api.teamDesktop || checkingConnId) return
    setCheckingConnId(connectionId)
    try {
      const reply = await api.teamDesktop.heartbeat(connectionId)
      pushToast(reply.ok ? { kind: 'success', title: '设备通道心跳核对通过' } : { kind: 'error', title: '心跳核对失败', body: reply.error })
      await loadInfrastructure()
    } finally {
      if (liveRef.current) setCheckingConnId(null)
    }
  }

  /** Saves run one after another, each on top of what the previous one stored. */
  const persistBuiltinDefaults = (item: UnifiedRuntimeItem, patch: Partial<AcpRuntimeDefaults>): Promise<boolean> => {
    const saved = saveQueue.current.then(() => storeBuiltinDefaults(item, patch))
    saveQueue.current = saved.catch(() => undefined)
    return saved
  }

  const storeBuiltinDefaults = async (
    item: UnifiedRuntimeItem,
    patch: Partial<AcpRuntimeDefaults>
  ): Promise<boolean> => {
    if (item.kind !== 'builtin') return false
    const launchChanges = 'args' in patch || 'env' in patch
    const current = useApp.getState().settings?.acp?.runtimeDefaults?.[item.id] ?? {}
    const merged: AcpRuntimeDefaults = { ...current, ...patch }
    const err = runtimeConfigError(merged, item.agent?.launchKind)
    if (err) {
      pushToast({ kind: 'error', title: '配置校验未通过', body: err })
      return false
    }
    const cleaned = cleanRuntimeConfig(merged, { launchKind: item.agent?.launchKind })
    const nextDefaults: AcpRuntimeDefaults = {
      ...(cleaned.modelId ? { modelId: cleaned.modelId } : {}),
      ...(cleaned.env?.length ? { env: cleaned.env } : {}),
      ...(cleaned.args?.length ? { args: cleaned.args } : {})
    }
    if (!hasIpc) {
      triggerCmdFlash()
      pushToast({ kind: 'info', title: '预览模式下已更新当前视图状态' })
      return true
    }
    if (launchChanges) setSavingDefaults(true)
    try {
      if (!await saveSettings({ acp: { runtimeDefaults: { [item.id]: nextDefaults } } })) return false
      triggerCmdFlash()
      return true
    } catch (cause) {
      pushToast({ kind: 'error', title: '保存配置失败', body: cause instanceof Error ? cause.message : '请稍后重试' })
      return false
    } finally {
      if (launchChanges && liveRef.current) setSavingDefaults(false)
    }
  }

  const handleSetPrimary = (item: UnifiedRuntimeItem): void => {
    if (!item.details?.modelReady || item.details.refreshing || daemonStopped) return
    setDefaultSlot({ runtimeKind: toCruxRuntimeKind(item.id), runtimeId: item.id, model: 'follow-runtime' })
    pushToast({ kind: 'success', title: `已将「${item.name}」设为默认主力引擎` })
  }

  const toggleAllowedSpace = (spaceId: string): void => {
    const next = allowedSpaceIds.includes(spaceId)
      ? allowedSpaceIds.filter((id) => id !== spaceId)
      : [...allowedSpaceIds, spaceId]
    setMachineVisibility('spaces', next)
  }

  const selectedBuiltinDefaults = selected?.kind === 'builtin' ? settings?.acp?.runtimeDefaults?.[selected.id] : undefined
  const communityZcode = selected?.id === 'zcode' && selected.agent?.launchKind === 'bundled' && zcodeAdapter === 'community'
  const selectedLaunchCfg = selected ? runtimeLaunchConfigs[selected.id] : undefined
  const selectedIsolation: IsolationMode = selectedLaunchCfg?.isolationMode ?? (selected?.agent?.launchKind === 'sdk' ? 'in_place' : 'worktree')

  const selectedModelId = useMemo(() => {
    if (!selected) return ''
    if (selected.kind === 'custom') return selected.custom?.manualModels[0] ?? ''
    if (chosenModel?.runtimeId === selected.id) return chosenModel.modelId
    return selectedBuiltinDefaults?.modelId ?? ''
  }, [selected, selectedBuiltinDefaults?.modelId, chosenModel])

  const selectedArgs = useMemo<AcpProfileArg[]>(() => {
    if (!selected) return []
    if (selected.kind === 'custom') {
      return (selected.custom?.args ?? []).map((token) => ({ name: token, value: '' }))
    }
    return selectedBuiltinDefaults?.args ?? []
  }, [selected, selectedBuiltinDefaults?.args])

  const selectedEnv = useMemo<AcpProfileEnvVar[]>(() => {
    if (!selected) return []
    if (selected.kind === 'custom') return selected.custom?.env ?? []
    return selectedBuiltinDefaults?.env ?? []
  }, [selected, selectedBuiltinDefaults?.env])

  const previewing = selected?.kind === 'builtin' && !selected.agent
  const previewDriver = previewing ? modelCatalog.instances.find(instance => instance.instanceId === selected.id) : undefined
  const selectedDriverInstanceId = (selected?.details?.driver ?? previewDriver)?.instanceId

  useLayoutEffect(() => {
    setModelSourceFilter('all')
    setModelSearchQuery('')
    setManualModelDraft('')
    setAddingModel(false)
    setArgDraft('')
    setEnvKeyDraft('')
    setEnvValDraft('')
    setRevealSecret(false)
    setFocusSample(null)
    setLocatingModel(false)
    if (stageScroll.current) stageScroll.current.scrollTop = 0
  }, [selected?.id])

  useLayoutEffect(() => {
    setEffortPreview(null)
    setHoverModelId(null)
    setPreviewAgentId(null)
    setSampleTime(null)
  }, [selected?.id, stageTab])

  useEffect(() => {
    if (!active) setPreviewAgentId(null)
  }, [active])

  const locateModel = (): void => {
    setModelSearchQuery('')
    setModelSourceFilter('all')
    setStageTab('models')
    setLocatingModel(true)
  }

  useEffect(() => {
    if (attentionCount === 0 && statusFilter === 'attention') {
      setStatusFilter('all')
    }
  }, [attentionCount, statusFilter])

  const closeRailSearch = (): void => {
    setSearchQuery('')
    setRailSearchOpen(false)
    railSearchButton.current?.focus()
  }

  const details = selected?.details
  const previewRead = previewDriver?.read
  const selectedDescriptor = details?.descriptor ?? (previewRead?.status === 'ready' && !previewRead.descriptor.provisional
    ? previewRead.descriptor : undefined)
  const previewMissing = previewDriver ? !previewRead && ['pi', 'codex', 'claudeCode'].includes(previewDriver.driverKind) : details?.canRead && !details.driver?.read
  useEffect(() => {
    if (catalogActive && previewMissing && selectedDriverInstanceId) void modelCatalog.ensure(selectedDriverInstanceId)
  }, [catalogActive, previewMissing, modelCatalog.ensure, selectedDriverInstanceId])

  const modelCatalogError = details?.error ?? (details && workDirectory?.owner === workOwner ? workDirectory.error : undefined)
  const modelCatalogDaemonOffline = daemonStopped || (!selectedDescriptor && isDaemonUnavailableMessage(modelCatalogError))
  const refreshingCatalog = details?.refreshing
  const isModelCatalogLoading = previewing ? waitingForInventory && !selectedDescriptor : Boolean(details && (details.loading || workRoot === null && hasIpc))
  const needsLiveCatalog = !modelCatalogDaemonOffline && details?.canRead && !selectedDescriptor

  const handleRefreshModelCatalog = async (): Promise<void> => {
    if (!catalogActive || interactionSignal?.aborted || isModelCatalogLoading || refreshingCatalog) return
    if (selectedDriverInstanceId && details?.canRead) {
      await modelCatalog.ensure(selectedDriverInstanceId, true)
    } else if (!selectedDriverInstanceId) {
      await modelCatalog.refresh(true)
    }
  }

  const selectedModelCards = useMemo<ModelCatalogCardItem[]>(() => {
    if (!selected) return []
    const items: ModelCatalogCardItem[] = []
    const seen = new Set<string>()
    const effortByModel = new Map<string, { choices: ModelEffortChoice[]; defaultEffort?: string }>()
    if (selectedDescriptor) {
      for (const opt of selectedDescriptor.options) {
        if ((opt.category !== 'reasoning' && !(opt.category === 'thought_level' && opt.turnSelectable)) || opt.choices.length === 0) continue
        const normalized = normalizeEffortChoices(opt.choices)
        const def = typeof opt.current === 'string' ? opt.current : undefined
        if (opt.modelId) effortByModel.set(opt.modelId, { choices: normalized, defaultEffort: def })
        else if (opt.id.endsWith(':effort')) effortByModel.set(opt.id.slice(0, -':effort'.length), { choices: normalized, defaultEffort: def })
      }
    }

    const pushItem = (item: ModelCatalogCardItem): void => {
      if (!item.id.trim() || seen.has(item.id)) return
      seen.add(item.id)
      const effort = effortByModel.get(item.id)
      items.push({ ...item, effortChoices: effort?.choices, defaultEffort: effort?.defaultEffort })
    }

    if (selected.kind === 'builtin') {
      if (selectedDescriptor) {
        const driverKind = (selected.details?.driver ?? previewDriver)?.driverKind
        const nativeAliases = driverKind === 'codex' || driverKind === 'claudeCode'
        for (const model of selectedDescriptor.models) {
          const parsed = nativeAliases ? parseModelDisplay(model.id, model.displayName) : undefined
          const provider = driverKind === 'pi'
            ? settings?.ai?.providers?.find(item => item.id === model.providerId) : undefined
          const label = model.group || model.providerId || selected.protocolLabel
          const src = parsed ? classifyDriverModelSource(model, selected.protocolLabel, parsed) : {
            sourceKind: model.providerId ? 'provider' as const : 'acp' as const,
            sourceLabel: label,
            groupKey: JSON.stringify([model.group, model.providerId]),
            groupLabel: label
          }
          pushItem({
            id: model.id,
            displayName: parsed?.cleanName || model.displayName || model.id,
            sourceKind: src.sourceKind,
            sourceLabel: src.sourceLabel,
            groupKey: src.groupKey,
            groupLabel: src.groupLabel,
            isEngineDefault: model.isDefault,
            contextTag: provider?.models.find(item => `${provider.id}:${item.id}` === model.id)?.contextWindow?.trim() || parsed?.contextTag
          })
        }
      }
      for (const manual of selectedLaunchCfg?.manualModels ?? []) {
        const parsed = parseModelDisplay(manual, manual)
        pushItem({
          id: manual,
          displayName: parsed.cleanName,
          sourceKind: 'manual',
          sourceLabel: '手动声明，未核验',
          groupKey: 'manual:default',
          groupLabel: '手动声明，未核验',
          isManual: true,
          contextTag: parsed.contextTag
        })
      }
    } else if (selected.custom) {
      for (const manual of selected.custom.manualModels) {
        const parsed = parseModelDisplay(manual, manual)
        pushItem({
          id: manual,
          displayName: parsed.cleanName,
          sourceKind: 'manual',
          sourceLabel: '自定义声明',
          groupKey: 'manual:custom',
          groupLabel: '自定义声明',
          isManual: true,
          contextTag: parsed.contextTag
        })
      }
    }

    if (selectedModelId && !seen.has(selectedModelId)) {
      const parsed = parseModelDisplay(selectedModelId, selectedModelId)
      pushItem({
        id: selectedModelId,
        displayName: parsed.cleanName,
        sourceKind: 'manual',
        sourceLabel: '已保存，待核验',
        groupKey: 'manual:saved',
        groupLabel: '已保存，待核验',
        contextTag: parsed.contextTag
      })
    }
    return items
  }, [selected, selectedDescriptor, previewDriver, selectedLaunchCfg?.manualModels, selectedModelId, settings?.ai])

  const effectiveModel = useMemo(
    () => selectedModelCards.find(item => selectedModelId ? item.id === selectedModelId : item.isEngineDefault),
    [selectedModelCards, selectedModelId]
  )
  const runtimeRoles = useRuntimeRoles(selected, selectedModelCards, effectiveModel)
  const roleModelId = runtimeRoles.find(role => role.agent.id === previewAgentId)?.target?.id
  const effortAxis = useMemo(() => selectedModelCards.reduce<readonly ModelEffortChoice[]>((longest, { effortChoices = [] }) =>
    effortChoices.length > longest.length ? effortChoices : longest, []), [selectedModelCards])
  const onEffortAxis = (item: ModelCatalogCardItem | undefined): boolean =>
    Boolean(item?.effortChoices?.length && item.effortChoices.every((choice, index) => choice.label === effortAxis[index].label))

  const modelQualifiers = useMemo(() => {
    const groups = new Map<string, ModelCatalogCardItem[]>()
    for (const item of selectedModelCards) {
      const key = JSON.stringify([item.groupLabel, item.displayName.toLowerCase()])
      const group = groups.get(key)
      if (group) group.push(item)
      else groups.set(key, [item])
    }
    const qualifiers = new Map<string, string>()
    for (const group of groups.values()) {
      if (group.length === 1) continue
      const distinctContext = new Set(group.map(item => item.contextTag)).size === group.length
      for (const item of group) {
        if (distinctContext && item.contextTag) qualifiers.set(item.id, item.contextTag)
        else if (item.id !== item.displayName) qualifiers.set(item.id, item.id)
      }
    }
    return qualifiers
  }, [selectedModelCards])

  const resolveEffortForModel = useCallback((item: Pick<ModelCatalogCardItem, 'id' | 'effortChoices' | 'defaultEffort'>): string | undefined => {
    const saved = selectedLaunchCfg?.reasoningEffortByModel?.[item.id]
    if (saved && item.effortChoices?.some((c) => c.value === saved)) return saved
    if (item.defaultEffort && item.effortChoices?.some((c) => c.value === item.defaultEffort)) return item.defaultEffort
    return item.effortChoices?.[Math.floor((item.effortChoices.length - 1) / 2)]?.value
  }, [selectedLaunchCfg?.reasoningEffortByModel])

  const activeEffortValue = useMemo(() => {
    if (!effectiveModel?.effortChoices?.length) return undefined
    return resolveEffortForModel(effectiveModel)
  }, [resolveEffortForModel, effectiveModel])

  const modelSourceSummary = useMemo(() => {
    const counts = new Map<ModelSourceKind, number>()
    for (const item of selectedModelCards) {
      counts.set(item.sourceKind, (counts.get(item.sourceKind) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort(([a], [b]) => SOURCE_FILTER_META[a].order - SOURCE_FILTER_META[b].order)
      .map(([kind, count]) => ({ kind, label: SOURCE_FILTER_META[kind].label, count }))
  }, [selectedModelCards])

  useEffect(() => {
    if (!isModelCatalogLoading && modelSourceFilter !== 'all' && !modelSourceSummary.some(source => source.kind === modelSourceFilter)) {
      setModelSourceFilter('all')
    }
  }, [isModelCatalogLoading, modelSourceFilter, modelSourceSummary])

  const filteredModelCards = useMemo(() => {
    const q = modelSearchQuery.trim().toLowerCase()
    return selectedModelCards.filter((item) => {
      if (modelSourceFilter !== 'all' && item.sourceKind !== modelSourceFilter) return false
      if (!q) return true
      return `${item.displayName} ${item.id} ${item.sourceLabel} ${item.groupLabel} ${item.contextTag ?? ''}`.toLowerCase().includes(q)
    })
  }, [modelSearchQuery, modelSourceFilter, selectedModelCards])

  const groupedModelSections = useMemo(() => {
    const map = new Map<string, { key: string; kind: ModelSourceKind; label: string; items: ModelCatalogCardItem[] }>()
    for (const item of filteredModelCards) {
      const existing = map.get(item.groupKey)
      if (existing) existing.items.push(item)
      else map.set(item.groupKey, { key: item.groupKey, kind: item.sourceKind, label: item.groupLabel, items: [item] })
    }
    return [...map.values()].sort((a, b) =>
      SOURCE_FILTER_META[a.kind].order - SOURCE_FILTER_META[b.kind].order || b.items.length - a.items.length
    )
  }, [filteredModelCards])

  const daemonNeedsRestart = useMemo(() => {
    if (daemon?.buildState === 'changed') return true
    if (isDaemonOutdatedMessage(modelCatalogError)) return true
    return Object.values(rowError).some((msg) => isDaemonOutdatedMessage(msg))
  }, [daemon?.buildState, modelCatalogError, rowError])

  const hasEndpointEnvOverride = useMemo(
    () => selectedEnv.some((pair) => /^(?:OPENAI|ANTHROPIC)_BASE_URL$/i.test(pair.key) && Boolean(pair.value.trim())),
    [selectedEnv]
  )

  const fullCommandString = useMemo(() => {
    if (!selected) return ''
    const envPrefix = selectedEnv.map(pair => `${pair.key}=${/KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH/i.test(pair.key) ? '***' : pair.value}`).join(' ')
    const argParts = selectedArgs.map((a) => (a.value ? `${a.name} ${a.value}` : a.name)).join(' ')
    const fixedArgs = selected.agent?.executable ? selected.agent.args?.join(' ') : ''
    return [envPrefix, selected.commandDisplay, fixedArgs, argParts].filter(Boolean).join(' ')
  }, [selected, selectedArgs, selectedEnv])
  const commandCopy = useCopyFeedback(fullCommandString)

  const modelState = useMemo<ModelState>(() => ({
    modelId: selectedModelId,
    manual: selected?.custom?.manualModels ?? selectedLaunchCfg?.manualModels ?? [],
    efforts: selectedLaunchCfg?.reasoningEffortByModel ?? {},
    defaultEffort: selectedLaunchCfg?.defaultReasoningEffort
  }), [selectedModelId, selected?.custom?.manualModels, selectedLaunchCfg])
  const savedHistory = selected && history[selected.id]
  const edits = useMemo<ModelHistory>(() => savedHistory && sameModelState(savedHistory.current, modelState)
    ? savedHistory : { before: [], after: [], current: modelState }, [modelState, savedHistory])
  const defaultsLocked = savingDefaults && selected?.kind === 'builtin'
  const modelLocked = previewing || defaultsLocked || modelCatalogDaemonOffline || isModelCatalogLoading || Boolean(refreshingCatalog)
  const currentEngine = useRef(selected?.id)
  currentEngine.current = selected?.id

  useLayoutEffect(() => {
    const list = modelListRef.current?.querySelector('.mc-model-list')
    if (list) list.scrollTop = 0
  }, [modelSearchQuery, modelSourceFilter])

  useLayoutEffect(() => {
    if (!locatingModel) return
    if (!active || stageTab !== 'models') {
      setLocatingModel(false)
      return
    }
    if (isModelCatalogLoading || defaultsLocked) return
    const list = modelListRef.current
    const target = list?.querySelector<HTMLElement>('[data-selected=true] .mc-model-name:enabled')
      ?? list?.querySelector<HTMLElement>('.mc-model-name:enabled')
      ?? tabButtonRefs.current.models
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: 'nearest' })
    setLocatingModel(false)
  }, [active, locatingModel, stageTab, isModelCatalogLoading, defaultsLocked])

  const placedList = useRef<{ panel: Element; source: string } | null>(null)
  useLayoutEffect(() => {
    const panel = modelListRef.current?.querySelector('.mc-model-list')
    if (!panel?.clientHeight || !selected || isModelCatalogLoading || !panel.querySelector('.mc-model-row')) return
    const source = `${selected.id}|${Boolean(selectedDescriptor)}`
    if (placedList.current?.panel === panel && placedList.current.source === source) return
    placedList.current = { panel, source }
    const row = panel.querySelector('.mc-model-row[data-selected=true]')
    if (!row || panel.scrollTop > 0) return
    const frame = panel.getBoundingClientRect()
    const bounds = row.getBoundingClientRect()
    const top = frame.top + (row.parentElement?.querySelector('.mc-group-heading')?.clientHeight ?? 0)
    if (bounds.top < top || bounds.bottom > frame.bottom) panel.scrollTop += (bounds.top + bounds.bottom - top - frame.bottom) / 2
  })

  const latestChoice = useRef<{ runtimeId: string; modelId: string } | null>(null)
  const storeModelPreferences = (runtimeId: string, state: ModelState): void => setRuntimeLaunchConfig(runtimeId, {
    manualModels: state.manual,
    reasoningEffortByModel: state.efforts,
    defaultReasoningEffort: state.defaultEffort
  })

  /** Shows the change at once; a model choice is then saved in the background and taken back if that fails. */
  const writeModels = async (next: ModelState, operation: 'edit' | 'undo' | 'redo' = 'edit'): Promise<boolean> => {
    if (!selected || modelLocked) return false
    if (sameModelState(next, modelState)) return true
    if (selected.custom) {
      upsertCustomRuntime({ ...selected.custom, manualModels: next.manual })
    } else if (next.manual !== modelState.manual || next.efforts !== modelState.efforts || next.defaultEffort !== modelState.defaultEffort) {
      storeModelPreferences(selected.id, next)
    }
    setHistory(previous => ({
      ...previous,
      [selected.id]: {
        current: next,
        before: operation === 'undo' ? edits.before.slice(0, -1) : [...edits.before.slice(-63), modelState],
        after: operation === 'undo' ? [...edits.after, modelState] : operation === 'redo' ? edits.after.slice(0, -1) : []
      }
    }))
    if (selected.custom || next.modelId === modelState.modelId) return true
    const choice = { runtimeId: selected.id, modelId: next.modelId }
    latestChoice.current = choice
    setChosenModel(choice)
    const saved = await persistBuiltinDefaults(selected, { modelId: next.modelId || undefined })
    if (latestChoice.current !== choice) return saved
    latestChoice.current = null
    if (!liveRef.current) return saved
    setChosenModel(null)
    if (!saved) {
      storeModelPreferences(selected.id, modelState)
      setHistory(previous => ({ ...previous, [selected.id]: edits }))
    }
    return saved
  }

  const replayModelChange = (redo: boolean): void => {
    const next = (redo ? edits.after : edits.before).at(-1)
    if (next) void writeModels(next, redo ? 'redo' : 'undo')
  }

  const selectModel = (modelId: string, manual = modelState.manual): Promise<boolean> => {
    const ordered = selected?.custom && modelId ? [modelId, ...manual.filter(id => id !== modelId)] : manual
    return writeModels({ ...modelState, modelId, manual: ordered, defaultEffort: modelState.efforts[modelId] })
  }

  const changeEffort = (item: ModelCatalogCardItem, value: string): void => {
    if (resolveEffortForModel(item) === value) return
    void writeModels({
      ...modelState,
      efforts: { ...modelState.efforts, [item.id]: value },
      defaultEffort: item.id === selectedModelId ? value : modelState.defaultEffort
    })
  }

  const addModel = async (): Promise<void> => {
    const clean = manualModelDraft.trim()
    if (!selected || !clean) return
    const manual = selectedModelCards.some(item => item.id === clean)
      ? modelState.manual : [...modelState.manual, clean]
    const matchesCatalog = !modelCatalogError && selectedDescriptor?.actions.chat.state !== 'unsupported'
      && selectedDescriptor?.models.some(item => item.id === clean)
    const saved = selected.custom || matchesCatalog
      ? await selectModel(clean, manual)
      : await writeModels({ ...modelState, manual })
    if (saved && selected.id === currentEngine.current && liveRef.current && !interactionSignal?.aborted) {
      setManualModelDraft('')
      setAddingModel(false)
      if (selected.custom || matchesCatalog) locateModel()
      else {
        setModelSearchQuery('')
        setModelSourceFilter('all')
      }
    }
  }

  const removeModel = (id: string): void => {
    const manual = modelState.manual.filter(modelId => modelId !== id)
    const next = selectedModelId !== id ? selectedModelId : selected?.custom ? manual[0] ?? '' : ''
    void writeModels({ ...modelState, modelId: next, manual, defaultEffort: next === selectedModelId ? modelState.defaultEffort : modelState.efforts[next] })
  }

  const handleAddArg = async (): Promise<void> => {
    const raw = argDraft.trim()
    if (!selected || !raw) return
    const tokens = raw.split(/\s+/)
    if (selected.kind === 'custom' && selected.custom) {
      upsertCustomRuntime({
        id: selected.custom.id,
        displayName: selected.custom.displayName,
        base: selected.custom.base,
        command: selected.custom.command,
        args: [...selected.custom.args, ...tokens],
        env: selected.custom.env,
        manualModels: selected.custom.manualModels,
        description: selected.custom.description
      })
      setArgDraft('')
      triggerCmdFlash()
      return
    }
    const nextArgs: AcpProfileArg[] = [...selectedArgs, ...tokens.map((name) => ({ name, value: '' }))]
    const ok = await persistBuiltinDefaults(selected, { args: nextArgs })
    if (ok && currentEngine.current === selected.id) setArgDraft(previous => previous === argDraft ? '' : previous)
  }

  const handleRemoveArg = async (index: number): Promise<void> => {
    if (!selected) return
    if (selected.kind === 'custom' && selected.custom) {
      upsertCustomRuntime({
        id: selected.custom.id,
        displayName: selected.custom.displayName,
        base: selected.custom.base,
        command: selected.custom.command,
        args: selected.custom.args.filter((_, idx) => idx !== index),
        env: selected.custom.env,
        manualModels: selected.custom.manualModels,
        description: selected.custom.description
      })
      triggerCmdFlash()
      return
    }
    await persistBuiltinDefaults(selected, { args: selectedArgs.filter((_, idx) => idx !== index) })
  }

  const handleAddEnv = async (): Promise<void> => {
    const key = envKeyDraft.trim()
    if (!selected || !key) return
    const nextEnv: AcpProfileEnvVar[] = [...selectedEnv.filter((item) => item.key !== key), { key, value: envValDraft }]
    if (selected.kind === 'custom' && selected.custom) {
      upsertCustomRuntime({
        id: selected.custom.id,
        displayName: selected.custom.displayName,
        base: selected.custom.base,
        command: selected.custom.command,
        args: selected.custom.args,
        env: nextEnv,
        manualModels: selected.custom.manualModels,
        description: selected.custom.description
      })
      setEnvKeyDraft('')
      setEnvValDraft('')
      triggerCmdFlash()
      return
    }
    const ok = await persistBuiltinDefaults(selected, { env: nextEnv })
    if (ok && currentEngine.current === selected.id) {
      setEnvKeyDraft(previous => previous === envKeyDraft ? '' : previous)
      setEnvValDraft(previous => previous === envValDraft ? '' : previous)
    }
  }

  const handleRemoveEnv = async (index: number): Promise<void> => {
    if (!selected) return
    const nextEnv = selectedEnv.filter((_, idx) => idx !== index)
    if (selected.kind === 'custom' && selected.custom) {
      upsertCustomRuntime({
        id: selected.custom.id,
        displayName: selected.custom.displayName,
        base: selected.custom.base,
        command: selected.custom.command,
        args: selected.custom.args,
        env: nextEnv,
        manualModels: selected.custom.manualModels,
        description: selected.custom.description
      })
      triggerCmdFlash()
      return
    }
    await persistBuiltinDefaults(selected, { env: nextEnv })
  }

  const isSelectedPrimary = Boolean(selected && selected.id === defaultRuntimeId)
  const selectedCliUpdate = selected?.agent?.cliUpdate
  const canUpgradeCli = selectedCliUpdate?.status === 'available' && Boolean(selectedCliUpdate.latestVersion) && selectedCliUpdate.canAutoUpdate
  const selectedCliTargetId = selectedCliUpdate?.targetId
  const selectedCenterTask = selected
    ? updateCenter.activeTasks.find((task) => task.targetId === selected.id || (selectedCliTargetId !== undefined && task.targetId === selectedCliTargetId))
    : undefined
  const selectedSetupTask: SetupTaskView | undefined = selected
    ? (selectedCenterTask ?? setupTasks[selected.id] ?? (selectedCliTargetId ? setupTasks[selectedCliTargetId] : undefined))
    : undefined
  const isSelectedSettingUp = Boolean(selected && (
    pendingAction === `setup:${selected.id}`
    || (selectedCliTargetId !== undefined && pendingAction === `setup:${selectedCliTargetId}`)
    || selectedSetupTask?.state === 'running'
  ))
  const isSelectedTesting = Boolean(selected && (pendingAction === `test:${selected.id}` || checkingRuntimeId === selected.id))
  const canTestSelected = Boolean(selected?.agent && canTestRuntime(selected.agent))
  const canPickPath = selected?.agent?.launchKind === 'native' && !selected.agent.openCodeServerConfigured || selected?.agent?.launchKind === 'bundled'
  const needsInstall = selected?.agent?.setupRequired || selected?.agent?.launchKind === 'native' && !selected.agent.available && selected.agent.health !== 'incompatible'
  const verification = selected?.agent?.verification
  const migration = selected?.agent?.availableMigration
  const diagnostics = selected?.agent?.diagnostics ?? []
  const sourceVersion = details?.native ? selectedDescriptor?.version : selected?.version
  const customRuntime = selected?.custom
  const lastVerification = selected?.agent?.lastVerification
  const samples = selected ? latencyHistory[selected.id] ?? [] : []
  const lastCheck = verification ?? lastVerification
  const selectedSamples = samples.at(-1)?.at === (verification ?? lastVerification)?.checkedAt ? samples : []
  const lastProbe = selectedSamples.at(-1)
  const probeError = selected?.probeError ?? (verification?.ok === false ? lastProbe?.error : undefined)
  const failedProbe = verification?.ok === false || Boolean(probeError)
  const selectedLatestMs = verification?.ok && !failedProbe && !daemonStopped && !isSelectedTesting && !isSelectedSettingUp ? lastProbe?.ms : null
  const currentLevel = effectiveModel?.effortChoices?.findIndex(choice => choice.value === activeEffortValue) ?? -1
  const showModelFilters = modelSourceSummary.length > 1 || hasEndpointEnvOverride
  const modelSearch = (selectedModelCards.length > 6 || modelSearchQuery) && (
    <label className="mc-model-search">
      <Search size={14} />
      <input type="search" aria-label="搜索模型" placeholder={`搜索 ${selectedModelCards.length} 个模型`} value={modelSearchQuery}
        onChange={event => setModelSearchQuery(event.target.value)} />
    </label>
  )
  const canAddModel = Boolean(selected?.custom || details?.canRead && selected?.agent?.launchKind !== 'sdk') && !modelCatalogDaemonOffline
  const hasEffort = selectedModelCards.some(item => (item.effortChoices?.length ?? 0) > 1)
  const soleGroup = groupedModelSections.length === 1 ? groupedModelSections[0] : null
  const visibleModels = groupedModelSections.flatMap(group => group.items)
  const visibleRows = visibleModels.map(item => item.id).join('|')
  const staggerModels = selectedModelCards.length <= 6 && !modelSearchQuery && modelSourceFilter === 'all'
  const hasOwnAxis = (group: typeof groupedModelSections[number]): boolean =>
    group !== soleGroup && !group.items.some(onEffortAxis) && group.items.some(item => item.effortChoices?.length)
  const renderAxis = (items: readonly ModelCatalogCardItem[], title?: string): JSX.Element => {
    const preview = items.find(item => item.id === effortPreview?.modelId)
    const hover = items.find(item => item.id === hoverModelId)
    const ownScale = [preview, hover].find(item => item?.effortChoices?.length && !onEffortAxis(item))
    const choices = ownScale?.effortChoices ?? (items.some(onEffortAxis) ? effortAxis : items.find(item => item.effortChoices?.length)?.effortChoices)
    return (
      <EffortAxis choices={choices ?? []} lit={preview && effortPreview ? effortPreview.index : null}>
        {title && <span className="mc-level">{title}</span>}
      </EffortAxis>
    )
  }
  const statusLabel = daemonStopped ? '已停止' : isSelectedSettingUp ? '处理中' : isSelectedTesting ? '检测中'
    : selected?.id === 'opencode' && selected.agent && !selected.agent.available ? details?.detection
    : details?.account === '需登录' ? '需登录'
    : failedProbe ? '检测失败'
    : modelCatalogError ? '读取失败' : details?.refreshError ? '刷新失败'
    : selectedDescriptor?.catalogWarning ? '目录不完整'
    : selected?.id === 'pi' && selectedDescriptor?.models.length === 0 ? '待配置模型'
    : canTestSelected ? verification?.ok ? '握手通过' : '按需连接'
      : details?.native ? details.modelReady ? '已获目录' : '原生对话' : details?.detection ?? selected?.railStatus
  const StatusIcon = isSelectedSettingUp ? Loader2 : daemonStopped || selected?.awaitingVerification
    ? CircleDashed : failedProbe || selected?.needsAttention ? CircleAlert : CircleCheck
  const hostVisualState: HostVisualState = daemonBusy
    ? 'busy'
    : daemonNeedsRestart
      ? 'warn'
      : daemon?.running
        ? 'online'
        : 'offline'

  const measureTabSlider = useCallback((): void => {
    const activeBtn = tabButtonRefs.current[stageTab]
    if (!activeBtn) return
    const x = activeBtn.offsetLeft
    const w = activeBtn.offsetWidth
    setTabSlider((prev) => {
      if (prev.visible && prev.x === x && prev.w === w) return prev
      return { x, w, visible: true, animate: prev.visible }
    })
  }, [stageTab])

  useLayoutEffect(() => {
    measureTabSlider()
  }, [measureTabSlider, selected?.id, selectedModelCards.length, selectedEnv.length, selectedArgs.length])

  useEffect(() => {
    const tabEl = tabListRef.current
    if (!tabEl || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => measureTabSlider())
    ro.observe(tabEl)
    return () => ro.disconnect()
  }, [measureTabSlider, selected?.id])

  return (
    <div className="mc-page" onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || stageTab !== 'models') return
      if ((event.target as HTMLElement).closest('input, textarea, [contenteditable], [role=dialog], [role=menu]')) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        replayModelChange(event.shiftKey)
      }
    }}>
      <ContextSidebarPane ariaLabel="运行引擎" resizeLabel="调整引擎侧栏宽度" className="mc-rack">
        <header className="mc-rack-head">
          {railSearchOpen ? (
            <input autoFocus={active} type="search" value={searchQuery} placeholder="搜索引擎或默认模型"
              aria-label="搜索引擎或默认模型" onChange={event => setSearchQuery(event.target.value)}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Escape') {
                  event.preventDefault()
                  closeRailSearch()
                } else if (filteredRuntimes.length && (event.key === 'ArrowDown' || event.key === 'Enter')) {
                  event.preventDefault()
                  const first = cartButtonRefs.current.get(filteredRuntimes[0].id)
                  if (event.key === 'Enter') first?.click()
                  first?.focus()
                }
              }} />
          ) : (
            <>
              <h1 className="my-sidebar-heading">运行引擎</h1>
              {attentionCount > 0 && !daemonStopped && (
                <button type="button" className="mc-attention" aria-pressed={statusFilter === 'attention'}
                  title="筛选待处理引擎" onClick={() => setStatusFilter(statusFilter === 'all' ? 'attention' : 'all')}>
                  <CircleAlert size={13} />{attentionCount}
                </button>
              )}
            </>
          )}
          <button type="button" ref={railSearchButton} className="mc-icon" title={railSearchOpen ? '关闭搜索' : '搜索引擎'}
            aria-expanded={railSearchOpen} onClick={() => railSearchOpen ? closeRailSearch() : setRailSearchOpen(true)}>
            {railSearchOpen ? <X size={15} /> : <Search size={15} />}
          </button>
        </header>
        <nav className="mc-engine-list my-scrollbar" aria-label="本机引擎" {...guideAnchorProps(GUIDE_ANCHORS.machinesRuntimeList)}>
          <GlidePill target=".mc-engine[aria-pressed=true]" activeKey={[selected?.id, ...filteredRuntimes.map(item => item.id)].join('|')} insetX={12} />
          {filteredRuntimes.map((item, index) => {
            const current = selected?.id === item.id
            const cliTargetId = item.agent?.cliUpdate?.targetId
            const cliBusy = Boolean(
              (cliTargetId && (setupTasks[cliTargetId]?.state === 'running' || pendingAction === `setup:${cliTargetId}`))
              || updateCenter.activeTasks.some((task) => task.state === 'running' && (task.targetId === item.id || task.consoleRuntimeId === item.id))
            )
            const busy = setupTasks[item.id]?.state === 'running' || pendingAction === `setup:${item.id}`
              || pendingAction === `test:${item.id}` || checkingRuntimeId === item.id || cliBusy
            const failed = item.agent?.verification?.ok === false || Boolean(item.probeError)
            const qualifier = item.kind === 'custom' ? '模板' : unifiedRuntimes.some(other => other.kind === 'builtin' && other.id !== item.id && other.name === item.name)
              ? item.agent?.launchKind === 'local' ? item.id : item.protocolLabel : ''
            const Icon = busy ? Loader2 : failed || item.needsAttention ? CircleAlert
              : daemonStopped ? CircleDashed : item.hasUpdate ? CircleArrowUp : item.awaitingVerification ? CircleDashed : CircleCheck
            const status = busy ? '处理中' : daemonStopped ? '后台已停止' : item.details?.account === '需登录' ? '需登录' : failed ? '握手失败'
              : item.hasUpdate ? `${item.railStatus}，可升级` : item.railStatus
            const model = defaultModelName(item, settings?.acp?.runtimeDefaults)
            return (
              <button type="button" key={item.id} className="mc-engine" aria-pressed={current}
                title={[item.name, qualifier, model, item.statusText].filter(Boolean).join(' · ')}
                aria-label={[item.name, qualifier, status, item.id === defaultRuntimeId && '主力'].filter(Boolean).join('，')}
                ref={element => {
                  if (element) cartButtonRefs.current.set(item.id, element)
                  else cartButtonRefs.current.delete(item.id)
                }}
                onClick={() => {
                  if (item === piSdk || item === piCli) setPiChoice(item.id)
                  setSelectedId(item.id)
                }}
                onKeyDown={event => {
                  const length = filteredRuntimes.length
                  const next = ({ ArrowDown: (index + 1) % length, ArrowUp: (index + length - 1) % length, Home: 0, End: length - 1 } as Record<string, number>)[event.key]
                  if (event.key === 'Escape' && railSearchOpen) closeRailSearch()
                  if (next === undefined) return
                  event.preventDefault()
                  cartButtonRefs.current.get(filteredRuntimes[next].id)?.focus()
                }}>
                <span className="mc-engine-logo">
                  <ToolBrandIcon brand={item.brand} size={16} />
                </span>
                <span className="mc-engine-title">
                  <span className="truncate">{item.name}</span>
                  {qualifier && <span className="my-item-description truncate">{qualifier}</span>}
                  {!current && item.id === defaultRuntimeId && <Zap size={11} fill="currentColor" />}
                </span>
                <Icon size={13} aria-hidden="true" className={busy ? 'motion-safe:animate-spin' : failed ? 'is-warn'
                  : Icon === CircleArrowUp ? undefined : runtimeIndicator(item, daemonStopped)} />
              </button>
            )
          })}
          {templateCount > 0 && !searchQuery.trim() && statusFilter === 'all' && (
            <Button size="sm" variant="ghost" className="self-start" aria-expanded={showTemplates} onClick={() => {
              if (selected?.kind === 'custom') setSelectedId(defaultRuntimeId ?? unifiedRuntimes.find(item => item.kind === 'builtin')?.id ?? null)
              setTemplatesOpen(!showTemplates)
            }}>
              {showTemplates ? <ChevronDown size={13} /> : <ChevronRight size={13} />}命令模板（{templateCount}）
              {!showTemplates && unifiedRuntimes.some(item => item.kind === 'custom' && item.needsAttention)
                && <CircleAlert size={13} className="is-warn" aria-label="有待处理模板" />}
            </Button>
          )}
          {!filteredRuntimes.length && (
            <div className="mc-empty" role="status">
              {waitingForInventory ? '正在探测引擎…' : '未找到引擎'}
              {(searchQuery || statusFilter !== 'all') && (
                <Button size="sm" variant="ghost" onClick={() => { setStatusFilter('all'); closeRailSearch() }}>显示全部</Button>
              )}
            </div>
          )}
        </nav>
      </ContextSidebarPane>
      <div className="mc-main-pane">
        <header className="mc-crown">
          <div className="mc-crown-left">
            <Dropdown
              align="left"
              width={264}
              trigger={({ open, toggle }) => {
                const busyStatusText = daemonPendingAction === 'start'
                  ? '正在启动后台服务…'
                  : daemonPendingAction === 'stop'
                    ? '正在停止后台服务…'
                    : daemonPendingAction === 'restart'
                      ? '正在重启后台服务…'
                      : null
                return (
                  <button
                    type="button"
                    className={`mc-machine-trigger is-${hostVisualState}`}
                    aria-expanded={open}
                    aria-haspopup="menu"
                    aria-busy={daemonBusy || undefined}
                    title={`${machineTitle} · 管理本机后台服务`}
                    onClick={toggle}
                    {...guideAnchorProps(GUIDE_ANCHORS.machinesDaemonStatus)}
                  >
                    <Monitor size={16} aria-hidden="true" />
                    <span className="mc-crown-title">{machineTitle}</span>
                    {(busyStatusText || daemonStopped) && <span>{busyStatusText || '已停止'}</span>}
                    <ChevronDown size={12} className={`mc-scope-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
                  </button>
                )
              }}
            >
              {(close) => {
                const runningWorkCount = Math.max(daemon?.activeJobs ?? 0, activeRunCount)
                const statePillClass = daemonBusy
                  ? ' is-busy'
                  : daemon?.running
                    ? (daemonNeedsRestart ? ' is-warn' : ' is-ok')
                    : ''
                const statePillText = daemonPendingAction === 'start'
                  ? '启动中'
                  : daemonPendingAction === 'stop'
                    ? '停止中'
                    : daemonPendingAction === 'restart'
                      ? '重启中'
                      : daemonNeedsRestart
                        ? '需重启'
                        : daemon?.running
                          ? '运行中'
                          : '已停止'
                const primaryAction: 'restart' | 'start' = daemon?.running ? 'restart' : 'start'
                const primarySpinning = daemonPendingAction === primaryAction
                const stopSpinning = daemonPendingAction === 'stop'
                return (
                  <div className="mc-space-popover" role="menu" aria-label="本机守护进程控制">
                    <div className="mc-space-pop-head">
                      <span className="mc-space-pop-title">本机后台守护进程</span>
                      <span className={`mc-daemon-state-pill${statePillClass}`}>
                        {statePillText}
                      </span>
                    </div>
                    {daemon?.running && (
                      <div className="mc-host-meta">
                        {daemon.pid && <span>PID {daemon.pid}</span>}
                        <span>{runningWorkCount} 个运行中</span>
                        <span>{activeConnections.length} 个组织</span>
                      </div>
                    )}
                    {hasIpc && api.daemon && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          className="mc-space-pop-item"
                          disabled={daemonBusy}
                          onClick={() => { close(); void handleDaemonAction(primaryAction) }}
                        >
                          <span className="mc-menu-row-left">
                            {primarySpinning
                              ? <Loader2 size={13} className="motion-safe:animate-spin" />
                              : daemon?.running ? <RotateCcw size={13} /> : <Play size={13} />}
                            <span>
                              {primarySpinning
                                ? (primaryAction === 'restart' ? '正在重启后台服务…' : '正在启动后台服务…')
                                : daemon?.running ? '重启后台服务' : '启动后台服务'}
                            </span>
                          </span>
                        </button>
                        {daemon?.running && (
                          <button
                            type="button"
                            role="menuitem"
                            className="mc-space-pop-item is-danger"
                            disabled={daemonBusy}
                            onClick={() => { close(); void handleDaemonAction('stop') }}
                          >
                            <span className="mc-menu-row-left">
                              {stopSpinning
                                ? <Loader2 size={12} className="motion-safe:animate-spin" />
                                : <Square size={12} />}
                              <span>
                                {stopSpinning
                                  ? '正在停止后台服务…'
                                  : runningWorkCount > 0 ? '停止后台服务…' : '停止后台服务'}
                              </span>
                            </span>
                          </button>
                        )}
                      </>
                    )}
                    {onOpenDaemonLogs && (
                      <button
                        type="button"
                        role="menuitem"
                        className="mc-space-pop-item"
                        onClick={() => { close(); onOpenDaemonLogs() }}
                      >
                        <span className="mc-menu-row-left">
                          <Terminal size={13} />
                          <span>查看服务日志</span>
                        </span>
                      </button>
                    )}
                    <div className="mc-menu-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="mc-space-pop-item"
                      onClick={() => { close(); setOpsModalOpen(true) }}
                    >
                      <span className="mc-menu-row-left">
                        <Settings2 size={13} />
                        <span>本机运维与设备通道…</span>
                      </span>
                    </button>
                  </div>
                )
              }}
            </Dropdown>
          </div>

          <div className="mc-crown-right" {...guideAnchorProps(GUIDE_ANCHORS.machinesHeader)}>
            {stageTab === 'models' && (
              <div className="mc-history">
                <button type="button" className="mc-icon" title="撤销模型更改" disabled={modelLocked || !edits.before.length} onClick={() => replayModelChange(false)}><Undo2 size={15} /></button>
                <button type="button" className="mc-icon" title="重做模型更改" disabled={modelLocked || !edits.after.length} onClick={() => replayModelChange(true)}><Redo2 size={15} /></button>
              </div>
            )}
            <Dropdown
              align="right"
              width={296}
              trigger={({ open, toggle }) => {
                const ScopeIcon = machineVisibility === 'personal'
                  ? Lock
                  : machineVisibility === 'spaces'
                    ? Layers
                    : Globe
                const scopeLabel = machineVisibility === 'personal'
                  ? '独享'
                  : machineVisibility === 'spaces'
                    ? `指定空间 · ${allowedSpaceIds.length}`
                    : '全员共享'
                return (
                  <button
                    type="button"
                    className={`mc-scope-pill${machineVisibility !== 'personal' ? ' is-shared' : ''}`}
                    aria-expanded={open}
                    aria-haspopup="menu"
                    title="设置本机算力对个人、指定空间或全员的调度可见范围"
                    onClick={toggle}
                  >
                    <ScopeIcon size={12} className="mc-scope-pill-ico" aria-hidden="true" />
                    <span>{scopeLabel}</span>
                    <ChevronDown size={11} className={`mc-scope-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
                  </button>
                )
              }}
            >
              {() => {
                const allChecked = availableSpaces.length > 0 && availableSpaces.every((s) => allowedSpaceIds.includes(s.id))
                const scopeOptions: Array<{
                  value: MachineVisibilityScope
                  label: string
                  desc: string
                  icon: typeof Lock
                }> = [
                  { value: 'personal', label: '仅本机独享', desc: '仅用于当前桌面端本地任务', icon: Lock },
                  { value: 'spaces', label: '指定团队空间', desc: '按所选空间开放远程算力调度', icon: Layers },
                  { value: 'organization', label: '全员共享', desc: '组织内所有空间均可调度本机', icon: Globe }
                ]
                return (
                  <div className="mc-space-popover" role="menu" aria-label="算力可见范围设置">
                    <div className="mc-space-pop-head">
                      <span className="mc-space-pop-title">算力可见范围</span>
                      <span className="mc-pop-badge">
                        {machineVisibility === 'personal' ? '本机' : machineVisibility === 'spaces' ? `${allowedSpaceIds.length} 空间` : '全员'}
                      </span>
                    </div>
                    <div className="mc-scope-menu-list" role="radiogroup" aria-label="选择可见范围">
                      {scopeOptions.map((opt) => {
                        const OptIcon = opt.icon
                        const checked = machineVisibility === opt.value
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="menuitemradio"
                            aria-checked={checked}
                            className="mc-scope-opt"
                            onClick={() => setMachineVisibility(opt.value)}
                          >
                            <span className="mc-scope-opt-ico" aria-hidden="true">
                              <OptIcon size={13} />
                            </span>
                            <span className="mc-scope-opt-body">
                              <span className="mc-scope-opt-name">{opt.label}</span>
                              <span className="mc-scope-opt-desc">{opt.desc}</span>
                            </span>
                            <span className={`mc-space-pop-check${checked ? ' is-checked' : ''}`} aria-hidden="true">
                              {checked && <Check size={10} />}
                            </span>
                          </button>
                        )
                      })}
                    </div>

                    {machineVisibility === 'spaces' && (
                      <div className="mc-scope-spaces-panel">
                        <div className="mc-space-pop-head">
                          <span className="mc-space-pop-title">允许调度的空间</span>
                          {availableSpaces.length > 0 && (
                            <button
                              type="button"
                              className="mc-space-pop-action"
                              onClick={() => setMachineVisibility('spaces', allChecked ? [] : availableSpaces.map((s) => s.id))}
                            >
                              {allChecked ? '清空' : '全选'}
                            </button>
                          )}
                        </div>
                        {availableSpaces.length === 0 ? (
                          <div className="mc-space-pop-empty">当前尚未加入团队空间</div>
                        ) : (
                          <div className="mc-space-pop-list my-scrollbar">
                            {availableSpaces.map((space) => {
                              const checked = allowedSpaceIds.includes(space.id)
                              return (
                                <button
                                  key={space.id}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={checked}
                                  className="mc-space-pop-item"
                                  onClick={() => toggleAllowedSpace(space.id)}
                                >
                                  <span className="mc-space-pop-meta">
                                    <span className="mc-space-pop-name">{space.name}</span>
                                    <span className="mc-space-pop-key">{space.key}</span>
                                  </span>
                                  <span className={`mc-space-pop-check${checked ? ' is-checked' : ''}`} aria-hidden="true">
                                    {checked && <Check size={10} />}
                                  </span>
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              }}
            </Dropdown>
            <span className="my-toolbar-divider" aria-hidden="true" />
            <Button
              size="sm"
              variant="ghost"
              disabled={pendingAction !== null || daemonStopped}
              title={daemonStopped ? '请先启动本机后台守护进程后再探测' : '检查版本并逐个测试待验证的本机引擎'}
              onClick={() => void handleGlobalRefresh()}
            >
              {pendingAction === 'refresh' ? <Loader2 size={13} className="motion-safe:animate-spin" /> : <RefreshCw size={13} />}
              探测
            </Button>
            <Button size="sm" variant={daemonStopped || daemonNeedsRestart ? 'outline' : 'soft'} onClick={() => setCustomModal('new')}>
              <Plus size={13} />添加
            </Button>
          </div>
        </header>

          {daemonNeedsRestart && hasIpc && api.daemon && (
            <div role="status" className="mc-daemon-banner is-warn">
              <div className="mc-daemon-banner-left">
                <span className="mc-daemon-banner-icon" aria-hidden="true">
                  <AlertTriangle size={14} />
                </span>
                <div className="min-w-0">
                  <div className="mc-daemon-banner-title">后台守护进程版本已更新，需要重启服务</div>
                  <div className="mc-daemon-banner-desc">
                    后台服务仍在运行旧版本，请重启后重新检测引擎和模型目录。
                    {(daemon?.activeJobs ?? 0) > 0 ? ` 当前有 ${daemon?.activeJobs} 个运行中任务，重启前将再次确认。` : ''}
                  </div>
                  {daemonError && (
                    <div role="alert" className="mc-daemon-banner-error">操作未完成：{daemonError}</div>
                  )}
                </div>
              </div>
              <Button size="sm" variant="primary" disabled={daemonBusy} onClick={() => void handleDaemonAction('restart')}>
                {daemonPendingAction === 'restart' ? <Loader2 size={12} className="motion-safe:animate-spin" /> : <RotateCcw size={12} />}
                {daemonPendingAction === 'restart' ? '正在重启…' : '重启服务'}
              </Button>
            </div>
          )}

          {!daemonNeedsRestart && daemon && !daemon.running && hasIpc && api.daemon && (
            <div role="status" className="mc-daemon-banner">
              <div className="mc-daemon-banner-left">
                <span className="mc-daemon-banner-icon" aria-hidden="true">
                  <Server size={14} />
                </span>
                <div className="min-w-0">
                  <div className="mc-daemon-banner-title">本机后台守护进程已停止</div>
                  <div className="mc-daemon-banner-desc">启动后台服务后即可正常探测引擎连接、读取实时模型目录并调度本机任务。</div>
                  {daemonError && (
                    <div role="alert" className="mc-daemon-banner-error">操作未完成：{daemonError}</div>
                  )}
                </div>
              </div>
              <Button size="sm" variant="primary" disabled={daemonBusy} onClick={() => void handleDaemonAction('start')}>
                {daemonPendingAction === 'start' ? <Loader2 size={12} className="motion-safe:animate-spin" /> : <Play size={12} />}
                {daemonPendingAction === 'start' ? '正在启动…' : '立即启动'}
              </Button>
            </div>
          )}

          {daemonError && !daemonNeedsRestart && !(daemon && !daemon.running) && (
            <div role="alert" className="mc-sub-band is-error">
              <span>后台服务操作未完成：{daemonError}</span>
              <Button size="sm" variant="ghost" onClick={() => setDaemonError(null)}>知道了</Button>
            </div>
          )}

          {inventory.error && selected && !daemonStopped && (
            <div role="alert" className="mc-sub-band is-error">
              <span>{inventory.error}</span>
            </div>
          )}
          {conflictNotice && (
            <div role="status" className="mc-sub-band is-notice">
              <span>{conflictNotice}</span>
              <Button size="sm" variant="ghost" onClick={clearConflictNotice}>知道了</Button>
            </div>
          )}

          <div ref={stageScroll} className="mc-stage-scroll my-scrollbar">
            <section className="mc-stage" aria-label="引擎详情与配置">
            <LazyStage loading={!selected && waitingForInventory} label="正在探测引擎" variant="page" animateOnlyAfterLoad>
            {!selected ? (
              inventory.error && !daemonStopped ? <FeedbackNotice title="引擎探测失败" description={inventory.error}
                actions={<Button size="sm" variant="outline" disabled={Boolean(pendingAction)} onClick={() => void handleGlobalRefresh()}>重新探测</Button>} />
                : <EmptyState title="未探测到本机引擎" />
            ) : (
              <div key={selectedPi ? 'pi' : selected.id} className="mc-stage-body my-subview-stage">
                <header className="mc-engine-header">
                  <div className="mc-engine-identity">
                    <RuntimeChip brand={selected.brand} onClick={() => setStageTab('env')} />
                    <div className="min-w-0">
                      <div className="mc-engine-headline" {...guideAnchorProps(GUIDE_ANCHORS.machinesDefaultSlot)}>
                        <h2 className="truncate text-my-primary" title={selected.name}>{selected.name}</h2>
                        {isSelectedPrimary ? (
                          <span className="mc-main-badge"><Zap size={12} fill="currentColor" />主力</span>
                        ) : details?.modelReady && (!failedProbe || details.native) && !modelCatalogError && !refreshingCatalog && !daemonStopped && (
                          <button type="button" className="mc-main-badge" onClick={() => handleSetPrimary(selected)}><Star size={12} />设为主力</button>
                        )}
                      </div>
                      <div className="mc-engine-source">
                        <button type="button" className="mc-binary" title="查看环境与参数" onClick={() => setStageTab('env')}>
                          <span className="truncate">{selected.protocolLabel}</span>
                          {sourceVersion ? <span className="mc-version">v{sourceVersion.replace(/^v/, '')}</span>
                            : !canUpgradeCli && selectedCliUpdate?.currentVersion && <span className="mc-version">CLI {selectedCliUpdate.currentVersion}</span>}
                          <ChevronRight size={13} />
                        </button>
                        {selectedCliUpdate && canUpgradeCli && (
                          <Button
                            size="sm"
                            variant="ghost"
                            className="mc-upgrade"
                            title={`本机 CLI ${selectedCliUpdate.currentVersion} → ${selectedCliUpdate.latestVersion}`}
                            disabled={!hasIpc || daemonStopped || isSelectedSettingUp || updateCenter.queued.some((item) => item.targetId === selectedCliUpdate.targetId)}
                            onClick={() => startAgentUpdate({
                              targetId: selectedCliUpdate.targetId,
                              runtimeId: selected.id,
                              name: selectedCliUpdate.name,
                              brand: selected.brand ?? selected.id,
                              currentVersion: selectedCliUpdate.currentVersion,
                              latestVersion: selectedCliUpdate.latestVersion ?? '',
                              packageName: selectedCliUpdate.packageName,
                              canAutoUpdate: selectedCliUpdate.canAutoUpdate,
                              blockedReason: selectedCliUpdate.blockedReason,
                            })}
                          >
                            <Download size={13} />{updateCenter.queued.some((item) => item.targetId === selectedCliUpdate.targetId) ? '排队中' : `升级 ${selectedCliUpdate.latestVersion}`}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                  <RuntimeRoles runtime={selected} roles={runtimeRoles}
                    onPreview={setPreviewAgentId} onManage={onManageAgents} />
                  <div className="mc-telemetry">
                    <div className="mc-meter" data-busy={active && isSelectedTesting} data-testable={canTestSelected}>
                      <button type="button" className="mc-reading" title="查看诊断记录"
                        onClick={() => { setStageTab('diag'); if (lastProbe) setFocusSample(lastProbe.at) }}>
                        {canTestSelected && <RuntimeLink brand={selected.brand} state={active && isSelectedTesting ? 'busy' : daemonStopped ? 'off'
                          : failedProbe ? 'failed' : verification?.ok ? 'open' : 'idle'} />}
                        <span className="mc-reading-lines">
                        <span className={isSelectedTesting || isSelectedSettingUp ? 'is-busy' : failedProbe ? 'is-warn' : runtimeIndicator(selected, daemonStopped)} role="status">
                          <span key={statusLabel} className="mc-reading-state my-phase-swap">
                            {isSelectedTesting ? <Activity size={13} /> : <StatusIcon size={13} className={isSelectedSettingUp ? 'motion-safe:animate-spin'
                              : StatusIcon === CircleCheck ? 'my-check-draw' : undefined} />}
                            {statusLabel}
                          </span>
                        </span>
                        {active && isSelectedTesting && canTestSelected && <RuntimeElapsed />}
                        {lastCheck && canTestSelected && !isSelectedTesting && !isSelectedSettingUp && (
                          <small key={lastCheck.checkedAt} className="mc-measured" title={new Date(lastCheck.checkedAt).toLocaleString()}>
                            {formatRelativeTime(lastCheck.checkedAt)}{selectedLatestMs != null ? ` · ${selectedLatestMs} ms` : verification ? '' : lastCheck.ok ? '通过' : '失败'}
                          </small>
                        )}
                        </span>
                      </button>
                      {canTestSelected && (
                        <>
                          <Button variant="soft" className="mc-action" disabled={!hasIpc || (!!pendingAction && !isSelectedTesting) || daemonStopped || isSelectedSettingUp}
                            aria-label={`${selected.name} · ${failedProbe ? '重试' : '验证'} ACP 连接`} aria-disabled={isSelectedTesting} aria-busy={isSelectedTesting}
                            title="仅验证 ACP 握手，不发送模型请求"
                            onClick={() => void handleTestConnection(selected)}>
                            <svg className="mc-gauge" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"
                              fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                              <path d="M4 19a10 10 0 1 1 16 0M5 13h1m1-5 1 1m4-3v1m5 1-1 1m3 4h-1" />
                              <path className="mc-needle" d="M12 15l4-4" />
                              <circle cx="12" cy="15" r="1.5" fill="currentColor" stroke="none" />
                            </svg>
                            {failedProbe && !isSelectedTesting ? '重试' : '验证'}
                          </Button>
                        </>
                      )}
                    </div>
                    {selected.agent && (needsInstall || selected.updateAvailable || isSelectedSettingUp) && canInstallRuntime(selected.agent) && (
                      <Button size="sm" variant="outline" disabled={!hasIpc || !!pendingAction || daemonStopped || isSelectedSettingUp} onClick={() => void handleSetupRuntime(selected)}>
                        <Download size={14} />{selected.updateAvailable ? '升级' : '安装'}
                      </Button>
                    )}
                    {migration && (
                      <Button size="sm" variant="ghost" onClick={() => void api.openExternal(migration.guideUrl)}>
                        <ExternalLink size={13} />迁移指南
                      </Button>
                    )}
                    {customRuntime && (
                      <>
                        <Button size="sm" variant="outline" onClick={() => setCustomModal(customRuntime)}>编辑</Button>
                        <Button size="sm" variant="ghost" onClick={async () => {
                          if (await confirmDialog({ title: `归档「${selected.name}」？`, message: '归档后引擎将从本机列表移除。', confirmText: '归档' })) {
                            archiveCustomRuntime(selected.id, true)
                          }
                        }}>归档</Button>
                      </>
                    )}
                  </div>
                </header>
                <div className="flex flex-wrap items-center gap-2 pt-2 empty:hidden">
                  {selected.agent?.launchKind === 'bundled' && selected.id === 'zcode' && (
                    <>
                      <Select size="sm" ariaLabel="ZCode 适配器" value={zcodeAdapter}
                        disabled={!!pendingAction || daemonStopped || !hasIpc || savingDefaults}
                        options={[{ value: 'bundled', label: '内置适配器' }, { value: 'community', label: '社区适配器' }]}
                        onChange={value => { if (value !== zcodeAdapter) void changeZcodeAdapter(value) }} />
                      {zcodeAdapter === 'community' && selected.agent.health === 'adapter_missing' &&
                        <Button size="sm" variant="outline" disabled={!!pendingAction || daemonStopped}
                          onClick={() => void changeZcodeAdapter('community')}>重新安装适配器</Button>}
                      {communityZcode && <span className="my-item-description">模型来源 · 社区适配器</span>}
                    </>
                  )}
                  {selectedPi && piSdk && piCli && (
                    <Select size="sm" ariaLabel="Pi 接入方式" value={selected.id}
                      options={[{ value: 'pi', label: '内置 SDK' }, { value: 'pi-acp', label: '独立 CLI · ACP' }]}
                      onChange={value => { setPiChoice(value); setSelectedId(value) }} />
                  )}
                  {selected.id === 'pi' && <span className="my-item-description">Crux 供应商与模型</span>}
                  {selected.id === 'pi-acp' && <span className="my-item-description">{needsInstall && selected.agent && canInstallRuntime(selected.agent)
                    ? '将通过 npm 全局安装缺少的 pi-acp 和 Pi CLI' : 'Pi CLI 账号与模型'}</span>}
                  {details && selected.agent?.health !== 'ready' && !verification?.ok && details.detection !== statusLabel
                    && (!selected.agent?.available || details.needsAttention && selected.id !== 'pi') && (
                    <span className="my-item-description">
                      {details.native && selected.id !== 'opencode' ? 'ACP 适配器 · ' : ''}{details.detection}
                    </span>
                  )}
                  {selectedCliUpdate?.currentVersion && (selectedCliUpdate.blockedReason || selectedCliUpdate.status === 'available' && !selectedCliUpdate.canAutoUpdate) && (
                    <span className="my-item-description">
                      本机 CLI {selectedCliUpdate.currentVersion}
                      {selectedCliUpdate.status === 'available' && selectedCliUpdate.latestVersion
                        ? ` → 可更新至 ${selectedCliUpdate.latestVersion}`
                        : ''}
                      {selectedCliUpdate.blockedReason ? `（${selectedCliUpdate.blockedReason}）` : ''}
                    </span>
                  )}
                  {details?.driver && !(details.driver.taskAccess && Object.values(details.driver.taskAccess).every(Boolean)) &&
                    <span className="my-item-description">{details.taskAccess}</span>}
                  {customRuntime && <span className="my-item-description">{selected.statusText}</span>}
                  {(customRuntime || selected.agent?.launchKind === 'local') && hasIpc && (
                    <Button size="sm" variant="ghost" onClick={openLocalProviders}>{customRuntime ? '登记本地 ACP 引擎' : '管理本地 Provider'}</Button>
                  )}
                  {selected.agent && !selected.agent.available && canPickPath && (
                    <Button size="sm" variant="ghost" disabled={!hasIpc || !!pendingAction || daemonStopped} onClick={() => void handlePickPath(selected)}>
                      <FolderOpen size={13} />{selected.id === 'zcode' ? '选择安装目录' : selected.id === 'opencode' ? '配置 CLI 路径' : '配置路径'}
                    </Button>
                  )}
                  {selected.agent && !selected.agent.available && !selected.agent.nodePath && !canPickPath && !selected.agent.openCodeServerConfigured && selected.agent.launchKind !== 'local' && (
                    <Button size="sm" variant="ghost" disabled={!hasIpc || !!pendingAction || daemonStopped} onClick={() => void handlePickGlobalNode()}>选择 Node</Button>
                  )}
                </div>
                {selectedSetupTask && (() => {
                  const task = selectedSetupTask
                  const isRunning = task.state === 'running'
                  const isSucceeded = task.state === 'succeeded'
                  const isFailed = task.state === 'failed'
                  const isUnknown = task.outcome === 'unknown'
                  const isCliUpdateTask = selectedCliTargetId !== undefined && task.runtimeId === selectedCliTargetId
                  const steps = !isCliUpdateTask && (selected.agent?.launchKind === 'managed' || selected.id === 'zcode')
                    ? MANAGED_SETUP_STEPS
                    : NATIVE_SETUP_STEPS
                  const failedAnchor = setupLastPhase[task.runtimeId] ?? setupLastPhase[selected.id]
                  const elapsedLabel = formatSetupElapsed(task.startedAt, task.finishedAt, setupNow)
                  const latestLog = task.logs[task.logs.length - 1]
                  const hasLogDetails = Boolean(task.logs.length || task.commandSummary || task.commandId)
                  const logsOpen = hasLogDetails && Boolean(setupLogsOpen[selected.id])
                  const versionBadge = task.currentVersion && task.targetVersion && task.currentVersion !== task.targetVersion
                    ? `v${task.currentVersion} → v${task.targetVersion}`
                    : task.targetVersion
                      ? `v${task.targetVersion}`
                      : null
                  const canRetrySetup = isFailed && !isUnknown && !pendingAction && selected.kind === 'builtin'
                    && (isCliUpdateTask ? Boolean(selectedCliUpdate?.canAutoUpdate) : !selected.agent?.setupBlockedReason)

                  return (
                    <section
                      className="mc-setup-card"
                      data-state={task.state}
                      aria-label={`${selected.name} ${task.intent === 'upgrade' ? '升级' : '安装'}进度`}
                    >
                      <div className="mc-setup-head">
                        <div className="mc-setup-head-left">
                          <span className={`mc-setup-ico is-${task.state}`} aria-hidden="true">
                            {isRunning
                              ? <Loader2 size={13} className="motion-safe:animate-spin" />
                              : isSucceeded
                                ? <Check size={13} className="my-check-draw" />
                                : <AlertTriangle size={13} />}
                          </span>
                          <div className="mc-setup-title-wrap">
                            <span className="mc-setup-title" role={isFailed ? 'alert' : 'status'}>
                              {isRunning
                                ? `正在${task.intent === 'upgrade' ? '升级' : '安装'} ${selected.name}`
                                : isSucceeded
                                  ? `${selected.name} ${task.intent === 'upgrade' ? '升级完成' : '安装完成'}`
                                  : isUnknown
                                    ? `${selected.name} 更新状态待核对`
                                    : `${selected.name} ${task.intent === 'upgrade' ? '升级未完成' : '安装未完成'}`}
                            </span>
                            {versionBadge && <span className="mc-setup-ver">{versionBadge}</span>}
                          </div>
                        </div>

                        <div className="mc-setup-head-right">
                          {isRunning && task.pid && (
                            <span className="mc-setup-meta-chip">
                              PID {task.pid}
                            </span>
                          )}
                          <span className="mc-setup-elapsed" title="本次操作已耗时">
                            {elapsedLabel}
                          </span>
                          {canRetrySetup && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                if (selectedCenterTask && isCliUpdateTask) {
                                  retryAgentUpdate(selectedCenterTask)
                                  return
                                }
                                void handleSetupRuntime(selected)
                              }}
                            >
                              <RotateCcw size={11} aria-hidden="true" />重试
                            </Button>
                          )}
                          {isUnknown && !pendingAction && (
                            <Button size="sm" variant="outline" onClick={() => void handleGlobalRefresh()}>
                              <RefreshCw size={11} aria-hidden="true" />重新探测
                            </Button>
                          )}
                          {!isRunning && (
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label="关闭本次升级进度提示"
                              onClick={() => handleDismissSetupTask(task.runtimeId)}
                            >
                              <X size={13} />
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="mc-setup-steps" aria-label="执行阶段">
                        {steps.map((step) => {
                          const stepState = resolveSetupStepState(task, step.phase, failedAnchor)
                          return (
                            <span key={step.phase} className={`mc-setup-step is-${stepState}`}>
                              <span className="mc-setup-step-dot" aria-hidden="true">
                                {stepState === 'done' && <Check size={9} className="my-check-draw" />}
                              </span>
                              <span>{step.label}</span>
                            </span>
                          )
                        })}
                      </div>

                      <div
                        className="mc-setup-track"
                        role="progressbar"
                        aria-label={`${selected.name}：${task.phaseLabel}`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={isSucceeded ? 100 : undefined}
                        aria-valuetext={isSucceeded ? '已完成' : isFailed ? '未完成' : `${task.phaseLabel}，进行中`}
                      >
                        <span className="mc-setup-track-bar" />
                      </div>

                      <div className="min-w-0">
                      <div className="mc-setup-live-row">
                        <div className="mc-setup-live-main">
                          {isFailed ? (
                            <FeedbackNotice variant="inline" announcement={false}
                              title={isUnknown ? '后台结果待核对' : `${steps.find(step => step.phase === failedAnchor)?.label ?? '执行'}中止`}
                              description={task.error} />
                          ) : isSucceeded ? (
                            <span className="mc-setup-phase is-ok">
                              {task.detail ?? task.phaseLabel}
                            </span>
                          ) : (
                            <>
                              <span key={task.phase} className="mc-setup-phase my-phase-swap">{task.phaseLabel}</span>
                              {task.fallbackLocal ? (
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="mc-setup-hint">实时进度不可用</span>
                                  {onOpenDaemonLogs && <Button size="sm" variant="ghost" onClick={onOpenDaemonLogs}>查看服务日志</Button>}
                                </div>
                              ) : latestLog ? (
                                <code className="mc-setup-latest-log" title={latestLog}>{latestLog}</code>
                              ) : task.commandSummary ? (
                                <code className="mc-setup-latest-log" title={task.commandSummary}>{task.commandSummary}</code>
                              ) : task.detail ? (
                                <span className="mc-setup-hint">{task.detail}</span>
                              ) : null}
                            </>
                          )}
                        </div>

                        {hasLogDetails && (
                          <button
                            type="button"
                            className="mc-setup-log-toggle"
                            aria-expanded={logsOpen}
                            onClick={() => setSetupLogsOpen((prev) => ({ ...prev, [selected.id]: !prev[selected.id] }))}
                          >
                            <Terminal size={12} aria-hidden="true" />
                            <span className="tabular-nums">执行日志 ({task.logs.length})</span>
                            <ChevronRight size={11} className="my-disclosure-chevron" data-open={logsOpen} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      <DisclosureGrid open={logsOpen} animated={task.logs.length <= 40}>
                        <div className="pt-2.5">
                          <SetupLogConsole key={`${task.runtimeId}:${task.startedAt}`} task={task} name={selected.name} />
                        </div>
                      </DisclosureGrid>
                      </div>
                    </section>
                  )
                })()}

                {probeError && !isSelectedTesting && <FeedbackNotice variant="bar" title="连接检测失败"
                  description={runtimeIssue(selected.id, probeError)} diagnostic={probeError} />}
                {rowError[selected.id] && !isDaemonOutdatedMessage(rowError[selected.id]) && selectedSetupTask?.state !== 'failed' && (
                  <p role="alert" className="mc-error-note">{rowError[selected.id]}</p>
                )}

                <div className="mc-stage-nav">
                  <div ref={tabListRef} className="mc-stage-tabs" role="tablist" aria-label="引擎配置">
                    {consoleTabs.map(({ id, title }, index) => (
                      <button key={id} id={`${panelId}-${id}`} role="tab" type="button" aria-selected={stageTab === id}
                        tabIndex={stageTab === id ? 0 : -1} aria-controls={stageTab === id ? panelId : undefined}
                        ref={element => { tabButtonRefs.current[id] = element }}
                        onClick={() => {
                          setStageTab(id)
                        }}
                        onKeyDown={event => {
                          const count = consoleTabs.length
                          const next = ({ Home: 0, End: count - 1, ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count } as Record<string, number>)[event.key]
                          if (next === undefined) return
                          event.preventDefault()
                          const target = consoleTabs[next].id
                          setStageTab(target)
                          tabButtonRefs.current[target]?.focus()
                        }}>{title}</button>
                    ))}
                    {tabSlider.visible && <span className={`mc-tab-slider${tabSlider.animate ? ' is-animated' : ''}`}
                      style={{ transform: `translateX(${tabSlider.x}px)`, width: tabSlider.w }} aria-hidden="true" />}
                  </div>
                  {stageTab === 'models' && (
                    <div className="mc-view-actions">
                      {showModelFilters && (
                        <div className="mc-model-filters">
                          {modelSourceSummary.length > 1 && (
                            <Select ariaLabel="模型来源" value={modelSourceFilter}
                              options={[{ value: 'all', label: '全部来源' }, ...modelSourceSummary.map(source => ({ value: source.kind, label: source.label }))]}
                              onChange={value => setModelSourceFilter(value as ModelSourceKind | 'all')} />
                          )}
                          {hasEndpointEnvOverride && <span>自定义端点</span>}
                        </div>
                      )}
                      {modelSearch}
                      {effectiveModel && (selectedModelCards.length > 6 || modelSourceFilter !== 'all') && (
                        <button type="button" className="mc-icon mc-locate" title="定位默认模型" onClick={locateModel}><LocateFixed size={14} /></button>
                      )}
                      {catalogActive && (details?.canRead || selected.agent?.enabled && !selectedDriverInstanceId) && <Button variant="outline" className="mc-action"
                        aria-disabled={isModelCatalogLoading || refreshingCatalog} aria-busy={isModelCatalogLoading || refreshingCatalog} onClick={() => void handleRefreshModelCatalog()}>
                        <RefreshCw size={14} className={isModelCatalogLoading || refreshingCatalog ? 'motion-safe:animate-spin' : undefined} />
                        {!selectedDriverInstanceId ? '刷新登记' : modelCatalogError ? '重试读取模型' : selectedDescriptor ? '刷新模型' : '获取模型'}
                      </Button>}
                      {selected.agent?.launchKind === 'sdk' && onOpenModels &&
                        <Button variant="outline" size="sm" onClick={onOpenModels}>配置供应商</Button>}
                      {hasEffort && (
                        <Dropdown align="right" width={336} trigger={({ open, toggle }) => (
                          <button type="button" className="mc-icon" title="滑块外观" aria-haspopup="menu" aria-expanded={open} onClick={toggle}><Palette size={16} /></button>
                        )}>{() => <EffortLook />}</Dropdown>
                      )}
                      {canAddModel && <Button variant={needsLiveCatalog ? 'ghost' : 'soft'} className="mc-action" disabled={modelLocked} onClick={() => setAddingModel(true)}>
                        <Plus size={15} />添加模型
                      </Button>}
                    </div>
                  )}
                </div>
                <div key={stageTab} id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${stageTab}`}
                  className={stageTab === 'models' ? 'mc-tab-panel my-subview-stage' : 'mc-tab-panel mc-tab-scroll my-scrollbar my-subview-stage'}>
                {stageTab === 'models' && (
                  <div ref={modelListRef} className="mc-models">
                    {details && !daemonStopped && (
                      <div className="flex flex-wrap items-center gap-2 pb-2 empty:hidden" role="status">
                        {selectedModelCards.length > 0 && !details.modelReady && <span className="my-item-description">{details.status}</span>}
                        {details.driver?.driverKind === 'acp' && details.canRead &&
                          <span className="my-item-description">手动获取或刷新模型可能创建临时会话。</span>}
                        {modelCatalogError && selectedDescriptor && <span className="my-item-description">仅显示上次读取的目录</span>}
                        {selectedDescriptor?.catalogWarning && <span className="my-item-description">{selectedDescriptor.catalogWarning}</span>}
                        {selected.agent?.health === 'auth_required' && !selected.agent.openCodeServerConfigured && !modelCatalogError && (
                          <span className="my-item-description">{runtimeIssue(selected.id, '需要登录')}</span>
                        )}
                        {selected.agent && !selected.agent.available && (!details.native || selected.id === 'opencode') && (
                          <span className="my-item-description break-words">{selected.agent.setupBlockedReason || selected.agent.diagnostics?.[0]}</span>
                        )}
                      </div>
                    )}
                    {details?.refreshError && !daemonStopped && (
                      <FeedbackNotice variant="bar" title="刷新失败，仍可使用上次的模型列表"
                        description={runtimeIssue(selected.id, details.refreshError)} diagnostic={details.refreshError} />
                    )}
                    {modelCatalogError && !daemonStopped && !isDaemonOutdatedMessage(modelCatalogError) && (
                      <FeedbackNotice variant="bar" title={!catalogRoot ? '无法读取本机对话目录' : selectedDriverInstanceId ? '模型目录读取失败' : '对话登记读取失败'}
                        description={runtimeIssue(selected.id, modelCatalogError)} diagnostic={modelCatalogError}
                        actions={!catalogRoot && <Button variant="ghost" size="sm" onClick={() => setWorkDirectory(undefined)}>重新读取</Button>} />
                    )}
                    <div className="mc-model-panel" hidden={!groupedModelSections.length && Boolean(modelCatalogError)}
                      aria-busy={defaultsLocked || isModelCatalogLoading || refreshingCatalog}>
                      {groupedModelSections.length > 0 && (
                        <div className="mc-model-grid mc-model-heading">
                          <div className="mc-model-source">
                            {selected.custom ? <span>默认模型</span> : !selectedModelId ? <span>自动选模</span> : (
                              <button type="button" className="mc-model-auto" disabled={modelLocked}
                                title="恢复自动选模" aria-label="恢复自动选模" onClick={() => void selectModel('')}>
                                默认模型<RotateCcw size={11} />
                              </button>
                            )}
                            {soleGroup && <><span aria-hidden="true">·</span><span className="truncate" title={soleGroup.label}>{soleGroup.label}</span></>}
                          </div>
                          {effortAxis.length > 0 && renderAxis(groupedModelSections.filter(group => !hasOwnAxis(group)).flatMap(group => group.items), '思考强度')}
                        </div>
                      )}
                      <div className="mc-model-list my-scrollbar">
                      <div className="mc-model-rows">
                      <HoverPill layoutKey={visibleRows} />
                      <GlidePill target=".mc-model-row[data-selected=true]" activeKey={`${effectiveModel?.id}|${visibleRows}`} />
                      {groupedModelSections.length === 0 && !modelCatalogError && (
                        <div className="mc-empty" role="status">
                          {modelCatalogDaemonOffline ? '后台服务已停止' : isModelCatalogLoading ? (selected.id === 'dsh' || selected.id === 'antigravity') && details?.driver?.read ? `正在读取 ${selected.name} 模型和思考档位…` : '正在读取模型…'
                            : modelSearchQuery || modelSourceFilter !== 'all' ? '未找到匹配的模型'
                            : selected.custom ? '未填写模型名称'
                            : !catalogRoot ? '无法读取本机对话目录'
                            : details?.status ?? selected.railStatus}
                          {!catalogRoot && hasIpc && workRoot !== null && !selected.custom && !modelCatalogError &&
                            <Button variant="ghost" size="sm" onClick={() => setWorkDirectory(undefined)}>重新读取</Button>}
                          {(modelSearchQuery || modelSourceFilter !== 'all') && <Button variant="ghost" size="sm"
                            onClick={() => { setModelSearchQuery(''); setModelSourceFilter('all') }}>清除筛选</Button>}
                        </div>
                      )}
                      {groupedModelSections.map(group => {
                        const [origin, ...channel] = group.label.split(' · ')
                        const channelName = channel.join(' · ')
                        return (
                          <section key={group.key} className="mc-model-group" aria-label={group.label}>
                            {!soleGroup && (
                              <div className="mc-model-grid mc-group-heading">
                                <div className="mc-model-source" title={group.label}>
                                  <span className="mc-group-name truncate">{channelName || origin}</span>
                                  {channelName && <span className="truncate">{origin}</span>}
                                </div>
                                {hasOwnAxis(group) && renderAxis(group.items)}
                              </div>
                            )}
                            {group.items.map(item => {
                              const checked = item.id === selectedModelId
                              const automatic = !selectedModelId && item === effectiveModel
                              const qualifier = modelQualifiers.get(item.id)
                              const modelLabel = [item.displayName, qualifier, item.sourceLabel].filter(Boolean).join('，')
                              const unavailable = !selected.custom && (item.sourceKind === 'manual' || !details?.canRead || Boolean(modelCatalogError)
                                || selectedDescriptor?.actions.chat.state === 'unsupported')
                              const levels = item.effortChoices
                              const aligned = onEffortAxis(item)
                              const users = runtimeRoles.filter(role => role.target === item)
                              const current = resolveEffortForModel(item)
                              const readout = item.id === effortPreview?.modelId ? levels?.[effortPreview.index] : levels?.find(level => level.value === current)
                              const detail = [item.id, item.contextTag, item.isEngineDefault && '引擎默认'].filter(Boolean).join(' · ')
                              return (
                                <div className="mc-model-grid mc-model-row" key={item.id} data-selected={checked || automatic}
                                  data-role-preview={item.id === roleModelId || undefined}
                                  style={staggerModels ? { '--my-stagger-delay': `calc(${visibleModels.indexOf(item)} * var(--my-motion-press))` } as CSSProperties : undefined}>
                                  <div className={staggerModels ? 'mc-model-cell my-stagger-item' : 'mc-model-cell'}>
                                    <button type="button" className="mc-model-name" aria-pressed={checked} aria-current={automatic || undefined}
                                      aria-label={automatic ? `${modelLabel}，引擎默认` : modelLabel}
                                      aria-disabled={modelLocked || unavailable}
                                      title={detail} onClick={() => { if (!checked && !unavailable && !modelLocked) void selectModel(item.id) }}>
                                      <span className="mc-model-check" data-auto={automatic}>{!automatic && <Check size={12} strokeWidth={2.5} />}</span>
                                      <span className="my-item-title truncate">{item.displayName}</span>
                                      {qualifier && <span className="truncate text-my-xs text-my-tertiary">{qualifier}</span>}
                                    </button>
                                    {users.length > 0 && <ModelRoles roles={users} seats={seats} />}
                                    {item.isManual && <button type="button" className="mc-icon mc-remove" disabled={modelLocked}
                                      title={`移除 ${item.displayName}`} onClick={() => removeModel(item.id)}><Trash2 size={14} /></button>}
                                  </div>
                                  {(selected.id === 'dsh' || selected.id === 'antigravity') && !item.isManual && !levels?.length && (
                                    <div className="mc-adjust"><span className="mc-level" title={`${selected.name} 未返回此模型的思考档位`}>未提供</span></div>
                                  )}
                                  {!!levels?.length && (
                                    <div className={staggerModels ? 'mc-adjust my-stagger-item' : 'mc-adjust'}
                                      onPointerEnter={aligned ? undefined : () => setHoverModelId(item.id)}
                                      onPointerLeave={aligned ? undefined : () => setHoverModelId(null)}>
                                      {readout && <EffortLevel index={levels.indexOf(readout)} label={readout.label} />}
                                      {levels.length > 1 && <EffortSlider key={levels.map(level => level.value).join('|')}
                                        label={`${modelLabel}思考强度`} choices={levels} span={aligned ? levels.length / effortAxis.length : 1} value={current} active={checked || automatic}
                                        disabled={modelLocked || unavailable} onSelect={value => changeEffort(item, value)}
                                        onPreview={index => setEffortPreview(previous => index !== null ? { modelId: item.id, index }
                                          : previous?.modelId === item.id ? null : previous)} />}
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </section>
                        )
                      })}
                      </div>
                      </div>
                    </div>
                  </div>
                )}
                {previewing && stageTab !== 'models' && <div className="mc-empty" role="status">{selected.railStatus}</div>}
                {!previewing && stageTab === 'env' && (
                  <div className="mc-patch-grid">
                    {selected.agent?.launchKind !== 'sdk' && (
                      <div className="mc-patch-row" data-flash={flashCmd}>
                        <span className="mc-patch-k">{communityZcode ? '托管适配器' : customRuntime ? '命令模板' : 'ACP 启动配置'}</span>
                        <code className="mc-command" title={selected.commandDisplay}>{communityZcode ? selected.commandDisplay : fullCommandString}</code>
                        <div className="flex items-center gap-2">
                          {!communityZcode && <Button size="sm" variant="ghost" aria-busy={commandCopy.status === 'copying'}
                            aria-disabled={commandCopy.status === 'copying'} onClick={() => void commandCopy.copy(fullCommandString)}>
                            <CopyMorphIcon size={13} copied={commandCopy.status === 'copied'} error={commandCopy.status === 'error'} />
                            <span role="status" className="min-w-[4em]">{commandCopy.status === 'copied' ? '已复制' : commandCopy.status === 'error' ? '重试复制' : '复制命令'}</span>
                          </Button>}
                          {canPickPath && (
                            <Button size="sm" variant="outline" disabled={!hasIpc || pendingAction !== null} onClick={() => void handlePickPath(selected)}>
                              <FolderOpen size={12} />配置路径
                            </Button>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="mc-patch-row">
                      <span className="mc-patch-k">隔离与底座</span>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-my-xs text-my-primary">
                          {selectedIsolation === 'worktree' ? '独立 worktree 工作树' : '原地目录 (in_place)'}
                        </span>
                        <span className="text-my-2xs text-my-tertiary">Node · {selected.nodeLabel}</span>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          const next: IsolationMode = selectedIsolation === 'worktree' ? 'in_place' : 'worktree'
                          setRuntimeLaunchConfig(selected.id, { isolationMode: next })
                          pushToast({ kind: 'success', title: `${selected.name} 目录隔离已切换为 ${next === 'worktree' ? 'worktree' : '原地目录'}` })
                        }}
                      >
                        切换隔离
                      </Button>
                    </div>

                    {isSelectedPrimary && (
                      <div className="mc-patch-row">
                        <span className="mc-patch-k">默认策略</span>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <Select
                            className="w-full"
                            ariaLabel="默认审批策略"
                            value={defaultSlot.approvalPolicy}
                            onChange={(val) => setDefaultSlot({ approvalPolicy: val as LocalApprovalPolicy })}
                            options={[...APPROVAL_OPTIONS_BY_RUNTIME[defaultSlot.runtimeKind]]}
                          />
                          <Select
                            className="w-full"
                            ariaLabel="默认工作目录模式"
                            value={defaultSlot.workingDirectory}
                            onChange={(val) => setDefaultSlot({ workingDirectory: val as CruxWorkingDirectoryMode })}
                            options={[...WORKDIR_MODE_OPTIONS]}
                          />
                        </div>
                        <span className="text-my-2xs text-my-tertiary">主力槽位</span>
                      </div>
                    )}

                    {selected.agent?.launchKind !== 'sdk' && (!communityZcode || selectedArgs.length > 0) && (
                      <div className="mc-patch-row">
                        <span className="mc-patch-k">附加参数</span>
                        <div className="mc-chip-flow">
                          {selectedArgs.map((arg, idx) => (
                            <span key={`${arg.name}-${idx}`} className="mc-arg-chip">
                              <span>{arg.value ? `${arg.name} ${arg.value}` : arg.name}</span>
                              <button type="button" disabled={defaultsLocked} aria-label={`移除参数 ${arg.name}`} onClick={() => void handleRemoveArg(idx)}>
                                <X size={11} />
                              </button>
                            </span>
                          ))}
                          <input
                            className="mc-inline-input font-mono w-36"
                            disabled={communityZcode}
                            value={argDraft}
                            aria-label="附加参数"
                            placeholder="+ 如 --full-auto"
                            onChange={(e) => setArgDraft(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') void handleAddArg() }}
                          />
                        </div>
                        <Button size="sm" variant="outline" disabled={communityZcode || defaultsLocked || !argDraft.trim()} onClick={() => void handleAddArg()}>
                          添加
                        </Button>
                      </div>
                    )}

                    <div className="mc-patch-row is-top">
                      <span className="mc-patch-k pt-1">环境变量</span>
                      <div className="flex flex-col gap-2 min-w-0">
                        {selectedEnv.length === 0 ? (
                          <span className="text-my-xs text-my-tertiary">继承系统环境</span>
                        ) : (
                          selectedEnv.map((pair, idx) => {
                            const masked = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH/i.test(pair.key) && !revealSecret
                            return (
                              <div key={`${pair.key}-${idx}`} className="flex items-center gap-2 font-mono text-my-xs">
                                <strong className="truncate text-my-primary" title={pair.key}>{pair.key}</strong>
                                <span className="text-my-tertiary">=</span>
                                <span className="truncate text-my-secondary">{masked ? '••••••••••' : pair.value}</span>
                                <Button size="sm" variant="ghost" disabled={defaultsLocked} aria-label={`移除环境变量 ${pair.key}`} onClick={() => void handleRemoveEnv(idx)}>
                                  <Trash2 size={12} />
                                </Button>
                              </div>
                            )
                          })
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            className="mc-inline-input font-mono w-28"
                            value={envKeyDraft}
                            aria-label="环境变量名"
                            placeholder="KEY"
                            onChange={(e) => setEnvKeyDraft(e.target.value)}
                          />
                          <input
                            className="mc-inline-input font-mono w-32"
                            value={envValDraft}
                            aria-label="环境变量值"
                            placeholder="VALUE"
                            onChange={(e) => setEnvValDraft(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') void handleAddEnv() }}
                          />
                          <Button size="sm" variant="outline" disabled={defaultsLocked || !envKeyDraft.trim()} onClick={() => void handleAddEnv()}>
                            <Plus size={12} />注入
                          </Button>
                        </div>
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => setRevealSecret((v) => !v)} title={revealSecret ? '隐藏敏感值' : '显示敏感值'}>
                        {revealSecret ? <EyeOff size={13} /> : <Eye size={13} />}
                      </Button>
                    </div>
                  </div>
                )}

                {!previewing && stageTab === 'diag' && (
                  <div className="mc-diag-board">
                    <RuntimeDiagnostics brand={selected.brand} binary={selected.binaryLabel}
                      model={effectiveModel?.displayName || selectedModelId || '自动选模'}
                      level={currentLevel < 0 ? 0 : currentLevel / Math.max(1, (effectiveModel?.effortChoices?.length ?? 0) - 1)}
                      samples={selectedSamples} time={sampleTime} onTime={setSampleTime}
                      focusTime={focusSample} onFocusHandled={() => setFocusSample(null)}
                      onParams={() => setStageTab('env')} onModel={locateModel} />
                    <div className="mc-diag-card">
                      <div className="mc-diag-card-head">
                        <span>引擎与对话</span>
                        {verification ? <span className="text-my-xs text-my-tertiary">本次握手{verification.ok ? '通过' : '失败'} · {new Date(verification.checkedAt).toLocaleString()}</span>
                          : lastVerification && <span className="text-my-xs text-my-tertiary">上次握手{lastVerification.ok ? '通过' : '失败'} · {new Date(lastVerification.checkedAt).toLocaleString()}</span>}
                      </div>
                      <div className="mc-diag-card-body">
                        <p className="my-item-title">{selected.protocolLabel} · {details?.status ?? selected.statusText}</p>
                        {details && <p className="my-item-description">{details.detection} · {details.account} · 模型回复未验证</p>}
                        {details?.taskAccess && <p className="my-item-description">{details.taskAccess}</p>}
                        {verification?.ok && Boolean(verification.capabilitiesSummary?.length) && (
                          <p className="my-item-description">{verification.capabilitiesSummary?.join('、')}</p>
                        )}
                        {selected.agent?.setupBlockedReason && (
                          <div className="mc-diag-warn-strip">{selected.agent.setupBlockedReason}</div>
                        )}
                      </div>
                    </div>

                    {/* 结构化握手诊断时间线 */}
                    {diagnostics.length > 0 && (
                      <div className="mc-diag-card">
                        <div className="mc-diag-card-head">
                          <span>握手与环境诊断记录</span>
                          <span className="font-mono text-my-2xs text-my-tertiary">{diagnostics.length} 条记录</span>
                        </div>
                        <ol className="mc-diag-timeline">
                          {diagnostics.map((line, idx) => {
                            const tsMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s*·\s*(.+)$/.exec(line.trim())
                            const timeLabel = tsMatch ? new Date(tsMatch[1]).toLocaleTimeString('zh-CN', { hour12: false }) : undefined
                            const message = tsMatch ? tsMatch[2] : line
                            const isSuccess = /成功|已安装|就绪|通过/.test(message)
                            const isWarn = /未启用|未验证|失败|不兼容|异常/.test(message)
                            return (
                              <li key={idx} className="mc-diag-event">
                                <span className={`mc-diag-ev-dot${isWarn ? ' is-warn' : isSuccess ? ' is-ok' : ''}`} aria-hidden="true" />
                                <span className="mc-diag-ev-msg">{message}</span>
                                {timeLabel && <span className="mc-diag-ev-time">{timeLabel}</span>}
                              </li>
                            )
                          })}
                        </ol>
                      </div>
                    )}
                  </div>
                )}
                </div>
              </div>
            )}
            </LazyStage>
            </section>
          </div>
        </div>

      <ModalPresence value={addingModel}>
        {() => (
          <Modal open placement="center" width={400} ariaLabel="添加模型" onClose={() => setAddingModel(false)}>
            <form className="mc-modal-shell" onSubmit={event => { event.preventDefault(); void addModel() }}>
              <header className="mc-modal-head">添加模型</header>
              <div className="mc-modal-body">
                <input autoFocus className="mc-inline-input" value={manualModelDraft} maxLength={512} required
                  onChange={event => setManualModelDraft(event.target.value)} aria-label="模型 ID" placeholder="模型 ID" />
              </div>
              <footer className="mc-modal-foot">
                <Button variant="ghost" type="button" onClick={() => setAddingModel(false)}>取消</Button>
                <Button variant="primary" type="submit" disabled={!manualModelDraft.trim() || modelLocked}>
                  {selected?.custom || !modelCatalogError && selectedDescriptor?.actions.chat.state !== 'unsupported'
                    && selectedDescriptor?.models.some(item => item.id === manualModelDraft.trim()) ? '添加并选用' : '保存名称'}
                </Button>
              </footer>
            </form>
          </Modal>
        )}
      </ModalPresence>
      <ModalPresence value={opsModalOpen}>
        {() => (
        <Modal open placement="center" onClose={() => setOpsModalOpen(false)} width={560} ariaLabel="本机运维与设备通道">
          <div className="mc-modal-shell">
            <header className="mc-modal-head">
              <div className="flex items-center gap-2">
                <Server size={16} className="text-my-icon-secondary" />
                <h2 className="text-my-md font-medium text-my-primary">本机运维与设备通道</h2>
              </div>
              <button type="button" className="my-icon-control" aria-label="关闭本机运维设置" onClick={() => setOpsModalOpen(false)}>
                <X size={15} />
              </button>
            </header>
            <div className="mc-modal-body my-scrollbar">
              <div className="mc-patch-grid">
                <div className="mc-patch-row">
                  <span className="mc-patch-k">守护进程</span>
                  <span className="text-my-xs text-my-primary tabular-nums">
                    {daemonPendingAction === 'start'
                      ? '正在启动…'
                      : daemonPendingAction === 'stop'
                        ? '正在停止…'
                        : daemonPendingAction === 'restart'
                          ? '正在重启…'
                          : daemon?.running ? `在线${daemon.pid ? ` · PID ${daemon.pid}` : ''}` : (daemon?.label ?? '未启动')}
                  </span>
                  <div className="flex items-center gap-1">
                    {hasIpc && api.daemon && (
                      <>
                        <Button size="sm" variant="outline" disabled={daemonBusy} onClick={() => void handleDaemonAction(daemon?.running ? 'restart' : 'start')}>
                          {(daemonPendingAction === 'restart' || daemonPendingAction === 'start')
                            ? <Loader2 size={12} className="motion-safe:animate-spin" />
                            : daemon?.running ? <RotateCcw size={12} /> : <Play size={12} />}
                          {daemonPendingAction === 'restart'
                            ? '重启中…'
                            : daemonPendingAction === 'start'
                              ? '启动中…'
                              : daemon?.running ? '重启' : '启动'}
                        </Button>
                        {daemon?.running && (
                          <Button size="sm" variant="ghost" disabled={daemonBusy} onClick={() => void handleDaemonAction('stop')}>
                            {daemonPendingAction === 'stop' && <Loader2 size={12} className="motion-safe:animate-spin" />}
                            {daemonPendingAction === 'stop' ? '停止中…' : '停止'}
                          </Button>
                        )}
                      </>
                    )}
                    {onOpenDaemonLogs && (
                      <Button size="sm" variant="ghost" onClick={() => { setOpsModalOpen(false); onOpenDaemonLogs() }}>
                        日志
                      </Button>
                    )}
                  </div>
                </div>
                <div className="mc-patch-row">
                  <span className="mc-patch-k">全局 Node</span>
                  <span className="truncate font-mono text-my-xs text-my-secondary">
                    {settings?.acp?.nodePath ? middleTruncatePath(settings.acp.nodePath, 38) : '自动探测系统 Node'}
                  </span>
                  <Button size="sm" variant="outline" disabled={!hasIpc || pendingAction !== null} onClick={() => void handlePickGlobalNode()}>
                    <Terminal size={12} />选择
                  </Button>
                </div>
                <div className="mc-patch-row">
                  <span className="mc-patch-k flex items-center gap-1"><Coffee size={12} />保持唤醒</span>
                  <div className="flex items-center gap-2">
                    <Switch checked={keepAwake.enabled} label="启用保持唤醒" onChange={(enabled) => setKeepAwake({ enabled })} />
                    <Select
                      className="w-40"
                      ariaLabel="保持唤醒时长"
                      disabled={!keepAwake.enabled}
                      value={keepAwake.duration}
                      onChange={(val) => setKeepAwake({ duration: val as typeof keepAwake.duration })}
                      options={KEEP_AWAKE_OPTIONS}
                    />
                  </div>
                  <span />
                </div>
                <div className="mc-patch-row">
                  <span className="mc-patch-k flex items-center gap-1"><HardDrive size={12} />自动清理</span>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex items-center gap-1.5 text-my-2xs text-my-secondary">
                      <span>保留(天)</span>
                      <input
                        className="mc-inline-input w-16 tabular-nums"
                        type="number"
                        min={1}
                        max={90}
                        value={cleanupPolicy.terminalRetentionDays}
                        onChange={(e) => setCleanupPolicy({ terminalRetentionDays: Math.max(1, Number(e.target.value) || 1) })}
                      />
                    </label>
                    <label className="flex items-center gap-1.5 text-my-2xs text-my-secondary">
                      <span>上限(GiB)</span>
                      <input
                        className="mc-inline-input w-16 tabular-nums"
                        type="number"
                        min={1}
                        max={500}
                        value={cleanupPolicy.maxStorageUsageGiB}
                        onChange={(e) => setCleanupPolicy({ maxStorageUsageGiB: Math.max(1, Number(e.target.value) || 1) })}
                      />
                    </label>
                  </div>
                  <span />
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <span className="my-item-title">已绑定的组织设备通道</span>
                {connections.length === 0 ? (
                  <p className="my-item-description">暂无已绑定通道</p>
                ) : (
                  <div className="mc-patch-grid">
                    {connections.map((conn) => {
                      const online = conn.state === 'active' && !conn.accessLocked && conn.network !== 'offline'
                      return (
                        <div key={conn.connectionId} className="mc-patch-row">
                          <span className="flex items-center gap-1.5 text-my-xs text-my-primary truncate">
                            <Activity size={13} className={online ? 'text-my-success-text' : 'text-my-icon-tertiary'} />
                            {conn.deviceName}
                          </span>
                          <span className="truncate text-my-2xs text-my-tertiary">{conn.origin} · {online ? '在线' : conn.state}</span>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={checkingConnId === conn.connectionId}
                            onClick={() => void handleHeartbeat(conn.connectionId)}
                          >
                            {checkingConnId === conn.connectionId ? <Loader2 size={12} className="motion-safe:animate-spin" /> : '核对心跳'}
                          </Button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
            <footer className="mc-modal-foot">
              <Button size="sm" variant="primary" onClick={() => setOpsModalOpen(false)}>完成</Button>
            </footer>
          </div>
        </Modal>
        )}
      </ModalPresence>

      {/* 新建 / 编辑自定义 Runtime 弹窗 */}
      <ModalPresence value={customModal}>
        {(activeCustom) => (
          <CustomRuntimeDialog
            existing={activeCustom === 'new' ? null : activeCustom}
            onClose={() => setCustomModal(null)}
            onSave={(data) => {
              const saved = upsertCustomRuntime(data)
              setCustomModal(null)
              setSearchQuery('')
              setRailSearchOpen(false)
              setStatusFilter('all')
              setSelectedId(saved.id)
              pushToast({ kind: 'success', title: `${saved.displayName} 命令模板已${data.id ? '更新' : '添加'}` })
            }}
          />
        )}
      </ModalPresence>
    </div>
  )
}

function RuntimeCatalog({ choose }: { choose: (preset?: typeof runtimePresets[number]) => void }): JSX.Element {
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const results = runtimePresets.filter(item =>
    `${item.name} ${item.command} ${item.base === 'acp' ? 'ACP' : 'CLI'}`.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <div className="mc-modal-body my-scrollbar">
      <label className="mc-model-search">
        <Search size={15} />
        <input ref={search} autoFocus type="search" placeholder="搜索工具或命令" aria-label="搜索工具或命令" value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || !results.length) return
            if (event.key === 'Enter') choose(results[0])
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              event.currentTarget.closest('.mc-connect')?.querySelector<HTMLButtonElement>('.mc-preset-card')?.focus()
            }
          }} />
      </label>
      <div className="mc-preset-grid" role="group" aria-label="常用工具" onKeyDown={event => {
        const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
        const index = buttons.indexOf(event.target as HTMLButtonElement)
        const columns = getComputedStyle(event.currentTarget).gridTemplateColumns.split(' ').length
        const delta = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns } as Record<string, number>)[event.key]
        if (delta === undefined) return
        event.preventDefault()
        if (index + delta < 0) search.current?.focus()
        else buttons[index + delta]?.focus()
      }}>
        {results.map(preset => (
          <button key={preset.id} type="button" className="mc-preset-card" onClick={() => choose(preset)}>
            <ToolBrandIcon brand={preset.id} size={22} />
            <span className="mc-preset-name">{preset.name}</span>
            <span className="mc-preset-proto">{preset.base === 'acp' ? 'ACP' : 'CLI'}</span>
            <ChevronRight size={13} />
          </button>
        ))}
      </div>
      {!results.length && <span className="mc-empty" role="status">未找到匹配的工具</span>}
      <button type="button" className="mc-preset-card mc-custom-command" onClick={() => choose()}>
        <Terminal size={18} />自定义命令<ChevronRight size={14} />
      </button>
    </div>
  )
}

function CustomRuntimeDialog({
  existing,
  onClose,
  onSave
}: {
  existing: BrandedRuntime | null
  onClose: () => void
  onSave: (data: Omit<BrandedRuntime, 'id' | 'archived' | 'createdAt' | 'updatedAt'> & { id?: string }) => void
}): JSX.Element {
  const [choosing, setChoosing] = useState(!existing)
  const [presetId, setPresetId] = useState(existing ? customRuntimeBrand(existing) : undefined)
  const [displayName, setDisplayName] = useState(existing?.displayName ?? '')
  const [base, setBase] = useState<CustomRuntimeConfig['base']>(existing?.base ?? 'custom')
  const [command, setCommand] = useState(existing?.command ?? '')
  const [argsText, setArgsText] = useState((existing?.args ?? []).join('\n'))
  const [modelsText, setModelsText] = useState((existing?.manualModels ?? []).join('\n'))
  const [description, setDescription] = useState(existing?.description ?? '')
  const [showAdvanced, setShowAdvanced] = useState(Boolean(existing?.manualModels?.length || existing?.description))

  const choose = (preset?: typeof runtimePresets[number]): void => {
    if (preset?.id !== presetId) {
      setPresetId(preset?.id)
      setDisplayName(preset?.name ?? '')
      setBase(preset?.base ?? 'custom')
      setCommand(preset?.command ?? '')
      setArgsText(preset?.args ?? '')
      setModelsText('')
      setDescription('')
      setShowAdvanced(false)
    }
    setChoosing(false)
  }

  const submit = (): void => {
    if (!displayName.trim() || !command.trim()) return
    onSave({
      id: existing?.id,
      brandId: presetId,
      displayName: displayName.trim(),
      base,
      command: command.trim(),
      args: argsText.split('\n').map(token => token.trim()).filter(Boolean),
      manualModels: [...new Set(modelsText.split('\n').map(model => model.trim()).filter(Boolean))],
      description: description.trim(),
      env: existing?.env ?? []
    })
  }

  return (
    <Modal open placement="center" onClose={onClose} width={564} ariaLabel={existing ? '编辑命令模板' : '添加本机引擎或命令模板'}>
      <div className="mc-modal-shell mc-connect">
        <header className="mc-modal-head">
          {!existing && !choosing && <button type="button" className="my-icon-control" aria-label="返回选择引擎" onClick={() => setChoosing(true)}><ArrowLeft size={16} /></button>}
          {!choosing && (presetId ? <ToolBrandIcon brand={presetId} size={22} /> : <Terminal size={18} />)}
          <h2 className="text-my-md font-medium text-my-primary">{existing ? '编辑命令模板' : choosing ? '添加本机引擎或命令模板' : '配置命令模板'}</h2>
          <button type="button" className="my-icon-control" aria-label="关闭" onClick={onClose}><X size={15} /></button>
        </header>
        {choosing ? <>
          {hasIpc && <div className="flex flex-wrap items-center gap-2 px-4 pt-3">
            <Button size="sm" variant="outline" onClick={() => { onClose(); openLocalProviders() }}>登记本地 ACP 引擎</Button>
          </div>}
          <RuntimeCatalog choose={choose} />
        </> : <>
        <div className="mc-modal-body my-scrollbar">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1 text-my-xs text-my-secondary">
              <span>引擎名称</span>
              <input className="my-input" autoFocus value={displayName} placeholder="引擎名称" onChange={(e) => setDisplayName(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-my-xs text-my-secondary">
              <span>接入方式</span>
              <Select
                className="w-full"
                ariaLabel="接入方式"
                value={base}
                onChange={(val) => setBase(val as CustomRuntimeConfig['base'])}
                options={[
                  { value: 'acp', label: '标准 ACP 协议' },
                  { value: 'codex', label: 'Codex 兼容' },
                  { value: 'claude-code', label: 'Claude Code 兼容' },
                  { value: 'custom', label: '自定义命令' }
                ]}
              />
            </label>
          </div>
          <label className="flex flex-col gap-1 text-my-xs text-my-secondary">
            <span>命令或可执行路径</span>
            <input className="my-input font-mono text-my-xs" value={command} placeholder="C:\tools\agent.exe" onChange={(e) => setCommand(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-my-xs text-my-secondary">
            <span>启动参数</span>
            <textarea rows={Math.min(4, Math.max(1, argsText.split('\n').length))} className="my-input font-mono text-my-xs" value={argsText} placeholder="每行一个参数" onChange={event => setArgsText(event.target.value)} />
          </label>

          <div>
            <button
              type="button"
              className="mc-adv-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
            >
              <ChevronRight size={12} className="my-disclosure-chevron" data-open={showAdvanced} aria-hidden="true" />
              <span>模型与备注</span>
            </button>
            <DisclosureGrid open={showAdvanced}>
              <div className="flex flex-col gap-3 pt-3">
                <label className="flex flex-col gap-1 text-my-xs text-my-secondary">
                  <span>模型 ID</span>
                  <textarea className="my-input font-mono text-my-xs min-h-16 py-2" value={modelsText} placeholder="每行一个，首行为默认" onChange={(e) => setModelsText(e.target.value)} />
                </label>
                <label className="flex flex-col gap-1 text-my-xs text-my-secondary">
                  <span>备注说明</span>
                  <input className="my-input" value={description} onChange={(e) => setDescription(e.target.value)} />
                </label>
              </div>
            </DisclosureGrid>
          </div>
        </div>
        <footer className="mc-modal-foot">
          <Button size="sm" variant="ghost" onClick={onClose}>取消</Button>
          <Button size="sm" variant="primary" disabled={!displayName.trim() || !command.trim()} onClick={submit}>
            {existing ? '保存修改' : '保存模板'}
          </Button>
        </footer>
        </>}
      </div>
    </Modal>
  )
}
