import { memo, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { Check, Copy, TriangleAlert, WrapText } from 'lucide-react'
import type * as HighlightModule from '../conversation-workbench/highlightChatCode'
import type { ChatCodeBlockProps } from './MarkdownView'
import { useMy } from '../my/store'
import { themeColorScheme } from '@shared/theme'
import { useCopyFeedback } from '../utils/use-copy-feedback'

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
    void import('../conversation-workbench/highlightChatCode')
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
  const copy = useCopyFeedback(code)
  const [wrapped, setWrapped] = useState(true)
  const copyLabel = copy.status === 'error' ? '重试复制代码' : '复制代码'
  const wrapLabel = wrapped ? '关闭自动换行' : '自动换行'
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
            {copy.status === 'copied' ? <Check size={12} aria-hidden="true" />
              : copy.status === 'error' ? <TriangleAlert size={12} aria-hidden="true" />
                : <Copy size={12} aria-hidden="true" />}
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
