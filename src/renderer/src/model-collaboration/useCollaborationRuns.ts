import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CollaborationList, CollaborationResult, CollaborationRun } from '@shared/model-collaboration'
import { taskInputCanonical } from '@shared/team-canonical'
import { api } from '../api'
import { matchesRun } from './workbench-scope'

const pending = new Map<string, string>()
const listeners = new Set<() => void>()
function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

async function commandStorageKey(scope: string, input: object): Promise<string> {
  const data = new TextEncoder().encode(taskInputCanonical([scope, input]))
  const digest = await crypto.subtle.digest('SHA-256', data)
  return `crux.collaboration.command.v1:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`
}

export function useCollaborationCommand(key: string, current: () => boolean) {
  const busy = useSyncExternalStore(subscribe, () => pending.get(key))
  const [error, setError] = useState('')
  const live = useRef(false)
  useLayoutEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])

  async function submit(label: string, input: object, send: (commandId: string) => Promise<CollaborationResult<CollaborationRun>>,
    owns: (run: CollaborationRun, commandId: string) => boolean): Promise<CollaborationRun | undefined> {
    if (pending.has(key) || !current() || !live.current) return
    pending.set(key, label)
    listeners.forEach(notify => notify())
    setError('')
    let submitted = false
    try {
      const storageKey = await commandStorageKey(key, input)
      if (!current() || !live.current || document.hidden) return
      const previous = localStorage.getItem(storageKey)
      const commandId = previous ?? crypto.randomUUID()
      if (!previous) localStorage.setItem(storageKey, commandId)
      submitted = true
      const result = await send(commandId)
      if (result.ok && owns(result.value, commandId)) {
        if (localStorage.getItem(storageKey) === commandId) localStorage.removeItem(storageKey)
        return result.value
      }
      if (!result.ok && !result.unconfirmed && !previous && localStorage.getItem(storageKey) === commandId) {
        localStorage.removeItem(storageKey)
      }
      if (current() && live.current) setError(result.ok ? '回执与当前协作不符，请刷新运行记录核对。' : result.error)
    } catch {
      if (current() && live.current) setError(submitted
        ? '未收到操作回执，请先查看运行记录。再次提交相同内容会沿用原命令编号。'
        : '无法保存本机命令编号，尚未提交。请检查本机存储。')
    } finally {
      pending.delete(key)
      listeners.forEach(notify => notify())
    }
  }
  return { busy, error, submit }
}

interface History {
  runs?: CollaborationRun[]
  detail?: CollaborationRun
  error?: string
}

function sameView(previous: CollaborationRun | undefined, run: CollaborationRun): boolean {
  if (previous?.id !== run.id) return false
  if (previous.revision > run.revision) return true
  return previous.revision === run.revision && previous.status === run.status && previous.error === run.error &&
    previous.updatedAt === run.updatedAt && previous.appliedAt === run.appliedAt && previous.deliveredAt === run.deliveredAt &&
    previous.released === run.released && previous.canDeliver === run.canDeliver &&
    previous.pendingAction === run.pendingAction && previous.syncError === run.syncError
}

export function useCollaborationRuns(scope: CollaborationList, selected: string | undefined, current: () => boolean) {
  const [history, setHistory] = useState<History>({})
  const refreshRef = useRef<() => void>()
  const readVersion = useRef(0)
  const refresh = useCallback(() => refreshRef.current?.(), [])
  const accept = useCallback((run: CollaborationRun) => {
    readVersion.current++
    setHistory(previous => {
      if (previous.detail?.id === run.id && previous.detail.revision > run.revision) return previous
      const runs = previous.runs?.map(item => item.id === run.id && item.revision <= run.revision ? run : item)
      return { runs, detail: run }
    })
  }, [])

  useEffect(() => {
    const bridge = api?.modelCollaboration
    if (!bridge || !current()) return
    let live = true
    let reading = false
    let queued = false
    let timer: number | undefined
    let lastList = 0
    let pinned = selected
    const active = () => live && current() && !document.hidden
    const schedule = (delay: number) => {
      window.clearTimeout(timer)
      if (active()) timer = window.setTimeout(read, delay)
    }
    const request = () => {
      if (!active()) return
      if (reading) queued = true
      else if (!queued) {
        queued = true
        schedule(100)
      }
    }
    const read = async (): Promise<void> => {
      if (!active() || reading) return
      const version = readVersion.current
      reading = true
      queued = false
      let interval = 12_000
      let runs: CollaborationRun[] | undefined
      try {
        if (!pinned || !lastList || Date.now() - lastList >= 10_000) {
          const result = await bridge.list(scope)
          if (!active() || version !== readVersion.current) return
          if (!result.ok) throw new Error(result.error)
          runs = result.value.filter(run => matchesRun(run, scope.cwd, scope.team, scope.personal))
          lastList = Date.now()
          pinned ??= runs[0]?.id
        }
        let detail: CollaborationRun | undefined
        if (pinned) {
          const result = await bridge.list({ ...scope, runId: pinned })
          if (!active() || version !== readVersion.current) return
          if (!result.ok) throw new Error(result.error)
          detail = result.value.find(run => run.id === pinned && matchesRun(run, scope.cwd, scope.team, scope.personal))
          if (detail && !['stopped', 'completed', 'failed'].includes(detail.status)) interval = 2_500
        }
        setHistory(previous => {
          const latest = detail && sameView(previous.detail, detail) ? previous.detail : detail
          const error = pinned && !latest ? '未找到这次运行，请重新选择记录。' : undefined
          const entries = runs ?? previous.runs ?? []
          if (previous.runs && latest === previous.detail && error === previous.error &&
            (entries === previous.runs || (entries.length === previous.runs.length &&
              entries.every((entry, index) => sameView(previous.runs?.[index], entry))))) return previous
          return {
            runs: entries.map(item => latest?.id === item.id && latest.revision >= item.revision ? latest : item),
            detail: latest, error
          }
        })
      } catch (cause) {
        if (active() && version === readVersion.current) {
          lastList = 0
          setHistory({ runs, error: cause instanceof Error ? cause.message : '无法读取协作记录。' })
        }
      } finally {
        reading = false
        schedule(queued ? 100 : interval)
      }
    }
    const reload = () => {
      lastList = 0
      queued = false
      request()
    }
    refreshRef.current = reload
    const off = bridge.onChanged?.(request)
    document.addEventListener('visibilitychange', reload)
    void read()
    return () => {
      live = false
      refreshRef.current = undefined
      window.clearTimeout(timer)
      off?.()
      document.removeEventListener('visibilitychange', reload)
    }
  }, [scope, selected, current])

  return { ...history, detail: selected && history.detail?.id !== selected ? undefined : history.detail, refresh, accept }
}
