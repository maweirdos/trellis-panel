import { getResolvedOrResolveLanguage, getResolvedOrResolveTheme, type SupportedLanguages } from '@pierre/diffs'
import { ByteBoundedLruCache, registerHiddenCacheCleaner } from '../utils/memory-hygiene'
import { READABLE_CODE_DARK_THEME, READABLE_DIFF_THEME } from './readableDiffTheme'
import ChatCodeWorker from './chatCode.worker?worker'
import type { HighlightRequest, HighlightResponse } from './chatCode.worker'

type HighlightTokens = HighlightResponse['tokens']

const HIGHLIGHT_CACHE_MAX_ENTRIES = 128
const HIGHLIGHT_CACHE_MAX_BYTES = 16 * 1024 * 1024
const HIGHLIGHT_SINGLE_ITEM_MAX_BYTES = 1 * 1024 * 1024

function estimateHighlightEntryBytes(key: string, tokens: HighlightTokens): number {
  let bytes = key.length * 2 + 64
  if (!tokens) return bytes
  for (const [color, positions] of tokens) {
    bytes += 96 + color.length * 2 + positions.length * 8
  }
  return bytes
}

const highlightCache = new ByteBoundedLruCache<string, HighlightTokens>({
  maxEntries: HIGHLIGHT_CACHE_MAX_ENTRIES,
  maxBytes: HIGHLIGHT_CACHE_MAX_BYTES,
  maxItemBytes: HIGHLIGHT_SINGLE_ITEM_MAX_BYTES,
  estimateBytes: estimateHighlightEntryBytes,
})
const inflight = new Map<string, Promise<HighlightTokens>>()
const pendingJobs = new Map<number, (tokens: HighlightTokens) => void>()
const sentLanguages = new Set<string>()
const sentThemes = new Set<string>()
let worker: Worker | undefined
let jobId = 0

function releaseWorker(): void {
  worker?.terminate()
  worker = undefined
  sentLanguages.clear()
  sentThemes.clear()
  for (const resolve of pendingJobs.values()) resolve(undefined)
  pendingJobs.clear()
}

function runHighlight(request: HighlightRequest): Promise<HighlightTokens> {
  if (!worker) {
    worker = new ChatCodeWorker()
    worker.onmessage = ({ data }: MessageEvent<HighlightResponse>) => {
      pendingJobs.get(data.id)?.(data.tokens)
      pendingJobs.delete(data.id)
    }
    worker.onerror = worker.onmessageerror = releaseWorker
  }
  worker.postMessage({
    ...request,
    grammar: sentLanguages.has(request.lang) ? undefined : request.grammar,
    palette: sentThemes.has(request.theme) ? undefined : request.palette,
  })
  sentLanguages.add(request.lang)
  sentThemes.add(request.theme)
  return new Promise(resolve => pendingJobs.set(request.id, resolve))
}

export function clearChatCodeHighlightCache(): void {
  releaseWorker()
  highlightCache.clear()
}

registerHiddenCacheCleaner('chat-code-highlight', clearChatCodeHighlightCache, { onPressure: clearChatCodeHighlightCache })

const registeredThemes = new Set<string>()

function registerPalette(theme: string, palette: NonNullable<HighlightRequest['palette']>): void {
  if (registeredThemes.has(theme)) return
  const colors = new Set((palette.settings ?? palette.tokenColors ?? []).map(rule => rule.settings.foreground?.toUpperCase()))
  const sheet = new CSSStyleSheet()
  const rules: string[] = []
  for (const color of colors) {
    if (!color || !/^#[\dA-F]{6}(?:[\dA-F]{2})?$/.test(color)) continue
    rules.push(`code::highlight(crux-code-${color.slice(1)}) { color: ${color} }`)
  }
  sheet.replaceSync(rules.join('\n'))
  document.adoptedStyleSheets.push(sheet)
  registeredThemes.add(theme)
}

export function paintChatCode(text: Text, tokens: NonNullable<HighlightTokens>): () => void {
  const element = text.parentElement
  const painted = new Map<string, StaticRange[]>()
  for (const [color, positions] of tokens) {
    const name = `crux-code-${color.slice(1).toUpperCase()}`
    const ranges: StaticRange[] = []
    for (let index = 0; index < positions.length; index += 2) {
      ranges.push(new StaticRange({
        startContainer: text, startOffset: positions[index],
        endContainer: text, endOffset: positions[index + 1],
      }))
    }
    const existing = CSS.highlights.get(name)
    if (existing) {
      for (const range of ranges) existing.add(range)
    } else {
      const highlight = new Highlight(...ranges)
      highlight.priority = -1
      CSS.highlights.set(name, highlight)
    }
    painted.set(name, ranges)
  }
  element?.toggleAttribute('data-chat-syntax-highlighted', painted.size > 0)
  return () => {
    element?.removeAttribute('data-chat-syntax-highlighted')
    for (const [name, ranges] of painted) {
      const highlight = CSS.highlights.get(name)
      if (!highlight) continue
      for (const range of ranges) highlight.delete(range)
      if (highlight.size === 0) CSS.highlights.delete(name)
    }
  }
}

function cacheKey(code: string, language: string, appearance: 'light' | 'dark'): string {
  return `${appearance}\0${language.toLowerCase()}\0${code}`
}

export function peekCachedChatCodeHighlight(code: string, language: string, appearance: 'light' | 'dark'): { hit: true; tokens: HighlightTokens } | { hit: false } {
  const cached = highlightCache.get(cacheKey(code, language, appearance))
  return cached.hit ? { hit: true, tokens: cached.value } : { hit: false }
}

export async function highlightChatCode(code: string, language: string, appearance: 'light' | 'dark'): Promise<HighlightTokens> {
  const key = cacheKey(code, language, appearance)
  const cached = peekCachedChatCodeHighlight(code, language, appearance)
  if (cached.hit) return cached.tokens
  const pending = inflight.get(key)
  if (pending) return pending

  const work = (async (): Promise<HighlightTokens> => {
    const theme = appearance === 'light' ? READABLE_DIFF_THEME : READABLE_CODE_DARK_THEME
    const lang = language.toLowerCase() as SupportedLanguages
    if (lang === 'text' || lang === 'ansi') return undefined
    const [grammar, palette] = await Promise.all([
      getResolvedOrResolveLanguage(lang),
      getResolvedOrResolveTheme(theme, 'shiki-js'),
    ])
    if (!palette.textmate) return undefined
    registerPalette(theme, palette.textmate)
    const result = await runHighlight({ id: ++jobId, code, lang, theme, grammar: grammar.data, palette: palette.textmate })
    if (result) highlightCache.set(key, result)
    return result
  })()

  inflight.set(key, work)
  try {
    return await work
  } finally {
    if (inflight.get(key) === work) inflight.delete(key)
  }
}
