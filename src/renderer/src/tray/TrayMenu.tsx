import './tray-menu.css'
import {
  Activity, ArrowUpRight, ChevronRight, CircleAlert, CircleCheck, CircleDashed, CirclePlus, CircleStop,
  Clock3, Inbox, Layers, ListChecks, MessageSquarePlus, Monitor, Play, Power, RefreshCw, RotateCcw,
  Search, Server, Settings, ShieldCheck, SlidersHorizontal, SquareTerminal
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import { ToolBrandIcon } from '@/components/ToolBrandIcon'
import { BrandMark } from '@/my/BrandMark'
import { BrandWordmark } from '@/my/BrandWordmark'
import { ensureBrandCjkFontLoaded } from '@/my/appearance'
import { Button, DropdownDivider, DropdownItem, useRetainedValue } from '@/my/ui'
import { isDarkTheme, themeColorScheme } from '@shared/theme'
import type { TrayAction, TrayMenuApi, TrayMenuState, TrayService, TrayWorkspace } from '@shared/tray-menu'
import { usePresence } from '@workspace/controls/presence'
import { bindInteractions, focusFirst, panelTitles, placeMenu, syncTriggers, type Panel } from './flyout'

declare global {
  interface Window {
    trayMenu: TrayMenuApi
  }
}

type Act = (action: TrayAction) => void
const activityMeta = {
  approval: ['待审批', ShieldCheck],
  failed: ['执行异常', CircleAlert],
  running: ['执行中', Activity],
  queued: ['排队中', Clock3],
  review: ['待验收', CircleCheck]
} as const
type Status = [label: string, tone: 'positive' | 'pending' | 'neutral' | 'warning' | 'error']
const engineStatus = {
  ready: ['已就绪', 'positive'],
  detected: ['待验证', 'pending'],
  disabled: ['已停用', 'neutral'],
  missing: ['未安装', 'neutral'],
  executable_missing: ['缺少程序', 'error'],
  auth_required: ['需登录', 'warning'],
  directory_unavailable: ['目录不可用', 'error'],
  launch_error: ['启动失败', 'error'],
  incompatible: ['不兼容', 'error'],
  configured: ['已配置', 'neutral'],
  unconfigured: ['待配置', 'warning']
} satisfies Record<TrayWorkspace['engines'][number]['status'], Status>
const serviceStatus = {
  running: ['运行中', 'positive'], stopping: ['正在停止', 'pending'],
  stopped: ['已停止', 'neutral'], unavailable: ['未确认', 'warning']
} satisfies Record<TrayService['state'], Status>
const startupLabel = { client: '打开桌面时启动', login: '登录系统时启动', manual: '仅手动启动' }

function StatusLabel({ value: [label, tone] }: { value: Status }): JSX.Element {
  return <span className="tray-status" data-tone={tone}>{label}</span>
}

function ServiceStatus({ service }: { service: TrayService }): JSX.Element {
  if (service.uncertain) return <StatusLabel value={['待核对', 'warning']} />
  if (service.busy && service.state !== 'stopping') return <StatusLabel value={['处理中', 'pending']} />
  return <StatusLabel value={serviceStatus[service.state]} />
}

function ServiceActions({ service, act }: { service: TrayService; act: Act }): JSX.Element {
  const { state, startup, busy, refreshing, uncertain } = service
  const blocked = busy || refreshing || uncertain
  const refreshFocus = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    if (busy || refreshing) return
    if (document.activeElement === document.body) refreshFocus.current?.focus()
    refreshFocus.current = null
  }, [busy, refreshing])
  return <>
    {startup && <div className="tray-preference"><span>启动方式</span><span>{startupLabel[startup]}</span></div>}
    {uncertain && <p role="alert" className="tray-help">上次操作结果待核对</p>}
    <DropdownItem disabled={busy || refreshing} icon={<RefreshCw className={refreshing ? 'tray-refresh motion-safe:animate-spin' : undefined} />} onClick={() => {
      refreshFocus.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null
      act({ type: 'refresh' })
    }}><span role="status">{refreshing ? '正在刷新' : '刷新状态'}</span></DropdownItem>
    <DropdownItem icon={<SlidersHorizontal />} onClick={() => act({ type: 'daemon-settings' })}>后台设置</DropdownItem>
    {state === 'stopped' && <>
      <DropdownDivider />
      <DropdownItem disabled={blocked} icon={<Play />} onClick={() => act({ type: 'start' })}>启动服务</DropdownItem>
    </>}
    {state === 'running' && <>
      <DropdownDivider />
      <DropdownItem disabled={blocked} icon={<RotateCcw />} onClick={() => act({ type: 'restart' })}>重启服务</DropdownItem>
      <DropdownItem disabled={blocked} className="tray-caution" icon={<CircleStop />} onClick={() => act({ type: 'stop' })}>停止服务</DropdownItem>
    </>}
  </>
}

function ActivitySummary({ workspace, available }: { workspace: TrayWorkspace; available: boolean }): ReactNode {
  const { summary, activity } = workspace
  if (!summary.count) return available ? null : '暂不可用'
  const kind = activity[0]?.kind
  return <span className="tray-signal" data-tone={kind}>
    <span>{summary.label} {summary.count}</span>
    {summary.inProgress > 0 && summary.count < 10 && summary.inProgress < 10 &&
      (kind === 'approval' || kind === 'failed') && <span>进行中 {summary.inProgress}</span>}
  </span>
}

function Empty({ children }: { children: ReactNode }): JSX.Element {
  return <div className="tray-empty"><CircleDashed size={22} aria-hidden="true" />{children}</div>
}

function WorkspaceItems({ panel, workspace, available, act, showService }: {
  panel: Exclude<Panel, 'service'>
  workspace: TrayWorkspace
  available: boolean
  act: Act
  showService: () => void
}): JSX.Element {
  switch (panel) {
    case 'task':
      return <>
        {workspace.spaces.map(space => <DropdownItem key={space.id} icon={<Layers />}
          trailing={space.current && <span className="tray-end">当前空间</span>}
          onClick={() => act({ type: 'task', id: space.id })}>
          <span className="my-item-title">{space.name}</span>
        </DropdownItem>)}
      </>
    case 'activity':
      return <>
        {workspace.activity.map(item => {
          const [label, Icon] = activityMeta[item.kind]
          return <DropdownItem key={item.id} className={`tray-${item.kind}`} icon={<Icon />} description={item.detail}
            trailing={<span className="tray-end" data-tone={item.kind}>{label}</span>}
            onClick={() => act({ type: 'activity', id: item.id })}>{item.title}</DropdownItem>
        })}
        {!workspace.activity.length && <Empty>{available ? '当前暂无工作活动' : '暂时无法读取工作活动'}</Empty>}
        <DropdownDivider />
        {available || workspace.activity.length > 0
          ? <DropdownItem className="tray-more" icon={<ArrowUpRight />} onClick={() => act({ type: 'activities' })}>查看全部活动</DropdownItem>
          : <DropdownItem className="tray-more" icon={<Server />} onClick={showService}>查看后台服务</DropdownItem>}
      </>
    case 'inbox':
      return <>
        {workspace.inbox.map(item => <DropdownItem key={item.id} icon={<Inbox />} description={item.detail}
          trailing={<span className="tray-end">{item.time}</span>}
          onClick={() => act({ type: 'notification', id: item.id })}>{item.title}</DropdownItem>)}
        {!workspace.inbox.length && <Empty>{workspace.unread ? '暂无未读消息预览' : '暂无未读消息'}</Empty>}
        <DropdownDivider />
        <DropdownItem className="tray-more" icon={<ArrowUpRight />} onClick={() => act({ type: 'inbox' })}>打开收件箱</DropdownItem>
      </>
    case 'runtime':
      return <>
        {workspace.engines.map(engine => <DropdownItem key={engine.id} icon={<ToolBrandIcon brand={engine.brand} size={15} />}
          trailing={<StatusLabel value={engineStatus[engine.status]} />}
          onClick={() => act({ type: 'engine', id: engine.id })}>
          <span className="my-item-title">{engine.name}</span>
        </DropdownItem>)}
        {!workspace.engines.length && <Empty>暂无执行引擎</Empty>}
        <DropdownDivider />
        <DropdownItem className="tray-more" icon={<Monitor />} onClick={() => act({ type: 'runtimes' })}>管理机器与 Runtime</DropdownItem>
      </>
  }
}

function trailing(content: ReactNode): JSX.Element {
  return <span className="tray-trail">{content}<ChevronRight className="tray-next" size={13} aria-hidden="true" /></span>
}

function MenuSession({ state }: { state: TrayMenuState }): JSX.Element {
  const { requestId, workspace, service, theme, fontSize, fontFamily } = state
  const [panel, setPanel] = useState<Panel | null>(null)
  const lastPanel = useRetainedValue(panel)
  const presence = usePresence(panel !== null)
  const retainedPanel = panel ?? (presence.mounted ? lastPanel : null)
  const slot = useRef<HTMLDivElement>(null)
  const primary = useRef<HTMLDivElement>(null)
  const detail = useRef<HTMLDivElement>(null)
  const bridge = useRef<HTMLDivElement>(null)
  const pointer = useRef<TrayMenuState['anchor'] | null>(null)
  const enterByKey = useRef(false)
  const painted = useRef(false)
  const available = service.state === 'running'
  const act: Act = action => window.trayMenu.act(requestId, action)
  const trigger = (name: Panel) => ({ className: `tray-view-${name}`, onClick: () => setPanel(name) })

  useLayoutEffect(() => {
    const root = document.documentElement
    root.dataset.myTheme = theme
    root.classList.toggle('dark', isDarkTheme(theme))
    root.style.colorScheme = themeColorScheme(theme)
    document.body.dataset.myTheme = theme
    document.body.dataset.myFontSize = fontSize
    document.body.dataset.myFont = fontFamily
    if (fontFamily === 'brand') ensureBrandCjkFontLoaded()
  }, [theme, fontSize, fontFamily])

  useLayoutEffect(() => {
    const container = slot.current
    const menu = primary.current
    if (!container || !menu) return
    const entry = syncTriggers(menu, panel)
    if (panel && !entry) {
      if (detail.current?.contains(document.activeElement) || document.activeElement === document.body) focusFirst(menu)
      setPanel(null)
      return
    }
    detail.current?.toggleAttribute('inert', !panel)
    const place = (): void => placeMenu(container, state.anchor, entry, detail.current, bridge.current)
    place()
    const observer = new ResizeObserver(place)
    observer.observe(container)
    if (panel && detail.current) observer.observe(detail.current)
    const list = menu.querySelector('.my-scrollbar')
    list?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      list?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
    }
  }, [state, panel])

  useLayoutEffect(() => {
    if (!primary.current) return
    const activeDetail = panel ? detail.current : null
    if (activeDetail && enterByKey.current) focusFirst(activeDetail)
    enterByKey.current = false
    return bindInteractions({
      primary: primary.current,
      detail: activeDetail,
      pointer,
      change: (next, keyboard = false) => {
        enterByKey.current = keyboard
        setPanel(next)
      },
      dismiss: () => window.trayMenu.act(requestId, { type: 'dismiss' })
    })
  }, [panel, requestId])

  useLayoutEffect(() => {
    if (painted.current) return
    painted.current = true
    window.trayMenu.painted(requestId)
  }, [requestId])

  return <div className="tray-slot" ref={slot} onContextMenu={event => event.preventDefault()}>
    <div className="my-menu tray-primary" ref={primary} role="group" aria-label="crux 托盘菜单">
      <div className="my-scrollbar">
        <button type="button" className="tray-open" aria-label="打开 crux 主窗口" onClick={() => act({ type: 'open' })}>
          <span className="tray-brand"><BrandMark size={19} /><BrandWordmark width={44} /></span>
          <span className="tray-link">打开主窗口<ArrowUpRight size={13} aria-hidden="true" /></span>
        </button>
        <div className="tray-quick">
          <Button variant="ghost" size="sm" onClick={() => act({ type: 'chat' })}><MessageSquarePlus size={14} />新建对话</Button>
          {!workspace || workspace.spaces.length > 0
            ? <Button key="task" variant="ghost" size="sm" disabled={!workspace} {...trigger('task')}><CirclePlus size={14} />新建任务<ChevronRight className="tray-next" size={12} aria-hidden="true" /></Button>
            : <Button key="palette" variant="ghost" size="sm" onClick={() => act({ type: 'palette' })}><Search size={14} />命令面板</Button>}
        </div>
        <DropdownItem {...trigger('activity')} disabled={!workspace} icon={<Activity />}
          trailing={trailing(workspace && <ActivitySummary workspace={workspace} available={available} />)}>
          <span className="my-item-title">工作活动</span>
        </DropdownItem>
        {(!workspace || workspace.collaboration) && <>
          <DropdownItem {...trigger('inbox')} disabled={!workspace} icon={<Inbox />}
            trailing={trailing(workspace && workspace.unread > 0 ? `${workspace.unread} 条未读` : null)}>
            <span className="my-item-title">收件箱</span>
          </DropdownItem>
          <DropdownItem disabled={!workspace} icon={<ListChecks />} onClick={() => act({ type: 'my-tasks' })}>
            <span className="my-item-title">我的任务</span>
          </DropdownItem>
        </>}
        <DropdownDivider />
        <DropdownItem {...trigger('runtime')} icon={<SquareTerminal />}
          trailing={trailing(workspace && `${workspace.engines.length} 个引擎`)}>机器与 Runtime</DropdownItem>
        <DropdownItem {...trigger('service')} icon={<Server />} trailing={trailing(<ServiceStatus service={service} />)}>后台服务</DropdownItem>
        <DropdownDivider />
        <div className="tray-utility">
          <DropdownItem icon={<Settings />} onClick={() => act({ type: 'settings' })}>设置</DropdownItem>
          <DropdownItem className="tray-caution" icon={<Power />} onClick={() => act({ type: 'exit' })}>退出 crux</DropdownItem>
        </div>
      </div>
    </div>
    {retainedPanel && <>
      {panel && <div ref={bridge} className="tray-bridge" aria-hidden="true" />}
      <div ref={detail} className="my-pop my-menu tray-detail" key={retainedPanel} id="tray-flyout"
        data-state={presence.state} role="group" aria-hidden={!panel || undefined} aria-label={panelTitles[retainedPanel]}>
        <div className="tray-heading">
          <strong>{panelTitles[retainedPanel]}</strong>
          {retainedPanel === 'service' && <ServiceStatus service={service} />}
        </div>
        <DropdownDivider />
        <div className="my-scrollbar">
          {retainedPanel === 'service' ? <ServiceActions service={service} act={act} />
            : workspace ? <WorkspaceItems panel={retainedPanel} workspace={workspace} available={available} act={act}
              showService={() => { enterByKey.current = true; setPanel('service') }} />
            : <DropdownItem className="tray-more" icon={<Monitor />} onClick={() => act({ type: 'runtimes' })}>管理机器与 Runtime</DropdownItem>}
        </div>
      </div>
    </>}
  </div>
}

export default function TrayMenu(): JSX.Element | null {
  const [state, setState] = useState<TrayMenuState | null>(null)
  useLayoutEffect(() => {
    document.body.classList.add('my-root')
    return () => {
      document.body.classList.remove('my-root')
    }
  }, [])
  useEffect(() => {
    const unsubscribe = window.trayMenu.onState(setState)
    window.trayMenu.ready()
    return unsubscribe
  }, [])
  return state && <MenuSession key={state.requestId} state={state} />
}
