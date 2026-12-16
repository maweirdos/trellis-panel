import type { CruxWorkspaceContext } from '@shared/crux-remote'
import { collaborationExecutionHead, collaborationHandoff } from '@shared/execution-continuation'
import type { CollaborationTeamRef } from '@shared/model-collaboration'
import { sameTeamTaskRef } from '@shared/team-task-execution'
import { api } from '../../api'

export type CollaborationPreview = {
  action: string
  route: string
  status: string
  code?: string
  remaining?: string
}

export async function reviewCollaborationHead(team: CollaborationTeamRef, context: CruxWorkspaceContext, planning: boolean) {
  const { connectionId, instanceId, projectId, epoch } = context
  if (!connectionId || !instanceId || !projectId || !epoch) throw new Error('请先连接原任务的团队。')
  const { taskId, taskCreatedAt, spaceId } = team
  const task = { instanceId, projectId, spaceId, taskId, taskCreatedAt }
  const [result, devices] = await Promise.all([
    api.teamDesktop.executionRead({ connectionId, task }), api.teamDesktop.connections(),
  ])
  const connection = devices.ok && devices.value.find(item => item.connectionId === connectionId)
  if (!connection || connection.state !== 'active' || connection.accessLocked || connection.ownerId !== context.actorId ||
    connection.projectId !== projectId || !result.ok || !sameTeamTaskRef(result.value.task, task) ||
    result.value.epoch !== epoch || result.value.authorizationRevision !== context.authorizationRevision) {
    throw new Error('请重新打开原任务，核对团队、设备与执行权。')
  }
  const { deviceId } = connection
  const head = result.value
  if (head.active) {
    const owner = head.active.deviceId === deviceId ? '本机' : head.sourceDeviceName || '原设备'
    return {
      executionHead: collaborationExecutionHead(head.generation, deviceId),
      occupied: `${owner}仍持有第 ${head.active.generation} 代执行权，请先在原设备查看记录并结束执行。`,
      localExecutionId: head.active.deviceId === deviceId ? head.active.executionId : undefined,
    }
  }
  const latest = head.latest
  if (!latest || planning) return { executionHead: collaborationExecutionHead(head.generation, deviceId) }
  const handoff = await collaborationHandoff(task, epoch, head.generation, latest.executionId, async executionId => {
    if (executionId === latest.executionId) return latest
    const history = await api.teamDesktop.executionHistory({ connectionId, task, executionId })
    if (!history.ok) throw new Error('无法核对上一份交付，请先查看原任务中的执行成果。')
    return history.value
  })
  const { delivery } = handoff
  const checkpoint = delivery?.checkpoints?.find(item => item.versionId === delivery.finalization?.checkpoint?.versionId &&
    item.digest === delivery.finalization.checkpoint.digest)
  if (delivery?.finalization?.checkpoint && !checkpoint) throw new Error('原交付检查点与版本不符，请先核对执行成果。')
  const source = checkpoint?.source
  const sameDevice = latest.deviceId === deviceId
  const changed = latest.revocationReason === 'inputs-changed' || latest.revocationReason === 'task-basis-changed'
  const label = (name: string | undefined, id: string | null) => id ? `${name || '设备'} · ${id.slice(-6)}` : '原客户端'
  const from = label(head.sourceDeviceName, latest.deviceId)
  const to = label(head.currentDeviceName || connection.deviceName, deviceId)
  const status = latest.authority === 'revoked' ? '已撤销执行权，原设备运行状态请在原机核对' :
    latest.nativeState === 'stopped' ? '已停止' : '已释放执行权'
  const code = source?.kind === 'git-commit' ? `提交 ${source.commit}`
    : source?.kind === 'git-patch' ? `补丁 ${source.patch.bodyDigest.slice(0, 12)}，请从基线 ${source.base} 应用并提交。`
      : source?.kind === 'selected-files' ? `已选 ${source.files.length} 个文件，请核对工程路径和内容后提交。` : undefined
  const preview: CollaborationPreview = {
    action: !sameDevice ? '在这台设备继续' : changed ? '按新要求继续' : '继续协作',
    route: sameDevice ? `本机 ${to}` : `${from} → ${to}`,
    status: `第 ${latest.generation} 代${status}。${latest !== delivery ? '该次成果未交付。' : ''}` +
      (delivery ? `接续第 ${delivery.generation} 代的 ${delivery.finalization?.outputs.length} 项交付。` : '按当前任务的固定输入开始。'),
    code, remaining: checkpoint?.remainingWork || latest.progress?.blockingReason || undefined,
  }
  return { executionHead: collaborationExecutionHead(head.generation, deviceId, handoff), preview }
}
