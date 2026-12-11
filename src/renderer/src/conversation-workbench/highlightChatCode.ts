import { getSharedHighlighter, type SupportedLanguages } from '@pierre/diffs'
import { ByteBoundedLruCache, registerHiddenCacheCleaner } from '../utils/memory-hygiene'
import { READABLE_DIFF_THEME } from './readableDiffTheme'

type HighlightTokens = ReturnType<Awaited<ReturnType<typeof getSharedHighlighter>>['codeToTokens']>['tokens'] | undefined

const HIGHLIGHT_CACHE_MAX_ENTRIES = 128
const HIGHLIGHT_CACHE_MAX_BYTES = 16 * 1024 * 1024
const HIGHLIGHT_SINGLE_ITEM_MAX_BYTES = 1 * 1024 * 1024

function estimateHighlightEntryBytes(key: string, tokens: HighlightTokens): number {
  let bytes = key.length * 2 + 64
  if (!tokens) return bytes
  for (const line of tokens) {
    bytes += 64
    for (const token of line) {
      bytes += 96 + token.content.length * 2 + (token.color ? token.color.length * 2 : 0)
    }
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

export function clearChatCodeHighlightCache(): void {
  highlightCache.clear()
}

registerHiddenCacheCleaner('chat-code-highlight', clearChatCodeHighlightCache)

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
    const theme = appearance === 'light' ? READABLE_DIFF_THEME : 'pierre-dark'
    const lang = language.toLowerCase() as SupportedLanguages
    const highlighter = await getSharedHighlighter({
      themes: [READABLE_DIFF_THEME, 'pierre-dark'],
      langs: [lang],
      preferredHighlighter: 'shiki-js',
    })
    const { tokens } = highlighter.codeToTokens(code, { lang, theme })
    const rendered = tokens.map(line => line.map(token => token.content).join('')).join('\n')
    const result = rendered === code ? tokens : undefined
    highlightCache.set(key, result)
    return result
  })()

  inflight.set(key, work)
  try {
    return await work
  } finally {
    if (inflight.get(key) === work) inflight.delete(key)
  }
}
