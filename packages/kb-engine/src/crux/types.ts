/**
 * Core domain types for @crux/kb-engine.
 * Structurally aligned with Crux's Knowledge Base v2 contract (`src/shared/kb-v2.ts`).
 */

import type { DatabaseSync } from "node:sqlite";
import type { MetadataFilter } from "@kb-engine/upstream/metadata-filter";
import type { RemoteFetchImpl } from "@kb-engine/upstream/remote-http";

export type KbScope = "personal" | "team" | "project";
export type KbVisibility = "personal" | "project" | "team";
export type KbSourceKind =
  | "upload"
  | "note"
  | "url"
  | "project-folder"
  | "trellis-spec"
  | "team-material"
  | "creation"
  | "external-weknora";
export type KbDocumentStatus = "ready" | "indexing" | "error" | "disabled";
export type KbRetrievalMode = "hybrid" | "lexical" | "semantic";
export type KbDocumentFormat =
  | "md"
  | "txt"
  | "pdf"
  | "docx"
  | "xlsx"
  | "csv"
  | "json"
  | "html"
  | "code"
  | "spec"
  | "creation"
  | "material";
export type KbEvidenceLevel = "high" | "medium" | "low" | "insufficient";

export interface KbCollection {
  id: string;
  name: string;
  icon?: string;
  scope: KbScope;
  spaceId?: string;
  projectId?: string;
  teamId?: string;
  visibility: KbVisibility;
  sourceKind: KbSourceKind;
  sourcePath?: string;
  autoSync?: boolean;
  documentCount: number;
  chunkCount: number;
  updatedAt: number;
  createdAt: number;
  readonly?: boolean;
  ownerId?: string;
}

export interface KbDocument {
  id: string;
  collectionId: string;
  title: string;
  format: KbDocumentFormat;
  sourceKind: KbSourceKind;
  sourceUri?: string;
  relativePath?: string;
  scope: KbScope;
  spaceId?: string;
  projectId?: string;
  teamId?: string;
  visibility: KbVisibility;
  ownerId?: string;
  ownerName?: string;
  status: KbDocumentStatus;
  enabled: boolean;
  errorMessage?: string;
  contentHash: string;
  sizeBytes: number;
  chunkCount: number;
  wordCount: number;
  tags: string[];
  excerpt: string;
  version?: number;
  materialId?: string;
  materialVersionId?: string;
  creationId?: string;
  linkedTaskIds: string[];
  covers?: string[];
  stale?: boolean;
  staleReason?: string;
  updatedAt: number;
  createdAt: number;
}

export interface KbDocumentDetail extends KbDocument {
  content: string;
  frontmatter?: Record<string, unknown>;
  editable: boolean;
  diskMtimeMs?: number;
  backlinks?: Array<{ path: string; title: string; line: number; excerpt: string }>;
}

export interface KbChunk {
  id: string;
  documentId: string;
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

export interface KbHighlightSpan {
  start: number;
  end: number;
}

export interface KbAccessContext {
  userId?: string;
  teamIds?: string[];
  projectIds?: string[];
  spaceIds?: string[];
  allowPersonal?: boolean;
  isAdmin?: boolean;
}

export interface KbSearchQuery {
  query: string;
  mode?: KbRetrievalMode;
  scope?: KbScope | "all";
  spaceId?: string;
  teamId?: string;
  projectId?: string;
  collectionIds?: string[];
  formats?: string[];
  tags?: string[];
  status?: KbDocumentStatus;
  topK?: number;
  minScore?: number;
  includeDisabled?: boolean;
  pinnedMaterialVersionId?: string;
  pinnedTaskId?: string;
  metadataFilter?: MetadataFilter;
}

export interface KbSearchHit {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  collectionId: string;
  collectionName: string;
  format: KbDocumentFormat;
  sourceKind: KbSourceKind;
  relativePath?: string;
  scope: KbScope;
  spaceId?: string;
  chunkSeq: number;
  headingPath: string[];
  startLine: number;
  endLine: number;
  pageNumber?: number;
  sheetName?: string;
  score: number;
  lexicalScore?: number;
  semanticScore?: number;
  snippet: string;
  highlights: KbHighlightSpan[];
  chunkText: string;
  contentHash: string;
  version?: number;
  updatedAt: number;
}

export interface KbSearchResponse {
  hits: KbSearchHit[];
  totalCandidates: number;
  mode: KbRetrievalMode;
  usedRemoteEmbedding: boolean;
  usedReranker: boolean;
  durationMs: number;
  evidenceLevel: KbEvidenceLevel;
}

export interface KbRagEvidencePack {
  query: string;
  evidenceLevel: KbEvidenceLevel;
  totalChars: number;
  citations: KbSearchHit[];
  formattedContext: string;
}

export interface KbEmbeddingConfig {
  mode: "local" | "remote";
  provider?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  dimensions?: number;
  rerankBaseUrl?: string;
  rerankModel?: string;
  rerankApiKey?: string;
  rerankApiKeyEnv?: string;
  fetchImpl?: RemoteFetchImpl;
}

export interface KbWorkspaceStats {
  totalCollections: number;
  totalDocuments: number;
  totalChunks: number;
  indexedDocuments: number;
  indexingDocuments: number;
  errorDocuments: number;
  lastSyncedAt?: number;
  embeddingMode: "local" | "remote";
  weknoraConnected: boolean;
}

export interface KbIndexProgressEvent {
  collectionId: string;
  documentId?: string;
  phase: "scanning" | "parsing" | "chunking" | "embedding" | "indexing" | "done" | "error";
  processed: number;
  total: number;
  currentPath?: string;
  message?: string;
}

export interface KbCreateCollectionInput {
  id?: string;
  name: string;
  icon?: string;
  scope: KbScope;
  spaceId?: string;
  projectId?: string;
  teamId?: string;
  visibility?: KbVisibility;
  sourceKind?: KbSourceKind;
  sourcePath?: string;
  autoSync?: boolean;
  readonly?: boolean;
  ownerId?: string;
}

export interface KbUpdateCollectionInput {
  name?: string;
  icon?: string;
  visibility?: KbVisibility;
  sourcePath?: string;
  autoSync?: boolean;
  readonly?: boolean;
}

export interface KbUpsertDocumentInput {
  id?: string;
  collectionId: string;
  title: string;
  content: string;
  format?: KbDocumentFormat;
  sourceKind?: KbSourceKind;
  sourceUri?: string;
  relativePath?: string;
  scope?: KbScope;
  spaceId?: string;
  projectId?: string;
  teamId?: string;
  visibility?: KbVisibility;
  ownerId?: string;
  ownerName?: string;
  enabled?: boolean;
  tags?: string[];
  frontmatter?: Record<string, unknown>;
  extraMetadata?: Record<string, unknown>;
  version?: number;
  materialId?: string;
  materialVersionId?: string;
  creationId?: string;
  linkedTaskIds?: string[];
  covers?: string[];
  stale?: boolean;
  staleReason?: string;
  diskMtimeMs?: number;
  sizeBytes?: number;
  processorFingerprint?: string;
  forceReindex?: boolean;
}

export interface KbUpsertDocumentResult {
  document: KbDocument;
  skipped: boolean;
  chunksWritten: number;
}

export interface KbIngestBufferInput {
  id?: string;
  collectionId: string;
  filename: string;
  bytes: Uint8Array | Buffer;
  title?: string;
  sourceKind?: KbSourceKind;
  sourceUri?: string;
  relativePath?: string;
  scope?: KbScope;
  spaceId?: string;
  projectId?: string;
  teamId?: string;
  visibility?: KbVisibility;
  ownerId?: string;
  ownerName?: string;
  tags?: string[];
  version?: number;
  materialId?: string;
  materialVersionId?: string;
  creationId?: string;
  linkedTaskIds?: string[];
  diskMtimeMs?: number;
  forceReindex?: boolean;
}

export interface KbIngestFileInput extends Omit<KbIngestBufferInput, "filename" | "bytes"> {
  filePath: string;
  filename?: string;
}

export interface KbSyncDirectoryInput {
  collectionId: string;
  directoryPath: string;
  extensions?: string[];
  ignoreDirs?: string[];
  maxDepth?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  pruneMissing?: boolean;
  sourceKind?: KbSourceKind;
  scope?: KbScope;
  spaceId?: string;
  projectId?: string;
  teamId?: string;
  visibility?: KbVisibility;
  ownerId?: string;
  ownerName?: string;
  onProgress?: (event: KbIndexProgressEvent) => void;
  signal?: AbortSignal;
}

export interface KbSyncDirectoryResult {
  collectionId: string;
  scanned: number;
  indexed: number;
  skipped: number;
  deleted: number;
  errors: Array<{ relativePath: string; error: string }>;
  durationMs: number;
}

export interface KbListDocumentsFilter {
  collectionId?: string;
  collectionIds?: string[];
  scope?: KbScope | "all";
  spaceId?: string;
  teamId?: string;
  projectId?: string;
  formats?: string[];
  sourceKinds?: KbSourceKind[];
  status?: KbDocumentStatus;
  tags?: string[];
  enabled?: boolean;
  search?: string;
  materialId?: string;
  materialVersionId?: string;
  limit?: number;
  offset?: number;
}

export interface KbEngineOptions {
  /** SQLite file path or ':memory:'. */
  dbPath: string;
  /** Optional hook to apply host-specific pragmas (e.g., Crux's applyBoundedSqlitePragmas). */
  configureDatabase?: (db: DatabaseSync) => void;
  /** Optional embedding & reranker configuration (defaults to 100% local offline). */
  embedding?: KbEmbeddingConfig;
  /** Optional chunking parameters (defaults: maxChars=1600, overlapChars=220, windowChars=320). */
  chunking?: {
    maxChars?: number;
    overlapChars?: number;
    windowChars?: number;
  };
  /** Optional progress callback for indexing/sync operations. */
  onProgress?: (event: KbIndexProgressEvent) => void;
}

export interface KbEngine {
  listCollections(filter?: { scope?: KbScope | "all"; spaceId?: string; teamId?: string; projectId?: string }, access?: KbAccessContext): KbCollection[];
  getCollection(id: string): KbCollection | null;
  createCollection(input: KbCreateCollectionInput): KbCollection;
  updateCollection(id: string, patch: KbUpdateCollectionInput): KbCollection | null;
  deleteCollection(id: string): boolean;

  upsertDocument(input: KbUpsertDocumentInput): Promise<KbUpsertDocumentResult>;
  ingestBuffer(input: KbIngestBufferInput, signal?: AbortSignal): Promise<KbUpsertDocumentResult>;
  ingestFile(input: KbIngestFileInput, signal?: AbortSignal): Promise<KbUpsertDocumentResult>;
  syncDirectory(input: KbSyncDirectoryInput): Promise<KbSyncDirectoryResult>;

  listDocuments(filter?: KbListDocumentsFilter, access?: KbAccessContext): KbDocument[];
  getDocument(id: string): KbDocumentDetail | null;
  setDocumentEnabled(id: string, enabled: boolean): KbDocument | null;
  updateDocumentLinks(id: string, patch: { linkedTaskIds?: string[]; tags?: string[]; visibility?: KbVisibility; spaceId?: string; version?: number; materialId?: string; materialVersionId?: string; stale?: boolean; staleReason?: string }): KbDocument | null;
  deleteDocument(id: string): boolean;
  reindexDocument(id: string): Promise<KbUpsertDocumentResult | null>;
  reindexCollection(collectionId: string, signal?: AbortSignal): Promise<{ reindexed: number; errors: number }>;
  listChunks(documentId: string): KbChunk[];

  search(query: KbSearchQuery, access?: KbAccessContext, signal?: AbortSignal): Promise<KbSearchResponse>;
  buildRagContext(
    query: KbSearchQuery,
    options?: { maxChars?: number; access?: KbAccessContext; signal?: AbortSignal }
  ): Promise<KbRagEvidencePack>;

  updateEmbeddingConfig(config: KbEmbeddingConfig): void;
  getEmbeddingConfig(): KbEmbeddingConfig;
  getStats(access?: KbAccessContext, extra?: { weknoraConnected?: boolean }): KbWorkspaceStats;
  close(): void;
}
