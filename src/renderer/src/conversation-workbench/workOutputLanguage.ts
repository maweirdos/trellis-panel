import { getFiletypeFromFileName } from '@pierre/diffs'
import { bundledLanguagesInfo } from 'shiki/langs'

export interface WorkOutputPresentation {
  readonly id: string
  readonly name: string
  readonly formatted?: string
}

const VUE_BLOCK = /^\s*<(?:template|script|style)(?:\s|>)/im
const TYPE_DECLARATION = /^[ \t]*(?:export\s+)?(?:interface\s+[\w$]+\s*(?:extends\b|\{)|type\s+[\w$]+\s*=|(?:const|let|var)\s+[\w$]+\s*:\s*[\w$]+|import\s+type\s+)/m
const TYPED_ARGUMENT = /\(\s*[\w$]+\??:\s*[\w$]+[^()\n]{0,160}\)\s*(?:=>|\{)/
const JAVASCRIPT = /^\s*(?:export\s+)?(?:(?:const|let|var)\s+[\w$]+\s*=|(?:async\s+)?function\s+[\w$]+\s*\(|import\s+.+\s+from\s+['"])/m

function fileLanguage(file: string, output: string): string | undefined {
  const name = file.split(/[\\/]/).at(-1) ?? ''
  if (/\.(?:txt|log)$/i.test(name)) return undefined
  if (/\.(?:bat|cmd)$/i.test(name)) return 'bat'
  if (/\.svg$/i.test(name)) return 'xml'
  const language = getFiletypeFromFileName(name)
  const known = language === 'text' ? getFiletypeFromFileName(name.toLowerCase()) : language
  if (known !== 'text' && known !== 'vue') return known
  if (VUE_BLOCK.test(output)) return 'vue'
  if (TYPE_DECLARATION.test(output) || TYPED_ARGUMENT.test(output)) return 'typescript'
  if (JAVASCRIPT.test(output)) return 'javascript'
  if (/^\s*(?:async\s+)?def\s+\w+\([^)]*\)\s*(?:->[^:]+)?:/m.test(output)) return 'python'
  if (/^#!.*\b(?:ba|z|k)?sh\b/.test(output)) return 'shellscript'
  return known === 'vue' ? 'vue' : undefined
}

function indentJson(source: string): string | undefined {
  const tokens = source.match(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)
  if (!tokens || tokens.length > 4000) return undefined
  let result = ''
  let depth = 0
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === '{' || token === '[') {
      result += token
      if (tokens[index + 1] === '}' || tokens[index + 1] === ']') {
        result += tokens[++index]
        continue
      }
      if (++depth > 32) return undefined
      result += '\n' + '  '.repeat(depth)
    } else if (token === '}' || token === ']') {
      result += '\n' + '  '.repeat(--depth) + token
    } else if (token === ',') result += ',\n' + '  '.repeat(depth)
    else result += token === ':' ? ': ' : token
    if (result.length > 32_000) return undefined
  }
  return result
}

const MARKDOWN_FILE = /\.(?:md|mdx|markdown)$/i
const RG_OUTPUT_SAMPLE = /^(?:[A-Za-z]:)?[^\r\n:]{1,260}:\d+:/
const STACK_TRACE_SAMPLE = /^\s+at\s+\S+\s+\([^)]+:\d+:\d+\)/m
const MARKDOWN_HEADING = /^#{1,4}\s+\S/m
const MARKDOWN_LIST = /^(?:[-*+]\s+\S|\d+\.\s+\S)/m
const MARKDOWN_INLINE = /`[^`\n]{1,80}`|\*\*[^*\n]{1,80}\*\*|\[[^\]\n]{1,80}\]\([^)\n]{1,200}\)/

export interface PreparedWorkMarkdown {
  readonly meta: ReadonlyArray<readonly [string, string]>
  readonly body: string
}

const LEADING_FRONTMATTER = /^---[ \t]*\r?\n([\s\S]{1,1800}?)\r?\n---[ \t]*(?:\r?\n|$)/

function parseFrontmatterEntries(block: string): ReadonlyArray<readonly [string, string]> | null {
  const entries: Array<readonly [string, string]> = []
  let currentKey: string | null = null
  let currentVal = ''
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine.trim()) continue
    if (/^[ \t]+/.test(rawLine) && currentKey) {
      currentVal = `${currentVal} ${rawLine.trim()}`.trim()
      continue
    }
    const match = /^([a-zA-Z0-9_-]{1,32})\s*:\s*(.*)$/.exec(rawLine)
    if (!match) return null
    if (currentKey) entries.push([currentKey, stripQuotes(currentVal)])
    currentKey = match[1]
    currentVal = match[2].trim()
  }
  if (currentKey) entries.push([currentKey, stripQuotes(currentVal)])
  return entries.length > 0 ? entries : null
}

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Strips valid YAML frontmatter from Markdown tool output for comfortable prose rendering
 * without mutating the original output used by raw view, copy, and find.
 */
export function prepareWorkMarkdown(output: string): PreparedWorkMarkdown {
  const match = LEADING_FRONTMATTER.exec(output)
  if (!match) return { meta: [], body: output }
  const entries = parseFrontmatterEntries(match[1])
  if (!entries) return { meta: [], body: output }
  const rest = output.slice(match[0].length).replace(/^\r?\n+/, '')
  return { meta: entries, body: rest || output }
}

export function isMarkdownProseOutput(output: string, file?: string): boolean {
  if (!output || output.length > 32_000) return false
  const trimmed = output.trim()
  if (!trimmed) return false
  if (file) {
    if (MARKDOWN_FILE.test(file)) return true
    if (fileLanguage(file, output)) return false
  }
  if (/^\s*[[{]/.test(trimmed)) {
    try {
      JSON.parse(trimmed)
      return false
    } catch {
      // Not valid JSON; continue checking prose heuristics.
    }
  }
  if (/^diff --git .+\r?\n/.test(trimmed)) return false
  const sampleLines = trimmed.split(/\r?\n/).slice(0, 12)
  if (sampleLines.some(line => RG_OUTPUT_SAMPLE.test(line))) return false
  if (STACK_TRACE_SAMPLE.test(trimmed)) return false
  if (VUE_BLOCK.test(trimmed) || TYPE_DECLARATION.test(trimmed) || JAVASCRIPT.test(trimmed)) return false

  const hasHeading = MARKDOWN_HEADING.test(trimmed)
  const hasParagraphBreak = /\r?\n\s*\r?\n/.test(trimmed)
  const hasList = MARKDOWN_LIST.test(trimmed)
  const hasInline = MARKDOWN_INLINE.test(trimmed)
  if (hasHeading && (hasParagraphBreak || hasList || hasInline)) return true
  if (hasParagraphBreak && hasInline && trimmed.length >= 120) return true
  if (hasParagraphBreak && hasList && trimmed.length >= 120) return true
  return false
}

export function workOutputPresentation(output: string, file?: string): WorkOutputPresentation | undefined {
  if (!output || output.length > 32_000) return undefined
  let language = file ? fileLanguage(file, output) : undefined
  let formatted: string | undefined
  if ((!language || language === 'json') && /^\s*[[{]/.test(output)) {
    try {
      JSON.parse(output)
      language = 'json'
      const source = output.trim()
      if (source.length > 60 && !source.includes('\n')) formatted = indentJson(source)
    } catch {
      if (!language) return undefined
    }
  }
  if (!language && /^diff --git .+\r?\n/.test(output)) language = 'diff'
  if (!language) return undefined
  const grammar = bundledLanguagesInfo.find(info => info.id === language || info.aliases?.includes(language))
  return grammar && { id: grammar.id, name: grammar.name, formatted }
}
