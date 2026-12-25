/**
 * Ported from tobi/qmd (MIT) — src/store.ts (Reciprocal Rank Fusion)
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 */

export const STRONG_SIGNAL_MIN_SCORE = 0.85;
export const STRONG_SIGNAL_MIN_GAP = 0.15;
export const RERANK_CANDIDATE_LIMIT = 40;

export interface RankedResult {
  file: string;
  displayPath: string;
  title: string;
  body: string;
  score: number;
  chunkId?: string;
  documentId?: string;
  chunkSeq?: number;
  lexicalScore?: number;
  semanticScore?: number;
}

export interface RankedListMeta {
  source: "fts" | "vec";
  queryType: "original" | "lex" | "vec" | "hyde";
  query: string;
}

export interface RRFContribution {
  source: "fts" | "vec";
  queryType: "original" | "lex" | "vec" | "hyde";
  query: string;
  rank: number;
  weight: number;
  contribution: number;
}

export interface RRFScoreTrace {
  file: string;
  totalRrf: number;
  topRank: number;
  topRankBonus: number;
  contributions: RRFContribution[];
}

/**
 * Reciprocal Rank Fusion (RRF) with configurable per-list weights and top-rank bonus.
 */
export function reciprocalRankFusion(
  resultLists: RankedResult[][],
  weights: number[] = [],
  k: number = 60
): RankedResult[] {
  const scores = new Map<string, {
    result: RankedResult;
    rrfScore: number;
    topRank: number;
    lexicalScore?: number;
    semanticScore?: number;
  }>();

  for (let listIdx = 0; listIdx < resultLists.length; listIdx++) {
    const list = resultLists[listIdx];
    if (!list) continue;
    const weight = weights[listIdx] ?? 1.0;

    for (let rank = 0; rank < list.length; rank++) {
      const result = list[rank];
      if (!result) continue;
      const rrfContribution = weight / (k + rank + 1);
      const existing = scores.get(result.file);

      if (existing) {
        existing.rrfScore += rrfContribution;
        existing.topRank = Math.min(existing.topRank, rank);
        if (result.lexicalScore !== undefined && existing.lexicalScore === undefined) {
          existing.lexicalScore = result.lexicalScore;
        }
        if (result.semanticScore !== undefined && existing.semanticScore === undefined) {
          existing.semanticScore = result.semanticScore;
        }
      } else {
        scores.set(result.file, {
          result,
          rrfScore: rrfContribution,
          topRank: rank,
          lexicalScore: result.lexicalScore,
          semanticScore: result.semanticScore,
        });
      }
    }
  }

  // Top-rank bonus preserved verbatim from upstream qmd
  for (const entry of scores.values()) {
    if (entry.topRank === 0) {
      entry.rrfScore += 0.05;
    } else if (entry.topRank <= 2) {
      entry.rrfScore += 0.02;
    }
  }

  return Array.from(scores.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map(e => ({
      ...e.result,
      score: e.rrfScore,
      ...(e.lexicalScore !== undefined ? { lexicalScore: e.lexicalScore } : {}),
      ...(e.semanticScore !== undefined ? { semanticScore: e.semanticScore } : {}),
    }));
}

/**
 * Build per-item RRF contribution traces for explain/debug output.
 */
export function buildRrfTrace(
  resultLists: RankedResult[][],
  weights: number[] = [],
  listMeta: RankedListMeta[] = [],
  k: number = 60
): Map<string, RRFScoreTrace> {
  const traces = new Map<string, RRFScoreTrace>();

  for (let listIdx = 0; listIdx < resultLists.length; listIdx++) {
    const list = resultLists[listIdx];
    if (!list) continue;
    const weight = weights[listIdx] ?? 1.0;
    const meta = listMeta[listIdx] ?? ({
      source: "fts",
      queryType: "original",
      query: "",
    } as const);

    for (let rank0 = 0; rank0 < list.length; rank0++) {
      const result = list[rank0];
      if (!result) continue;
      const rank = rank0 + 1;
      const contribution = weight / (k + rank);
      const existing = traces.get(result.file);

      const entry: RRFContribution = {
        source: meta.source,
        queryType: meta.queryType,
        query: meta.query,
        rank,
        weight,
        contribution,
      };

      if (existing) {
        existing.totalRrf += contribution;
        existing.topRank = Math.min(existing.topRank, rank0);
        existing.contributions.push(entry);
      } else {
        traces.set(result.file, {
          file: result.file,
          totalRrf: contribution,
          topRank: rank0,
          topRankBonus: 0,
          contributions: [entry],
        });
      }
    }
  }

  for (const trace of traces.values()) {
    const bonus = trace.topRank === 0 ? 0.05 : trace.topRank <= 2 ? 0.02 : 0;
    trace.topRankBonus = bonus;
    trace.totalRrf += bonus;
  }

  return traces;
}
