import { useConversationNavigation } from '@/conversation-workbench/conversation-navigation-store'
import { useAgentChatBridge, type FocusedConversationTarget } from '@/crux/agent-chat-bridge'
import { useCrux } from '@/crux/store'
import { openExternalWorkItemInMyTasks } from '@/external-work/store'
import { useMy } from '@/my/store'
import { useApp } from '@/store'
import { isExternalPanelTask, type TaskExecutionSession } from '@shared/task-execution-session'
import { useTaskExecutions } from './useTaskExecutions'

/** 直接在全局「对话」页打开任意工作区或目录的历史会话（不切换全局顶部工程）。 */
export function openConversationInGlobalChat(target: {
  readonly threadId: string
  readonly cwd: string
  readonly source: 'work' | 'code'
  readonly openChanges?: boolean
}): void {
  const nav = useConversationNavigation.getState()
  nav.setPendingOpen({
    cwd: target.cwd,
    source: target.source,
    threadId: target.threadId,
    issuedAt: Date.now(),
    ...(target.openChanges ? { openChanges: true } : {}),
  })
  if (target.source === 'work') {
    nav.setActiveCodeTarget(null)
    useMy.getState().setChatWorkdirMode('default')
  } else {
    nav.setActiveCodeTarget({
      cwd: target.cwd,
      source: 'code',
      threadId: target.threadId,
    })
  }
  useApp.getState().setPage('chat')
}

/** 在首页「对话」聚焦区直接打开会话线程（不跳去我的任务，也不高亮 CruxBot）。 */
export function openFocusedConversationInHome(target: FocusedConversationTarget): void {
  useAgentChatBridge.getState().openFocusedThread(target)
}

/** 从执行会话打开对话（默认进入首页对话聚焦区；无线程时再按来源定位到任务或外部工单）。 */
export function openExecutionSessionConversation(
  session: TaskExecutionSession,
  mode: 'home' | 'global' = 'home',
  options?: { readonly openChanges?: boolean },
): void {
  const cwd = session.workspace.isolation === 'worktree' ? session.workspace.worktreePath : session.workspace.repoRoot
  if (!session.worktreeReclamation && session.threadId && cwd && session.intent === 'implement' && session.workspace.isolation !== 'readonly' &&
    (session.workspaceKey === 'local' || isExternalPanelTask(session)) &&
    useCrux.getState().workspaceContext.key === session.workspaceKey) {
    if (mode === 'global') {
      openConversationInGlobalChat({ threadId: session.threadId, cwd, source: 'code', openChanges: options?.openChanges })
      return
    }
    const agentId =
      session.executor.kind === 'defined_agent'
        ? session.executor.agentId
        : session.executor.kind === 'crew'
          ? session.executor.captainAgentId
          : undefined
    openFocusedConversationInHome({
      threadId: session.threadId,
      cwd,
      source: 'code',
      ...(agentId ? { agentId } : {}),
      sessionId: session.id,
      title: `${session.taskId} · ${session.brief.taskTitle}`,
    })
    return
  }

  const executions = useTaskExecutions.getState()
  if (session.externalRef) {
    executions.setPendingOpenSession({
      sessionId: session.id,
      taskId: session.externalRef.displayKey,
      title: `${session.externalRef.displayKey} · ${session.brief.taskTitle}`,
    })
    openExternalWorkItemInMyTasks({
      providerId: session.externalRef.providerId,
      connectionId: session.externalRef.connectionId,
      instanceId: session.externalRef.instanceId,
      remoteId: session.externalRef.remoteId,
      displayKey: session.externalRef.displayKey,
    })
    return
  }

  const crux = useCrux.getState()
  const matchedTask = crux.snapshot?.tasks.find((task) => task.id === session.taskId)
  executions.setPendingOpenSession({
    sessionId: session.id,
    taskId: session.taskId,
    title: `${session.taskId} · ${session.brief.taskTitle}`,
  })
  crux.setModule(matchedTask ? 'tasks' : 'my-tasks')
  useApp.getState().setPage('crux')
  crux.openTask(session.taskId)
}
