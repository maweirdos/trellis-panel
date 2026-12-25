import { aiChat } from '@main/services/ai'
import { getSettings } from '@main/services/store'
import {
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechCustomWordEntry,
  type SpeechPostProcessingPrompt,
} from '@shared/speech'

/**
 * transcribe.cpp accepts a language only when it equals an entry of the GGUF's
 * `general.languages` byte for byte. "auto" omits the hint.
 */
export function nativeSpeechLanguage(
  advertised: readonly string[],
  language: string,
): string | undefined {
  if (language === 'auto') return undefined
  const tag = (value: string) => value.toLowerCase().replaceAll('_', '-')
  const wanted = tag(language)
  return (
    advertised.find((entry) => entry === language) ??
    advertised.find((entry) => tag(entry) === wanted) ??
    (wanted.includes('-')
      ? undefined
      : advertised.find((entry) => tag(entry).split('-', 1)[0] === wanted)) ??
    language
  )
}

const UNIVERSAL_FILLER_WORDS = [
  'uh', 'uhm', 'umm', 'uhh', 'uhhh', 'ehh', 'ehm', 'ahm', 'hmm', 'hm', 'mmm', 'хм', 'ммм',
] as const

const LANGUAGE_FILLER_WORDS: Readonly<Record<string, readonly string[]>> = {
  en: ['um', 'ah', 'eh'],
  de: ['äh', 'ähm'],
  fr: ['euh'],
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function removeSpeechFillerWords(
  text: string,
  language?: string,
  correctionCue?: string,
): string {
  const baseLanguage = language?.split(/[-_]/, 1)[0]?.toLowerCase()
  const words = [
    ...UNIVERSAL_FILLER_WORDS,
    ...(baseLanguage ? (LANGUAGE_FILLER_WORDS[baseLanguage] ?? []) : []),
  ]
  const cuePattern = correctionCue?.trim().split(/\s+/).map(escapeRegex).join('\\s+')
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:(${cuePattern || '(?!)'})(?![\\p{L}\\p{N}_])|(?:${words.map(escapeRegex).join('|')})(?![\\p{L}\\p{N}_])[,.]?)`,
    'giu',
  )
  const filtered = text.replace(pattern, (_match, cue: string | undefined) => cue ?? '')
  return filtered
    .replace(/[^\S\r\n]{2,}/g, ' ')
    .replace(/[^\S\r\n]*([\r\n])[^\S\r\n]*/g, '$1')
    .trim()
}

const UNSPACED_SCRIPTS = '\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}'
const LETTER = `[[\\p{L}\\p{M}\\p{N}]--[${UNSPACED_SCRIPTS}]]`
const WORD_CHARACTER = `[[\\p{L}\\p{M}\\p{N}\\p{Pc}]--[${UNSPACED_SCRIPTS}]]`
const TOKEN = new RegExp(`${LETTER}(?:[^\\s${UNSPACED_SCRIPTS}]*${LETTER})?`, 'gv')

/** Fuzzy-matches preferred terms and rewrites aliases to their preferred spelling. */
export function makeSpeechTextCorrector(
  words: readonly string[],
  dictionary: readonly SpeechCustomWordEntry[] = [],
): (text: string) => string {
  const MATCH_THRESHOLD = 0.18

  const matchKey = (value: string) =>
    [...value]
      .filter((character) => /[\p{L}\p{N}]/u.test(character))
      .join('')
      .toLocaleLowerCase()

  const isAsciiKey = (value: string) => /^[a-z0-9]+$/i.test(value)

  const soundex = (value: string) => {
    const upper = value.toUpperCase()
    const first = upper[0] ?? ''
    const code = (character: string) => {
      if ('BFPV'.includes(character)) return '1'
      if ('CGJKQSXZ'.includes(character)) return '2'
      if ('DT'.includes(character)) return '3'
      if (character === 'L') return '4'
      if ('MN'.includes(character)) return '5'
      if (character === 'R') return '6'
      return '0'
    }
    let previous = code(first)
    let result = first
    for (const character of upper.slice(1)) {
      const next = code(character)
      if (next !== '0' && next !== previous) result += next
      previous = next
    }
    return `${result}000`.slice(0, 4)
  }

  const editDistance = (left: string, right: string) => {
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
    for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
      const current = [leftIndex + 1]
      for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
        current.push(
          Math.min(
            current[rightIndex]! + 1,
            previous[rightIndex + 1]! + 1,
            previous[rightIndex]! + (left[leftIndex] === right[rightIndex] ? 0 : 1),
          ),
        )
      }
      previous = current
    }
    return previous[right.length]!
  }

  const preserveCase = (original: string, replacement: string) => {
    const letters = [...original].filter((character) => /\p{L}/u.test(character))
    if (letters.length > 0 && letters.every((character) => character === character.toUpperCase())) {
      return replacement.toUpperCase()
    }
    const firstLetter = [...original].find((character) => /\p{L}/u.test(character))
    if (firstLetter && firstLetter === firstLetter.toUpperCase()) {
      const [first = '', ...rest] = [...replacement]
      return first.toUpperCase() + rest.join('')
    }
    return replacement
  }

  type CustomWordKey = { readonly word: string; readonly key: string }

  const customWordKeys = (terms: readonly string[]): CustomWordKey[] =>
    terms.flatMap((word) => {
      const sources = [word]
      if (word.includes('&')) sources.push(word.replaceAll('&', ' and '))
      const keys = sources.flatMap((source) => {
        const key = matchKey(source)
        const lostSymbols = key !== source.replace(/\s+/gu, '').toLocaleLowerCase()
        return key.length < 2 && lostSymbols ? [] : [key]
      })
      return [...new Set(keys)].filter(isAsciiKey).map((key) => ({ word, key }))
    })

  const possessive = /['’]s$/iu
  const innerPossessives = (value: string) => value.match(/['’]s(?=\s)/giu)?.length ?? 0
  type Match = { readonly word: string; readonly score: number; readonly suffix: string }
  const bestMatch = (phrase: string, keys: readonly CustomWordKey[]) => {
    const key = matchKey(phrase)
    const suffix = phrase.match(possessive)?.[0] ?? ''
    const stem = suffix ? key.slice(0, -1) : key
    if (!isAsciiKey(stem) || stem.length > 50) return undefined
    const inner = innerPossessives(phrase)
    let best: Match | undefined
    for (const custom of keys) {
      if (inner > 0 && inner > innerPossessives(custom.word)) continue
      const keepSuffix = suffix !== '' && !possessive.test(custom.word)
      const candidate = keepSuffix ? stem : key
      if (Math.min(candidate.length, custom.key.length) < 4 && candidate !== custom.key) continue
      const longest = Math.max(candidate.length, custom.key.length)
      if (Math.abs(candidate.length - custom.key.length) > Math.max(longest * 0.25, 2)) continue
      const distance = editDistance(candidate, custom.key) / longest
      const phonetic = /^[a-z]+$/i.test(candidate) && /^[a-z]+$/i.test(custom.key)
      const score = phonetic && soundex(candidate) === soundex(custom.key) ? distance * 0.3 : distance
      if (score < MATCH_THRESHOLD && (!best || score < best.score)) {
        best = { word: custom.word, score, suffix: keepSuffix ? suffix : '' }
      }
    }
    return best
  }

  const keys = customWordKeys(words)
  const apply = (text: string): string => {
    if (keys.length === 0) return text
    const tokens = [...text.matchAll(TOKEN)]
      .filter(([word]) => /^[\p{L}\p{M}\p{N}'’-]+$/u.test(word))
      .map((match) => ({
        value: match[0],
        start: match.index,
        end: match.index + match[0].length,
      }))
    const output: string[] = []
    let cursor = 0
    for (let index = 0; index < tokens.length;) {
      let best: (Match & { readonly count: number }) | undefined
      for (let count = Math.min(4, tokens.length - index); count >= 1; count -= 1) {
        const slice = tokens.slice(index, index + count)
        if (
          slice
            .slice(0, -1)
            .some(
              (token, offset) =>
                !/^[\t\p{Zs}]+$/u.test(text.slice(token.end, slice[offset + 1]!.start)),
            )
        ) {
          continue
        }
        const match = bestMatch(text.slice(slice[0]!.start, slice[count - 1]!.end), keys)
        if (
          match &&
          (!best || match.score < best.score || (match.score === best.score && count < best.count))
        ) {
          best = { count, ...match }
        }
      }
      if (!best) {
        index += 1
        continue
      }
      const first = tokens[index]!
      output.push(
        text.slice(cursor, first.start),
        preserveCase(first.value, best.word),
        best.suffix,
      )
      cursor = tokens[index + best.count - 1]!.end
      index += best.count
    }
    output.push(text.slice(cursor))
    return output.join('')
  }

  const spellings = dictionary
    .flatMap(({ term, aliases }) => [term, ...aliases].map((spelling) => ({ spelling, term })))
    .sort((left, right) => right.spelling.length - left.spelling.length)
  if (spellings.length === 0) return apply
  const lookup = new Map(spellings.map(({ spelling, term }) => [spelling.toLocaleLowerCase(), term]))
  const pattern = new RegExp(
    `(?<!${WORD_CHARACTER})(?:${spellings.map(({ spelling }) => escapeRegex(spelling)).join('|')})(?!${WORD_CHARACTER})`,
    'giv',
  )
  return (text: string) => {
    let output = ''
    let cursor = 0
    for (const match of text.matchAll(pattern)) {
      output += apply(text.slice(cursor, match.index))
      output += lookup.get(match[0].toLocaleLowerCase()) ?? match[0]
      cursor = match.index + match[0].length
    }
    return output + apply(text.slice(cursor))
  }
}

export function applySpeechAliases(text: string, words: readonly SpeechCustomWordEntry[]): string {
  return makeSpeechTextCorrector([], words)(text)
}

export function speechRecognitionWords(
  hints: readonly string[] | undefined,
  terms: readonly string[],
): string[] {
  return [...(hints ?? []), ...terms].slice(0, 100)
}

function buildCleanupPrompt(
  instructions: string,
  transcript: string,
  draft: { text: string; selection: { start: number; end: number } },
  correctionCue = '',
): string {
  const cue = correctionCue.trim()
  const cueInstructions = cue
    ? `\n\nCorrection cue: ${JSON.stringify(cue)}. Only when this cue clearly marks a spoken self-correction, apply the correction the speaker made and omit the cue from the result. The correction may revise, add to, or retract earlier speech. Preserve everything else. If the cue is an intended part of the sentence, keep it. Use the surrounding context to decide; do not assume every occurrence is a correction.`
    : ''
  const cursor = Math.max(0, Math.min(draft.selection.start, draft.text.length))
  const selectionEnd = Math.max(cursor, Math.min(draft.selection.end, draft.text.length))
  const replacesSelection = selectionEnd > cursor
  const before = draft.text.slice(Math.max(0, cursor - 1024), cursor)
  const selected = replacesSelection ? draft.text.slice(cursor, Math.min(selectionEnd, cursor + 1024)) : ''
  const after = draft.text.slice(selectionEnd, selectionEnd + 1024)
  const placement = replacesSelection
    ? 'The transcript will replace composer_selection between composer_before and composer_after. Use the selected text only as context for terminology and references; it will not remain in the draft. Do not preserve or copy it into the result unless the new speech itself says it.'
    : 'The transcript will be inserted at the cursor between composer_before and composer_after.'
  const selectionBlock = replacesSelection ? `\n<composer_selection>\n${selected}\n</composer_selection>` : ''
  return `${instructions}${cueInstructions}

<transcript>
${transcript}
</transcript>

${placement} Use the composer draft and insertion position to resolve ambiguity and correct likely recognition errors in the transcript. The draft can clarify the topic, references, terminology, and how the new speech fits with nearby text. Prefer an interpretation supported by the draft when the speech plausibly matches it. Do not invent content, change clear speech, or include existing composer text in the result. Return only the cleaned transcript.
<composer_before>
${before}
</composer_before>${selectionBlock}
<composer_after>
${after}
</composer_after>`
}

export async function cleanTranscriptWithAi(input: {
  transcript: string
  draft?: { text: string; selection: { start: number; end: number } }
  prompt: SpeechPostProcessingPrompt
  correctionWord: string
  customWords: readonly SpeechCustomWordEntry[]
  signal: AbortSignal
}): Promise<{ text: string; cleaned: boolean }> {
  if (!input.transcript.trim()) return { text: input.transcript, cleaned: false }
  const aiConfig = getSettings().ai
  if (!aiConfig.enabled || !aiConfig.model) return { text: input.transcript, cleaned: false }
  const instructions = (input.prompt.mode === 'custom' ? input.prompt.customInstructions.trim() : '')
    || DEFAULT_SPEECH_POST_PROCESSING_PROMPT
  const draft = input.draft ?? { text: '', selection: { start: 0, end: 0 } }
  const prompt = buildCleanupPrompt(instructions, input.transcript, draft, input.correctionWord)
  try {
    const result = await aiChat(
      aiConfig,
      [{ role: 'user', content: prompt }],
      { temperature: 0.1, maxTokens: 2048, signal: input.signal },
    )
    const cleanedText = result.ok ? result.content?.trim() : ''
    if (!cleanedText) return { text: input.transcript, cleaned: false }
    return {
      text: applySpeechAliases(cleanedText, input.customWords),
      cleaned: true,
    }
  } catch {
    return { text: input.transcript, cleaned: false }
  }
}
