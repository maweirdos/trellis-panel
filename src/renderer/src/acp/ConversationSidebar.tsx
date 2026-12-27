import { clsx } from 'clsx'
import { X } from 'lucide-react'
import { useId, useLayoutEffect, useRef, type JSX, type ReactNode, type UIEventHandler } from 'react'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { RuntimeUpdateDock } from '@/my/layout/RuntimeUpdateCard'
import { SidebarResizeHandle } from '@/my/layout/SidebarResizeHandle'
import { usePresence } from '@/my/motion'
import { Button } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'
import { useEscLayer } from '@/utils/use-esc-layer'

export interface ConversationSidebarProps {
  title: ReactNode
  actions?: ReactNode
  primaryAction?: ReactNode
  label?: ReactNode
  children: ReactNode
  footer?: ReactNode
  open: boolean
  onClose: () => void
  onScroll?: UIEventHandler<HTMLDivElement>
  ariaLabel?: string
  resizable?: boolean
  resizeLabel?: string
}

export function ConversationSidebar({ title, actions, primaryAction, label, children, footer, open, onClose, onScroll, ariaLabel = '角色与会话导航', resizable = true, resizeLabel = '调整会话侧栏宽度' }: ConversationSidebarProps): JSX.Element {
  const active = useInteractionActive()
  const presence = usePresence(open)
  const navigation = useRef<HTMLElement>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const id = useId()
  useEscLayer(open, { id, kind: 'overlay', onClose, returnFocusRef: trigger })
  useLayoutEffect(() => {
    const panel = navigation.current
    if (!panel) return
    panel.toggleAttribute('inert', presence.mounted && !open)
    if (!active || !open || !presence.mounted || panel.contains(document.activeElement)) return
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panel.focus({ preventScroll: true })
  }, [open, active, presence.mounted])
  const dismiss = (): void => {
    onClose()
    if (active && trigger.current?.isConnected) trigger.current.focus({ preventScroll: true })
  }
  return <>
    {presence.mounted && <button type="button" tabIndex={-1} className="acp-sidebar-scrim"
      data-state={presence.state} disabled={!open} aria-label="关闭会话导航" onClick={dismiss} />}
    <aside ref={navigation} tabIndex={-1} className={clsx('my-context-sidebar acp-navigation', presence.mounted && 'is-open')}
      data-state={presence.mounted ? presence.state : undefined} aria-label={ariaLabel} {...guideAnchorProps(GUIDE_ANCHORS.chatSidebar)}>
      <div className="acp-navigation-title">{title}<div className="flex-1" />{actions}{presence.mounted && <Button size="sm" variant="ghost" className="acp-mobile-only" title="关闭会话导航" onClick={dismiss}><X size={14} /></Button>}</div>
      {primaryAction && <div className="acp-navigation-primary">{primaryAction}</div>}
      {label && <div className="acp-navigation-label">{label}</div>}
      <div className="acp-navigation-scroll my-scrollbar" onScroll={onScroll}>{children}</div>
      {footer}
      <RuntimeUpdateDock />
      {resizable && <SidebarResizeHandle label={resizeLabel} />}
    </aside>
  </>
}
