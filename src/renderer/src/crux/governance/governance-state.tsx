import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import { FeedbackNotice } from '@/my/FeedbackNotice'
import { BrandLoader, Button, DisclosureGrid, SummaryDisclosure, useRetainedValue } from '@/my/ui'
import { supportsCorrectionLessons, type GovernanceCommand, type GovernancePending, type GovernanceReceipt, type GovernanceRecoveryScope, type TeamGovernanceApi } from '@shared/team-governance'
import type { LessonCommand, LessonReceipt } from '@shared/team-lessons'
import type { TaskInputCommand, TaskInputReceipt } from '@shared/team-task-inputs'

type Lane = GovernanceRecoveryScope['lane']
type CommandByLane = { governance: GovernanceCommand; inputs: TaskInputCommand; lessons: LessonCommand }
type ReceiptByLane = { governance: GovernanceReceipt; inputs: TaskInputReceipt; lessons: LessonReceipt }
type Commands<L extends Lane> = {
  busy: boolean
  locked: boolean
  pending: GovernancePending[]
  error: string
  pendingError: string
  missingReceipt: string | null
  activity: { commandId: string; action: CommandByLane[L]['action'] | 'retry' | 'reconcile' } | null
  submit(command: CommandByLane[L]): Promise<ReceiptByLane[L] | null>;
  recover(commandId: string, retry: boolean): Promise<void>; refreshPending(): Promise<void>
}

export function useGovernanceCommands<L extends Lane>(api: TeamGovernanceApi, scope: GovernanceRecoveryScope & { lane: L }, confirmed: () => void): Commands<L>
export function useGovernanceCommands(api: TeamGovernanceApi, scope: GovernanceRecoveryScope, confirmed: () => void): Commands<Lane> {
  const [activity, setActivity] = useState<Commands<Lane>['activity']>(null)
  const [pending, setPending] = useState<GovernancePending[]>([])
  const [error, setError] = useState('')
  const [pendingError, setPendingError] = useState('')
  const [missingReceipt, setMissingReceipt] = useState<string | null>(null)
  const generation = useRef(0), pendingRequest = useRef(0), inFlight = useRef(false)
  const onConfirmed = useRef(confirmed)
  onConfirmed.current = confirmed
  const key = JSON.stringify(scope)
  const refreshPending = useCallback(async (): Promise<void> => {
    const request = ++pendingRequest.current
    try {
      const value = await api.pending(scope)
      if (request !== pendingRequest.current) return
      if (!value.ok) { setPendingError(value.error); return }
      setPendingError('')
      setPending(value.value)
    } catch (cause) {
      if (request === pendingRequest.current) setPendingError(cause instanceof Error ? cause.message : '待核对操作读取失败。')
    }
  }, [api, key])
  useEffect(() => {
    void refreshPending()
    return () => { generation.current++; pendingRequest.current++ }
  }, [refreshPending])
  const execute = async <T,>(
    activity: NonNullable<Commands<Lane>['activity']>, work: () => Promise<T>, action: (value: T) => void
  ): Promise<T | null> => {
    if (inFlight.current) return null
    const captured = generation.current
    inFlight.current = true
    setActivity(activity)
    setError('')
    setMissingReceipt(null)
    try {
      const value = await work()
      if (captured !== generation.current) return null
      action(value)
      await refreshPending()
      return captured === generation.current ? value : null
    } catch (cause) {
      if (captured === generation.current) {
        setError(cause instanceof Error ? cause.message : '操作结果未能确认，请核对原操作。')
        await refreshPending()
      }
      return null
    } finally {
      inFlight.current = false
      setActivity(null)
    }
  }
  const submit = async (command: GovernanceCommand | TaskInputCommand | LessonCommand): Promise<GovernanceReceipt | TaskInputReceipt | LessonReceipt | null> => {
    const work = async (): Promise<GovernanceReceipt | TaskInputReceipt | LessonReceipt> => {
      const { workspaceKey, spaceId } = scope
      let reply
      if (scope.lane === 'lessons') {
        if (!supportsCorrectionLessons(api)) throw Error('请在桌面应用中操作纠偏便签。')
        reply = await api.lessonCommand({ workspaceKey, spaceId, command: command as LessonCommand })
      } else {
        reply = scope.lane === 'inputs'
          ? await api.adopt({ workspaceKey, spaceId, taskId: scope.taskId, taskCreatedAt: scope.taskCreatedAt, command: command as TaskInputCommand })
          : await api.command({ workspaceKey, spaceId, command: command as GovernanceCommand })
      }
      if (!reply.ok) throw new Error(reply.error + (reply.outcomeUnknown ? ' 请核对原操作。' : ''))
      return reply.value.result
    }
    return execute({ commandId: command.commandId, action: command.action }, work, () => onConfirmed.current())
  }
  const recover = async (commandId: string, retry: boolean): Promise<void> => {
    await execute({ commandId, action: retry ? 'retry' : 'reconcile' }, async () => {
      const reply = retry ? await api.retry({ ...scope, commandId }) : await api.reconcile({ ...scope, commandId })
      if (!reply.ok) throw new Error(reply.error + (reply.outcomeUnknown ? ' 原结果仍待核对。' : ''))
      return reply.value
    }, value => {
      if (value) onConfirmed.current()
      else setMissingReceipt(commandId)
    })
  }
  const busy = activity !== null
  return {
    busy, locked: busy || pending.some(row => row.state !== 'rejected'), activity,
    pending, error, pendingError, missingReceipt, submit, recover, refreshPending
  }
}

export function GovernanceActivity({ label }: { label: string }): JSX.Element {
  return <span className="my-page-loading-indicator" role="status">
    <span className="inline-flex items-center gap-1.5 text-my-xs text-my-secondary">
      <BrandLoader size={14} />{label}
    </span>
  </span>
}

export function GovernanceRecovery({ commands }: { commands: Omit<Commands<Lane>, 'locked' | 'submit'> }): JSX.Element {
  const rows = useRetainedValue(commands.pending.length ? commands.pending : null)
  return <div className="min-w-0 space-y-2">
    {commands.error && <FeedbackNotice variant="bar-compact" title="操作待核对" description={commands.error} />}
    {commands.pendingError && <FeedbackNotice variant="bar-compact" title="待核对操作读取失败" description={commands.pendingError}
      actions={<Button size="sm" variant="ghost" disabled={commands.busy} onClick={() => void commands.refreshPending()}>重新读取</Button>} />}
    <DisclosureGrid mode="flow" open={commands.pending.length > 0} animated={!!rows && rows.length <= 40}>
      <div className="min-w-0 space-y-2 rounded-my-base border border-my-line bg-my-layer-1 p-3" aria-label="原操作核对">
        <h4 className="text-my-xs font-medium text-my-primary">待核对操作</h4>
        {rows?.map(row => {
          const action = commands.activity?.commandId === row.commandId ? commands.activity.action : null
          const missing = commands.missingReceipt === row.commandId
          const status = row.state === 'rejected' ? '操作被拒绝' : missing ? '尚未查到原回执' : '结果待核对'
          return <div key={row.commandId} className="min-w-0 space-y-1 text-my-xs text-my-secondary">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex flex-auto items-center">
                <span className={action ? 'invisible' : 'my-phase-swap'} role="status" key={status}>{status}</span>
                {action && <div className="absolute left-0"><GovernanceActivity label={action === 'retry' ? '重试中' : '核对中'} /></div>}
              </div>
              <Button size="sm" aria-busy={action === 'reconcile'} disabled={commands.busy} onClick={() => void commands.recover(row.commandId, false)}>核对原回执</Button>
              {row.canRetry && <Button size="sm" aria-busy={action === 'retry'} disabled={commands.busy} onClick={() => void commands.recover(row.commandId, true)}>重试原操作</Button>}
            </div>
            {row.error && row.error !== commands.error && <FeedbackNotice variant="inline" title="操作异常" description={row.error} announcement={false} />}
            <SummaryDisclosure summary="操作编号">
              <code className="break-all">{row.commandId}</code>
            </SummaryDisclosure>
          </div>
        })}
      </div>
    </DisclosureGrid>
  </div>
}
