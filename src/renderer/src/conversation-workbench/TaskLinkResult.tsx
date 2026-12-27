import { ListChecks, MessageCircle } from 'lucide-react'
import './task-link-result.css'

/** 本地和团队任务共用已确认的关联结果，预选与核对中不展示。 */
export function TaskLinkResult({ task, animate }: { task: string; animate: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-3" role="status">
      <svg viewBox="0 0 80 36" width="80" height="36" className="conversation-task-link" data-animate={animate || undefined} aria-hidden="true">
        <path className="conversation-task-link-bridge" d="M24 4 C32 4 33 11 40 11 C47 11 48 4 56 4 L56 32 C48 32 47 25 40 25 C33 25 32 32 24 32 Z" />
        <g className="conversation-task-link-source">
          <circle cx="24" cy="18" r="14" />
          <MessageCircle x="16.5" y="10.5" size={15} />
        </g>
        <g className="conversation-task-link-target">
          <circle cx="56" cy="18" r="14" />
          <ListChecks x="48" y="10" size={16} />
        </g>
      </svg>
      <div className="min-w-0">
        <p className="my-item-title break-words">{task}</p>
        <p className="text-my-xs text-my-success-text">已关联</p>
      </div>
    </div>
  )
}
