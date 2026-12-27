import { clsx } from 'clsx'
import {
  Brain,
  Braces,
  Check,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleMinus,
  CircleHelp,
  Code2,
  PauseCircle,
  Copy,
  FileText,
  Globe,
  Layers,
  LoaderCircle,
  Pencil,
  Search,
  SquareTerminal,
  Wrench,
  WrapText,
} from 'lucide-react'
import { createContext, Fragment, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type JSX, type ReactNode, type RefObject } from 'react'
import { ChatCodeText } from '@/components/ChatCodeBlock'
import { Button, ContentClamp, DisclosureGrid, ShimmerText, Tooltip, useFlipList, useRetainedValue } from '@/my/ui'
import { useInteractionActive } from '@/utils/interaction-scope'
import { useCopyFeedback } from '@/utils/use-copy-feedback'
import { readCommandFile, stripShellWrapper, tokenizeSimpleShell } from '@shared/conversation/command-summary'
import { ChatMarkdown } from './ChatMarkdown'
import { ReasoningTranslationAction, ReasoningTranslationError } from './ReasoningTranslationControls'
import { AssistantTimelineRow } from './TimelineMessageRows'
import { formatCompactDuration, formatDuration } from './chatTimestamp'
import { useReasoningTranslation, type ReasoningTranslation } from './reasoning-translation'
import type {
  ConversationTimelineProcessEntry,
  ConversationTimelineReasoningEntry,
  ConversationTimelineRow,
  ConversationTimelineWorkEntry,
} from './useConversationThread'
import { isMarkdownProseOutput, prepareWorkMarkdown, workOutputPresentation, type WorkOutputPresentation } from './workOutputLanguage'

export const WorkSearchQuery = createContext<{ readonly query: string; readonly entryId?: string } | undefined>(undefined)

type RowContent = {
  icon?: ReactNode
  label: ReactNode
  chip?: ReactNode
  chipMono?: boolean
  meta?: ReactNode
  duration?: ReactNode
  wrapLabel?: boolean
}

type LineProps = Omit<ComponentProps<'div'>, 'className' | 'style' | 'children'>

type ToolCategory = 'artifact' | 'command' | 'search' | 'file' | 'edit' | 'tool'
type ActionGlyphKind = ToolCategory | 'thinking'

interface PresentedWorkEntry {
  readonly category: ToolCategory
  readonly label: string
  readonly chip?: string
  readonly rawCommand?: string
  readonly isMono: boolean
  readonly isSearchNoMatch: boolean
  readonly effectiveState: ConversationTimelineWorkEntry['state']
}

function useStickySentinel(open: boolean): {
  readonly sentinelRef: RefObject<HTMLDivElement>
  readonly stuck: boolean
} {
  const sentinelRef = useRef<HTMLDivElement>(null)
  const [stuck, setStuck] = useState(false)

  useEffect(() => {
    if (!open) {
      setStuck(false)
      return
    }
    const sentinel = sentinelRef.current
    if (!sentinel || typeof IntersectionObserver === 'undefined') return
    const scrollRoot = sentinel.closest<HTMLElement>('.conversation-timeline')
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (!entry) return
        const rootTop = entry.rootBounds?.top ?? 0
        setStuck(!entry.isIntersecting && entry.boundingClientRect.top <= rootTop + 1)
      },
      { root: scrollRoot, threshold: 0 },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [open])

  return { sentinelRef, stuck }
}

function useStickyHeaderState(open: boolean): {
  readonly containerRef: RefObject<HTMLDivElement>
  readonly headerRef: RefObject<HTMLDivElement>
  readonly sentinelRef: RefObject<HTMLDivElement>
  readonly stuck: boolean
} {
  const containerRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const { sentinelRef, stuck } = useStickySentinel(open)

  useLayoutEffect(() => {
    const container = containerRef.current
    const header = headerRef.current
    if (!open || !container || !header) return
    const sync = (): void => {
      const height = Math.floor(header.getBoundingClientRect().height)
      if (height > 0) container.style.setProperty('--conversation-work-sticky-top', `${height}px`)
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(header)
    return () => observer.disconnect()
  }, [open])

  return { containerRef, headerRef, sentinelRef, stuck }
}

function shortenPathLabel(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, '').replace(/^[./\\]+/, '')
  const parts = cleaned.split(/[\\/]/).filter(part => part && part !== '.' && part !== '..')
  if (parts.length <= 2) return parts.join('/') || cleaned
  return parts.slice(-2).join('/')
}

function extractMultiFileReadSummary(command: string): { readonly label: string; readonly chip: string } | undefined {
  const primary = command.split(/[;\r\n]|&&/)[0]?.trim() ?? ''
  if (!/^(?:cat|get-content|gc|bat|head|tail)\s/i.test(primary) || primary.includes('$(')) return undefined
  const source = primary.split('|')[0]?.trim() ?? ''
  const tokens = tokenizeSimpleShell(source)
  if (tokens.length < 2) return undefined
  const flagsWithArg = new Set(['-encoding', '-totalcount', '-readcount', '-tail', '-first', '-last', '-filter', '-include', '-exclude', '-delimiter', '-n', '-c', '-l', '-r'])
  const files: string[] = []
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (flagsWithArg.has(token.toLowerCase())) {
      index += 1
      continue
    }
    if (token.startsWith('-')) continue
    for (const part of token.split(',')) {
      const trimmed = part.trim()
      if (!trimmed || /[*?]/.test(trimmed)) continue
      files.push(trimmed)
    }
  }
  if (files.length === 0) return undefined
  const first = shortenPathLabel(files[0]!)
  const chip = files.length === 1 ? first : `${first} 等 ${files.length} 个文件`
  return { label: '读取文件', chip }
}

function extractSearchSummary(command: string): { pattern?: string; scope?: string } {
  const tokens = tokenizeSimpleShell(command)
  if (tokens.length === 0) return {}
  const positional: string[] = []
  let skipNext = false
  const flagsWithArg = new Set(['-g', '--glob', '-t', '--type', '-A', '-B', '-C', '-m', '--max-count', '-e', '-f', '-Pattern', '-Path'])
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    if (tok === '|' || tok === '&&' || tok === ';') break
    if (skipNext) {
      skipNext = false
      continue
    }
    if (tok === '-e' || tok === '-Pattern') {
      const next = tokens[i + 1]
      if (next) {
        positional.unshift(next)
        i += 1
      }
      continue
    }
    if (flagsWithArg.has(tok)) {
      skipNext = true
      continue
    }
    if (tok.startsWith('-')) continue
    positional.push(tok)
  }
  const pattern = positional[0]
  const rawScope = positional[1]
  const scope = rawScope
    ? rawScope.replace(/^[./\\]+/, '').split(/[\\/]/).filter(Boolean).slice(-2).join('/')
    : undefined
  return { pattern, scope }
}

function presentWorkEntry(entry: ConversationTimelineWorkEntry): PresentedWorkEntry {
  const baseCat = classifyWorkEntry(entry)
  const cleanDetail = baseCat === 'command' ? stripShellWrapper(entry.detail) : entry.detail?.trim()
  if (baseCat === 'command' && cleanDetail) {
    const firstToken = cleanDetail.split(/\s+/)[0]?.toLowerCase() ?? ''
    if (/^(?:rg|ripgrep|grep|egrep|fgrep|git-grep|select-string)$/.test(firstToken)) {
      const { pattern, scope } = extractSearchSummary(cleanDetail)
      const chip = pattern
        ? (scope ? `${pattern} · ${scope}` : pattern)
        : cleanDetail
      return {
        category: 'search',
        label: '搜索代码',
        chip,
        rawCommand: cleanDetail,
        isMono: true,
        isSearchNoMatch: Boolean(entry.noMatch),
        effectiveState: entry.state,
      }
    }
    const targetFile = readCommandFile(cleanDetail)
    if (targetFile) {
      return {
        category: 'file',
        label: '读取文件',
        chip: targetFile.split(/[\\/]/).filter(part => part && part !== '.' && part !== '..').slice(-3).join('/') || targetFile,
        rawCommand: cleanDetail,
        isMono: true,
        isSearchNoMatch: false,
        effectiveState: entry.state,
      }
    }
    const multiRead = extractMultiFileReadSummary(cleanDetail)
    if (multiRead) {
      return {
        category: 'file',
        label: multiRead.label,
        chip: multiRead.chip,
        rawCommand: cleanDetail,
        isMono: false,
        isSearchNoMatch: false,
        effectiveState: entry.state,
      }
    }
  }
  return {
    category: baseCat,
    label: entry.text,
    chip: cleanDetail,
    rawCommand: baseCat === 'command' ? cleanDetail : undefined,
    isMono: Boolean(cleanDetail && (entry.mono || baseCat === 'command')),
    isSearchNoMatch: false,
    effectiveState: entry.state,
  }
}

function classifyWorkEntry(entry: Pick<ConversationTimelineWorkEntry, 'toolName' | 'text'>): ToolCategory {
  const source = `${entry.toolName ?? ''} ${entry.text}`.toLowerCase()
  if (/\bartifact\b|artifactdata|artifactcomments|产物/.test(source)) return 'artifact'
  if (/运行命令|\b(?:exec|shell|bash|command|terminal|pwsh|powershell|run_command)\b/.test(source)) return 'command'
  if (/web_search|搜索网页|搜索代码|搜索文件|\b(?:search|grep|find|web|fetch)\b/.test(source)) return 'search'
  if (/修改文件|写入|\b(?:write|edit|patch|diff)\b/.test(source)) return 'edit'
  if (/查看图片|读取|\b(?:read|file|image)\b/.test(source)) return 'file'
  return 'tool'
}

function categoryIcon(category: ToolCategory): JSX.Element {
  if (category === 'artifact') return <Layers size={13} aria-hidden="true" />
  if (category === 'command') return <SquareTerminal size={13} aria-hidden="true" />
  if (category === 'search') return <Search size={13} aria-hidden="true" />
  if (category === 'edit') return <Pencil size={13} aria-hidden="true" />
  if (category === 'file') return <FileText size={13} aria-hidden="true" />
  return <Wrench size={13} aria-hidden="true" />
}

function actionGlyphIcon(glyph: ActionGlyphKind): JSX.Element {
  if (glyph === 'thinking') return <Brain size={13} aria-hidden="true" />
  return categoryIcon(glyph)
}

function WorkIconCluster({
  glyphs,
  running,
  completed,
}: {
  readonly glyphs: readonly ActionGlyphKind[]
  readonly running: boolean
  readonly completed: boolean
}): JSX.Element {
  return (
    <span className="conversation-work-icon-cluster" aria-hidden="true">
      {running || completed ? (
        <span className="conversation-work-summary-icon">
          {completed
            ? <Check size={13} className="my-check-draw text-my-success-text" />
            : <LoaderCircle size={13} className="conversation-work-spinner animate-spin motion-reduce:animate-none" />}
        </span>
      ) : (
        glyphs.map(glyph => (
          <span key={glyph} className="conversation-work-summary-icon" data-glyph={glyph}>
            {actionGlyphIcon(glyph)}
          </span>
        ))
      )}
    </span>
  )
}

function workEntryIcon(
  entry: ConversationTimelineWorkEntry,
  override?: { readonly category?: ToolCategory; readonly state?: ConversationTimelineWorkEntry['state'] },
): JSX.Element {
  const effectiveState = override?.state ?? entry.state
  if (effectiveState === 'running') {
    return <LoaderCircle size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
  }
  if (effectiveState === 'failed') return <CircleAlert size={13} aria-hidden="true" />
  if (effectiveState === 'unknown') return <CircleHelp size={13} aria-hidden="true" />
  if (effectiveState === 'waiting' || effectiveState === 'stopping') return <PauseCircle size={13} aria-hidden="true" />
  if (effectiveState === 'cancelled') return <CircleMinus size={13} aria-hidden="true" />
  if (entry.toolName === 'web_search') return <Globe size={13} aria-hidden="true" />
  return categoryIcon(override?.category ?? classifyWorkEntry(entry))
}

const CATEGORY_IMPORTANCE: Record<ToolCategory, number> = {
  edit: 0,
  command: 1,
  artifact: 2,
  search: 3,
  file: 4,
  tool: 5,
}

const CATEGORY_FLOW_ORDER: Record<ToolCategory, number> = {
  search: 0,
  file: 1,
  edit: 2,
  command: 3,
  artifact: 4,
  tool: 5,
}

function formatCategoryClause(category: ToolCategory, count: number, allWebSearch = false): string {
  switch (category) {
    case 'edit':
      return `编辑了 ${count} 个文件`
    case 'command':
      return `运行了 ${count} 条命令`
    case 'artifact':
      return `执行了 ${count} 项产物操作`
    case 'search':
      return allWebSearch ? `搜索了 ${count} 次网页` : `搜索了 ${count} 次`
    case 'file':
      return `读取了 ${count} 个文件`
    case 'tool':
      return `使用了 ${count} 个工具`
  }
}

function formatCategoryVerb(category: ToolCategory, completedAspect: boolean, allWebSearch = false): string {
  switch (category) {
    case 'search':
      if (allWebSearch) return completedAspect ? '搜索了网页' : '搜索网页'
      return completedAspect ? '搜索了代码' : '搜索代码'
    case 'file':
      return completedAspect ? '读取了文件' : '读取文件'
    case 'edit':
      return completedAspect ? '编辑了文件' : '编辑文件'
    case 'command':
      return completedAspect ? '运行了命令' : '运行命令'
    case 'artifact':
      return completedAspect ? '处理了产物' : '处理产物'
    case 'tool':
      return completedAspect ? '调用了工具' : '调用工具'
  }
}

function formatCompoundCategorySummary(categories: readonly ToolCategory[], allWebSearch: boolean): string {
  const top = [...categories]
    .sort((a, b) => CATEGORY_IMPORTANCE[a] - CATEGORY_IMPORTANCE[b])
    .slice(0, 3)
    .sort((a, b) => CATEGORY_FLOW_ORDER[a] - CATEGORY_FLOW_ORDER[b])
  return top
    .map((cat, index) => formatCategoryVerb(cat, index === top.length - 1, allWebSearch))
    .join('、')
}

function summarizeWorkEntries(entries: readonly ConversationTimelineWorkEntry[]): {
  readonly summary: string
  readonly category: ToolCategory
  readonly categories: readonly ToolCategory[]
  readonly isCompound: boolean
  readonly stepCount: number
  readonly hasFailure: boolean
  readonly failureCount: number
  readonly singleHint?: string
} {
  const counts = new Map<ToolCategory, number>()
  let failureCount = 0
  let searchCount = 0
  let webSearchCount = 0
  let singleHint: string | undefined
  for (const entry of entries) {
    const presented = presentWorkEntry(entry)
    if (presented.effectiveState === 'failed') failureCount += 1
    if (presented.category === 'search') {
      searchCount += 1
      if (entry.toolName === 'web_search') webSearchCount += 1
    }
    counts.set(presented.category, (counts.get(presented.category) ?? 0) + 1)
    if (entries.length === 1) {
      singleHint = presented.chip || (presented.category === 'tool' ? presented.label : undefined)
    }
  }
  const ordered = [...counts.entries()].sort(
    ([catA], [catB]) => CATEGORY_IMPORTANCE[catA] - CATEGORY_IMPORTANCE[catB],
  )
  const categories = ordered.map(([cat]) => cat)
  const allWebSearch = searchCount > 0 && webSearchCount === searchCount
  const primaryCategory: ToolCategory = categories[0] ?? 'tool'
  const isCompound = categories.length > 1
  const summary = isCompound
    ? formatCompoundCategorySummary(categories, allWebSearch)
    : formatCategoryClause(primaryCategory, entries.length, allWebSearch)
  return {
    summary,
    category: primaryCategory,
    categories,
    isCompound,
    stepCount: entries.length,
    hasFailure: failureCount > 0,
    failureCount,
    singleHint,
  }
}

const HEADLINE_MAX_CHARS = 240

/** 思考正文的第一行，去掉行内标记后作为单行摘要；没有正文时为空。 */
function extractReasoningHeadline(text: string): string {
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  return firstLine
    .replace(/^(?:#{1,6}|[-*>])\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .slice(0, HEADLINE_MAX_CHARS)
    .trim()
}

const STATE_LABELS: Record<ConversationTimelineWorkEntry['state'], string> = {
  running: '进行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  unknown: '结果未知',
  waiting: '等待中',
  stopping: '正在停止',
}

type WorkActivity =
  | { readonly state: 'running'; readonly id: string; readonly label: string }
  | { readonly state: 'thinking' | 'waiting' | 'stopping'; readonly label: string }

/** 组标题与回底胶囊共用同一份动作摘要，流式正文不参与阶段切换。 */
export function currentWorkActivity(entries: readonly ConversationTimelineProcessEntry[]): WorkActivity | undefined {
  let thinking = false
  let paused: WorkActivity | undefined
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry.kind === 'reasoning') {
      thinking ||= entry.streaming
    } else if (entry.state === 'running') {
      return { state: entry.state, id: entry.id, label: `正在${presentWorkEntry(entry).label}` }
    } else if (entry.state === 'waiting' || entry.state === 'stopping') {
      paused ??= { state: entry.state, label: STATE_LABELS[entry.state] }
    }
  }
  return thinking ? { state: 'thinking', label: '正在思考' } : paused
}

type StepEntry = Extract<ConversationTimelineRow, { kind: 'work-fold' }>['entries'][number]

interface CompactStep<Entry extends StepEntry> {
  readonly id: string
  readonly entry: Entry
  readonly count: number
}

function isRepeatedStep(prev: StepEntry, entry: StepEntry): boolean {
  if (prev.kind !== 'work' || entry.kind !== 'work') return false
  return !entry.detail &&
    !prev.detail &&
    !entry.output &&
    !prev.output &&
    !entry.outputOmitted &&
    !prev.outputOmitted &&
    entry.exitCode === undefined &&
    prev.exitCode === undefined &&
    entry.state !== 'running' &&
    prev.state === entry.state &&
    prev.text === entry.text
}

function compactSteps<Entry extends StepEntry>(entries: readonly Entry[], highlightedId?: string): readonly CompactStep<Entry>[] {
  const result: CompactStep<Entry>[] = []
  for (const entry of entries) {
    const prev = result.at(-1)
    if (prev && entry.id !== highlightedId && isRepeatedStep(prev.entry, entry)) {
      result[result.length - 1] = { ...prev, count: prev.count + 1 }
    } else {
      result.push({ id: entry.id, entry, count: 1 })
    }
  }
  return result
}

/** 进行中步骤的真实已用时间；页面隐藏时停表。 */
function LiveDuration({ startedAtMs }: { readonly startedAtMs: number }): JSX.Element | null {
  const active = useInteractionActive()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [active])
  const seconds = Math.floor((now - startedAtMs) / 1_000)
  if (seconds < 1) return null
  return <span className="conversation-work-duration tabular-nums">{formatCompactDuration(seconds * 1_000)}</span>
}

function WorkLogLine({ icon, label, chip, chipMono, meta, duration, wrapLabel }: RowContent) {
  return (
    <div className="conversation-work-line">
      <div className={clsx('conversation-work-label', wrapLabel && 'conversation-work-label-wrap')}>
        {icon ? (
          <span className="conversation-work-icon">
            <span>{icon}</span>
          </span>
        ) : null}
        <span className="conversation-work-text">{label}</span>
        {chip ? (
          <span
            className={clsx('conversation-work-arg-chip', chipMono && 'conversation-work-arg-chip-mono')}
            title={typeof chip === 'string' ? chip : undefined}
          >
            {chip}
          </span>
        ) : null}
        {(meta || duration) ? (
          <span className="conversation-work-row-right">
            {meta ? <span className="conversation-work-meta">{meta}</span> : null}
            {duration ? <span className="conversation-work-duration tabular-nums">{duration}</span> : null}
          </span>
        ) : null}
      </div>
    </div>
  )
}

export function WorkLogRow({ icon, label, chip, chipMono, meta, duration, wrapLabel = false, ...rowProps }: RowContent & LineProps) {
  return (
    <div {...rowProps} className="conversation-work-row">
      <WorkLogLine icon={icon} label={label} chip={chip} chipMono={chipMono} meta={meta} duration={duration} wrapLabel={wrapLabel} />
    </div>
  )
}

const RG_OUTPUT_LINE = /^((?:[A-Za-z]:)?[^\r\n:]{1,260}):(\d+):(.*)$/

function SearchOutput({ output }: { output: string }): ReactNode {
  if (output.length > 32_000) return output
  const lines = output.split(/(\r?\n)/)
  const hasMatches = lines.slice(0, 12).some((line) => RG_OUTPUT_LINE.test(line))
  if (!hasMatches) return output
  return lines.map((line, idx) => {
    const match = RG_OUTPUT_LINE.exec(line)
    if (!match) return line
    const [, filePath, lineNo, code] = match
    return (
      <span key={idx}>
        <span className="conversation-work-term-file">{filePath}</span>
        <span className="conversation-work-term-lineno">:{lineNo}:</span>
        {code}
      </span>
    )
  })
}

function CommandDetails({
  command,
  name,
  query,
  leading,
}: {
  readonly command: string
  readonly name: string
  readonly query?: string
  readonly leading?: ReactNode
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const [dismissed, setDismissed] = useState<string>()
  const trigger = useRef<HTMLButtonElement>(null)
  const detailsId = useId()
  const match = Boolean(query && command.toLowerCase().includes(query))
  const open = match ? dismissed !== query : expanded
  const toggle = (): void => {
    if (match) setDismissed(open ? query : undefined)
    else setExpanded(!open)
  }
  return (
    <div className="conversation-work-command-details" data-inline-leading={leading ? 'true' : undefined} onKeyDown={event => {
      if (event.key !== 'Escape' || !open || event.defaultPrevented || event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      toggle()
      trigger.current?.focus({ preventScroll: true })
    }}>
      <div className="conversation-work-command-footer">
        {leading && <div className="conversation-work-command-leading">{leading}</div>}
        <div className="conversation-work-command-controls">
          <button ref={trigger} type="button" className="my-control my-control-sm my-button-ghost conversation-work-command-toggle"
            data-transcript-disclosure aria-expanded={open} aria-controls={open ? detailsId : undefined}
            aria-label={`${open ? '收起命令' : '查看完整命令'} ${name}`} onClick={toggle}>
            <SquareTerminal size={13} aria-hidden="true" />
            <span>{name}</span>
            <ChevronRight size={12} className="conversation-work-cmd-chevron" data-open={open || undefined} aria-hidden="true" />
          </button>
          <CopyCommandText text={command} target="command" />
        </div>
      </div>
      <DisclosureGrid open={open} animated={!query}>
        <pre id={detailsId} className="conversation-work-terminal-cmd my-scrollbar" tabIndex={0}>{command}</pre>
      </DisclosureGrid>
    </div>
  )
}

function OutputActions({
  output,
  presentation,
  proseMode,
  canToggleProse,
  onToggleProse,
  wrapped,
  onToggleWrap,
  rawMatch,
}: {
  readonly output: string
  readonly presentation?: WorkOutputPresentation
  readonly proseMode: boolean
  readonly canToggleProse: boolean
  readonly onToggleProse: () => void
  readonly wrapped: boolean
  readonly onToggleWrap: () => void
  readonly rawMatch: boolean
}): JSX.Element {
  const formatted = presentation?.formatted
  const wrapLabel = formatted ? (wrapped ? '显示原文' : '格式化 JSON') : (wrapped ? '关闭自动换行' : '自动换行')
  const FormatIcon = formatted ? Braces : WrapText
  const proseLabel = proseMode ? '查看原文' : '文档排版'
  const ProseIcon = proseMode ? Code2 : FileText
  const target = formatted ? 'json' : presentation ? 'code' : 'output'
  return (
    <div className="conversation-work-terminal-actions" role="group" aria-label="输出操作">
      {canToggleProse && !rawMatch && (
        <Tooltip label={proseLabel}>
          <button type="button" className="my-icon-control" aria-label={proseLabel} aria-pressed={!proseMode} onClick={onToggleProse}>
            <ProseIcon size={14} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
      {!proseMode && presentation && !rawMatch && (
        <Tooltip label={wrapLabel}>
          <button type="button" className="my-icon-control" aria-label={wrapLabel} aria-pressed={wrapped} onClick={onToggleWrap}>
            <FormatIcon size={14} aria-hidden="true" />
          </button>
        </Tooltip>
      )}
      <CopyCommandText text={output} target={target} />
    </div>
  )
}

function WorkCommandTaskRow({
  entry,
  presented,
  chipText,
  revealOutput,
  externalOpen,
  onExternalOpenChange,
  standalone = false,
  disclosureMode,
  leadingIdentity,
}: {
  readonly entry: ConversationTimelineWorkEntry
  readonly presented: PresentedWorkEntry
  readonly chipText?: string
  readonly revealOutput: boolean
  readonly externalOpen?: boolean
  readonly onExternalOpenChange?: (open: boolean) => void
  readonly standalone?: boolean
  readonly disclosureMode?: 'flow' | 'reveal'
  readonly leadingIdentity?: ReactNode
}): JSX.Element {
  const search = useContext(WorkSearchQuery)
  const query = !search?.entryId || search.entryId === entry.id ? search?.query : undefined
  const [manual, setManual] = useState<{ query?: string; open: boolean }>()
  const [wrapped, setWrapped] = useState(true)
  const [preferRawProse, setPreferRawProse] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const outputId = useId()
  const output = entry.output ?? ''
  const trimmedOutput = output.trimEnd()
  const hasOutput = trimmedOutput.length > 0
  const isControlled = externalOpen !== undefined
  const open = isControlled
    ? externalOpen
    : manual && manual.query === query ? manual.open
      : query ? trimmedOutput.toLowerCase().includes(query) || Boolean(entry.detail?.toLowerCase().includes(query))
        : revealOutput && hasOutput
  const setOpenState = (next: boolean): void => {
    if (onExternalOpenChange) onExternalOpenChange(next)
    if (!isControlled) setManual({ query, open: next })
  }
  const { sentinelRef: stickySentinelRef, stuck: headingStuck } = useStickySentinel(open)

  const singleFilePath = presented.category === 'file' && presented.isMono ? chipText : undefined
  const proseEligible = useMemo(() => {
    if (!open || entry.state !== 'done' || entry.outputOmitted || entry.exitCode || !hasOutput) return false
    if (presented.category === 'search') return false
    return isMarkdownProseOutput(output, singleFilePath)
  }, [open, entry.state, entry.outputOmitted, entry.exitCode, hasOutput, output, presented.category, singleFilePath])

  const presentation = useMemo(() => {
    if (!open || entry.state !== 'done' || entry.outputOmitted || entry.exitCode || !hasOutput) return undefined
    if (presented.category !== 'file' && presented.category !== 'command' && presented.category !== 'tool' && presented.category !== 'artifact') return undefined
    return workOutputPresentation(output, singleFilePath)
  }, [open, entry.state, entry.outputOmitted, entry.exitCode, hasOutput, output, presented.category, singleFilePath])

  const lastPresentation = useRetainedValue(presentation)
  const displayed = open ? presentation : lastPresentation
  const formatted = displayed?.formatted
  const rawMatch = Boolean(formatted && query && output.toLowerCase().includes(query) && !formatted.toLowerCase().includes(query))
  const proseRawMatch = Boolean(proseEligible && query && /[`*#[\]()]/.test(query))
  const activeRenderAsProse = proseEligible && !preferRawProse && !proseRawMatch
  const preparedMarkdownLive = useMemo(
    () => (activeRenderAsProse ? prepareWorkMarkdown(trimmedOutput) : undefined),
    [activeRenderAsProse, trimmedOutput],
  )
  const lastPreparedMarkdown = useRetainedValue(preparedMarkdownLive)
  const renderAsProse = open ? activeRenderAsProse : Boolean(lastPreparedMarkdown && !preferRawProse && !proseRawMatch)
  const preparedMarkdown = renderAsProse ? (preparedMarkdownLive ?? lastPreparedMarkdown) : undefined
  const code = wrapped && formatted && !rawMatch ? formatted : output

  const badgeTone: 'neutral' | 'muted' = presented.isSearchNoMatch ? 'muted' : 'neutral'

  const durationText = entry.durationMs ? formatCompactDuration(entry.durationMs) : ''

  const isRunning = presented.effectiveState === 'running'
  const statusBadge = presented.isSearchNoMatch
    ? '无匹配'
    : entry.state !== 'done' && entry.state !== 'failed'
      ? (isRunning ? undefined : STATE_LABELS[entry.state])
      : entry.outputOmitted ? '输出已省略'
        : entry.state === 'done' && hasOutput && !renderAsProse && !durationText ? `${trimmedOutput.split(/\r?\n/).length} 行`
          : undefined
  const showExpandedExitCode = !presented.isSearchNoMatch && entry.exitCode !== undefined && entry.exitCode !== 0
  const command = entry.detail
  const showCommand = presented.category === 'command' && Boolean(chipText) && !standalone
  const inlineCommand = Boolean(showCommand && command && command === chipText && command.length <= 80 && !command.includes('\n'))
  const canExpand = hasOutput || Boolean(command || entry.outputOmitted)
  const commandName = hasOutput && entry.state === 'done' && !entry.outputOmitted && command && !inlineCommand
    ? (presented.rawCommand ?? stripShellWrapper(command))?.split(/\s+/, 1)[0] || '查看命令'
    : undefined
  const fileName = open && presented.category === 'file' && presented.isMono && !(query && chipText?.toLowerCase().includes(query))
    ? chipText?.split('/').at(-1) : undefined
  const extension = fileName?.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? ''
  const displayLabel = standalone && isRunning ? `正在${presented.label}` : presented.label

  const collapseCard = (): void => {
    setOpenState(false)
    trigger.current?.focus({ preventScroll: true })
  }

  const collapseButton = hasOutput ? (
    <button type="button" className="conversation-work-collapse-btn" onClick={collapseCard}>
      <ChevronUp size={12} aria-hidden="true" />
      <span>收起</span>
    </button>
  ) : null

  return (
    <div
      className="conversation-work-cmd-card"
      data-state={presented.effectiveState}
      data-open={open ? 'true' : undefined}
      data-prose={renderAsProse ? 'true' : undefined}
      data-standalone={standalone ? 'true' : undefined}
      data-find-entry={search?.entryId === entry.id || undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        collapseCard()
      }}
    >
      <div ref={stickySentinelRef} className="conversation-work-cmd-sticky-sentinel" aria-hidden="true" />
      <div className="conversation-work-cmd-heading" data-stuck={headingStuck ? 'true' : undefined}>
        <button
          ref={trigger}
          type="button"
          className={clsx(
            'conversation-work-cmd-trigger',
            standalone && isRunning && 'my-work-running-sweep',
          )}
          data-transcript-disclosure
          aria-expanded={canExpand ? open : undefined}
          aria-controls={open ? outputId : undefined}
          disabled={!canExpand}
          onClick={() => setOpenState(!open)}
        >
          <span className="conversation-work-cmd-summary">
            {leadingIdentity && (
              <span className="conversation-work-leading-identity">{leadingIdentity}</span>
            )}
            <span className="conversation-work-icon" data-state={presented.effectiveState}>
              <span>{workEntryIcon(entry, { category: presented.category, state: presented.effectiveState })}</span>
            </span>
            <span className={showCommand || fileName ? 'sr-only' : clsx('conversation-work-text', standalone && isRunning && 'conversation-live-label')}>
              {displayLabel}
            </span>
            {chipText && <span
              className={showCommand ? 'conversation-work-cmd-name'
                : clsx('conversation-work-arg-chip', presented.isMono && 'conversation-work-arg-chip-mono')}
              data-full={inlineCommand && open ? 'true' : undefined}
              title={presented.rawCommand ?? chipText}
            >
              {fileName ? <>
                <span>{chipText.slice(0, -fileName.length)}</span>
                <strong><span>{fileName.slice(0, fileName.length - extension.length)}</span>{extension}</strong>
              </> : chipText}
            </span>}
            {presented.effectiveState === 'failed' && (
              <span className="sr-only">
                {showExpandedExitCode ? `，退出码 ${entry.exitCode}` : '，执行失败'}
              </span>
            )}
            <span className="conversation-work-cmd-right">
              {!renderAsProse && presentation && <span className="conversation-work-cmd-language">{presentation.name}</span>}
              {statusBadge && !presentation?.formatted && <span className="conversation-work-cmd-badge" data-tone={badgeTone}
                data-count={entry.state === 'done' && hasOutput && !entry.outputOmitted || undefined}>
                {statusBadge}
              </span>}
              {statusBadge && !presentation?.formatted && durationText && (
                <span className="conversation-work-dot" aria-hidden="true">·</span>
              )}
              {durationText && <span className="conversation-work-duration tabular-nums">{durationText}</span>}
              {isRunning && <span className="sr-only">{STATE_LABELS.running}</span>}
              {isRunning && entry.startedAtMs !== undefined && <LiveDuration startedAtMs={entry.startedAtMs} />}
            </span>
          </span>
          {canExpand && (
            <ChevronRight size={12} className="conversation-work-cmd-chevron" data-open={open || undefined} aria-hidden="true" />
          )}
        </button>
        {open && (hasOutput || inlineCommand) && (
          <div className="conversation-work-cmd-tools">
            {inlineCommand && command && <CopyCommandText text={command} target="command" />}
            {hasOutput && (
              <OutputActions
                output={output}
                presentation={displayed}
                proseMode={renderAsProse}
                canToggleProse={proseEligible || Boolean(lastPreparedMarkdown)}
                onToggleProse={() => setPreferRawProse(value => !value)}
                wrapped={wrapped}
                onToggleWrap={() => setWrapped(value => !value)}
                rawMatch={rawMatch || proseRawMatch}
              />
            )}
          </div>
        )}
      </div>
      {canExpand && <DisclosureGrid mode={disclosureMode ?? (standalone ? 'reveal' : 'flow')} open={open} animated={!search && trimmedOutput.length < 32000}>
        <section id={outputId} className="conversation-work-terminal" data-prose={renderAsProse ? 'true' : undefined}>
          {command && !inlineCommand && !commandName && <div className="conversation-work-terminal-bar">
            <pre className="conversation-work-terminal-cmd my-scrollbar" tabIndex={0}>{command}</pre>
            <CopyCommandText text={command} target="command" />
          </div>}
          {hasOutput && (
            <ContentClamp key={entry.id} forceExpanded={Boolean(query)} surface="panel">
              {renderAsProse && preparedMarkdown ? (
                <div className="conversation-message-body conversation-work-prose">
                  {preparedMarkdown.meta.length > 0 && (
                    <div className="conversation-work-frontmatter">
                      {preparedMarkdown.meta.map(([key, value]) => (
                        key === 'name' ? (
                          <span key={key} className="conversation-work-frontmatter-tag">{value}</span>
                        ) : (
                          <span key={key} className="conversation-work-frontmatter-desc">{value}</span>
                        )
                      ))}
                    </div>
                  )}
                  <ChatMarkdown text={preparedMarkdown.body} />
                </div>
              ) : (
                <pre className="conversation-work-terminal-body my-scrollbar" tabIndex={0}
                  data-language={displayed?.id} data-wrap={wrapped}
                  aria-label={displayed ? `${displayed.name} 命令输出` : '命令输出'}>
                  {displayed ? <ChatCodeText code={code} language={displayed.id}>{code}</ChatCodeText>
                    : presented.category === 'search' && !query ? <SearchOutput output={output} /> : output}
                </pre>
              )}
            </ContentClamp>
          )}
          {!hasOutput && !entry.outputOmitted && inlineCommand && <p className="my-item-description px-3 py-2">
            {entry.state === 'running' ? '等待输出…' : '无输出记录'}
          </p>}
          {entry.outputOmitted && <p className="my-item-description p-3">记录中已省略输出</p>}
          {showExpandedExitCode &&
            <span className="conversation-work-terminal-exit">退出码 {entry.exitCode}</span>}
          {commandName && command ? (
            <CommandDetails command={command} name={commandName} query={query} leading={collapseButton} />
          ) : collapseButton ? (
            <div className="conversation-work-item-footer">{collapseButton}</div>
          ) : null}
        </section>
      </DisclosureGrid>}
    </div>
  )
}

const COPY_LABELS = { command: '复制命令', code: '复制代码', json: '复制 JSON 原文', output: '复制输出' }

function CopyCommandText({ text, target }: { text: string; target: keyof typeof COPY_LABELS }): JSX.Element {
  const { status, copy } = useCopyFeedback(text)
  const label = COPY_LABELS[target]
  const feedback = status === 'copied' ? '已复制' : status === 'error' ? '复制失败，重试' : status === 'copying' ? '复制中' : label
  const Icon = status === 'copied' ? Check : status === 'error' ? CircleAlert : Copy
  if (target === 'command') return (
    <Button variant="ghost" size="sm" className="conversation-work-command-copy" aria-label={label}
      data-status={status} aria-disabled={status === 'copying'} onClick={() => void copy(text)}>
      <span aria-live="polite">{status === 'error' ? '重试复制' : feedback}</span>
    </Button>
  )
  return <Tooltip label={feedback}>
    <button type="button" className="my-icon-control conversation-work-terminal-copy" aria-label={label}
      data-status={status} aria-disabled={status === 'copying'} onClick={() => void copy(text)}>
      <Icon size={14} aria-hidden="true" />
      <span className="sr-only" aria-live="polite">{feedback}</span>
    </button>
  </Tooltip>
}

function WorkStepContent({
  entry,
  count,
  revealOutput = false,
}: {
  readonly entry: ConversationTimelineWorkEntry
  readonly count: number
  readonly revealOutput?: boolean
}): JSX.Element {
  const search = useContext(WorkSearchQuery)
  const presented = presentWorkEntry(entry)
  const chipText = presented.chip ?? (count > 1 ? `${count} 次` : undefined)
  const hasExpandableCommand =
    Boolean(entry.output?.trim())
    || Boolean(entry.outputOmitted)
    || entry.toolName === 'command_execution'
    || (entry.exitCode !== undefined && entry.exitCode !== 0)
    || presented.category === 'command'
    || presented.isSearchNoMatch
    || Boolean(presented.rawCommand && presented.rawCommand !== chipText)

  if (hasExpandableCommand) {
    return <WorkCommandTaskRow entry={entry} presented={presented} chipText={chipText} revealOutput={revealOutput} />
  }
  return (
    <WorkLogRow
      data-state={presented.effectiveState}
      data-find-entry={search?.entryId === entry.id || undefined}
      role="group"
      aria-label={`${presented.label}${chipText ? ` ${chipText}` : ''}，${STATE_LABELS[presented.effectiveState]}`}
      label={presented.label}
      chip={chipText}
      chipMono={presented.isMono}
      meta={entry.state === 'done' || entry.state === 'running' || entry.state === 'failed' ? undefined : STATE_LABELS[entry.state]}
      duration={entry.durationMs ? formatCompactDuration(entry.durationMs) : undefined}
      icon={workEntryIcon(entry, { category: presented.category, state: presented.effectiveState })}
    />
  )
}

export function WorkTaskList({ entries }: { readonly entries: readonly ConversationTimelineWorkEntry[] }): JSX.Element {
  const search = useContext(WorkSearchQuery)
  return (
    <div className="conversation-work-task-list">
      {compactSteps(entries, search?.entryId).map(({ id, entry, count }) => (
        <div key={id} className="conversation-work-task-item">
          <WorkStepContent entry={entry} count={count} />
        </div>
      ))}
    </div>
  )
}

/**
 * 轨道步骤列表。`cascade` 用于展开回看的错峰入场；`live` 用于实时窗口，
 * 新步骤从底部接入，留存步骤平滑上移。
 */
function TraceSteps({
  entries,
  sourceThreadId,
  revealOutput = false,
  motion,
}: {
  readonly entries: readonly StepEntry[]
  readonly sourceThreadId?: string
  readonly revealOutput?: boolean
  readonly motion?: 'cascade' | 'live'
}): JSX.Element {
  const search = useContext(WorkSearchQuery)
  const listRef = useRef<HTMLDivElement>(null)
  const steps = compactSteps(entries, search?.entryId)
  useFlipList(listRef, steps.map(step => step.id).join('|'), { enabled: motion === 'live' && !search })
  return (
    <div ref={listRef} className="conversation-work-steps">
      {steps.map(({ id, entry, count }, index) => {
        const state = entry.kind === 'work' ? entry.state : entry.kind === 'reasoning' && entry.streaming ? 'running' : 'done'
        const staggered = motion === 'cascade' && !search && index < 6
        return (
          <div
            key={id}
            className="conversation-work-step"
            data-flip-id={id}
            data-state={state}
            data-empty={entry.kind === 'work' && entry.noMatch ? 'true' : undefined}
            data-stagger={staggered ? 'true' : undefined}
            data-find-entry={entry.kind === 'message' && search?.entryId === id || undefined}
            style={staggered ? ({ '--my-stagger-delay': `calc(${index} * var(--my-motion-press))` } as CSSProperties) : undefined}
          >
            <span className="conversation-work-node my-signal-pulse" data-pulse={state === 'running' ? 'online' : undefined} aria-hidden="true" />
            <div className="conversation-work-step-body">
              {entry.kind === 'work' ? (
                <WorkStepContent entry={entry} count={count} revealOutput={revealOutput} />
              ) : entry.kind === 'message' ? (
                <AssistantTimelineRow row={entry} sourceThreadId={sourceThreadId} />
              ) : (
                <ReasoningDisclosureRow
                  entryId={entry.id}
                  text={entry.text}
                  streaming={entry.streaming}
                  startedAtMs={entry.startedAtMs}
                  durationMs={entry.durationMs}
                  nested
                />
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function formatLiveReasoningStream(text: string): string {
  const normalized = text
    .replace(/\r?\n+/g, ' ')
    .replace(/[#*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return normalized.length > 1_200 ? normalized.slice(-1_200) : normalized
}

function LiveReasoningTicker({ text }: { readonly text: string }): JSX.Element | null {
  const viewportRef = useRef<HTMLSpanElement>(null)
  const rafRef = useRef<number | null>(null)
  const mountedRef = useRef(false)
  const [overflowLeft, setOverflowLeft] = useState(false)
  const cleaned = useMemo(() => formatLiveReasoningStream(text), [text])

  useLayoutEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const target = Math.max(0, el.scrollWidth - el.clientWidth)
    setOverflowLeft(target > 2)
    if (target <= 0) {
      el.scrollLeft = 0
      mountedRef.current = true
      return
    }
    const reduced = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (!mountedRef.current || reduced) {
      el.scrollLeft = target
      mountedRef.current = true
      return
    }
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    const tick = (): void => {
      const node = viewportRef.current
      if (!node) {
        rafRef.current = null
        return
      }
      const goal = Math.max(0, node.scrollWidth - node.clientWidth)
      const diff = goal - node.scrollLeft
      if (diff <= 1) {
        node.scrollLeft = goal
        rafRef.current = null
        return
      }
      node.scrollLeft += Math.max(1.2, diff * 0.22)
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [cleaned])

  useEffect(() => {
    const el = viewportRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const target = Math.max(0, el.scrollWidth - el.clientWidth)
      setOverflowLeft(target > 2)
      if (rafRef.current === null) el.scrollLeft = target
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [cleaned.length > 0])

  if (!cleaned) return null
  return (
    <span
      ref={viewportRef}
      className="conversation-reasoning-ticker"
      data-overflow-left={overflowLeft ? 'true' : undefined}
      aria-hidden="true"
    >
      <span className="conversation-reasoning-ticker-track">{cleaned}</span>
    </span>
  )
}

function ReasoningProse({ text, streaming, translation }: {
  readonly text: string
  readonly streaming: boolean
  readonly translation?: ReasoningTranslation
}): JSX.Element {
  const record = translation?.record
  const translated = record?.status === 'done' && record.view === 'translation'
  return (
    <>
      <ReasoningTranslationError translation={translation} />
      <div
        key={translated ? 'translation' : 'original'}
        className="conversation-message-body conversation-work-prose conversation-reasoning-prose"
        data-swapped={record?.status === 'done' ? 'true' : undefined}
        lang={translated ? 'zh-CN' : undefined}
      >
        <ChatMarkdown text={translated ? record.text : text} isStreaming={streaming} />
      </div>
    </>
  )
}

/** 整个折叠只有一段思考时直接铺开正文，不再套一层卡片。 */
function DirectReasoning({ entry, query }: { readonly entry: ConversationTimelineReasoningEntry; readonly query?: string }): JSX.Element {
  const available = useReasoningTranslation(entry.id, entry.text, entry.streaming)
  const translation = query ? undefined : available
  return (
    <div className="conversation-reasoning-direct" data-find-entry={query ? true : undefined}>
      <ContentClamp forceExpanded={Boolean(query)} surface="canvas">
        <ReasoningProse text={entry.text} streaming={entry.streaming} translation={translation} />
      </ContentClamp>
      {translation && <ReasoningTranslationAction translation={translation} />}
    </div>
  )
}

export function ReasoningDisclosureRow({
  text,
  streaming = false,
  entryId,
  startedAtMs,
  durationMs,
  nested = false,
  leadingIdentity,
}: {
  readonly text: string
  readonly streaming?: boolean
  readonly entryId?: string
  readonly startedAtMs?: number
  readonly durationMs?: number
  readonly nested?: boolean
  readonly leadingIdentity?: ReactNode
}): JSX.Element {
  const search = useContext(WorkSearchQuery)
  const query = search?.entryId === entryId ? search?.query : undefined
  const [manual, setManual] = useState<{ query?: string; open: boolean }>()
  const open = manual && manual.query === query ? manual.open : Boolean(query && text.toLowerCase().includes(query))
  const triggerRef = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const { sentinelRef, stuck } = useStickySentinel(open)
  const normalizedText = text.trim()
  const hasBody = normalizedText.length > 0
  // 查找命中的是原文，查找期间固定显示原文。
  const available = useReasoningTranslation(entryId, normalizedText, streaming)
  const translation = query ? undefined : available
  const record = translation?.record
  const headlineSource = record?.status === 'done' && record.view === 'translation' ? record.text : normalizedText
  const headline = useMemo(() => (streaming ? '' : extractReasoningHeadline(headlineSource)), [streaming, headlineSource])
  const durationText = !streaming && durationMs ? formatCompactDuration(durationMs) : ''
  const showBottomCollapse = normalizedText.length > 1_600
  const collapse = (): void => {
    setManual({ query, open: false })
    triggerRef.current?.focus({ preventScroll: true })
  }

  return (
    <div
      className="conversation-work-cmd-card conversation-reasoning-row"
      data-open={open ? 'true' : undefined}
      data-state={streaming ? 'running' : 'done'}
      data-standalone={nested ? undefined : 'true'}
      data-find-entry={query && entryId ? true : undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        collapse()
      }}
    >
      <div ref={sentinelRef} className="conversation-work-cmd-sticky-sentinel" aria-hidden="true" />
      <div className="conversation-work-cmd-heading" data-stuck={stuck ? 'true' : undefined}>
        <button
          ref={triggerRef}
          type="button"
          className="conversation-work-cmd-trigger"
          data-transcript-disclosure={hasBody || undefined}
          aria-expanded={hasBody ? open : undefined}
          aria-controls={hasBody && open ? panelId : undefined}
          disabled={!hasBody}
          onClick={() => { if (hasBody) setManual({ query, open: !open }) }}
        >
          <span className="conversation-work-cmd-summary">
            {leadingIdentity && (
              <span className="conversation-work-leading-identity">{leadingIdentity}</span>
            )}
            <span className="conversation-work-icon" aria-hidden="true">
              <span><Brain size={13} /></span>
            </span>
            <span className={clsx('conversation-work-text', streaming && 'my-shimmer-text')}>
              {streaming ? '正在思考' : '思考'}
            </span>
            {streaming && !open && <LiveReasoningTicker text={normalizedText} />}
            {headline && !query && (
              <span className="conversation-reasoning-headline" aria-hidden={open || undefined}>{headline}</span>
            )}
            <span className="conversation-work-cmd-right">
              {durationText && <span className="conversation-work-duration tabular-nums">{durationText}</span>}
              {streaming && startedAtMs !== undefined && <LiveDuration startedAtMs={startedAtMs} />}
            </span>
          </span>
          {hasBody && (
            <ChevronRight size={12} className="conversation-work-cmd-chevron" data-open={open || undefined} aria-hidden="true" />
          )}
        </button>
        {open && translation && (
          <div className="conversation-work-cmd-tools">
            <ReasoningTranslationAction translation={translation} />
          </div>
        )}
      </div>
      {hasBody && (
        <DisclosureGrid mode={nested ? 'flow' : 'reveal'} open={open} animated={!query}>
          <div id={panelId} className="conversation-reasoning-panel">
            <ContentClamp forceExpanded={Boolean(query)} surface="panel">
              <ReasoningProse text={normalizedText} streaming={streaming} translation={translation} />
            </ContentClamp>
            {showBottomCollapse && (
              <div className="conversation-work-item-footer">
                <button type="button" className="conversation-work-collapse-btn" onClick={collapse}>
                  <ChevronUp size={12} aria-hidden="true" />
                  <span>收起</span>
                </button>
              </div>
            )}
          </div>
        </DisclosureGrid>
      )}
    </div>
  )
}

const LIVE_WINDOW_STEPS = 3

/** 实时窗口：最近几步；窗口内没有进行中的步骤而更早的并行步骤仍在跑时，把它置顶。 */
function selectLiveWindow(entries: readonly ConversationTimelineProcessEntry[]): readonly ConversationTimelineProcessEntry[] {
  if (entries.length <= LIVE_WINDOW_STEPS) return entries
  const isRunningEntry = (entry: ConversationTimelineProcessEntry): boolean =>
    entry.kind === 'work' ? entry.state === 'running' : entry.streaming
  const tail = entries.slice(-LIVE_WINDOW_STEPS)
  if (tail.some(isRunningEntry)) return tail
  const olderRunning = entries.slice(0, -LIVE_WINDOW_STEPS).find(isRunningEntry)
  return olderRunning ? [olderRunning, ...tail.slice(1)] : tail
}

export function WorkLogGroup({
  entries,
  open,
  onOpenChange,
  variant = 'standalone',
  active = false,
  durationMs,
  leadingIdentity,
}: {
  readonly entries: readonly ConversationTimelineProcessEntry[]
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly variant?: 'standalone' | 'nested'
  readonly active?: boolean
  readonly durationMs?: number
  readonly leadingIdentity?: ReactNode
}): JSX.Element {
  const panelId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const search = useContext(WorkSearchQuery)
  const isNested = variant === 'nested'
  const { containerRef, headerRef, sentinelRef, stuck } = useStickyHeaderState(open && !isNested)

  const { workEntries, reasoningEntries } = useMemo(() => {
    const work: ConversationTimelineWorkEntry[] = []
    const reasoning: ConversationTimelineReasoningEntry[] = []
    for (const entry of entries) {
      if (entry.kind === 'work') work.push(entry)
      else reasoning.push(entry)
    }
    return { workEntries: work, reasoningEntries: reasoning }
  }, [entries])

  const activity = currentWorkActivity(entries)
  const thinking = activity?.state === 'thinking'
  const runningTool = activity?.state === 'running'
  const isRunning = runningTool || thinking
  const isActivePhase = Boolean(active || isRunning)

  const workSummary = useMemo(
    () => (workEntries.length > 0 ? summarizeWorkEntries(workEntries) : undefined),
    [workEntries],
  )
  const hasFailure = workSummary?.hasFailure ?? false

  const lastActivity = useRetainedValue(activity)
  const completed = !activity && lastActivity?.state === 'running' &&
    workEntries.some(entry => entry.id === lastActivity.id) && workEntries.every(entry => entry.state === 'done')

  // 仅包含单条工具调用（且无微思考混排）时，直接单层呈现并一步展开命令与输出
  if (workEntries.length === 1 && reasoningEntries.length === 0) {
    const singleEntry = workEntries[0]!
    const singlePresented = presentWorkEntry(singleEntry)
    const singleChipText = singlePresented.chip
    const durationText = !isRunning && durationMs ? formatCompactDuration(durationMs) : ''
    const canExpandSingle =
      Boolean(singleEntry.output?.trim())
      || Boolean(singleEntry.outputOmitted)
      || singleEntry.toolName === 'command_execution'
      || (singleEntry.exitCode !== undefined && singleEntry.exitCode !== 0)
      || singlePresented.category === 'command'
      || singlePresented.isSearchNoMatch
      || Boolean(singlePresented.rawCommand && singlePresented.rawCommand !== singleChipText)

    return (
      <div
        className="conversation-work-single"
        data-variant={variant}
        data-running={isRunning ? 'true' : undefined}
        data-failed={hasFailure ? 'true' : undefined}
        data-open={open ? 'true' : undefined}
      >
        {canExpandSingle ? (
          <WorkCommandTaskRow
            entry={singleEntry}
            presented={singlePresented}
            chipText={singleChipText}
            revealOutput={false}
            externalOpen={open}
            onExternalOpenChange={onOpenChange}
            standalone
            disclosureMode={isNested ? 'flow' : 'reveal'}
            leadingIdentity={leadingIdentity}
          />
        ) : (
          <div className="conversation-work-group-header">
            {leadingIdentity && (
              <span className="conversation-work-leading-identity">{leadingIdentity}</span>
            )}
            <WorkLogRow
              data-state={singlePresented.effectiveState}
              role="group"
              aria-label={`${singlePresented.label}${singleChipText ? ` ${singleChipText}` : ''}，${STATE_LABELS[singlePresented.effectiveState]}`}
              label={isRunning ? `正在${singlePresented.label}` : singlePresented.label}
              chip={singleChipText}
              chipMono={singlePresented.isMono}
              meta={singleEntry.state === 'done' || singleEntry.state === 'running' || singleEntry.state === 'failed' ? undefined : STATE_LABELS[singleEntry.state]}
              duration={durationText || undefined}
              icon={workEntryIcon(singleEntry, { category: singlePresented.category, state: singlePresented.effectiveState })}
            />
          </div>
        )}
      </div>
    )
  }

  const liveWindow = selectLiveWindow(entries)
  const hasHiddenSteps = liveWindow.length < entries.length
  const canToggleAll = !isActivePhase || hasHiddenSteps || open

  // 进行中固定一枚图标，步骤间隙不改变头部宽度；收口后叠放本段出现过的动作。
  const glyphs: readonly ActionGlyphKind[] = thinking || !workSummary
    ? ['thinking']
    : isActivePhase
      ? [workSummary.category]
      : [...(reasoningEntries.length > 0 ? ['thinking' as const] : []), ...workSummary.categories.slice(0, 2)]
  const heading = activity?.label ?? workSummary?.summary ?? `思考了 ${reasoningEntries.length} 次`
  const headline = isActivePhase ? '' : extractReasoningHeadline(reasoningEntries.at(-1)?.text ?? '')
  const durationText = !isActivePhase && durationMs ? formatCompactDuration(durationMs) : ''
  const showStepCount = workEntries.length > 0 && (isActivePhase || reasoningEntries.length > 0 || Boolean(workSummary?.isCompound))

  return (
    <div
      ref={containerRef}
      className="conversation-work-group"
      data-variant={variant}
      data-active={isActivePhase ? 'true' : undefined}
      data-running={isRunning ? 'true' : undefined}
      data-failed={hasFailure ? 'true' : undefined}
      data-open={open ? 'true' : undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !open || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        onOpenChange(false)
        triggerRef.current?.focus({ preventScroll: true })
      }}
    >
      <div ref={sentinelRef} className="conversation-work-sticky-sentinel" aria-hidden="true" />
      <div ref={headerRef} className="conversation-work-group-header" data-stuck={stuck ? 'true' : undefined}>
        {leadingIdentity && (
          <span className="conversation-work-leading-identity">{leadingIdentity}</span>
        )}
        <button
          ref={triggerRef}
          type="button"
          className={clsx(
            'conversation-work-summary-trigger',
            runningTool && 'my-work-running-sweep',
            completed && 'my-work-done-flash',
          )}
          data-transcript-disclosure={canToggleAll || undefined}
          aria-expanded={canToggleAll ? open : undefined}
          aria-controls={open ? panelId : undefined}
          disabled={!canToggleAll}
          onClick={() => { if (canToggleAll) onOpenChange(!open) }}
        >
          <WorkIconCluster glyphs={glyphs} running={runningTool} completed={completed} />
          <span key={activity?.state ?? 'summary'} className={clsx('conversation-work-summary-text', isActivePhase && 'my-phase-swap')}>
            <ShimmerText active={thinking}>{heading}</ShimmerText>
          </span>
          {headline && (
            <span className="conversation-work-summary-hint">
              <span className="conversation-work-dot" aria-hidden="true">· </span>
              {headline}
            </span>
          )}
          {showStepCount && (
            <>
              <span className="conversation-work-dot" aria-hidden="true">·</span>
              <span className="conversation-work-trigger-meta tabular-nums">
                {isActivePhase && hasHiddenSteps && !open ? `共 ${entries.length} 步` : `${entries.length} 步`}
              </span>
            </>
          )}
          {durationText && (
            <>
              <span className="conversation-work-dot" aria-hidden="true">·</span>
              <span className="conversation-work-duration tabular-nums">{durationText}</span>
            </>
          )}
          {canToggleAll && (
            <ChevronRight className="conversation-work-chevron conversation-work-chevron-end" size={12} aria-hidden="true" />
          )}
        </button>
      </div>
      {isActivePhase && !open ? (
        <div className="conversation-work-trace conversation-work-trace-live" data-clipped={hasHiddenSteps ? 'true' : undefined}>
          <TraceSteps entries={liveWindow} motion="live" />
        </div>
      ) : (
        <DisclosureGrid
          className="conversation-turn-details"
          mode={isNested ? 'flow' : 'reveal'}
          open={open}
          animated={!search && entries.length <= 40}
        >
          <div id={panelId} className="conversation-work-trace">
            <TraceSteps entries={entries} motion={entries.length <= 40 ? 'cascade' : undefined} />
            {(!isNested || entries.length > 5) && (
              <div className="conversation-work-footer">
                <button
                  type="button"
                  className="conversation-work-collapse-btn"
                  onClick={() => {
                    onOpenChange(false)
                    triggerRef.current?.focus({ preventScroll: true })
                  }}
                >
                  <ChevronUp size={12} aria-hidden="true" />
                  <span>{isActivePhase ? '回到最近步骤' : '收起'}</span>
                </button>
              </div>
            )}
          </div>
        </DisclosureGrid>
      )}
    </div>
  )
}

type WorkFold = Extract<ConversationTimelineRow, { kind: 'work-fold' }>
const outcomeStates = ['failed', 'unknown', 'cancelled'] as const
type WorkOutcome = typeof outcomeStates[number]
export type WorkLogView = 'all' | WorkOutcome

function computeSegmentDurationMs(entries: readonly ConversationTimelineProcessEntry[]): number {
  let earliest = Number.POSITIVE_INFINITY
  let latest = Number.NEGATIVE_INFINITY
  let sum = 0
  for (const entry of entries) {
    if (entry.kind === 'work' && entry.state !== 'done' && entry.state !== 'failed') continue
    if (entry.kind === 'reasoning' && entry.streaming) continue
    if (entry.startedAtMs !== undefined && entry.startedAtMs < earliest) earliest = entry.startedAtMs
    if (entry.completedAtMs !== undefined && entry.completedAtMs > latest) latest = entry.completedAtMs
    if (entry.durationMs !== undefined && entry.durationMs > 0) sum += entry.durationMs
  }
  if (Number.isFinite(earliest) && Number.isFinite(latest) && latest > earliest) {
    return latest - earliest
  }
  return sum
}

type SettledFlowBlock =
  | { readonly kind: 'message'; readonly id: string; readonly entry: Extract<WorkFold['entries'][number], { kind: 'message' }> }
  | { readonly kind: 'reasoning'; readonly id: string; readonly entry: ConversationTimelineReasoningEntry }
  | { readonly kind: 'phase'; readonly id: string; readonly entries: readonly ConversationTimelineProcessEntry[] }

function partitionSettledFlowBlocks(entries: WorkFold['entries']): readonly SettledFlowBlock[] {
  const blocks: SettledFlowBlock[] = []
  let processBucket: ConversationTimelineProcessEntry[] = []
  const flushProcess = (): void => {
    if (!processBucket.length) return
    const current = processBucket
    processBucket = []
    if (current.length === 1 && current[0].kind === 'reasoning') {
      blocks.push({ kind: 'reasoning', id: current[0].id, entry: current[0] })
      return
    }
    blocks.push({ kind: 'phase', id: `settled-phase:${current[0].id}`, entries: current })
  }
  for (const entry of entries) {
    if (entry.kind === 'message') {
      flushProcess()
      blocks.push({ kind: 'message', id: entry.id, entry })
      continue
    }
    processBucket.push(entry)
  }
  flushProcess()
  return blocks
}

function SettledNestedWorkPhase({ entries }: { readonly entries: readonly ConversationTimelineProcessEntry[] }): JSX.Element {
  const search = useContext(WorkSearchQuery)
  const hasSearchHit = Boolean(search?.entryId && entries.some(entry => entry.id === search.entryId))
  const [manual, setManual] = useState<{ query?: string; entryId?: string; open: boolean }>()
  const open = manual && manual.query === search?.query && manual.entryId === search?.entryId ? manual.open : hasSearchHit
  const durationMs = useMemo(() => computeSegmentDurationMs(entries), [entries])
  return (
    <WorkLogGroup
      variant="nested"
      entries={entries}
      durationMs={durationMs > 0 ? durationMs : undefined}
      open={open}
      onOpenChange={next => setManual({ query: search?.query, entryId: search?.entryId, open: next })}
    />
  )
}

function SettledFoldFlow({
  entries,
  sourceThreadId,
  animateItems = true,
}: {
  readonly entries: WorkFold['entries']
  readonly sourceThreadId?: string
  readonly animateItems?: boolean
}): JSX.Element {
  const search = useContext(WorkSearchQuery)
  const blocks = useMemo(() => partitionSettledFlowBlocks(entries), [entries])
  const shouldStagger = animateItems && !search && blocks.length <= 40

  return (
    <div className="conversation-settled-flow">
      {blocks.map((block, index) => {
        const staggerItem = shouldStagger && index < 6
        return (
          <div
            key={block.id}
            className="conversation-settled-flow-item"
            data-flow-kind={block.kind}
            data-stagger={staggerItem ? 'true' : undefined}
            style={staggerItem ? ({ '--my-stagger-delay': `calc(${index} * var(--my-motion-press))` } as CSSProperties) : undefined}
          >
            {block.kind === 'message' ? (
              <div
                className="conversation-settled-narration"
                data-find-entry={search?.entryId === block.entry.id || undefined}
              >
                <AssistantTimelineRow row={block.entry} sourceThreadId={sourceThreadId} />
              </div>
            ) : block.kind === 'reasoning' ? (
              <div className="conversation-settled-subphase">
                <ReasoningDisclosureRow
                  entryId={block.entry.id}
                  text={block.entry.text}
                  streaming={block.entry.streaming}
                  durationMs={block.entry.durationMs}
                  nested
                />
              </div>
            ) : (
              <div className="conversation-settled-subphase">
                <SettledNestedWorkPhase entries={block.entries} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function WorkLogDisclosure({
  row,
  sourceThreadId,
  view,
  onViewChange,
  justSettled = false,
}: {
  readonly row: WorkFold
  readonly sourceThreadId?: string
  readonly view?: WorkLogView
  readonly onViewChange: (view?: WorkLogView) => void
  readonly justSettled?: boolean
}) {
  const entriesId = useId()
  const query = useContext(WorkSearchQuery)
  const { outcomes, workEntries, reasoningEntries, messageCount } = useMemo(() => {
    const groups: Record<WorkOutcome, ConversationTimelineWorkEntry[]> = { failed: [], unknown: [], cancelled: [] }
    const work: ConversationTimelineWorkEntry[] = []
    const reasoning: ConversationTimelineReasoningEntry[] = []
    let messages = 0
    for (const entry of row.entries) {
      if (entry.kind === 'work') {
        work.push(entry)
        if (entry.state === 'failed' || entry.state === 'unknown' || entry.state === 'cancelled') {
          groups[entry.state].push(entry)
        }
      } else if (entry.kind === 'reasoning') {
        reasoning.push(entry)
      } else {
        messages += 1
      }
    }
    return { outcomes: groups, workEntries: work, reasoningEntries: reasoning, messageCount: messages }
  }, [row.entries])

  const activeView = view && view !== 'all' && !outcomes[view].length ? 'all' : view
  const isOpen = Boolean(activeView)
  const { containerRef, headerRef, sentinelRef, stuck } = useStickyHeaderState(isOpen)
  const displayed = useRetainedValue(activeView)
  const selected = displayed && displayed !== 'all' ? outcomes[displayed] : undefined
  const toggle = (next: WorkLogView): void => onViewChange(activeView === next ? undefined : next)

  const singleReasoning = workEntries.length === 0 && messageCount === 0 && reasoningEntries.length === 1
    ? reasoningEntries[0]
    : undefined
  const hasSettledFlow = messageCount > 0
  const primaryLabel = row.durationMs > 0
    ? `用时 ${formatDuration(Math.max(1_000, row.durationMs))}`
    : workEntries.length > 0
      ? summarizeWorkEntries(workEntries).summary
      : reasoningEntries.length > 0 ? `思考了 ${reasoningEntries.length} 次` : '处理过程'

  return (
    <div
      ref={containerRef}
      className="conversation-work-fold"
      data-open={isOpen ? 'true' : undefined}
      data-settled-turn="true"
      data-just-settled={justSettled ? 'true' : undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !isOpen || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        headerRef.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus({ preventScroll: true })
        onViewChange()
      }}
    >
      <div ref={sentinelRef} className="conversation-work-sticky-sentinel" aria-hidden="true" />
      <div className="conversation-work-heading" ref={headerRef} data-stuck={stuck ? 'true' : undefined}>
        <button
          type="button"
          className="conversation-work-trigger"
          data-transcript-disclosure
          aria-label={`${primaryLabel}${outcomes.failed.length > 0 ? `，含 ${outcomes.failed.length} 项异常步骤` : ''}，${activeView === 'all' ? '收起' : '查看'}完整过程`}
          aria-expanded={activeView === 'all'}
          aria-controls={activeView === 'all' ? entriesId : undefined}
          onClick={() => toggle('all')}
        >
          <span className="conversation-work-trigger-label">{primaryLabel}</span>
          <ChevronRight
            className="conversation-work-chevron conversation-work-chevron-end"
            size={13}
            aria-hidden="true"
          />
        </button>
        {outcomeStates.map(state => {
          if (state === 'unknown' || state === 'failed') return null
          const count = outcomes[state].length
          if (!count) return null
          const expanded = activeView === state
          const label = `${count} 项${STATE_LABELS[state]}`
          const description = `${expanded ? '收起' : '查看'} ${label}的操作`
          return (
            <Fragment key={state}>
              <span className="conversation-work-dot" aria-hidden="true">·</span>
              <Tooltip label={description}>
                <button
                  type="button"
                  className="conversation-work-outcome"
                  data-state={state}
                  data-transcript-disclosure
                  aria-label={description}
                  aria-expanded={expanded}
                  aria-controls={expanded ? entriesId : undefined}
                  onClick={() => toggle(state)}
                >
                  <span className="tabular-nums">{label}</span>
                </button>
              </Tooltip>
            </Fragment>
          )
        })}
      </div>
      <DisclosureGrid className="conversation-turn-details" mode="reveal" open={isOpen} animated={!query}>
        <div
          id={entriesId}
          className="conversation-work-trace"
          data-single-prose={singleReasoning && !selected ? 'true' : undefined}
          data-settled-turn="true"
          data-settled-flow={hasSettledFlow && !selected ? 'true' : undefined}
        >
          {selected ? (
            <TraceSteps key={displayed} entries={selected} revealOutput={selected.length === 1} />
          ) : hasSettledFlow ? (
            <SettledFoldFlow entries={row.entries} sourceThreadId={sourceThreadId} animateItems={!query} />
          ) : singleReasoning ? (
            <DirectReasoning entry={singleReasoning} query={query?.entryId === singleReasoning.id ? query.query : undefined} />
          ) : (
            <TraceSteps
              entries={row.entries}
              sourceThreadId={sourceThreadId}
              revealOutput={row.entries.length === 1}
              motion={row.entries.length <= 40 ? 'cascade' : undefined}
            />
          )}
        </div>
      </DisclosureGrid>
    </div>
  )
}
