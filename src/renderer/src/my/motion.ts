import { useEffect, useState } from 'react'
import { MOTION_EXIT_MS, MOTION_PAGE_MS, prefersReducedMotion } from '@workspace/controls/presence'
import type { Page } from '../store'
import { activeModule, type ModuleId } from './navigation'

export * from '@workspace/controls/presence'

export const MOTION_PAGE_CROSSFADE_MS = MOTION_PAGE_MS
export const MOTION_TOAST_EXIT_MS = MOTION_PAGE_MS
export const MOTION_WINDOW_LEAVE_MS = MOTION_EXIT_MS
export const MOTION_WINDOW_SETTLE_MS = MOTION_PAGE_MS

/** 左侧模块栏从上到下的视觉顺序，用于为一级切换提供空间方向感知。 */
const RAIL_ORDER: ReadonlyArray<ModuleId> = [
  'team',
  'agents',
  'knowledge',
  'machines',
  'integrations',
  'settings'
]

export function railModuleForPage(page: Page): ModuleId {
  const domain = activeModule(page)
  if (page === 'creations') return 'knowledge'
  if (domain === 'home') return 'team'
  if (domain === 'automations') return 'team'
  return domain
}

export type PageTransitionDirection = 'down' | 'up' | 'crossfade' | 'none'

export function getPageTransitionDirection(fromPage: Page | null, toPage: Page): PageTransitionDirection {
  if (!fromPage || fromPage === toPage) return 'none'
  const fromRail = railModuleForPage(fromPage)
  const toRail = railModuleForPage(toPage)
  if (fromRail === toRail) return 'crossfade'
  const fromIndex = RAIL_ORDER.indexOf(fromRail)
  const toIndex = RAIL_ORDER.indexOf(toRail)
  if (fromIndex === -1 || toIndex === -1) return 'crossfade'
  return toIndex > fromIndex ? 'down' : 'up'
}

/* ---------------- 窗口级动效编排（最小化 / 最大化 / 还原 / 聚焦） ---------------- */

export type WindowMotionPhase = 'idle' | 'minimizing' | 'closing' | 'maximizing' | 'unmaximizing'

interface WindowMotionSnapshot {
  maximized: boolean
  focused: boolean
  phase: WindowMotionPhase
}

let windowMotion: WindowMotionSnapshot = {
  maximized: false,
  focused: typeof document === 'undefined' ? true : document.hasFocus(),
  phase: 'idle'
}
const windowMotionListeners = new Set<() => void>()
let phaseResetTimer: number | null = null
let leaveActionTimer: number | null = null

function emitWindowMotion(): void {
  for (const listener of windowMotionListeners) listener()
}

function setWindowMotion(patch: Partial<WindowMotionSnapshot>): void {
  windowMotion = { ...windowMotion, ...patch }
  emitWindowMotion()
}

function schedulePhaseReset(ms: number): void {
  if (phaseResetTimer !== null) window.clearTimeout(phaseResetTimer)
  phaseResetTimer = window.setTimeout(() => {
    phaseResetTimer = null
    if (windowMotion.phase !== 'idle') setWindowMotion({ phase: 'idle' })
  }, ms)
}

export function setWindowMaximizedState(maximized: boolean, animate = true): void {
  const changed = windowMotion.maximized !== maximized
  if (!changed) return
  if (!animate || prefersReducedMotion()) {
    setWindowMotion({ maximized, phase: 'idle' })
    return
  }
  setWindowMotion({ maximized, phase: maximized ? 'maximizing' : 'unmaximizing' })
  schedulePhaseReset(MOTION_WINDOW_SETTLE_MS)
}

export function setWindowFocusedState(focused: boolean): void {
  if (windowMotion.focused === focused && windowMotion.phase === 'idle') return
  if (focused && (windowMotion.phase === 'minimizing' || windowMotion.phase === 'closing')) {
    if (leaveActionTimer !== null) {
      window.clearTimeout(leaveActionTimer)
      leaveActionTimer = null
    }
    setWindowMotion({ focused: true, phase: 'idle' })
    return
  }
  setWindowMotion({ focused })
}

/**
 * 在调用原生最小化/关闭（隐藏到托盘）前，播放短促收束动效（110ms），
 * 并带自动超时兜底复位，确保绝不阻断或让窗口停在不可见状态。
 */
export function runWindowLeaveMotion(kind: 'minimize' | 'close', action: () => void): void {
  if (leaveActionTimer !== null) {
    window.clearTimeout(leaveActionTimer)
    leaveActionTimer = null
  }
  if (prefersReducedMotion()) {
    action()
    return
  }
  setWindowMotion({ phase: kind === 'minimize' ? 'minimizing' : 'closing' })
  leaveActionTimer = window.setTimeout(() => {
    leaveActionTimer = null
    action()
    // 若系统阻止关闭或仍留在前台，在短暂缓冲后自动复位，防止画面停在隐藏态
    schedulePhaseReset(260)
  }, MOTION_WINDOW_LEAVE_MS)
}

export function useWindowMotionState(): WindowMotionSnapshot {
  const [snapshot, setSnapshot] = useState<WindowMotionSnapshot>(windowMotion)
  useEffect(() => {
    const sync = (): void => setSnapshot(windowMotion)
    windowMotionListeners.add(sync)
    sync()
    return () => { windowMotionListeners.delete(sync) }
  }, [])
  return snapshot
}
