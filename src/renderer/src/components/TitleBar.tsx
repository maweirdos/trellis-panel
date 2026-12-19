import { clsx } from 'clsx'
import { Minus, Square, X, Copy, PictureInPicture2, PanelLeftClose, PanelLeftOpen, Search } from 'lucide-react'
import { type ReactNode } from 'react'
import { api, hasIpc } from '@/api'
import { ApplicationRunCenter } from '@/applications/ApplicationRunCenter'
import { TeamContextSwitcher } from '@/crux/TeamContextSwitcher'
import { DaemonStatusPill } from '@/daemon/DaemonStatusPill'
import { BrandMark } from '@/my/BrandMark'
import { GUIDE_ANCHORS, guideAnchorProps } from '@/my/guides/anchors'
import { runWindowLeaveMotion, useWindowMotionState } from '@/my/motion'
import { hasContextNavigation, pageRequiresProject } from '@/my/navigation'
import { useMy } from '@/my/store'
import { Tooltip } from '@/my/ui'
import { useApp } from '@/store'
import { MobileGatewayPill } from './MobileGatewayPill'
import { ResourceMonitorButton } from './ResourceMonitorButton'

function WinButton({ onClick, children, label, danger, action }: {
  onClick: () => void; children: ReactNode; label: string; danger?: boolean; action?: 'pip' | 'minimize' | 'maximize' | 'close'
}): JSX.Element {
  return (
    <button type="button" aria-label={label} title={label} data-win-action={action} onClick={onClick}
      className={clsx('my-window-button no-drag grid h-full place-items-center text-my-icon-secondary transition-colors',
        danger ? 'hover:bg-my-danger hover:text-my-on-color' : 'hover:bg-my-layer-1-active hover:text-my-primary')}>
      {children}
    </button>
  )
}

/** Shared main-window header. Native controls are absent in browser preview. */
export function TitleBar(): JSX.Element {
  const snapshot = useApp((s) => s.snapshot)
  const page = useApp((s) => s.page)
  const openTaskDir = useApp((s) => s.openTaskDir)
  const teamContext = page === 'crux' && !openTaskDir
  const collapsed = useMy((s) => s.sidebarCollapsed)
  const toggleSidebar = useMy((s) => s.toggleSidebar)
  const setPaletteOpen = useMy((s) => s.setPaletteOpen)
  const { maximized } = useWindowMotionState()
  const showContextToggle = hasContextNavigation(page)
  return (
    <header className="my-window-header relative z-50 flex shrink-0 flex-col">
      <div className={clsx('my-global-header-row', hasIpc && 'drag-region')}>
        <div className="my-module-brand flex h-full shrink-0 items-center justify-center" data-startup-brand-target title="crux">
          <BrandMark size="var(--my-module-brand-glyph-size)" compact={false} className="text-my-primary" />
          <span className="sr-only">crux</span>
        </div>
        <TeamContextSwitcher variant="global" selectOpensTasks={teamContext} onManageSpaces={() => useApp.getState().setPage('crux')} />
        <div
          className={clsx('no-drag my-header-collapse flex shrink-0 items-center', !showContextToggle && 'is-hidden')}
          aria-hidden={!showContextToggle || undefined}
        >
          <Tooltip side="bottom" label={`${collapsed ? '展开' : '收起'}上下文栏 (Ctrl+B)`}>
            <button id="shell-context-toggle" type="button" aria-label={`${collapsed ? '展开' : '收起'}上下文栏 (Ctrl+B)`}
              aria-expanded={!collapsed} tabIndex={showContextToggle ? 0 : -1} disabled={!showContextToggle} onClick={toggleSidebar}
              className="my-icon-control">
              {collapsed ? <PanelLeftOpen size={16} strokeWidth={1.7} /> : <PanelLeftClose size={16} strokeWidth={1.7} />}
            </button>
          </Tooltip>
        </div>
        <div className="my-header-right-cluster">
          <MobileGatewayPill />
          <DaemonStatusPill />
          <ResourceMonitorButton />
          <ApplicationRunCenter variant="activity" />
          <button type="button" disabled={hasIpc && !snapshot && pageRequiresProject(page)} onClick={() => setPaletteOpen(true)}
            className="my-window-search no-drag"
            aria-label="搜索或输入命令 (Ctrl+K)"
            {...guideAnchorProps(GUIDE_ANCHORS.commandPaletteTrigger)}>
            <Search size={15} strokeWidth={1.8} className="shrink-0" /><span className="truncate">搜索或输入命令</span><kbd>Ctrl K</kbd>
          </button>
        </div>
        {hasIpc && <div className="my-window-controls no-drag flex h-full items-stretch">
          {snapshot && <WinButton action="pip" label="打开任务悬浮窗" onClick={() => api.setCapsuleMode(true)}><PictureInPicture2 size={14} /></WinButton>}
          <WinButton action="minimize" label="最小化窗口" onClick={() => runWindowLeaveMotion('minimize', () => api.windowMinimize())}><Minus size={14} /></WinButton>
          <WinButton action="maximize" label={maximized ? '还原窗口' : '最大化窗口'} onClick={() => api.windowMaximize()}>{maximized ? <Copy size={12} className="-scale-x-100" /> : <Square size={12} />}</WinButton>
          <WinButton action="close" label="关闭窗口" onClick={() => runWindowLeaveMotion('close', () => api.windowClose())} danger><X size={15} /></WinButton>
        </div>}
      </div>
    </header>
  )
}
