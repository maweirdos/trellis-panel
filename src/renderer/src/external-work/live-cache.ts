import { create } from 'zustand'
import type { ExternalWorkItem, ExternalWorkItemDetail } from '@shared/external-work'
import { detectExternalBounce, type ExternalStatusCheckpoint } from './jira-space-routing'

export interface ExternalBounceAlert {
  detectedAt: number
  fromStatus: string
  toStatus: string
  latestComment?: {
    author: string
    body: string
    at: number | null
  }
  dismissed?: boolean
}

export interface ExternalLiveEntry {
  item: ExternalWorkItem
  detail?: ExternalWorkItemDetail
  lastCheckedAt: number
  bounce: ExternalBounceAlert | null
  error: string | null
}

const CHECKPOINT_STORAGE_KEY = 'crux.external.live-checkpoints.v1'

export function externalLiveKey(
  ref: { providerId: string; connectionId: string; instanceId: string; remoteId: string }
): string {
  return JSON.stringify([ref.providerId, ref.connectionId, ref.instanceId, ref.remoteId])
}

function loadCheckpoints(): Record<string, ExternalStatusCheckpoint> {
  try {
    const raw = localStorage.getItem(CHECKPOINT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, ExternalStatusCheckpoint>) : {}
  } catch {
    return {}
  }
}

function saveCheckpoints(checkpoints: Record<string, ExternalStatusCheckpoint>): void {
  try {
    const entries = Object.entries(checkpoints).slice(-200)
    localStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // 忽略本地存储受限异常
  }
}

interface ExternalWorkLiveCacheStore {
  entries: Record<string, ExternalLiveEntry>
  checkpoints: Record<string, ExternalStatusCheckpoint>
  checkingKeys: Record<string, boolean>
  setChecking: (key: string, checking: boolean) => void
  recordSnapshot: (
    key: string,
    payload: {
      item: ExternalWorkItem
      detail?: ExternalWorkItemDetail
      bounce?: ExternalBounceAlert | null
    }
  ) => void
  recordError: (key: string, error: string) => void
  dismissBounce: (key: string) => void
  clearBounce: (key: string) => void
}

export const useExternalWorkLiveCache = create<ExternalWorkLiveCacheStore>()((set, get) => ({
  entries: {},
  checkpoints: loadCheckpoints(),
  checkingKeys: {},

  setChecking: (key, checking) => {
    set((state) => ({
      checkingKeys: { ...state.checkingKeys, [key]: checking }
    }))
  },

  recordSnapshot: (key, payload) => {
    const prevEntry = get().entries[key]
    const nextCheckpoint: ExternalStatusCheckpoint = {
      statusName: payload.item.statusName,
      statusCategory: payload.item.statusCategory,
      commentCount: payload.item.commentCount,
      updatedAt: payload.item.updatedAt
    }
    const nextCheckpoints = { ...get().checkpoints, [key]: nextCheckpoint }
    saveCheckpoints(nextCheckpoints)

    const transition = detectExternalBounce(get().checkpoints[key], payload.item)
    const completed = payload.item.statusCategory === 'review' || payload.item.statusCategory === 'done'
    let resolvedBounce = completed ? null : prevEntry?.bounce ?? null
    if (payload.bounce !== undefined) resolvedBounce = payload.bounce
    else if (transition.bounced) {
      resolvedBounce = { detectedAt: payload.item.updatedAt ?? Date.now(), fromStatus: transition.fromStatus, toStatus: transition.toStatus }
    }

    set((state) => ({
      checkpoints: nextCheckpoints,
      entries: {
        ...state.entries,
        [key]: {
          item: payload.item,
          detail: payload.detail ?? prevEntry?.detail,
          lastCheckedAt: Date.now(),
          bounce: resolvedBounce,
          error: null
        }
      }
    }))
  },

  recordError: (key, error) => {
    const prev = get().entries[key]
    if (!prev) return
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: { ...prev, error, lastCheckedAt: Date.now() }
      }
    }))
  },

  dismissBounce: (key) => {
    const prev = get().entries[key]
    if (!prev?.bounce) return
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: {
          ...prev,
          bounce: { ...prev.bounce!, dismissed: true }
        }
      }
    }))
  },

  clearBounce: (key) => {
    const prev = get().entries[key]
    if (!prev?.bounce) return
    set((state) => ({
      entries: {
        ...state.entries,
        [key]: { ...prev, bounce: null }
      }
    }))
  }
}))
