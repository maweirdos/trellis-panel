import type { ComponentProps, ReactNode } from 'react'

function Shell({ collapsed = false, children, ...props }: ComponentProps<'div'> & { readonly collapsed?: boolean }) {
  return (
    <div
      {...props}
      data-slot="composer-shell"
      data-collapsed={collapsed ? 'true' : undefined}
      aria-hidden={collapsed || undefined}
      className="my-conversation-column acp-composer-region conversation-composer-shell"
    >
      <div className="conversation-composer-shell-inner">{children}</div>
    </div>
  )
}

function Main(props: ComponentProps<'div'>) {
  return <div {...props} data-chat-composer-main-surface="true" className="relative min-w-0" />
}

function Host({
  dockedTray,
  queue,
  footerTray,
  quietDisabled = false,
  children,
  ...props
}: ComponentProps<'form'> & {
  readonly dockedTray?: ReactNode
  readonly queue?: ReactNode
  readonly footerTray?: ReactNode
  readonly quietDisabled?: boolean
}) {
  return (
    <div className="conversation-composer-dock-stack">
      {queue}
      {dockedTray}
      <form
        {...props}
        data-slot="composer-host"
        data-chat-composer-form="true"
        data-quiet-disabled={quietDisabled ? 'true' : undefined}
        className="acp-composer conversation-composer"
      >
        <Main>{children}</Main>
      </form>
      {footerTray}
    </div>
  )
}

export const ComposerSurface = { Shell, Host }
