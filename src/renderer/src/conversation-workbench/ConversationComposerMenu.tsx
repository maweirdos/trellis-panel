import './conversation-composer-menu.css'
import { Autocomplete } from '@base-ui/react/autocomplete'
import { Blocks, FileText, Folder, MessagesSquare, Package, Paperclip, Settings, UserRound, type LucideIcon } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { MOTION_POP_EXIT_MS, prefersReducedMotion, usePresence, type PresenceState } from '@/my/motion'
import type { ConversationDriverSkillSource } from '@shared/conversation/driverCatalog'
import { parseLeadingSlashCommand } from '@shared/conversation/slashCommands'
import { ComposerCommandMenuLayer } from './ComposerCommandMenuLayer'
import { ComposerCommandTooltip } from './ComposerCommandTooltip'
import { resolveSlashMenuCommandIcon } from './SlashCommandChip'
import type { ComposerMenuItem, ComposerTrigger } from './useComposerMenuItems'

type TriggerKind = ComposerTrigger['kind']

export type ComposerMenuHighlightSource = 'keyboard' | 'pointer'

interface ComposerMenuProps {
  readonly open: boolean
  readonly id: string
  readonly anchor: RefObject<HTMLElement | null>
  readonly items: readonly ComposerMenuItem[]
  readonly activeIndex: number
  readonly triggerKind?: TriggerKind
  readonly highlightSource?: ComposerMenuHighlightSource
  readonly highlightSeq?: number
  readonly isLoading?: boolean
  readonly emptyStateText?: string
  readonly onHighlight: (index: number, source: ComposerMenuHighlightSource) => void
  readonly onSelect: (item: ComposerMenuItem) => void
}

interface ComposerMenuListProps {
  readonly open: boolean
  readonly presenceState: PresenceState
  readonly maxHeight: number
  readonly portalRoot: Element
  readonly id: string
  readonly items: readonly ComposerMenuItem[]
  readonly activeIndex: number
  readonly triggerKind?: TriggerKind
  readonly highlightSource?: ComposerMenuHighlightSource
  readonly highlightSeq?: number
  readonly onHighlight: (index: number, source: ComposerMenuHighlightSource) => void
  readonly onSelect: (item: ComposerMenuItem) => void
  readonly children?: ReactNode
}

const LISTBOX_LABEL_BY_TRIGGER: Record<TriggerKind, string> = {
  path: '来源',
  'slash-command': '命令',
  skill: '技能',
}

const EMPTY_STATE_BY_TRIGGER: Record<TriggerKind, string> = {
  path: '没有匹配的来源。',
  'slash-command': '没有匹配的命令。',
  skill: '没有找到技能。输入 / 可浏览可用命令。',
}

type CommandGroupKey = 'artifacts' | 'actions' | 'skills' | 'files' | 'threads' | 'attach'

const GROUP_TITLE: Record<CommandGroupKey, string> = {
  artifacts: '交互产物',
  actions: '对话操作',
  skills: '技能',
  files: '工程文件',
  threads: '引用会话',
  attach: '附件',
}

const TOOLTIP_HOVER_DELAY_MS = 150
const TOOLTIP_WARM_WINDOW_MS = 450
const TOOLTIP_KEY_OPEN_DELAY_MS = 130
const TOOLTIP_KEY_SWAP_DELAY_MS = 90

let lastCommandTooltipClosedAt = 0

function groupKeyOf(item: ComposerMenuItem): CommandGroupKey {
  if (item.type === 'artifacts') return 'artifacts'
  if (item.type === 'model' || item.type === 'side' || item.type === 'collaboration') return 'actions'
  if (item.type === 'skill') return 'skills'
  if (item.type === 'file') return 'files'
  if (item.type === 'thread') return 'threads'
  return 'attach'
}

function iconToneOf(item: ComposerMenuItem): string | undefined {
  if (item.type === 'artifacts') {
    const parsed = parseLeadingSlashCommand(item.commandText)
    return parsed?.icon ?? 'artifacts'
  }
  if (item.type === 'side') return 'side'
  if (item.type === 'skill') return 'skill'
  return undefined
}

function rowNeedsTooltip(rowEl: HTMLElement | null, item: ComposerMenuItem | undefined): boolean {
  if (!rowEl || !item) return false
  const labelEl = rowEl.querySelector<HTMLElement>('.conversation-command-label')
  const descEl = rowEl.querySelector<HTMLElement>('.conversation-command-description')
  const labelTruncated = Boolean(labelEl && labelEl.scrollWidth > labelEl.clientWidth + 1)
  const descTruncated = Boolean(descEl && descEl.scrollWidth > descEl.clientWidth + 1)
  if (labelTruncated || descTruncated) return true
  if (item.type === 'file' && item.path !== item.label) return true
  return false
}

export function composerSuggestionOptionId(listId: string, itemId: string): string {
  return `${listId}-${encodeURIComponent(JSON.stringify(itemId))}`
}

export const ConversationComposerMenu = memo(function ConversationComposerMenu({
  open, id, anchor, items, activeIndex, triggerKind, highlightSource, highlightSeq = 0,
  isLoading, emptyStateText, onHighlight, onSelect,
}: ComposerMenuProps) {
  const presence = usePresence(open, MOTION_POP_EXIT_MS)
  const snapshotRef = useRef<{
    readonly id: string
    readonly anchorEl: HTMLElement | null
    readonly items: readonly ComposerMenuItem[]
    readonly activeIndex: number
    readonly triggerKind?: TriggerKind
    readonly highlightSource?: ComposerMenuHighlightSource
    readonly highlightSeq: number
    readonly isLoading?: boolean
    readonly emptyStateText?: string
  } | null>(null)

  if (open) {
    snapshotRef.current = {
      id,
      anchorEl: anchor.current,
      items,
      activeIndex,
      triggerKind,
      highlightSource,
      highlightSeq,
      isLoading,
      emptyStateText,
    }
  }

  if (!presence.mounted || !snapshotRef.current) return null

  const snapshot = open
    ? {
      id,
      anchorEl: anchor.current,
      items,
      activeIndex,
      triggerKind,
      highlightSource,
      highlightSeq,
      isLoading,
      emptyStateText,
    }
    : snapshotRef.current

  return (
    <ComposerCommandMenuLayer active={open} anchor={snapshot.anchorEl}>
      {({ maxHeight, portalRoot }) => (
        <Autocomplete.Root
          inline
          open
          keepHighlight
          autoHighlight={false}
          mode="none"
          onItemHighlighted={(value) => {
            const index = snapshot.items.findIndex(item => item.id === value)
            if (index >= 0 && index !== snapshot.activeIndex) onHighlight(index, 'pointer')
          }}
        >
          <ComposerMenuList
            open={open}
            presenceState={presence.state}
            maxHeight={maxHeight}
            portalRoot={portalRoot}
            id={snapshot.id}
            items={snapshot.items}
            activeIndex={snapshot.activeIndex}
            triggerKind={snapshot.triggerKind}
            highlightSource={snapshot.highlightSource}
            highlightSeq={snapshot.highlightSeq}
            onHighlight={onHighlight}
            onSelect={onSelect}
          >
            {snapshot.items.length === 0 && (
              <div className="conversation-command-empty" role="status">
                {snapshot.isLoading ? (snapshot.triggerKind === 'path' ? '正在查找工程文件…' : '正在查找技能…')
                  : snapshot.emptyStateText ?? EMPTY_STATE_BY_TRIGGER[snapshot.triggerKind ?? 'slash-command']}
              </div>
            )}
          </ComposerMenuList>
        </Autocomplete.Root>
      )}
    </ComposerCommandMenuLayer>
  )
})

const ComposerMenuList = memo(function ComposerMenuList({
  open, presenceState, maxHeight, portalRoot, id, items, activeIndex, triggerKind,
  highlightSource, highlightSeq = 0, onHighlight, onSelect, children,
}: ComposerMenuListProps) {
  const drawerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLDivElement>(null)

  const [listHeight, setListHeight] = useState<number | null>(null)
  const [heightReady, setHeightReady] = useState(false)
  const [isOverflowing, setIsOverflowing] = useState(false)
  const [pillReady, setPillReady] = useState(false)
  const [pillInstant, setPillInstant] = useState(false)

  const [tooltipOpen, setTooltipOpen] = useState(false)
  const [hoveredPointerIndex, setHoveredPointerIndex] = useState<number | null>(null)

  const prevItemsSigRef = useRef<string>('')
  const pillMountedRef = useRef(false)
  const heightReadyRef = useRef(false)
  const tipTimerRef = useRef<number | null>(null)
  const lastModeRef = useRef<ComposerMenuHighlightSource | null>(null)
  const tooltipOpenRef = useRef(false)
  tooltipOpenRef.current = tooltipOpen

  const activeItem = items[activeIndex]
  const activeItemId = activeItem?.id
  const itemsSignature = useMemo(() => items.map(item => item.id).join('\0'), [items])
  const tooltipId = `${id}-tooltip`

  const clearTipTimer = useCallback(() => {
    if (tipTimerRef.current !== null) {
      window.clearTimeout(tipTimerRef.current)
      tipTimerRef.current = null
    }
  }, [])

  const hideTooltip = useCallback(() => {
    clearTipTimer()
    setTooltipOpen(prev => {
      if (prev) lastCommandTooltipClosedAt = Date.now()
      return false
    })
  }, [clearTipTimer])

  useEffect(() => clearTipTimer, [clearTipTimer])

  // Close tooltip immediately when menu begins closing.
  useEffect(() => {
    if (!open) {
      setHoveredPointerIndex(null)
      hideTooltip()
    }
  }, [open, hideTooltip])

  const sections = useMemo(() => {
    const grouped: Array<{ key: CommandGroupKey; title: string; entries: Array<{ item: ComposerMenuItem; index: number }> }> = []
    items.forEach((item, index) => {
      const key = groupKeyOf(item)
      const last = grouped[grouped.length - 1]
      if (last && last.key === key) {
        last.entries.push({ item, index })
      } else {
        grouped.push({ key, title: GROUP_TITLE[key], entries: [{ item, index }] })
      }
    })
    return grouped
  }, [items])

  const showGroupHeaders = sections.length > 1 || triggerKind === 'slash-command'

  const getOptionEl = useCallback((itemId: string | undefined): HTMLElement | null => {
    if (!itemId) return null
    return innerRef.current?.querySelector<HTMLElement>(
      `[data-composer-item-id="${CSS.escape(itemId)}"]`,
    ) ?? null
  }, [])

  // Keep active row scrolled into view.
  useLayoutEffect(() => {
    if (!open || !activeItemId) return
    const list = listRef.current
    const option = getOptionEl(activeItemId)
    if (!list || !option) return
    const viewport = list.getBoundingClientRect()
    const row = option.getBoundingClientRect()
    if (row.top < viewport.top + 6) list.scrollTop += row.top - viewport.top - 6
    else if (row.bottom > viewport.bottom - 6) list.scrollTop += row.bottom - viewport.bottom + 6
  }, [open, activeItemId, items, getOptionEl])

  // ResizeObserver-driven height morphing and overflow-only scrollbar gating.
  useLayoutEffect(() => {
    if (!open || items.length === 0) {
      heightReadyRef.current = false
      setListHeight(null)
      setHeightReady(false)
      setIsOverflowing(false)
      return
    }
    const inner = innerRef.current
    if (!inner) return
    const reduced = prefersReducedMotion()
    let readyRaf: number | null = null
    const syncHeight = () => {
      const measured = Math.ceil(Math.max(inner.scrollHeight, inner.offsetHeight))
      const limit = Math.max(118, maxHeight - 2)
      const nextOverflowing = measured > limit
      setIsOverflowing(prev => (prev === nextOverflowing ? prev : nextOverflowing))
      if (!nextOverflowing && listRef.current && listRef.current.scrollTop !== 0) {
        listRef.current.scrollTop = 0
      }

      if (reduced) {
        setListHeight(null)
        setHeightReady(false)
        return
      }

      const clamped = Math.max(40, Math.min(measured, limit))
      setListHeight(prev => (prev === clamped ? prev : clamped))
      if (!heightReadyRef.current && readyRaf === null) {
        readyRaf = requestAnimationFrame(() => {
          readyRaf = null
          heightReadyRef.current = true
          setHeightReady(true)
        })
      }
    }
    syncHeight()
    const observer = new ResizeObserver(syncHeight)
    observer.observe(inner)
    return () => {
      observer.disconnect()
      if (readyRaf !== null) cancelAnimationFrame(readyRaf)
    }
  }, [open, items.length, maxHeight])

  // Measured sliding highlight pill (immune to enter scale via offsetTop/offsetHeight).
  useLayoutEffect(() => {
    const pill = pillRef.current
    const inner = innerRef.current
    const option = getOptionEl(activeItemId)
    if (!pill || !inner || !option || items.length === 0) {
      setPillReady(false)
      pillMountedRef.current = false
      prevItemsSigRef.current = itemsSignature
      return
    }

    const listChanged = prevItemsSigRef.current !== itemsSignature
    prevItemsSigRef.current = itemsSignature
    const needsInstant = !pillMountedRef.current || listChanged || prefersReducedMotion()
    pillMountedRef.current = true

    let instantRaf: number | null = null
    if (needsInstant) {
      setPillInstant(true)
    }

    const syncPill = () => {
      const target = getOptionEl(activeItemId)
      if (!target || !pillRef.current) return
      pillRef.current.style.transform = `translate3d(${target.offsetLeft}px, ${target.offsetTop}px, 0)`
      pillRef.current.style.width = `${target.offsetWidth}px`
      pillRef.current.style.height = `${target.offsetHeight}px`
    }

    syncPill()
    setPillReady(true)

    if (needsInstant && !prefersReducedMotion()) {
      instantRaf = requestAnimationFrame(() => {
        instantRaf = null
        setPillInstant(false)
      })
    }

    const observer = new ResizeObserver(syncPill)
    observer.observe(inner)
    observer.observe(option)

    return () => {
      observer.disconnect()
      if (instantRaf !== null) cancelAnimationFrame(instantRaf)
    }
  }, [activeItemId, itemsSignature, items.length, getOptionEl])

  // Reset tooltip when filtered list changes so fast typing never flashes stale bubbles.
  useEffect(() => {
    setHoveredPointerIndex(null)
    hideTooltip()
  }, [itemsSignature, triggerKind, hideTooltip])

  // Keyboard navigation tooltip timing (anti-flicker debounce when stepping with ↑/↓).
  useEffect(() => {
    if (!open || highlightSource !== 'keyboard' || !highlightSeq) return
    lastModeRef.current = 'keyboard'
    setHoveredPointerIndex(null)
    clearTipTimer()

    const optionEl = getOptionEl(activeItemId)
    if (!rowNeedsTooltip(optionEl, activeItem)) {
      hideTooltip()
      return
    }

    if (prefersReducedMotion()) {
      setTooltipOpen(true)
      return
    }

    const delay = tooltipOpenRef.current ? TOOLTIP_KEY_SWAP_DELAY_MS : TOOLTIP_KEY_OPEN_DELAY_MS
    tipTimerRef.current = window.setTimeout(() => {
      tipTimerRef.current = null
      setTooltipOpen(true)
    }, delay)
  }, [open, highlightSource, highlightSeq, activeItemId, activeItem, getOptionEl, clearTipTimer, hideTooltip])

  const handleRowPointerEnter = useCallback((index: number, item: ComposerMenuItem, rowEl: HTMLElement) => {
    lastModeRef.current = 'pointer'
    setHoveredPointerIndex(index)
    if (index !== activeIndex) onHighlight(index, 'pointer')
    clearTipTimer()

    if (!rowNeedsTooltip(rowEl, item)) {
      hideTooltip()
      return
    }

    const warm = tooltipOpenRef.current || Date.now() - lastCommandTooltipClosedAt < TOOLTIP_WARM_WINDOW_MS
    if (warm || prefersReducedMotion()) {
      setTooltipOpen(true)
      return
    }

    tipTimerRef.current = window.setTimeout(() => {
      tipTimerRef.current = null
      setTooltipOpen(true)
    }, TOOLTIP_HOVER_DELAY_MS)
  }, [activeIndex, onHighlight, clearTipTimer, hideTooltip])

  const handleDrawerMouseLeave = useCallback(() => {
    setHoveredPointerIndex(null)
    if (lastModeRef.current === 'pointer') {
      hideTooltip()
    }
  }, [hideTooltip])

  const tooltipTargetIndex = hoveredPointerIndex ?? activeIndex
  const tooltipItem = items[tooltipTargetIndex] ?? null
  const tooltipSourceLabel = tooltipItem?.type === 'skill'
    ? (tooltipItem.sourceLabel ?? (tooltipItem.source ? `${SKILL_SOURCE_LABELS[tooltipItem.source].label}技能` : undefined))
    : undefined

  return (
    <>
      <div
        ref={drawerRef}
        data-composer-banner-surface="floating"
        data-composer-command-drawer="true"
        data-state={presenceState}
        aria-hidden={presenceState === 'closing' || undefined}
        onMouseLeave={handleDrawerMouseLeave}
      >
        {items.length > 0 && (
          <div
            className="conversation-command-list-wrap"
            data-ready={heightReady ? 'true' : undefined}
            style={listHeight !== null ? { height: listHeight } : undefined}
          >
            <Autocomplete.List
              ref={listRef}
              data-slot="command-list"
              data-overflowing={isOverflowing ? 'true' : undefined}
              id={id}
              aria-label={triggerKind ? LISTBOX_LABEL_BY_TRIGGER[triggerKind] : '输入建议'}
              className="my-scrollbar my-fade-scroll"
            >
              <div ref={innerRef} className="conversation-command-list-inner">
                <div
                  ref={pillRef}
                  className="conversation-command-pill"
                  data-ready={pillReady ? 'true' : undefined}
                  data-instant={pillInstant ? 'true' : undefined}
                  aria-hidden="true"
                />
                {sections.map((section, sectionIndex) => (
                  <Autocomplete.Group
                    key={`${section.key}-${sectionIndex}`}
                    data-slot="command-group"
                    className="conversation-command-section"
                  >
                    {showGroupHeaders && (
                      <div className="conversation-command-section-header" aria-hidden="true">
                        {section.title}
                      </div>
                    )}
                    <div className="conversation-command-section-items">
                      {section.entries.map(({ item, index }) => (
                        <ComposerCommandMenuItem
                          key={item.id}
                          optionId={composerSuggestionOptionId(id, item.id)}
                          item={item}
                          triggerKind={triggerKind}
                          isActive={index === activeIndex}
                          describedByTooltipId={tooltipOpen && tooltipItem?.id === item.id ? tooltipId : undefined}
                          onPointerEnter={(rowEl) => handleRowPointerEnter(index, item, rowEl)}
                          onSelect={onSelect}
                        />
                      ))}
                    </div>
                  </Autocomplete.Group>
                ))}
              </div>
            </Autocomplete.List>
          </div>
        )}
        {children}
      </div>
      <ComposerCommandTooltip
        open={open && tooltipOpen}
        tooltipId={tooltipId}
        portalRoot={portalRoot}
        drawerRef={drawerRef}
        listRef={listRef}
        innerRef={innerRef}
        item={tooltipItem}
        sourceLabel={tooltipSourceLabel}
        triggerKind={triggerKind}
      />
    </>
  )
})

function ComposerCommandMenuItem({
  optionId, item, triggerKind, isActive, describedByTooltipId, onPointerEnter, onSelect,
}: {
  readonly optionId: string
  readonly item: ComposerMenuItem
  readonly triggerKind?: TriggerKind
  readonly isActive: boolean
  readonly describedByTooltipId?: string
  readonly onPointerEnter: (rowEl: HTMLElement) => void
  readonly onSelect: (item: ComposerMenuItem) => void
}) {
  const Icon = item.type === 'thread' ? MessagesSquare
    : item.type === 'collaboration' ? resolveSlashMenuCommandIcon('model')
    : item.type === 'attachment' ? Paperclip
    : item.type === 'file' ? (item.kind === 'directory' ? Folder : FileText)
    : resolveSlashMenuCommandIcon(item.type, item.type === 'artifacts' ? item.commandText : undefined)
  const skillSource = item.type === 'skill' ? item.source : undefined
  const skillSourceLabel = item.type === 'skill' ? item.sourceLabel : undefined
  const iconTone = iconToneOf(item)
  const artifactSplitIndex = item.type === 'artifacts' ? item.label.indexOf(' ') : -1
  const isPrefixedSkill = item.type === 'skill' && item.label.startsWith('/skill:')

  return (
    <Autocomplete.Item
      render={<div id={optionId} />}
      value={item.id}
      data-slot="command-item"
      data-composer-item-id={item.id}
      data-icon-tone={iconTone}
      data-active={isActive || undefined}
      aria-selected={isActive}
      aria-describedby={describedByTooltipId}
      onMouseEnter={event => onPointerEnter(event.currentTarget)}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onSelect(item)}
    >
      <span className="conversation-command-icon" aria-hidden="true">
        {Icon && <Icon size={14} strokeWidth={1.75} aria-hidden="true" />}
      </span>
      <span className="conversation-command-item-copy">
        <span className="conversation-command-label">
          {isPrefixedSkill
            ? <><span className="conversation-command-prefix">/skill:</span>{item.label.slice('/skill:'.length)}</>
            : artifactSplitIndex > 0
              ? <>{item.label.slice(0, artifactSplitIndex)}<span className="conversation-command-label-arg">{item.label.slice(artifactSplitIndex + 1)}</span></>
              : item.label}
        </span>
        {item.description && (
          <span className="conversation-command-description">{item.description}</span>
        )}
        {(skillSource || skillSourceLabel) && (
          <SkillSourceBadge
            source={skillSource ?? 'app'}
            customLabel={skillSourceLabel}
            showSkillSuffix={triggerKind === 'skill'}
          />
        )}
      </span>
    </Autocomplete.Item>
  )
}

const SKILL_SOURCE_LABELS: Record<ConversationDriverSkillSource, { icon: LucideIcon; label: string }> = {
  app: { icon: Blocks, label: '应用' },
  repo: { icon: Folder, label: '仓库' },
  personal: { icon: UserRound, label: '个人' },
  system: { icon: Settings, label: '系统' },
  other: { icon: Package, label: '引擎' },
}

function SkillSourceBadge({ source, customLabel, showSkillSuffix }: {
  readonly source: ConversationDriverSkillSource
  readonly customLabel?: string
  readonly showSkillSuffix: boolean
}) {
  const { icon: Icon, label } = SKILL_SOURCE_LABELS[source]
  return (
    <span className="conversation-command-skill-source">
      <Icon size={11} strokeWidth={1.75} aria-hidden="true" />
      <span>{customLabel ?? (showSkillSuffix ? `${label}技能` : label)}</span>
    </span>
  )
}
