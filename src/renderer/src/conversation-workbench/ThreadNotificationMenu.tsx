import { ArchiveRestore, Bell, Bot, HardDrive, MoreHorizontal, Search, Tag } from 'lucide-react'
import type { JSX } from 'react'
import { useMy } from '@/my/store'
import { Dropdown, DropdownDivider, DropdownItem } from '@/my/ui'
import { useApp } from '@/store'

export function ConversationOverflowMenu({
  onFind,
  onTags,
  onAdopt,
  onManageWorktree,
  onInspectWorkflow,
}: {
  readonly onFind?: () => void
  readonly onTags?: () => void
  readonly onAdopt?: () => void
  readonly onManageWorktree?: () => void
  readonly onInspectWorkflow?: () => void
}): JSX.Element {
  const hasPrimary = Boolean(onFind || onTags || onAdopt)
  const hasSecondary = Boolean(onManageWorktree || onInspectWorkflow)

  return (
    <Dropdown
      align="right"
      width={220}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="my-icon-control"
          title="更多会话操作"
          aria-label="更多会话操作"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <MoreHorizontal size={16} aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <>
          {onFind && (
            <DropdownItem
              icon={<Search size={14} aria-hidden="true" />}
              trailing={<kbd className="text-my-2xs text-my-tertiary">Ctrl+F</kbd>}
              onClick={() => {
                close()
                onFind()
              }}
            >
              在对话中查找
            </DropdownItem>
          )}
          {onTags && (
            <DropdownItem
              icon={<Tag size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                onTags()
              }}
            >
              标签与置后提醒
            </DropdownItem>
          )}
          {onAdopt && (
            <DropdownItem
              icon={<Bot size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                onAdopt()
              }}
            >
              交给 CruxBot 托管
            </DropdownItem>
          )}
          {hasPrimary && <DropdownDivider />}
          {onManageWorktree && (
            <DropdownItem
              icon={<HardDrive size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                onManageWorktree()
              }}
            >
              管理工作树…
            </DropdownItem>
          )}
          {onInspectWorkflow && (
            <DropdownItem
              icon={<ArchiveRestore size={14} aria-hidden="true" />}
              onClick={() => {
                close()
                onInspectWorkflow()
              }}
            >
              核对受管工作流
            </DropdownItem>
          )}
          {hasSecondary && <DropdownDivider />}
          <DropdownItem
            icon={<Bell size={14} aria-hidden="true" />}
            onClick={() => {
              close()
              useMy.getState().setSettingsView('preferences')
              useApp.getState().setPage('settings')
            }}
          >
            后台通知与提示音
          </DropdownItem>
        </>
      )}
    </Dropdown>
  )
}
