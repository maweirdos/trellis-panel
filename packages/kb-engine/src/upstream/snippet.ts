/**
 * Ported from tobi/qmd (MIT) — src/store.ts (CJK FTS normalization & Snippet Extraction)
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 */

import { CHUNK_SIZE_CHARS } from "./chunking";

const CJK_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

const INTENT_WEIGHT_SNIPPET = 0.4;
const INTENT_STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "are", "was",
  "not", "you", "your", "can", "has", "have", "will", "would", "should", "could",
  "how", "what", "when", "where", "why", "who", "about", "over", "all",
]);

export interface SnippetResult {
  line: number;
  snippet: string;
  plainSnippet: string;
  linesBefore: number;
  linesAfter: number;
  snippetLines: number;
}

/**
 * FTS5's unicode61 tokenizer does not segment CJK text into searchable words.
 * Upstream QMD normalizes CJK runs by spacing every character.
 */
export function normalizeCjkForFTS(text: string): string {
  return text.replace(CJK_RUN_PATTERN, run => ` ${Array.from(run).join(" ")} `);
}

export function containsCjk(text: string): boolean {
  return CJK_CHAR_PATTERN.test(text);
}

export function extractIntentTerms(intent: string): string[] {
  return intent.toLowerCase().split(/\s+/)
    .map(t => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(t => t.length > 1 && !INTENT_STOP_WORDS.has(t));
}

export function extractSnippet(
  body: string,
  query: string,
  maxLen = 500,
  chunkPos?: number,
  chunkLen?: number,
  intent?: string
): SnippetResult {
  const totalLines = body.split("\n").length;
  let searchBody = body;
  let lineOffset = 0;

  if (chunkPos !== undefined && chunkPos >= 0) {
    const searchLen = chunkLen || CHUNK_SIZE_CHARS;
    const contextStart = Math.max(0, chunkPos - 100);
    const contextEnd = Math.min(body.length, chunkPos + searchLen + 100);
    searchBody = body.slice(contextStart, contextEnd);
    if (contextStart > 0) {
      lineOffset = body.slice(0, contextStart).split("\n").length - 1;
    }
  }

  const lines = searchBody.split("\n");
  const queryTerms = query.toLowerCase().split(/\s+/).filter(t => t.length > 0);
  const intentTerms = intent ? extractIntentTerms(intent) : [];
  let bestLine = 0;
  let bestScore = -1;

  for (let i = 0; i < lines.length; i++) {
    const lineLower = (lines[i] ?? "").toLowerCase();
    let score = 0;
    for (const term of queryTerms) {
      if (lineLower.includes(term)) score += 1.0;
    }
    for (const term of intentTerms) {
      if (lineLower.includes(term)) score += INTENT_WEIGHT_SNIPPET;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLine = i;
    }
  }

  if (chunkPos !== undefined && chunkPos >= 0 && bestScore <= 0) {
    if (chunkPos === 0) {
      return extractSnippet(body, query, maxLen, undefined, undefined, intent);
    }
    const contextStart = Math.max(0, chunkPos - 100);
    bestLine = chunkPos > contextStart
      ? searchBody.slice(0, chunkPos - contextStart).split("\n").length - 1
      : 0;
  }

  const start = Math.max(0, bestLine - 1);
  const end = Math.min(lines.length, bestLine + 3);
  const snippetLines = lines.slice(start, end);
  let snippetText = snippetLines.join("\n");

  if (chunkPos && chunkPos > 0 && snippetText.trim().length === 0) {
    return extractSnippet(body, query, maxLen, undefined, undefined, intent);
  }

  if (snippetText.length > maxLen) {
    snippetText = snippetText.substring(0, maxLen - 3) + "...";
  }

  const absoluteStart = lineOffset + start + 1;
  const snippetLineCount = snippetLines.length;
  const linesBefore = absoluteStart - 1;
  const linesAfter = Math.max(0, totalLines - (absoluteStart + snippetLineCount - 1));
  const header = `@@ -${absoluteStart},${snippetLineCount} @@ (${linesBefore} before, ${linesAfter} after)`;

  return {
    line: lineOffset + bestLine + 1,
    snippet: `${header}\n${snippetText}`,
    plainSnippet: snippetText,
    linesBefore,
    linesAfter,
    snippetLines: snippetLineCount,
  };
}
