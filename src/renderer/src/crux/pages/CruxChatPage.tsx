import { useMemo, type JSX } from 'react'
import { ExternalLink } from 'lucide-react'
import { Tooltip } from '../../my/ui'
import { useAgentChatBridge } from '../agent-chat-bridge'
import { openConversationInGlobalChat } from '../execution/navigation'
import { useCrux } from '../store'
import { EmbeddedChat, type EmbeddedCruxChatConfig } from '../../../../../packages/workspace-ui/src/workspace-host'

/**
 * crux 协作空间内嵌对话页：
 * - 若从首页「对话」聚焦区打开某个具体线程，直接以通用对话工作台聚焦渲染该线程（保留头部溯源、CruxBot 归属与前往全局对话入口）；
 * - 若从「CruxBot」或 Agent 卡片进入，则进入 CruxBot 常驻助手或对应 Agent 自由对话。
 */
export function CruxChatPage(): JSX.Element {
  const setModule = useCrux((s) => s.setModule)
  const returnModule = useAgentChatBridge((s) => s.returnModule)
  const selectedAgentId = useAgentChatBridge((s) => s.selectedAgentId)
  const focusedThread = useAgentChatBridge((s) => s.focusedThread)
  const clearFocusedThread = useAgentChatBridge((s) => s.clearFocusedThread)
  const setInspectAgentId = useAgentChatBridge((s) => s.setInspectAgentId)

  const embeddedCrux = useMemo<EmbeddedCruxChatConfig>(() => {
    if (focusedThread) {
      return {
        assistantMode: false,
        onClose: () => {
          clearFocusedThread()
          setModule(returnModule === 'chat' ? 'all-agents' : returnModule)
        },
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
  }, [clearFocusedThread, focusedThread, returnModule, selectedAgentId, setInspectAgentId, setModule])

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-my-canvas">
      <EmbeddedChat active embeddedCrux={embeddedCrux} />
    </div>
  )
}
