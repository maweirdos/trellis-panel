import { taskProgressPinSchema } from '../../../shared/crux-task-progress-native'
import { conversationTaskLocatorSchema, isOrdinaryConversationTask } from '../../../shared/conversation/task-scope'
import type { NativeConversationTask } from '../../../shared/conversation/task-native'
import { DaemonError } from '../../platform/errors'
import { conversationTaskDirectoryName, conversationTaskSelectionIdentity, resolveDaemonConversationTask } from './task-scope-daemon'

export { conversationTaskDirectoryName, resolveDaemonConversationTask }

export async function captureDesktopConversationTask(profile: string, raw: unknown, isCurrent: () => boolean) {
  const locator = conversationTaskLocatorSchema.parse(raw)
  const { cruxStableWorkspaceGeneration, cruxWorkspaceSnapshot, cruxWorkspaceStatus } = await import('../crux/connection-service')
  const { withDesktopTeamService } = await import('../team-desktop')
  const generation = cruxStableWorkspaceGeneration()
  const assertCurrent = (): void => {
    if (!isCurrent() || generation !== cruxStableWorkspaceGeneration()) throw new DaemonError('E_CONFLICT', '原团队页面已切换。')
  }
  assertCurrent()
  const before = await cruxWorkspaceStatus()
  const { snapshot, context } = await cruxWorkspaceSnapshot()
  assertCurrent()
  const task = snapshot.tasks.find(item => item.id === locator.taskId && item.createdAt === locator.taskCreatedAt)
  const { connectionId, actorId } = context
  if (context.state !== 'connected' || !connectionId || before.key !== locator.workspaceKey || context.key !== locator.workspaceKey ||
    before.actorId !== context.actorId || before.instanceId !== context.instanceId || before.epoch !== context.epoch ||
    !actorId || !task || task.assigneeIds[0] !== actorId || !isOrdinaryConversationTask(task) ||
    !snapshot.spaces.some(space => space.id === task.spaceId && !space.archived && space.memberIds.includes(actorId))) {
    throw new DaemonError('E_DENIED', '只有原空间中普通任务的当前处理人可以打开任务对话。')
  }
  const selection = conversationTaskSelectionIdentity(profile, connectionId)
  const pin = await withDesktopTeamService(async service => {
    const connection = (await service.connections()).find(item => item.connectionId === connectionId)
    if (!connection || connection.state !== 'active' || connection.accessLocked || connection.ownerId !== context.actorId ||
      connection.projectId !== context.projectId || connection.origin !== context.origin) {
      throw new DaemonError('E_DENIED', '无法核实原团队账号与设备。')
    }
    const value = taskProgressPinSchema.parse({
      workspaceKey: context.key, taskId: task.id, spaceId: task.spaceId, handlerId: context.actorId,
      connectionId, origin: connection.origin, pairingId: connection.pairingId, ownerId: connection.ownerId,
      deviceId: connection.deviceId, projectId: connection.projectId, epoch: context.epoch, instanceId: context.instanceId,
    })
    assertCurrent()
    await service.authorizeTaskProgress(connectionId)
    return value
  })
  const assertSelected = (): void => {
    assertCurrent()
    if (conversationTaskSelectionIdentity(profile, connectionId) !== selection) throw new DaemonError('E_CONFLICT', '原团队连接已变化。')
  }
  assertSelected()
  return { task: { locator, pin, selectionIdentity: selection } satisfies NativeConversationTask, assertCurrent: assertSelected }
}
