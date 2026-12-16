/**
 * Ported & enhanced from tobi/qmd (MIT) — src/remote-embed.ts
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * OpenAI-compatible & Ollama `/embeddings` client with strict URI validation
 * and opaque vector-space model identity hashing.
 */

import { createHash } from "node:crypto";
import { postModelJson, type RemoteFetchImpl } from "./remote-http";

export type RemoteEmbedOptions = {
  dimensions?: number;
  revision?: string;
  /** Environment variable NAME, never a credential value in config files. */
  apiKeyEnv?: string;
  /** Direct runtime credential injected from Crux protectedStorage. */
  apiKey?: string;
  /** Optional custom fetch (e.g. proxiedFetch). */
  fetchImpl?: RemoteFetchImpl;
  timeoutMs?: number;
};

export function isRemoteEmbedModel(uri: string): boolean {
  return /^https?:/i.test(uri);
}

export function parseRemoteEmbedUri(uri: string): Readonly<{ apiBase: string; modelId: string }> {
  try {
    if (!/^https?:\/\//i.test(uri) || uri.length > 4096 || /[\s\x00-\x1f\x7f-\x9f\\]/.test(uri) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(uri)) {
      throw new Error();
    }
    if (uri.slice(uri.indexOf("://") + 3).split(/[/?#]/, 1)[0]!.includes("@")) throw new Error();
    const url = new URL(uri);
    if (!isRemoteEmbedModel(uri) || !url.hostname || url.username || url.password || url.search || uri.includes("?")) {
      throw new Error();
    }
    const modelId = decodeURIComponent(url.hash.slice(1));
    if (!modelId.trim() || modelId.length > 256 || /[\x00-\x1f\x7f]/.test(modelId)) throw new Error();
    url.hash = "";
    return Object.freeze({ apiBase: url.href.replace(/\/+$/, ""), modelId });
  } catch {
    throw new Error("Invalid remote embedding URI (expected http[s] API-base#model-id without credentials or query)");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class RemoteEmbedder {
  private readonly endpoint: ReturnType<typeof parseRemoteEmbedUri>;
  private readonly options: Readonly<RemoteEmbedOptions>;
  readonly modelName: string;

  constructor(uri: string, options: RemoteEmbedOptions = {}) {
    this.endpoint = parseRemoteEmbedUri(uri);
    if (options.dimensions !== undefined && (!Number.isInteger(options.dimensions) || options.dimensions < 1 || options.dimensions > 4096)) {
      throw new Error("Invalid remote embedding dimensions");
    }
    this.options = Object.freeze({ ...options });
    const identity = JSON.stringify([
      this.endpoint.apiBase,
      this.endpoint.modelId,
      this.options.dimensions ?? "server-default",
      this.options.revision ?? "",
      "crux-qmd-remote-embed/v1",
    ]);
    this.modelName = `remote-openai:${createHash("sha256").update(identity).digest("hex").slice(0, 24)}`;
  }

  async embedBatch(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    signal?.throwIfAborted();
    if (!Array.isArray(texts) || texts.length > 64 || texts.some(text => typeof text !== "string" || !text.length || Buffer.byteLength(text, "utf8") > 64 * 1024)) {
      throw new Error("Invalid remote embedding inputs (max 64 inputs, 64 KiB each)");
    }
    if (texts.length === 0) return [];

    const count = texts.length;
    const endpointUrl = this.endpoint.apiBase.endsWith("/embeddings")
      ? this.endpoint.apiBase
      : `${this.endpoint.apiBase}/embeddings`;

    const body = await postModelJson(
      endpointUrl,
      {
        model: this.endpoint.modelId,
        input: [...texts],
        encoding_format: "float",
        ...(this.options.dimensions !== undefined ? { dimensions: this.options.dimensions } : {}),
      },
      {
        apiKey: this.options.apiKey,
        apiKeyEnv: this.options.apiKeyEnv,
        signal,
        timeoutMs: this.options.timeoutMs,
        fetchImpl: this.options.fetchImpl,
      }
    );

    const invalid = () => new Error("Invalid remote embedding response");
    if (!record(body) || !Array.isArray(body.data) || body.data.length !== count) throw invalid();

    const vectors: Float32Array[] = new Array(count);
    let dimension = this.options.dimensions;
    for (let pos = 0; pos < body.data.length; pos++) {
      const item: unknown = body.data[pos];
      if (!record(item) || !Array.isArray(item.embedding)) throw invalid();
      const idx = typeof item.index === "number" && Number.isInteger(item.index) ? item.index : pos;
      if (idx < 0 || idx >= count || vectors[idx] !== undefined) throw invalid();
      const rawVec: unknown[] = item.embedding;
      dimension ??= rawVec.length;
      if (!dimension || dimension > 4096 || rawVec.length !== dimension) throw invalid();
      const out = new Float32Array(dimension);
      let normSq = 0;
      for (let i = 0; i < dimension; i++) {
        const v = rawVec[i];
        if (typeof v !== "number" || !Number.isFinite(v)) throw invalid();
        out[i] = v;
        normSq += v * v;
      }
      if (normSq === 0) throw invalid();
      const invNorm = 1 / Math.sqrt(normSq);
      for (let i = 0; i < dimension; i++) out[i] = out[i]! * invNorm;
      vectors[idx] = out;
    }

    signal?.throwIfAborted();
    return vectors;
  }
}
