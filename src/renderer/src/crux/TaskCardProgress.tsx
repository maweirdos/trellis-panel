import { useEffect, useRef, useState, type JSX } from 'react'
import type { CruxTask } from '@shared/crux'
import { IpcErrorCode } from '@shared/ipc-errors'
import { TASK_CARD_BATCH_SIZE, taskSignal, type TaskCardSummary } from '@shared/crux-task-sync'
import { api } from '../api'
import { Tooltip } from '../my/ui'
import { useInteractionActive } from '../utils/interaction-scope'
import { ACTIVITY_LABELS, executionLabel } from './task-progress-labels'
import { useCrux } from './store'

type Reading = { summary?: TaskCardSummary; serverTime: number }
type Request = { workspaceKey: string; taskId: string; receive: (value: Reading | null | undefined) => void }
const pending = new Set<Request>()
let inFlight = false
let scheduled = false

// Each visible row contributes a cancellable read. Cards never advance the workspace cursor.
async function readVisibleCards(): Promise<void> {
  scheduled = false
  if (inFlight || !pending.size || document.hidden) return
  inFlight = true
  try {
    while (pending.size && !document.hidden) {
      const batch = Array.from(pending).slice(0, TASK_CARD_BATCH_SIZE)
      for (const entry of batch) pending.delete(entry)
      const workspaceKey = useCrux.getState().workspaceContext.key
      const requests = batch.filter(entry => entry.workspaceKey === workspaceKey)
      if (!requests.length) continue
      const taskIds = [...new Set(requests.map(entry => entry.taskId))]
      const result = await api.cruxProgress?.cards?.({ workspaceKey, taskIds }).catch(() => null)
      for (const entry of requests) {
        if (result?.ok) entry.receive({ summary: result.cards.find(card => card.taskId === entry.taskId), serverTime: result.serverTime })
        else entry.receive(result?.code === IpcErrorCode.Version ? undefined : null)
      }
    }
  } finally { inFlight = false }
}

export function TaskCardProgress({ task, board, stage, handler }: {
  task: CruxTask; board?: boolean; stage: string; handler: string
}): JSX.Element {
  const context = useCrux(state => state.workspaceContext)
  const active = useInteractionActive()
  const anchor = useRef<HTMLSpanElement>(null)
  const [reading, setReading] = useState<Reading | null>()
  const progress = taskSignal(context.taskSignals, task, 'progress')
  const owner = JSON.stringify([context.key, context.actorId, context.epoch, context.instanceId, context.authorizationRevision])
  useEffect(() => {
    const element = anchor.current
    if (!element || !active || context.state !== 'connected' || !api.cruxProgress?.cards) return
    let live = true, visible = false, retried = false
    let retry: number | undefined
    const entry: Request = {
      workspaceKey: context.key, taskId: task.id,
      receive(value) {
        if (!live || !visible) return
        const card = value?.summary
        if (card && (card.spaceId !== task.spaceId || card.taskCreatedAt !== task.createdAt)) return
        // A newer server revision may arrive before the two-second workspace refresh.
        if (value === null && !retried) {
          retried = true
          retry = window.setTimeout(schedule, 2600)
          return
        }
        setReading(value)
      }
    }
    const schedule = (): void => {
      if (!visible || document.hidden) { pending.delete(entry); return }
      pending.add(entry)
      if (!scheduled && !inFlight) {
        scheduled = true
        requestAnimationFrame(readVisibleCards)
      }
    }
    const observer = new IntersectionObserver(([target]) => { visible = target.isIntersecting; schedule() })
    observer.observe(element.closest('[data-row-idx],[data-flip-id]') ?? element)
    document.addEventListener('visibilitychange', schedule)
    return () => {
      live = false
      window.clearTimeout(retry)
      observer.disconnect()
      document.removeEventListener('visibilitychange', schedule)
      pending.delete(entry)
    }
  }, [active, owner, context.key, context.state, task.id, task.spaceId, task.createdAt, task.updatedAt, progress])

  const card = reading?.summary
  const execution = card?.execution
  const offline = context.state === 'offline'
  if (!card && reading !== null) return <span ref={anchor} hidden />
  const activity = card?.progress && !execution?.finalized && execution?.nativeState !== 'completed'
    ? ACTIVITY_LABELS[card.progress.state] : undefined
  const status = execution && executionLabel(execution)
  const lastSync = reading?.serverTime ?? context.lastConfirmedAt
  const sync = lastSync && `同步于 ${new Date(lastSync).toLocaleTimeString('zh-CN')}`
  const node = activity === status || (card?.progress?.state === 'running' && execution?.nativeState === 'running') ? undefined : activity
  const summary = [offline && '离线', reading === null && '进度待核对', execution && execution.authority !== 'active' && '上次执行',
    status, node, card?.progress?.step, sync].filter(Boolean).join(' · ')
  const detail = [stage, handler, summary].filter(Boolean).join(' · ')
  return <span ref={anchor} className={board ? 'mt-1.5 block min-w-0 text-my-2xs text-my-secondary' : 'inline-flex min-w-0 max-w-[30%] text-my-2xs text-my-secondary'}>
    <Tooltip label={detail}>
      <span aria-label={detail} className={board ? 'block break-words' : 'truncate'}>
        {board ? detail : summary}
      </span>
    </Tooltip>
  </span>
}
