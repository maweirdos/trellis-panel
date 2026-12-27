import { BookmarkPlus, Eye, Sparkles, X } from 'lucide-react'
import { useMemo, type JSX } from 'react'
import { Button, DisclosureGrid, useRetainedValue } from '@/my/ui'
import { detectPersonalAssistantIntent, type PersonalAssistantIntent } from '@shared/bot-intent'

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
}: AssistantIntentHintProps): JSX.Element {
  const trimmed = draftText.trim()
  const detected = useMemo(() => detectPersonalAssistantIntent(trimmed), [trimmed])
  const visible = detected !== null && dismissedText !== trimmed
  const intent = useRetainedValue(visible ? detected : null)

  return (
    <DisclosureGrid open={visible} className="my-conversation-column">
      {intent && (
        <div role="region" aria-label="CruxBot 快捷动作" className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-my-base border border-my-line bg-my-layer-2 px-3 py-1.5 text-my-xs text-my-secondary">
          <div className="flex min-w-0 flex-1 basis-36 items-center gap-1.5">
            {intent.kind === 'once_wait' && <Eye size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
            {intent.kind === 'daily_brief' && <Sparkles size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
            {intent.kind === 'remember_habit' && <BookmarkPlus size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />}
            <span className="line-clamp-2 break-words">
              {intent.kind === 'once_wait' && `${intent.title} · 单次 · ${intent.ttlMinutes} 分钟`}
              {intent.kind === 'daily_brief' && '每日摘要 · 只读'}
              {intent.kind === 'remember_habit' && intent.text}
            </span>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1">
            <Button size="sm" variant="soft" disabled={busy} onClick={() => void onExecute(intent)}>
              {intent.kind === 'once_wait'
                ? '立即开始盯梢'
                : intent.kind === 'daily_brief'
                  ? (intent.enabled ? '开启今日摘要' : '关闭今日摘要')
                  : '保存本机习惯'}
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
      )}
    </DisclosureGrid>
  )
}
