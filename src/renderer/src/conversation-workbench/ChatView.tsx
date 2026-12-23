import type { ReactNode } from 'react'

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
  return (
    <section className="acp-main my-conversation-frame" aria-label={label} data-chat-column>
      {header}
      {projectIntake}
      <div
        data-chat-canvas
        data-floating-card-open={floatingOverlayOpen ? 'true' : undefined}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div className="acp-content" data-empty={draftHero || undefined}>{children}</div>
        {floatingOverlay}
      </div>
    </section>
  )
}
