import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { writeAtomic } from '@main/platform/files'
import { getUserDataPath } from '@main/platform/host-env'
import {
  defaultResourceMonitorSettings,
  matchResourceMonitorPreset,
  recommendedToolchainThreads,
  resourceMonitorSettingsPatchSchema,
  resourceMonitorSettingsSchema,
  type AgentProcessPriority,
  type ResourceMonitorSettings,
  type ResourceMonitorSettingsPatch,
  type ResourceMonitorSettingsState
} from '@shared/resource-monitor'

export function resourceMonitorSettingsPath(): string {
  return join(getUserDataPath(), 'resource-monitor-settings.json')
}

export function logicalCpuCores(): number {
  const fromCpus = os.cpus().length
  if (Number.isFinite(fromCpus) && fromCpus >= 1) return fromCpus
  if (typeof os.availableParallelism === 'function') {
    const parallel = os.availableParallelism()
    if (Number.isFinite(parallel) && parallel >= 1) return parallel
  }
  return 8
}

export function computeToolchainThreadCapEnv(
  settings: Pick<ResourceMonitorSettings, 'capToolchainThreads' | 'processPriority'>,
  cores: number = logicalCpuCores(),
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = {}
): Record<string, string> {
  if (!settings.capToolchainThreads) return {}
  const threads = recommendedToolchainThreads(settings.processPriority, cores)
  const desired: Record<string, string> = {
    VITEST_MAX_FORKS: String(threads),
    VITEST_MAX_THREADS: String(threads),
    CARGO_BUILD_JOBS: String(threads)
  }
  // Windows MSVC/NMake rejects GNU Make's -j flag inside MAKEFLAGS.
  if (platform !== 'win32') {
    desired.MAKEFLAGS = `-j${threads}`
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(desired)) {
    if (baseEnv[key] === undefined) out[key] = value
  }
  return out
}

let cachedMtimeMs = -1
let cachedOverrides: Partial<ResourceMonitorSettings> = {}
let cachedPath = ''

function readFileMtimeMs(path: string): number {
  try {
    return existsSync(path) ? statSync(path).mtimeMs : -1
  } catch {
    return -1
  }
}

function loadOverridesFromDisk(): Partial<ResourceMonitorSettings> {
  const path = resourceMonitorSettingsPath()
  const mtimeMs = readFileMtimeMs(path)
  if (path === cachedPath && mtimeMs === cachedMtimeMs) {
    return cachedOverrides
  }
  cachedPath = path
  cachedMtimeMs = mtimeMs
  if (mtimeMs < 0) {
    cachedOverrides = {}
    return cachedOverrides
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    const parsed = resourceMonitorSettingsPatchSchema.safeParse(raw)
    cachedOverrides = parsed.success ? parsed.data : {}
  } catch {
    cachedOverrides = {}
  }
  return cachedOverrides
}

function mergeWithDefaults(overrides: Partial<ResourceMonitorSettings>, cores: number): ResourceMonitorSettings {
  const defaults = defaultResourceMonitorSettings(cores)
  const candidate = { ...defaults, ...overrides }
  const parsed = resourceMonitorSettingsSchema.safeParse(candidate)
  return parsed.success ? parsed.data : defaults
}

function buildState(overrides: Partial<ResourceMonitorSettings>): ResourceMonitorSettingsState {
  const cores = logicalCpuCores()
  const defaults = defaultResourceMonitorSettings(cores)
  const settings = mergeWithDefaults(overrides, cores)
  const customizedKeys = (Object.keys(defaults) as Array<keyof ResourceMonitorSettings>).filter(
    (key) => settings[key] !== defaults[key]
  )
  const effectivePriority: AgentProcessPriority = settings.processPriority
  return {
    settings,
    defaults,
    isCustomized: customizedKeys.length > 0,
    customizedKeys,
    cpuCores: cores,
    recommendedThreads: recommendedToolchainThreads(effectivePriority, cores),
    toolchainEnvPreview: computeToolchainThreadCapEnv(settings, cores),
    activePreset: matchResourceMonitorPreset(settings, cores),
    platform: process.platform
  }
}

function persistOverrides(overrides: Partial<ResourceMonitorSettings>): void {
  const path = resourceMonitorSettingsPath()
  mkdirSync(dirname(path), { recursive: true })
  writeAtomic(path, JSON.stringify(overrides, null, 2))
  cachedPath = path
  cachedMtimeMs = readFileMtimeMs(path)
  cachedOverrides = { ...overrides }
}

const settingsListeners = new Set<(state: ResourceMonitorSettingsState) => void>()

export function subscribeResourceMonitorSettings(
  listener: (state: ResourceMonitorSettingsState) => void
): () => void {
  settingsListeners.add(listener)
  return () => { settingsListeners.delete(listener) }
}

function notifySettingsListeners(state: ResourceMonitorSettingsState): void {
  for (const listener of [...settingsListeners]) {
    try { listener(state) } catch { /* isolate listeners */ }
  }
}

export function readResourceMonitorSettings(): ResourceMonitorSettings {
  return mergeWithDefaults(loadOverridesFromDisk(), logicalCpuCores())
}

export function readResourceMonitorSettingsState(): ResourceMonitorSettingsState {
  return buildState(loadOverridesFromDisk())
}

export function updateResourceMonitorSettings(
  patch: ResourceMonitorSettingsPatch
): ResourceMonitorSettingsState {
  const parsed = resourceMonitorSettingsPatchSchema.parse(patch)
  const cores = logicalCpuCores()
  const defaults = defaultResourceMonitorSettings(cores)
  const currentOverrides = { ...loadOverridesFromDisk() }
  const nextMerged = mergeWithDefaults({ ...currentOverrides, ...parsed }, cores)
  const nextOverrides: Partial<ResourceMonitorSettings> = {}
  for (const key of Object.keys(defaults) as Array<keyof ResourceMonitorSettings>) {
    if (nextMerged[key] !== defaults[key]) {
      ;(nextOverrides as Record<string, unknown>)[key] = nextMerged[key]
    }
  }
  persistOverrides(nextOverrides)
  const state = buildState(nextOverrides)
  notifySettingsListeners(state)
  return state
}

export function resetResourceMonitorSettings(): ResourceMonitorSettingsState {
  persistOverrides({})
  const state = buildState({})
  notifySettingsListeners(state)
  return state
}
