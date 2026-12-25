import type {
  CompanionArtifact,
  CompanionStageMode,
  CompanionTab,
} from '@workspace/collaboration/companion/types'

export type CompanionMotionKind = 'enter' | 'expand' | 'collapse' | 'none'

export interface CompanionState {
  readonly mode: CompanionStageMode
  readonly tabs: readonly CompanionTab[]
  readonly activeTabId: string | null
  readonly swappedArtifactKey: string | null
  readonly readingTask: boolean
  readonly motion: CompanionMotionKind
}

export const INITIAL_COMPANION_STATE: CompanionState = {
  mode: 'drawer',
  tabs: [],
  activeTabId: null,
  swappedArtifactKey: null,
  readingTask: false,
  motion: 'enter',
}

export type CompanionAction =
  | { readonly type: 'reset'; readonly forFreshMount?: boolean }
  | { readonly type: 'open_artifact'; readonly artifact: CompanionArtifact }
  | {
      readonly type: 'open_agent'
      readonly agentId: string | null
      readonly title: string
      readonly pairWithArtifact?: CompanionArtifact
    }
  | {
      readonly type: 'open_execution'
      readonly sessionId: string
      readonly taskId: string
      readonly title: string
      readonly showVerification?: boolean
    }
  | { readonly type: 'select_tab'; readonly tabId: string }
  | { readonly type: 'close_tab'; readonly tabId: string }
  | { readonly type: 'close_all_tabs' }
  | { readonly type: 'set_mode'; readonly mode: CompanionStageMode }
  | { readonly type: 'set_swapped_artifact'; readonly artifactKey: string | null }
  | { readonly type: 'promote_swapped_immersive'; readonly artifactKey: string }
  | { readonly type: 'set_reading_task'; readonly reading: boolean | 'toggle' }

function hasArtifactKey(tabs: readonly CompanionTab[], key: string | null): boolean {
  if (!key) return false
  return tabs.some((tab) => tab.kind === 'artifact' && tab.artifact.key === key)
}

function resolveActiveTabId(tabs: readonly CompanionTab[], preferred: string | null): string | null {
  if (tabs.length === 0) return null
  if (preferred && tabs.some((tab) => tab.id === preferred)) return preferred
  return tabs[tabs.length - 1]?.id ?? null
}

/**
 * 统一收敛状态不变量：
 * 1. 无任何标签时必归 drawer，且清空 activeTabId / swappedArtifactKey / readingTask；
 * 2. activeTabId 始终指向 tabs 内合法标签；
 * 3. swappedArtifactKey 仅在 split 且对应产物标签仍存在时生效；
 * 4. readingTask 仅在 split 且有标签时允许为 true。
 */
function resolveModeMotion(
  prevMode: CompanionStageMode,
  nextMode: CompanionStageMode,
  fallback: CompanionMotionKind,
): CompanionMotionKind {
  if (prevMode === 'drawer' && nextMode === 'split') return 'expand'
  if (prevMode !== 'drawer' && nextMode === 'drawer') return 'collapse'
  if (prevMode !== nextMode) return 'none'
  return fallback
}

function normalizeCompanionState(
  next: CompanionState,
  prevMode: CompanionStageMode,
): CompanionState {
  if (next.tabs.length === 0) {
    const motion =
      next.motion === 'enter' || next.motion === 'none'
        ? next.motion
        : prevMode !== 'drawer'
          ? 'collapse'
          : 'none'
    return {
      ...INITIAL_COMPANION_STATE,
      motion,
    }
  }
  const activeTabId = resolveActiveTabId(next.tabs, next.activeTabId)
  const mode = next.mode
  const swappedArtifactKey =
    mode === 'split' && hasArtifactKey(next.tabs, next.swappedArtifactKey)
      ? next.swappedArtifactKey
      : null
  const readingTask = mode === 'split' ? next.readingTask : false
  return {
    mode,
    tabs: next.tabs,
    activeTabId,
    swappedArtifactKey,
    readingTask,
    motion: resolveModeMotion(prevMode, mode, next.motion),
  }
}

export function companionReducer(state: CompanionState, action: CompanionAction): CompanionState {
  switch (action.type) {
    case 'reset':
      return {
        ...INITIAL_COMPANION_STATE,
        motion: action.forFreshMount ? 'enter' : 'none',
      }

    case 'close_all_tabs':
      return {
        ...INITIAL_COMPANION_STATE,
        motion: state.mode !== 'drawer' ? 'collapse' : 'none',
      }

    case 'open_artifact': {
      const { artifact } = action
      const exists = state.tabs.some((tab) => tab.id === artifact.key)
      const nextTabs: CompanionTab[] = exists
        ? state.tabs.map((tab) =>
            tab.id === artifact.key
              ? { id: artifact.key, kind: 'artifact', title: artifact.title, artifact }
              : tab,
          )
        : [...state.tabs, { id: artifact.key, kind: 'artifact', title: artifact.title, artifact }]
      return normalizeCompanionState(
        {
          mode: 'split',
          tabs: nextTabs,
          activeTabId: artifact.key,
          swappedArtifactKey: null,
          readingTask: false,
          motion: state.motion,
        },
        state.mode,
      )
    }

    case 'open_agent': {
      let nextTabs = [...state.tabs]
      if (
        action.pairWithArtifact &&
        !nextTabs.some((tab) => tab.id === action.pairWithArtifact!.key)
      ) {
        nextTabs = [
          ...nextTabs,
          {
            id: action.pairWithArtifact.key,
            kind: 'artifact',
            title: action.pairWithArtifact.title,
            artifact: action.pairWithArtifact,
          },
        ]
      }
      const hasAgent = nextTabs.some((tab) => tab.id === 'agent-chat')
      const agentTab: CompanionTab = {
        id: 'agent-chat',
        kind: 'agent',
        title: action.title,
        agentId: action.agentId,
      }
      nextTabs = hasAgent
        ? nextTabs.map((tab) => (tab.id === 'agent-chat' ? agentTab : tab))
        : [...nextTabs, agentTab]
      return normalizeCompanionState(
        {
          mode: 'split',
          tabs: nextTabs,
          activeTabId: 'agent-chat',
          swappedArtifactKey: action.pairWithArtifact ? action.pairWithArtifact.key : null,
          readingTask: false,
          motion: state.motion,
        },
        state.mode,
      )
    }

    case 'open_execution': {
      const tabId = `execution:${action.sessionId}`
      const exists = state.tabs.some((tab) => tab.id === tabId)
      const nextTabs: CompanionTab[] = exists
        ? state.tabs.map((tab) =>
            tab.id === tabId && tab.kind === 'execution'
              ? {
                  ...tab,
                  title: action.title,
                  verificationRequest: action.showVerification
                    ? (tab.verificationRequest ?? 0) + 1
                    : undefined,
                }
              : tab,
          )
        : [
            ...state.tabs,
            {
              id: tabId,
              kind: 'execution',
              title: action.title,
              sessionId: action.sessionId,
              taskId: action.taskId,
              verificationRequest: action.showVerification ? 1 : undefined,
            },
          ]
      return normalizeCompanionState(
        {
          mode: 'split',
          tabs: nextTabs,
          activeTabId: tabId,
          swappedArtifactKey: null,
          readingTask: false,
          motion: state.motion,
        },
        state.mode,
      )
    }

    case 'select_tab': {
      const target = state.tabs.find((tab) => tab.id === action.tabId)
      if (!target) return state
      const clearSwap =
        target.kind === 'artifact' && state.swappedArtifactKey === target.artifact.key
      return normalizeCompanionState(
        {
          ...state,
          activeTabId: target.id,
          swappedArtifactKey: clearSwap ? null : state.swappedArtifactKey,
          readingTask: false,
        },
        state.mode,
      )
    }

    case 'close_tab': {
      const nextTabs = state.tabs.filter((tab) => tab.id !== action.tabId)
      if (nextTabs.length === 0) {
        return {
          ...INITIAL_COMPANION_STATE,
          motion: state.mode !== 'drawer' ? 'collapse' : 'none',
        }
      }
      const nextActive =
        state.activeTabId === action.tabId
          ? nextTabs[nextTabs.length - 1]?.id ?? null
          : state.activeTabId
      const nextSwapped =
        state.swappedArtifactKey === action.tabId ? null : state.swappedArtifactKey
      return normalizeCompanionState(
        {
          ...state,
          tabs: nextTabs,
          activeTabId: nextActive,
          swappedArtifactKey: nextSwapped,
        },
        state.mode,
      )
    }

    case 'set_mode': {
      if (action.mode === 'drawer') {
        return normalizeCompanionState(
          {
            ...state,
            mode: 'drawer',
            swappedArtifactKey: null,
            readingTask: false,
          },
          state.mode,
        )
      }
      if (state.tabs.length === 0) {
        return { ...INITIAL_COMPANION_STATE, motion: 'none' }
      }
      return normalizeCompanionState(
        {
          ...state,
          mode: action.mode,
          swappedArtifactKey: action.mode === 'immersive' ? null : state.swappedArtifactKey,
          readingTask: action.mode === 'immersive' ? false : state.readingTask,
        },
        state.mode,
      )
    }

    case 'set_swapped_artifact':
      return normalizeCompanionState(
        {
          ...state,
          swappedArtifactKey: action.artifactKey,
        },
        state.mode,
      )

    case 'promote_swapped_immersive': {
      if (!state.tabs.some((tab) => tab.id === action.artifactKey)) return state
      return normalizeCompanionState(
        {
          ...state,
          mode: 'immersive',
          activeTabId: action.artifactKey,
          swappedArtifactKey: null,
          readingTask: false,
        },
        state.mode,
      )
    }

    case 'set_reading_task': {
      const nextReading =
        action.reading === 'toggle' ? !state.readingTask : action.reading
      return normalizeCompanionState(
        {
          ...state,
          readingTask: nextReading,
        },
        state.mode,
      )
    }
  }
}

export interface CompanionStageSnapshot {
  readonly tabs: readonly CompanionTab[]
  readonly activeTab: CompanionTab
  readonly hasAgentTab: boolean
  readonly firstArtifactTab: Extract<CompanionTab, { kind: 'artifact' }> | null
  readonly activeArtifactInRight: CompanionArtifact | null
}

export function selectCompanionStage(
  state: CompanionState,
  ownerMatches: boolean,
): CompanionStageSnapshot | null {
  if (!ownerMatches || state.mode === 'drawer' || state.tabs.length === 0) return null
  const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId) ?? state.tabs[0] ?? null
  if (!activeTab) return null
  const hasAgentTab = state.tabs.some((tab) => tab.kind === 'agent')
  const firstArtifactTab =
    state.tabs.find(
      (tab): tab is Extract<CompanionTab, { kind: 'artifact' }> => tab.kind === 'artifact',
    ) ?? null
  const activeArtifactInRight = activeTab.kind === 'artifact' ? activeTab.artifact : null
  return {
    tabs: state.tabs,
    activeTab,
    hasAgentTab,
    firstArtifactTab,
    activeArtifactInRight,
  }
}

export function selectSwappedArtifact(state: CompanionState): CompanionArtifact | null {
  if (state.mode !== 'split' || !state.swappedArtifactKey) return null
  const found = state.tabs.find(
    (tab): tab is Extract<CompanionTab, { kind: 'artifact' }> =>
      tab.kind === 'artifact' && tab.artifact.key === state.swappedArtifactKey,
  )
  return found?.artifact ?? null
}
