import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api, hasIpc } from '@/api'
import type { OpenArtifactStatus, OpenArtifactSummary } from '@shared/open-artifact'

interface OpenArtifactsCache {
  items: readonly OpenArtifactSummary[]
  status: OpenArtifactStatus | null
  loaded: boolean
  updatedAt: number
}

const moduleCache: OpenArtifactsCache = {
  items: [],
  status: null,
  loaded: false,
  updatedAt: 0
}

let inFlightList: Promise<void> | null = null
let listRevision = 0
const listeners = new Set<() => void>()

function subscribeItems(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function currentItems(): readonly OpenArtifactSummary[] {
  return moduleCache.items
}

function sameArtifactList(
  prev: readonly OpenArtifactSummary[],
  next: readonly OpenArtifactSummary[]
): boolean {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]
    const b = next[i]
    if (
      a.id !== b.id ||
      a.title !== b.title ||
      a.type !== b.type ||
      a.updatedAt !== b.updatedAt ||
      a.thumbnail !== b.thumbnail ||
      a.publicUrl !== b.publicUrl ||
      a.pinned !== b.pinned
    ) {
      return false
    }
  }
  return true
}

function publishItems(items: readonly OpenArtifactSummary[]): void {
  if (sameArtifactList(moduleCache.items, items)) return
  moduleCache.items = items
  for (const listener of listeners) listener()
}

// A confirmed removal invalidates reads started before the receipt, including preloads.
function forgetRemoved(id: string): void {
  listRevision++
  publishItems(moduleCache.items.filter(item => item.id !== id))
}

/**
 * 在应用首屏空闲窗口或悬停入口时轻量预热本机产物索引（不唤醒重型 daemon，仅毫秒读盘）。
 */
export function preloadOpenArtifacts(): Promise<void> {
  if (!hasIpc || !api.openArtifact) return Promise.resolve()
  if (moduleCache.loaded && Date.now() - moduleCache.updatedAt < 5_000) {
    return Promise.resolve()
  }
  if (inFlightList) return inFlightList
  const revision = listRevision
  inFlightList = api.openArtifact
    .list({ ensureDaemon: false })
    .then((listed) => {
      if (listed.ok && revision === listRevision) {
        moduleCache.status = listed.status
        moduleCache.loaded = true
        moduleCache.updatedAt = Date.now()
        publishItems(listed.items)
      }
    })
    .catch(() => undefined)
    .finally(() => {
      inFlightList = null
    })
  return inFlightList
}

export function useOpenArtifacts(enabled: boolean) {
  const items = useSyncExternalStore(subscribeItems, currentItems)
  const [status, setStatus] = useState<OpenArtifactStatus | null>(() => moduleCache.status)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const latestRead = useRef(0)

  useLayoutEffect(() => () => { latestRead.current = 0 }, [enabled])

  const refresh = useCallback(async (ensureDaemon = false): Promise<void> => {
    if (!enabled || !hasIpc || !api.openArtifact) return
    const revision = ++listRevision
    latestRead.current = revision
    setBusy(!moduleCache.loaded || ensureDaemon)
    try {
      const listed = await api.openArtifact.list({ ensureDaemon })
      if (latestRead.current !== revision || revision !== listRevision) return
      if (listed.ok) {
        moduleCache.status = listed.status
        moduleCache.loaded = true
        moduleCache.updatedAt = Date.now()
        publishItems(listed.items)
        setStatus(listed.status)
        setError(null)
      } else {
        setError(listed.error)
      }
    } catch (err) {
      if (latestRead.current === revision && revision === listRevision) {
        setError(err instanceof Error ? err.message : '读取 Open Artifact 产物失败')
      }
    } finally {
      if (latestRead.current === revision) setBusy(false)
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled || !hasIpc || !api.openArtifact) return
    if (moduleCache.loaded) setStatus(moduleCache.status)
    void refresh(false)
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleRefresh = (): void => {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => {
        void refresh(false)
      }, 150)
    }
    const unsubscribe = api.openArtifact.onEvent((event) => {
      if (event.kind === 'status') {
        moduleCache.status = event.status
        setStatus(event.status)
        if (event.status.running) scheduleRefresh()
      } else if (event.kind === 'artifact') {
        scheduleRefresh()
      }
    })
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      unsubscribe()
    }
  }, [enabled, refresh])

  return { items, status, busy, error, refresh, forgetRemoved }
}
