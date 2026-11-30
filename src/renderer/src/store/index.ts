import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { AppState } from './types'
import { sessionSlice } from './slices/session'
import { uiSlice } from './slices/ui'
import { toastSlice } from './slices/toast'
import { viewerSlice } from './slices/viewer'
import { todosSlice } from './slices/todos'
import { inboxSlice } from './slices/inbox'
import { readerSlice } from './slices/reader'
import { observationSlice } from './slices/observation'

type UseAppStore = UseBoundStore<StoreApi<AppState>>
const HMR_STORE_KEY = '__trellis_useApp_hmr_store__'

const createAppStore = (): UseAppStore => create<AppState>()((set, get, store) => ({
  ...sessionSlice(set, get, store),
  ...uiSlice(set, get, store),
  ...toastSlice(set, get, store),
  ...viewerSlice(set, get, store),
  ...todosSlice(set, get, store),
  ...inboxSlice(set, get, store),
  ...readerSlice(set, get, store),
  ...observationSlice(set, get, store)
}))

/**
 * 组合根（TPD-006）：各域切片按 zustand slice 模式组装。
 * 开发态 HMR 复用同一 store 实例，防止上游路由/导航文件热更新后多模块分裂出空白 store；
 * 生产构建下 import.meta.hot 恒为 undefined，直接返回常规实例。
 */
function resolveAppStore(): UseAppStore {
  if (!import.meta.hot) return createAppStore()
  const host = globalThis as typeof globalThis & { [HMR_STORE_KEY]?: UseAppStore }
  host[HMR_STORE_KEY] ??= createAppStore()
  return host[HMR_STORE_KEY]
}

export const useApp: UseAppStore = resolveAppStore()

export { reconcileInbox, loadInbox, saveInbox } from './inbox-storage'
export { normalizeSettings } from './slices/session'
export { observationScopeKey, OBSERVATION_SCOPE_MAX_EVENTS } from './slices/observation'
export type { Page, ToastItem, ViewerTab, InboxState, InboxEntry, AppState, ObservationScopeKey, ObservationScopeState } from './types'
