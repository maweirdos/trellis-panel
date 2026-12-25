/**
 * @crux/kb-engine — Crux Knowledge Base & Hybrid Search Engine
 * Forked and deeply optimized from `tobi/qmd` (MIT, commit 335195b7).
 */

// Primary Crux Engine API
export { createKbEngine } from "./crux/engine";

// Crux Domain Types
export type {
  KbAccessContext,
  KbChunk,
  KbCollection,
  KbCreateCollectionInput,
  KbDocument,
  KbDocumentDetail,
  KbDocumentFormat,
  KbDocumentStatus,
  KbEmbeddingConfig,
  KbEngine,
  KbEngineOptions,
  KbEvidenceLevel,
  KbHighlightSpan,
  KbIndexProgressEvent,
  KbIngestBufferInput,
  KbIngestFileInput,
  KbListDocumentsFilter,
  KbRagEvidencePack,
  KbRetrievalMode,
  KbScope,
  KbSearchHit,
  KbSearchQuery,
  KbSearchResponse,
  KbSourceKind,
  KbSyncDirectoryInput,
  KbSyncDirectoryResult,
  KbUpdateCollectionInput,
  KbUpsertDocumentInput,
  KbUpsertDocumentResult,
  KbVisibility,
  KbWorkspaceStats,
} from "./crux/types";

// Crux Deep-Optimization Primitives
export {
  openNodeSqliteDatabase,
  applyDefaultBoundedPragmas,
  type NodeSqliteDatabase,
  type OpenNodeSqliteOptions,
} from "./crux/node-sqlite-adapter";
export { initializeKbSchema, KB_SCHEMA_VERSION } from "./crux/schema";
export {
  chunkDocumentStructured,
  estimateTokens,
  type StructuredChunk,
  type ChunkDocumentOptions,
} from "./crux/chunker";
export {
  tokenizeForFts,
  splitCodeIdentifier,
  expandCjkRun,
  extractWeightedTokens,
  parseQueryTerms,
  buildSafeFtsMatchQuery,
  buildHighlightedSnippet,
  type ParsedSearchTerms,
} from "./crux/cjk-code-tokenizer";
export {
  embedTextLocally,
  LocalFallbackEmbedder,
  LOCAL_EMBED_MODEL,
  LOCAL_EMBED_DIMENSIONS,
} from "./crux/local-fallback-embedder";
export { KbEmbedderCoordinator, type EmbedBatchOutcome } from "./crux/embedder";
export {
  float32ToBlob,
  blobToFloat32,
  dotProduct,
  upsertChunkVectors,
  searchVectorsPreFiltered,
  type VectorSearchCandidate,
} from "./crux/blob-vector-store";
export {
  parseDocumentBuffer,
  detectDocumentFormat,
  createBuiltinDocumentProcessor,
  PARSER_PIPELINE_FINGERPRINT,
  SUPPORTED_INGEST_EXTENSIONS,
  type ParsedDocument,
} from "./crux/parsers";
export {
  compileAccessPredicate,
  compileDocumentScopeWhere,
  type CompiledScopeWhere,
  type ScopeFilterInput,
} from "./crux/scope-acl";
export { buildRagEvidencePack, classifyEvidenceLevel } from "./crux/rag-pack";

// Ported Upstream `tobi/qmd` Primitives
export type { Database, Statement, SQLiteValue, SQLiteParams } from "./upstream/db";
export {
  BREAK_PATTERNS,
  CHUNK_SIZE_CHARS,
  CHUNK_OVERLAP_CHARS,
  CHUNK_WINDOW_CHARS,
  scanBreakPoints,
  findCodeFences,
  isInsideCodeFence,
  findBestCutoff,
  mergeBreakPoints,
  chunkDocumentWithBreakPoints,
  chunkDocument,
  isSurrogatePairBoundary,
  adjustSurrogateBoundary,
  addLineNumbers,
  type BreakPoint,
  type CodeFenceRegion,
} from "./upstream/chunking";
export {
  reciprocalRankFusion,
  buildRrfTrace,
  STRONG_SIGNAL_MIN_SCORE,
  STRONG_SIGNAL_MIN_GAP,
  RERANK_CANDIDATE_LIMIT,
  type RankedResult,
  type RankedListMeta,
  type RRFContribution,
  type RRFScoreTrace,
} from "./upstream/rrf";
export {
  normalizeCjkForFTS,
  containsCjk,
  extractIntentTerms,
  extractSnippet,
  type SnippetResult,
} from "./upstream/snippet";
export {
  extractDocumentMetadata,
  normalizeMetadata,
  sanitizeMetadata,
  getFrontmatterYaml,
  stripFrontmatter,
  parseSimpleYaml,
  METADATA_EXTRACTION_VERSION,
  METADATA_LIMITS,
  type DocumentMetadata,
  type MetadataScalar,
  type MetadataScalarArray,
  type MetadataValue,
  type MetadataValueType,
  type MetadataExtractionResult,
} from "./upstream/metadata";
export {
  parseMetadataFilter,
  parseMetadataMatch,
  compileMetadataFilter,
  compileMetadataMatch,
  MetadataFilterError,
  METADATA_FILTER_LIMITS,
  type MetadataFilter,
  type MetadataMatch,
  type MetadataCondition,
  type MetadataEntryCondition,
  type CompiledMetadataFilter,
  type FilterScope,
} from "./upstream/metadata-filter";
export {
  initializeMetadataSchema,
  replaceDocumentMetadata,
  syncDocumentMetadata,
  loadDocumentMetadata,
  deleteDocumentMetadata,
} from "./upstream/metadata-store";
export {
  executeProcessor,
  validateProcessorDocuments,
  snapshotProcessor,
  ProcessorFailure,
  PROCESSOR_INPUT_LIMIT,
  type DocumentProcessor,
  type ProcessorInput,
  type ProcessorDocument,
} from "./upstream/processors";
export { postModelJson, type PostModelJsonOptions, type RemoteFetchImpl } from "./upstream/remote-http";
export {
  RemoteEmbedder,
  parseRemoteEmbedUri,
  isRemoteEmbedModel,
  type RemoteEmbedOptions,
} from "./upstream/remote-embed";
export {
  JevReranker,
  parseDecisionModelUri,
  isRemoteRerankModel,
  JEV_ENDPOINT,
  type JevRerankOptions,
  type RerankDocument,
  type RerankResult,
  type RerankResultItem,
  type DecisionRerankStyle,
  type DecisionRerankApi,
  type ParsedDecisionModel,
} from "./upstream/jev";
