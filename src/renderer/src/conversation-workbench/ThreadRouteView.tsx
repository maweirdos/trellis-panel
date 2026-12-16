import { lazy } from 'react'
import { projectRootKey } from '../my/navigation'
import { useAgentChatBridge } from '../crux/agent-chat-bridge'
import type { EmbeddedCruxChatConfig } from '../../../../packages/workspace-ui/src/workspace-host'

const Workbench = lazy(() => import('./ConversationWorkbench').then(({ ConversationWorkbench }) => ({ default: ConversationWorkbench })))

interface ThreadRouteViewProps {
  readonly root: string
  readonly source: 'work' | 'code'
  readonly target?: {
    readonly key: string
    readonly threadId: string
  } | null
  readonly embeddedCrux?: EmbeddedCruxChatConfig
}

export function ThreadRouteView({ root, source, target, embeddedCrux }: ThreadRouteViewProps) {
  const agentId = useAgentChatBridge(state => embeddedCrux && !target ? state.selectedAgentId : null)
  const routeKey = target?.key ?? JSON.stringify([source, projectRootKey(root) ?? root, embeddedCrux?.draftContext, agentId])
  return <Workbench key={routeKey} root={root} source={source} initialThreadId={target?.threadId} embeddedCrux={embeddedCrux} />
}
