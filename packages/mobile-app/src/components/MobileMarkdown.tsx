import { Check, Copy } from 'lucide-react'
import { memo, useState, type JSX, type ReactNode } from 'react'
import Markdown from 'react-markdown'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import { haptics } from '@mobile/native/bridge'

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
  const [copied, setCopied] = useState(false)
  const raw = extractText(children).replace(/\n$/, '')

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(raw)
      setCopied(true)
      haptics.impactLight()
      window.setTimeout(() => setCopied(false), 1400)
    } catch {
      // ignore clipboard errors on insecure origins
    }
  }

  return (
    <div className="mobile-code-block">
      <div className="mobile-code-block-head">
        <span>{language || 'text'}</span>
        <button
          type="button"
          onClick={() => void copy()}
          className="inline-flex min-h-7 items-center gap-1 rounded-my-base px-2 text-my-2xs text-my-secondary"
          aria-label="复制代码"
        >
          {copied ? <Check size={12} className="text-my-success-text" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre>
        <code>{children}</code>
      </pre>
    </div>
  )
}

export const MobileMarkdown = memo(function MobileMarkdown({
  text,
  streaming = false,
}: {
  readonly text: string
  readonly streaming?: boolean
}): JSX.Element {
  return (
    <div className="mobile-markdown">
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={{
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
        }}
      >
        {text}
      </Markdown>
      {streaming && <span className="mobile-stream-caret" aria-hidden="true" />}
    </div>
  )
})
