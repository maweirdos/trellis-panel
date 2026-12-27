import { create } from 'zustand'
import type { CruxRuntimeKind, CruxWorkingDirectoryMode } from '@shared/crux'
import {
  normalizeAgentRuntimeKind,
  type LocalAgentExecutionSlotRecord,
  type SpaceContextResult
} from '@shared/space-context'
import type { AcpAgentStatus } from '@shared/types'
import {
  useCollaborationPlatform,
  type AgentApprovalMode,
  type AgentExtendedMeta,
  type IsolationMode
} from './collaboration-platform-store'

export type LocalApprovalPolicy = 'follow-runtime' | 'on-request' | 'unless-trusted' | 'never' | 'auto-edit' | 'bypass'
export type MachineVisibilityScope = 'personal' | 'spaces' | 'organization'

export interface LocalExecutionSlot {
  runtimeKind: CruxRuntimeKind
  runtimeId?: string
  model: string
  approvalPolicy: LocalApprovalPolicy
  workingDirectory: CruxWorkingDirectoryMode
  localWorkdirPath: string
}

export interface LocalAgentSlotSyncAdapter {
  listAgentSlots: () => Promise<SpaceContextResult<Record<string, LocalAgentExecutionSlotRecord>>>
  saveAgentSlot: (input: Omit<LocalAgentExecutionSlotRecord, 'updatedAt'>) => Promise<SpaceContextResult<LocalAgentExecutionSlotRecord>>
  removeAgentSlot: (input: { agentId: string }) => Promise<SpaceContextResult<{ removed: boolean }>>
}

const STORAGE_KEY = 'crux.local.execution-slot.v2'

let syncAdapter: LocalAgentSlotSyncAdapter | null = null
let hydrationPromise: Promise<void> | null = null
const mutatedDuringHydration = new Set<string>()

export function registerLocalExecutionSlotSyncAdapter(adapter: LocalAgentSlotSyncAdapter | null): void {
  syncAdapter = adapter
}

export const RUNTIME_KIND_OPTIONS: ReadonlyArray<{ value: CruxRuntimeKind; label: string }> = [
  { value: 'codex', label: 'Codex' },
  { value: 'claudeCode', label: 'Claude Code' },
  { value: 'pi', label: 'Pi SDK' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'custom', label: '其他本机引擎' }
]

export const WORKDIR_MODE_OPTIONS: ReadonlyArray<{ value: CruxWorkingDirectoryMode; label: string }> = [
  { value: 'repo', label: '绑定本机项目目录' },
  { value: 'temp', label: '托管临时目录 (workdir)' }
]

export const MACHINE_VISIBILITY_OPTIONS: ReadonlyArray<{ value: MachineVisibilityScope; label: string; description: string }> = [
  { value: 'personal', label: '仅我个人独享', description: '仅响应我自己发起的对话与任务，不向其他成员暴露本机算力。' },
  { value: 'spaces', label: '指定空间可用', description: '允许选定空间内的协作任务调用本机已就绪的 Runtime。' },
  { value: 'organization', label: '全组织共享', description: '当前组织内具备权限的空间均可调度本机已启用的 Runtime。' }
]

const CLAUDE_APPROVAL_OPTIONS: ReadonlyArray<{ value: LocalApprovalPolicy; label: string }> = [
  { value: 'follow-runtime', label: '跟随 Runtime 默认' },
  { value: 'auto-edit', label: '允许自动改写文件 (auto-edit)' },
  { value: 'on-request', label: '每次命令需确认 (on-request)' },
  { value: 'bypass', label: '跳过确认提示 (bypass)' }
]

const GENERIC_APPROVAL_OPTIONS: ReadonlyArray<{ value: LocalApprovalPolicy; label: string }> = [
  { value: 'follow-runtime', label: '跟随 Runtime 默认' },
  { value: 'on-request', label: '命令执行前询问' },
  { value: 'never', label: '直接执行' }
]

export const APPROVAL_OPTIONS_BY_RUNTIME: Record<CruxRuntimeKind, ReadonlyArray<{ value: LocalApprovalPolicy; label: string }>> = {
  codex: [
    { value: 'follow-runtime', label: '跟随 Runtime 默认' },
    { value: 'on-request', label: '高危动作前询问 (on-request)' },
    { value: 'unless-trusted', label: '仅受信命令自动执行 (unless-trusted)' },
    { value: 'never', label: '全自动免询问 (never)' }
  ],
  'claude-code': CLAUDE_APPROVAL_OPTIONS,
  claudeCode: CLAUDE_APPROVAL_OPTIONS,
  pi: GENERIC_APPROVAL_OPTIONS,
  opencode: GENERIC_APPROVAL_OPTIONS,
  custom: GENERIC_APPROVAL_OPTIONS
}

const DEFAULT_SLOT: LocalExecutionSlot = {
  runtimeKind: 'codex',
  model: 'follow-runtime',
  approvalPolicy: 'follow-runtime',
  workingDirectory: 'temp',
  localWorkdirPath: ''
}

export function runtimeKindLabel(kind: CruxRuntimeKind): string {
  const normalized = normalizeAgentRuntimeKind(kind) ?? kind
  return RUNTIME_KIND_OPTIONS.find((item) => item.value === normalized)?.label ?? kind
}

/** 将具体引擎 ID 映射为协议层 CruxRuntimeKind（覆盖全部 4 个真实引擎）。 */
export function toCruxRuntimeKind(runtimeId: string): CruxRuntimeKind {
  const trimmed = runtimeId.trim()
  if (trimmed === 'claude') return 'claudeCode'
  return normalizeAgentRuntimeKind(trimmed) ?? 'custom'
}

export function resolveRuntimeInstanceId(kind: CruxRuntimeKind, runtimeId?: string): string | undefined {
  const id = runtimeId?.trim() || kind
  if (id === 'custom' || id.startsWith('custom:')) return undefined
  if (id === 'claude-code' || id === 'claudeCode') return 'claude'
  return id
}

export function resolveRuntimeBrandId(slot: Pick<LocalExecutionSlot, 'runtimeKind' | 'runtimeId'>): string {
  return resolveRuntimeInstanceId(slot.runtimeKind, slot.runtimeId) ?? 'unknown'
}

const RUNTIME_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  pi: 'Pi SDK',
  'pi-acp': 'Pi ACP',
  opencode: 'OpenCode',
  qoder: 'Qoder',
  zcode: 'ZCode',
  dsh: 'DeepSeek DSH',
  antigravity: 'Antigravity',
  gemini: 'Gemini CLI'
}

export function resolveRuntimeDisplayName(
  slot: Pick<LocalExecutionSlot, 'runtimeKind' | 'runtimeId'>,
  detectedRuntimes: readonly AcpAgentStatus[] = []
): string {
  const id = resolveRuntimeInstanceId(slot.runtimeKind, slot.runtimeId)
  if (!id) return '待选择本机引擎'
  return RUNTIME_NAMES[id] ?? matchDetectedRuntime(detectedRuntimes, slot.runtimeKind, id)?.name ?? id
}

/** 将 CruxRuntimeKind 或精确 runtimeId 映射到真实的本机 AcpAgentStatus 记录。 */
export function matchDetectedRuntime(agents: readonly AcpAgentStatus[], kind: CruxRuntimeKind, runtimeId?: string): AcpAgentStatus | undefined {
  const id = resolveRuntimeInstanceId(kind, runtimeId)
  if (!id) return undefined
  return agents.find(agent => agent.launchKind !== 'custom' && (agent.runtimeId ?? agent.id) === id)
}

export function resetIncompatibleApprovalForRuntime(
  runtime: CruxRuntimeKind,
  approval: LocalApprovalPolicy
): { approval: LocalApprovalPolicy; cleared: boolean } {
  const options = APPROVAL_OPTIONS_BY_RUNTIME[runtime] ?? GENERIC_APPROVAL_OPTIONS
  const valid = options.some((item) => item.value === approval)
  return valid ? { approval, cleared: false } : { approval: 'follow-runtime', cleared: true }
}

function mapFrontendApprovalToRecord(
  metaApproval: AgentApprovalMode | undefined,
  policy: LocalApprovalPolicy | undefined
): LocalAgentExecutionSlotRecord['approvalMode'] {
  if (metaApproval === 'auto' || policy === 'never' || policy === 'bypass') return 'full-auto'
  if (metaApproval === 'ask') return policy === 'on-request' ? 'suggest' : 'auto-edit'
  if (policy === 'on-request') return 'suggest'
  if (policy === 'auto-edit' || policy === 'unless-trusted') return 'auto-edit'
  return undefined
}

function mapRecordApprovalToFrontend(
  runtimeKind: CruxRuntimeKind,
  approvalMode: LocalAgentExecutionSlotRecord['approvalMode']
): { approvalPolicy?: LocalApprovalPolicy; metaApproval?: AgentApprovalMode } {
  if (!approvalMode) return {}
  if (approvalMode === 'suggest') {
    return {
      approvalPolicy: resetIncompatibleApprovalForRuntime(runtimeKind, 'on-request').approval,
      metaApproval: 'ask'
    }
  }
  if (approvalMode === 'auto-edit') {
    const preferred: LocalApprovalPolicy = runtimeKind === 'claudeCode' || runtimeKind === 'claude-code'
      ? 'auto-edit'
      : runtimeKind === 'codex'
        ? 'unless-trusted'
        : 'follow-runtime'
    return {
      approvalPolicy: resetIncompatibleApprovalForRuntime(runtimeKind, preferred).approval,
      metaApproval: 'ask'
    }
  }
  const preferredFull: LocalApprovalPolicy = runtimeKind === 'claudeCode' || runtimeKind === 'claude-code'
    ? 'bypass'
    : 'never'
  return {
    approvalPolicy: resetIncompatibleApprovalForRuntime(runtimeKind, preferredFull).approval,
    metaApproval: 'auto'
  }
}

function mapFrontendIsolationToRecord(
  workingDirectory: CruxWorkingDirectoryMode | undefined,
  isolationMode: IsolationMode | undefined
): LocalAgentExecutionSlotRecord['isolationMode'] {
  if (workingDirectory === 'temp') return 'managed'
  if (isolationMode === 'in_place') return 'direct'
  if (isolationMode === 'worktree') return 'worktree'
  return undefined
}

export function buildMainAgentSlotInput(
  agentId: string,
  override: Partial<LocalExecutionSlot> | undefined,
  meta?: Pick<AgentExtendedMeta, 'approvalMode' | 'isolationMode'>
): Omit<LocalAgentExecutionSlotRecord, 'updatedAt'> {
  const kindSource = override?.runtimeKind ?? (override?.runtimeId ? toCruxRuntimeKind(override.runtimeId) : undefined)
  const normalizedKind = normalizeAgentRuntimeKind(kindSource ?? (override?.runtimeId === 'claude' ? 'claudeCode' : override?.runtimeId)) ?? undefined
  const engineInstanceId = kindSource || override?.runtimeId
    ? resolveRuntimeInstanceId(kindSource ?? 'custom', override?.runtimeId)
    : undefined
  const model = override?.model && override.model !== 'follow-runtime' ? override.model.trim() : undefined
  const approvalMode = mapFrontendApprovalToRecord(meta?.approvalMode, override?.approvalPolicy)
  const isolationMode = mapFrontendIsolationToRecord(override?.workingDirectory, meta?.isolationMode)
  const workingDirectory = override?.workingDirectory === 'repo'
    ? 'repo'
    : override?.workingDirectory === 'temp'
      ? 'managed'
      : undefined
  const localWorkdirPath = override?.localWorkdirPath?.trim() || undefined

  return {
    agentId,
    ...(normalizedKind ? { runtimeKind: normalizedKind } : {}),
    ...(engineInstanceId ? { engineInstanceId } : {}),
    ...(model ? { model } : {}),
    ...(approvalMode ? { approvalMode } : {}),
    ...(isolationMode ? { isolationMode } : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(localWorkdirPath ? { localWorkdirPath } : {})
  }
}

function recordToOverride(record: LocalAgentExecutionSlotRecord): {
  override: Partial<LocalExecutionSlot>
  metaPatch?: Partial<Pick<AgentExtendedMeta, 'approvalMode' | 'isolationMode'>>
} {
  const override: Partial<LocalExecutionSlot> = {}
  const kindFromRecord = record.runtimeKind ?? (record.engineInstanceId ? toCruxRuntimeKind(record.engineInstanceId) : undefined)
  if (kindFromRecord) override.runtimeKind = kindFromRecord
  const instanceId = record.engineInstanceId?.trim() || (kindFromRecord ? resolveRuntimeInstanceId(kindFromRecord) : undefined)
  if (instanceId) override.runtimeId = instanceId
  if (record.model?.trim()) override.model = record.model.trim()
  if (record.workingDirectory === 'repo') override.workingDirectory = 'repo'
  else if (record.workingDirectory === 'managed') override.workingDirectory = 'temp'
  if (typeof record.localWorkdirPath === 'string') override.localWorkdirPath = record.localWorkdirPath.trim()

  const metaPatch: Partial<Pick<AgentExtendedMeta, 'approvalMode' | 'isolationMode'>> = {}
  if (record.approvalMode) {
    const mapped = mapRecordApprovalToFrontend(kindFromRecord ?? 'codex', record.approvalMode)
    if (mapped.approvalPolicy) override.approvalPolicy = mapped.approvalPolicy
    if (mapped.metaApproval) metaPatch.approvalMode = mapped.metaApproval
  }
  if (record.isolationMode === 'worktree') metaPatch.isolationMode = 'worktree'
  else if (record.isolationMode === 'direct') metaPatch.isolationMode = 'in_place'

  return {
    override,
    ...(Object.keys(metaPatch).length > 0 ? { metaPatch } : {})
  }
}

function pushSlotToHost(agentId: string, override: Partial<LocalExecutionSlot> | undefined): void {
  if (!syncAdapter || !agentId.trim()) return
  const meta = useCollaborationPlatform.getState().agentMeta[agentId]
  const payload = buildMainAgentSlotInput(agentId, override, meta)
  void syncAdapter.saveAgentSlot(payload).catch(() => undefined)
}

function removeSlotFromHost(agentId: string): void {
  if (!syncAdapter || !agentId.trim()) return
  void syncAdapter.removeAgentSlot({ agentId }).catch(() => undefined)
}

interface PersistedState {
  defaultSlot: LocalExecutionSlot
  agentOverrides: Record<string, Partial<LocalExecutionSlot>>
  machineVisibility: MachineVisibilityScope
  allowedSpaceIds: string[]
}

function normalizeStoredRuntimeKind(raw: unknown): CruxRuntimeKind | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = normalizeAgentRuntimeKind(raw)
  if (normalized) return normalized
  return raw === 'custom' ? 'custom' : undefined
}

function loadState(): PersistedState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem('crux.local.execution-slot.v1')
    if (!raw) return { defaultSlot: { ...DEFAULT_SLOT }, agentOverrides: {}, machineVisibility: 'personal', allowedSpaceIds: [] }
    const parsed = JSON.parse(raw) as Partial<PersistedState>
    const runtimeKind: CruxRuntimeKind = normalizeStoredRuntimeKind(parsed.defaultSlot?.runtimeKind) ?? DEFAULT_SLOT.runtimeKind
    const rawApproval = parsed.defaultSlot?.approvalPolicy ?? 'follow-runtime'
    const normalized = resetIncompatibleApprovalForRuntime(runtimeKind, rawApproval)
    const visibility = parsed.machineVisibility === 'spaces' || parsed.machineVisibility === 'organization' ? parsed.machineVisibility : 'personal'
    const rawOverrides = parsed.agentOverrides && typeof parsed.agentOverrides === 'object' ? parsed.agentOverrides : {}
    const agentOverrides: Record<string, Partial<LocalExecutionSlot>> = {}
    for (const [id, entry] of Object.entries(rawOverrides)) {
      if (!entry || typeof entry !== 'object') continue
      const normalizedEntryKind = normalizeStoredRuntimeKind(entry.runtimeKind)
      agentOverrides[id] = {
        ...entry,
        ...(normalizedEntryKind ? { runtimeKind: normalizedEntryKind } : {})
      }
    }
    return {
      defaultSlot: {
        runtimeKind,
        runtimeId: typeof parsed.defaultSlot?.runtimeId === 'string' && parsed.defaultSlot.runtimeId.trim() ? parsed.defaultSlot.runtimeId.trim() : undefined,
        model: typeof parsed.defaultSlot?.model === 'string' && parsed.defaultSlot.model ? parsed.defaultSlot.model : DEFAULT_SLOT.model,
        approvalPolicy: normalized.approval,
        workingDirectory: parsed.defaultSlot?.workingDirectory === 'repo' ? 'repo' : 'temp',
        localWorkdirPath: typeof parsed.defaultSlot?.localWorkdirPath === 'string' ? parsed.defaultSlot.localWorkdirPath : ''
      },
      agentOverrides,
      machineVisibility: visibility,
      allowedSpaceIds: Array.isArray(parsed.allowedSpaceIds) ? parsed.allowedSpaceIds.filter((id): id is string => typeof id === 'string') : []
    }
  } catch {
    return { defaultSlot: { ...DEFAULT_SLOT }, agentOverrides: {}, machineVisibility: 'personal', allowedSpaceIds: [] }
  }
}

function persistState(state: PersistedState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      defaultSlot: state.defaultSlot,
      agentOverrides: state.agentOverrides,
      machineVisibility: state.machineVisibility,
      allowedSpaceIds: state.allowedSpaceIds
    }))
  } catch {
    // 隐私模式下忽略本地存储受限错误。
  }
}

interface LocalExecutionSlotStore extends PersistedState {
  conflictNotice: string | null
  clearConflictNotice: () => void
  setDefaultSlot: (patch: Partial<LocalExecutionSlot>) => void
  setMachineVisibility: (visibility: MachineVisibilityScope, allowedSpaceIds?: string[]) => void
  setAgentOverride: (agentId: string, patch: Partial<LocalExecutionSlot>) => void
  clearAgentOverride: (agentId: string) => void
  syncAgentSlot: (agentId: string) => void
  hydrateAgentSlots: () => Promise<void>
  resolveAgentSlot: (agentId: string, sharedFallback?: { runtimeKind?: CruxRuntimeKind; workingDirectory?: CruxWorkingDirectoryMode }) => {
    slot: LocalExecutionSlot
    overridden: boolean
  }
}

const initial = loadState()

export const useLocalExecutionSlot = create<LocalExecutionSlotStore>()((set, get) => ({
  defaultSlot: initial.defaultSlot,
  agentOverrides: initial.agentOverrides,
  machineVisibility: initial.machineVisibility,
  allowedSpaceIds: initial.allowedSpaceIds,
  conflictNotice: null,
  clearConflictNotice: () => set({ conflictNotice: null }),

  setDefaultSlot: (patch) => {
    const current = get().defaultSlot
    const nextRuntimeRaw = patch.runtimeKind ?? (patch.runtimeId ? toCruxRuntimeKind(patch.runtimeId) : current.runtimeKind)
    const nextRuntime = normalizeStoredRuntimeKind(nextRuntimeRaw) ?? nextRuntimeRaw
    const runtimeId = 'runtimeId' in patch || nextRuntime !== current.runtimeKind ? patch.runtimeId : current.runtimeId
    const changed = resolveRuntimeInstanceId(nextRuntime, runtimeId) !== resolveRuntimeInstanceId(current.runtimeKind, current.runtimeId)
    const nextApprovalCandidate = patch.approvalPolicy ?? current.approvalPolicy
    const checked = resetIncompatibleApprovalForRuntime(nextRuntime, nextApprovalCandidate)
    const nextSlot: LocalExecutionSlot = {
      ...current,
      ...patch,
      runtimeKind: nextRuntime,
      runtimeId,
      model: patch.model ?? (changed ? 'follow-runtime' : current.model),
      approvalPolicy: checked.approval
    }
    const nextState: PersistedState = {
      defaultSlot: nextSlot,
      agentOverrides: get().agentOverrides,
      machineVisibility: get().machineVisibility,
      allowedSpaceIds: get().allowedSpaceIds
    }
    persistState(nextState)
    set({
      defaultSlot: nextSlot,
      conflictNotice: checked.cleared ? `已切换默认 Runtime 为 ${runtimeKindLabel(nextRuntime)}，原不兼容审批策略已重置为「跟随 Runtime 默认」。` : null
    })
  },

  setMachineVisibility: (machineVisibility, nextSpaceIds) => {
    const allowedSpaceIds = nextSpaceIds ?? get().allowedSpaceIds
    const nextState: PersistedState = {
      defaultSlot: get().defaultSlot,
      agentOverrides: get().agentOverrides,
      machineVisibility,
      allowedSpaceIds
    }
    persistState(nextState)
    set({ machineVisibility, allowedSpaceIds })
  },

  setAgentOverride: (agentId, patch) => {
    const state = get()
    const current = state.agentOverrides[agentId]
    const binding = { ...current, ...patch }
    if (patch.runtimeId) binding.runtimeKind = toCruxRuntimeKind(patch.runtimeId)
    else if (patch.runtimeKind) {
      binding.runtimeKind = normalizeStoredRuntimeKind(patch.runtimeKind) ?? patch.runtimeKind
      if (binding.runtimeKind !== current?.runtimeKind) delete binding.runtimeId
    }
    const nextRuntime = binding.runtimeKind ?? state.defaultSlot.runtimeKind
    const previousId = current?.runtimeKind && resolveRuntimeInstanceId(current.runtimeKind, current.runtimeId)
    if ((patch.runtimeKind || patch.runtimeId) && !patch.model && resolveRuntimeInstanceId(nextRuntime, binding.runtimeId) !== previousId) {
      binding.model = 'follow-runtime'
    }
    const checked = resetIncompatibleApprovalForRuntime(nextRuntime, binding.approvalPolicy ?? state.defaultSlot.approvalPolicy)
    if (binding.runtimeKind || binding.approvalPolicy) binding.approvalPolicy = checked.approval
    const nextOverrides = {
      ...state.agentOverrides,
      [agentId]: binding
    }
    persistState({
      defaultSlot: state.defaultSlot,
      agentOverrides: nextOverrides,
      machineVisibility: state.machineVisibility,
      allowedSpaceIds: state.allowedSpaceIds
    })
    set({
      agentOverrides: nextOverrides,
      conflictNotice: checked.cleared ? `该 Agent 的本机 Runtime 已改为 ${runtimeKindLabel(nextRuntime)}，原不兼容审批策略已重置。` : null
    })
    if (hydrationPromise) mutatedDuringHydration.add(agentId)
    pushSlotToHost(agentId, binding)
  },

  clearAgentOverride: (agentId) => {
    const state = get()
    const nextOverrides = { ...state.agentOverrides }
    delete nextOverrides[agentId]
    persistState({
      defaultSlot: state.defaultSlot,
      agentOverrides: nextOverrides,
      machineVisibility: state.machineVisibility,
      allowedSpaceIds: state.allowedSpaceIds
    })
    set({ agentOverrides: nextOverrides, conflictNotice: null })
    if (hydrationPromise) mutatedDuringHydration.add(agentId)
    removeSlotFromHost(agentId)
  },

  syncAgentSlot: (agentId) => {
    const override = get().agentOverrides[agentId]
    if (hydrationPromise) mutatedDuringHydration.add(agentId)
    pushSlotToHost(agentId, override)
  },

  hydrateAgentSlots: async () => {
    if (!syncAdapter) return
    if (hydrationPromise) return hydrationPromise
    const adapter = syncAdapter
    mutatedDuringHydration.clear()
    hydrationPromise = (async () => {
      try {
        const res = await adapter.listAgentSlots()
        if (!res.ok) return
        const remoteSlots = res.data
        const state = get()
        const mergedOverrides: Record<string, Partial<LocalExecutionSlot>> = { ...state.agentOverrides }
        let changed = false
        const platform = useCollaborationPlatform.getState()

        for (const [agentId, record] of Object.entries(remoteSlots)) {
          if (mutatedDuringHydration.has(agentId)) continue
          const { override, metaPatch } = recordToOverride(record)
          const existing = mergedOverrides[agentId]
          const nextOverride: Partial<LocalExecutionSlot> = {
            ...existing,
            ...override,
            localWorkdirPath: record.localWorkdirPath ?? ''
          }
          if (JSON.stringify(existing) !== JSON.stringify(nextOverride)) {
            mergedOverrides[agentId] = nextOverride
            changed = true
          }
          if (metaPatch) {
            const currentMeta = platform.agentMeta[agentId]
            if (
              (metaPatch.approvalMode && currentMeta?.approvalMode !== metaPatch.approvalMode) ||
              (metaPatch.isolationMode && currentMeta?.isolationMode !== metaPatch.isolationMode)
            ) {
              platform.updateAgentMeta(agentId, metaPatch)
            }
          }
        }

        // 将本机已有但主进程尚未落盘的旧 override 一次性同步到主进程真源。
        for (const [agentId, localOverride] of Object.entries(state.agentOverrides)) {
          if (remoteSlots[agentId]) continue
          if (!localOverride || Object.keys(localOverride).length === 0) continue
          pushSlotToHost(agentId, localOverride)
        }

        if (changed) {
          persistState({
            defaultSlot: state.defaultSlot,
            agentOverrides: mergedOverrides,
            machineVisibility: state.machineVisibility,
            allowedSpaceIds: state.allowedSpaceIds
          })
          set({ agentOverrides: mergedOverrides })
        }
      } catch {
        // 忽略主进程离线或预览模式错误。
      } finally {
        mutatedDuringHydration.clear()
        hydrationPromise = null
      }
    })()
    return hydrationPromise
  },

  resolveAgentSlot: (agentId, sharedFallback) => {
    const state = get()
    const override = state.agentOverrides[agentId]
    const overridden = Boolean(override && Object.keys(override).length > 0)
    const legacyTemplate = useCollaborationPlatform.getState().agentMeta[agentId]?.customRuntimeId
    const defaultId = resolveRuntimeInstanceId(state.defaultSlot.runtimeKind, state.defaultSlot.runtimeId)
    const kind = override?.runtimeKind ?? sharedFallback?.runtimeKind
    const runtimeId = legacyTemplate ? undefined
      : kind || override?.runtimeId ? resolveRuntimeInstanceId(kind ?? 'custom', override?.runtimeId)
        : defaultId
    const runtimeKind = runtimeId ? toCruxRuntimeKind(runtimeId) : 'custom'
    const checked = resetIncompatibleApprovalForRuntime(runtimeKind, override?.approvalPolicy ?? state.defaultSlot.approvalPolicy)
    return {
      overridden,
      slot: {
        runtimeKind,
        runtimeId,
        model: override?.model ?? (runtimeId && runtimeId === defaultId ? state.defaultSlot.model : 'follow-runtime'),
        approvalPolicy: checked.approval,
        workingDirectory: override?.workingDirectory ?? sharedFallback?.workingDirectory ?? state.defaultSlot.workingDirectory ?? 'temp',
        localWorkdirPath: override?.localWorkdirPath ?? state.defaultSlot.localWorkdirPath
      }
    }
  }
}))
