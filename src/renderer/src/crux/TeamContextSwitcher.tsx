import { useEffect, useRef, useState, type JSX } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { ChevronDown, Laptop, Plus, Settings2, UserPlus } from 'lucide-react'
import { clsx } from 'clsx'
import { hasIpc } from '../api'
import { useApp } from '../store'
import { Button, Dropdown, DropdownDivider, DropdownHeader, DropdownItem, Modal, Tooltip } from '../my/ui'
import { GUIDE_ANCHORS, guideAnchorProps } from '../my/guides/anchors'
import { ConnectionPanel } from './ConnectionPanel'
import { desktopAccountAdapter } from './account/desktop-account-adapter'
import { MemberInvitationDialog } from './account/MemberInvitationDialog'
import type { DesktopAccountGroup, DesktopWorkspaceChoice } from '@workspace/collaboration/account/model'
import { SpaceSetupWizard } from './account/SpaceSetupWizard'
import { identityTone, orgMonogram } from '@workspace/collaboration/identity-tone'
import { useCrux } from './store'

function OrgIdentityIcon({ name, local = false }: { name: string; local?: boolean }): JSX.Element {
  if (local) {
    return (
      <span
        className="inline-grid h-5 w-5 shrink-0 place-items-center rounded-full bg-my-layer-3 text-my-icon-secondary"
        aria-hidden="true"
      >
        <Laptop size={12} strokeWidth={1.75} />
      </span>
    )
  }
  const monogram = orgMonogram(name, 'O')
  return (
    <span
      className="collab-tone-solid inline-grid h-5 w-5 shrink-0 place-items-center rounded-full text-my-2xs font-medium leading-none"
      data-tone={identityTone(name)}
      aria-hidden="true"
    >
      <span>{monogram}</span>
    </span>
  )
}

/** 顶栏团队切换器：专注「去哪干活」（当前团队设置 / 邀请成员 / 切换团队或本机 / 创建或加入团队）。账号管理与退出统一归属左下角头像菜单。 */
export function TeamContextSwitcher({ variant = 'default', selectOpensTasks = true, onManageSpaces }: {
  variant?: 'default' | 'global'
  selectOpensTasks?: boolean
  onManageSpaces?: () => void
} = {}): JSX.Element {
  const { snapshot, currentSpaceId, workspaceContext, bootstrap, selectWorkspace, setCurrentSpace, setModule } = useCrux(
    useShallow((s) => ({
      snapshot: s.snapshot,
      currentSpaceId: s.currentSpaceId,
      workspaceContext: s.workspaceContext,
      bootstrap: s.bootstrap,
      selectWorkspace: s.selectWorkspace,
      setCurrentSpace: s.setCurrentSpace,
      setModule: s.setModule
    }))
  )
  const [reading, setReading] = useState(false)
  const [switchingId, setSwitchingId] = useState<string | null>(null)
  const [accountGroups, setAccountGroups] = useState<DesktopAccountGroup[]>([])
  const [orgDialog, setOrgDialog] = useState<{ open: boolean; step: 'organizations' | 'create-organization' }>({ open: false, step: 'organizations' })
  const [inviteOpen, setInviteOpen] = useState(false)
  const [createSpaceOpen, setCreateSpaceOpen] = useState(false)
  const request = useRef(0)
  useEffect(() => () => { request.current++ }, [])

  const global = variant === 'global'
  const current = snapshot?.spaces.find((space) => space.id === currentSpaceId)
  const orgTitle = workspaceContext.state === 'local' ? '本机工作台' : workspaceContext.projectName ?? '团队'
  const displayTitle = global ? orgTitle : (current?.name ?? orgTitle)
  const status = workspaceContext.state === 'offline' ? '离线缓存' : workspaceContext.state === 'access-revoked' ? '登录已过期' : ''
  const canInviteCurrent = hasIpc && workspaceContext.state === 'connected' && Boolean(workspaceContext.connectionId) && workspaceContext.canManage

  const refreshOnOpen = (): void => {
    if (!hasIpc) return
    const ticket = ++request.current
    setReading(true)
    void Promise.all([
      bootstrap(),
      desktopAccountAdapter.loadConnectedAccounts(workspaceContext.connectionId).then((res) => {
        if (ticket === request.current) setAccountGroups(res.accounts)
      }).catch(() => undefined)
    ]).finally(() => { if (ticket === request.current) setReading(false) })
  }

  const switchToOrganization = async (group: DesktopAccountGroup, choice: DesktopWorkspaceChoice, close: () => void): Promise<void> => {
    if (switchingId) return
    setSwitchingId(`${group.accountId}:${choice.workspaceId ?? choice.connectionId ?? ''}`)
    try {
      let connectionId = choice.connectionId
      if (!connectionId && choice.workspaceId && choice.organizationId && group.state === 'active') {
        const opened = await desktopAccountAdapter.openAccount(group.accountId)
        const ensured = await desktopAccountAdapter.ensureDeviceConnection({
          session: opened.session,
          organizationId: choice.organizationId,
          workspaceId: choice.workspaceId,
          currentConnectionId: workspaceContext.connectionId
        })
        connectionId = ensured.connectionId
      }
      if (connectionId) {
        const ok = await selectWorkspace(connectionId)
        if (ok) {
          useApp.getState().setPage('crux')
          if (selectOpensTasks) setModule('tasks')
          close()
        }
      } else {
        close()
        setOrgDialog({ open: true, step: 'organizations' })
      }
    } catch {
      close()
      setOrgDialog({ open: true, step: 'organizations' })
    } finally {
      setSwitchingId(null)
    }
  }

  const allWorkspaces = accountGroups.flatMap((group) =>
    group.workspaces.map((choice) => ({ group, choice }))
  )
  const multiAccount = accountGroups.filter((group) => group.state === 'active').length > 1

  return <>
    <div className={global ? 'no-drag my-header-team' : 'no-drag flex min-w-0 items-center gap-2'}>
      <Dropdown width={256} gap={6} className={global ? 'my-header-team-menu' : undefined} placement={global ? 'bottom' : 'auto'} trigger={({ toggle, open }) => {
        const button = (
          <Button
            variant="ghost"
            className={global ? 'my-header-team-trigger gap-2' : 'my-project-switcher min-w-0 gap-2'}
            onClick={() => { if (!open) refreshOnOpen(); toggle() }}
            aria-expanded={open}
            aria-label={`团队菜单，${displayTitle}${status ? ` · ${status}` : ''}`}
            {...(global ? guideAnchorProps(GUIDE_ANCHORS.teamSwitcher) : {})}
          >
            <OrgIdentityIcon name={displayTitle} local={workspaceContext.state === 'local'} />
            <span className={global ? 'my-header-team-name my-item-title' : 'my-project-switcher-name max-w-64 truncate'}>{displayTitle}</span>
            <ChevronDown size={12} strokeWidth={1.7} className={clsx('my-trigger-chevron shrink-0 text-my-icon-tertiary transition-transform', open && 'rotate-180')} aria-hidden="true" />
          </Button>
        )
        return global ? <Tooltip side="bottom" label={`${displayTitle}${status ? ` · ${status}` : ''}`} wrap>{button}</Tooltip> : button
      }}>
        {(close) => <>
          <DropdownItem
            className="my-org-menu-item"
            icon={<Settings2 size={14} strokeWidth={1.75} />}
            onClick={() => {
              setModule('spaces')
              onManageSpaces?.()
              useApp.getState().setPage('crux')
              close()
            }}
          >
            团队与空间设置
          </DropdownItem>
          {canInviteCurrent && (
            <DropdownItem
              className="my-org-menu-item"
              icon={<UserPlus size={14} strokeWidth={1.75} />}
              onClick={() => { close(); setInviteOpen(true) }}
            >
              邀请成员加入「{orgTitle}」
            </DropdownItem>
          )}
          <DropdownDivider />
          <DropdownHeader>切换团队{reading ? ' · 同步中' : ''}</DropdownHeader>
          {allWorkspaces.map(({ group, choice }) => {
            const label = choice.organizationName ?? choice.workspaceName
            const isCurrent = workspaceContext.state !== 'local' && choice.current
            const choiceKey = `${group.accountId}:${choice.workspaceId ?? choice.connectionId ?? ''}`
            const itemKey = `${choiceKey}:${label}`
            return (
              <DropdownItem
                key={itemKey}
                className="my-org-menu-item"
                icon={<OrgIdentityIcon name={label} />}
                selected={isCurrent}
                disabled={Boolean(switchingId)}
                trailing={switchingId === choiceKey
                  ? <span className="text-my-2xs text-my-tertiary">切换中…</span>
                  : multiAccount
                    ? <span className="max-w-20 truncate text-my-2xs text-my-tertiary">{group.displayName}</span>
                    : undefined}
                onClick={() => void switchToOrganization(group, choice, close)}
              >
                {label}
              </DropdownItem>
            )
          })}
          <DropdownItem
            className="my-org-menu-item"
            icon={<OrgIdentityIcon name="本机工作台" local />}
            selected={workspaceContext.state === 'local'}
            disabled={Boolean(switchingId)}
            onClick={() => {
              void selectWorkspace(null).then((ok) => {
                if (ok) useApp.getState().setPage('crux')
                close()
              })
            }}
          >
            本机工作台
          </DropdownItem>
          {hasIpc && <>
            <DropdownDivider />
            <DropdownItem
              className="my-org-menu-item"
              icon={<Plus size={14} strokeWidth={1.75} />}
              onClick={() => { close(); setOrgDialog({ open: true, step: 'create-organization' }) }}
            >
              创建或加入团队
            </DropdownItem>
          </>}
        </>}
      </Dropdown>
    </div>
    {hasIpc && (
      <ConnectionPanel
        hideTrigger
        open={orgDialog.open}
        initialStep={orgDialog.step}
        onOpenChange={(open) => setOrgDialog((prev) => ({ ...prev, open }))}
      />
    )}
    {hasIpc && (
      <MemberInvitationDialog
        open={inviteOpen}
        currentConnectionId={workspaceContext.connectionId}
        currentSpace={current ? { id: current.id, name: current.name } : undefined}
        onClose={() => setInviteOpen(false)}
      />
    )}
    <Modal open={createSpaceOpen} placement="center" onClose={() => setCreateSpaceOpen(false)} width={760} ariaLabel="新建空间">
      <SpaceSetupWizard
        mode="create"
        organizationName={workspaceContext.projectName}
        onCancel={() => setCreateSpaceOpen(false)}
        onComplete={(spaceId) => {
          setCurrentSpace(spaceId)
          setModule('tasks')
          setCreateSpaceOpen(false)
        }}
      />
    </Modal>
  </>
}
