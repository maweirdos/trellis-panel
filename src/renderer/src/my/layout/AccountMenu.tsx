import { useState, type JSX } from 'react'
import { CircleUser, Moon, Settings2, Sun, Users } from 'lucide-react'
import { hasIpc } from '../../api'
import { useApp } from '../../store'
import { ConnectionPanel } from '../../crux/ConnectionPanel'
import { useCrux } from '../../crux/store'
import { useMy } from '../store'
import { Avatar, Button, Dropdown, DropdownDivider, DropdownItem, Tooltip } from '../ui'
import { USER_AVATARS, useUserProfile } from '../user-profile'

export function AccountMenu(): JSX.Element {
  const setPage = useApp((state) => state.setPage)
  const theme = useMy((state) => state.theme)
  const toggleTheme = useMy((state) => state.toggleTheme)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const accountState = useCrux((state) => state.workspaceContext.state)
  const inLocalMode = accountState === 'local'
  const { name: visibleAccount, avatarId } = useUserProfile()
  return <>
    <Dropdown className="my-rail-account" align="left" placement="top" gap={8} width={210} trigger={({ open, toggle }) => <Tooltip side="top" label={`账号与主题 · ${visibleAccount}`} wrap>
      <Button variant="ghost" aria-label="账号与主题" aria-haspopup="menu" aria-expanded={open} onClick={toggle} className="my-rail-account-trigger"><Avatar name={visibleAccount} src={avatarId ? USER_AVATARS[avatarId].src : undefined} color="var(--my-bg-panel)" tone="color" size={24} className="my-rail-account-avatar" /></Button>
    </Tooltip>}>
      {(close) => <>
        <div className="my-item-title px-2 py-1.5">{visibleAccount}<span className="my-item-description mt-0.5 block">{inLocalMode ? '本机使用 · 无需登录' : accountState === 'connected' ? '团队账号' : accountState === 'offline' ? '团队账号 · 离线缓存' : '团队账号 · 权限失效'}</span></div>
        <DropdownDivider />
        <DropdownItem disabled={!hasIpc} icon={<Users size={14} />} onClick={() => { close(); setConnectionsOpen(true) }}>{inLocalMode ? '登录 / 注册' : '账号、组织与工作区'}</DropdownItem>
        {!hasIpc && <p className="my-item-description px-2.5 py-1">桌面端可管理账号与工作区</p>}
        <DropdownItem icon={<CircleUser size={14} />} onClick={() => { useMy.getState().setSettingsView('profile'); setPage('settings'); close() }}>个人资料</DropdownItem>
        <DropdownItem icon={<Settings2 size={14} />} onClick={() => { useMy.getState().setSettingsView('preferences'); setPage('settings'); close() }}>通用设置</DropdownItem>
        <DropdownItem icon={theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />} onClick={() => { toggleTheme(); close() }}>切换{theme === 'dark' ? '亮色' : '深色'}主题</DropdownItem>
      </>}
    </Dropdown>
    <ConnectionPanel hideTrigger open={connectionsOpen} initialStep={inLocalMode ? 'auth' : 'accounts'} onOpenChange={setConnectionsOpen} />
  </>
}
