/**
 * Ported from tobi/qmd (MIT) — src/store.ts (Smart Chunking & Line Numbers)
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * Structure-aware Markdown / document chunking with scored break points,
 * squared-distance decay, code-fence protection, and UTF-16 surrogate pair safety.
 */

export const CHUNK_SIZE_CHARS = 1600;
export const CHUNK_OVERLAP_CHARS = 220;
export const CHUNK_WINDOW_CHARS = 320;

/**
 * A potential break point in the document with a base score indicating quality.
 */
export interface BreakPoint {
  pos: number;    // character position
  score: number;  // base score (higher = better break point)
  type: string;   // 'h1', 'h2', 'codeblock', 'blank', etc.
}

/**
 * A region where a code fence exists (between ``` markers).
 * We should never split inside a code fence.
 */
export interface CodeFenceRegion {
  start: number;  // position of opening ```
  end: number;    // position of closing ``` (or document end if unclosed)
}

/**
 * Patterns for detecting break points in markdown documents.
 * Higher scores indicate better places to split.
 * Scores are spread wide so headings decisively beat lower-quality breaks.
 * Order matters for scoring - more specific patterns first.
 */
export const BREAK_PATTERNS: [RegExp, number, string][] = [
  [/\n#{1}(?!#)/g, 100, "h1"],              // # but not ##
  [/\n#{2}(?!#)/g, 90, "h2"],               // ## but not ###
  [/\n#{3}(?!#)/g, 80, "h3"],               // ### but not ####
  [/\n#{4}(?!#)/g, 70, "h4"],               // #### but not #####
  [/\n#{5}(?!#)/g, 60, "h5"],               // ##### but not ######
  [/\n#{6}(?!#)/g, 50, "h6"],               // ######
  [/\n```/g, 80, "codeblock"],              // code block boundary (same as h3)
  [/\n(?:---|\*\*\*|___)\s*\n/g, 60, "hr"], // horizontal rule
  [/\n\n+/g, 20, "blank"],                  // paragraph boundary
  [/\n[-*]\s/g, 5, "list"],                 // unordered list item
  [/\n\d+\.\s/g, 5, "numlist"],             // ordered list item
  [/\n/g, 1, "newline"],                    // minimal break
];

/**
 * Scan text for all potential break points.
 * Returns sorted array of break points with higher-scoring patterns taking precedence
 * when multiple patterns match the same position.
 */
export function scanBreakPoints(text: string): BreakPoint[] {
  const points: BreakPoint[] = [];
  const seen = new Map<number, BreakPoint>();

  for (const [pattern, score, type] of BREAK_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const pos = match.index!;
      const existing = seen.get(pos);
      if (!existing || score > existing.score) {
        seen.set(pos, { pos, score, type });
      }
    }
  }

  for (const bp of seen.values()) {
    points.push(bp);
  }
  return points.sort((a, b) => a.pos - b.pos);
}

/**
 * Find all code fence regions in the text.
 * Code fences are delimited by ``` and we should never split inside them.
 */
export function findCodeFences(text: string): CodeFenceRegion[] {
  const regions: CodeFenceRegion[] = [];
  const fencePattern = /(?:^|\n)```/g;
  let inFence = false;
  let fenceStart = 0;

  for (const match of text.matchAll(fencePattern)) {
    const startIdx = match.index!;
    if (!inFence) {
      fenceStart = startIdx;
      inFence = true;
    } else {
      regions.push({ start: fenceStart, end: startIdx + match[0].length });
      inFence = false;
    }
  }

  if (inFence) {
    regions.push({ start: fenceStart, end: text.length });
  }

  return regions;
}

/**
 * Check if a position is inside a code fence region.
 */
export function isInsideCodeFence(pos: number, fences: CodeFenceRegion[]): boolean {
  return fences.some(f => pos > f.start && pos < f.end);
}

/**
 * Find the best cut position using scored break points with squared-distance decay.
 */
export function findBestCutoff(
  breakPoints: BreakPoint[],
  targetCharPos: number,
  windowChars: number = CHUNK_WINDOW_CHARS,
  decayFactor: number = 0.7,
  codeFences: CodeFenceRegion[] = []
): number {
  const windowStart = targetCharPos - windowChars;
  let bestScore = -1;
  let bestPos = targetCharPos;

  for (const bp of breakPoints) {
    if (bp.pos < windowStart) continue;
    if (bp.pos > targetCharPos) break;

    if (isInsideCodeFence(bp.pos, codeFences)) continue;

    const distance = targetCharPos - bp.pos;
    const normalizedDist = windowChars > 0 ? distance / windowChars : 0;
    const multiplier = 1.0 - (normalizedDist * normalizedDist) * decayFactor;
    const finalScore = bp.score * multiplier;

    if (finalScore > bestScore) {
      bestScore = finalScore;
      bestPos = bp.pos;
    }
  }

  return bestPos;
}

/**
 * Merge two sets of break points, keeping the highest score at each position.
 */
export function mergeBreakPoints(a: BreakPoint[], b: BreakPoint[]): BreakPoint[] {
  const seen = new Map<number, BreakPoint>();
  for (const bp of a) {
    const existing = seen.get(bp.pos);
    if (!existing || bp.score > existing.score) {
      seen.set(bp.pos, bp);
    }
  }
  for (const bp of b) {
    const existing = seen.get(bp.pos);
    if (!existing || bp.score > existing.score) {
      seen.set(bp.pos, bp);
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.pos - b.pos);
}

/**
 * True if `pos` sits between a UTF-16 high surrogate (at pos-1) and a low surrogate (at pos).
 */
export function isSurrogatePairBoundary(content: string, pos: number): boolean {
  if (pos <= 0 || pos >= content.length) return false;
  const high = content.charCodeAt(pos - 1);
  const low = content.charCodeAt(pos);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

/**
 * Nudges `pos` off a surrogate-pair boundary so a slice never contains an unpaired surrogate.
 */
export function adjustSurrogateBoundary(content: string, pos: number, floor: number): number {
  if (!isSurrogatePairBoundary(content, pos)) return pos;
  const retreat = pos - 1;
  return retreat > floor ? retreat : pos + 1;
}

/**
 * Core chunk algorithm that operates on precomputed break points and code fences.
 */
export function chunkDocumentWithBreakPoints(
  content: string,
  breakPoints: BreakPoint[],
  codeFences: CodeFenceRegion[],
  maxChars: number = CHUNK_SIZE_CHARS,
  overlapChars: number = CHUNK_OVERLAP_CHARS,
  windowChars: number = CHUNK_WINDOW_CHARS
): { text: string; pos: number }[] {
  if (content.length <= maxChars) {
    return [{ text: content, pos: 0 }];
  }

  const chunks: { text: string; pos: number }[] = [];
  let charPos = 0;

  while (charPos < content.length) {
    const targetEndPos = Math.min(charPos + maxChars, content.length);
    let endPos = targetEndPos;

    if (endPos < content.length) {
      const bestCutoff = findBestCutoff(
        breakPoints,
        targetEndPos,
        windowChars,
        0.7,
        codeFences
      );

      if (bestCutoff > charPos && bestCutoff <= targetEndPos) {
        endPos = bestCutoff;
      }
    }

    if (endPos <= charPos) {
      endPos = Math.min(charPos + maxChars, content.length);
    }

    endPos = adjustSurrogateBoundary(content, endPos, charPos);

    chunks.push({ text: content.slice(charPos, endPos), pos: charPos });

    if (endPos >= content.length) {
      break;
    }
    charPos = endPos - overlapChars;
    const lastChunkPos = chunks.at(-1)!.pos;
    if (charPos <= lastChunkPos) {
      charPos = endPos;
    }
    charPos = adjustSurrogateBoundary(content, charPos, lastChunkPos);
  }

  return chunks;
}

/**
 * Convenience wrapper scanning markdown break points and code fences automatically.
 */
export function chunkDocument(
  content: string,
  maxChars: number = CHUNK_SIZE_CHARS,
  overlapChars: number = CHUNK_OVERLAP_CHARS,
  windowChars: number = CHUNK_WINDOW_CHARS,
  extraBreakPoints: BreakPoint[] = []
): { text: string; pos: number }[] {
  const baseBreaks = scanBreakPoints(content);
  const breakPoints = extraBreakPoints.length > 0
    ? mergeBreakPoints(baseBreaks, extraBreakPoints)
    : baseBreaks;
  const codeFences = findCodeFences(content);
  return chunkDocumentWithBreakPoints(content, breakPoints, codeFences, maxChars, overlapChars, windowChars);
}

/**
 * Add 1-based line numbers to text content.
 */
export function addLineNumbers(text: string, startLine: number = 1): string {
  const lines = text.split("\n");
  return lines.map((line, i) => `${startLine + i}: ${line}`).join("\n");
}
