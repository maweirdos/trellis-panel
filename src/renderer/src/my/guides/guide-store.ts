import { create, type StoreApi, type UseBoundStore } from 'zustand'
import {
  evaluateAvailability,
  getGuideModuleById,
  GUIDE_MODULES,
  resolveActiveGuideModule
} from './modules'
import { navigateToGuideTarget, readGuideContext } from './router'
import {
  clearGuideProgress,
  loadGuideProgress,
  reconcileModuleProgress,
  saveGuideProgress
} from './storage'
import type {
  GuideActiveTour,
  GuideCenterTab,
  GuideModuleId,
  GuideModuleManifest,
  GuideModuleProgress,
  GuideProgressMap,
  GuideStepDefinition,
  GuideXpRewardEvent
} from './types'

export interface GuideStoreState {
  centerOpen: boolean
  centerTab: GuideCenterTab
  selectedModuleId: GuideModuleId
  tour: GuideActiveTour | null
  progress: GuideProgressMap
  /** 最近一次新完成步骤触发的 XP 奖励事件，供聚光灯与指引中心播放轻庆祝反馈。 */
  lastReward: GuideXpRewardEvent | null

  openCenter: (options?: { moduleId?: GuideModuleId; tab?: GuideCenterTab }) => void
  closeCenter: () => void
  toggleCenter: () => void
  setCenterTab: (tab: GuideCenterTab) => void
  selectModule: (moduleId: GuideModuleId) => void

  startTour: (moduleId: GuideModuleId, startStepId?: string) => boolean
  nextStep: () => void
  prevStep: () => void
  goToStep: (index: number) => void
  stopTour: (options?: { reopenCenter?: boolean }) => void
  completeTour: () => void

  markStepCompleted: (moduleId: GuideModuleId, stepId: string, completed?: boolean) => void
  toggleStepCompleted: (moduleId: GuideModuleId, stepId: string) => void
  acknowledgeModuleUpdate: (moduleId: GuideModuleId) => void
  resetModuleProgress: (moduleId: GuideModuleId) => void
  resetAllProgress: () => void
  clearLastReward: () => void
}

type UseGuideStore = UseBoundStore<StoreApi<GuideStoreState>>
const HMR_GUIDE_STORE_KEY = '__crux_useGuideStore_hmr__'

function updateModuleProgress(
  current: GuideProgressMap,
  manifest: GuideModuleManifest,
  mutator: (prev: GuideModuleProgress | undefined, validCompleted: string[]) => GuideModuleProgress
): GuideProgressMap {
  const prev = current[manifest.id]
  const reconciled = reconcileModuleProgress(manifest, prev)
  const nextEntry = mutator(prev, [...reconciled.completedStepIds])
  const nextMap: GuideProgressMap = { ...current, [manifest.id]: nextEntry }
  saveGuideProgress(nextMap)
  return nextMap
}

function navigateForStep(manifest: GuideModuleManifest, step: GuideStepDefinition): void {
  if (step.route) {
    navigateToGuideTarget(step.route)
  } else {
    navigateToGuideTarget(manifest.entryRoute)
  }
}

/** 从当前活跃 tour 状态中解析出模块清单与当前步骤定义。 */
export function resolveActiveTourStep(tour: GuideActiveTour | null): {
  manifest: GuideModuleManifest
  step: GuideStepDefinition
  stepIndex: number
  totalSteps: number
} | null {
  if (!tour) return null
  const manifest = getGuideModuleById(tour.moduleId)
  if (!manifest) return null
  const stepId = tour.stepIds[tour.stepIndex]
  const step = manifest.steps.find((item) => item.id === stepId)
  if (!step) return null
  return {
    manifest,
    step,
    stepIndex: tour.stepIndex,
    totalSteps: tour.stepIds.length
  }
}

const createGuideStore = (): UseGuideStore => create<GuideStoreState>()((set, get) => ({
  centerOpen: false,
  centerTab: 'guides',
  selectedModuleId: GUIDE_MODULES[0].id,
  tour: null,
  progress: loadGuideProgress(),
  lastReward: null,

  openCenter: (options) => {
    const moduleId = options?.moduleId ?? resolveActiveGuideModule(readGuideContext()).id
    set((state) => ({
      centerOpen: true,
      selectedModuleId: moduleId,
      centerTab: options?.tab ?? state.centerTab,
      tour: null
    }))
  },

  closeCenter: () => set({ centerOpen: false }),

  toggleCenter: () => {
    if (get().centerOpen) {
      set({ centerOpen: false })
    } else {
      get().openCenter()
    }
  },

  setCenterTab: (centerTab) => set({ centerTab }),

  selectModule: (selectedModuleId) => set({ selectedModuleId }),

  startTour: (moduleId, startStepId) => {
    const manifest = getGuideModuleById(moduleId)
    if (!manifest || manifest.steps.length === 0) return false

    const ctx = readGuideContext()
    const availableSteps: GuideStepDefinition[] = []
    let skippedCount = 0

    for (const step of manifest.steps) {
      const availability = evaluateAvailability(step.isAvailable, ctx)
      if (!availability.available && availability.skipInTour !== false && step.id !== startStepId) {
        skippedCount += 1
        continue
      }
      availableSteps.push(step)
    }

    const effectiveSteps = availableSteps.length > 0 ? availableSteps : [...manifest.steps]
    const stepIds = effectiveSteps.map((step) => step.id)
    const reconciled = reconcileModuleProgress(manifest, get().progress[moduleId])

    let stepIndex = 0
    if (startStepId) {
      const explicitIdx = stepIds.indexOf(startStepId)
      if (explicitIdx >= 0) stepIndex = explicitIdx
    } else if (!reconciled.isCompleted && reconciled.completedCount > 0) {
      const firstRemaining = stepIds.findIndex((id) => !reconciled.completedStepIds.includes(id))
      if (firstRemaining >= 0) stepIndex = firstRemaining
    }

    const firstStep = effectiveSteps[stepIndex]
    const now = Date.now()

    const nextProgress = updateModuleProgress(get().progress, manifest, (prev, validCompleted) => ({
      seenSchemaVersion: manifest.schemaVersion,
      completedStepIds: validCompleted,
      ...(prev?.completedAt !== undefined ? { completedAt: prev.completedAt } : {}),
      lastStepId: firstStep.id,
      updatedAt: now
    }))

    set({
      centerOpen: false,
      selectedModuleId: moduleId,
      progress: nextProgress,
      tour: {
        moduleId,
        stepIds,
        stepIndex,
        skippedCount: availableSteps.length > 0 ? skippedCount : 0,
        startedAt: now
      }
    })

    navigateForStep(manifest, firstStep)
    return true
  },

  nextStep: () => {
    const active = resolveActiveTourStep(get().tour)
    if (!active || !get().tour) return

    get().markStepCompleted(active.manifest.id, active.step.id, true)

    const nextIndex = active.stepIndex + 1
    if (nextIndex >= active.totalSteps) {
      get().completeTour()
      return
    }

    const tour = get().tour
    if (!tour) return
    const nextStepId = tour.stepIds[nextIndex]
    const nextStepDef = active.manifest.steps.find((item) => item.id === nextStepId)
    if (!nextStepDef) {
      get().completeTour()
      return
    }

    const nextProgress = updateModuleProgress(get().progress, active.manifest, (prev, validCompleted) => ({
      seenSchemaVersion: active.manifest.schemaVersion,
      completedStepIds: validCompleted,
      ...(prev?.completedAt !== undefined ? { completedAt: prev.completedAt } : {}),
      lastStepId: nextStepDef.id,
      updatedAt: Date.now()
    }))

    set({
      progress: nextProgress,
      tour: { ...tour, stepIndex: nextIndex }
    })

    navigateForStep(active.manifest, nextStepDef)
  },

  prevStep: () => {
    const tour = get().tour
    if (!tour || tour.stepIndex <= 0) return
    get().goToStep(tour.stepIndex - 1)
  },

  goToStep: (index) => {
    const tour = get().tour
    if (!tour) return
    const manifest = getGuideModuleById(tour.moduleId)
    if (!manifest) return
    const clamped = Math.max(0, Math.min(index, tour.stepIds.length - 1))
    const targetStep = manifest.steps.find((item) => item.id === tour.stepIds[clamped])
    if (!targetStep) return

    const nextProgress = updateModuleProgress(get().progress, manifest, (prev, validCompleted) => ({
      seenSchemaVersion: manifest.schemaVersion,
      completedStepIds: validCompleted,
      ...(prev?.completedAt !== undefined ? { completedAt: prev.completedAt } : {}),
      lastStepId: targetStep.id,
      updatedAt: Date.now()
    }))

    set({
      progress: nextProgress,
      tour: { ...tour, stepIndex: clamped }
    })

    navigateForStep(manifest, targetStep)
  },

  stopTour: (options) => {
    const tour = get().tour
    set({
      tour: null,
      ...(options?.reopenCenter && tour ? { centerOpen: true, selectedModuleId: tour.moduleId } : {})
    })
  },

  completeTour: () => {
    const active = resolveActiveTourStep(get().tour)
    if (!active) {
      set({ tour: null })
      return
    }
    const now = Date.now()
    let newlyEarned = false
    let moduleCompleted = false
    const nextProgress = updateModuleProgress(get().progress, active.manifest, (_prev, validCompleted) => {
      const alreadyDone = validCompleted.includes(active.step.id)
      const merged = alreadyDone
        ? validCompleted
        : [...validCompleted, active.step.id]
      const allDone = active.manifest.steps.every((step) => merged.includes(step.id))
      newlyEarned = !alreadyDone
      moduleCompleted = allDone
      return {
        seenSchemaVersion: active.manifest.schemaVersion,
        completedStepIds: merged,
        ...(allDone ? { completedAt: now } : {}),
        lastStepId: active.step.id,
        updatedAt: now
      }
    })
    set((state) => ({
      tour: null,
      progress: nextProgress,
      ...(newlyEarned
        ? {
            lastReward: {
              nonce: (state.lastReward?.nonce ?? 0) + 1,
              moduleId: active.manifest.id,
              stepId: active.step.id,
              points: active.step.points,
              moduleCompleted,
              earnedAt: now
            }
          }
        : {})
    }))
  },

  markStepCompleted: (moduleId, stepId, completed = true) => {
    const manifest = getGuideModuleById(moduleId)
    const targetStep = manifest?.steps.find((step) => step.id === stepId)
    if (!manifest || !targetStep) return
    const now = Date.now()
    let newlyEarned = false
    let moduleCompleted = false
    const nextProgress = updateModuleProgress(get().progress, manifest, (prev, validCompleted) => {
      const alreadyDone = validCompleted.includes(stepId)
      const nextIds = completed
        ? (alreadyDone ? validCompleted : [...validCompleted, stepId])
        : validCompleted.filter((id) => id !== stepId)
      const allDone = manifest.steps.every((step) => nextIds.includes(step.id))
      newlyEarned = completed && !alreadyDone
      moduleCompleted = allDone
      return {
        seenSchemaVersion: manifest.schemaVersion,
        completedStepIds: nextIds,
        ...(allDone ? { completedAt: prev?.completedAt ?? now } : {}),
        lastStepId: stepId,
        updatedAt: now
      }
    })
    set((state) => ({
      progress: nextProgress,
      ...(newlyEarned
        ? {
            lastReward: {
              nonce: (state.lastReward?.nonce ?? 0) + 1,
              moduleId,
              stepId,
              points: targetStep.points,
              moduleCompleted,
              earnedAt: now
            }
          }
        : {})
    }))
  },

  toggleStepCompleted: (moduleId, stepId) => {
    const manifest = getGuideModuleById(moduleId)
    if (!manifest) return
    const reconciled = reconcileModuleProgress(manifest, get().progress[moduleId])
    const isDone = reconciled.completedStepIds.includes(stepId)
    get().markStepCompleted(moduleId, stepId, !isDone)
  },

  acknowledgeModuleUpdate: (moduleId) => {
    const manifest = getGuideModuleById(moduleId)
    if (!manifest) return
    const prev = get().progress[moduleId]
    if (!prev || prev.seenSchemaVersion >= manifest.schemaVersion) return
    const nextProgress = updateModuleProgress(get().progress, manifest, (existing, validCompleted) => ({
      seenSchemaVersion: manifest.schemaVersion,
      completedStepIds: validCompleted,
      ...(existing?.completedAt !== undefined ? { completedAt: existing.completedAt } : {}),
      ...(existing?.lastStepId !== undefined ? { lastStepId: existing.lastStepId } : {}),
      updatedAt: Date.now()
    }))
    set({ progress: nextProgress })
  },

  resetModuleProgress: (moduleId) => {
    const next: GuideProgressMap = { ...get().progress }
    delete next[moduleId]
    saveGuideProgress(next)
    set((state) => ({
      progress: next,
      lastReward: state.lastReward?.moduleId === moduleId ? null : state.lastReward
    }))
  },

  resetAllProgress: () => {
    clearGuideProgress()
    set({ progress: {}, lastReward: null })
  },

  clearLastReward: () => set({ lastReward: null })
}))

function resolveGuideStore(): UseGuideStore {
  if (!import.meta.hot) return createGuideStore()
  const host = globalThis as typeof globalThis & { [HMR_GUIDE_STORE_KEY]?: UseGuideStore }
  host[HMR_GUIDE_STORE_KEY] ??= createGuideStore()
  return host[HMR_GUIDE_STORE_KEY]
}

export const useGuideStore: UseGuideStore = resolveGuideStore()
