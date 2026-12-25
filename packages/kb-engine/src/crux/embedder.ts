/**
 * Crux 3-Tier Hybrid Embedding & Reranking Coordinator.
 *
 * - Tier 1 (Default): Local deterministic 256-dim CJK+Code feature-hashing TF-IDF embedder.
 * - Tier 2 (Optional): OpenAI-compatible / Ollama remote `/embeddings` via ported QMD `RemoteEmbedder`.
 * - Tier 3 (Optional): External reranker via ported QMD `JevReranker` (`system-one`, `openai-decisions`, or `/rerank`).
 */

import { JevReranker, type RerankDocument, type RerankResult } from "@kb-engine/upstream/jev";
import { RemoteEmbedder } from "@kb-engine/upstream/remote-embed";
import { LocalFallbackEmbedder } from "./local-fallback-embedder";
import type { KbEmbeddingConfig } from "./types";

export interface EmbedBatchOutcome {
  vectors: Float32Array[];
  modelName: string;
  usedRemote: boolean;
}

export class KbEmbedderCoordinator {
  private readonly local = new LocalFallbackEmbedder();
  private config: KbEmbeddingConfig;
  private remoteEmbedder: RemoteEmbedder | null = null;
  private remoteReranker: JevReranker | null = null;

  constructor(config?: KbEmbeddingConfig) {
    this.config = config ? { ...config } : { mode: "local" };
    this.rebuildClients();
  }

  private rebuildClients(): void {
    this.remoteEmbedder = null;
    this.remoteReranker = null;

    if (this.config.mode === "remote" && this.config.baseUrl && this.config.model) {
      const base = this.config.baseUrl.trim().replace(/\/+$/, "");
      const model = this.config.model.trim();
      if (base && model) {
        try {
          this.remoteEmbedder = new RemoteEmbedder(`${base}#${encodeURIComponent(model)}`, {
            dimensions: this.config.dimensions,
            apiKey: this.config.apiKey,
            apiKeyEnv: this.config.apiKeyEnv,
            fetchImpl: this.config.fetchImpl,
          });
        } catch {
          this.remoteEmbedder = null;
        }
      }
    }

    if (this.config.rerankBaseUrl && this.config.rerankModel) {
      const base = this.config.rerankBaseUrl.trim().replace(/\/+$/, "");
      const model = this.config.rerankModel.trim();
      if (base && model) {
        try {
          const uri = base.startsWith("typesafe:") ? base : `${base}#${encodeURIComponent(model)}`;
          this.remoteReranker = new JevReranker(uri, {
            apiKey: this.config.rerankApiKey ?? this.config.apiKey,
            apiKeyEnv: this.config.rerankApiKeyEnv ?? this.config.apiKeyEnv,
            fetchImpl: this.config.fetchImpl,
          });
        } catch {
          this.remoteReranker = null;
        }
      }
    }
  }

  updateConfig(config: KbEmbeddingConfig): void {
    this.config = { ...config };
    this.rebuildClients();
  }

  getConfig(): KbEmbeddingConfig {
    return {
      mode: this.config.mode,
      provider: this.config.provider,
      baseUrl: this.config.baseUrl,
      model: this.config.model,
      dimensions: this.config.dimensions,
      rerankBaseUrl: this.config.rerankBaseUrl,
      rerankModel: this.config.rerankModel,
    };
  }

  get activeModelName(): string {
    return this.remoteEmbedder ? this.remoteEmbedder.modelName : this.local.modelName;
  }

  get isRemoteConfigured(): boolean {
    return this.remoteEmbedder !== null;
  }

  get isRerankerConfigured(): boolean {
    return this.remoteReranker !== null;
  }

  async embedDocuments(texts: string[], signal?: AbortSignal): Promise<EmbedBatchOutcome> {
    if (texts.length === 0) {
      return { vectors: [], modelName: this.activeModelName, usedRemote: this.remoteEmbedder !== null };
    }
    if (this.remoteEmbedder) {
      try {
        const allVectors: Float32Array[] = [];
        for (let i = 0; i < texts.length; i += 32) {
          const slice = texts.slice(i, i + 32).map(t => t.slice(0, 12_000));
          const batch = await this.remoteEmbedder.embedBatch(slice, signal);
          allVectors.push(...batch);
        }
        return { vectors: allVectors, modelName: this.remoteEmbedder.modelName, usedRemote: true };
      } catch {
        // Fall back to deterministic local embedder so indexing never stalls offline
      }
    }
    const vectors = await this.local.embedBatch(texts);
    return { vectors, modelName: this.local.modelName, usedRemote: false };
  }

  async embedQuery(query: string, preferredModel?: string, signal?: AbortSignal): Promise<EmbedBatchOutcome> {
    if (this.remoteEmbedder && (!preferredModel || preferredModel === this.remoteEmbedder.modelName)) {
      try {
        const [vec] = await this.remoteEmbedder.embedBatch([query.slice(0, 4000)], signal);
        if (vec) {
          return { vectors: [vec], modelName: this.remoteEmbedder.modelName, usedRemote: true };
        }
      } catch {
        // Fall back gracefully to local embedder
      }
    }
    return {
      vectors: [this.local.embedSync(query)],
      modelName: this.local.modelName,
      usedRemote: false,
    };
  }

  async rerank(
    query: string,
    documents: RerankDocument[],
    signal?: AbortSignal
  ): Promise<{ result: RerankResult | null; usedReranker: boolean }> {
    if (!this.remoteReranker || documents.length <= 1) {
      return { result: null, usedReranker: false };
    }
    try {
      const result = await this.remoteReranker.rerank(query, documents, signal);
      return { result, usedReranker: true };
    } catch {
      return { result: null, usedReranker: false };
    }
  }
}
