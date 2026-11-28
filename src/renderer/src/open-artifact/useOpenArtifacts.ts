import { useCallback, useEffect, useState } from 'react'
import type { OpenArtifactStatus, OpenArtifactSummary } from '../../../shared/open-artifact'
import { api, hasIpc } from '../api'

export function useOpenArtifacts(enabled: boolean) {
  const [items, setItems] = useState<readonly OpenArtifactSummary[]>([])
  const [status, setStatus] = useState<OpenArtifactStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async (ensureDaemon = false): Promise<void> => {
    if (!enabled || !hasIpc || !api.openArtifact) return
    setBusy(true)
    setError(null)
    try {
      const currentStatus = await api.openArtifact.status()
      if (currentStatus.ok) {
        setStatus(currentStatus.status)
        if (!ensureDaemon && !currentStatus.status.running) {
          setBusy(false)
          return
        }
      }
      const listed = await api.openArtifact.list()
      if (listed.ok) {
        setItems(listed.items)
        setStatus(listed.status)
      } else {
        setError(listed.error)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 Open Artifact 产物失败')
    } finally {
      setBusy(false)
    }
  }, [enabled])

  useEffect(() => {
    if (!enabled || !hasIpc || !api.openArtifact) return
    void refresh(false)
    return api.openArtifact.onEvent((event) => {
      if (event.kind === 'status') {
        setStatus(event.status)
        if (event.status.running) void refresh(false)
      } else if (event.kind === 'artifact') {
        void refresh(false)
      }
    })
  }, [enabled, refresh])

  return { items, status, busy, error, refresh }
}
