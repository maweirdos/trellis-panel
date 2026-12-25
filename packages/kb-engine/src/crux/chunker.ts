/**
 * Crux Deep Optimization: Structure-Aware Chunker with Heading Hierarchy & Citation Spans.
 *
 * Built directly on upstream `tobi/qmd`'s `scanBreakPoints`, `findCodeFences`,
 * `mergeBreakPoints`, and `chunkDocumentWithBreakPoints`, adding:
 * - Live ATX heading path tracking (`headingPath: string[]`) outside code fences
 * - Exact 1-based line ranges (`startLine`, `endLine`) via O(log L) newline index
 * - Exact character spans (`charStart`, `charEnd`, `charCount`)
 * - CJK-aware `tokenEstimate`
 * - Page (`<!-- page:N -->`) and worksheet (`<!-- sheet:NAME -->`) citation markers
 * - Lightweight code-symbol break points (function/class/export/def/fn boundaries)
 */

import {
  CHUNK_OVERLAP_CHARS,
  CHUNK_SIZE_CHARS,
  CHUNK_WINDOW_CHARS,
  chunkDocumentWithBreakPoints,
  findCodeFences,
  isInsideCodeFence,
  mergeBreakPoints,
  scanBreakPoints,
  type BreakPoint,
  type CodeFenceRegion,
} from "@kb-engine/upstream/chunking";

export interface StructuredChunk {
  seq: number;
  text: string;
  headingPath: string[];
  startLine: number;
  endLine: number;
  charStart: number;
  charEnd: number;
  charCount: number;
  tokenEstimate: number;
  pageNumber?: number;
  sheetName?: string;
}

export interface ChunkDocumentOptions {
  maxChars?: number;
  overlapChars?: number;
  windowChars?: number;
  isCode?: boolean;
}

interface HeadingAnchor {
  pos: number;
  level: number;
  title: string;
}

interface MarkerAnchor {
  pos: number;
  pageNumber?: number;
  sheetName?: string;
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/**
 * CJK-aware token count estimate (~1.5 CJK chars/token, ~4 Latin chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = Math.max(0, text.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount / 1.5 + nonCjkCount / 4));
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLine(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function scanCodeBreakPoints(text: string): BreakPoint[] {
  const points: BreakPoint[] = [];
  const patterns: Array<[RegExp, number, string]> = [
    [/\n(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+/g, 85, "code-decl"],
    [/\n(?:pub\s+)?(?:async\s+)?(?:fn|struct|impl|trait|def|func)\s+/g, 85, "code-decl"],
    [/\n(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/g, 75, "code-arrow"],
  ];
  for (const [re, score, type] of patterns) {
    for (const match of text.matchAll(re)) {
      if (match.index !== undefined) {
        points.push({ pos: match.index, score, type });
      }
    }
  }
  return points;
}

function scanHeadings(text: string, fences: readonly CodeFenceRegion[]): HeadingAnchor[] {
  const anchors: HeadingAnchor[] = [];
  const re = /(?:^|\n)(#{1,6})[ \t]+([^\n#][^\n]*?)[ \t]*#*(?=\n|$)/g;
  for (const match of text.matchAll(re)) {
    const rawPos = match.index!;
    const pos = text[rawPos] === "\n" ? rawPos + 1 : rawPos;
    if (isInsideCodeFence(pos, fences as CodeFenceRegion[])) continue;
    const level = match[1]!.length;
    const title = match[2]!.trim();
    if (title) anchors.push({ pos, level, title });
  }
  return anchors;
}

function scanMarkers(text: string): MarkerAnchor[] {
  const markers: MarkerAnchor[] = [];
  const pageRe = /<!--\s*page:(\d+)\s*-->/g;
  for (const match of text.matchAll(pageRe)) {
    const pageNumber = Number(match[1]);
    if (Number.isInteger(pageNumber) && pageNumber > 0) {
      markers.push({ pos: match.index!, pageNumber });
    }
  }
  const sheetRe = /<!--\s*sheet:([^>]+?)\s*-->/g;
  for (const match of text.matchAll(sheetRe)) {
    const sheetName = match[1]!.trim();
    if (sheetName) {
      markers.push({ pos: match.index!, sheetName });
    }
  }
  return markers.sort((a, b) => a.pos - b.pos);
}

function headingPathAt(anchors: readonly HeadingAnchor[], pos: number, chunkText: string): string[] {
  const stack: Array<{ level: number; title: string }> = [];
  // Include headings before chunk start, plus a heading that opens right at the start of the chunk
  const leadingHeadingMatch = chunkText.match(/^\s*(#{1,6})[ \t]+([^\n]+)/);
  const cutoff = leadingHeadingMatch ? pos + leadingHeadingMatch[0].length : pos;

  for (const anchor of anchors) {
    if (anchor.pos > cutoff) break;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= anchor.level) {
      stack.pop();
    }
    stack.push({ level: anchor.level, title: anchor.title });
  }
  return stack.map(h => h.title);
}

function markerAt(markers: readonly MarkerAnchor[], charStart: number, charEnd: number): { pageNumber?: number; sheetName?: string } {
  let pageNumber: number | undefined;
  let sheetName: string | undefined;
  for (const m of markers) {
    if (m.pos > charEnd) break;
    if (m.pos <= charStart || (m.pos >= charStart && m.pos <= charEnd && pageNumber === undefined && sheetName === undefined)) {
      if (m.pageNumber !== undefined) pageNumber = m.pageNumber;
      if (m.sheetName !== undefined) sheetName = m.sheetName;
    }
  }
  return {
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(sheetName !== undefined ? { sheetName } : {}),
  };
}

/**
 * Split document content into structure-aware chunks with full citation spans.
 */
export function chunkDocumentStructured(
  rawContent: string,
  options: ChunkDocumentOptions = {}
): StructuredChunk[] {
  const content = rawContent.replace(/\r\n/g, "\n");
  if (!content.trim()) return [];

  const maxChars = Math.max(200, options.maxChars ?? CHUNK_SIZE_CHARS);
  const overlapChars = Math.max(0, Math.min(options.overlapChars ?? CHUNK_OVERLAP_CHARS, Math.floor(maxChars / 2)));
  const windowChars = Math.max(64, Math.min(options.windowChars ?? CHUNK_WINDOW_CHARS, Math.floor(maxChars / 2)));

  const baseBreaks = scanBreakPoints(content);
  const breakPoints = options.isCode
    ? mergeBreakPoints(baseBreaks, scanCodeBreakPoints(content))
    : baseBreaks;
  const codeFences = findCodeFences(content);

  const rawChunks = chunkDocumentWithBreakPoints(
    content,
    breakPoints,
    codeFences,
    maxChars,
    overlapChars,
    windowChars
  );

  const lineStarts = buildLineStarts(content);
  const headings = scanHeadings(content, codeFences);
  const markers = scanMarkers(content);

  const structured: StructuredChunk[] = [];
  for (const rc of rawChunks) {
    const trimmed = rc.text.trim();
    if (!trimmed) continue;

    // Trim leading/trailing whitespace offsets accurately for line numbers
    const leadingWs = rc.text.length - rc.text.trimStart().length;
    const trailingWs = rc.text.length - rc.text.trimEnd().length;
    const charStart = rc.pos + leadingWs;
    const charEnd = Math.max(charStart + 1, rc.pos + rc.text.length - trailingWs);
    const startLine = offsetToLine(lineStarts, charStart);
    const endLine = offsetToLine(lineStarts, Math.max(charStart, charEnd - 1));
    const headingPath = headingPathAt(headings, charStart, trimmed);
    const { pageNumber, sheetName } = markerAt(markers, charStart, charEnd);

    structured.push({
      seq: structured.length,
      text: trimmed,
      headingPath,
      startLine,
      endLine,
      charStart,
      charEnd,
      charCount: trimmed.length,
      tokenEstimate: estimateTokens(trimmed),
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      ...(sheetName !== undefined ? { sheetName } : {}),
    });
  }

  return structured;
}
