import { useCallback, useEffect, useRef, useState } from 'react'
import { api, hasIpc } from '../api'
import { useInteractionActive, useInteractionGuard } from '../utils/interaction-scope'
import type { AcpAgentStatus } from '../../../shared/types'

const INVENTORY_INTERVAL_MS = 30_000
const FOCUS_BURST_MS = 1_000
let inventorySnapshot: AcpAgentStatus[] = []
let inventoryRead: ReturnType<typeof api.acpAgents> | undefined
const inventoryListeners = new Set<(agents: AcpAgentStatus[]) => void>()

export function publishRuntimeInventorySnapshot(agents: AcpAgentStatus[]): void {
  if (agents === inventorySnapshot) return
  inventorySnapshot = agents
  for (const listener of inventoryListeners) {
    try { listener(agents) } catch { /* 订阅方异常不影响其他监听者 */ }
  }
}

function readInventory(): ReturnType<typeof api.acpAgents> {
  return inventoryRead ??= api.acpAgents().finally(() => { inventoryRead = undefined })
}

/** The sidebar and visible pages share one read. A later action owns its result. */
export async function ensureRuntimeInventoryLoaded(): Promise<void> {
  if (!hasIpc || inventorySnapshot.length > 0) return
  const snapshot = inventorySnapshot
  const reply = await readInventory().catch(() => undefined)
  if (inventorySnapshot === snapshot && reply?.ok && reply.agents) publishRuntimeInventorySnapshot(reply.agents)
}

/** Last displayed local inventory; the visible panel still revalidates it on entry. */
export function getRuntimeInventorySnapshot(): AcpAgentStatus[] {
  return inventorySnapshot
}

export function subscribeRuntimeInventory(listener: (agents: AcpAgentStatus[]) => void): () => void {
  inventoryListeners.add(listener)
  return () => { inventoryListeners.delete(listener) }
}

/** Passive discovery never starts an agent. Probes belong to explicit actions. */
export function useRuntimeInventoryRefresh(options: {
  enabled: boolean
  paused: boolean
  agents: AcpAgentStatus[]
  isCurrent: () => boolean
  onChange: (agents: AcpAgentStatus[]) => void
}): { error: string | null; reading: boolean; invalidate: () => void; clearError: () => void } {
  const active = useInteractionActive()
  const canInteract = useInteractionGuard()
  const latest = useRef(options)
  latest.current = options
  const request = useRef({ pending: false, revision: 0, startedAt: Number.NEGATIVE_INFINITY })
  const wake = useRef<(() => void) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reading, setReading] = useState(options.enabled && hasIpc && active)
  useEffect(() => {
    if (options.enabled) publishRuntimeInventorySnapshot(options.agents)
    setError(null)
  }, [options.agents, options.enabled])
  const invalidate = useCallback(() => { request.current.revision++ }, [])

  useEffect(() => {
    invalidate()
    if (!options.paused) wake.current?.()
  }, [options.paused, invalidate])

  useEffect(() => {
    if (!hasIpc || !options.enabled || !active) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = (): void => { clearTimeout(timer); timer = undefined }
    const schedule = (delay = INVENTORY_INTERVAL_MS): void => {
      clearTimer()
      if (!disposed && document.visibilityState === 'visible' && canInteract()) timer = setTimeout(() => void read(), delay)
    }
    const read = async (): Promise<void> => {
      clearTimer()
      if (disposed || document.visibilityState !== 'visible' || !canInteract()) return
      if (latest.current.paused || !latest.current.isCurrent()) { schedule(); return }
      if (request.current.pending) return
      const sinceLastRead = Date.now() - request.current.startedAt
      if (sinceLastRead < FOCUS_BURST_MS) { schedule(FOCUS_BURST_MS - sinceLastRead); return }
      const revision = request.current.revision
      const source = latest.current.agents
      const snapshot = inventorySnapshot
      const current = (): boolean => !disposed && revision === request.current.revision
        && document.visibilityState === 'visible' && canInteract() && !latest.current.paused
        && latest.current.isCurrent() && source === latest.current.agents && snapshot === inventorySnapshot
      request.current.pending = true
      request.current.startedAt = Date.now()
      setReading(true)
      try {
        const response = await readInventory()
        if (!current()) return
        if (!response.ok || !response.agents) { setError(response.error ?? '引擎状态读取失败，请重新探测。'); return }
        publishRuntimeInventorySnapshot(response.agents)
        latest.current.onChange(response.agents)
        setError(null)
      } catch (cause) {
        if (current()) setError(cause instanceof Error ? cause.message : '引擎状态读取失败，请重新探测。')
      } finally {
        request.current.pending = false
        if (!disposed) setReading(false)
        // A suspended/replaced scope waits for this read rather than starting an overlapping request.
        if (revision !== request.current.revision) wake.current?.()
        else schedule()
      }
    }
    const resume = (): void => { void read() }
    const visibility = (): void => {
      if (document.visibilityState === 'visible') resume()
      else { invalidate(); clearTimer() }
    }
    wake.current = resume
    window.addEventListener('focus', resume)
    document.addEventListener('visibilitychange', visibility)
    resume()
    return () => {
      disposed = true
      invalidate()
      clearTimer()
      if (wake.current === resume) wake.current = null
      window.removeEventListener('focus', resume)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [options.enabled, active, canInteract, invalidate])

  return { error, reading, invalidate, clearError: () => setError(null) }
}
