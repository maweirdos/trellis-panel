import { useLayoutEffect, useMemo, type JSX } from 'react'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import type { ConversationAggregatedThread } from '../../../shared/conversation/agent-binding'
import { projectRootKey } from '../my/navigation'
import { Tooltip } from '../my/ui'
import { useConversationNavigation } from './conversation-navigation-store'

function historyKey(source: string, cwd: string, threadId: string): string {
  return JSON.stringify([source, projectRootKey(cwd) ?? cwd, threadId])
}

export function ConversationHistoryControls({ scope, source, root, threadId, items, onOpen }: {
  scope: string
  source: string
  root: string
  threadId?: string
  items: readonly ConversationAggregatedThread[]
  onOpen(item: ConversationAggregatedThread): void
}): JSX.Element | null {
  const history = useConversationNavigation(state => state.history)
  const available = useMemo(() => new Map(items.filter(item => !item.thread.archivedAt)
    .map(item => [historyKey(item.source, item.cwd, item.thread.id), item])), [items])
  const key = threadId && historyKey(source, root, threadId)
  useLayoutEffect(() => {
    if (key) useConversationNavigation.getState().visit(scope, key)
  }, [scope, key])
  if (history.scope !== scope) return null
  function nextIndex(direction: number): number {
    if (!key && direction > 0) return -1
    let index = history.index + (key ? direction : 0)
    while (history.keys[index]) {
      if (available.has(history.keys[index]) && history.keys[index] !== key) return index
      index += direction
    }
    return -1
  }
  const back = nextIndex(-1)
  const forward = nextIndex(1)
  if (back < 0 && forward < 0) return null
  return <nav className="conversation-history-controls flex" aria-label="会话浏览历史">
    {[back, forward].map((index, position) => {
      const Icon = position ? ArrowRight : ArrowLeft
      const name = position ? '前进' : '后退'
      const item = available.get(history.keys[index])
      return <Tooltip key={name} label={item ? `${name} · ${item.thread.title}` : name} side="bottom">
        <button type="button" disabled={!item} className="my-icon-control" aria-label={name} onClick={() => {
          if (!item || useConversationNavigation.getState().history !== history) return
          useConversationNavigation.getState().revisit(index)
          onOpen(item)
        }}><Icon size={15} aria-hidden="true" /></button>
      </Tooltip>
    })}
  </nav>
}
