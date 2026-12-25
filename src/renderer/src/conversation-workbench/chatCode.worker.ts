import { createHighlighterCore, type LanguageRegistration, type ThemeRegistration } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

export interface HighlightRequest {
  id: number
  code: string
  lang: string
  theme: string
  grammar?: LanguageRegistration[]
  palette?: ThemeRegistration
}

export interface HighlightResponse {
  id: number
  tokens?: Map<string, number[]>
}

const highlighter = createHighlighterCore({ engine: createJavaScriptRegexEngine() })

self.onmessage = async ({ data }: MessageEvent<HighlightRequest>) => {
  const { id, code, lang, theme, grammar, palette } = data
  const response: HighlightResponse = { id }
  try {
    const core = await highlighter
    if (grammar) core.loadLanguageSync(grammar)
    if (palette) core.loadThemeSync(palette)
    const { tokens } = core.codeToTokens(code, { lang, theme })
    const ranges = new Map<string, number[]>()
    let offset = 0
    for (const line of tokens) {
      for (const { content, color } of line) {
        if (!code.startsWith(content, offset)) throw new Error('Code token mismatch')
        if (color && content.trim()) {
          const positions = ranges.get(color) ?? []
          positions.push(offset, offset + content.length)
          ranges.set(color, positions)
        }
        offset += content.length
      }
      if (code.startsWith('\r\n', offset)) offset += 2
      else if (code[offset] === '\n') offset++
    }
    if (offset === code.length) response.tokens = ranges
  } catch {
    response.tokens = undefined
  }
  self.postMessage(response)
}
