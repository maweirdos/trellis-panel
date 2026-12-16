import { useEffect, useRef, useState, type JSX } from 'react'
import { CircleHelp, CircleUser, Moon, Settings2, Sparkles, Sun, UserCog, UserPlus } from 'lucide-react'
import { nextQuickToggleTheme, themeLabel } from '@shared/theme'
import { hasIpc } from '../../api'
import { useApp } from '../../store'
import { ConnectionPanel } from '../../crux/ConnectionPanel'
import { desktopAccountAdapter } from '../../crux/account/desktop-account-adapter'
import type { DesktopAccountGroup } from '@workspace/collaboration/account/model'
import { useCrux } from '../../crux/store'
import { useMy } from '../store'
import { GUIDE_ANCHORS, guideAnchorProps } from '../guides/anchors'
import { useGuideStore } from '../guides/guide-store'
import { Avatar, Button, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Tooltip } from '../ui'
import { resolveUserAvatar, userAvatarStorageKey, useUserProfile } from '../user-profile'

/** 左下角个人菜单：专注「我是谁」（身份状态 / 切换或管理账号 / 个人资料 / 偏好设置 / 主题）。切换团队与本机统一归属左上角团队切换器。 */
export function AccountMenu(): JSX.Element {
  const setPage = useApp((state) => state.setPage)
  const theme = useMy((state) => state.theme)
  const toggleTheme = useMy((state) => state.toggleTheme)
  const workspaceContext = useCrux((state) => state.workspaceContext)
  const selectWorkspace = useCrux((state) => state.selectWorkspace)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [connectionsStep, setConnectionsStep] = useState<'auth' | 'organizations'>('organizations')
  const [savedAccounts, setSavedAccounts] = useState<DesktopAccountGroup[]>([])
  const [switchingAccountId, setSwitchingAccountId] = useState<string | null>(null)
  const loadTicket = useRef(0)
  useEffect(() => () => { loadTicket.current++ }, [])

  const { name: visibleAccount, avatarSrc, avatarBg, isLocal, accountState, projectName } = useUserProfile()
  const statusLabel = isLocal
    ? '本机使用 · 无需登录'
    : accountState === 'connected'
      ? `已登录${projectName ? ` · ${projectName}` : ''}`
      : accountState === 'offline'
        ? '离线缓存'
        : '登录已过期'
  const statusTone = isLocal
    ? 'local'
    : accountState === 'connected'
      ? 'connected'
      : accountState === 'offline'
        ? 'offline'
        : 'revoked'

  const refreshAccountsOnOpen = (): void => {
    if (!hasIpc) return
    const ticket = ++loadTicket.current
    void desktopAccountAdapter.loadConnectedAccounts(workspaceContext.connectionId).then((res) => {
      if (ticket === loadTicket.current) setSavedAccounts(res.accounts)
    }).catch(() => undefined)
  }

  const openPanel = (step: 'auth' | 'organizations', close: () => void): void => {
    close()
    setConnectionsStep(step)
    setConnectionsOpen(true)
  }

  const switchToAccount = async (group: DesktopAccountGroup, close: () => void): Promise<void> => {
    if (switchingAccountId) return
    const targetWorkspace = group.workspaces[0]
    if (group.state !== 'active' || !targetWorkspace) {
      openPanel('organizations', close)
      return
    }
    setSwitchingAccountId(group.accountId)
    try {
      let connectionId = targetWorkspace.connectionId
      if (!connectionId && targetWorkspace.workspaceId && targetWorkspace.organizationId) {
        const opened = await desktopAccountAdapter.openAccount(group.accountId)
        const ensured = await desktopAccountAdapter.ensureDeviceConnection({
          session: opened.session,
          organizationId: targetWorkspace.organizationId,
          workspaceId: targetWorkspace.workspaceId,
          currentConnectionId: workspaceContext.connectionId
        })
        connectionId = ensured.connectionId
      }
      if (connectionId) {
        const ok = await selectWorkspace(connectionId)
        if (ok) {
          useApp.getState().setPage('crux')
          close()
          return
        }
      }
      openPanel('organizations', close)
    } catch {
      openPanel('organizations', close)
    } finally {
      setSwitchingAccountId(null)
    }
  }

  const currentAccountId = !isLocal
    ? savedAccounts.find((group) => group.workspaces.some((item) => item.current))?.accountId ?? null
    : null
  const otherAccounts = savedAccounts.filter((group) => group.accountId !== currentAccountId)

  return <>
    <Dropdown className="my-rail-account" align="left" placement="top" gap={8} width={256} trigger={({ open, toggle }) => <Tooltip side="top" label={`个人账号与主题 · ${visibleAccount}`} wrap>
      <Button
        variant="ghost"
        aria-label="个人账号与主题"
        aria-haspopup="menu"
        aria-expanded={open}
        {...guideAnchorProps(GUIDE_ANCHORS.accountMenuTrigger)}
        onClick={() => { if (!open) refreshAccountsOnOpen(); toggle() }}
        className="my-rail-account-trigger"
      >
        <Avatar name={visibleAccount} src={avatarSrc} color={avatarBg} tone="color" size={26} className="my-rail-account-avatar" />
      </Button>
    </Tooltip>}>
      {(close) => <>
        <div className="my-rail-account-head">
          <Avatar name={visibleAccount} src={avatarSrc} color={avatarBg} tone="color" size={34} className="my-rail-account-head-avatar" />
          <div className="min-w-0 flex-1">
            <div className="my-item-title truncate">{visibleAccount}</div>
            <div className="my-rail-account-status">
              <span className="my-rail-account-dot" data-tone={statusTone} aria-hidden="true" />
              <span className="my-item-description truncate">{statusLabel}</span>
            </div>
          </div>
        </div>

        {hasIpc && otherAccounts.length > 0 && <>
          <DropdownDivider />
          <DropdownHeader>切换账号</DropdownHeader>
          {otherAccounts.slice(0, 4).map((group) => {
            const avatarKey = group.origin && group.userId
              ? userAvatarStorageKey({ origin: group.origin, actorId: group.userId })
              : null
            const avatar = resolveUserAvatar(avatarKey, group.userId ?? group.displayName)
            const firstTeam = group.workspaces[0]?.organizationName ?? group.workspaces[0]?.workspaceName
            const trailingText = switchingAccountId === group.accountId
              ? '切换中…'
              : group.state !== 'active'
                ? '需重登'
                : firstTeam ?? '未入团队'
            return (
              <DropdownItem
                key={group.accountId}
                disabled={Boolean(switchingAccountId)}
                icon={<Avatar name={group.displayName} src={avatar.src} color={avatar.bg} size={20} />}
                trailing={<span className="max-w-20 truncate text-my-2xs text-my-tertiary">{trailingText}</span>}
                onClick={() => void switchToAccount(group, close)}
              >
                {group.displayName}
              </DropdownItem>
            )
          })}
        </>}

        <DropdownDivider />
        <DropdownItem
          disabled={!hasIpc}
          icon={savedAccounts.length === 0 ? <UserPlus size={14} /> : <UserCog size={14} />}
          onClick={() => openPanel(savedAccounts.length === 0 ? 'auth' : 'organizations', close)}
        >
          {savedAccounts.length === 0 ? '登录 / 注册团队账号' : '账号管理与退出'}
        </DropdownItem>
        {!hasIpc && <p className="my-item-description px-2.5 py-1">桌面端可管理团队账号</p>}
        <DropdownItem icon={<CircleUser size={14} />} onClick={() => { useMy.getState().setSettingsView('profile'); setPage('settings'); close() }}>个人资料</DropdownItem>
        <DropdownItem icon={<Settings2 size={14} />} onClick={() => { useMy.getState().setSettingsView('preferences'); setPage('settings'); close() }}>通用设置</DropdownItem>
        {(() => {
          const nextTheme = nextQuickToggleTheme(theme)
          const NextIcon = nextTheme === 'light' ? Sun : nextTheme === 'midnight' ? Sparkles : Moon
          return <DropdownItem icon={<NextIcon size={14} />} onClick={() => { toggleTheme(); close() }}>切换{themeLabel(nextTheme)}主题</DropdownItem>
        })()}
        <DropdownDivider />
        <DropdownItem
          icon={<CircleHelp size={14} />}
          trailing={<kbd className="my-kbd">?</kbd>}
          onClick={() => { close(); useGuideStore.getState().openCenter() }}
        >
          帮助与指引
        </DropdownItem>
      </>}
    </Dropdown>
    <ConnectionPanel hideTrigger open={connectionsOpen} initialStep={connectionsStep} onOpenChange={setConnectionsOpen} />
  </>
}
