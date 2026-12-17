import { useEffect, useState, type JSX } from 'react'
import { hasExternalWorkApi, type ExternalWorkItemDetail } from '@shared/external-work'
import type { TaskExecutionSession } from '@shared/task-execution-session'
import { api } from '../api'
import { useCrux } from '../crux/store'
import { Modal } from '../my/ui'
import { ExternalDeliveryPanel } from './ExternalDeliveryPanel'
import { getExternalWorkPlugin, useExternalWorkSources } from './index'
import { externalLiveKey } from './live-cache'

export default function TaskExternalDeliveryAction({ session, onClose }: { session: TaskExecutionSession; onClose: () => void }): JSX.Element | null {
  const workspace = useCrux(state => state.workspaceContext.key)
  useEffect(() => {
    if (workspace !== session.workspaceKey) onClose()
  }, [workspace, session.workspaceKey, onClose])
  if (!session.externalRef || session.workspaceKey !== workspace || session.intent !== 'implement') return null
  return <SessionDelivery key={session.id} session={session} onClose={onClose} />
}

function SessionDelivery({ session, onClose }: { session: TaskExecutionSession; onClose: () => void }): JSX.Element {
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
  return <Modal open onClose={onClose} width={540} ariaLabel={`提测与记录 ${ref.displayKey}`}>
    {scope && plugin && detail && (!session.taskCreatedAt || task)
      ? <ExternalDeliveryPanel scope={scope} detail={detail} task={task} plugin={plugin} session={session} onCompleted={onClose} onNavigate={onClose} />
      : <p role="status" className="p-4 text-my-xs text-my-secondary">{error || (loading || (scope && !detail) ? '读取工单…' : '请核对原连接和任务关联。')}</p>}
  </Modal>
}
