import { useId, useState, type ComponentProps, type JSX, type ReactNode } from 'react'
import {
  Brain,
  Check,
  ChevronRight,
  CircleAlert,
  CircleMinus,
  Copy,
  FileText,
  Globe,
  Layers,
  LoaderCircle,
  Pencil,
  Search,
  Terminal,
  Wrench,
} from 'lucide-react'
import { clsx } from 'clsx'
import type { ConversationTimelineWorkEntry } from './useConversationThread'

type RowContent = {
  icon?: ReactNode
  label: ReactNode
  chip?: ReactNode
  chipMono?: boolean
  meta?: ReactNode
  wrapLabel?: boolean
}

type LineProps = Omit<ComponentProps<'div'>, 'className' | 'style' | 'children'>

export type ToolCategory = 'artifact' | 'command' | 'search' | 'file' | 'edit' | 'tool'

const SHELL_DETAIL_PREFIX = /^(?:["']?(?:(?:[a-z]:[\\/]+|\/)?(?:[^\r\n"']*[\\/])?)?(?:pwsh|powershell)(?:\.exe)?["']?(?:\s+-(?:nologo|noprofile|noninteractive|sta|mta|executionpolicy\s+\S+))*\s+-(?:c|command)\s+|["']?(?:(?:[a-z]:[\\/]+|\/)?(?:[^\r\n"']*[\\/])?)?cmd(?:\.exe)?["']?(?:\s+\/[a-z])*\s+\/c\s+|["']?(?:\/usr\/bin\/env\s+)?(?:\/[^\s"']*\/)?(?:bash|sh|zsh)["']?\s+-[a-z]*c\s+)/i

function stripShellWrapper(raw?: string): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  if (!SHELL_DETAIL_PREFIX.test(trimmed)) return trimmed
  const stripped = trimmed.replace(SHELL_DETAIL_PREFIX, '').trim()
  if (stripped.length >= 2) {
    const first = stripped[0]
    const last = stripped[stripped.length - 1]
    if ((first === '"' || first === "'") && last === first) {
      return stripped.slice(1, -1).replace(/\\"/g, '"').trim() || trimmed
    }
  }
  if ((stripped.startsWith('"') || stripped.startsWith("'")) && !stripped.slice(1).includes(stripped[0])) {
    return stripped.slice(1).trim() || trimmed
  }
  return stripped || trimmed
}

function tokenizeSimpleShell(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

interface PresentedWorkEntry {
  readonly category: ToolCategory
  readonly label: string
  readonly chip?: string
  readonly rawCommand?: string
  readonly isMono: boolean
  readonly isSearchNoMatch: boolean
  readonly effectiveState: ConversationTimelineWorkEntry['state']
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

function extractFileSummary(command: string): string | undefined {
  const tokens = tokenizeSimpleShell(command)
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!
    if (tok === '|' || tok === '&&' || tok === ';') break
    if (tok.startsWith('-')) continue
    if (/^\d+(?:,\d+p)?$/.test(tok)) continue
    return tok.replace(/^[./\\]+/, '').split(/[\\/]/).filter(Boolean).slice(-3).join('/')
  }
  return undefined
}

export function presentWorkEntry(entry: ConversationTimelineWorkEntry): PresentedWorkEntry {
  const baseCat = classifyWorkEntry(entry)
  const cleanDetail = baseCat === 'command' ? stripShellWrapper(entry.detail) : entry.detail?.trim()
  if (baseCat === 'command' && cleanDetail) {
    const firstToken = cleanDetail.split(/\s+/)[0]?.toLowerCase() ?? ''
    if (/^(?:rg|ripgrep|grep|egrep|fgrep|git-grep|select-string)$/.test(firstToken)) {
      const { pattern, scope } = extractSearchSummary(cleanDetail)
      const isNoMatch = entry.exitCode === 1 && !entry.output?.trim()
      const chip = pattern
        ? (scope ? `${pattern} · ${scope}` : pattern)
        : cleanDetail
      return {
        category: 'search',
        label: '搜索代码',
        chip,
        rawCommand: cleanDetail,
        isMono: true,
        isSearchNoMatch: isNoMatch,
        effectiveState: isNoMatch && entry.state === 'failed' ? 'done' : entry.state,
      }
    }
    if (/^(?:cat|get-content|head|tail|sed|nl|bat)$/.test(firstToken) && !/[>|]/.test(cleanDetail)) {
      const targetFile = extractFileSummary(cleanDetail)
      return {
        category: 'file',
        label: '读取文件',
        chip: targetFile ?? cleanDetail,
        rawCommand: cleanDetail,
        isMono: true,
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

export function classifyWorkEntry(entry: Pick<ConversationTimelineWorkEntry, 'toolName' | 'text'>): ToolCategory {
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
  if (category === 'command') return <Terminal size={13} aria-hidden="true" />
  if (category === 'search') return <Search size={13} aria-hidden="true" />
  if (category === 'edit') return <Pencil size={13} aria-hidden="true" />
  if (category === 'file') return <FileText size={13} aria-hidden="true" />
  return <Wrench size={13} aria-hidden="true" />
}

export function workEntryIcon(
  entry: ConversationTimelineWorkEntry,
  override?: { readonly category?: ToolCategory; readonly state?: ConversationTimelineWorkEntry['state'] },
): JSX.Element {
  const effectiveState = override?.state ?? entry.state
  if (effectiveState === 'running') {
    return <LoaderCircle size={13} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
  }
  if (effectiveState === 'failed') return <CircleAlert size={13} aria-hidden="true" />
  if (effectiveState === 'cancelled') return <CircleMinus size={13} aria-hidden="true" />
  if (entry.toolName === 'web_search') return <Globe size={13} aria-hidden="true" />
  return categoryIcon(override?.category ?? classifyWorkEntry(entry))
}

const CATEGORY_PRIORITY: Record<ToolCategory, number> = {
  edit: 0,
  command: 1,
  artifact: 2,
  search: 3,
  file: 4,
  tool: 5,
}

function formatCategoryClause(category: ToolCategory, count: number): string {
  switch (category) {
    case 'edit':
      return `已更改 ${count} 个文件`
    case 'command':
      return `已运行 ${count} 条命令`
    case 'artifact':
      return `已执行 ${count} 项产物操作`
    case 'search':
      return `已搜索 ${count} 次`
    case 'file':
      return `已查看 ${count} 个文件`
    case 'tool':
      return `已执行 ${count} 项操作`
  }
}

function joinChineseClauses(clauses: readonly string[]): string {
  if (clauses.length <= 1) return clauses[0] ?? ''
  if (clauses.length === 2) return `${clauses[0]}，${clauses[1]}`
  return `${clauses.slice(0, -1).join('、')}和${clauses[clauses.length - 1]}`
}

export function summarizeWorkEntries(entries: readonly ConversationTimelineWorkEntry[]): {
  readonly summary: string
  readonly category: ToolCategory
  readonly hasFailure: boolean
} {
  const counts = new Map<ToolCategory, number>()
  let hasFailure = false
  for (const entry of entries) {
    const presented = presentWorkEntry(entry)
    if (presented.effectiveState === 'failed') hasFailure = true
    counts.set(presented.category, (counts.get(presented.category) ?? 0) + 1)
  }
  const ordered = [...counts.entries()].sort(
    ([catA], [catB]) => CATEGORY_PRIORITY[catA] - CATEGORY_PRIORITY[catB],
  )
  const primaryCategory = ordered[0]?.[0] ?? 'tool'
  const top = ordered.slice(0, 3).map(([cat, count]) => formatCategoryClause(cat, count))
  return {
    summary: joinChineseClauses(top) || `${entries.length} 次工具调用`,
    category: primaryCategory,
    hasFailure,
  }
}

export function extractReasoningHeadline(text: string): string {
  const cleaned = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean)
  if (!cleaned) return '思考过程'
  return cleaned
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\*{1,2}([^*]+)\*{1,2}$/, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim() || '思考过程'
}

const STATE_LABELS: Record<ConversationTimelineWorkEntry['state'], string> = {
  running: '进行中',
  done: '已完成',
  failed: '未通过',
  cancelled: '已取消',
}

interface CompactWorkItem {
  readonly id: string
  readonly entry: ConversationTimelineWorkEntry
  readonly count: number
}

function compactWorkEntries(entries: readonly ConversationTimelineWorkEntry[]): readonly CompactWorkItem[] {
  const result: CompactWorkItem[] = []
  for (const entry of entries) {
    const prev = result.at(-1)
    if (
      prev &&
      !entry.detail &&
      !prev.entry.detail &&
      !entry.output &&
      !prev.entry.output &&
      entry.exitCode === undefined &&
      prev.entry.exitCode === undefined &&
      entry.state !== 'running' &&
      prev.entry.state === entry.state &&
      prev.entry.text === entry.text
    ) {
      result[result.length - 1] = { ...prev, count: prev.count + 1 }
    } else {
      result.push({ id: entry.id, entry, count: 1 })
    }
  }
  return result
}

function WorkLogLine({ icon, label, chip, chipMono, meta, wrapLabel }: RowContent) {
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
        {meta ? <span className="conversation-work-meta">{meta}</span> : null}
      </div>
    </div>
  )
}

export function WorkLogRow({ icon, label, chip, chipMono, meta, wrapLabel = false, ...rowProps }: RowContent & LineProps) {
  return (
    <div {...rowProps} className="conversation-work-row">
      <WorkLogLine icon={icon} label={label} chip={chip} chipMono={chipMono} meta={meta} wrapLabel={wrapLabel} />
    </div>
  )
}

const RG_OUTPUT_LINE = /^([^\r\n:]{2,260}):(\d+):(.*)$/

function renderFormattedOutput(output: string, isSearchOutput: boolean): ReactNode {
  if (!isSearchOutput) return output
  const lines = output.split(/\r?\n/)
  const hasMatches = lines.slice(0, 6).some((line) => RG_OUTPUT_LINE.test(line))
  if (!hasMatches) return output
  return lines.map((line, idx) => {
    const match = RG_OUTPUT_LINE.exec(line)
    if (!match) {
      return (
        <span key={idx} className="conversation-work-term-line">
          {line}
          {'\n'}
        </span>
      )
    }
    const [, filePath, lineNo, code] = match
    return (
      <span key={idx} className="conversation-work-term-line">
        <span className="conversation-work-term-file">{filePath}</span>
        <span className="conversation-work-term-lineno">:{lineNo}</span>
        <span className="conversation-work-term-code">{code}</span>
        {'\n'}
      </span>
    )
  })
}

function WorkCommandTaskRow({
  entry,
  presented,
  chipText,
}: {
  readonly entry: ConversationTimelineWorkEntry
  readonly presented: PresentedWorkEntry
  readonly chipText?: string
}): JSX.Element {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const [copied, setCopied] = useState(false)
  const outputId = useId()
  const trimmedOutput = entry.output?.trimEnd() ?? ''
  const hasOutput = trimmedOutput.length > 0
  const open = manualOpen ?? (presented.effectiveState === 'running' && hasOutput)
  const lineCount = hasOutput ? trimmedOutput.split(/\r?\n/).length : 0

  const badgeTone: 'neutral' | 'danger' | 'muted' = presented.isSearchNoMatch
    ? 'muted'
    : (entry.exitCode !== undefined && entry.exitCode !== 0) || presented.effectiveState === 'failed'
      ? 'danger'
      : 'neutral'

  const statusBadge = presented.isSearchNoMatch
    ? '无匹配'
    : entry.exitCode !== undefined && entry.exitCode !== 0
      ? `退出码 ${entry.exitCode}`
      : presented.effectiveState === 'failed'
        ? '未通过'
        : presented.effectiveState === 'cancelled'
          ? '已取消'
          : hasOutput
            ? `${lineCount} 行`
            : undefined

  const canExpand = hasOutput || Boolean(presented.rawCommand && presented.rawCommand !== chipText)

  const handleCopy = (event: React.MouseEvent): void => {
    event.stopPropagation()
    const payload = trimmedOutput || presented.rawCommand || ''
    if (!payload) return
    void navigator.clipboard?.writeText(payload).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    }).catch(() => undefined)
  }

  return (
    <div
      className="conversation-work-cmd-card"
      data-state={presented.effectiveState}
      data-open={open ? 'true' : undefined}
    >
      <button
        type="button"
        className="conversation-work-cmd-trigger"
        aria-expanded={canExpand ? open : undefined}
        aria-controls={canExpand ? outputId : undefined}
        disabled={!canExpand}
        onClick={() => {
          if (canExpand) setManualOpen(!open)
        }}
      >
        <span className="conversation-work-icon" data-state={presented.effectiveState}>
          <span>{workEntryIcon(entry, { category: presented.category, state: presented.effectiveState })}</span>
        </span>
        <span className="conversation-work-text">{presented.label}</span>
        {chipText && (
          <span
            className={clsx('conversation-work-arg-chip', presented.isMono && 'conversation-work-arg-chip-mono')}
            title={presented.rawCommand ?? chipText}
          >
            {chipText}
          </span>
        )}
        <span className="conversation-work-cmd-right">
          {statusBadge && (
            <span className="conversation-work-cmd-badge" data-tone={badgeTone}>
              {statusBadge}
            </span>
          )}
          {canExpand && (
            <ChevronRight
              size={12}
              className="conversation-work-cmd-chevron"
              data-open={open ? 'true' : undefined}
              aria-hidden="true"
            />
          )}
        </span>
      </button>

      {canExpand && open && (
        <div id={outputId} className="conversation-work-terminal">
          {presented.rawCommand && (
            <div className="conversation-work-terminal-bar">
              <code className="conversation-work-terminal-cmd" title={presented.rawCommand}>
                $ {presented.rawCommand}
              </code>
              <button
                type="button"
                className="conversation-work-terminal-copy"
                aria-label="复制输出"
                title={copied ? '已复制' : '复制输出'}
                onClick={handleCopy}
              >
                {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>
          )}
          {hasOutput && (
            <pre className="conversation-work-terminal-body my-scrollbar">
              {renderFormattedOutput(trimmedOutput, presented.category === 'search')}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

export function WorkTaskList({ entries }: { readonly entries: readonly ConversationTimelineWorkEntry[] }): JSX.Element {
  const compacted = compactWorkEntries(entries)
  return (
    <div className="conversation-work-task-list">
      {compacted.map(({ id, entry, count }) => {
        const presented = presentWorkEntry(entry)
        const chipText = presented.chip ?? (count > 1 ? `${count} 次` : undefined)
        const hasExpandableCommand =
          Boolean(entry.output?.trim())
          || (entry.exitCode !== undefined && entry.exitCode !== 0)
          || presented.category === 'command'
          || presented.isSearchNoMatch
          || Boolean(presented.rawCommand && presented.rawCommand !== chipText)

        if (hasExpandableCommand) {
          return (
            <WorkCommandTaskRow
              key={id}
              entry={entry}
              presented={presented}
              chipText={chipText}
            />
          )
        }
        return (
          <WorkLogRow
            key={id}
            data-state={presented.effectiveState}
            role="group"
            aria-label={`${presented.label}${chipText ? ` ${chipText}` : ''}，${STATE_LABELS[presented.effectiveState]}`}
            label={presented.label}
            chip={chipText}
            chipMono={presented.isMono}
            meta={presented.effectiveState === 'failed' ? '未通过' : presented.effectiveState === 'cancelled' ? '已取消' : undefined}
            icon={workEntryIcon(entry, { category: presented.category, state: presented.effectiveState })}
          />
        )
      })}
    </div>
  )
}

export function ReasoningDisclosureRow({
  text,
  streaming = false,
}: {
  readonly text: string
  readonly streaming?: boolean
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const headline = extractReasoningHeadline(text)
  const hasMoreBody = text.trim() !== headline
  return (
    <div className="conversation-reasoning-row" data-open={open ? 'true' : undefined}>
      <button
        type="button"
        className="conversation-work-summary-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        disabled={!hasMoreBody && !streaming}
        onClick={() => { if (hasMoreBody) setOpen(value => !value) }}
      >
        <span className="conversation-work-summary-icon" aria-hidden="true">
          <Brain size={14} />
        </span>
        <span className={clsx('conversation-work-summary-text', streaming && 'conversation-live-label')}>
          {headline}
        </span>
        {hasMoreBody && <ChevronRight className="conversation-work-chevron" size={13} aria-hidden="true" />}
      </button>
      {hasMoreBody && (
        <div id={panelId} className="conversation-work-collapse" data-open={open ? 'true' : 'false'}>
          <div className="conversation-work-collapse-inner">
            {open && (
              <div className="conversation-reasoning-body my-scrollbar">
                {text}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function WorkLogGroup({
  entries,
  open,
  onOpenChange,
  variant = 'standalone',
}: {
  readonly entries: readonly ConversationTimelineWorkEntry[]
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly variant?: 'standalone' | 'nested'
}): JSX.Element {
  const panelId = useId()
  const runningEntry = [...entries].reverse().find((entry) => entry.state === 'running')
  const runningPresented = runningEntry ? presentWorkEntry(runningEntry) : undefined
  const isRunning = Boolean(runningEntry)
  const { summary, category, hasFailure } = summarizeWorkEntries(entries)
  const heading = isRunning
    ? `正在${runningPresented?.label ?? '执行工具'}`
    : summary

  return (
    <div
      className="conversation-work-group"
      data-variant={variant}
      data-running={isRunning ? 'true' : undefined}
      data-failed={hasFailure ? 'true' : undefined}
      data-open={open ? 'true' : undefined}
    >
      <button
        type="button"
        className="conversation-work-summary-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => onOpenChange(!open)}
      >
        <span className="conversation-work-summary-icon" aria-hidden="true">
          {isRunning ? (
            <LoaderCircle size={14} className="conversation-work-spinner animate-spin motion-reduce:animate-none" />
          ) : hasFailure ? (
            <CircleAlert size={14} className="conversation-work-failed-icon" />
          ) : (
            categoryIcon(category)
          )}
        </span>
        <span className={isRunning ? 'conversation-live-label' : 'conversation-work-summary-text'}>
          {heading}
        </span>
        {isRunning && runningPresented?.chip && (
          <span className={clsx('conversation-work-arg-chip', runningPresented.isMono && 'conversation-work-arg-chip-mono')}>
            {runningPresented.chip}
          </span>
        )}
        {entries.length > 1 && (
          <span className="conversation-work-trigger-meta tabular-nums">{entries.length} 步</span>
        )}
        <ChevronRight className="conversation-work-chevron" size={13} aria-hidden="true" />
      </button>
      <div id={panelId} className="conversation-work-collapse" data-open={open ? 'true' : 'false'}>
        <div className="conversation-work-collapse-inner">
          {open && (
            <div className="conversation-work-detail-panel my-scrollbar">
              <WorkTaskList entries={entries} />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export function WorkLogDisclosure({
  label,
  workEntries = [],
  open,
  onOpenChange,
  children,
}: {
  readonly label: string
  readonly workEntries?: readonly ConversationTimelineWorkEntry[]
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly children: ReactNode
}) {
  const entriesId = useId()
  const fallbackSummary = workEntries.length > 0 ? summarizeWorkEntries(workEntries).summary : '查看执行过程'
  const primaryLabel = label || fallbackSummary
  return (
    <div className="conversation-work-fold" data-open={open ? 'true' : undefined}>
      <button
        type="button"
        className="conversation-work-trigger"
        aria-expanded={open}
        aria-controls={entriesId}
        onClick={() => onOpenChange(!open)}
      >
        <span className="conversation-work-trigger-label">{primaryLabel}</span>
        <ChevronRight className="conversation-work-chevron" size={13} aria-hidden="true" />
      </button>
      <div id={entriesId} className="conversation-work-collapse" data-open={open ? 'true' : 'false'}>
        <div className="conversation-work-collapse-inner">
          {open && <div className="conversation-work-trace">{children}</div>}
        </div>
      </div>
    </div>
  )
}
