import type { CruxTask } from '@shared/crux'
import { api } from '../api'
import { useCrux } from '../crux/store'
import { openConversationInGlobalChat } from '../crux/execution/navigation'

export async function openTaskWorkThread(task: CruxTask, threadId: string, current: () => boolean): Promise<void> {
  const context = useCrux.getState().workspaceContext
  const actorId = context.actorId
  const assertLinked = (): void => {
    const latest = useCrux.getState()
    if (!current() || !actorId || latest.workspaceContext.state !== 'connected'
      || latest.workspaceContext.key !== context.key || latest.workspaceContext.actorId !== actorId
      || latest.workspaceContext.instanceId !== context.instanceId || latest.workspaceContext.epoch !== context.epoch
      || !latest.snapshot?.tasks.some(item => item.id === task.id && item.createdAt === task.createdAt && item.spaceId === task.spaceId
        && item.conversations?.some(link => link.id === threadId && link.actorId === actorId))) {
      throw Error('当前成员没有权限打开这条 Work 来源。')
    }
  }
  if (!threadId.startsWith('thr_') || !actorId) throw Error('无法核对原 Work 对话。')
  assertLinked()
  const root = await api.conversationWorkRoot()
  assertLinked()
  if (!root.ok) throw Error(root.error)
  const read = await api.conversationRead(threadId, root.root)
  assertLinked()
  if (!read.ok || read.thread.id !== threadId) throw Error(read.ok ? '原 Work 对话身份不一致。' : read.error)
  openConversationInGlobalChat({ cwd: root.root, threadId, source: 'work' })
}
