import { lazy, Suspense, type JSX } from 'react'
import type { ConversationTimelineProps } from './ConversationTimeline'
import './conversation-timeline.css'

const History = lazy(() => import('./ConversationTimeline').then(m => ({ default: m.ConversationTimeline })))

export function ConversationTranscript(props: ConversationTimelineProps): JSX.Element {
  const { rows, working, hasOlderHistory, sourceThreadId, emptyTitle, hideEmptyState, footer } = props
  const empty = <div className="conversation-timeline-viewport">
    <div className="acp-transcript my-scrollbar conversation-timeline" aria-label="消息记录" tabIndex={0} data-following-end="true">
      <div className="my-conversation-column acp-transcript-content conversation-timeline-content" data-timeline-root>
        {!hideEmptyState && !working && rows.length === 0 && <div className="acp-conversation-start"><h1>{emptyTitle ?? '开始一段对话'}</h1></div>}
        {working && <div role="status" className="my-item-description">{props.workingLabel ?? '正在读取会话…'}</div>}
        {footer}
      </div>
    </div>
  </div>
  if (!sourceThreadId && rows.length === 0 && !working && !hasOlderHistory) return empty
  return <Suspense fallback={empty}><History {...props} /></Suspense>
}
