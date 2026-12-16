/**
 * Ported & enhanced from tobi/qmd (MIT) — src/jev.ts
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * External reranker supporting upstream QMD decision-model protocols
 * (`system-one`, `openai-decisions` in `pair`/`batch`/`choice` styles)
 * PLUS standard `/rerank` endpoints (Cohere / Jina / BGE / SiliconFlow / vLLM).
 */

import { createHash } from "node:crypto";
import { postModelJson, type RemoteFetchImpl } from "./remote-http";

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const INSTRUCTIONS = "Does the document contain information that answers or directly addresses the search query?";
const CHOICE_INSTRUCTIONS = "Which document best answers or directly addresses the search query?";
const CRITERIA_TRUE = "Contains information that answers or directly addresses the search query.";
const CRITERIA_FALSE = "Unrelated or only superficial keyword overlap without answering the query.";
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const BATCH_MAX_DOCS = 30;

export interface RerankDocument {
  file: string;
  text: string;
  title?: string;
}

export interface RerankResultItem {
  file: string;
  index: number;
  score: number;
}

export interface RerankResult {
  model: string;
  results: RerankResultItem[];
}

export type DecisionRerankStyle = "pair" | "batch" | "choice";
export type DecisionRerankApi = "system-one" | "openai-decisions" | "standard-rerank";

export type JevRerankOptions = {
  revision?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  style?: DecisionRerankStyle;
  api?: DecisionRerankApi;
  fetchImpl?: RemoteFetchImpl;
  timeoutMs?: number;
};

export function isRemoteRerankModel(uri: string): boolean {
  return uri.startsWith("typesafe:") || /^https?:/i.test(uri);
}

function validIdentity(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 256
    && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

export type ParsedDecisionModel = Readonly<{
  endpoint: string;
  modelId: string;
  isTypeSafe: boolean;
  isStandardRerank: boolean;
}>;

export function parseDecisionModelUri(uri: string): ParsedDecisionModel {
  if (typeof uri !== "string") {
    throw new Error("Invalid rerank model URI");
  }
  if (uri.startsWith("typesafe:")) {
    const modelId = uri.slice(9);
    if (!validIdentity(modelId)) throw new Error("Invalid TypeSafe rerank model");
    return Object.freeze({ endpoint: JEV_ENDPOINT, modelId, isTypeSafe: true, isStandardRerank: false });
  }
  try {
    if (!/^https?:\/\//i.test(uri) || uri.length > 4096 || /[\s\x00-\x1f\x7f-\x9f\\]/.test(uri)) {
      throw new Error();
    }
    const url = new URL(uri);
    if (!url.hostname || url.username || url.password || url.search || uri.includes("?")) throw new Error();
    const modelId = decodeURIComponent(url.hash.slice(1));
    if (!validIdentity(modelId)) throw new Error();
    url.hash = "";
    const rawHref = url.href.replace(/\/+$/, "");
    const pathname = url.pathname.replace(/\/+$/, "");
    const isStandardRerank = /\/rerank$/i.test(pathname);
    const endpoint = /\/(?:decisions|systemone|decision|run|rerank)$/i.test(pathname)
      ? rawHref
      : `${rawHref}/rerank`;
    return Object.freeze({
      endpoint,
      modelId,
      isTypeSafe: false,
      isStandardRerank: isStandardRerank || /\/rerank$/i.test(endpoint),
    });
  } catch {
    throw new Error("Invalid remote rerank URI (expected typesafe:model or http[s]://endpoint#model)");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validProb(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function docKey(index: number): string {
  return `D${String(index).padStart(2, "0")}`;
}

function extractAnswer(body: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
  const answers = body.answers;
  if (record(answers)) {
    const entry = answers[id];
    return record(entry) ? entry : undefined;
  }
  if (Array.isArray(answers)) {
    const entry = answers.find(item => record(item) && item.name === id);
    return record(entry) ? entry : undefined;
  }
  return undefined;
}

function extractBoolProb(body: unknown, id: string, api: DecisionRerankApi): number {
  if (!record(body)) throw new Error("Invalid rerank response");
  const ans = extractAnswer(body, id);
  if (!ans || ans.type === "refusal") throw new Error("Invalid rerank response");
  const score = api === "openai-decisions" ? (ans.probability ?? ans.noul) : (ans.noul ?? ans.probability);
  if (!validProb(score)) throw new Error("Invalid rerank response");
  return score;
}

function extractChoiceProbs(body: unknown, keys: readonly string[]): number[] {
  if (!record(body)) throw new Error("Invalid rerank response");
  const ans = extractAnswer(body, "best");
  if (!ans || ans.type === "refusal") throw new Error("Invalid rerank response");
  const rawProbs = ans.probabilities;
  const probMap = new Map<string, number>();
  if (record(rawProbs)) {
    for (const [k, v] of Object.entries(rawProbs)) {
      if (validProb(v)) probMap.set(k, v);
    }
  } else if (Array.isArray(rawProbs)) {
    for (const item of rawProbs) {
      if (record(item) && typeof item.value === "string" && validProb(item.probability)) {
        probMap.set(item.value, item.probability);
      }
    }
  } else {
    throw new Error("Invalid rerank response");
  }
  return keys.map(k => {
    const score = probMap.get(k);
    if (score === undefined) throw new Error("Invalid rerank response");
    return score;
  });
}

export class JevReranker {
  private readonly target: ParsedDecisionModel;
  private readonly model: string;
  private readonly style: DecisionRerankStyle;
  private readonly api: DecisionRerankApi;
  private readonly options: Readonly<JevRerankOptions>;
  readonly modelName: string;

  constructor(uri: string, options: JevRerankOptions = {}) {
    this.target = parseDecisionModelUri(uri);
    this.model = this.target.modelId;
    this.options = Object.freeze({ ...options });
    this.style = options.style ?? (this.target.isTypeSafe ? "pair" : "batch");
    this.api = options.api ?? (this.target.isStandardRerank ? "standard-rerank" : "system-one");

    const identity = JSON.stringify([this.target.endpoint, this.model, this.options.revision ?? "", this.api, this.style]);
    const prefix = this.target.isTypeSafe ? "remote-typesafe" : "remote-rerank";
    this.modelName = `${prefix}:${createHash("sha256").update(identity).digest("hex").slice(0, 24)}`;
  }

  private buildBatchPayload(query: string, chunk: readonly { text: string; title?: string }[]): { payload: unknown; keys: string[] } {
    const keys = chunk.map((_, idx) => docKey(idx));
    const documents = Object.fromEntries(
      chunk.map((doc, idx) => [keys[idx]!, doc.title ? { title: doc.title, text: doc.text } : { text: doc.text }]),
    );
    const state = { query, documents };
    if (this.api === "openai-decisions") {
      return {
        keys,
        payload: {
          model: this.model,
          input: JSON.stringify(state),
          questions: keys.map(key => ({
            type: "predicate",
            name: key,
            instructions: `Is document ${key} relevant to the query?\n\nTrue means: ${CRITERIA_TRUE}\nFalse means: ${CRITERIA_FALSE}`,
          })),
        },
      };
    }
    return {
      keys,
      payload: {
        model: this.model,
        state,
        questions: Object.fromEntries(
          keys.map(key => [
            key,
            {
              type: "noul",
              instructions: `Is document ${key} relevant to the query?`,
              criteria: { true: CRITERIA_TRUE, false: CRITERIA_FALSE },
            },
          ]),
        ),
      },
    };
  }

  async rerank(query: string, documents: RerankDocument[], callerSignal?: AbortSignal): Promise<RerankResult> {
    callerSignal?.throwIfAborted();
    if (!query.trim() || documents.length === 0) return { model: this.modelName, results: [] };
    const docs = documents.slice(0, 64);

    const reqOpts = {
      apiKey: this.options.apiKey,
      apiKeyEnv: this.options.apiKeyEnv ?? (this.target.isTypeSafe ? "TYPESAFE_API_KEY" : undefined),
      signal: callerSignal,
      timeoutMs: this.options.timeoutMs,
      fetchImpl: this.options.fetchImpl,
    };

    if (this.api === "standard-rerank") {
      const body = await postModelJson(
        this.target.endpoint,
        {
          model: this.model,
          query,
          documents: docs.map(d => (d.title ? `${d.title}\n${d.text}` : d.text)),
          top_n: docs.length,
        },
        reqOpts
      );
      if (!record(body) || !Array.isArray(body.results)) {
        throw new Error("Invalid standard rerank response");
      }
      const scores = new Array<number>(docs.length).fill(0);
      for (const item of body.results) {
        if (!record(item)) continue;
        const idx = typeof item.index === "number" ? item.index : -1;
        const score = typeof item.relevance_score === "number" ? item.relevance_score
          : typeof item.score === "number" ? item.score : 0;
        if (idx >= 0 && idx < docs.length && Number.isFinite(score)) {
          scores[idx] = score;
        }
      }
      return {
        model: this.modelName,
        results: docs.map((doc, index) => ({ file: doc.file, index, score: scores[index]! }))
          .sort((a, b) => b.score - a.score || a.index - b.index),
      };
    }

    if (this.style === "choice") {
      const keys = docs.map((_, idx) => docKey(idx));
      const docMap = Object.fromEntries(
        docs.map((doc, idx) => [keys[idx]!, doc.title ? { title: doc.title, text: doc.text } : { text: doc.text }])
      );
      const payload = this.api === "openai-decisions"
        ? {
            model: this.model,
            input: JSON.stringify({ query, documents: docMap }),
            questions: [{ type: "choice", name: "best", instructions: CHOICE_INSTRUCTIONS, choices: keys.map(k => ({ value: k })) }],
          }
        : {
            model: this.model,
            state: { query, documents: docMap },
            questions: { best: { type: "choice", instructions: CHOICE_INSTRUCTIONS, criteria: Object.fromEntries(keys.map(k => [k, `Document ${k}`])) } },
          };
      const body = await postModelJson(this.target.endpoint, payload, reqOpts);
      const scores = extractChoiceProbs(body, keys);
      return {
        model: this.modelName,
        results: docs.map((doc, index) => ({ file: doc.file, index, score: scores[index]! }))
          .sort((a, b) => b.score - a.score || a.index - b.index),
      };
    }

    // batch / pair mode
    const scores = new Array<number>(docs.length).fill(0);
    for (let cursor = 0; cursor < docs.length; cursor += BATCH_MAX_DOCS) {
      const slice = docs.slice(cursor, cursor + BATCH_MAX_DOCS);
      const { payload, keys } = this.buildBatchPayload(query, slice);
      if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_INPUT_BYTES) {
        throw new Error("Rerank inputs exceed byte limit");
      }
      const body = await postModelJson(this.target.endpoint, payload, reqOpts);
      for (let i = 0; i < keys.length; i++) {
        scores[cursor + i] = extractBoolProb(body, keys[i]!, this.api);
      }
    }

    return {
      model: this.modelName,
      results: docs.map((doc, index) => ({ file: doc.file, index, score: scores[index]! }))
        .sort((a, b) => b.score - a.score || a.index - b.index),
    };
  }
}
