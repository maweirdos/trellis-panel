import { useCallback, useEffect, useRef, useState } from 'react'
import type { OpenArtifactStatus, OpenArtifactSummary } from '../../../shared/open-artifact'
import { api, hasIpc } from '../api'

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

/**
 * 在应用首屏空闲窗口或悬停入口时轻量预热本机产物索引（不唤醒重型 daemon，仅毫秒读盘）。
 */
export function preloadOpenArtifacts(): Promise<void> {
  if (!hasIpc || !api.openArtifact) return Promise.resolve()
  if (moduleCache.loaded && Date.now() - moduleCache.updatedAt < 5_000) {
    return Promise.resolve()
  }
  if (inFlightList) return inFlightList
  inFlightList = api.openArtifact
    .list({ ensureDaemon: false })
    .then((listed) => {
      if (listed.ok) {
        if (!sameArtifactList(moduleCache.items, listed.items)) {
          moduleCache.items = listed.items
        }
        moduleCache.status = listed.status
        moduleCache.loaded = true
        moduleCache.updatedAt = Date.now()
      }
    })
    .catch(() => undefined)
    .finally(() => {
      inFlightList = null
    })
  return inFlightList
}

export function useOpenArtifacts(enabled: boolean) {
  const [items, setItems] = useState<readonly OpenArtifactSummary[]>(() => moduleCache.items)
  const [status, setStatus] = useState<OpenArtifactStatus | null>(() => moduleCache.status)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async (ensureDaemon = false): Promise<void> => {
    if (!enabled || !hasIpc || !api.openArtifact) return
    // 已有缓存时后台静默更新，不让按钮/页面闪烁 loading 态
    if (!moduleCache.loaded || ensureDaemon) {
      setBusy(true)
    }
    setError(null)
    try {
      const listed = await api.openArtifact.list({ ensureDaemon })
      if (!mountedRef.current) return
      if (listed.ok) {
        if (!sameArtifactList(moduleCache.items, listed.items)) {
          moduleCache.items = listed.items
        }
        moduleCache.status = listed.status
        moduleCache.loaded = true
        moduleCache.updatedAt = Date.now()
        setItems((prev) => (sameArtifactList(prev, listed.items) ? prev : listed.items))
        setStatus(listed.status)
      } else {
        setError(listed.error)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : '读取 Open Artifact 产物失败')
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled || !hasIpc || !api.openArtifact) return
    if (moduleCache.loaded) {
      setItems((prev) => (sameArtifactList(prev, moduleCache.items) ? prev : moduleCache.items))
      setStatus(moduleCache.status)
    }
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

  return { items, status, busy, error, refresh }
}
