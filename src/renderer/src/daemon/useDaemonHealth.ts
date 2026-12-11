import { useEffect, useRef } from 'react'
import { create } from 'zustand'
import {
  INITIAL_DAEMON_HEALTH,
  isDaemonUnavailableError,
  isDaemonVersionError,
  type DaemonHealthSnapshot,
} from '../../../shared/daemon'
import { api, hasIpc } from '../api'

interface DaemonHealthState {
  readonly snapshot: DaemonHealthSnapshot
  readonly popoverOpen: boolean
  readonly nudgeTick: number
  readonly switching: boolean
  readonly actionError: string | null
  readonly acceptSnapshot: (next: DaemonHealthSnapshot) => void
  readonly openPopover: () => void
  readonly closePopover: () => void
  readonly togglePopover: () => void
  readonly nudgeAttention: () => void
  readonly clearActionError: () => void
  readonly refresh: () => Promise<void>
  readonly setAutoSwitchOnIdle: (enabled: boolean) => Promise<void>
  readonly switchNow: (force?: boolean) => Promise<boolean>
}

let initialized = false
let unsubscribeHealth: (() => void) | null = null
let hintRefreshTimer: number | null = null

export const useDaemonHealth = create<DaemonHealthState>((set, get) => ({
  snapshot: INITIAL_DAEMON_HEALTH,
  popoverOpen: false,
  nudgeTick: 0,
  switching: false,
  actionError: null,

  acceptSnapshot: (next) => {
    set((prev) => {
      if (next.revision < prev.snapshot.revision && prev.snapshot.revision > 0) return prev
      const closeOnReady = next.phase === 'ready' ? false : prev.popoverOpen
      return {
        snapshot: next,
        popoverOpen: closeOnReady,
        ...(next.phase === 'ready' ? { actionError: null, switching: false } : {}),
      }
    })
  },

  openPopover: () => set({ popoverOpen: true }),
  closePopover: () => set({ popoverOpen: false, actionError: null }),
  togglePopover: () => set((prev) => ({
    popoverOpen: !prev.popoverOpen,
    ...(prev.popoverOpen ? { actionError: null } : {}),
  })),
  nudgeAttention: () => {
    const state = get()
    if (state.snapshot.phase === 'ready') {
      void state.refresh()
    }
    set((prev) => ({ popoverOpen: true, nudgeTick: prev.nudgeTick + 1 }))
  },
  clearActionError: () => set({ actionError: null }),

  refresh: async () => {
    if (!hasIpc || !api?.daemon?.refreshHealth) return
    try {
      const res = await api.daemon.refreshHealth()
      if (res.ok) get().acceptSnapshot(res.data)
    } catch {
      // 刷新失败保持当前快照，不外溢未捕获异常
    }
  },

  setAutoSwitchOnIdle: async (enabled) => {
    if (!hasIpc || !api?.daemon?.setAutoSwitchOnIdle) return
    set({ actionError: null })
    try {
      const res = await api.daemon.setAutoSwitchOnIdle(enabled)
      if (res.ok) get().acceptSnapshot(res.data)
      else set({ actionError: res.error })
    } catch (error) {
      set({ actionError: error instanceof Error ? error.message : '更新自动切换设置失败。' })
    }
  },

  switchNow: async (force = false) => {
    if (!hasIpc || !api?.daemon) return false
    set({ switching: true, actionError: null })
    try {
      if (api.daemon.switchNow) {
        const res = await api.daemon.switchNow({ force })
        if (res.ok) {
          get().acceptSnapshot(res.data)
          return res.data.phase === 'ready'
        }
        set({ actionError: res.error })
        void get().refresh()
        return false
      }
      // 兼容旧 preload：回退到基础 restart
      const legacy = await api.daemon.restart()
      if (!legacy.ok) {
        set({ actionError: legacy.error })
        return false
      }
      return true
    } catch (error) {
      set({ actionError: error instanceof Error ? error.message : '切换后台服务失败，请稍后重试。' })
      return false
    } finally {
      set({ switching: false })
    }
  },
}))

/** 触发一次防抖健康探针（当某个局部业务模块首次撞到 E_VERSION / E_UNAVAILABLE 时唤醒顶栏协调器）。 */
export function notifyRendererDaemonIssue(): void {
  if (!hasIpc || !api?.daemon?.refreshHealth || typeof window === 'undefined') return
  if (hintRefreshTimer !== null) return
  hintRefreshTimer = window.setTimeout(() => {
    hintRefreshTimer = null
    void useDaemonHealth.getState().refresh()
  }, 300)
}

/** 挂载全局守护健康事件订阅（全应用单例，幂等）。 */
export function ensureDaemonHealthSubscribed(): () => void {
  if (!hasIpc || !api?.daemon?.onHealthChanged) return () => {}
  if (!initialized) {
    initialized = true
    unsubscribeHealth = api.daemon.onHealthChanged((snapshot) => {
      useDaemonHealth.getState().acceptSnapshot(snapshot)
    })
    void api.daemon.health?.().then((res) => {
      if (res?.ok) useDaemonHealth.getState().acceptSnapshot(res.data)
    }).catch(() => undefined)
  }
  return () => {
    // 单例长生命周期跟随主窗口，不因局部重渲染解绑
  }
}

export function disposeDaemonHealthSubscription(): void {
  unsubscribeHealth?.()
  unsubscribeHealth = null
  initialized = false
  if (hintRefreshTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(hintRefreshTimer)
    hintRefreshTimer = null
  }
}

/**
 * 全局级联报错抑制判定：
 * - 若错误明确属于后台版本不一致（E_VERSION），始终交由顶栏单点协调器统一处理，局部业务区不再重复画红框或横幅；
 * - 若全局底座当前正处于非 ready 态（updating / update-pending / offline / attention-required），同步静音后台不可用类级联报错。
 */
export function shouldSuppressDaemonCascadeError(
  snapshot: DaemonHealthSnapshot,
  message: string | undefined,
  code?: string,
): boolean {
  if (!hasIpc || !api?.daemon?.health) return false
  if (isDaemonVersionError(message, code)) return true
  if (snapshot.phase !== 'ready' && isDaemonUnavailableError(message, code)) return true
  return false
}

/** 订阅后台从异常/更新态恢复到 ready 的瞬间，自动静默重刷业务数据。 */
export function useDaemonRecoveryEffect(onRecovered: () => void, enabled = true): void {
  const recoveryEpoch = useDaemonHealth((s) => s.snapshot.recoveryEpoch)
  const lastSeenRef = useRef(recoveryEpoch)
  const callbackRef = useRef(onRecovered)
  callbackRef.current = onRecovered

  useEffect(() => {
    if (!enabled) {
      lastSeenRef.current = recoveryEpoch
      return
    }
    if (recoveryEpoch > lastSeenRef.current) {
      lastSeenRef.current = recoveryEpoch
      callbackRef.current()
    }
  }, [enabled, recoveryEpoch])
}
