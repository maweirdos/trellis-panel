import { ExternalLink } from 'lucide-react'
import { lazy, useCallback, useEffect, useMemo, type JSX } from 'react'
import { useAgentChatBridge } from '@/crux/agent-chat-bridge'
import { openConversationInGlobalChat, openFocusedConversationInHome } from '@/crux/execution/navigation'
import { useTaskExecutions } from '@/crux/execution/useTaskExecutions'
import { useCrux } from '@/crux/store'
import { LazyStage, Tooltip } from '@/my/ui'
import { EmbeddedChat, type EmbeddedCruxChatConfig } from '@workspace/workspace-host'

const TaskExecutionStage = lazy(() =>
  import('@/crux/execution/TaskExecutionStage').then((m) => ({ default: m.TaskExecutionStage })),
)

/**
 * crux 协作空间内嵌对话页：
 * - 若聚焦线程对应任务执行会话，复用统一 TaskExecutionStage，保证从「我的任务」与「对话」进入体验完全一致；
 * - 若为普通聚焦会话，走通用对话工作台；
 * - 若从「CruxBot」或 Agent 卡片进入，则进入 CruxBot 常驻助手或对应 Agent 自由对话。
 */
export function CruxChatPage(): JSX.Element {
  const setModule = useCrux((s) => s.setModule)
  const returnModule = useAgentChatBridge((s) => s.returnModule)
  const selectedAgentId = useAgentChatBridge((s) => s.selectedAgentId)
  const focusedThread = useAgentChatBridge((s) => s.focusedThread)
  const clearFocusedThread = useAgentChatBridge((s) => s.clearFocusedThread)
  const setInspectAgentId = useAgentChatBridge((s) => s.setInspectAgentId)
  const sessions = useTaskExecutions((s) => s.sessions)
  const ensureSubscribed = useTaskExecutions((s) => s.ensureSubscribed)

  useEffect(() => {
    if (focusedThread) ensureSubscribed()
  }, [ensureSubscribed, focusedThread])

  const matchedSession = useMemo(() => {
    if (!focusedThread) return null
    if (focusedThread.sessionId) {
      return sessions.find((item) => item.id === focusedThread.sessionId) ?? null
    }
    return sessions.find((item) => item.threadId === focusedThread.threadId) ?? null
  }, [focusedThread, sessions])

  const linkedSessionId = focusedThread?.sessionId ?? matchedSession?.id ?? null

  const handleCloseFocused = useCallback(() => {
    clearFocusedThread()
    setModule(returnModule === 'chat' ? 'all-agents' : returnModule)
  }, [clearFocusedThread, returnModule, setModule])

  const handleSwitchTaskSession = useCallback((nextSessionId: string) => {
    const next = useTaskExecutions.getState().sessions.find((item) => item.id === nextSessionId)
    if (!next) return
    const nextCwd = next.workspace.isolation === 'worktree'
      ? (next.workspace.worktreePath ?? next.workspace.repoRoot)
      : next.workspace.repoRoot
    const nextAgentId =
      next.executor.kind === 'defined_agent'
        ? next.executor.agentId
        : next.executor.kind === 'crew'
          ? next.executor.captainAgentId
          : undefined
    openFocusedConversationInHome({
      threadId: next.threadId ?? next.id,
      cwd: nextCwd,
      source: 'code',
      ...(nextAgentId ? { agentId: nextAgentId } : {}),
      sessionId: next.id,
      title: `${next.externalRef?.displayKey ?? next.taskId} · ${next.brief.taskTitle}`,
    })
  }, [])

  const embeddedCrux = useMemo<EmbeddedCruxChatConfig>(() => {
    if (focusedThread) {
      return {
        assistantMode: false,
        onClose: handleCloseFocused,
        onOpenSettings: (agentId: string) => {
          clearFocusedThread()
          setInspectAgentId(agentId)
          setModule('all-agents')
        },
        lockedThread: {
          root: focusedThread.cwd,
          threadId: focusedThread.threadId,
          agentId: focusedThread.agentId,
          headerActions: (
            <Tooltip label="在全局对话页打开">
              <button
                type="button"
                className="my-icon-control"
                aria-label="在全局对话页打开"
                onClick={() => openConversationInGlobalChat({
                  threadId: focusedThread.threadId,
                  cwd: focusedThread.cwd,
                  source: focusedThread.source,
                })}
              >
                <ExternalLink size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          ),
        },
      }
    }

    return {
      assistantMode: !selectedAgentId,
      onClose: () => {
        setModule(returnModule === 'chat' ? 'all-agents' : returnModule)
      },
      onOpenSettings: (agentId: string) => {
        setInspectAgentId(agentId)
        setModule('all-agents')
      },
    }
  }, [clearFocusedThread, focusedThread, handleCloseFocused, returnModule, selectedAgentId, setInspectAgentId, setModule])

  if (focusedThread && linkedSessionId) {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-my-canvas">
        <LazyStage variant="subview" label="载入任务会话" animateOnlyAfterLoad>
          <TaskExecutionStage
            key={linkedSessionId}
            sessionId={linkedSessionId}
            hideCloseButton={false}
            hideDuplicateTitle={false}
            onClose={handleCloseFocused}
            onOpenSession={handleSwitchTaskSession}
          />
        </LazyStage>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-my-canvas">
      <EmbeddedChat active embeddedCrux={embeddedCrux} />
    </div>
  )
}
