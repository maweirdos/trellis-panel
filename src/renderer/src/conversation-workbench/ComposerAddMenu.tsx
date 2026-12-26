import { Columns2, Compass, FolderKanban, Gauge, Link2, Network, Paperclip, Plus, SlidersHorizontal } from 'lucide-react'
import { useRef, useState, type JSX } from 'react'
import { useMy } from '@/my/store'
import { Dropdown, DropdownDivider, DropdownHeader, DropdownItem } from '@/my/ui'
import { QUOTA_ISSUE_LABEL } from '@/pages/settings/usage/quota-issue'
import { useApp } from '@/store'
import { ComposerMultiModelView, type ComposerMultiModelConfig } from './ComposerMultiModelPicker'
import { ComposerUsageLimitsView, useComposerUsageLimits } from './ComposerUsageLimits'
import { MAX_FANOUT_MODELS } from './useMultipleModelSend'

export interface ComposerTaskSection {
  readonly label: string
  readonly description?: string
  readonly disabledReason?: string
  readonly onView?: () => void
  readonly actions?: readonly {
    readonly label: string
    readonly icon: 'link' | 'create' | 'preferences'
    readonly onSelect: () => void
    readonly description?: string
    readonly disabledReason?: string
  }[]
}

export interface ComposerPlanModeConfig {
  readonly active: boolean
  readonly disabled?: boolean
  readonly onToggle: () => void
}

export interface ComposerAddMenuProps {
  readonly interactive: boolean
  readonly attachment: { readonly available: boolean; readonly disabledReason?: string; readonly pick: () => void }
  readonly taskSection?: ComposerTaskSection
  readonly planMode?: ComposerPlanModeConfig
  readonly multiModel?: ComposerMultiModelConfig
  readonly onCollaborate?: () => void
  readonly activeProvider?: string
}

type AddMenuView = 'root' | 'compare' | 'usage'

export function ComposerAddMenu({
  interactive,
  attachment,
  taskSection,
  planMode,
  multiModel,
  onCollaborate,
  activeProvider,
}: ComposerAddMenuProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [view, setView] = useState<AddMenuView>('root')
  const usage = useComposerUsageLimits(activeProvider)

  const showMultiModel = Boolean(multiModel && multiModel.models.length >= 2)
  const compareCount = multiModel?.selectedModels.length ?? 0
  const hasModeOrTools = Boolean(planMode || showMultiModel || usage.available || onCollaborate)
  const usageBadge = usage.issue ? QUOTA_ISSUE_LABEL[usage.issue] : usage.primaryWindow?.remainingPercent != null
    ? `剩 ${Math.round(usage.primaryWindow.remainingPercent)}%`
    : usage.highestPercent !== null
      ? `剩 ${Math.round(Math.max(0, 100 - usage.highestPercent))}%`
      : null

  const activeView: AddMenuView =
    (view === 'compare' && showMultiModel) || (view === 'usage' && usage.available)
      ? view
      : 'root'

  const choose = (close: () => void, action: () => void): void => {
    triggerRef.current?.focus({ preventScroll: true })
    close()
    action()
  }

  return (
    <div className="conversation-add-anchor">
      <Dropdown
        placement="top"
        align="left"
        width={activeView === 'usage' ? 360 : 300}
        gap={8}
        layoutKey={`${activeView}:${compareCount}:${usage.report?.providers.length ?? 0}:${Boolean(usage.loading)}`}
        positionAnchorRef={triggerRef}
        onOpenChange={(open) => {
          if (!open) {
            setView('root')
            return
          }
          if (usage.available && !usage.report && !usage.loading) {
            void usage.refresh(false)
          }
        }}
        trigger={({ open, toggle }) => (
          <button
            ref={triggerRef}
            type="button"
            className="my-icon-control conversation-add-trigger"
            title="添加内容、模式与工具"
            aria-label="添加内容、模式与工具"
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <Plus size={16} aria-hidden="true" />
          </button>
        )}
      >
        {(close) => {
          if (activeView === 'compare' && multiModel && showMultiModel) {
            return (
              <ComposerMultiModelView
                models={multiModel.models}
                selectedModels={multiModel.selectedModels}
                disabled={multiModel.disabled}
                onToggleModel={multiModel.onToggleModel}
                onClear={multiModel.onClear}
                onBack={() => setView('root')}
              />
            )
          }
          if (activeView === 'usage' && usage.available) {
            return (
              <ComposerUsageLimitsView
                state={usage}
                onBack={() => setView('root')}
                onOpenFullUsage={() => {
                  close()
                  useMy.getState().requestUsageTab('quotas')
                  useMy.getState().setSettingsView('usage')
                  useApp.getState().setPage('settings')
                }}
              />
            )
          }
          return (
            <>
              <DropdownHeader>添加到消息</DropdownHeader>
              <DropdownItem
                icon={<Paperclip size={14} aria-hidden="true" />}
                disabled={!interactive || !attachment.available}
                description={attachment.disabledReason}
                onClick={() => choose(close, attachment.pick)}
              >
                添加文件或图片
              </DropdownItem>
              {hasModeOrTools && (
                <>
                  <DropdownDivider />
                  <DropdownHeader>模式与工具</DropdownHeader>
                  {planMode && (
                    <DropdownItem
                      icon={<Compass size={14} aria-hidden="true" />}
                      selected={planMode.active}
                      disabled={!interactive || planMode.disabled}
                      onClick={() => choose(close, planMode.onToggle)}
                    >
                      计划模式
                    </DropdownItem>
                  )}
                  {showMultiModel && multiModel && (
                    <DropdownItem
                      icon={<Columns2 size={14} aria-hidden="true" />}
                      hasSubmenu
                      disabled={!interactive || multiModel.disabled}
                      trailing={compareCount > 0 ? (
                        <span className="my-menu-shortcut tabular-nums">
                          {compareCount >= 2 ? `已选 ${compareCount}` : `${compareCount}/${MAX_FANOUT_MODELS}`}
                        </span>
                      ) : undefined}
                      onClick={() => setView('compare')}
                    >
                      模型对比
                    </DropdownItem>
                  )}
                  {onCollaborate && (
                    <DropdownItem
                      icon={<Network size={14} aria-hidden="true" />}
                      disabled={!interactive}
                      onClick={() => choose(close, onCollaborate)}
                    >
                      多模型协作
                    </DropdownItem>
                  )}
                  {usage.available && (
                    <DropdownItem
                      icon={<Gauge size={14} aria-hidden="true" />}
                      hasSubmenu
                      trailing={usageBadge ? (
                        <span className="my-menu-shortcut conversation-usage-menu-val" data-tone={usage.tone}>
                          {usageBadge}
                        </span>
                      ) : undefined}
                      onClick={() => {
                        if (!usage.report && !usage.loading) void usage.refresh(false)
                        setView('usage')
                      }}
                    >
                      账号用量
                    </DropdownItem>
                  )}
                </>
              )}
              {taskSection && (
                <>
                  <DropdownDivider />
                  <DropdownHeader>当前会话</DropdownHeader>
                  {taskSection.onView && (
                    <DropdownItem
                      icon={<FolderKanban size={14} aria-hidden="true" />}
                      description={taskSection.disabledReason ?? taskSection.description}
                      disabled={Boolean(taskSection.disabledReason)}
                      onClick={() => choose(close, () => taskSection.onView?.())}
                    >
                      {taskSection.label}
                    </DropdownItem>
                  )}
                  {taskSection.actions?.map((action) => (
                    <DropdownItem
                      key={action.label}
                      icon={action.icon === 'link'
                        ? <Link2 size={14} aria-hidden="true" />
                        : action.icon === 'preferences' ? <SlidersHorizontal size={14} aria-hidden="true" />
                        : <FolderKanban size={14} aria-hidden="true" />}
                      description={action.disabledReason ?? taskSection.disabledReason ?? action.description ?? taskSection.description}
                      disabled={Boolean(action.disabledReason) || Boolean(taskSection.disabledReason)}
                      onClick={() => choose(close, action.onSelect)}
                    >
                      {action.label}
                    </DropdownItem>
                  ))}
                </>
              )}
            </>
          )
        }}
      </Dropdown>
    </div>
  )
}
