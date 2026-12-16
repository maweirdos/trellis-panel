import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react'
import { clsx } from 'clsx'
import { InteractionScope } from '../../utils/interaction-scope'
import { useMy } from '../store'
import { SidebarResizeHandle, useSidebarWidthStyle } from './SidebarResizeHandle'
import { RuntimeUpdateDock } from './RuntimeUpdateCard'

export function ContextRegion({ collapsed, children }: { collapsed: boolean; children: ReactNode }): JSX.Element {
  const regionRef = useRef<HTMLDivElement>(null)
  const sidebarStyle = useSidebarWidthStyle()
  useLayoutEffect(() => {
    const region = regionRef.current
    if (!region) return
    if (collapsed && region.contains(document.activeElement)) document.getElementById('shell-context-toggle')?.focus()
    region.toggleAttribute('inert', collapsed)
  }, [collapsed])
  return <div ref={regionRef} style={sidebarStyle} aria-hidden={collapsed || undefined}
    className={clsx('my-context-region', collapsed && 'is-collapsed')}>
    <InteractionScope active={!collapsed}>{children}</InteractionScope>
  </div>
}

export interface ContextSidebarPaneProps {
  ariaLabel: string
  resizeLabel?: string
  collapsed?: boolean
  hideUpdateDock?: boolean
  className?: string
  children: ReactNode
}

/** 全站唯一标准左栏原语：统一接管全局 sidebarWidth、折叠推拉门、拖拽调宽与 1px 发丝分隔线。 */
export function ContextSidebarPane({
  ariaLabel,
  resizeLabel,
  collapsed,
  hideUpdateDock = false,
  className,
  children
}: ContextSidebarPaneProps): JSX.Element {
  const storeCollapsed = useMy((state) => state.sidebarCollapsed)
  const isCollapsed = collapsed ?? storeCollapsed
  const sidebarStyle = useSidebarWidthStyle()
  return (
    <ContextRegion collapsed={isCollapsed}>
      <aside
        aria-label={ariaLabel}
        style={sidebarStyle}
        className={clsx('my-context-sidebar flex h-full shrink-0 flex-col border-r border-my-line', className)}
      >
        <SidebarResizeHandle label={resizeLabel} />
        {children}
        {!hideUpdateDock && <RuntimeUpdateDock className="mt-auto" />}
      </aside>
    </ContextRegion>
  )
}
