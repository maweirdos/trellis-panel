import { clsx } from 'clsx'
import {
  AlertCircle,
  Check,
  ChevronDown,
  CornerUpLeft,
  Eraser,
  ExternalLink,
  Folder,
  FolderGit2,
  LoaderCircle,
  Maximize2,
  MoreHorizontal,
  PanelBottom,
  PanelRight,
  PanelRightClose,
  Plus,
  RotateCw,
  Search,
  SquareSplitHorizontal,
  SquareSplitVertical,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type JSX, type KeyboardEvent } from 'react'
import { api, hasIpc } from '@/api'
import { MOTION_EXIT_MS, MOTION_HOLD_CONFIRM_MS, usePresence } from '@/my/motion'
import {
  CopyMorphIcon,
  Dropdown,
  DropdownDivider,
  DropdownHeader,
  DropdownItem,
  KnockIndicator,
  Tooltip,
  useFlipList,
} from '@/my/ui'
import { countPanes, listPaneIds, MAX_PANES_PER_TAB } from './split-tree'
import { TerminalShellIcon } from './TerminalShellIcon'
import {
  formatTerminalQuoteBlock,
  getTerminalViewportHandle,
  useTerminalStore,
  type TerminalDirectoryOption,
  type TerminalPaneModel,
  type TerminalTabModel,
} from './store'

function basenameOf(pathValue: string): string {
  const cleaned = pathValue.replace(/[\\/]+$/u, '')
  if (!cleaned) return ''
  const parts = cleaned.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? cleaned
}

function parentSegmentOf(pathValue: string): string {
  const cleaned = pathValue.replace(/[\\/]+$/u, '')
  const parts = cleaned.split(/[\\/]/u).filter(Boolean)
  return parts.length >= 2 ? parts[parts.length - 2] : ''
}

function normalizePathKey(pathValue?: string): string {
  if (!pathValue) return ''
  return pathValue.replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
}

export function resolveTabPrimaryLabel(
  tab: TerminalTabModel,
  panes: Readonly<Record<string, TerminalPaneModel>>,
): string {
  const focused = panes[tab.focusedPaneId] ?? panes[listPaneIds(tab.root)[0]]
  if (!focused) return '终端'
  if (focused.label) return focused.label
  const dirName = basenameOf(focused.cwd)
  if (dirName) return dirName
  return focused.title || focused.profileName || '终端'
}

export function resolveActiveTerminalTitle(
  tabs: readonly TerminalTabModel[],
  panes: Readonly<Record<string, TerminalPaneModel>>,
  activeTabId: string | null,
): string {
  const tab = tabs.find((item) => item.id === activeTabId) ?? tabs[0]
  if (!tab) return '终端'
  return resolveTabPrimaryLabel(tab, panes)
}

function useActiveTerminalSelection() {
  const tabs = useTerminalStore((s) => s.tabs)
  const panes = useTerminalStore((s) => s.panes)
  const activeTabId = useTerminalStore((s) => s.activeTabId)
  const activeTab = useMemo(
    () => tabs.find((item) => item.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  )
  const activePane = activeTab ? panes[activeTab.focusedPaneId] ?? null : null
  const activePaneCount = activeTab ? countPanes(activeTab.root) : 0
  return { tabs, panes, activeTab, activePane, activePaneCount }
}

/** Quiet working-directory pill matching Crux's native flat header triggers. */
function TerminalDirectoryControl({
  pane,
  options,
  variant = 'bar',
}: {
  readonly pane: TerminalPaneModel | null
  readonly options: readonly TerminalDirectoryOption[]
  readonly variant?: 'header' | 'bar'
}): JSX.Element | null {
  const switchPaneDirectory = useTerminalStore((s) => s.switchPaneDirectory)
  const [copiedPath, setCopiedPath] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  const activeCwd = pane?.cwd || options[0]?.path || ''
  const activeKey = normalizePathKey(activeCwd)
  const matchedOption = options.find((item) => normalizePathKey(item.path) === activeKey)
  const displayName = matchedOption?.label || pane?.label || basenameOf(activeCwd) || '工作目录'
  const displayBadge = matchedOption?.badge
  const hasMultipleDirs = options.length > 1
  const DirIcon = variant === 'header' ? Terminal : (matchedOption ? FolderGit2 : Folder)
  const primaryOptions = options.filter((item) => item.group !== 'child')
  const childOptions = options.filter((item) => item.group === 'child')
  const hasGroupedSections = primaryOptions.length > 0 && childOptions.length > 0

  if (!activeCwd && options.length === 0) return null

  if (!hasMultipleDirs || !pane) {
    const tooltip = activeCwd ? `${activeCwd} · 点击复制路径` : displayName
    return (
      <Tooltip label={tooltip} side="bottom">
        <button
          type="button"
          data-variant={variant}
          className="my-terminal-cwd-trigger"
          aria-label={activeCwd ? `当前目录 ${displayName}，点击复制路径` : displayName}
          onClick={() => {
            if (!activeCwd) return
            void navigator.clipboard.writeText(activeCwd).then(() => {
              setCopiedPath(true)
              if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
              copyTimerRef.current = window.setTimeout(() => {
                copyTimerRef.current = null
                setCopiedPath(false)
              }, 1_400)
            }).catch(() => undefined)
          }}
        >
          {copiedPath ? (
            <Check size={13} className="my-check-draw shrink-0 text-my-success-text" aria-hidden="true" />
          ) : (
            <DirIcon size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
          )}
          <span className="my-terminal-cwd-name">{displayName}</span>
          {displayBadge && <span className="my-terminal-cwd-badge">{displayBadge}</span>}
        </button>
      </Tooltip>
    )
  }

  const renderDirItem = (opt: TerminalDirectoryOption, close: () => void): JSX.Element => {
    const isCurrent = normalizePathKey(opt.path) === activeKey
    return (
      <DropdownItem
        key={opt.path}
        icon={<FolderGit2 size={13} aria-hidden="true" />}
        selected={isCurrent}
        trailing={(opt.badge || opt.indicator) ? (
          <span className="my-terminal-menu-trailing">
            {opt.indicator && <span className="my-terminal-cwd-dot" aria-hidden="true" />}
            {opt.badge && <span className="my-terminal-menu-badge">{opt.badge}</span>}
          </span>
        ) : undefined}
        onClick={() => {
          close()
          void switchPaneDirectory(pane.paneId, opt)
        }}
      >
        <span className="truncate" title={opt.path}>{opt.label}</span>
      </DropdownItem>
    )
  }

  return (
    <Dropdown
      align="left"
      width={312}
      trigger={({ open, toggle }) => (
        <Tooltip label={activeCwd ? `${activeCwd} · 切换工作目录` : '切换工作目录'} side="bottom">
          <button
            type="button"
            data-variant={variant}
            data-switchable="true"
            className="my-terminal-cwd-trigger"
            aria-label={`工作目录：${displayName}`}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
          >
            <DirIcon size={13} className="shrink-0 text-my-icon-secondary" aria-hidden="true" />
            <span className="my-terminal-cwd-name">{displayName}</span>
            {displayBadge && (
              <span className="my-terminal-cwd-badge">{displayBadge}</span>
            )}
            <ChevronDown size={11} className="my-terminal-caret" aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    >
      {(close) => (
        <>
          {hasGroupedSections ? (
            <>
              <DropdownHeader>当前项目</DropdownHeader>
              {primaryOptions.map((opt) => renderDirItem(opt, close))}
              <DropdownDivider />
              <DropdownHeader>子仓库</DropdownHeader>
              {childOptions.map((opt) => renderDirItem(opt, close))}
            </>
          ) : (
            <>
              <DropdownHeader>切换目录</DropdownHeader>
              {options.map((opt) => renderDirItem(opt, close))}
            </>
          )}
          {activeCwd && (
            <>
              <DropdownDivider />
              <DropdownItem
                icon={<CopyMorphIcon copied={copiedPath} size={13} />}
                onClick={() => {
                  close()
                  void navigator.clipboard.writeText(activeCwd).then(() => {
                    setCopiedPath(true)
                    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
                    copyTimerRef.current = window.setTimeout(() => {
                      copyTimerRef.current = null
                      setCopiedPath(false)
                    }, 1_400)
                  }).catch(() => undefined)
                }}
              >
                <span className="truncate" title={activeCwd}>复制当前路径</span>
              </DropdownItem>
            </>
          )}
        </>
      )}
    </Dropdown>
  )
}

function shortShellLabel(name: string, kind?: TerminalPaneModel['shellKind']): string {
  if (kind === 'pwsh') return 'pwsh'
  if (kind === 'powershell') return 'PS'
  if (kind === 'git-bash') return 'Bash'
  if (kind === 'cmd') return 'CMD'
  if (kind === 'wsl') return 'WSL'
  if (/powershell\s*7|pwsh/iu.test(name)) return 'pwsh'
  if (/powershell/iu.test(name)) return 'PS'
  if (/git\s*bash|bash/iu.test(name)) return 'Bash'
  if (/cmd|命令提示符/iu.test(name)) return 'CMD'
  return name
}

/**
 * Quiet Shell picker pill: displays the active Shell's own icon + short name,
 * and opens a single deduplicated Shell list (switch in place when idle, or open
 * sibling tab if busy) plus one dedicated "新建终端标签" action at the bottom.
 */
function TerminalShellMenu({
  pane,
  align = 'right',
  compact = false,
}: {
  readonly pane: TerminalPaneModel | null
  readonly align?: 'left' | 'right'
  readonly compact?: boolean
}): JSX.Element {
  const profiles = useTerminalStore((s) => s.profiles)
  const defaultProfileId = useTerminalStore((s) => s.defaultProfileId)
  const createTab = useTerminalStore((s) => s.createTab)
  const restartPane = useTerminalStore((s) => s.restartPane)
  const loadProfiles = useTerminalStore((s) => s.loadProfiles)

  const fallbackProfile = profiles.find((item) => item.id === defaultProfileId) ?? profiles[0]
  const activeProfileId = pane?.profileId || fallbackProfile?.id || ''
  const activeShellKind = pane?.shellKind ?? fallbackProfile?.kind
  const fullName = pane?.profileName || fallbackProfile?.name || '终端'
  const triggerLabel = compact ? shortShellLabel(fullName, activeShellKind) : fullName

  const handleSelectProfile = (profileId: string): void => {
    if (!pane) {
      void createTab({ profileId, forceNewTab: true })
      return
    }
    if (profileId === pane.profileId) {
      window.requestAnimationFrame(() => getTerminalViewportHandle(pane.paneId)?.focus())
      return
    }
    // Never interrupt an actively running command: open a sibling tab with the chosen Shell.
    if (pane.status === 'running' && pane.busy) {
      void createTab({
        cwd: pane.cwd || undefined,
        label: pane.label,
        profileId,
        forceNewTab: true,
      })
      return
    }
    void restartPane(pane.paneId, profileId)
  }

  return (
    <Dropdown
      align={align}
      width={216}
      onOpenChange={(open) => { if (open) void loadProfiles() }}
      trigger={({ open, toggle }) => (
        <Tooltip label={`${fullName} · 切换 Shell 或新建标签`} side="bottom">
          <button
            type="button"
            className="my-terminal-shell-trigger"
            aria-label={`Shell：${fullName}`}
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
          >
            <TerminalShellIcon kind={activeShellKind} name={fullName} size={13} />
            <span className="my-terminal-shell-name">{triggerLabel}</span>
            <ChevronDown size={11} className="my-terminal-caret" aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    >
      {(close) => (
        <>
          <DropdownHeader>Shell 环境</DropdownHeader>
          {profiles.map((profile) => (
            <DropdownItem
              key={profile.id}
              icon={<TerminalShellIcon kind={profile.kind} name={profile.name} size={14} />}
              selected={profile.id === activeProfileId}
              onClick={() => {
                close()
                handleSelectProfile(profile.id)
              }}
            >
              {profile.name}
            </DropdownItem>
          ))}
          {profiles.length === 0 && (
            <DropdownItem
              icon={<TerminalShellIcon kind={activeShellKind} name={fullName} size={14} />}
              selected
              onClick={() => {
                close()
                if (!pane) void createTab({ forceNewTab: true })
              }}
            >
              默认终端
            </DropdownItem>
          )}
          <DropdownDivider />
          <DropdownItem
            icon={<Plus size={14} aria-hidden="true" />}
            onClick={() => {
              close()
              void createTab({
                cwd: pane?.cwd || undefined,
                label: pane?.label,
                profileId: activeProfileId || undefined,
                forceNewTab: true,
              })
            }}
          >
            新建终端标签
          </DropdownItem>
        </>
      )}
    </Dropdown>
  )
}

/** Compact `+` new tab button used ONLY beside multi-tab strips (never duplicated in Right Panel outer toolbar). */
function TerminalNewTabButton({
  cwd,
  label,
}: {
  readonly cwd?: string
  readonly label?: string
}): JSX.Element {
  const createTab = useTerminalStore((s) => s.createTab)
  return (
    <Tooltip label="新建终端标签" side="bottom">
      <button
        type="button"
        className="my-icon-control my-terminal-micro-btn"
        aria-label="新建终端标签"
        onClick={() => {
          void createTab({ cwd: cwd || undefined, label, forceNewTab: true })
        }}
      >
        <Plus size={13} aria-hidden="true" />
      </button>
    </Tooltip>
  )
}

/** Shared `⋯` overflow menu keeping low-frequency actions out of primary chrome without duplicating adjacent controls. */
function TerminalOverflowMenu({
  mode,
  showCloseAction = false,
}: {
  readonly mode: 'right-panel' | 'stage-bottom'
  readonly showCloseAction?: boolean
}): JSX.Element {
  const { activePane, activePaneCount } = useActiveTerminalSelection()
  const activeComposerBridge = useTerminalStore((s) => s.activeComposerBridge)
  const findOpen = useTerminalStore((s) => s.findOpen)
  const splitPane = useTerminalStore((s) => s.splitPane)
  const setFindOpen = useTerminalStore((s) => s.setFindOpen)
  const clearPane = useTerminalStore((s) => s.clearPane)
  const restartPane = useTerminalStore((s) => s.restartPane)
  const closePane = useTerminalStore((s) => s.closePane)
  const openExternalTerminal = useTerminalStore((s) => s.openExternalTerminal)

  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  const canSplit = Boolean(activePane && activePaneCount < MAX_PANES_PER_TAB)
  const activePaneBusy = Boolean(activePane && activePane.status === 'running' && activePane.busy)
  const canOpenExternal = Boolean(
    (hasIpc && api.terminal && activePane?.cwd)
    || activeComposerBridge?.openExternalTerminal,
  )

  const handleCopy = (): void => {
    if (!activePane) return
    const handle = getTerminalViewportHandle(activePane.paneId)
    if (!handle) return
    const payload = handle.getQuotePayload()
    if (!payload.text.trim()) return
    void navigator.clipboard.writeText(payload.text).then(() => {
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1_400)
    }).catch(() => undefined)
  }

  const handleQuote = (): void => {
    if (!activePane || !activeComposerBridge) return
    const handle = getTerminalViewportHandle(activePane.paneId)
    if (!handle) return
    const payload = handle.getQuotePayload()
    const formatted = formatTerminalQuoteBlock(payload.text, activePane)
    if (formatted) activeComposerBridge.insertQuote(formatted, { focusComposer: true })
  }

  return (
    <Dropdown
      align="right"
      width={208}
      trigger={({ open, toggle }) => (
        <Tooltip label="更多操作" side="bottom">
          <button
            type="button"
            className="my-icon-control my-terminal-micro-btn"
            aria-label="更多终端操作"
            aria-expanded={open}
            aria-haspopup="menu"
            onClick={toggle}
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    >
      {(close) => (
        <>
          {mode === 'right-panel' && (
            <DropdownItem
              icon={<SquareSplitHorizontal size={14} aria-hidden="true" />}
              shortcut="Ctrl+Shift+5"
              disabled={!canSplit}
              onClick={() => {
                close()
                if (activePane) void splitPane(activePane.paneId, 'horizontal')
              }}
            >
              向右拆分
            </DropdownItem>
          )}
          <DropdownItem
            icon={<SquareSplitVertical size={14} aria-hidden="true" />}
            disabled={!canSplit}
            onClick={() => {
              close()
              if (activePane) void splitPane(activePane.paneId, 'vertical')
            }}
          >
            向下拆分
          </DropdownItem>
          <DropdownDivider />
          <DropdownItem
            icon={<Search size={14} aria-hidden="true" />}
            shortcut="Ctrl+F"
            disabled={!activePane}
            onClick={() => {
              close()
              setFindOpen(!findOpen)
            }}
          >
            查找输出
          </DropdownItem>
          <DropdownItem
            icon={<CopyMorphIcon copied={copied} size={14} />}
            disabled={!activePane}
            onClick={() => {
              close()
              handleCopy()
            }}
          >
            复制输出
          </DropdownItem>
          {activeComposerBridge && activeComposerBridge.canQuote !== false && activePane && (
            <DropdownItem
              icon={<CornerUpLeft size={14} aria-hidden="true" />}
              shortcut="Ctrl+Shift+L"
              onClick={() => {
                close()
                handleQuote()
              }}
            >
              引用到对话
            </DropdownItem>
          )}
          <DropdownDivider />
          <DropdownItem
            icon={<Eraser size={14} aria-hidden="true" />}
            shortcut="Ctrl+L"
            disabled={!activePane}
            onClick={() => {
              close()
              if (activePane) clearPane(activePane.paneId)
            }}
          >
            清屏
          </DropdownItem>
          <DropdownItem
            icon={<RotateCw size={14} aria-hidden="true" />}
            disabled={!activePane}
            onClick={() => {
              close()
              if (activePane) void restartPane(activePane.paneId)
            }}
          >
            重启终端
          </DropdownItem>
          {canOpenExternal && (
            <>
              <DropdownDivider />
              <DropdownItem
                icon={<ExternalLink size={14} aria-hidden="true" />}
                onClick={() => {
                  close()
                  void openExternalTerminal(activePane?.cwd || undefined)
                }}
              >
                在外部终端打开
              </DropdownItem>
            </>
          )}
          {showCloseAction && activePane && (
            <>
              <DropdownDivider />
              <DropdownItem
                danger
                holdToConfirm={activePaneBusy}
                icon={<Trash2 size={14} aria-hidden="true" />}
                onClick={() => {
                  close()
                  void closePane(activePane.paneId)
                }}
              >
                {activePaneCount > 1 ? '终止并关闭窗格' : '终止并关闭'}
              </DropdownItem>
            </>
          )}
        </>
      )}
    </Dropdown>
  )
}

/**
 * Ultra-clean 2-icon toolbar cluster injected into `ConversationRightPanel`'s
 * `surfaceActions` when the `terminal` surface is active alongside other tabs
 * (no adjacent `×` button in this cluster, so `showCloseAction` stays enabled here).
 */
export function TerminalRightToolbarActions(): JSX.Element {
  const moveToStageBottom = useTerminalStore((s) => s.moveToStageBottom)

  return (
    <>
      <Tooltip label="移至舞台底部" side="bottom">
        <button
          type="button"
          className="my-icon-control my-terminal-micro-btn"
          aria-label="移至舞台底部"
          onClick={moveToStageBottom}
        >
          <PanelBottom size={14} aria-hidden="true" />
        </button>
      </Tooltip>
      <TerminalOverflowMenu mode="right-panel" showCloseAction />
    </>
  )
}

/**
 * Direct terminal terminate-and-close button:
 * - Idle shell: single click immediately terminates PTY and closes the pane/tab.
 * - Busy running command: 420ms hold-to-confirm progress ring (with gentle shake on quick tap)
 *   so users never accidentally kill an active build or dev server.
 */
function TerminalCloseButton({
  pane,
  paneCount,
  tabCount,
}: {
  readonly pane: TerminalPaneModel | null
  readonly paneCount: number
  readonly tabCount: number
}): JSX.Element {
  const closePane = useTerminalStore((s) => s.closePane)
  const [pressing, setPressing] = useState(false)
  const [shaking, setShaking] = useState(false)
  const holdTimerRef = useRef<number | null>(null)
  const shakeTimerRef = useRef<number | null>(null)
  const confirmedRef = useRef(false)

  const busy = Boolean(pane && pane.status === 'running' && pane.busy)
  const baseLabel = paneCount > 1 ? '关闭当前窗格' : tabCount > 1 ? '关闭当前终端' : '关闭终端'
  const tooltipLabel = busy ? `运行中 · 按住${baseLabel}` : baseLabel

  const clearHold = useCallback((): void => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current)
      holdTimerRef.current = null
    }
    setPressing(false)
  }, [])

  const triggerShake = useCallback((): void => {
    if (shakeTimerRef.current !== null) window.clearTimeout(shakeTimerRef.current)
    setShaking(false)
    window.requestAnimationFrame(() => {
      setShaking(true)
      shakeTimerRef.current = window.setTimeout(() => {
        shakeTimerRef.current = null
        setShaking(false)
      }, 280)
    })
  }, [])

  useEffect(() => () => {
    if (holdTimerRef.current !== null) window.clearTimeout(holdTimerRef.current)
    if (shakeTimerRef.current !== null) window.clearTimeout(shakeTimerRef.current)
  }, [])

  useEffect(() => {
    if (!busy) clearHold()
  }, [busy, clearHold])

  const startHold = (): void => {
    if (!pane || !busy) return
    clearHold()
    confirmedRef.current = false
    setPressing(true)
    const targetPaneId = pane.paneId
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null
      confirmedRef.current = true
      setPressing(false)
      void closePane(targetPaneId)
    }, MOTION_HOLD_CONFIRM_MS)
  }

  const endHold = (wasRelease: boolean): void => {
    if (!pressing) return
    clearHold()
    if (wasRelease && !confirmedRef.current) {
      triggerShake()
    }
  }

  return (
    <Tooltip label={tooltipLabel} side="bottom">
      <button
        type="button"
        disabled={!pane}
        aria-label={tooltipLabel}
        data-busy={busy ? 'true' : undefined}
        data-pressing={pressing ? 'true' : undefined}
        style={{ '--my-terminal-hold-ms': `${MOTION_HOLD_CONFIRM_MS}ms` } as CSSProperties}
        className={clsx(
          'my-icon-control my-terminal-micro-btn my-terminal-close-btn',
          shaking && 'my-shake',
        )}
        onClick={() => {
          if (!pane || busy) return
          void closePane(pane.paneId)
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || !busy) return
          startHold()
        }}
        onPointerUp={() => endHold(true)}
        onPointerLeave={() => endHold(false)}
        onPointerCancel={() => endHold(false)}
        onKeyDown={(event) => {
          if (!busy) return
          if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
            event.preventDefault()
            startHold()
          }
        }}
        onKeyUp={(event) => {
          if (!busy) return
          if (event.key === ' ' || event.key === 'Enter') {
            event.preventDefault()
            endHold(true)
          }
        }}
      >
        {busy && (
          <svg
            className="my-terminal-close-ring"
            viewBox="0 0 26 26"
            aria-hidden="true"
          >
            <rect
              x="1.5"
              y="1.5"
              width="23"
              height="23"
              rx="8.5"
              ry="8.5"
              pathLength={100}
            />
          </svg>
        )}
        <X size={14} aria-hidden="true" />
      </button>
    </Tooltip>
  )
}

/**
 * Single fused 40px Right Panel header when terminal is the sole right surface
 * (matches `ConversationChangesPanel`'s `ownsPanelHeader` pattern — zero double bars,
 * zero repeated project name, zero colliding split icons).
 */
export function TerminalRightUnifiedHeader({
  directoryOptions,
  onOpenLauncher,
  onToggleExpand,
  onHide,
}: {
  readonly directoryOptions?: readonly TerminalDirectoryOption[]
  readonly onOpenLauncher?: () => void
  readonly onToggleExpand?: () => void
  readonly onHide?: () => void
}): JSX.Element {
  const { tabs, activePane, activePaneCount } = useActiveTerminalSelection()
  const bridgeOptions = useTerminalStore((s) => s.activeComposerBridge?.directoryOptions)
  const moveToStageBottom = useTerminalStore((s) => s.moveToStageBottom)
  const options = directoryOptions && directoryOptions.length > 0 ? directoryOptions : (bridgeOptions ?? [])

  return (
    <header className="my-terminal-unified-header" role="toolbar" aria-label="终端工作区顶栏">
      <div className="my-terminal-context-leading">
        {onOpenLauncher && (
          <Tooltip label="打开面板" side="bottom">
            <button
              type="button"
              className="my-icon-control conversation-right-add-btn"
              aria-label="打开面板"
              onClick={onOpenLauncher}
            >
              <Plus size={15} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        <TerminalDirectoryControl pane={activePane} options={options} variant="header" />
      </div>

      <div className="my-terminal-context-actions">
        <TerminalShellMenu pane={activePane} align="right" compact />
        <Tooltip label="移至舞台底部" side="bottom">
          <button
            type="button"
            className="my-icon-control my-terminal-micro-btn"
            aria-label="移至舞台底部"
            onClick={moveToStageBottom}
          >
            <PanelBottom size={14} aria-hidden="true" />
          </button>
        </Tooltip>
        <TerminalOverflowMenu mode="right-panel" />
        <TerminalCloseButton pane={activePane} paneCount={activePaneCount} tabCount={tabs.length} />
        {(onToggleExpand || onHide) && (
          <>
            <span className="my-terminal-bar-divider" aria-hidden="true" />
            {onToggleExpand && (
              <Tooltip label="全屏视图" side="bottom">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="全屏视图"
                  onClick={onToggleExpand}
                >
                  <Maximize2 size={14} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
            {onHide && (
              <Tooltip label="收起工作区" side="bottom">
                <button
                  type="button"
                  className="my-icon-control"
                  aria-label="收起工作区"
                  onClick={onHide}
                >
                  <PanelRightClose size={15} aria-hidden="true" />
                </button>
              </Tooltip>
            )}
          </>
        )}
      </div>
    </header>
  )
}

/**
 * Sleek 36px Crux-native terminal context bar used ONLY when the Right Panel
 * displays multiple surface tabs (e.g. Diff + Terminal). Omits the narrow-panel
 * `Columns2` icon to eliminate square-split icon crowding under `PanelRightClose`.
 */
export function TerminalContextBar({
  directoryOptions,
}: {
  readonly directoryOptions?: readonly TerminalDirectoryOption[]
}): JSX.Element {
  const { activePane } = useActiveTerminalSelection()
  const bridgeOptions = useTerminalStore((s) => s.activeComposerBridge?.directoryOptions)
  const options = directoryOptions && directoryOptions.length > 0 ? directoryOptions : (bridgeOptions ?? [])

  return (
    <div className="my-terminal-context-bar" role="toolbar" aria-label="终端上下文栏">
      <div className="my-terminal-context-leading">
        <TerminalDirectoryControl pane={activePane} options={options} variant="bar" />
      </div>
      <div className="my-terminal-context-actions">
        <TerminalShellMenu pane={activePane} align="right" compact />
      </div>
    </div>
  )
}

/**
 * Progressive-disclosure floating quote pill: appears ONLY when the user selects
 * text inside the terminal and an active conversation composer exists.
 */
export function TerminalSelectionQuotePill(): JSX.Element | null {
  const { activePane } = useActiveTerminalSelection()
  const selectionText = useTerminalStore((s) => s.selectionText)
  const activeComposerBridge = useTerminalStore((s) => s.activeComposerBridge)
  const setSelectionText = useTerminalStore((s) => s.setSelectionText)

  const trimmed = selectionText.trim()
  const visible = Boolean(trimmed && activePane && activeComposerBridge && activeComposerBridge.canQuote !== false)
  const presence = usePresence(visible, MOTION_EXIT_MS)
  const [quoted, setQuoted] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  if (!presence.mounted) return null

  return (
    <button
      type="button"
      data-state={presence.state}
      className="my-terminal-quote-pill"
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        if (!activePane || !activeComposerBridge || !trimmed) return
        const formatted = formatTerminalQuoteBlock(trimmed, activePane)
        if (!formatted) return
        if (activeComposerBridge.insertQuote(formatted, { focusComposer: !event.shiftKey })) {
          setQuoted(true)
          if (timerRef.current !== null) window.clearTimeout(timerRef.current)
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null
            setQuoted(false)
            setSelectionText('')
          }, 520)
        }
      }}
    >
      {quoted ? (
        <Check size={13} className="my-check-draw text-my-success-text" aria-hidden="true" />
      ) : (
        <CornerUpLeft size={13} aria-hidden="true" />
      )}
      <span>引用到对话</span>
    </button>
  )
}

function renderStatusIcon(pane: TerminalPaneModel | undefined, selected: boolean): JSX.Element {
  if (!pane) return <Terminal size={12} aria-hidden="true" />
  if (pane.status === 'starting') {
    return <LoaderCircle size={12} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
  }
  if (pane.status === 'error' || (pane.status === 'exited' && pane.exitCode !== 0 && pane.exitCode !== null && pane.exitCode !== undefined)) {
    return <AlertCircle size={12} className="text-my-danger-text" aria-hidden="true" />
  }
  if (pane.status === 'exited') {
    return <Check size={12} className="my-check-draw text-my-success-text" aria-hidden="true" />
  }
  if (pane.busy) {
    return <KnockIndicator active tone="info" mode="online" />
  }
  return (
    <TerminalShellIcon
      kind={pane.shellKind}
      name={pane.profileName}
      size={13}
      className={clsx(!selected && 'opacity-80')}
    />
  )
}

/** Shared horizontal multi-tab list with FLIP animation & keyboard roving focus. */
function TerminalTabList(): JSX.Element {
  const { tabs, panes, activeTab } = useActiveTerminalSelection()
  const activateTab = useTerminalStore((s) => s.activateTab)
  const closeTab = useTerminalStore((s) => s.closeTab)
  const reorderTab = useTerminalStore((s) => s.reorderTab)

  const tabsRef = useRef<HTMLDivElement>(null)
  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const draggingTabRef = useRef<string | null>(null)

  const tabOrderKey = tabs.map((item) => item.id).join(',')
  useFlipList(tabsRef, tabOrderKey)

  const labelCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const tab of tabs) {
      const label = resolveTabPrimaryLabel(tab, panes)
      map.set(label, (map.get(label) ?? 0) + 1)
    }
    return map
  }, [tabs, panes])

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, tab: TerminalTabModel, index: number): void => {
    if (event.key === 'Delete') {
      event.preventDefault()
      void closeTab(tab.id)
      return
    }
    const last = tabs.length - 1
    const nextIndex = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index + last) % tabs.length
        : event.key === 'Home' ? 0
          : event.key === 'End' ? last
            : null
    if (nextIndex === null || nextIndex === index) return
    event.preventDefault()
    if (event.altKey && event.shiftKey) {
      reorderTab(tab.id, nextIndex)
      window.requestAnimationFrame(() => tabButtonRefs.current.get(tab.id)?.focus({ preventScroll: true }))
      return
    }
    const nextTab = tabs[nextIndex]
    if (nextTab) {
      activateTab(nextTab.id)
      tabButtonRefs.current.get(nextTab.id)?.focus({ preventScroll: true })
    }
  }

  return (
    <div
      ref={tabsRef}
      role="tablist"
      aria-label="终端会话标签"
      className="my-terminal-tabs my-fade-scroll-x"
    >
      {tabs.map((tab, index) => {
        const focusedPane = panes[tab.focusedPaneId] ?? panes[listPaneIds(tab.root)[0]]
        const paneCount = countPanes(tab.root)
        const selected = tab.id === activeTab?.id
        const primaryLabel = resolveTabPrimaryLabel(tab, panes)
        const isDuplicate = (labelCounts.get(primaryLabel) ?? 0) > 1
        const disambiguator = isDuplicate && focusedPane
          ? (parentSegmentOf(focusedPane.cwd) || focusedPane.profileName)
          : undefined
        const hasNonZeroExit = focusedPane?.status === 'exited'
          && focusedPane.exitCode !== null
          && focusedPane.exitCode !== undefined
          && focusedPane.exitCode !== 0
        const flashDone = Boolean(
          focusedPane?.exitedFlashAt && Date.now() - focusedPane.exitedFlashAt < 900,
        )
        const tooltipText = focusedPane
          ? [focusedPane.profileName, focusedPane.cwd || focusedPane.title, paneCount > 1 ? `${paneCount} 窗格` : '']
              .filter(Boolean)
              .join(' · ')
          : primaryLabel

        return (
          <div
            key={tab.id}
            role="presentation"
            data-flip-id={tab.id}
            data-selected={selected ? 'true' : undefined}
            data-flash={flashDone ? 'done' : undefined}
            className="my-terminal-tab"
            draggable
            onDragStart={(event) => {
              draggingTabRef.current = tab.id
              event.dataTransfer.setData('application/x-crux-terminal-tab', tab.id)
              event.dataTransfer.effectAllowed = 'move'
            }}
            onDragEnd={() => { draggingTabRef.current = null }}
            onDragOver={(event) => { if (draggingTabRef.current) event.preventDefault() }}
            onDrop={(event) => {
              if (!draggingTabRef.current) return
              event.preventDefault()
              reorderTab(draggingTabRef.current, index)
              draggingTabRef.current = null
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault()
                void closeTab(tab.id)
              }
            }}
          >
            <Tooltip label={tooltipText}>
              <button
                ref={(button) => {
                  if (button) tabButtonRefs.current.set(tab.id, button)
                  else tabButtonRefs.current.delete(tab.id)
                }}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className="my-terminal-tab-trigger"
                onClick={() => activateTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, tab, index)}
              >
                <span className="my-terminal-tab-icon">{renderStatusIcon(focusedPane, selected)}</span>
                <span className="my-terminal-tab-label">{primaryLabel}</span>
                {disambiguator && (
                  <span className="my-terminal-tab-meta">{disambiguator}</span>
                )}
                {paneCount > 1 && (
                  <span className="my-terminal-tab-meta">·{paneCount}</span>
                )}
                {hasNonZeroExit && (
                  <span className="my-terminal-tab-exit-code">{focusedPane?.exitCode}</span>
                )}
              </button>
            </Tooltip>
            <button
              type="button"
              tabIndex={selected ? 0 : -1}
              aria-label={`关闭终端：${primaryLabel}`}
              className="my-terminal-tab-close"
              onClick={() => void closeTab(tab.id)}
            >
              <X size={11} aria-hidden="true" />
            </button>
          </div>
        )
      })}
    </div>
  )
}

/** Slim multi-tab strip shown inside `TerminalRightSurface` ONLY when `tabs.length > 1`. */
export function TerminalCompactTabStrip(): JSX.Element {
  const { activePane } = useActiveTerminalSelection()
  return (
    <div className="my-terminal-compact-bar">
      <div className="my-terminal-header-leading">
        <TerminalTabList />
        <TerminalNewTabButton cwd={activePane?.cwd} label={activePane?.label} />
      </div>
    </div>
  )
}

/**
 * Single crisp 36px header bar for Stage-Bottom Dock mode — never floats over
 * row 1 of terminal output, and unifies directory, tabs, shell, split, and dock controls.
 */
export function TerminalStageBottomBar(): JSX.Element {
  const { tabs, activePane, activePaneCount } = useActiveTerminalSelection()
  const rightPanelHost = useTerminalStore((s) => s.rightPanelHost)
  const directoryOptions = useTerminalStore((s) => s.activeComposerBridge?.directoryOptions ?? [])
  const splitPane = useTerminalStore((s) => s.splitPane)
  const moveToRightPanel = useTerminalStore((s) => s.moveToRightPanel)
  const hideDock = useTerminalStore((s) => s.hideDock)
  const canSplit = Boolean(activePane && activePaneCount < MAX_PANES_PER_TAB)

  return (
    <header className="my-terminal-bottom-bar">
      <div className="my-terminal-header-leading">
        {tabs.length > 1 ? (
          <>
            <TerminalTabList />
            <TerminalNewTabButton cwd={activePane?.cwd} label={activePane?.label} />
          </>
        ) : (
          <TerminalDirectoryControl pane={activePane} options={directoryOptions} variant="header" />
        )}
      </div>

      <div className="my-terminal-header-actions">
        <TerminalShellMenu pane={activePane} align="right" compact />
        <Tooltip label={canSplit ? '向右拆分 (Ctrl+Shift+5)' : `单标签最多 ${MAX_PANES_PER_TAB} 个窗格`} side="bottom">
          <button
            type="button"
            className="my-icon-control my-terminal-micro-btn"
            aria-label="向右拆分终端"
            disabled={!canSplit}
            onClick={() => {
              if (activePane) void splitPane(activePane.paneId, 'horizontal')
            }}
          >
            <SquareSplitHorizontal size={14} aria-hidden="true" />
          </button>
        </Tooltip>
        {rightPanelHost && (
          <Tooltip label="移入右侧面板" side="bottom">
            <button
              type="button"
              className="my-icon-control my-terminal-micro-btn"
              aria-label="移入右侧面板"
              onClick={moveToRightPanel}
            >
              <PanelRight size={14} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        <TerminalOverflowMenu mode="stage-bottom" />
        <span className="my-terminal-bar-divider" aria-hidden="true" />
        <Tooltip label="收起终端 (Ctrl+`)" side="bottom">
          <button
            type="button"
            className="my-icon-control my-terminal-micro-btn"
            aria-label="收起终端"
            onClick={hideDock}
          >
            <ChevronDown size={15} aria-hidden="true" />
          </button>
        </Tooltip>
        <TerminalCloseButton pane={activePane} paneCount={activePaneCount} tabCount={tabs.length} />
      </div>
    </header>
  )
}
