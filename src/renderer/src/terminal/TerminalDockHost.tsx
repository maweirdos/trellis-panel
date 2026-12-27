import './terminal.css'
import { clsx } from 'clsx'
import { useCallback, useEffect, useRef, type CSSProperties, type JSX, type KeyboardEvent } from 'react'
import { MOTION_EXIT_MS, usePresence } from '@/my/motion'
import { usePointerResize } from '@/utils/use-pointer-resize'
import { TerminalFindBar } from './TerminalFindBar'
import {
  TerminalCompactTabStrip,
  TerminalContextBar,
  TerminalRightToolbarActions,
  TerminalRightUnifiedHeader,
  TerminalSelectionQuotePill,
  TerminalStageBottomBar,
} from './TerminalHeader'
import { TerminalPaneGroup } from './TerminalPane'
import {
  getTerminalViewportHandle,
  useTerminalStore,
  type TerminalDirectoryOption,
  type TerminalStageScope,
} from './store'

export { TerminalRightToolbarActions }

const MIN_BOTTOM_HEIGHT = 144
const DEFAULT_BOTTOM_HEIGHT = 248

function useTerminalSearchController() {
  const tabs = useTerminalStore((s) => s.tabs)
  const activeTabId = useTerminalStore((s) => s.activeTabId)
  const findOpen = useTerminalStore((s) => s.findOpen)
  const search = useTerminalStore((s) => s.search)
  const setFindOpen = useTerminalStore((s) => s.setFindOpen)
  const updateSearch = useTerminalStore((s) => s.updateSearch)

  const activeTab = tabs.find((item) => item.id === activeTabId) ?? tabs[0] ?? null
  const activeFocusedPaneId = activeTab?.focusedPaneId ?? null

  const runSearch = useCallback((direction: 'next' | 'prev', query: string, opts = search): void => {
    const handle = getTerminalViewportHandle(activeFocusedPaneId)
    if (!handle) return
    if (!query.trim()) {
      handle.clearSearch()
      updateSearch({ matchIndex: -1, matchCount: 0 })
      return
    }
    const searchOptions = {
      caseSensitive: opts.caseSensitive,
      regex: opts.regex,
      wholeWord: opts.wholeWord,
    }
    if (direction === 'next') handle.findNext(query, searchOptions)
    else handle.findPrevious(query, searchOptions)
  }, [activeFocusedPaneId, search, updateSearch])

  return {
    tabs,
    activeTab,
    findOpen,
    search,
    setFindOpen,
    updateSearch,
    runSearch,
  }
}

/**
 * Native terminal surface mounted inside `ConversationRightPanel` for `surface.kind === 'terminal'`.
 * Harmonizes with Crux's Right Panel surface, adds a single sleek 36px directory/shell context bar,
 * and follows active conversation switches to the session's real project directory.
 */
export function TerminalRightSurface({
  selected,
  ownsPanelHeader = false,
  conversationKey,
  defaultCwd,
  defaultLabel,
  directoryOptions,
  onOpenLauncher,
  onToggleExpand,
  onHide,
}: {
  readonly selected: boolean
  readonly ownsPanelHeader?: boolean
  readonly conversationKey?: string
  readonly defaultCwd?: string
  readonly defaultLabel?: string
  readonly directoryOptions?: readonly TerminalDirectoryOption[]
  readonly onOpenLauncher?: () => void
  readonly onToggleExpand?: () => void
  readonly onHide?: () => void
}): JSX.Element {
  const {
    tabs,
    activeTab,
    findOpen,
    search,
    setFindOpen,
    updateSearch,
    runSearch,
  } = useTerminalSearchController()
  const dockOpen = useTerminalStore((s) => s.dockOpen)
  const syncConversationDirectory = useTerminalStore((s) => s.syncConversationDirectory)
  const setRightPanelTerminalOpen = useTerminalStore((s) => s.setRightPanelTerminalOpen)
  const lastSyncedScopeRef = useRef<string | null>(null)
  const rightViewportActive = selected && !dockOpen

  useEffect(() => {
    setRightPanelTerminalOpen(selected)
    return () => setRightPanelTerminalOpen(false)
  }, [selected, setRightPanelTerminalOpen])

  const syncScopeKey = `${conversationKey ?? ''}\0${defaultCwd ?? ''}`
  useEffect(() => {
    if (!selected) return
    if (tabs.length > 0 && lastSyncedScopeRef.current === syncScopeKey) return
    lastSyncedScopeRef.current = syncScopeKey
    void syncConversationDirectory({
      cwd: defaultCwd,
      label: defaultLabel,
      preferredSlot: 'right-panel',
    })
  }, [defaultCwd, defaultLabel, selected, syncConversationDirectory, syncScopeKey, tabs.length])

  useEffect(() => {
    if (tabs.length === 0) lastSyncedScopeRef.current = null
  }, [tabs.length])

  return (
    <section
      aria-label="内置终端"
      data-terminal-surface="true"
      className="my-terminal-right-surface"
    >
      {ownsPanelHeader ? (
        <TerminalRightUnifiedHeader
          directoryOptions={directoryOptions}
          onOpenLauncher={onOpenLauncher}
          onToggleExpand={onToggleExpand}
          onHide={onHide}
        />
      ) : (
        <TerminalContextBar directoryOptions={directoryOptions} />
      )}
      {tabs.length > 1 && <TerminalCompactTabStrip />}
      <div className="my-terminal-stage">
        {tabs.map((tab) => (
          <TerminalPaneGroup
            key={tab.id}
            tab={tab}
            visible={rightViewportActive && tab.id === activeTab?.id}
          />
        ))}

        <TerminalFindBar
          open={selected && findOpen}
          query={search.query}
          matchIndex={search.matchIndex}
          matchCount={search.matchCount}
          options={{
            caseSensitive: search.caseSensitive,
            regex: search.regex,
            wholeWord: search.wholeWord,
          }}
          onQueryChange={(nextQuery) => {
            updateSearch({ query: nextQuery })
            runSearch('next', nextQuery)
          }}
          onOptionsChange={(patch) => {
            const merged = { ...search, ...patch }
            updateSearch(patch)
            runSearch('next', merged.query, merged)
          }}
          onNext={() => runSearch('next', search.query)}
          onPrev={() => runSearch('prev', search.query)}
          onClose={() => setFindOpen(false)}
        />

        {selected && <TerminalSelectionQuotePill />}
      </div>
    </section>
  )
}

/**
 * Stage-scoped bottom terminal drawer mounted inside `.conversation-workbench-stage`
 * or `.collab-main` (and utility fallback pages) — NEVER cuts any Left Sidebar.
 */
export function TerminalStageDock({
  scope,
}: {
  readonly scope: TerminalStageScope
}): JSX.Element | null {
  const activeStageScope = useTerminalStore((s) => s.activeStageScope)
  const dockOpen = useTerminalStore((s) => s.dockOpen)
  const dockEverOpened = useTerminalStore((s) => s.dockEverOpened)
  const dockHeight = useTerminalStore((s) => s.dockHeight)
  const maximized = useTerminalStore((s) => s.maximized)
  const resizeBadge = useTerminalStore((s) => s.resizeBadge)
  const setDockHeight = useTerminalStore((s) => s.setDockHeight)
  const setResizeBadge = useTerminalStore((s) => s.setResizeBadge)

  const {
    tabs,
    activeTab,
    findOpen,
    search,
    setFindOpen,
    updateSearch,
    runSearch,
  } = useTerminalSearchController()

  const isOwner = activeStageScope === scope
  const effectiveOpen = isOwner && dockOpen

  const dockRef = useRef<HTMLElement | null>(null)
  const badgeTimerRef = useRef<number | null>(null)
  const presence = usePresence(effectiveOpen, MOTION_EXIT_MS)
  const badgePresence = usePresence(Boolean(resizeBadge), MOTION_EXIT_MS)
  const lastBadgeRef = useRef(resizeBadge)
  if (resizeBadge) lastBadgeRef.current = resizeBadge

  const isVisible = effectiveOpen || presence.mounted

  useEffect(() => () => {
    if (badgeTimerRef.current !== null) window.clearTimeout(badgeTimerRef.current)
  }, [])

  const clampHeight = useCallback((candidate: number): number => {
    const parentHeight = dockRef.current?.parentElement?.getBoundingClientRect().height ?? window.innerHeight
    const maxHeight = Math.max(MIN_BOTTOM_HEIGHT, Math.floor(parentHeight * (window.innerHeight <= 620 ? 0.55 : 0.7)))
    return Math.min(maxHeight, Math.max(MIN_BOTTOM_HEIGHT, Math.round(candidate)))
  }, [])

  const { resizing, bindings } = usePointerResize({
    axis: 'y',
    direction: -1,
    enabled: effectiveOpen && !maximized,
    owner: `stage-bottom:${scope}`,
    getValue: () => {
      const rect = dockRef.current?.getBoundingClientRect()
      return rect ? rect.height : DEFAULT_BOTTOM_HEIGHT
    },
    onChange: (next) => setDockHeight(clampHeight(next)),
    onCancel: (initial) => setDockHeight(clampHeight(initial)),
  })

  useEffect(() => {
    if (resizing) {
      if (badgeTimerRef.current !== null) {
        window.clearTimeout(badgeTimerRef.current)
        badgeTimerRef.current = null
      }
      return
    }
    if (resizeBadge) {
      if (badgeTimerRef.current !== null) window.clearTimeout(badgeTimerRef.current)
      badgeTimerRef.current = window.setTimeout(() => {
        badgeTimerRef.current = null
        setResizeBadge(null)
      }, 420)
    }
  }, [resizing, resizeBadge, setResizeBadge])

  const handleResizerKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (maximized || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    const step = event.shiftKey ? 64 : 16
    const current = dockHeight ?? DEFAULT_BOTTOM_HEIGHT
    if (event.key === 'Enter' || event.key === '0') {
      event.preventDefault()
      setDockHeight(null)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setDockHeight(clampHeight(current + step))
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setDockHeight(clampHeight(current - step))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setDockHeight(clampHeight(window.innerHeight))
    } else if (event.key === 'End') {
      event.preventDefault()
      setDockHeight(MIN_BOTTOM_HEIGHT)
    }
  }

  if (!isOwner || !dockEverOpened || !isVisible) return null

  const dockStyle = dockHeight !== null && !maximized
    ? ({ '--my-terminal-dock-size': `${dockHeight}px` } as CSSProperties)
    : undefined

  return (
    <section
      ref={(node) => {
        dockRef.current = node
        node?.toggleAttribute('inert', !effectiveOpen)
      }}
      aria-hidden={!effectiveOpen || undefined}
      aria-label="内置终端"
      data-terminal-surface="true"
      data-placement="bottom"
      data-maximized={maximized ? 'true' : undefined}
      data-state={presence.state}
      style={dockStyle}
      className={clsx('my-terminal-dock', resizing && 'is-resizing')}
    >
      {!maximized && effectiveOpen && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="拖动调整终端高度，双击恢复默认"
          tabIndex={0}
          data-orientation="horizontal"
          data-resizing={resizing ? 'true' : undefined}
          className="my-terminal-resizer"
          onDoubleClick={() => setDockHeight(null)}
          onKeyDown={handleResizerKeyDown}
          {...bindings}
        />
      )}

      <TerminalStageBottomBar />

      <div className="my-terminal-stage">
        {tabs.map((tab) => (
          <TerminalPaneGroup
            key={tab.id}
            tab={tab}
            visible={effectiveOpen && tab.id === activeTab?.id}
            onDimensions={(cols, rows) => {
              if (resizing) setResizeBadge({ cols, rows })
            }}
          />
        ))}

        <TerminalFindBar
          open={effectiveOpen && findOpen}
          query={search.query}
          matchIndex={search.matchIndex}
          matchCount={search.matchCount}
          options={{
            caseSensitive: search.caseSensitive,
            regex: search.regex,
            wholeWord: search.wholeWord,
          }}
          onQueryChange={(nextQuery) => {
            updateSearch({ query: nextQuery })
            runSearch('next', nextQuery)
          }}
          onOptionsChange={(patch) => {
            const merged = { ...search, ...patch }
            updateSearch(patch)
            runSearch('next', merged.query, merged)
          }}
          onNext={() => runSearch('next', search.query)}
          onPrev={() => runSearch('prev', search.query)}
          onClose={() => setFindOpen(false)}
        />

        {effectiveOpen && <TerminalSelectionQuotePill />}

        {badgePresence.mounted && lastBadgeRef.current && (
          <div
            aria-hidden="true"
            data-state={badgePresence.state}
            className="my-terminal-size-pill my-jump-pill"
          >
            {lastBadgeRef.current.cols}×{lastBadgeRef.current.rows}
          </div>
        )}
      </div>
    </section>
  )
}

/** Backwards-compatible alias for fallback utility pages. */
export function TerminalDockHost(): JSX.Element | null {
  return <TerminalStageDock scope="fallback" />
}
