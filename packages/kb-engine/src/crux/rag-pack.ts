/**
 * Crux Deep Optimization: Budgeted Agent RAG Evidence Pack Builder.
 *
 * Converts retrieval hits into structured, citation-grounded evidence blocks
 * respecting strict character budgets and UTF-16 surrogate pair safety, with
 * deterministic `evidenceLevel` grading (`high | medium | low | insufficient`).
 */

import { adjustSurrogateBoundary } from "@kb-engine/upstream/chunking";
import type { KbEvidenceLevel, KbRagEvidencePack, KbSearchHit } from "./types";

export function classifyEvidenceLevel(hits: readonly KbSearchHit[]): KbEvidenceLevel {
  if (hits.length === 0) return "insufficient";
  const top = hits[0]!.score;
  const hasLexical = hits.some(h => (h.lexicalScore ?? 0) > 0);
  const hasSemantic = hits.some(h => (h.semanticScore ?? 0) >= 0.15);

  if (top >= 0.65 || (top >= 0.5 && hits.length >= 2 && hasLexical && hasSemantic)) {
    return "high";
  }
  if (top >= 0.32 || (hits.length >= 2 && hasLexical)) {
    return "medium";
  }
  if (top >= 0.12) {
    return "low";
  }
  return "insufficient";
}

function safeTruncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return "";
  const cut = adjustSurrogateBoundary(text, maxLen - 1, 0);
  return `${text.slice(0, cut)}…`;
}

/**
 * Build a budgeted, citation-grounded RAG evidence pack for Agent context injection.
 */
export function buildRagEvidencePack(
  query: string,
  hits: readonly KbSearchHit[],
  maxChars = 8000
): KbRagEvidencePack {
  const budget = Math.max(400, maxChars);
  const evidenceLevel = classifyEvidenceLevel(hits);

  if (hits.length === 0) {
    return {
      query,
      evidenceLevel: "insufficient",
      totalChars: 0,
      citations: [],
      formattedContext: "",
    };
  }

  const citations: KbSearchHit[] = [];
  const blocks: string[] = [];
  const seenChunkIds = new Set<string>();
  const header = `## 知识库检索证据 (${query.trim()})\n`;
  let usedChars = header.length;

  for (const hit of hits) {
    if (seenChunkIds.has(hit.chunkId)) continue;
    seenChunkIds.add(hit.chunkId);

    const idx = citations.length + 1;
    const breadcrumb = hit.headingPath.length > 0 ? ` · ${hit.headingPath.join(" > ")}` : "";
    const locParts: string[] = [`L${hit.startLine}-${hit.endLine}`];
    if (hit.pageNumber !== undefined) locParts.push(`P${hit.pageNumber}`);
    if (hit.sheetName) locParts.push(hit.sheetName);
    if (hit.version !== undefined) locParts.push(`v${hit.version}`);

    const metaLine = [
      `[${idx}] ${hit.documentTitle}${breadcrumb}`,
      `(${locParts.join(" · ")}, score=${hit.score.toFixed(2)}, hash=${hit.contentHash.slice(0, 8)})`,
    ].join(" ");
    const sourceLine = hit.relativePath ? `source: ${hit.relativePath}` : `collection: ${hit.collectionName}`;
    const prefix = `\n### ${metaLine}\n${sourceLine}\n`;

    const remaining = budget - usedChars - prefix.length;
    if (remaining < 120) break;

    const rawBody = (hit.chunkText || hit.snippet).trim();
    const body = safeTruncate(rawBody, Math.min(remaining, 2200));
    const block = `${prefix}${body}\n`;

    blocks.push(block);
    citations.push(hit);
    usedChars += block.length;

    if (usedChars >= budget - 100) break;
  }

  const formattedContext = blocks.length > 0 ? `${header}${blocks.join("")}`.trim() : "";

  return {
    query,
    evidenceLevel,
    totalChars: formattedContext.length,
    citations,
    formattedContext,
  };
}
