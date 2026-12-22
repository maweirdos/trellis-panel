import { memo, useContext, useMemo } from 'react'
import { ChatCodeBlock, UserInlineCodeBlockContext } from '@/components/ChatCodeBlock'
import { MarkdownView } from '@/components/MarkdownView'
import { ChatProjectFileLinks, resolveChatProjectFile } from './chatProjectFileLinks'
import { splitMarkdownBlocks } from './markdownStreamBlocks'

function shouldPreserveAssistantLineBreaks(text: string): boolean {
  return /^★ Insight(?:\s|─)/mu.test(text)
}

export const ChatMarkdown = memo(function ChatMarkdown({ text, isStreaming = false, user = false }: {
  readonly text: string
  readonly isStreaming?: boolean
  /** User bubbles use message ink for their plain-text fences and keep leading whitespace. */
  readonly user?: boolean
}) {
  const files = useContext(ChatProjectFileLinks)
  const root = files?.root
  const openFile = files?.open
  const resolve = useMemo(() => root ? (href: string, inline?: boolean) => resolveChatProjectFile(href, root, inline) : undefined, [root])
  const blocks = useMemo(() => (isStreaming ? splitMarkdownBlocks(text) ?? [text] : [text]), [isStreaming, text])
  const chatFileLinks = useMemo(() => (resolve && openFile ? { resolve, open: openFile } : undefined), [resolve, openFile])
  const className = useMemo(
    () => (user ? 'user-message-markdown' : shouldPreserveAssistantLineBreaks(text) ? 'assistant-message-preserve-lines' : undefined),
    [user, text],
  )
  const view = (
    <MarkdownView content={text} surface="chat" chatCodeBlock={ChatCodeBlock} blocks={blocks}
      chatFileLinks={chatFileLinks}
      chatArtifactLinks={files?.artifact}
      className={className}
      data-streaming={isStreaming ? '' : undefined} />
  )
  if (!user) return view
  return (
    <UserInlineCodeBlockContext.Provider value>
      {view}
    </UserInlineCodeBlockContext.Provider>
  )
})
