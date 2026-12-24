import type { ConversationTimelineRow } from './threadProjectionModel'

const HIGHLIGHT_ALL_KEY = 'crux-thread-find'
const HIGHLIGHT_ACTIVE_KEY = 'crux-thread-find-active'
const MAX_HIGHLIGHT_RANGES = 400

export interface ThreadFindMatch {
  readonly rowId: string
  readonly entryId?: string
}

export function findThreadMatches(rows: readonly ConversationTimelineRow[], query: string): ThreadFindMatch[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const includes = (text?: string): boolean => Boolean(text?.toLowerCase().includes(needle))
  const matches = (entry: ConversationTimelineRow): boolean => {
    if (entry.kind === 'message') return includes(entry.message.text)
    if (entry.kind === 'inherited-message') return includes(entry.message.text)
    if (entry.kind === 'reasoning') return includes(entry.text)
    if (entry.kind === 'work') return includes(entry.text) || includes(entry.detail) || includes(entry.output)
    if (entry.kind === 'notice') return includes(entry.title)
    if (entry.kind === 'plan') {
      return entry.item.type === 'proposed_plan' ? includes(entry.item.markdown)
        : includes(entry.item.explanation) || entry.item.steps.some(step => includes(step.text))
    }
    return false
  }
  const results: ThreadFindMatch[] = []
  for (const row of rows) {
    if (row.kind === 'work-fold' || row.kind === 'work-group') {
      for (const entry of row.entries) {
        if (matches(entry)) results.push({ rowId: row.id, entryId: entry.id })
      }
    } else if (matches(row)) results.push({ rowId: row.id })
  }
  return results
}

function supportsCustomHighlights(): boolean {
  return (
    typeof window !== 'undefined'
    && typeof Highlight !== 'undefined'
    && typeof CSS !== 'undefined'
    && 'highlights' in CSS
    && CSS.highlights !== undefined
  )
}

function isSkippableTextNode(node: Text): boolean {
  const parent = node.parentElement
  if (!parent) return true
  if (parent.closest('button:not(.conversation-work-cmd-trigger, .conversation-work-summary-trigger, .conversation-user-snippet-chip), input, textarea, select, script, style, .sr-only, .conversation-sr-only, [aria-hidden="true"]')) {
    return true
  }
  return false
}

export function clearThreadFindHighlights(): void {
  if (!supportsCustomHighlights()) return
  CSS.highlights.delete(HIGHLIGHT_ALL_KEY)
  CSS.highlights.delete(HIGHLIGHT_ACTIVE_KEY)
}

export function collectThreadFindRanges(
  container: HTMLElement,
  query: string,
  activeRowId: string | null,
): { readonly allRanges: Range[]; readonly activeRanges: Range[] } {
  const needle = query.trim().toLowerCase()
  if (!needle) return { allRanges: [], activeRanges: [] }

  const allRanges: Range[] = []
  const activeRanges: Range[] = []
  const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-conversation-row-id]'))
  const activeIndex = rows.findIndex(row => row.dataset.conversationRowId === activeRowId)
  const activeRow = rows[activeIndex]
  const activeScope = activeRow?.querySelector<HTMLElement>('[data-find-entry]') ?? activeRow
  if (activeScope) {
    if (activeScope === activeRow) rows.splice(activeIndex, 1)
    rows.unshift(activeScope)
  }

  for (const row of rows) {
    if (allRanges.length + activeRanges.length >= MAX_HIGHLIGHT_RANGES) break
    const isActive = row === activeScope
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    let current = walker.nextNode()
    while (current) {
      if (allRanges.length + activeRanges.length >= MAX_HIGHLIGHT_RANGES) break
      const textNode = current as Text
      const value = textNode.nodeValue
      const alreadyVisited = !isActive && row === activeRow && activeScope?.contains(textNode)
      if (value && !alreadyVisited && !isSkippableTextNode(textNode)) {
        const lower = value.toLowerCase()
        let start = lower.indexOf(needle)
        while (start !== -1 && allRanges.length + activeRanges.length < MAX_HIGHLIGHT_RANGES) {
          const range = document.createRange()
          range.setStart(textNode, start)
          range.setEnd(textNode, start + needle.length)
          if (isActive) activeRanges.push(range)
          else allRanges.push(range)
          start = lower.indexOf(needle, start + needle.length)
        }
      }
      current = walker.nextNode()
    }
  }

  return { allRanges, activeRanges }
}

export function applyThreadFindHighlights(
  container: HTMLElement | null,
  query: string,
  activeRowId: string | null,
  reveal = false,
): number {
  if (!supportsCustomHighlights()) return 0
  if (!container || !query.trim()) {
    clearThreadFindHighlights()
    return 0
  }
  const { allRanges, activeRanges } = collectThreadFindRanges(container, query, activeRowId)
  const primary = activeRanges.find(range => {
    const label = range.startContainer.parentElement?.closest('.conversation-work-cmd-name, .conversation-work-arg-chip, .conversation-work-summary-text')
    return !label || range.getBoundingClientRect().right <= label.getBoundingClientRect().right
  }) ?? activeRanges[0]
  const otherRanges = allRanges.concat(activeRanges.filter(range => range !== primary))
  if (otherRanges.length > 0) CSS.highlights.set(HIGHLIGHT_ALL_KEY, new Highlight(...otherRanges))
  else CSS.highlights.delete(HIGHLIGHT_ALL_KEY)
  if (primary) CSS.highlights.set(HIGHLIGHT_ACTIVE_KEY, new Highlight(primary))
  else CSS.highlights.delete(HIGHLIGHT_ACTIVE_KEY)
  if (reveal && primary) revealFindMatch(container, primary)
  return allRanges.length + activeRanges.length
}

function revealFindMatch(container: HTMLElement, match: Range): void {
  let parent = match.startContainer.parentElement
  while (parent && parent !== container) {
    if (parent.matches('.conversation-work-terminal pre, .conversation-work-detail-panel, .conversation-reasoning-body, .conversation-work-arg-chip, .conversation-work-summary-text')) {
      centerMatchIfOutside(parent, match, 0)
    }
    parent = parent.parentElement
  }
  centerMatchIfOutside(container, match, 16)
}

function centerMatchIfOutside(viewport: HTMLElement, match: Range, inset: number): void {
  const bounds = viewport.getBoundingClientRect()
  const rect = match.getClientRects()[0]
  if (!rect) return
  if (rect.top < bounds.top + inset || rect.bottom > bounds.bottom - inset) {
    viewport.scrollTop += rect.top - bounds.top - (viewport.clientHeight - rect.height) / 2
  }
  if (rect.left < bounds.left || rect.right > bounds.right) {
    viewport.scrollLeft += rect.left - bounds.left - (viewport.clientWidth - rect.width) / 2
  }
}

/** 自动展开命中的折叠容器，让查找跳转后的命中词立即可见。 */
export function unfoldRowDetails(container: HTMLElement | null, rowId: string | null): void {
  if (!container || !rowId) return
  const row = container.querySelector<HTMLElement>(`[data-conversation-row-id="${CSS.escape(rowId)}"]`)
  if (!row) return
  const scope = row.querySelector<HTMLElement>('[data-find-entry]') ?? row
  for (const details of scope.querySelectorAll<HTMLDetailsElement>('details:not([open])')) {
    details.open = true
  }
}
