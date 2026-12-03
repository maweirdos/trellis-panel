import { create } from 'zustand'
import { useApp } from '../store'
import { useCrux } from '../crux/store'

interface ExternalWorkNavState {
  /** 在「我的任务」顶栏中当前选中的外部任务源连接 ID；null 表示展示 Crux 原生个人任务。 */
  activeConnectionId: string | null
  /** 各连接最近一次拉取到的条目数缓存（用于顶栏标签轻量计数显示）。 */
  cachedCounts: Record<string, number>
  setActiveConnectionId: (connectionId: string | null) => void
  setCachedCount: (connectionId: string, count: number) => void
}

export const useExternalWorkNav = create<ExternalWorkNavState>()((set) => ({
  activeConnectionId: null,
  cachedCounts: {},
  setActiveConnectionId: (connectionId) => set({ activeConnectionId: connectionId }),
  setCachedCount: (connectionId, count) =>
    set((state) => (
      state.cachedCounts[connectionId] === count
        ? state
        : { cachedCounts: { ...state.cachedCounts, [connectionId]: count } }
    ))
}))

/** 从应用集成页或其他入口一键跳入「我的任务」对应的外部任务源融合标签（无需先开本机仓库）。 */
export function openExternalSourceInMyTasks(connectionId: string): void {
  useExternalWorkNav.getState().setActiveConnectionId(connectionId)
  useCrux.getState().setModule('my-tasks')
  useApp.getState().setPage('crux')
}
