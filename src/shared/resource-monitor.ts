import { z } from 'zod'
import type { IpcFail } from './ipc-errors'
import type { ResourceTier } from './resource-tier'

export const RESOURCE_MONITOR_MAX_CONCURRENT_CAP = 64

export const resourceMonitorPresetIdSchema = z.enum(['auto', 'quiet', 'balanced', 'performance', 'custom'])
export type ResourceMonitorPresetId = z.infer<typeof resourceMonitorPresetIdSchema>

export const agentProcessPrioritySchema = z.enum(['normal', 'low', 'lowest'])
export type AgentProcessPriority = z.infer<typeof agentProcessPrioritySchema>

export const resourceMonitorIntervalMsSchema = z.union([z.literal(1000), z.literal(2000), z.literal(5000)])
export type ResourceMonitorIntervalMs = z.infer<typeof resourceMonitorIntervalMsSchema>

export const resourceMonitorWindowMinutesSchema = z.union([z.literal(10), z.literal(30), z.literal(60)])
export type ResourceMonitorWindowMinutes = z.infer<typeof resourceMonitorWindowMinutesSchema>

export const resourceMonitorTriggerModeSchema = z.enum(['always', 'alert', 'hidden'])
export type ResourceMonitorTriggerMode = z.infer<typeof resourceMonitorTriggerModeSchema>

export const resourceMonitorHeaderMetricSchema = z.enum(['cpu-mem', 'agent-load'])
export type ResourceMonitorHeaderMetric = z.infer<typeof resourceMonitorHeaderMetricSchema>

export const resourceMonitorSettingsSchema = z.object({
  governanceMode: z.enum(['auto', 'manual']),
  maxConcurrentCommands: z.number().int().min(0).max(RESOURCE_MONITOR_MAX_CONCURRENT_CAP),
  processPriority: agentProcessPrioritySchema,
  capToolchainThreads: z.boolean(),
  autoReclaimOnPressure: z.boolean(),
  sampleIntervalMs: resourceMonitorIntervalMsSchema,
  historyWindowMinutes: resourceMonitorWindowMinutesSchema,
  showTitleBarTrigger: resourceMonitorTriggerModeSchema,
  headerMetricMode: resourceMonitorHeaderMetricSchema,
  enableOsProcessScan: z.boolean(),
  cpuAlertThreshold: z.number().int().min(50).max(99),
  memoryAlertThreshold: z.number().int().min(50).max(99)
}).strict()

export type ResourceMonitorSettings = z.infer<typeof resourceMonitorSettingsSchema>

export const resourceMonitorSettingsPatchSchema = resourceMonitorSettingsSchema.partial().strict()
export type ResourceMonitorSettingsPatch = z.infer<typeof resourceMonitorSettingsPatchSchema>

export const DEFAULT_RESOURCE_MONITOR_SETTINGS: Readonly<ResourceMonitorSettings> = {
  governanceMode: 'auto',
  maxConcurrentCommands: 0,
  processPriority: 'low',
  capToolchainThreads: true,
  autoReclaimOnPressure: true,
  sampleIntervalMs: 2000,
  historyWindowMinutes: 30,
  showTitleBarTrigger: 'always',
  headerMetricMode: 'cpu-mem',
  enableOsProcessScan: true,
  cpuAlertThreshold: 85,
  memoryAlertThreshold: 85
}

export type GovernanceFields = Pick<
  ResourceMonitorSettings,
  'governanceMode' | 'maxConcurrentCommands' | 'processPriority' | 'capToolchainThreads' | 'autoReclaimOnPressure'
>

/** Balanced concurrency equals half logical cores (minimum 2, capped at 64). */
export function balancedConcurrency(cores: number): number {
  const safeCores = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 8
  return Math.min(RESOURCE_MONITOR_MAX_CONCURRENT_CAP, Math.max(2, Math.ceil(safeCores / 2)))
}

export function recommendedToolchainThreads(priority: AgentProcessPriority, cores: number): number {
  const safeCores = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 8
  const divisor = priority === 'lowest' ? 4 : 2
  return Math.max(1, Math.ceil(safeCores / divisor))
}

export function defaultResourceMonitorSettings(cores?: number): ResourceMonitorSettings {
  return {
    ...DEFAULT_RESOURCE_MONITOR_SETTINGS,
    maxConcurrentCommands: balancedConcurrency(cores ?? 8)
  }
}

export function presetGovernanceValues(
  id: Exclude<ResourceMonitorPresetId, 'custom'>,
  cores: number
): GovernanceFields {
  switch (id) {
    case 'auto':
      return {
        governanceMode: 'auto',
        maxConcurrentCommands: balancedConcurrency(cores),
        processPriority: 'low',
        capToolchainThreads: true,
        autoReclaimOnPressure: true
      }
    case 'quiet':
      return {
        governanceMode: 'manual',
        maxConcurrentCommands: 2,
        processPriority: 'lowest',
        capToolchainThreads: true,
        autoReclaimOnPressure: true
      }
    case 'balanced':
      return {
        governanceMode: 'manual',
        maxConcurrentCommands: balancedConcurrency(cores),
        processPriority: 'low',
        capToolchainThreads: true,
        autoReclaimOnPressure: true
      }
    case 'performance':
      return {
        governanceMode: 'manual',
        maxConcurrentCommands: 0,
        processPriority: 'normal',
        capToolchainThreads: false,
        autoReclaimOnPressure: false
      }
  }
}

export function matchResourceMonitorPreset(
  settings: GovernanceFields,
  cores: number
): ResourceMonitorPresetId {
  for (const id of ['auto', 'quiet', 'balanced', 'performance'] as const) {
    const preset = presetGovernanceValues(id, cores)
    if (
      settings.governanceMode === preset.governanceMode &&
      settings.maxConcurrentCommands === preset.maxConcurrentCommands &&
      settings.processPriority === preset.processPriority &&
      settings.capToolchainThreads === preset.capToolchainThreads &&
      settings.autoReclaimOnPressure === preset.autoReclaimOnPressure
    ) {
      return id
    }
  }
  return 'custom'
}

export interface ResourceMonitorSettingsState {
  settings: ResourceMonitorSettings
  defaults: ResourceMonitorSettings
  isCustomized: boolean
  customizedKeys: Array<keyof ResourceMonitorSettings>
  cpuCores: number
  recommendedThreads: number
  toolchainEnvPreview: Record<string, string>
  activePreset: ResourceMonitorPresetId
  platform: string
}

export type MonitoredProcessKind =
  | 'main'
  | 'renderer'
  | 'gpu'
  | 'utility'
  | 'daemon'
  | 'agent-claude'
  | 'agent-codex'
  | 'agent-pi'
  | 'agent-acp'
  | 'agent-zcode'
  | 'agent-opencode'
  | 'child'

export interface MonitoredProcessEntry {
  pid: number
  ppid: number | null
  kind: MonitoredProcessKind
  label: string
  cpuPercent: number
  memoryBytes: number
  processCount: number
  terminable: boolean
  reclaimable: boolean
  processInstanceId?: string
  priorityApplied?: AgentProcessPriority | null
}

export interface ResourceMonitorPoint {
  atMs: number
  cpuPercent: number
  memoryPercent: number
  agentCpuPercent: number
  appCpuPercent: number
  memoryPressurePercent: number
  gpuCpuPercent?: number | null
  rxBytesPerSec: number | null
  txBytesPerSec: number | null
  activeAgentCount: number
  tier: ResourceTier
}

export interface ResourceMonitorSnapshot {
  capturedAtMs: number
  paused: boolean
  platform: string
  appVersion: string
  osUptimeSeconds: number
  appUptimeSeconds: number
  tier: ResourceTier
  cpu: {
    model: string
    cores: number
    speedMhz: number
    percent: number
    corePercents: number[]
  }
  memory: {
    totalBytes: number
    usedBytes: number
    freeBytes: number
    percent: number
    pressurePercent: number
    appMemoryBytes: number
    agentMemoryBytes: number
  }
  storage: {
    mountPath: string
    totalBytes: number
    usedBytes: number
    freeBytes: number
    percent: number
  } | null
  network: {
    supported: boolean
    rxBytesPerSec: number | null
    txBytesPerSec: number | null
    interfaceName: string | null
  }
  power: {
    supported: boolean
    onBattery: boolean | null
    percent: number | null
    charging: boolean | null
  }
  gpu: {
    processCpuPercent: number | null
    processMemoryBytes: number | null
  }
  daemon: {
    running: boolean
    pid: number | null
    childProcessCount: number
    cpuPercent: number
    memoryBytes: number
  }
  runtime: {
    electronVersion: string
    nodeVersion: string
    mainLatencyMs: number
    osScanEnabled: boolean
    osScanLastAtMs: number | null
    osScanError: string | null
    totalProcesses: number
    agentProcessCount: number
    effectivePriorityTier: AgentProcessPriority
    effectiveConcurrencyLimit: number
    toolchainThreads: number | null
    workspaceRoot: string | null
    settingsPath: string
  }
  entries: MonitoredProcessEntry[]
  history: ResourceMonitorPoint[]
}

export const resourceMonitorSubscribeOptionsSchema = z.object({
  includeProcessScan: z.boolean().optional(),
  windowMinutes: resourceMonitorWindowMinutesSchema.optional()
}).strict()

export type ResourceMonitorSubscribeOptions = z.infer<typeof resourceMonitorSubscribeOptionsSchema>

export const resourceMonitorTerminateSchema = z.object({
  pid: z.number().int().positive(),
  processInstanceId: z.string().min(1).max(256)
}).strict()

export type ResourceMonitorTerminateInput = z.infer<typeof resourceMonitorTerminateSchema>

export interface ResourceMonitorReclaimResult {
  ok: boolean
  clearedCache: boolean
  freedHintBytes: number
  beforeAppMemoryBytes: number
  afterAppMemoryBytes: number
}

export interface ResourceMonitorDesktopApi {
  getSettings: () => Promise<ResourceMonitorSettingsState>
  updateSettings: (patch: ResourceMonitorSettingsPatch) => Promise<{ ok: true; state: ResourceMonitorSettingsState } | IpcFail>
  resetSettings: () => Promise<{ ok: true; state: ResourceMonitorSettingsState } | IpcFail>
  getSnapshot: (windowMinutes?: ResourceMonitorWindowMinutes) => Promise<ResourceMonitorSnapshot>
  subscribe: (options?: ResourceMonitorSubscribeOptions) => Promise<{ ok: true }>
  unsubscribe: () => Promise<{ ok: true }>
  setPaused: (paused: boolean) => Promise<{ ok: true; paused: boolean }>
  reclaimMemory: () => Promise<ResourceMonitorReclaimResult>
  terminateProcess: (input: ResourceMonitorTerminateInput) => Promise<{ ok: true; pid: number; kind: string } | IpcFail>
  onSample: (cb: (snapshot: ResourceMonitorSnapshot) => void) => () => void
  onSettingsChanged: (cb: (state: ResourceMonitorSettingsState) => void) => () => void
}
