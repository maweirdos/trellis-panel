/**
 * Crux Deep Optimization: CJK Bigram + Code Identifier Tokenizer & Highlight Engine.
 *
 * Extends upstream `tobi/qmd`'s `normalizeCjkForFTS()` (single-char CJK spacing) with:
 * 1. Overlapping CJK bigrams + unigram fallback for crisp Chinese/Japanese/Korean phrase recall
 *    in SQLite FTS5 `unicode61` without single-character false-positive flooding.
 * 2. Code-aware Latin identifier splitting (`camelCase`, `PascalCase`, `snake_case`, `kebab-case`)
 *    retaining both the original identifier and sub-tokens so exact & partial symbol queries hit.
 * 3. Safe FTS5 query compiler (strict AND + relaxed OR fallback, immune to FTS5 syntax errors).
 * 4. High-signal window snippet + exact UTF-16 highlight spans `Array<{ start, end }>`.
 */

import type { KbHighlightSpan } from "./types";

const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_WORD_RE = /[A-Za-z0-9][A-Za-z0-9_.\-$]*/g;
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])|([A-Z]+)([A-Z][a-z])/g;

const EN_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "by", "for", "from",
  "has", "have", "in", "is", "it", "its", "of", "on", "or", "that", "the",
  "this", "to", "was", "were", "will", "with", "not", "can", "but", "into",
]);

/**
 * Split a code/Latin identifier like `parseAuthToken_v2` into:
 * `["parseauthtoken_v2", "parse", "auth", "token", "v2"]` (deduplicated).
 */
export function splitCodeIdentifier(token: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (t: string): void => {
    const clean = t.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
    if (!clean) return;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };

  // Preserve original collapsed form if it contains separators or camelCase
  const normalizedFull = token.replace(/[^A-Za-z0-9]+/g, "").toLowerCase();
  if (normalizedFull.length >= 2) push(normalizedFull);

  // Split on snake_case / kebab-case / dot / camelCase / PascalCase
  const expanded = token
    .replace(CAMEL_SPLIT_RE, (_m, a1, b1, a2, b2) => (a1 ? `${a1} ${b1}` : `${a2} ${b2}`))
    .replace(/[_\-./\\$]+/g, " ");

  for (const part of expanded.split(/\s+/)) {
    if (part.length >= 1) push(part);
  }
  return out;
}

/**
 * Generate overlapping bigrams + unigram fallback for a CJK run.
 * Example: "知识库检索" -> ["知识", "识库", "库检", "检索", "知", "识", "库", "检", "索"]
 */
export function expandCjkRun(run: string, includeUnigrams = true): string[] {
  const chars = Array.from(run);
  if (chars.length === 0) return [];
  if (chars.length === 1) return chars;

  const tokens: string[] = [];
  for (let i = 0; i < chars.length - 1; i++) {
    tokens.push(`${chars[i]!}${chars[i + 1]!}`);
  }
  if (includeUnigrams) {
    for (const ch of chars) tokens.push(ch);
  }
  return tokens;
}

/**
 * Convert raw document or chunk text into an FTS5-indexable token stream.
 * SQLite FTS5 `unicode61` indexes whitespace-separated tokens cleanly, so emitting
 * CJK bigrams + unigrams + split Latin/code identifiers gives exact BM25 scoring
 * across Chinese phrases, English prose, and code symbols.
 */
export function tokenizeForFts(text: string): string {
  if (!text) return "";
  const out: string[] = [];

  for (const match of text.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    // For indexing, emit bigrams + unigrams (unigrams enable 1-char CJK queries)
    const tokens = expandCjkRun(run, true);
    for (const tok of tokens) out.push(tok);
  }

  for (const match of text.matchAll(LATIN_WORD_RE)) {
    const raw = match[0];
    const parts = splitCodeIdentifier(raw);
    for (const part of parts) {
      if (part.length >= 2 || /^\d+$/.test(part)) {
        out.push(part);
      }
    }
  }

  return out.join(" ");
}

/**
 * Tokenize text into a frequency map for local vector embedding and scoring.
 */
export function extractWeightedTokens(text: string, includeCjkTrigrams = false): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (tok: string, weight = 1): void => {
    if (!tok) return;
    counts.set(tok, (counts.get(tok) ?? 0) + weight);
  };

  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      add(`c1:${chars[0]!}`, 1.0);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) {
      add(`c2:${chars[i]!}${chars[i + 1]!}`, 1.2);
    }
    if (includeCjkTrigrams && chars.length >= 3) {
      for (let i = 0; i < chars.length - 2; i++) {
        add(`c3:${chars[i]!}${chars[i + 1]!}${chars[i + 2]!}`, 1.35);
      }
    }
  }

  for (const match of text.matchAll(LATIN_WORD_RE)) {
    const parts = splitCodeIdentifier(match[0]);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.length < 2 || EN_STOP_WORDS.has(part)) continue;
      // Slightly higher weight for original joined identifier (index 0)
      add(`l:${part}`, i === 0 ? 1.2 : 1.0);
    }
  }

  return counts;
}

export interface ParsedSearchTerms {
  /** Primary query tokens for strict FTS5 AND matching (CJK bigrams + Latin/code tokens). */
  strictTokens: string[];
  /** Broader fallback tokens for relaxed FTS5 OR matching. */
  relaxedTokens: string[];
  /** Human-readable raw terms for snippet scoring & UI highlighting. */
  highlightTerms: string[];
}

export function parseQueryTerms(query: string): ParsedSearchTerms {
  const strictTokens: string[] = [];
  const relaxedTokens: string[] = [];
  const highlightTerms: string[] = [];
  const seenStrict = new Set<string>();
  const seenRelaxed = new Set<string>();
  const seenHighlight = new Set<string>();

  const pushUnique = (list: string[], seen: Set<string>, val: string): void => {
    if (!val || seen.has(val)) return;
    seen.add(val);
    list.push(val);
  };

  for (const match of query.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    pushUnique(highlightTerms, seenHighlight, run);
    const chars = Array.from(run);
    if (chars.length === 1) {
      pushUnique(strictTokens, seenStrict, chars[0]!);
      pushUnique(relaxedTokens, seenRelaxed, chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        const bg = `${chars[i]!}${chars[i + 1]!}`;
        pushUnique(strictTokens, seenStrict, bg);
        pushUnique(relaxedTokens, seenRelaxed, bg);
        pushUnique(highlightTerms, seenHighlight, bg);
      }
    }
  }

  for (const match of query.matchAll(LATIN_WORD_RE)) {
    const raw = match[0];
    const lowerRaw = raw.toLowerCase();
    if (lowerRaw.length >= 2 && !EN_STOP_WORDS.has(lowerRaw)) {
      pushUnique(highlightTerms, seenHighlight, lowerRaw);
    }
    const parts = splitCodeIdentifier(raw);
    // If identifier split into sub-words (e.g. getUserProfile -> [getuserprofile, get, user, profile]),
    // use the sub-words for strict matching so both exact and spaced docs match,
    // and keep the collapsed identifier in relaxed/highlight!
    const subParts = parts.slice(1).filter(p => p.length >= 2 && !EN_STOP_WORDS.has(p));
    if (subParts.length >= 2) {
      for (const sp of subParts) {
        pushUnique(strictTokens, seenStrict, sp);
        pushUnique(relaxedTokens, seenRelaxed, sp);
        pushUnique(highlightTerms, seenHighlight, sp);
      }
      if (parts[0]) pushUnique(relaxedTokens, seenRelaxed, parts[0]);
    } else {
      for (const p of parts) {
        if (p.length >= 2 && !EN_STOP_WORDS.has(p)) {
          pushUnique(strictTokens, seenStrict, p);
          pushUnique(relaxedTokens, seenRelaxed, p);
          pushUnique(highlightTerms, seenHighlight, p);
        } else if (/^\d+$/.test(p)) {
          pushUnique(strictTokens, seenStrict, p);
          pushUnique(relaxedTokens, seenRelaxed, p);
        }
      }
    }
  }

  // Fallback for single-char ASCII or stopword-only query
  if (strictTokens.length === 0) {
    for (const raw of query.trim().toLowerCase().split(/\s+/)) {
      const cleaned = raw.replace(/[^\p{L}\p{N}]+/gu, "");
      if (cleaned) {
        pushUnique(strictTokens, seenStrict, cleaned);
        pushUnique(relaxedTokens, seenRelaxed, cleaned);
        pushUnique(highlightTerms, seenHighlight, cleaned);
      }
    }
  }

  // Cap token counts to keep FTS5 MATCH expressions bounded & fast
  return {
    strictTokens: strictTokens.slice(0, 24),
    relaxedTokens: relaxedTokens.slice(0, 32),
    highlightTerms: highlightTerms.sort((a, b) => b.length - a.length).slice(0, 24),
  };
}

function escapeFtsToken(token: string): string {
  const safe = token.replace(/"/g, "").trim();
  return safe ? `"${safe}"` : "";
}

/**
 * Compile safe SQLite FTS5 MATCH expression (`mode: 'and' | 'or'`).
 * Every token is double-quoted so SQLite FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`, `:`, `*`, `-`)
 * can never trigger syntax errors.
 */
export function buildSafeFtsMatchQuery(tokens: readonly string[], mode: "and" | "or" = "and"): string {
  const quoted = tokens.map(escapeFtsToken).filter(Boolean);
  if (quoted.length === 0) return "";
  if (quoted.length === 1) return quoted[0]!;
  return mode === "or" ? quoted.join(" OR ") : quoted.join(" ");
}

/**
 * Extract a concise human-readable snippet window from chunk text and compute
 * exact non-overlapping UTF-16 highlight spans `[start, end)`.
 */
export function buildHighlightedSnippet(
  text: string,
  highlightTerms: readonly string[],
  maxLen = 280
): { snippet: string; highlights: KbHighlightSpan[] } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return { snippet: "", highlights: [] };

  const lower = normalized.toLowerCase();
  const terms = highlightTerms.map(t => t.toLowerCase()).filter(Boolean);

  let bestStart = 0;
  if (normalized.length > maxLen && terms.length > 0) {
    let bestScore = -1;
    // Candidate positions around first occurrences of query terms
    const anchors = new Set<number>([0]);
    for (const term of terms.slice(0, 8)) {
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        anchors.add(Math.max(0, idx - Math.floor(maxLen * 0.3)));
      }
    }
    for (let pos = 0; pos < Math.min(normalized.length, 4000); pos += Math.max(80, Math.floor(maxLen / 2))) {
      anchors.add(pos);
    }

    for (const start of anchors) {
      const win = lower.slice(start, start + maxLen);
      let score = 0;
      for (const term of terms) {
        if (win.includes(term)) score += Math.min(term.length, 6);
      }
      if (score > bestScore) {
        bestScore = score;
        bestStart = start;
      }
    }
  }

  let end = Math.min(normalized.length, bestStart + maxLen);
  // Avoid cutting UTF-16 surrogate pairs
  if (bestStart > 0 && bestStart < normalized.length) {
    const c = normalized.charCodeAt(bestStart);
    if (c >= 0xdc00 && c <= 0xdfff) bestStart += 1;
  }
  if (end > bestStart && end < normalized.length) {
    const c = normalized.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  }

  const prefix = bestStart > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  const snippet = `${prefix}${normalized.slice(bestStart, end).replace(/\s+/g, " ").trim()}${suffix}`;

  // Compute sorted non-overlapping highlight spans on the final snippet
  const snippetLower = snippet.toLowerCase();
  const rawSpans: KbHighlightSpan[] = [];
  for (const term of terms) {
    if (term.length === 0) continue;
    let searchFrom = 0;
    let hitsForTerm = 0;
    while (searchFrom < snippetLower.length && hitsForTerm < 6) {
      const found = snippetLower.indexOf(term, searchFrom);
      if (found < 0) break;
      rawSpans.push({ start: found, end: found + term.length });
      searchFrom = found + term.length;
      hitsForTerm++;
    }
  }

  rawSpans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const merged: KbHighlightSpan[] = [];
  for (const span of rawSpans) {
    const last = merged[merged.length - 1];
    if (!last || span.start > last.end) {
      merged.push({ ...span });
    } else if (span.end > last.end) {
      last.end = span.end;
    }
  }

  return { snippet, highlights: merged };
}
