import { X } from 'lucide-react'
import { useEffect, useState, type JSX } from 'react'
import { api } from '@/api'
import { useCrux } from '@/crux/store'
import { LazyStage, Modal, Tooltip } from '@/my/ui'
import { hasExternalWorkApi, type ExternalWorkItemDetail } from '@shared/external-work'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { ExternalDeliveryPanel } from './ExternalDeliveryPanel'
import { getExternalWorkPlugin, useExternalWorkSources } from './index'
import { externalLiveKey } from './live-cache'

export default function TaskExternalDeliveryAction({
  session,
  onClose,
  onOpenSession,
}: {
  session: TaskExecutionSession
  onClose: () => void
  onOpenSession?: (session: TaskExecutionSession) => void
}): JSX.Element | null {
  const workspace = useCrux(state => state.workspaceContext.key)
  useEffect(() => {
    if (workspace !== session.workspaceKey) onClose()
  }, [workspace, session.workspaceKey, onClose])
  if (!session.externalRef || session.workspaceKey !== workspace || session.intent !== 'implement') return null
  return <SessionDelivery key={session.id} session={session} onClose={onClose} onOpenSession={onOpenSession} />
}

function SessionDelivery({
  session,
  onClose,
  onOpenSession,
}: {
  session: TaskExecutionSession
  onClose: () => void
  onOpenSession?: (session: TaskExecutionSession) => void
}): JSX.Element {
  const { sources, loading } = useExternalWorkSources()
  const ref = session.externalRef!
  const scope = sources.find(({ scope }) => scope.providerId === ref.providerId && scope.connectionId === ref.connectionId &&
    scope.instanceId === ref.instanceId && scope.connectionRevision === ref.connectionRevision)?.scope
  const plugin = scope && getExternalWorkPlugin(scope.providerId)
  const [detail, setDetail] = useState<ExternalWorkItemDetail>()
  const [error, setError] = useState('')
  const task = useCrux(state => state.snapshot?.tasks.find(row => row.externalRef && externalLiveKey(row.externalRef) === externalLiveKey(ref) &&
    (!session.taskCreatedAt || (row.id === session.taskId && row.spaceId === session.spaceId && row.createdAt === session.taskCreatedAt))))
  useEffect(() => {
    if (!scope) return
    if (!hasExternalWorkApi(api.externalWork)) { setError('请在桌面端打开工单。'); return }
    let cancelled = false
    void api.externalWork.getItem({ ...scope, remoteId: ref.remoteId, displayKey: ref.displayKey }).then(result => {
      if (cancelled) return
      if (!result.ok) setError(result.error)
      else if (externalLiveKey(result.data.item.ref) !== externalLiveKey(ref)) setError('工单来源已变化。')
      else setDetail(result.data)
    }).catch(() => { if (!cancelled) setError('工单读取失败。') })
    return () => { cancelled = true }
  }, [scope, ref.remoteId, ref.displayKey])
  const ready = Boolean(scope && plugin && detail && (!session.taskCreatedAt || task))
  const isWaiting = !error && (loading || Boolean(scope && !detail))
  return (
    <Modal open onClose={onClose} width={540} ariaLabel={`提测与记录 ${ref.displayKey}`}>
      <div className="te-launch-modal">
        <header className="te-modal-header">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="te-popover-title">提测与记录</h2>
            <span className="shrink-0 font-mono text-my-xs text-my-tertiary">{ref.displayKey}</span>
          </div>
          <Tooltip label="关闭">
            <button
              type="button"
              className="my-icon-control"
              aria-label="关闭弹窗"
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </Tooltip>
        </header>
        <LazyStage layout="flow" variant="subview" loading={isWaiting} label="读取工单">
          {ready && scope && plugin && detail ? (
            <ExternalDeliveryPanel
              scope={scope}
              detail={detail}
              task={task}
              plugin={plugin}
              session={session}
              onCompleted={onClose}
              onNavigate={onClose}
              onOpenSession={onOpenSession ? (target) => {
                onClose()
                onOpenSession(target)
              } : undefined}
            />
          ) : isWaiting ? null : (
            <p role="alert" className="px-6 py-5 text-my-xs text-my-secondary">
              {error || '请核对原连接和任务关联。'}
            </p>
          )}
        </LazyStage>
      </div>
    </Modal>
  )
}
