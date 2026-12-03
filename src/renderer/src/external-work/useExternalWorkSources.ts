import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { IntegrationConnection } from '@shared/integrations'
import { api, hasIpc } from '../api'
import { getExternalWorkPlugin, hasExternalWorkPlugin } from './registry'
import type { ExternalWorkSourceDescriptor } from './types'

function hostLabelOf(connection: IntegrationConnection): string {
  const raw = connection.config.baseUrl?.trim()
  if (!raw) return connection.name
  try {
    const url = new URL(raw)
    return url.host || connection.name
  } catch {
    return connection.name
  }
}

function toDescriptor(connection: IntegrationConnection): ExternalWorkSourceDescriptor | null {
  if (!connection.enabled || !hasExternalWorkPlugin(connection.providerId)) return null
  const plugin = getExternalWorkPlugin(connection.providerId)
  const instanceId = connection.instanceId?.trim() || `${connection.providerId}:${connection.config.baseUrl || connection.id}`
  return {
    connection,
    scope: {
      providerId: connection.providerId,
      connectionId: connection.id,
      connectionRevision: connection.revision,
      instanceId
    },
    label: plugin?.displayName ?? connection.name,
    hostLabel: hostLabelOf(connection)
  }
}

/**
 * 发现当前已启用且支持插件协议的外部任务源（免开本机代码仓库即可工作）。
 * 自动监听 api.integrations.onChanged() 保持与「应用集成」设置实时同步。
 */
export function useExternalWorkSources(): {
  sources: ExternalWorkSourceDescriptor[]
  loading: boolean
  refresh: () => Promise<void>
} {
  const [connections, setConnections] = useState<IntegrationConnection[]>([])
  const [loading, setLoading] = useState<boolean>(hasIpc && Boolean(api.integrations))
  const mounted = useRef(true)

  const refresh = useCallback(async () => {
    if (!hasIpc || !api.integrations) {
      setConnections([])
      setLoading(false)
      return
    }
    try {
      const result = await api.integrations.list()
      if (!mounted.current) return
      if (result.ok) {
        setConnections(result.data.connections)
      }
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void refresh()
    if (!hasIpc || !api.integrations?.onChanged) return () => { mounted.current = false }
    const unsubscribe = api.integrations.onChanged(() => {
      void refresh()
    })
    return () => {
      mounted.current = false
      unsubscribe()
    }
  }, [refresh])

  const sources = useMemo(() => {
    const raw = connections.map(toDescriptor).filter((item): item is ExternalWorkSourceDescriptor => Boolean(item))
    // 若同厂商有多个连接，在标签上附加主机名区分，避免同名歧义
    const counts = new Map<string, number>()
    for (const item of raw) {
      counts.set(item.connection.providerId, (counts.get(item.connection.providerId) ?? 0) + 1)
    }
    return raw.map((item) => (
      (counts.get(item.connection.providerId) ?? 0) > 1
        ? { ...item, label: `${item.label} · ${item.hostLabel}` }
        : item
    ))
  }, [connections])

  return { sources, loading, refresh }
}
