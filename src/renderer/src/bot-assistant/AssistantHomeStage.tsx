import { useMemo, useState, type JSX } from 'react'
import { BookmarkPlus, Eye, GitPullRequest, RefreshCw, Sparkles } from 'lucide-react'
import { pickAssistantSuggestions, type AssistantStarterSuggestion } from './assistant-suggestions'

interface AssistantWelcomeHeaderProps {
  readonly attentionCount: number
  readonly runningCount: number
  readonly onOpenActivity: () => void
}

function resolveGreeting(hour: number): string {
  if (hour >= 5 && hour < 12) return '上午好，有什么交给我来推进？'
  if (hour >= 12 && hour < 18) return '下午好，手头哪件事需要我盯着？'
  if (hour >= 18 && hour < 23) return '晚上好，今晚想先推进哪一块？'
  return '夜深了，有事尽管吩咐我'
}

/**
 * 小助手主画布极简开场头：
 * - 平时保持与主对话统一的干净大标题；
 * - 只有确实存在待拍板或后台进行中事项时，才露出一颗可点的轻量状态胶囊，正常完全静默。
 */
export function AssistantWelcomeHeader({
  attentionCount,
  runningCount,
  onOpenActivity,
}: AssistantWelcomeHeaderProps): JSX.Element {
  const greeting = useMemo(() => resolveGreeting(new Date().getHours()), [])
  const hasNotice = attentionCount > 0 || runningCount > 0

  return (
    <div className="acp-conversation-start bot-welcome-stage">
      <h1 className="my-text-balance">{greeting}</h1>
      {hasNotice && (
        <div className="mt-3 flex justify-center">
          <button
            type="button"
            onClick={onOpenActivity}
            className="bot-status-pill"
          >
            <span
              aria-hidden="true"
              className="bot-attention-dot"
              data-tone={attentionCount > 0 ? 'warning' : 'success'}
            />
            <span className="tabular-nums">
              {attentionCount > 0
                ? `${attentionCount} 项等你拍板 · 点击处理`
                : `${runningCount} 项正在后台推进`}
            </span>
          </button>
        </div>
      )}
    </div>
  )
}

interface AssistantSuggestionRowsProps {
  readonly onHoverPrompt: (prompt: string | null) => void
  readonly onPickPrompt: (prompt: string) => void
}

function SuggestionIcon({ category }: { readonly category: AssistantStarterSuggestion['category'] }): JSX.Element {
  switch (category) {
    case 'watch':
      return <Eye size={14} className="shrink-0 text-my-icon-tertiary transition-colors group-hover:text-my-icon-primary" aria-hidden="true" />
    case 'habit':
      return <BookmarkPlus size={14} className="shrink-0 text-my-icon-tertiary transition-colors group-hover:text-my-icon-primary" aria-hidden="true" />
    case 'delegate':
      return <GitPullRequest size={14} className="shrink-0 text-my-icon-tertiary transition-colors group-hover:text-my-icon-primary" aria-hidden="true" />
    case 'brief':
    default:
      return <Sparkles size={14} className="shrink-0 text-my-icon-tertiary transition-colors group-hover:text-my-icon-primary" aria-hidden="true" />
  }
}

/**
 * Cindy 风格轻量建议行：
 * - 无外框、无大卡片网格，3 行克制悬浮亮起浅灰底；
 * - 悬停时向主输入框传入预览文案（不覆盖已输入），点击即写入草稿待确认；
 * - 「换一批」按钮平时隐去，悬停或键盘聚焦建议区才轻柔浮现。
 */
export function AssistantSuggestionRows({
  onHoverPrompt,
  onPickPrompt,
}: AssistantSuggestionRowsProps): JSX.Element {
  const [batch, setBatch] = useState(0)
  const items = useMemo(() => pickAssistantSuggestions(batch, 3), [batch])

  return (
    <div
      className="my-conversation-column bot-suggestion-group mt-2"
      aria-label="常用起步指令"
      onMouseLeave={() => onHoverPrompt(null)}
    >
      <div className="space-y-0.5">
        {items.map(item => (
          <button
            key={item.id}
            type="button"
            onMouseEnter={() => onHoverPrompt(item.prompt)}
            onFocus={() => onHoverPrompt(item.prompt)}
            onBlur={() => onHoverPrompt(null)}
            onClick={() => {
              onHoverPrompt(null)
              onPickPrompt(item.prompt)
            }}
            className="bot-suggestion-row group"
          >
            <SuggestionIcon category={item.category} />
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </button>
        ))}
      </div>
      <div className="mt-1 flex justify-end px-2">
        <button
          type="button"
          onClick={() => {
            onHoverPrompt(null)
            setBatch(prev => prev + 1)
          }}
          className="bot-suggestion-refresh"
        >
          <RefreshCw size={11} aria-hidden="true" />
          <span>换一批</span>
        </button>
      </div>
    </div>
  )
}
