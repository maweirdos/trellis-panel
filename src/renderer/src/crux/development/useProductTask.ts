import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTaskSource } from '@/crux/pages/task-detail/use-task-source'
import { useCrux } from '@/crux/store'
import type { CruxTask } from '@shared/crux'
import { taskSignal } from '@shared/crux-task-sync'
import type { ProductTaskApi, ProductTaskReply, ProductTaskView } from '@shared/product-task-entry'

type Permission = ProductTaskView['permissions'][number]
type Operation = 'prepare' | 'start' | 'reconcile' | 'retry' | 'correct' | 'share'
type Accept = (reply: ProductTaskReply) => ProductTaskView | undefined
type Work = (accept: Accept, starting: (entryId: string) => void) => Promise<ProductTaskReply | undefined>

function message(error: unknown): string {
  return error instanceof Error ? error.message : '原操作尚未确认，请核对原任务。'
}

function resultKey(value: ProductTaskView): string {
  return JSON.stringify([value.entryId, value.executionId, value.state, value.outcome, value.cleanupConfirmed,
    value.awaitingOutputReview, value.outputSharePending, value.evidence?.outputs, value.corrections?.at(-1)?.state])
}

/** Observe only the original operation. Polling never claims, retries an upload or sends a prompt. */
export function useProductTask(client: ProductTaskApi, task: CruxTask, resourceRefresh: number, planningOwnerRevision: number,
  onExecutionChanged?: () => void) {
  const context = useCrux(state => state.workspaceContext)
  const deliverySignal = taskSignal(context.taskSignals, task, 'delivery')
  const source = useTaskSource({ spaceId: task.spaceId, taskId: task.id })
  const query = useMemo(() => ({
    workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, taskCreatedAt: task.createdAt,
  }), [context.key, task.id, task.spaceId, task.createdAt])
  const [view, setView] = useState<ProductTaskView>()
  const [operation, setOperation] = useState<Operation>()
  const [stopping, setStopping] = useState(false)
  const [readError, setReadError] = useState('')
  const [failure, setFailure] = useState<{ message: string; startEntryId?: string }>()
  const [refresh, setRefresh] = useState(0)
  const readVersion = useMemo(() => ({ query, state: context.state, updatedAt: task.updatedAt, resourceRefresh,
    planningOwnerRevision, deliverySignal, refresh }),
  [query, context.state, task.updatedAt, resourceRefresh, planningOwnerRevision, deliverySignal, refresh])
  const [loadedVersion, setLoadedVersion] = useState<typeof readVersion>()
  const loading = loadedVersion !== readVersion
  const observed = useRef<ProductTaskView>()
  const ticket = useRef(0)
  const flight = useRef<symbol>()
  const stoppingNow = useRef(false)
  const answered = useRef(new Set<string>())
  const current = useRef({ source, onExecutionChanged })
  current.current = { source, onExecutionChanged }
  const owns = useCallback(() => current.current.source.owns(), [])
  const canWrite = useCallback(() => {
    const state = useCrux.getState()
    const latest = state.snapshot?.tasks.find(item => item.id === task.id && item.spaceId === task.spaceId && item.createdAt === task.createdAt)
    return current.current.source.canWrite() && state.workspaceContext.state === 'connected' &&
      state.workspaceContext.connectionId === context.connectionId && state.workspaceContext.projectId === context.projectId &&
      state.workspaceContext.authorizationRevision === context.authorizationRevision &&
      latest?.updatedAt === task.updatedAt && latest.workflow?.handlerId === state.workspaceContext.actorId &&
      latest.workflow?.stage === 'developing' && latest.assigneeGeneration === task.assigneeGeneration
  }, [task.id, task.spaceId, task.createdAt, task.updatedAt, task.assigneeGeneration,
    context.connectionId, context.projectId, context.authorizationRevision])
  useLayoutEffect(() => () => { flight.current = undefined; ticket.current++ }, [])

  const accept = useCallback((reply: ProductTaskReply, action = false): ProductTaskView | undefined => {
    if (!owns()) return
    if (!reply.ok) {
      if (action) throw Error(reply.error)
      setReadError(reply.error)
      return
    }
    const previous = observed.current
    const next = reply.value
    const same = Boolean(next.entryId && previous?.entryId === next.entryId)
    if (same && previous && next.evidence && previous.evidence && (
      previous.cleanupConfirmed && !next.cleanupConfirmed || previous.outcome && !next.outcome ||
      next.state === 'starting' && ['running', 'idle', 'stop-requested'].includes(previous.state) ||
      previous.promptWritten && !next.promptWritten || previous.state === 'stopped' && next.state !== 'stopped'
    )) return
    if (same && previous?.evidence && ['preparing', 'prepared'].includes(next.state) && !next.blockers.length) return
    const accepted = { ...next, permissions: next.permissions.filter(item => !answered.current.has(`${next.entryId}:${item.requestId}`)) }
    setReadError('')
    if (action || same && previous?.state === 'preparing' && (next.preparationPending || next.state === 'prepared')) {
      setFailure(undefined)
    } else if (next.entryId && !next.historical && next.promptWritten && ['running', 'idle', 'stopped'].includes(next.state)) {
      // A lost Start response can be resolved by the same entry. Other operation failures still need attention.
      setFailure(current => current?.startEntryId === next.entryId ? undefined : current)
    }
    observed.current = accepted
    setView(accepted)
    if (action || previous && resultKey(previous) !== resultKey(accepted)) current.current.onExecutionChanged?.()
    return accepted
  }, [owns])

  const read = useCallback(async (entryId?: string) => {
    if (!owns()) return
    const request = ++ticket.current
    try {
      const reply = await client.read({ ...query, ...(entryId && { entryId }) })
      if (ticket.current === request && (!entryId || !reply.ok || reply.value.entryId === entryId)) accept(reply)
    } catch (cause) {
      if (owns() && ticket.current === request) setReadError(message(cause))
    }
  }, [client, query, accept, owns])
  useEffect(() => {
    let active = true
    void read().finally(() => { if (active && owns()) setLoadedVersion(readVersion) })
    return () => { active = false; ticket.current++ }
  }, [read, owns, readVersion])

  const entryId = view?.entryId
  const poll = Boolean(entryId && !view?.readOnly && !view?.cleanupConfirmed &&
    (operation === 'start' || view?.preparationPending || view?.outputSharePending ||
      view?.corrections?.some(item => ['registered', 'queued', 'dispatching', 'running'].includes(item.state)) ||
      ['starting', 'running', 'stop-requested'].includes(view?.state ?? '') ||
      view?.state === 'unknown' && !view.blockers.length))
  useEffect(() => {
    if (!poll || !entryId || !source.available || loading) return
    let active = true
    const next = async (): Promise<void> => {
      await read(entryId)
      if (active) timer = setTimeout(next, view?.preparationPending ? 2500 : 1500)
    }
    let timer = setTimeout(next, 500)
    return () => { active = false; clearTimeout(timer) }
  }, [entryId, poll, read, loading, source.available, view?.preparationPending])

  const act = async (kind: Operation, work: Work): Promise<void> => {
    if (flight.current || stoppingNow.current || !owns() || view?.readOnly || kind !== 'reconcile' && !canWrite()) return
    const token = Symbol()
    flight.current = token
    const active = (): boolean => flight.current === token && owns()
    const apply: Accept = reply => {
      if (!active()) return
      ticket.current++
      return accept(reply, true)
    }
    ticket.current++
    setOperation(kind)
    setFailure(undefined)
    let startEntryId: string | undefined
    try {
      const reply = await work(apply, id => {
        startEntryId = id
        if (active()) setOperation('start')
      })
      if (reply) apply(reply)
    } catch (cause) {
      if (active()) { setFailure({ message: message(cause), startEntryId }); setRefresh(value => value + 1) }
    } finally {
      if (flight.current === token) { flight.current = undefined; setOperation(undefined) }
    }
  }

  const stop = async (): Promise<void> => {
    if (!entryId || stoppingNow.current || !owns() || observed.current?.entryId !== entryId) return
    stoppingNow.current = true
    flight.current = undefined
    ticket.current++
    setOperation(undefined)
    setStopping(true)
    try {
      const reply = await client.stop({ entryId })
      ticket.current++
      if (owns() && observed.current?.entryId === entryId) accept(reply, true)
    } catch (cause) {
      if (owns()) { setFailure({ message: message(cause) }); setRefresh(value => value + 1) }
    } finally {
      stoppingNow.current = false
      if (owns()) setStopping(false)
    }
  }

  const respond = async (request: Permission, optionId: string): Promise<void> => {
    const latest = observed.current
    if (!entryId || !canWrite() || stoppingNow.current || latest?.entryId !== entryId ||
      latest.historical || latest.readOnly || latest.blockers.length || !latest.permissions.includes(request) ||
      request.expiresAt != null && request.expiresAt <= Date.now()) throw Error('原操作已变化，请刷新后核对。')
    const key = `${entryId}:${request.requestId}`
    if (answered.current.has(key)) return
    ticket.current++
    const reply = await client.permission({ entryId, requestId: request.requestId, optionId, expectedRequest: request.requestDigest })
    if (!owns() || stoppingNow.current || observed.current?.entryId !== entryId) return
    if (!reply.ok) throw Error(reply.error)
    answered.current.add(key)
    ticket.current++
    accept(reply, true)
  }
  return { query, view, operation, loading, stopping, error: failure?.message ?? '', readError, canWrite, act, stop, respond,
    refresh: () => { if (operation || stopping) void read(entryId ?? undefined); else setRefresh(value => value + 1) } }
}
