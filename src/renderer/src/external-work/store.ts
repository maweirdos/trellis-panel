import { create } from 'zustand'
import { api, hasIpc } from '../api'
import { useApp } from '../store'
import { useCrux } from '../crux/store'

export interface PendingExternalWorkTarget {
  readonly providerId?: string
  readonly connectionId?: string
  readonly instanceId?: string
  readonly remoteId?: string
  readonly displayKey: string
  readonly nonce: number
}

let openTargetNonce = 0

interface ExternalWorkNavState {
  /** 在「我的任务」顶栏中当前选中的外部任务源连接 ID；null 表示展示 Crux 原生个人任务。 */
  activeConnectionId: string | null
  /** 各连接最近一次拉取到的条目数缓存（用于顶栏标签轻量计数显示）。 */
  cachedCounts: Record<string, number>
  /** 从全局对话、任务详情或历史记录反跳到外部工单时的待定位目标。 */
  pendingOpenItem: PendingExternalWorkTarget | null
  setActiveConnectionId: (connectionId: string | null) => void
  setCachedCount: (connectionId: string, count: number) => void
  requestOpenItem: (target: Omit<PendingExternalWorkTarget, 'nonce'>) => void
  consumePendingOpenItem: (nonce: number) => void
}

export const useExternalWorkNav = create<ExternalWorkNavState>()((set) => ({
  activeConnectionId: null,
  cachedCounts: {},
  pendingOpenItem: null,
  setActiveConnectionId: (connectionId) => set({ activeConnectionId: connectionId }),
  setCachedCount: (connectionId, count) =>
    set((state) => (
      state.cachedCounts[connectionId] === count
        ? state
        : { cachedCounts: { ...state.cachedCounts, [connectionId]: count } }
    )),
  requestOpenItem: (target) =>
    set((state) => ({
      activeConnectionId: target.connectionId ?? state.activeConnectionId,
      pendingOpenItem: { ...target, nonce: ++openTargetNonce }
    })),
  consumePendingOpenItem: (nonce) =>
    set((state) => (state.pendingOpenItem?.nonce === nonce ? { pendingOpenItem: null } : state))
}))

/** 从应用集成页或其他入口一键跳入「我的任务」对应的外部任务源融合标签（无需先开本机仓库）。 */
export function openExternalSourceInMyTasks(connectionId: string): void {
  useExternalWorkNav.getState().setActiveConnectionId(connectionId)
  useCrux.getState().setModule('my-tasks')
  useApp.getState().setPage('crux')
}

/** 从全局对话、任务详情或 Agent 历史直达「我的任务」并定位到指定外部工单抽屉。 */
export function openExternalWorkItemInMyTasks(target: Omit<PendingExternalWorkTarget, 'nonce'>): void {
  useExternalWorkNav.getState().requestOpenItem(target)
  useCrux.getState().setModule('my-tasks')
  useApp.getState().setPage('crux')
  if (!target.connectionId && target.providerId && hasIpc && api.integrations) {
    void api.integrations.list().then((res) => {
      if (!res.ok) return
      const matched = res.data.connections.find((conn) =>
        conn.enabled
        && conn.providerId === target.providerId
        && (!target.instanceId || conn.instanceId === target.instanceId),
      )
      if (matched) {
        useExternalWorkNav.getState().setActiveConnectionId(matched.id)
      }
    }).catch(() => undefined)
  }
}
