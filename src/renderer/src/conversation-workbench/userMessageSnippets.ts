export interface ExtractedUserSnippet {
  readonly id: string
  readonly kind: 'log' | 'code' | 'text'
  readonly title: string
  readonly language?: string
  readonly code: string
  readonly lineCount: number
  readonly preview?: string
}

export interface ExtractedUserMessage {
  readonly bodyText: string
  readonly snippets: readonly ExtractedUserSnippet[]
}

const SNIPPET_LINE_THRESHOLD = 5
const SNIPPET_CHAR_THRESHOLD = 320
const MAX_CAPTION_LENGTH = 120
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/
const ADJACENT_LIST_CAPTION_RE = /^[ \t]*(?:[-*+]|\d+\.)[ \t]+(.+)$/
const ADJACENT_HEADING_CAPTION_RE = /^[ \t]*#{1,6}[ \t]+(.+)$/
const LOG_LANGUAGE_RE = /^(?:log|logs|output|console|shell|sh|bash|zsh|pwsh|powershell|stderr|stdout)$/i
const PLAIN_LANGUAGE_RE = /^(?:text|txt|plain)$/i
const SCOPE_PREFIX_RE = /^\[([^\]]+)\]\s+(.+)$/
const LOG_CONTENT_SIGNAL_RE = /(?:退出码|exit\s+(?:code|status)\s+\d+|ELIFECYCLE|ERR_[A-Z_]+|\b\d+\s+problems?\s*\(|\berror\s+TS\d+\b|\b\w*(?:Exception|Error)\s*:)/i
const ANSI_ESCAPE_RE = new RegExp(String.raw`\u001b\[[0-9;]*[A-Za-z]`, 'gu')

const LOG_SUMMARY_PATTERNS = [
  /\b\d+\s+problems?\s*\([^)]*\)/i,
  /\bFound\s+\d+\s+errors?\b/i,
  /\b(?:Test Files|Tests)\s+.*\bfailed\b/i,
  /\b\d+\s+failed(?:,\s*\d+\s+passed)?\b/i,
  /\berror:\s+could not compile\b/i,
] as const

const LOG_ERROR_PATTERNS = [
  /\berror\s+TS\d+\b/i,
  /\b\w*(?:Exception|Error)\s*:/,
  /\b\d+:\d+\s+error\b/i,
  /^FAIL\s+\S+/,
  /\berror\b/i,
  /\bFAILED\b/,
  /[✖✗✘×]/,
] as const

function isTrivialLine(line: string): boolean {
  return !line || line === '…' || line === '...' || /^[-=_~─━]{3,}$/.test(line)
}

function isRunnerWrapperNoise(line: string): boolean {
  return (
    /^ELIFECYCLE\b/i.test(line)
    || /^Exit status \d+/i.test(line)
    || /^Command failed with exit code \d+/i.test(line)
    || /^WARN\s+Local package\.json exists\b/i.test(line)
    || /^npm ERR!\s*(?:Lifecycle|code|path|command|errno|A complete log)/i.test(line)
    || /^ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL\b/i.test(line)
    || /^\S+\s+(?:lint|test|build|check|typecheck):\s+Failed\s*$/i.test(line)
    || /^[A-Za-z]:\\[^\s]+:$/.test(line)
    || /^\/[^\s]+:$/.test(line)
    || /^at\s+\S+/.test(line)
  )
}

function countLines(code: string): number {
  const trimmed = code.replace(/\r?\n$/, '')
  if (!trimmed) return 0
  const lines = trimmed.split(/\r?\n/)
  const first = lines[0]?.trim()
  if (lines.length > 1 && (first === '…' || first === '...')) {
    return lines.length - 1
  }
  return lines.length
}

function formatSnippetTitle(rawTitle: string): string {
  const unwrapped = rawTitle
    .trim()
    .replace(/^`([^`]+)`$/, '$1')
    .replace(/[：:]\s*$/, '')
    .trim()
  const scopeMatch = SCOPE_PREFIX_RE.exec(unwrapped)
  if (!scopeMatch) return unwrapped
  return `${scopeMatch[1].trim()} · ${scopeMatch[2].trim()}`
}

/**
 * Only absorbs a directly attached list-item or heading label on the immediately preceding
 * line (zero blank lines in between), never swallowing ordinary user conversational sentences.
 */
function popAdjacentBlockCaption(keptLines: string[]): string | undefined {
  if (keptLines.length === 0) return undefined
  const prev = keptLines[keptLines.length - 1]
  if (!prev || !prev.trim()) return undefined
  const match = ADJACENT_LIST_CAPTION_RE.exec(prev) ?? ADJACENT_HEADING_CAPTION_RE.exec(prev)
  if (!match) return undefined
  const candidate = match[1].trim()
  if (!candidate || candidate.length > MAX_CAPTION_LENGTH) return undefined
  keptLines.pop()
  return formatSnippetTitle(candidate)
}

function extractPreview(code: string, kind: ExtractedUserSnippet['kind']): string | undefined {
  const cleaned = code.replace(ANSI_ESCAPE_RE, '').trim()
  if (!cleaned) return undefined
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => !isTrivialLine(line))
  if (lines.length === 0) return undefined

  if (kind === 'code') return lines[0]

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!isRunnerWrapperNoise(lines[i]) && LOG_SUMMARY_PATTERNS.some((pattern) => pattern.test(lines[i]))) {
      return lines[i]
    }
  }
  for (const line of lines) {
    if (!isRunnerWrapperNoise(line) && LOG_ERROR_PATTERNS.some((pattern) => pattern.test(line))) {
      return line
    }
  }
  return lines.find((line) => !isRunnerWrapperNoise(line)) ?? lines[0]
}

function classifySnippet(
  rawInfo: string,
  code: string,
  adjacentCaption?: string,
): {
  readonly kind: ExtractedUserSnippet['kind']
  readonly language?: string
  readonly title: string
} {
  const trimmed = rawInfo.trim()
  const spaceIndex = trimmed.search(/\s/)
  const token = spaceIndex >= 0 ? trimmed.slice(0, spaceIndex) : trimmed
  const meta = spaceIndex >= 0 ? trimmed.slice(spaceIndex + 1).trim() : ''
  const explicitTitle = meta ? formatSnippetTitle(meta) : adjacentCaption
  const looksLikeLog = LOG_CONTENT_SIGNAL_RE.test(explicitTitle ?? '') || LOG_CONTENT_SIGNAL_RE.test(code)

  if (!token || PLAIN_LANGUAGE_RE.test(token)) {
    return {
      kind: looksLikeLog ? 'log' : 'text',
      language: undefined,
      title: explicitTitle || (looksLikeLog ? '日志' : '文本片段'),
    }
  }
  if (LOG_LANGUAGE_RE.test(token)) {
    return {
      kind: 'log',
      language: undefined,
      title: explicitTitle || '日志',
    }
  }
  return {
    kind: 'code',
    language: token,
    title: explicitTitle || token,
  }
}

/**
 * Universally lifts tall fenced code/log blocks (> 5 lines or > 320 chars) out of any
 * user message into clean attachment chips displayed above the user bubble, while leaving
 * short inline snippets and surrounding user prose untouched.
 */
export function extractUserMessageSnippets(text: string): ExtractedUserMessage {
  if (!text || (!text.includes('```') && !text.includes('~~~'))) {
    return { bodyText: text, snippets: [] }
  }

  const lines = text.split(/\r?\n/)
  const keptLines: string[] = []
  const snippets: ExtractedUserSnippet[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index]
    const openMatch = FENCE_OPEN_RE.exec(line)
    if (!openMatch) {
      keptLines.push(line)
      index += 1
      continue
    }

    const fence = openMatch[1]
    const fenceChar = fence[0]
    const fenceLen = fence.length
    const info = openMatch[2] ?? ''
    if (fenceChar === '`' && info.includes('`')) {
      keptLines.push(line)
      index += 1
      continue
    }

    const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar === '~' ? '~' : '`'}{${fenceLen},}[ \\t]*$`)
    const bodyLines: string[] = []
    let cursor = index + 1
    let closed = false
    while (cursor < lines.length) {
      if (closeRe.test(lines[cursor])) {
        closed = true
        cursor += 1
        break
      }
      bodyLines.push(lines[cursor])
      cursor += 1
    }

    if (!closed) {
      keptLines.push(...lines.slice(index))
      break
    }

    const code = bodyLines.join('\n').replace(ANSI_ESCAPE_RE, '').replace(/^\n+|\n+$/g, '')
    const lineCount = countLines(code)
    if (lineCount > SNIPPET_LINE_THRESHOLD || code.length > SNIPPET_CHAR_THRESHOLD) {
      const adjacentCaption = popAdjacentBlockCaption(keptLines)
      const { kind, language, title } = classifySnippet(info, code, adjacentCaption)
      snippets.push({
        id: `snippet-${snippets.length}`,
        kind,
        title,
        ...(language ? { language } : {}),
        code,
        lineCount,
        preview: extractPreview(code, kind),
      })
    } else {
      keptLines.push(...lines.slice(index, cursor))
    }
    index = cursor
  }

  if (snippets.length === 0) {
    return { bodyText: text, snippets: [] }
  }

  const bodyText = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { bodyText, snippets }
}
