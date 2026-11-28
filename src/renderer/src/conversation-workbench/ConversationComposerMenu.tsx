import { Autocomplete } from '@base-ui/react/autocomplete'
import { Blocks, FileText, Folder, MessagesSquare, Package, Paperclip, Settings, UserRound, type LucideIcon } from 'lucide-react'
import { memo, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react'
import type { ConversationDriverSkillSource } from '../../../shared/conversation/driverCatalog'
import { parseLeadingSlashCommand } from '../../../shared/conversation/slashCommands'
import { ComposerCommandMenuLayer } from './ComposerCommandMenuLayer'
import { resolveSlashMenuCommandIcon } from './SlashCommandChip'
import type { ComposerMenuItem, ComposerTrigger } from './useComposerMenuItems'
import './conversation-composer-menu.css'

type TriggerKind = ComposerTrigger['kind']

interface ComposerMenuProps {
  readonly id: string
  readonly anchor: RefObject<HTMLElement | null>
  readonly items: readonly ComposerMenuItem[]
  readonly activeIndex: number
  readonly triggerKind?: TriggerKind
  readonly isLoading?: boolean
  readonly emptyStateText?: string
  readonly onHighlight: (index: number) => void
  readonly onSelect: (item: ComposerMenuItem) => void
}

interface ComposerMenuListProps {
  readonly id: string
  readonly items: readonly ComposerMenuItem[]
  readonly activeIndex: number
  readonly triggerKind?: TriggerKind
  readonly onHighlight: (index: number) => void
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

function groupKeyOf(item: ComposerMenuItem): CommandGroupKey {
  if (item.type === 'artifacts') return 'artifacts'
  if (item.type === 'model' || item.type === 'side') return 'actions'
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

export function composerSuggestionOptionId(listId: string, itemId: string): string {
  return `${listId}-${encodeURIComponent(JSON.stringify(itemId))}`
}

export const ConversationComposerMenu = memo(function ConversationComposerMenu({
  id, anchor, items, activeIndex, triggerKind, isLoading, emptyStateText, onHighlight, onSelect,
}: ComposerMenuProps) {
  return (
    <ComposerCommandMenuLayer anchor={anchor.current}>
      <Autocomplete.Root
        inline
        open
        keepHighlight
        autoHighlight={false}
        mode="none"
        onItemHighlighted={(value) => {
          const index = items.findIndex(item => item.id === value)
          if (index >= 0 && index !== activeIndex) onHighlight(index)
        }}
      >
        <ComposerMenuList
          id={id}
          items={items}
          activeIndex={activeIndex}
          triggerKind={triggerKind}
          onHighlight={onHighlight}
          onSelect={onSelect}
        >
          {items.length === 0 && (
            <div className="conversation-command-empty" role="status">
              {isLoading ? (triggerKind === 'path' ? '正在查找工程文件…' : '正在查找技能…')
                : emptyStateText ?? EMPTY_STATE_BY_TRIGGER[triggerKind ?? 'slash-command']}
            </div>
          )}
        </ComposerMenuList>
      </Autocomplete.Root>
    </ComposerCommandMenuLayer>
  )
})

const ComposerMenuList = memo(function ComposerMenuList({
  id, items, activeIndex, triggerKind, onHighlight, onSelect, children,
}: ComposerMenuListProps) {
  const listRef = useRef<HTMLDivElement>(null)
  const activeItem = items[activeIndex]
  const activeItemId = activeItem?.id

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

  useLayoutEffect(() => {
    if (!activeItemId) return
    const list = listRef.current?.querySelector<HTMLElement>('[data-slot="command-list"]')
    const option = list?.querySelector<HTMLElement>(
      `[data-composer-item-id="${CSS.escape(activeItemId)}"]`,
    )
    if (!list || !option) return
    const viewport = list.getBoundingClientRect()
    const row = option.getBoundingClientRect()
    if (row.top < viewport.top + 8) list.scrollTop += row.top - viewport.top - 8
    else if (row.bottom > viewport.bottom - 8) list.scrollTop += row.bottom - viewport.bottom + 8
  }, [activeItemId, items])

  const activeDescription = activeItem?.description?.trim()

  return (
    <div ref={listRef} data-composer-banner-surface="floating" data-composer-command-drawer="true">
      {items.length > 0 && (
        <Autocomplete.List data-slot="command-list" id={id}
          aria-label={triggerKind ? LISTBOX_LABEL_BY_TRIGGER[triggerKind] : '输入建议'}
          className="my-scrollbar">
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
                    onHighlight={() => onHighlight(index)}
                    onSelect={onSelect}
                  />
                ))}
              </div>
            </Autocomplete.Group>
          ))}
        </Autocomplete.List>
      )}
      {children}
      {items.length > 0 && (
        <div className="conversation-command-footer">
          <div className="conversation-command-footer-preview">
            {activeDescription ? (
              <span className="conversation-command-footer-text">{activeDescription}</span>
            ) : (
              <span className="conversation-command-footer-text">选择一项插入到输入框</span>
            )}
          </div>
          <div className="conversation-command-footer-keys" aria-hidden="true">
            <span className="my-kbd">↑↓</span>
            <span className="my-kbd">↵</span>
            <span className="my-kbd">Esc</span>
          </div>
        </div>
      )}
    </div>
  )
})

function ComposerCommandMenuItem({ optionId, item, triggerKind, isActive, onHighlight, onSelect }: {
  readonly optionId: string
  readonly item: ComposerMenuItem
  readonly triggerKind?: TriggerKind
  readonly isActive: boolean
  readonly onHighlight: () => void
  readonly onSelect: (item: ComposerMenuItem) => void
}) {
  const Icon = item.type === 'thread' ? MessagesSquare
    : item.type === 'attachment' ? Paperclip
    : item.type === 'file' ? (item.kind === 'directory' ? Folder : FileText)
    : resolveSlashMenuCommandIcon(item.type, item.type === 'artifacts' ? item.commandText : undefined)
  const skillSource = item.type === 'skill' ? item.source : undefined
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
      onMouseMove={() => { if (!isActive) onHighlight() }}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onSelect(item)}
    >
      <span className="conversation-command-icon-tile" aria-hidden="true">
        {Icon && <Icon size={14} strokeWidth={1.85} aria-hidden="true" />}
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
        {skillSource && <SkillSourceBadge source={skillSource} showSkillSuffix={triggerKind === 'skill'} />}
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

function SkillSourceBadge({ source, showSkillSuffix }: {
  readonly source: ConversationDriverSkillSource
  readonly showSkillSuffix: boolean
}) {
  const { icon: Icon, label } = SKILL_SOURCE_LABELS[source]
  return <span className="my-chip conversation-command-skill-source">
    <Icon size={11} aria-hidden="true" />
    {showSkillSuffix ? `${label}技能` : label}
  </span>
}
