import type { JSX, ReactNode } from 'react'
import type { Components } from 'react-markdown'
import {
  ArrowUpRight,
  BookMarked,
  Code2,
  FileCode2,
  FileJson2,
  FileSpreadsheet,
  FileText,
  Globe,
  Sparkles,
  Stamp
} from 'lucide-react'
import {
  kbFormatLabel,
  kbStatusLabel,
  type KbDocumentFormat,
  type KbDocumentStatus,
  type KbRetrievalMode,
  type KbSearchHighlight
} from '@shared/kb-v2'

export const safeMarkdownLink = (url: string): boolean => /^https?:\/\//i.test(url)

export const kbMarkdownComponents: Components = {
  a: ({ href, children }) =>
    safeMarkdownLink(href ?? '') ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
        <ArrowUpRight size={12} aria-hidden="true" />
      </a>
    ) : (
      <span>{children}</span>
    ),
  img: ({ alt }) => <span className="text-my-xs text-my-tertiary">[图: {alt || '图片'}]</span>
}

export type TwKbFormatTone = 'danger' | 'info' | 'success' | 'warning' | 'violet' | 'neutral'

export function kbFormatTone(format: KbDocumentFormat): TwKbFormatTone {
  switch (format) {
    case 'pdf':
      return 'danger'
    case 'docx':
    case 'html':
      return 'info'
    case 'xlsx':
    case 'csv':
      return 'success'
    case 'spec':
    case 'material':
      return 'warning'
    case 'code':
    case 'json':
    case 'creation':
      return 'violet'
    default:
      return 'neutral'
  }
}

export function kbFormatIcon(format: KbDocumentFormat, size = 15): JSX.Element {
  switch (format) {
    case 'code':
      return <Code2 size={size} aria-hidden="true" />
    case 'json':
      return <FileJson2 size={size} aria-hidden="true" />
    case 'xlsx':
    case 'csv':
      return <FileSpreadsheet size={size} aria-hidden="true" />
    case 'html':
      return <Globe size={size} aria-hidden="true" />
    case 'spec':
      return <BookMarked size={size} aria-hidden="true" />
    case 'creation':
      return <Sparkles size={size} aria-hidden="true" />
    case 'material':
      return <Stamp size={size} aria-hidden="true" />
    case 'md':
      return <FileCode2 size={size} aria-hidden="true" />
    default:
      return <FileText size={size} aria-hidden="true" />
  }
}

export function kbModeShortLabel(mode: KbRetrievalMode): string {
  switch (mode) {
    case 'hybrid':
      return '混合'
    case 'semantic':
      return '语义'
    case 'lexical':
      return '精确'
  }
}

export function kbShortFormat(format: KbDocumentFormat): string {
  return kbFormatLabel(format)
}

export function kbShortStatus(status: KbDocumentStatus): string {
  return kbStatusLabel(status)
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function formatCompactTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}小时前`
  const d = new Date(ts)
  const now = new Date()
  if (d.getFullYear() === now.getFullYear()) {
    return `${d.getMonth() + 1}/${d.getDate()}`
  }
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

export function truncateMiddle(value: string, head = 8, tail = 6): string {
  if (value.length <= head + tail + 1) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

export function renderHighlightedSnippet(snippet: string, highlights: KbSearchHighlight[]): ReactNode {
  if (!highlights.length) return snippet
  const sorted = [...highlights]
    .filter((h) => h.start >= 0 && h.end > h.start && h.start < snippet.length)
    .sort((a, b) => a.start - b.start)
  if (!sorted.length) return snippet
  const nodes: ReactNode[] = []
  let cursor = 0
  for (let i = 0; i < sorted.length; i++) {
    const h = sorted[i]
    const start = Math.max(h.start, cursor)
    const end = Math.min(h.end, snippet.length)
    if (start > cursor) nodes.push(snippet.slice(cursor, start))
    if (end > start) {
      nodes.push(
        <mark key={`${start}-${end}-${i}`} className="tw-kb-mark">
          {snippet.slice(start, end)}
        </mark>
      )
      cursor = end
    }
  }
  if (cursor < snippet.length) nodes.push(snippet.slice(cursor))
  return nodes
}

export function scoreToSignalLevel(score: number): 0 | 1 | 2 | 3 {
  if (score >= 0.72) return 3
  if (score >= 0.42) return 2
  if (score >= 0.15) return 1
  return 0
}

export function stripMarkdownFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n+|$)/, '')
}
