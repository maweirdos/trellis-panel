import {
  BookOpen,
  BookOpenText,
  Braces,
  Code2,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Globe,
  Layers,
  PanelsTopLeft,
  ScrollText,
  StickyNote
} from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import type {
  KbCollection,
  KbDocumentFormat,
  KbSearchHighlight,
  KbSourceKind
} from '@shared/kb-v2'

/** 中间省略截断长路径与哈希，保留前后端关键特征（DESIGN.md §2.2）。 */
export function middleTruncate(value: string, maxLen = 42): string {
  if (!value || value.length <= maxLen) return value
  const keepHead = Math.max(8, Math.floor((maxLen - 3) * 0.45))
  const keepTail = Math.max(8, maxLen - 3 - keepHead)
  return `${value.slice(0, keepHead)}…${value.slice(value.length - keepTail)}`
}

/** 仅允许本机文件系统路径调用系统文件管理器，排除 http(s) / 自定义 URI 协议。 */
export function isLocalFileUri(uri: string | null | undefined): uri is string {
  if (!uri) return false
  const trimmed = uri.trim()
  if (!trimmed) return false
  return !/^https?:\/\//i.test(trimmed) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
}

export type KbFormatIconTone = 'danger' | 'info' | 'success' | 'warning' | 'violet' | 'neutral'

/** 克制的低饱和文件格式色调映射，消费语义文字令牌，严控全屏点睛色比例。 */
export function formatDocTone(format: KbDocumentFormat): KbFormatIconTone {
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

export function formatDocIcon(format: KbDocumentFormat, size = 15): JSX.Element {
  switch (format) {
    case 'spec':
      return <BookOpenText size={size} aria-hidden="true" />
    case 'code':
      return <Code2 size={size} aria-hidden="true" />
    case 'json':
      return <Braces size={size} aria-hidden="true" />
    case 'xlsx':
    case 'csv':
      return <FileSpreadsheet size={size} aria-hidden="true" />
    case 'html':
      return <Globe size={size} aria-hidden="true" />
    case 'creation':
      return <PanelsTopLeft size={size} aria-hidden="true" />
    case 'material':
      return <ScrollText size={size} aria-hidden="true" />
    case 'pdf':
    case 'docx':
      return <FileText size={size} aria-hidden="true" />
    case 'md':
      return <StickyNote size={size} aria-hidden="true" />
    default:
      return <FileCode2 size={size} aria-hidden="true" />
  }
}

export function collectionIcon(collection: Pick<KbCollection, 'sourceKind' | 'scope'>, size = 15): JSX.Element {
  switch (collection.sourceKind) {
    case 'trellis-spec':
      return <BookOpenText size={size} aria-hidden="true" />
    case 'project-folder':
      return <FolderOpen size={size} aria-hidden="true" />
    case 'team-material':
      return <ScrollText size={size} aria-hidden="true" />
    case 'creation':
      return <PanelsTopLeft size={size} aria-hidden="true" />
    case 'url':
      return <Globe size={size} aria-hidden="true" />
    case 'note':
      return <StickyNote size={size} aria-hidden="true" />
    default:
      return collection.scope === 'team'
        ? <Layers size={size} aria-hidden="true" />
        : <BookOpen size={size} aria-hidden="true" />
  }
}

export function sourceKindLabel(kind: KbSourceKind): string {
  switch (kind) {
    case 'upload': return '导入'
    case 'note': return '笔记'
    case 'url': return '网页'
    case 'project-folder': return '项目'
    case 'trellis-spec': return '规范'
    case 'team-material': return '发布版'
    case 'creation': return '产物'
    case 'external-weknora': return 'WeKnora'
  }
}

/** 预览 Markdown 时剥离前置 YAML frontmatter（编辑态保留原文）。 */
export function stripMarkdownFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+|^---\r?\n[\s\S]*?\r?\n---$/, '')
}

/** 渲染带高亮区间的命中片段（先合并重叠/相邻区间，支持 highlights 区间或关键词回退）。 */
export function renderHighlightedSnippet(
  text: string,
  highlights: readonly KbSearchHighlight[] | undefined,
  fallbackQuery?: string
): ReactNode {
  if (!text) return null
  if (highlights && highlights.length > 0) {
    const sorted = [...highlights]
      .filter((h) => h.end > h.start && h.start >= 0 && h.start < text.length)
      .sort((a, b) => a.start - b.start || a.end - b.end)
    const merged: KbSearchHighlight[] = []
    for (const span of sorted) {
      const start = Math.max(0, span.start)
      const end = Math.min(text.length, span.end)
      if (end <= start) continue
      const prev = merged[merged.length - 1]
      if (prev && start <= prev.end) {
        prev.end = Math.max(prev.end, end)
      } else {
        merged.push({ start, end })
      }
    }
    if (merged.length > 0) {
      const nodes: ReactNode[] = []
      let cursor = 0
      merged.forEach((span, idx) => {
        if (span.start > cursor) nodes.push(<span key={`t-${idx}`}>{text.slice(cursor, span.start)}</span>)
        if (span.end > span.start) nodes.push(<mark key={`m-${idx}`} className="kb2-mark">{text.slice(span.start, span.end)}</mark>)
        cursor = span.end
      })
      if (cursor < text.length) nodes.push(<span key="tail">{text.slice(cursor)}</span>)
      return nodes
    }
  }
  const tokens = (fallbackQuery ?? '').trim().split(/\s+/).filter((t) => t.length >= 2)
  if (!tokens.length) return text
  const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'))
  return parts.map((part, idx) =>
    idx % 2 === 1 ? <mark key={idx} className="kb2-mark">{part}</mark> : <span key={idx}>{part}</span>
  )
}

export interface TocHeading {
  level: number
  text: string
  line: number
}

/** 从 Markdown 正文提取 H1–H6 目录大纲（忽略 YAML frontmatter 与围栏代码块内 # 注释）。 */
export function extractTocHeadings(markdown: string): TocHeading[] {
  const headings: TocHeading[] = []
  const lines = markdown.split(/\r?\n/)
  let startIndex = 0
  if (lines[0]?.trim() === '---') {
    for (let j = 1; j < lines.length; j += 1) {
      if (lines[j].trim() === '---') {
        startIndex = j + 1
        break
      }
    }
  }
  let inFence = false
  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
    if (match) {
      headings.push({ level: match[1].length, text: match[2].trim(), line: i + 1 })
    }
  }
  return headings
}

export function scoreToSignalLevel(score: number): 0 | 1 | 2 | 3 {
  if (score >= 0.72) return 3
  if (score >= 0.42) return 2
  if (score >= 0.16) return 1
  return 0
}

export function scoreToPercent(score: number): number {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(score) ? score : 0))
  return Math.round(clamped * 100)
}
