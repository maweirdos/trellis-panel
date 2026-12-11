import { useMemo, type JSX } from 'react'
import { BookmarkPlus, Eye, Sparkles, X } from 'lucide-react'
import { detectPersonalAssistantIntent, type PersonalAssistantIntent } from '../../../shared/bot-intent'
import { Button } from '../my/ui'

interface AssistantIntentHintProps {
  readonly draftText: string
  readonly busy: boolean
  readonly dismissedText: string | null
  readonly onExecute: (intent: PersonalAssistantIntent) => Promise<void>
  readonly onDismiss: (text: string) => void
}

/**
 * 聊天输入框上方的轻量自然语言意图快捷条：
 * 识别「帮我盯 PR #42」「开启今日摘要」「记住，以后...」并提供 1 键确认，绝不劫持 Enter 发送。
 */
export function AssistantIntentHint({
  draftText,
  busy,
  dismissedText,
  onExecute,
  onDismiss,
}: AssistantIntentHintProps): JSX.Element | null {
  const trimmed = draftText.trim()
  const intent = useMemo(() => detectPersonalAssistantIntent(trimmed), [trimmed])
  if (!intent || dismissedText === trimmed) return null

  return (
    <div
      role="region"
      aria-label="CruxBot 快捷动作"
      className="my-conversation-column mb-1.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-1.5 text-my-xs text-my-secondary">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {intent.kind === 'once_wait' && <Eye size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
        {intent.kind === 'daily_brief' && <Sparkles size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
        {intent.kind === 'remember_habit' && <BookmarkPlus size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
        <span className="truncate">
          {intent.kind === 'once_wait'
            ? `可直接为你挂上一次性盯梢：${intent.title}（2 小时有效，出结果自动停）`
            : intent.kind === 'daily_brief'
              ? intent.enabled
                ? '要直接开启每天 08:50 的只读「今日摘要」吗？'
                : '要直接关闭每日只读「今日摘要」吗？'
              : `可直接保存为你的本机个人习惯：「${intent.text}」`}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button size="sm" variant="soft" disabled={busy} onClick={() => void onExecute(intent)}>
          {intent.kind === 'once_wait'
            ? '立即开始盯梢'
            : intent.kind === 'daily_brief'
              ? (intent.enabled ? '开启今日摘要' : '关闭今日摘要')
              : '记住这条习惯'}
        </Button>
        <button
          type="button"
          className="my-icon-control"
          title="忽略此建议"
          aria-label="忽略此建议"
          onClick={() => onDismiss(trimmed)}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      </div>
    </div>
  )
}
