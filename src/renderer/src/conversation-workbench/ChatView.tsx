import { useLayoutEffect, useRef, type ReactNode } from 'react'

interface ChatViewProps {
  readonly label: string
  readonly header: ReactNode
  readonly projectIntake?: ReactNode
  readonly floatingOverlay?: ReactNode
  readonly floatingOverlayOpen?: boolean
  readonly draftHero: boolean
  readonly children: ReactNode
}

export function ChatView({
  label,
  header,
  projectIntake,
  floatingOverlay,
  floatingOverlayOpen = false,
  draftHero,
  children,
}: ChatViewProps) {
  const contentRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const content = contentRef.current
    const dock = content?.querySelector<HTMLElement>(':scope > .conversation-bottom-dock')
    if (!content || !dock || draftHero) {
      content?.style.removeProperty('--conversation-bottom-inset')
      if (content) delete content.dataset.bottomDockActive
      return
    }
    const sync = (): void => {
      const height = Math.ceil(dock.getBoundingClientRect().height)
      content.style.setProperty('--conversation-bottom-inset', `${height}px`)
      content.dataset.bottomDockActive = height > 0 ? 'true' : 'false'
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(dock)
    return () => {
      observer.disconnect()
      content.style.removeProperty('--conversation-bottom-inset')
      delete content.dataset.bottomDockActive
    }
  }, [draftHero])

  return (
    <section className="acp-main my-conversation-frame" aria-label={label} data-chat-column>
      {header}
      {projectIntake}
      <div
        data-chat-canvas
        data-floating-card-open={floatingOverlayOpen ? 'true' : undefined}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div className="conversation-stage-backdrop" aria-hidden="true" />
        <div ref={contentRef} className="acp-content" data-empty={draftHero || undefined}>
          {children}
        </div>
        {floatingOverlay}
      </div>
    </section>
  )
}
