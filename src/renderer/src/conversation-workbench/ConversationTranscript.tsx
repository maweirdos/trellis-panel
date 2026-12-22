import './conversation-timeline.css'
import { lazy, Suspense, type JSX } from 'react'
import { BrandMark } from '@/my/BrandMark'
import { BrandWordmark } from '@/my/BrandWordmark'
import type { ConversationTimelineProps } from './ConversationTimeline'

const History = lazy(() => import('./ConversationTimeline').then(m => ({ default: m.ConversationTimeline })))

export function ConversationTranscript(props: ConversationTimelineProps): JSX.Element {
  const { rows, working, hasOlderHistory, sourceThreadId, emptyTitle, hideEmptyState, header, footer } = props
  const newConversation = !sourceThreadId && !hasOlderHistory && !emptyTitle && Boolean(props.assistantIdentity)
  const empty = <div className="conversation-timeline-viewport">
    <div className="acp-transcript my-scrollbar conversation-timeline" aria-label="消息记录" tabIndex={0} data-following-end="true">
      <div className="my-conversation-column acp-transcript-content conversation-timeline-content" data-timeline-root>
        {header}
        {!hideEmptyState && !working && rows.length === 0 && <div className="acp-conversation-start">
          {newConversation ? <h1 className="conversation-start-brand">
            <BrandMark size={56} />
            <BrandWordmark width={96} />
            <span className="sr-only">在 Crux 开始一段对话</span>
          </h1> : <h1>{emptyTitle ?? '开始一段对话'}</h1>}
        </div>}
        {working && <div role="status" className="my-item-description">{props.workingLabel ?? '正在读取会话…'}</div>}
        {footer}
      </div>
    </div>
  </div>
  if (!sourceThreadId && rows.length === 0 && !working && !hasOlderHistory) return empty
  return <Suspense fallback={empty}><History {...props} /></Suspense>
}
