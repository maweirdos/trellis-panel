import { memo, useEffect, type JSX, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import { haptics } from '@mobile/native/bridge'
import { useCopyFeedback } from '@workspace/controls/use-copy-feedback'
import { CopyMorphIcon } from '@workspace/controls/ui'

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props
    return extractText(props?.children)
  }
  return ''
}

function CodeBlock({ language, children }: { readonly language?: string; readonly children: ReactNode }): JSX.Element {
  const raw = extractText(children).replace(/\n$/, '')
  const { status, copy } = useCopyFeedback(raw)

  useEffect(() => {
    if (status === 'copied') haptics.impactLight()
  }, [status])

  return (
    <div className="mobile-code-block">
      <div className="mobile-code-block-head">
        <span>{language || 'text'}</span>
        <button
          type="button"
          onClick={() => void copy(raw)}
          disabled={status === 'copying'}
          className="mobile-inline-action shrink-0 text-my-xs text-my-secondary"
          aria-label={status === 'error' ? '复制失败，重试复制' : '复制代码'}
        >
          <CopyMorphIcon copied={status === 'copied'} error={status === 'error'} size={14} />
          <span className="min-w-[4em]" aria-live="polite">
            {status === 'copied' ? '已复制' : status === 'error' ? '重试复制' : '复制'}
          </span>
        </button>
      </div>
      <pre>
        <code>{children}</code>
      </pre>
    </div>
  )
}

const markdownComponents: Components = {
  pre({ children }) {
    const first = Array.isArray(children) ? children[0] : children
    const className =
      first && typeof first === 'object' && 'props' in first
        ? String((first as { props?: { className?: string } }).props?.className ?? '')
        : ''
    const langMatch = /language-([\w+-]+)/.exec(className)
    const inner =
      first && typeof first === 'object' && 'props' in first
        ? (first as { props?: { children?: ReactNode } }).props?.children
        : children
    return <CodeBlock language={langMatch?.[1]}>{inner}</CodeBlock>
  },
  a({ href, children }) {
    const safeHref = href && /^(https?:|mailto:)/i.test(href) ? href : undefined
    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        className="underline decoration-my-line-strong underline-offset-2 text-my-primary"
      >
        {children}
      </a>
    )
  },
}

export const MobileMarkdown = memo(function MobileMarkdown({
  text,
  streaming = false,
}: {
  readonly text: string
  readonly streaming?: boolean
}): JSX.Element {
  return (
    <div className="mobile-markdown chat-markdown" data-streaming={streaming || undefined}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={markdownComponents}
      >
        {text}
      </Markdown>
    </div>
  )
})
