import { WrapText } from 'lucide-react'
import { createContext, memo, useContext, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type * as HighlightModule from '@/conversation-workbench/highlightChatCode'
import { useMy } from '@/my/store'
import { CopyMorphIcon } from '@/my/ui'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { themeColorScheme } from '@shared/theme'
import type { ChatCodeBlockProps } from './MarkdownView'

/** Marks fenced code blocks rendered inline inside a user bubble (short 1–5 line snippets). */
export const UserInlineCodeBlockContext = createContext(false)

const PLAIN_INLINE_LANGUAGE_RE = /^(?:text|txt|plain)$/i

let loadedHighlightModule: typeof HighlightModule | null = null

export const ChatCodeText = memo(function ChatCodeText({ code, language, streaming, children }: ChatCodeBlockProps): JSX.Element {
  const appearance = themeColorScheme(useMy(state => state.theme))
  const source = useRef<HTMLElement>(null)
  const canHighlight = language && !streaming && code.length <= 40_000 && code.trim().length > 0
  useLayoutEffect(() => {
    const text = source.current?.firstChild
    if (!language || !canHighlight || !(text instanceof Text) || !CSS.highlights) return
    if (loadedHighlightModule) {
      const hit = loadedHighlightModule.peekCachedChatCodeHighlight(code, language, appearance)
      if (hit.hit && hit.tokens) return loadedHighlightModule.paintChatCode(text, hit.tokens)
    }
    let current = true
    let clear: (() => void) | undefined
    void import('@/conversation-workbench/highlightChatCode')
      .then(async module => {
        if (!current) return
        loadedHighlightModule = module
        const tokens = await module.highlightChatCode(code, language, appearance)
        if (current && tokens) clear = module.paintChatCode(text, tokens)
      }).catch(() => undefined)
    return () => {
      current = false
      clear?.()
    }
  }, [appearance, code, language, canHighlight])
  return canHighlight ? <code ref={source}>{code}</code> : <>{children}</>
})

export const ChatCodeBlock = memo(function ChatCodeBlock({ code, language, streaming, children }: ChatCodeBlockProps): JSX.Element {
  const isUserInline = useContext(UserInlineCodeBlockContext)
  const copy = useCopyFeedback(code)
  const [wrapped, setWrapped] = useState(true)
  const copyLabel = copy.status === 'error' ? '重试复制代码' : '复制代码'
  const wrapLabel = wrapped ? '关闭自动换行' : '自动换行'

  if (isUserInline) {
    const visibleLang = language && !PLAIN_INLINE_LANGUAGE_RE.test(language) ? language : undefined
    const hasWideLine = code.split(/\r?\n/).some((line) => line.length > 56)
    return (
      <div
        dir="ltr"
        className="chat-markdown-codeblock chat-markdown-codeblock-user-inline"
        data-language={language ?? undefined}
        data-wrap={wrapped ? 'true' : 'false'}
      >
        <div className="chat-markdown-codeblock-user-corner">
          {visibleLang && (
            <span className="chat-markdown-codeblock-user-lang" aria-hidden="true">
              {visibleLang}
            </span>
          )}
          <span className="chat-markdown-codeblock-actions chat-markdown-codeblock-user-actions" role="toolbar" aria-label="代码片段操作">
            {hasWideLine && (
              <button type="button" className="my-icon-control" aria-pressed={wrapped} aria-label={wrapLabel} title={wrapLabel}
                onClick={() => setWrapped(value => !value)}><WrapText size={12} aria-hidden="true" /></button>
            )}
            <button type="button" className="my-icon-control" aria-label={copyLabel} title={copyLabel}
              aria-disabled={copy.status === 'copying'}
              onClick={() => { if (copy.status !== 'copying') void copy.copy(code) }}>
              <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={12} />
            </button>
          </span>
        </div>
        <pre><ChatCodeText code={code} language={language} streaming={streaming}>{children}</ChatCodeText></pre>
        <span role="status" className={copy.status === 'error' ? 'chat-markdown-codeblock-error' : 'conversation-sr-only'}>
          {copy.status === 'error' ? '复制失败，请重试或选择代码复制' : copy.status === 'copied' ? '代码已复制' : ''}
        </span>
      </div>
    )
  }

  return (
    <div dir="ltr" className="chat-markdown-codeblock" data-language={language ?? undefined} data-wrap={wrapped ? 'true' : 'false'}>
      <div className="chat-markdown-codeblock-header">
        <span className="chat-markdown-codeblock-language">{language ?? 'text'}</span>
        <span className="chat-markdown-codeblock-actions" role="toolbar" aria-label="代码块操作">
          <button type="button" className="my-icon-control" aria-pressed={wrapped} aria-label={wrapLabel} title={wrapLabel}
            onClick={() => setWrapped(value => !value)}><WrapText size={12} aria-hidden="true" /></button>
          <button type="button" className="my-icon-control" aria-label={copyLabel} title={copyLabel}
            aria-disabled={copy.status === 'copying'}
            onClick={() => { if (copy.status !== 'copying') void copy.copy(code) }}>
            <CopyMorphIcon copied={copy.status === 'copied'} error={copy.status === 'error'} size={12} />
          </button>
        </span>
      </div>
      <pre><ChatCodeText code={code} language={language} streaming={streaming}>{children}</ChatCodeText></pre>
      <span role="status" className={copy.status === 'error' ? 'chat-markdown-codeblock-error' : 'conversation-sr-only'}>
        {copy.status === 'error' ? '复制失败，请重试或选择代码复制' : copy.status === 'copied' ? '代码已复制' : ''}
      </span>
    </div>
  )
})
