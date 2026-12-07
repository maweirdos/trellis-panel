import { getSharedHighlighter, type SupportedLanguages } from '@pierre/diffs'
import { READABLE_DIFF_THEME } from './readableDiffTheme'

type HighlightTokens = ReturnType<Awaited<ReturnType<typeof getSharedHighlighter>>['codeToTokens']>['tokens'] | undefined

const HIGHLIGHT_CACHE_LIMIT = 128
const highlightCache = new Map<string, HighlightTokens>()
const inflight = new Map<string, Promise<HighlightTokens>>()

function cacheKey(code: string, language: string, appearance: 'light' | 'dark'): string {
  return `${appearance}\0${language.toLowerCase()}\0${code}`
}

export function peekCachedChatCodeHighlight(code: string, language: string, appearance: 'light' | 'dark'): { hit: true; tokens: HighlightTokens } | { hit: false } {
  const key = cacheKey(code, language, appearance)
  if (!highlightCache.has(key)) return { hit: false }
  const tokens = highlightCache.get(key)
  // LRU 刷新访问顺序
  highlightCache.delete(key)
  highlightCache.set(key, tokens)
  return { hit: true, tokens }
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
    highlightCache.delete(key)
    highlightCache.set(key, result)
    if (highlightCache.size > HIGHLIGHT_CACHE_LIMIT) {
      const oldest = highlightCache.keys().next().value
      if (oldest !== undefined) highlightCache.delete(oldest)
    }
    return result
  })()

  inflight.set(key, work)
  try {
    return await work
  } finally {
    if (inflight.get(key) === work) inflight.delete(key)
  }
}
