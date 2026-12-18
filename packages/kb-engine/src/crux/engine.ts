/**
 * Crux Knowledge Base Engine (`createKbEngine`).
 *
 * Orchestrates upstream `tobi/qmd` core primitives (content-addressed SQLite store,
 * structure-aware break-point chunking, Reciprocal Rank Fusion, MetadataFilter SQL AST,
 * remote embedding & Jev reranking) with Crux deep optimizations (`node:sqlite`,
 * Float32 BLOB vector store, CJK bigram + code tokenizer, multi-format processors,
 * Team Collaboration ACL/scope filtering, and budgeted Agent RAG evidence packs).
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import type { SQLiteValue } from "@kb-engine/upstream/db";
import { syncDocumentMetadata } from "@kb-engine/upstream/metadata-store";
import { reciprocalRankFusion, type RankedResult } from "@kb-engine/upstream/rrf";
import {
  findPreferredVectorModel,
  hasEmbeddingsForHash,
  searchVectorsPreFiltered,
  upsertChunkVectors,
} from "./blob-vector-store";
import { chunkDocumentStructured } from "./chunker";
import {
  buildHighlightedSnippet,
  buildSafeFtsMatchQuery,
  parseQueryTerms,
  tokenizeForFts,
} from "./cjk-code-tokenizer";
import { KbEmbedderCoordinator } from "./embedder";
import { LOCAL_EMBED_MODEL } from "./local-fallback-embedder";
import { openNodeSqliteDatabase, type NodeSqliteDatabase } from "./node-sqlite-adapter";
import {
  detectDocumentFormat,
  parseDocumentBuffer,
  SUPPORTED_INGEST_EXTENSIONS,
} from "./parsers";
import { buildRagEvidencePack, classifyEvidenceLevel } from "./rag-pack";
import { initializeKbSchema } from "./schema";
import { compileAccessPredicate, compileDocumentScopeWhere } from "./scope-acl";
import type {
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
} from "./types";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "out", "build", "release",
  "coverage", ".next", ".nuxt", ".turbo", ".cache", "target", "vendor", "__pycache__",
]);

const DEFAULT_MAX_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_SYNC_FILES = 2000;

interface CollectionRow {
  id: string;
  name: string;
  icon: string | null;
  scope: KbScope;
  space_id: string | null;
  project_id: string | null;
  team_id: string | null;
  visibility: KbVisibility;
  source_kind: KbSourceKind;
  source_path: string | null;
  auto_sync: number;
  readonly: number;
  owner_id: string | null;
  created_at: number;
  updated_at: number;
  doc_count?: number;
  chunk_count?: number;
}

interface DocumentRow {
  id: number;
  doc_uid: string;
  collection_id: string;
  title: string;
  format: KbDocumentFormat;
  source_kind: KbSourceKind;
  source_uri: string | null;
  relative_path: string | null;
  scope: KbScope;
  space_id: string | null;
  project_id: string | null;
  team_id: string | null;
  visibility: KbVisibility;
  owner_id: string | null;
  owner_name: string | null;
  status: KbDocumentStatus;
  enabled: number;
  error_message: string | null;
  hash: string;
  size_bytes: number;
  chunk_count: number;
  word_count: number;
  tags_json: string;
  excerpt: string;
  frontmatter_json: string | null;
  version: number | null;
  material_id: string | null;
  material_version_id: string | null;
  creation_id: string | null;
  linked_task_ids_json: string;
  covers_json: string | null;
  stale: number;
  stale_reason: string | null;
  disk_mtime_ms: number | null;
  processor_fingerprint: string;
  created_at: number;
  updated_at: number;
}

interface ChunkRow {
  rowid: number;
  chunk_id: string;
  document_id: number;
  doc_uid?: string;
  seq: number;
  text: string;
  heading_path_json: string;
  start_line: number;
  end_line: number;
  char_start: number;
  char_end: number;
  char_count: number;
  token_estimate: number;
  page_number: number | null;
  sheet_name: string | null;
}

interface HydratedChunkRow extends ChunkRow {
  doc_uid: string;
  document_title: string;
  collection_id: string;
  collection_name: string;
  format: KbDocumentFormat;
  source_kind: KbSourceKind;
  relative_path: string | null;
  scope: KbScope;
  space_id: string | null;
  content_hash: string;
  version: number | null;
  updated_at: number;
}

function sha256(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseJsonRecord(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function countWords(text: string): number {
  const cjk = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  const latin = text.match(/[A-Za-z0-9_]+/g)?.length ?? 0;
  return cjk + latin;
}

function buildExcerpt(text: string, maxLen = 220): string {
  const cleaned = text
    .replace(/^---[\s\S]*?---\s*/m, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function defaultVisibilityForScope(scope: KbScope): KbVisibility {
  if (scope === "team") return "team";
  if (scope === "project") return "project";
  return "personal";
}

function rowToCollection(row: CollectionRow): KbCollection {
  return {
    id: row.id,
    name: row.name,
    ...(row.icon ? { icon: row.icon } : {}),
    scope: row.scope,
    ...(row.space_id ? { spaceId: row.space_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.team_id ? { teamId: row.team_id } : {}),
    visibility: row.visibility,
    sourceKind: row.source_kind,
    ...(row.source_path ? { sourcePath: row.source_path } : {}),
    autoSync: row.auto_sync === 1,
    documentCount: Number(row.doc_count ?? 0),
    chunkCount: Number(row.chunk_count ?? 0),
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    readonly: row.readonly === 1,
    ...(row.owner_id ? { ownerId: row.owner_id } : {}),
  };
}

function rowToDocument(row: DocumentRow): KbDocument {
  const covers = parseJsonArray(row.covers_json);
  return {
    id: row.doc_uid,
    collectionId: row.collection_id,
    title: row.title,
    format: row.format,
    sourceKind: row.source_kind,
    ...(row.source_uri ? { sourceUri: row.source_uri } : {}),
    ...(row.relative_path ? { relativePath: row.relative_path } : {}),
    scope: row.scope,
    ...(row.space_id ? { spaceId: row.space_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.team_id ? { teamId: row.team_id } : {}),
    visibility: row.visibility,
    ...(row.owner_id ? { ownerId: row.owner_id } : {}),
    ...(row.owner_name ? { ownerName: row.owner_name } : {}),
    status: row.status,
    enabled: row.enabled === 1,
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    contentHash: row.hash,
    sizeBytes: row.size_bytes,
    chunkCount: row.chunk_count,
    wordCount: row.word_count,
    tags: parseJsonArray(row.tags_json),
    excerpt: row.excerpt,
    ...(row.version !== null ? { version: row.version } : {}),
    ...(row.material_id ? { materialId: row.material_id } : {}),
    ...(row.material_version_id ? { materialVersionId: row.material_version_id } : {}),
    ...(row.creation_id ? { creationId: row.creation_id } : {}),
    linkedTaskIds: parseJsonArray(row.linked_task_ids_json),
    ...(covers.length > 0 ? { covers } : {}),
    ...(row.stale === 1 ? { stale: true } : {}),
    ...(row.stale_reason ? { staleReason: row.stale_reason } : {}),
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
}

function rowToChunk(row: ChunkRow, docUid: string): KbChunk {
  return {
    id: row.chunk_id,
    documentId: docUid,
    seq: row.seq,
    text: row.text,
    headingPath: parseJsonArray(row.heading_path_json),
    startLine: row.start_line,
    endLine: row.end_line,
    charStart: row.char_start,
    charEnd: row.char_end,
    charCount: row.char_count,
    tokenEstimate: row.token_estimate,
    ...(row.page_number !== null ? { pageNumber: row.page_number } : {}),
    ...(row.sheet_name ? { sheetName: row.sheet_name } : {}),
  };
}

export function createKbEngine(options: KbEngineOptions): KbEngine {
  const db: NodeSqliteDatabase = openNodeSqliteDatabase(options.dbPath, {
    configureDatabase: options.configureDatabase,
  });
  initializeKbSchema(db);

  const embedder = new KbEmbedderCoordinator(options.embedding);
  const chunkDefaults = {
    maxChars: options.chunking?.maxChars,
    overlapChars: options.chunking?.overlapChars,
    windowChars: options.chunking?.windowChars,
  };

  const emitProgress = (event: KbIndexProgressEvent, localCb?: (e: KbIndexProgressEvent) => void): void => {
    localCb?.(event);
    options.onProgress?.(event);
  };

  const cleanupOrphans = (): void => {
    db.exec(`DELETE FROM content_vectors WHERE hash NOT IN (SELECT DISTINCT hash FROM documents)`);
    db.exec(`DELETE FROM content WHERE hash NOT IN (SELECT DISTINCT hash FROM documents)`);
  };

  const getCollectionRow = (id: string): CollectionRow | undefined => {
    return db.prepare(`
      SELECT
        c.*,
        (SELECT COUNT(*) FROM documents d WHERE d.collection_id = c.id) AS doc_count,
        (SELECT COALESCE(SUM(d.chunk_count), 0) FROM documents d WHERE d.collection_id = c.id) AS chunk_count
      FROM kb_collections c
      WHERE c.id = ?
    `).get<CollectionRow>(id);
  };

  const getDocumentRowByUid = (docUid: string): DocumentRow | undefined => {
    return db.prepare(`SELECT * FROM documents WHERE doc_uid = ?`).get<DocumentRow>(docUid);
  };

  const getDocumentRowByKey = (collectionId: string, relativePath?: string, materialVersionId?: string): DocumentRow | undefined => {
    if (materialVersionId) {
      const byVersion = db.prepare(
        `SELECT * FROM documents WHERE collection_id = ? AND material_version_id = ?`
      ).get<DocumentRow>(collectionId, materialVersionId);
      if (byVersion) return byVersion;
    }
    if (relativePath) {
      return db.prepare(
        `SELECT * FROM documents WHERE collection_id = ? AND relative_path = ?`
      ).get<DocumentRow>(collectionId, relativePath);
    }
    return undefined;
  };

  const engine: KbEngine = {
    listCollections(filter, access) {
      const clauses: string[] = [];
      const params: SQLiteValue[] = [];
      if (filter?.scope && filter.scope !== "all") {
        clauses.push(`c.scope = ?`);
        params.push(filter.scope);
      }
      if (filter?.spaceId) {
        clauses.push(`c.space_id = ?`);
        params.push(filter.spaceId);
      }
      if (filter?.teamId) {
        clauses.push(`c.team_id = ?`);
        params.push(filter.teamId);
      }
      if (filter?.projectId) {
        clauses.push(`c.project_id = ?`);
        params.push(filter.projectId);
      }
      const acl = compileAccessPredicate(access, "c", params);
      if (acl) clauses.push(acl);

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db.prepare(`
        SELECT
          c.*,
          (SELECT COUNT(*) FROM documents d WHERE d.collection_id = c.id) AS doc_count,
          (SELECT COALESCE(SUM(d.chunk_count), 0) FROM documents d WHERE d.collection_id = c.id) AS chunk_count
        FROM kb_collections c
        ${whereSql}
        ORDER BY c.updated_at DESC, c.name ASC
      `).all<CollectionRow>(...params);
      return rows.map(rowToCollection);
    },

    getCollection(id) {
      const row = getCollectionRow(id);
      return row ? rowToCollection(row) : null;
    },

    createCollection(input: KbCreateCollectionInput) {
      const now = Date.now();
      const id = input.id?.trim() || `col_${randomUUID()}`;
      const visibility = input.visibility ?? defaultVisibilityForScope(input.scope);
      const sourceKind = input.sourceKind ?? "upload";

      db.prepare(`
        INSERT INTO kb_collections (
          id, name, icon, scope, space_id, project_id, team_id,
          visibility, source_kind, source_path, auto_sync, readonly,
          owner_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.name.trim(),
        input.icon ?? null,
        input.scope,
        input.spaceId ?? null,
        input.projectId ?? null,
        input.teamId ?? null,
        visibility,
        sourceKind,
        input.sourcePath ?? null,
        input.autoSync ? 1 : 0,
        input.readonly ? 1 : 0,
        input.ownerId ?? null,
        now,
        now
      );
      return rowToCollection(getCollectionRow(id)!);
    },

    updateCollection(id: string, patch: KbUpdateCollectionInput) {
      const existing = getCollectionRow(id);
      if (!existing) return null;
      const now = Date.now();
      db.prepare(`
        UPDATE kb_collections
        SET
          name = ?,
          icon = ?,
          visibility = ?,
          source_path = ?,
          auto_sync = ?,
          readonly = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        patch.icon !== undefined ? (patch.icon || null) : existing.icon,
        patch.visibility ?? existing.visibility,
        patch.sourcePath !== undefined ? (patch.sourcePath || null) : existing.source_path,
        patch.autoSync !== undefined ? (patch.autoSync ? 1 : 0) : existing.auto_sync,
        patch.readonly !== undefined ? (patch.readonly ? 1 : 0) : existing.readonly,
        now,
        id
      );
      return rowToCollection(getCollectionRow(id)!);
    },

    deleteCollection(id: string) {
      const result = db.transaction(() => {
        const res = db.prepare(`DELETE FROM kb_collections WHERE id = ?`).run(id);
        if (res.changes > 0) cleanupOrphans();
        return res.changes > 0;
      }).immediate();
      return result;
    },

    async upsertDocument(input: KbUpsertDocumentInput): Promise<KbUpsertDocumentResult> {
      const collection = getCollectionRow(input.collectionId);
      if (!collection) {
        throw new Error(`Knowledge collection not found: ${input.collectionId}`);
      }

      const content = input.content ?? "";
      const contentHash = sha256(content);
      const processorFp = input.processorFingerprint ?? "direct:v1";

      const existing =
        (input.id ? getDocumentRowByUid(input.id) : undefined) ??
        getDocumentRowByKey(input.collectionId, input.relativePath, input.materialVersionId);

      const activeModel = embedder.activeModelName;
      const unchangedContent =
        existing &&
        !input.forceReindex &&
        existing.hash === contentHash &&
        existing.processor_fingerprint === processorFp &&
        existing.status === "ready" &&
        existing.chunk_count > 0 &&
        hasEmbeddingsForHash(db, contentHash, activeModel, existing.chunk_count);

      const now = Date.now();
      const docUid = existing?.doc_uid ?? input.id?.trim() ?? `doc_${randomUUID()}`;
      const scope = input.scope ?? collection.scope;
      const spaceId = input.spaceId ?? collection.space_id ?? undefined;
      const projectId = input.projectId ?? collection.project_id ?? undefined;
      const teamId = input.teamId ?? collection.team_id ?? undefined;
      const visibility = input.visibility ?? existing?.visibility ?? collection.visibility;
      const sourceKind = input.sourceKind ?? existing?.source_kind ?? collection.source_kind;
      const format = input.format ?? existing?.format ?? "md";
      const enabled = input.enabled !== undefined ? input.enabled : (existing ? existing.enabled === 1 : true);
      const tags = input.tags ?? (existing ? parseJsonArray(existing.tags_json) : []);
      const linkedTaskIds = input.linkedTaskIds ?? (existing ? parseJsonArray(existing.linked_task_ids_json) : []);
      const covers = input.covers ?? (existing ? parseJsonArray(existing.covers_json) : []);
      const ownerId = input.ownerId ?? existing?.owner_id ?? collection.owner_id ?? undefined;
      const ownerName = input.ownerName ?? existing?.owner_name ?? undefined;
      const sizeBytes = input.sizeBytes ?? Buffer.byteLength(content, "utf8");

      // Fast incremental path: content hash + embeddings unchanged -> only sync metadata if changed
      if (unchangedContent && existing) {
        const titleChanged = existing.title !== input.title.trim();
        const metaChanged =
          titleChanged ||
          existing.visibility !== visibility ||
          existing.enabled !== (enabled ? 1 : 0) ||
          JSON.stringify(tags) !== existing.tags_json ||
          JSON.stringify(linkedTaskIds) !== existing.linked_task_ids_json ||
          (input.diskMtimeMs !== undefined && existing.disk_mtime_ms !== input.diskMtimeMs);

        if (metaChanged) {
          db.transaction(() => {
            db.prepare(`
              UPDATE documents
              SET title = ?, visibility = ?, enabled = ?, status = ?, tags_json = ?,
                  linked_task_ids_json = ?, covers_json = ?, stale = ?, stale_reason = ?,
                  disk_mtime_ms = ?, updated_at = ?
              WHERE id = ?
            `).run(
              input.title.trim(),
              visibility,
              enabled ? 1 : 0,
              enabled ? "ready" : "disabled",
              JSON.stringify(tags),
              JSON.stringify(linkedTaskIds),
              covers.length > 0 ? JSON.stringify(covers) : null,
              input.stale ? 1 : 0,
              input.staleReason ?? null,
              input.diskMtimeMs ?? existing.disk_mtime_ms,
              now,
              existing.id
            );

            syncDocumentMetadata(db, existing.id, content, input.relativePath ?? `${docUid}.md`, {
              ...(input.extraMetadata ?? {}),
              scope,
              visibility,
              format,
              sourceKind,
              ...(spaceId ? { spaceId } : {}),
              ...(projectId ? { projectId } : {}),
              ...(teamId ? { teamId } : {}),
              ...(ownerId ? { ownerId } : {}),
              ...(input.materialId ? { materialId: input.materialId } : {}),
              ...(input.materialVersionId ? { materialVersionId: input.materialVersionId } : {}),
              ...(input.version !== undefined ? { version: input.version } : {}),
              ...(tags.length > 0 ? { tags } : {}),
              ...(linkedTaskIds.length > 0 ? { linkedTaskIds } : {}),
            });
          }).immediate();
        }
        return {
          document: rowToDocument(getDocumentRowByUid(docUid)!),
          skipped: true,
          chunksWritten: 0,
        };
      }

      emitProgress({
        collectionId: input.collectionId,
        documentId: docUid,
        phase: "chunking",
        processed: 0,
        total: 1,
        currentPath: input.relativePath,
      });

      const chunks = chunkDocumentStructured(content, {
        ...chunkDefaults,
        isCode: format === "code" || format === "json",
      });

      // Compute embeddings outside SQLite write transaction so async remote API calls never hold locks
      const needEmbed = chunks.length > 0 && !hasEmbeddingsForHash(db, contentHash, activeModel, chunks.length);
      let vectors: Float32Array[] = [];
      let embedModel = activeModel;
      if (needEmbed) {
        emitProgress({
          collectionId: input.collectionId,
          documentId: docUid,
          phase: "embedding",
          processed: 0,
          total: chunks.length,
          currentPath: input.relativePath,
        });
        const textsForEmbed = chunks.map(ch => {
          const headingLine = ch.headingPath.length > 0 ? `${ch.headingPath.join(" / ")}\n` : "";
          return `${input.title.trim()}\n${headingLine}${ch.text}`;
        });
        const embedRes = await embedder.embedDocuments(textsForEmbed);
        vectors = embedRes.vectors;
        embedModel = embedRes.modelName;
      }

      // Also guarantee local fallback vectors exist if remote embeddings were used, so offline fallback stays instant
      let localFallbackVectors: Float32Array[] | null = null;
      if (chunks.length > 0 && embedModel !== LOCAL_EMBED_MODEL && !hasEmbeddingsForHash(db, contentHash, LOCAL_EMBED_MODEL, chunks.length)) {
        const localOnly = new KbEmbedderCoordinator({ mode: "local" });
        const texts = chunks.map(ch => `${input.title.trim()}\n${ch.headingPath.join(" / ")}\n${ch.text}`);
        localFallbackVectors = (await localOnly.embedDocuments(texts)).vectors;
      }

      const wordCount = countWords(content);
      const excerpt = buildExcerpt(content);
      const docStatus: KbDocumentStatus = enabled ? "ready" : "disabled";

      const docRow = db.transaction(() => {
        db.prepare(`
          INSERT INTO content (hash, doc, created_at)
          VALUES (?, ?, ?)
          ON CONFLICT(hash) DO NOTHING
        `).run(contentHash, content, now);

        let documentIntId: number;
        if (existing) {
          documentIntId = existing.id;
          db.prepare(`
            UPDATE documents
            SET
              collection_id = ?, title = ?, format = ?, source_kind = ?, source_uri = ?,
              relative_path = ?, scope = ?, space_id = ?, project_id = ?, team_id = ?,
              visibility = ?, owner_id = ?, owner_name = ?, status = ?, enabled = ?,
              error_message = NULL, hash = ?, size_bytes = ?, chunk_count = ?, word_count = ?,
              tags_json = ?, excerpt = ?, frontmatter_json = ?, version = ?,
              material_id = ?, material_version_id = ?, creation_id = ?,
              linked_task_ids_json = ?, covers_json = ?, stale = ?, stale_reason = ?,
              disk_mtime_ms = ?, processor_fingerprint = ?, updated_at = ?
            WHERE id = ?
          `).run(
            input.collectionId,
            input.title.trim(),
            format,
            sourceKind,
            input.sourceUri ?? existing.source_uri,
            input.relativePath ?? existing.relative_path,
            scope,
            spaceId ?? null,
            projectId ?? null,
            teamId ?? null,
            visibility,
            ownerId ?? null,
            ownerName ?? null,
            docStatus,
            enabled ? 1 : 0,
            contentHash,
            sizeBytes,
            chunks.length,
            wordCount,
            JSON.stringify(tags),
            excerpt,
            input.frontmatter ? JSON.stringify(input.frontmatter) : null,
            input.version ?? existing.version,
            input.materialId ?? existing.material_id,
            input.materialVersionId ?? existing.material_version_id,
            input.creationId ?? existing.creation_id,
            JSON.stringify(linkedTaskIds),
            covers.length > 0 ? JSON.stringify(covers) : null,
            input.stale ? 1 : 0,
            input.staleReason ?? null,
            input.diskMtimeMs ?? existing.disk_mtime_ms,
            processorFp,
            now,
            documentIntId
          );
          // Delete old chunks (trigger purges chunks_fts automatically)
          db.prepare(`DELETE FROM document_chunks WHERE document_id = ?`).run(documentIntId);
        } else {
          const inserted = db.prepare(`
            INSERT INTO documents (
              doc_uid, collection_id, title, format, source_kind, source_uri,
              relative_path, scope, space_id, project_id, team_id,
              visibility, owner_id, owner_name, status, enabled, error_message,
              hash, size_bytes, chunk_count, word_count, tags_json, excerpt,
              frontmatter_json, version, material_id, material_version_id,
              creation_id, linked_task_ids_json, covers_json, stale, stale_reason,
              disk_mtime_ms, processor_fingerprint, created_at, updated_at
            ) VALUES (
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL,
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
            )
          `).run(
            docUid,
            input.collectionId,
            input.title.trim(),
            format,
            sourceKind,
            input.sourceUri ?? null,
            input.relativePath ?? null,
            scope,
            spaceId ?? null,
            projectId ?? null,
            teamId ?? null,
            visibility,
            ownerId ?? null,
            ownerName ?? null,
            docStatus,
            enabled ? 1 : 0,
            contentHash,
            sizeBytes,
            chunks.length,
            wordCount,
            JSON.stringify(tags),
            excerpt,
            input.frontmatter ? JSON.stringify(input.frontmatter) : null,
            input.version ?? null,
            input.materialId ?? null,
            input.materialVersionId ?? null,
            input.creationId ?? null,
            JSON.stringify(linkedTaskIds),
            covers.length > 0 ? JSON.stringify(covers) : null,
            input.stale ? 1 : 0,
            input.staleReason ?? null,
            input.diskMtimeMs ?? null,
            processorFp,
            now,
            now
          );
          documentIntId = Number(inserted.lastInsertRowid);
        }

        const insertChunk = db.prepare(`
          INSERT INTO document_chunks (
            chunk_id, document_id, seq, text, heading_path_json,
            start_line, end_line, char_start, char_end, char_count,
            token_estimate, page_number, sheet_name
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertFts = db.prepare(`
          INSERT INTO chunks_fts (rowid, title, heading, body)
          VALUES (?, ?, ?, ?)
        `);

        const titleTokens = tokenizeForFts(`${input.title.trim()} ${input.relativePath ?? ""} ${tags.join(" ")}`);
        for (const chunk of chunks) {
          const chunkId = `${docUid}#c${chunk.seq}`;
          const res = insertChunk.run(
            chunkId,
            documentIntId,
            chunk.seq,
            chunk.text,
            JSON.stringify(chunk.headingPath),
            chunk.startLine,
            chunk.endLine,
            chunk.charStart,
            chunk.charEnd,
            chunk.charCount,
            chunk.tokenEstimate,
            chunk.pageNumber ?? null,
            chunk.sheetName ?? null
          );
          const chunkRowId = Number(res.lastInsertRowid);
          const headingTokens = tokenizeForFts(chunk.headingPath.join(" "));
          const bodyTokens = tokenizeForFts(chunk.text);
          insertFts.run(chunkRowId, titleTokens, headingTokens, bodyTokens);
        }

        if (vectors.length > 0) {
          upsertChunkVectors(db, contentHash, embedModel, vectors);
        }
        if (localFallbackVectors && localFallbackVectors.length > 0) {
          upsertChunkVectors(db, contentHash, LOCAL_EMBED_MODEL, localFallbackVectors);
        }

        syncDocumentMetadata(db, documentIntId, content, input.relativePath ?? `${docUid}.md`, {
          ...(input.extraMetadata ?? {}),
          scope,
          visibility,
          format,
          sourceKind,
          ...(spaceId ? { spaceId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(teamId ? { teamId } : {}),
          ...(ownerId ? { ownerId } : {}),
          ...(input.materialId ? { materialId: input.materialId } : {}),
          ...(input.materialVersionId ? { materialVersionId: input.materialVersionId } : {}),
          ...(input.version !== undefined ? { version: input.version } : {}),
          ...(tags.length > 0 ? { tags } : {}),
          ...(linkedTaskIds.length > 0 ? { linkedTaskIds } : {}),
        });

        db.prepare(`UPDATE kb_collections SET updated_at = ? WHERE id = ?`).run(now, input.collectionId);
        return getDocumentRowByUid(docUid)!;
      }).immediate();

      emitProgress({
        collectionId: input.collectionId,
        documentId: docUid,
        phase: "done",
        processed: chunks.length,
        total: chunks.length,
        currentPath: input.relativePath,
      });

      return {
        document: rowToDocument(docRow),
        skipped: false,
        chunksWritten: chunks.length,
      };
    },

    async ingestBuffer(input: KbIngestBufferInput, signal?: AbortSignal): Promise<KbUpsertDocumentResult> {
      signal?.throwIfAborted();
      const collection = getCollectionRow(input.collectionId);
      if (!collection) throw new Error(`Knowledge collection not found: ${input.collectionId}`);

      const bytes = input.bytes instanceof Uint8Array ? input.bytes : new Uint8Array(input.bytes);
      const rawHash = sha256(bytes);
      const relativePath = input.relativePath ?? input.filename;

      try {
        const parsed = await parseDocumentBuffer(input.filename, bytes, input.title);
        signal?.throwIfAborted();
        const mergedTags = Array.from(new Set([...parsed.tags, ...(input.tags ?? [])]));
        return await engine.upsertDocument({
          id: input.id,
          collectionId: input.collectionId,
          title: parsed.title,
          content: parsed.markdown,
          format: parsed.format,
          sourceKind: input.sourceKind,
          sourceUri: input.sourceUri,
          relativePath,
          scope: input.scope,
          spaceId: input.spaceId,
          projectId: input.projectId,
          teamId: input.teamId,
          visibility: input.visibility,
          ownerId: input.ownerId,
          ownerName: input.ownerName,
          tags: mergedTags,
          frontmatter: parsed.frontmatter,
          version: input.version,
          materialId: input.materialId,
          materialVersionId: input.materialVersionId,
          creationId: input.creationId,
          linkedTaskIds: input.linkedTaskIds,
          covers: parsed.covers,
          stale: parsed.stale,
          staleReason: parsed.staleReason,
          diskMtimeMs: input.diskMtimeMs,
          sizeBytes: bytes.byteLength,
          processorFingerprint: `${parsed.processorFingerprint}:raw=${rawHash.slice(0, 12)}`,
          forceReindex: input.forceReindex,
        });
      } catch (err) {
        // Persist structured error state on the document so UI shows clear error badge + tooltip
        const errorMessage = err instanceof Error ? err.message : String(err);
        const now = Date.now();
        const existing =
          (input.id ? getDocumentRowByUid(input.id) : undefined) ??
          getDocumentRowByKey(input.collectionId, relativePath, input.materialVersionId);
        const docUid = existing?.doc_uid ?? input.id?.trim() ?? `doc_${randomUUID()}`;
        const format = detectDocumentFormat(input.filename);
        const scope = input.scope ?? collection.scope;
        const visibility = input.visibility ?? collection.visibility;

        db.transaction(() => {
          db.prepare(`INSERT INTO content (hash, doc, created_at) VALUES (?, '', ?) ON CONFLICT(hash) DO NOTHING`)
            .run(rawHash, now);
          if (existing) {
            db.prepare(`
              UPDATE documents
              SET status = 'error', error_message = ?, size_bytes = ?, updated_at = ?
              WHERE id = ?
            `).run(errorMessage.slice(0, 500), bytes.byteLength, now, existing.id);
          } else {
            db.prepare(`
              INSERT INTO documents (
                doc_uid, collection_id, title, format, source_kind, source_uri,
                relative_path, scope, space_id, project_id, team_id,
                visibility, owner_id, owner_name, status, enabled, error_message,
                hash, size_bytes, chunk_count, word_count, tags_json, excerpt,
                created_at, updated_at
              ) VALUES (
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'error', 1, ?,
                ?, ?, 0, 0, ?, '', ?, ?
              )
            `).run(
              docUid,
              input.collectionId,
              input.title?.trim() || basename(input.filename),
              format,
              input.sourceKind ?? collection.source_kind,
              input.sourceUri ?? null,
              relativePath,
              scope,
              input.spaceId ?? collection.space_id ?? null,
              input.projectId ?? collection.project_id ?? null,
              input.teamId ?? collection.team_id ?? null,
              visibility,
              input.ownerId ?? collection.owner_id ?? null,
              input.ownerName ?? null,
              errorMessage.slice(0, 500),
              rawHash,
              bytes.byteLength,
              JSON.stringify(input.tags ?? []),
              now,
              now
            );
          }
        }).immediate();

        emitProgress({
          collectionId: input.collectionId,
          documentId: docUid,
          phase: "error",
          processed: 0,
          total: 1,
          currentPath: relativePath,
          message: errorMessage,
        });

        return {
          document: rowToDocument(getDocumentRowByUid(docUid)!),
          skipped: false,
          chunksWritten: 0,
        };
      }
    },

    async ingestFile(input: KbIngestFileInput, signal?: AbortSignal): Promise<KbUpsertDocumentResult> {
      signal?.throwIfAborted();
      const absPath = resolve(input.filePath);
      const st = statSync(absPath);
      if (!st.isFile()) {
        throw new Error(`Not a regular file: ${absPath}`);
      }
      const filename = input.filename ?? basename(absPath);
      const relativePath = input.relativePath ?? filename;

      // Fast mtime+size skip when unchanged on disk
      if (!input.forceReindex) {
        const existing =
          (input.id ? getDocumentRowByUid(input.id) : undefined) ??
          getDocumentRowByKey(input.collectionId, relativePath, input.materialVersionId);
        if (
          existing &&
          existing.status === "ready" &&
          existing.disk_mtime_ms === st.mtimeMs &&
          existing.size_bytes === st.size &&
          existing.chunk_count > 0
        ) {
          return {
            document: rowToDocument(existing),
            skipped: true,
            chunksWritten: 0,
          };
        }
      }

      const bytes = readFileSync(absPath);
      return engine.ingestBuffer(
        {
          ...input,
          filename,
          relativePath,
          sourceUri: input.sourceUri ?? absPath,
          diskMtimeMs: st.mtimeMs,
          bytes,
        },
        signal
      );
    },

    async syncDirectory(input: KbSyncDirectoryInput): Promise<KbSyncDirectoryResult> {
      const t0 = Date.now();
      const rootDir = resolve(input.directoryPath);
      if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
        throw new Error(`Sync directory does not exist: ${rootDir}`);
      }

      const allowedExts = input.extensions
        ? new Set(input.extensions.map(e => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
        : SUPPORTED_INGEST_EXTENSIONS;
      const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(input.ignoreDirs ?? [])]);
      const maxDepth = input.maxDepth ?? 8;
      const maxFiles = input.maxFiles ?? DEFAULT_MAX_SYNC_FILES;
      const maxFileBytes = input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

      emitProgress({
        collectionId: input.collectionId,
        phase: "scanning",
        processed: 0,
        total: 0,
      }, input.onProgress);

      const discovered: Array<{ absPath: string; relPath: string; size: number; mtimeMs: number }> = [];
      const walk = (dir: string, depth: number): void => {
        if (depth > maxDepth || discovered.length >= maxFiles || input.signal?.aborted) return;
        let entries: string[];
        try {
          entries = readdirSync(dir).sort();
        } catch {
          return;
        }
        for (const name of entries) {
          if (discovered.length >= maxFiles || input.signal?.aborted) break;
          if (name.startsWith(".") && name !== ".trellis") continue;
          const full = join(dir, name);
          let st;
          try {
            st = statSync(full);
          } catch {
            continue;
          }
          if (st.isDirectory()) {
            if (!ignoreDirs.has(name)) walk(full, depth + 1);
          } else if (st.isFile()) {
            if (st.size > maxFileBytes) continue;
            const ext = extname(name).toLowerCase();
            if (!allowedExts.has(ext)) continue;
            const relPath = relative(rootDir, full).split(sep).join("/");
            discovered.push({ absPath: full, relPath, size: st.size, mtimeMs: st.mtimeMs });
          }
        }
      };
      walk(rootDir, 0);

      let indexed = 0;
      let skipped = 0;
      const errors: Array<{ relativePath: string; error: string }> = [];
      const seenRelPaths = new Set<string>();

      for (let i = 0; i < discovered.length; i++) {
        input.signal?.throwIfAborted();
        const item = discovered[i]!;
        seenRelPaths.add(item.relPath);
        emitProgress({
          collectionId: input.collectionId,
          phase: "indexing",
          processed: i,
          total: discovered.length,
          currentPath: item.relPath,
        }, input.onProgress);

        const res = await engine.ingestFile(
          {
            collectionId: input.collectionId,
            filePath: item.absPath,
            relativePath: item.relPath,
            sourceKind: input.sourceKind ?? "project-folder",
            scope: input.scope,
            spaceId: input.spaceId,
            projectId: input.projectId,
            teamId: input.teamId,
            visibility: input.visibility,
            ownerId: input.ownerId,
            ownerName: input.ownerName,
          },
          input.signal
        );

        if (res.document.status === "error") {
          errors.push({ relativePath: item.relPath, error: res.document.errorMessage ?? "Parse failed" });
        } else if (res.skipped) {
          skipped++;
        } else {
          indexed++;
        }
      }

      let deleted = 0;
      if (input.pruneMissing) {
        const existingRows = db.prepare(
          `SELECT doc_uid, relative_path FROM documents WHERE collection_id = ? AND relative_path IS NOT NULL`
        ).all<{ doc_uid: string; relative_path: string }>(input.collectionId);
        for (const row of existingRows) {
          if (!seenRelPaths.has(row.relative_path)) {
            if (engine.deleteDocument(row.doc_uid)) deleted++;
          }
        }
      }

      db.prepare(`
        INSERT INTO store_config (key, value) VALUES ('last_synced_at', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(Date.now()));

      emitProgress({
        collectionId: input.collectionId,
        phase: "done",
        processed: discovered.length,
        total: discovered.length,
      }, input.onProgress);

      return {
        collectionId: input.collectionId,
        scanned: discovered.length,
        indexed,
        skipped,
        deleted,
        errors,
        durationMs: Date.now() - t0,
      };
    },

    listDocuments(filter?: KbListDocumentsFilter, access?: KbAccessContext) {
      const clauses: string[] = [];
      const params: SQLiteValue[] = [];

      if (filter?.collectionId) {
        clauses.push(`d.collection_id = ?`);
        params.push(filter.collectionId);
      }
      if (filter?.collectionIds && filter.collectionIds.length > 0) {
        clauses.push(`d.collection_id IN (${filter.collectionIds.map(() => "?").join(", ")})`);
        params.push(...filter.collectionIds);
      }
      if (filter?.scope && filter.scope !== "all") {
        clauses.push(`d.scope = ?`);
        params.push(filter.scope);
      }
      if (filter?.spaceId) {
        clauses.push(`d.space_id = ?`);
        params.push(filter.spaceId);
      }
      if (filter?.teamId) {
        clauses.push(`d.team_id = ?`);
        params.push(filter.teamId);
      }
      if (filter?.projectId) {
        clauses.push(`d.project_id = ?`);
        params.push(filter.projectId);
      }
      if (filter?.formats && filter.formats.length > 0) {
        clauses.push(`d.format IN (${filter.formats.map(() => "?").join(", ")})`);
        params.push(...filter.formats);
      }
      if (filter?.sourceKinds && filter.sourceKinds.length > 0) {
        clauses.push(`d.source_kind IN (${filter.sourceKinds.map(() => "?").join(", ")})`);
        params.push(...filter.sourceKinds);
      }
      if (filter?.status) {
        clauses.push(`d.status = ?`);
        params.push(filter.status);
      }
      if (filter?.enabled !== undefined) {
        clauses.push(`d.enabled = ?`);
        params.push(filter.enabled ? 1 : 0);
      }
      if (filter?.materialId) {
        clauses.push(`d.material_id = ?`);
        params.push(filter.materialId);
      }
      if (filter?.materialVersionId) {
        clauses.push(`d.material_version_id = ?`);
        params.push(filter.materialVersionId);
      }
      if (filter?.search && filter.search.trim()) {
        const needle = `%${filter.search.trim().toLowerCase()}%`;
        clauses.push(`(lower(d.title) LIKE ? OR lower(COALESCE(d.relative_path, '')) LIKE ? OR lower(d.excerpt) LIKE ?)`);
        params.push(needle, needle, needle);
      }
      if (filter?.tags && filter.tags.length > 0) {
        for (const tag of filter.tags) {
          clauses.push(`EXISTS (SELECT 1 FROM document_metadata_values mv WHERE mv.document_id = d.id AND mv.key = 'tags' AND mv.value_type = 'string' AND lower(mv.text_value) = lower(?))`);
          params.push(tag);
        }
      }

      const acl = compileAccessPredicate(access, "d", params);
      if (acl) clauses.push(acl);

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = Math.min(Math.max(filter?.limit ?? 500, 1), 5000);
      const offset = Math.max(filter?.offset ?? 0, 0);
      params.push(limit, offset);

      const rows = db.prepare(`
        SELECT d.*
        FROM documents d
        ${whereSql}
        ORDER BY d.updated_at DESC, d.title ASC
        LIMIT ? OFFSET ?
      `).all<DocumentRow>(...params);
      return rows.map(rowToDocument);
    },

    getDocument(id: string): KbDocumentDetail | null {
      const row = getDocumentRowByUid(id);
      if (!row) return null;
      const contentRow = db.prepare(`SELECT doc FROM content WHERE hash = ?`).get<{ doc: string }>(row.hash);
      const collection = getCollectionRow(row.collection_id);
      const editable =
        collection?.readonly !== 1 &&
        (row.format === "md" || row.format === "txt" || row.format === "spec" || row.source_kind === "note");
      return {
        ...rowToDocument(row),
        content: contentRow?.doc ?? "",
        frontmatter: parseJsonRecord(row.frontmatter_json),
        editable,
        ...(row.disk_mtime_ms !== null ? { diskMtimeMs: row.disk_mtime_ms } : {}),
      };
    },

    setDocumentEnabled(id: string, enabled: boolean): KbDocument | null {
      const row = getDocumentRowByUid(id);
      if (!row) return null;
      const now = Date.now();
      const nextStatus: KbDocumentStatus = !enabled
        ? "disabled"
        : row.error_message
          ? "error"
          : "ready";
      db.prepare(`UPDATE documents SET enabled = ?, status = ?, updated_at = ? WHERE id = ?`)
        .run(enabled ? 1 : 0, nextStatus, now, row.id);
      return rowToDocument(getDocumentRowByUid(id)!);
    },

    updateDocumentLinks(id, patch) {
      const row = getDocumentRowByUid(id);
      if (!row) return null;
      const now = Date.now();
      const nextTags = patch.tags ?? parseJsonArray(row.tags_json);
      const nextLinkedTaskIds = patch.linkedTaskIds ?? parseJsonArray(row.linked_task_ids_json);
      const nextVisibility = patch.visibility ?? row.visibility;
      const nextSpaceId = patch.spaceId !== undefined ? patch.spaceId : (row.space_id ?? undefined);
      const nextVersion = patch.version !== undefined ? patch.version : (row.version ?? undefined);
      const nextMaterialId = patch.materialId !== undefined ? patch.materialId : (row.material_id ?? undefined);
      const nextMaterialVersionId = patch.materialVersionId !== undefined ? patch.materialVersionId : (row.material_version_id ?? undefined);
      const nextStale = patch.stale !== undefined ? patch.stale : (row.stale === 1);
      const nextStaleReason = patch.staleReason !== undefined ? patch.staleReason : (row.stale_reason ?? undefined);

      db.transaction(() => {
        db.prepare(`
          UPDATE documents
          SET tags_json = ?, linked_task_ids_json = ?, visibility = ?, space_id = ?,
              version = ?, material_id = ?, material_version_id = ?,
              stale = ?, stale_reason = ?, updated_at = ?
          WHERE id = ?
        `).run(
          JSON.stringify(nextTags),
          JSON.stringify(nextLinkedTaskIds),
          nextVisibility,
          nextSpaceId ?? null,
          nextVersion ?? null,
          nextMaterialId ?? null,
          nextMaterialVersionId ?? null,
          nextStale ? 1 : 0,
          nextStaleReason ?? null,
          now,
          row.id
        );

        const contentRow = db.prepare(`SELECT doc FROM content WHERE hash = ?`).get<{ doc: string }>(row.hash);
        syncDocumentMetadata(db, row.id, contentRow?.doc ?? "", row.relative_path ?? `${row.doc_uid}.md`, {
          scope: row.scope,
          visibility: nextVisibility,
          format: row.format,
          sourceKind: row.source_kind,
          ...(nextSpaceId ? { spaceId: nextSpaceId } : {}),
          ...(row.project_id ? { projectId: row.project_id } : {}),
          ...(row.team_id ? { teamId: row.team_id } : {}),
          ...(row.owner_id ? { ownerId: row.owner_id } : {}),
          ...(nextMaterialId ? { materialId: nextMaterialId } : {}),
          ...(nextMaterialVersionId ? { materialVersionId: nextMaterialVersionId } : {}),
          ...(nextVersion !== undefined ? { version: nextVersion } : {}),
          ...(nextTags.length > 0 ? { tags: nextTags } : {}),
          ...(nextLinkedTaskIds.length > 0 ? { linkedTaskIds: nextLinkedTaskIds } : {}),
        });
      }).immediate();

      return rowToDocument(getDocumentRowByUid(id)!);
    },

    deleteDocument(id: string): boolean {
      return db.transaction(() => {
        const res = db.prepare(`DELETE FROM documents WHERE doc_uid = ?`).run(id);
        if (res.changes > 0) cleanupOrphans();
        return res.changes > 0;
      }).immediate();
    },

    async reindexDocument(id: string): Promise<KbUpsertDocumentResult | null> {
      const detail = engine.getDocument(id);
      if (!detail) return null;
      return engine.upsertDocument({
        id: detail.id,
        collectionId: detail.collectionId,
        title: detail.title,
        content: detail.content,
        format: detail.format,
        sourceKind: detail.sourceKind,
        sourceUri: detail.sourceUri,
        relativePath: detail.relativePath,
        scope: detail.scope,
        spaceId: detail.spaceId,
        projectId: detail.projectId,
        teamId: detail.teamId,
        visibility: detail.visibility,
        ownerId: detail.ownerId,
        ownerName: detail.ownerName,
        enabled: detail.enabled,
        tags: detail.tags,
        frontmatter: detail.frontmatter,
        version: detail.version,
        materialId: detail.materialId,
        materialVersionId: detail.materialVersionId,
        creationId: detail.creationId,
        linkedTaskIds: detail.linkedTaskIds,
        covers: detail.covers,
        stale: detail.stale,
        staleReason: detail.staleReason,
        diskMtimeMs: detail.diskMtimeMs,
        sizeBytes: detail.sizeBytes,
        forceReindex: true,
      });
    },

    async reindexCollection(collectionId: string, signal?: AbortSignal): Promise<{ reindexed: number; errors: number }> {
      const docs = engine.listDocuments({ collectionId, limit: 5000 });
      let reindexed = 0;
      let errors = 0;
      for (const doc of docs) {
        signal?.throwIfAborted();
        try {
          const res = await engine.reindexDocument(doc.id);
          if (res && res.document.status !== "error") reindexed++;
          else errors++;
        } catch {
          errors++;
        }
      }
      return { reindexed, errors };
    },

    listChunks(documentId: string): KbChunk[] {
      const doc = getDocumentRowByUid(documentId);
      if (!doc) return [];
      const rows = db.prepare(`
        SELECT * FROM document_chunks
        WHERE document_id = ?
        ORDER BY seq ASC
      `).all<ChunkRow>(doc.id);
      return rows.map(r => rowToChunk(r, doc.doc_uid));
    },

    async search(query: KbSearchQuery, access?: KbAccessContext, signal?: AbortSignal): Promise<KbSearchResponse> {
      const t0 = Date.now();
      signal?.throwIfAborted();

      const mode: KbRetrievalMode = query.mode ?? "hybrid";
      const topK = Math.min(Math.max(query.topK ?? 12, 1), 100);
      const minScore = query.minScore ?? 0;
      const trimmedQuery = query.query.trim();

      if (!trimmedQuery) {
        return {
          hits: [],
          totalCandidates: 0,
          mode,
          usedRemoteEmbedding: false,
          usedReranker: false,
          durationMs: Date.now() - t0,
          evidenceLevel: "insufficient",
        };
      }

      const scopeWhere = compileDocumentScopeWhere(query, access, "d");
      const parsedTerms = parseQueryTerms(trimmedQuery);
      const candidateLimit = Math.min(Math.max(topK * 4, 40), 120);

      // 1. Lexical leg (SQLite FTS5 BM25 over chunks_fts)
      const lexicalMap = new Map<number, number>();
      const lexicalList: RankedResult[] = [];
      let totalCandidates = 0;

      if (mode === "hybrid" || mode === "lexical") {
        const runFts = (matchExpr: string, limit: number): Array<{ chunk_rowid: number; chunk_id: string; doc_uid: string; title: string; bm25_score: number }> => {
          if (!matchExpr) return [];
          try {
            return db.prepare(`
              SELECT
                c.rowid AS chunk_rowid,
                c.chunk_id AS chunk_id,
                d.doc_uid AS doc_uid,
                d.title AS title,
                bm25(chunks_fts, 4.0, 2.5, 1.0) AS bm25_score
              FROM chunks_fts
              JOIN document_chunks c ON c.rowid = chunks_fts.rowid
              JOIN documents d ON d.id = c.document_id
              WHERE chunks_fts MATCH ? AND ${scopeWhere.sql}
              ORDER BY bm25_score ASC
              LIMIT ?
            `).all(matchExpr, ...scopeWhere.params, limit);
          } catch {
            return [];
          }
        };

        const strictExpr = buildSafeFtsMatchQuery(parsedTerms.strictTokens, "and");
        const strictRows = runFts(strictExpr, candidateLimit);
        const ftsRows: Array<{
          chunk_rowid: number;
          chunk_id: string;
          doc_uid: string;
          title: string;
          bm25_score: number;
          relaxed?: boolean;
          coverage?: number;
        }> = strictRows.map(r => ({ ...r, relaxed: false, coverage: 1 }));

        // Relaxed OR fallback when strict AND produces few hits; require meaningful term coverage
        if (ftsRows.length < Math.min(topK, 3) && parsedTerms.relaxedTokens.length > 1) {
          const relaxedExpr = buildSafeFtsMatchQuery(parsedTerms.relaxedTokens, "or");
          const extra = runFts(relaxedExpr, candidateLimit);
          const seen = new Set(ftsRows.map(r => r.chunk_rowid));
          const minCoverage = parsedTerms.relaxedTokens.length >= 4 ? 0.4 : 0.3;
          const chunkTextStmt = db.prepare(`
            SELECT d.title AS title, c.heading_path_json AS heading_path_json, c.text AS text
            FROM document_chunks c JOIN documents d ON d.id = c.document_id
            WHERE c.rowid = ?
          `);
          for (const row of extra) {
            if (seen.has(row.chunk_rowid)) continue;
            const info = chunkTextStmt.get<{ title: string; heading_path_json: string; text: string }>(row.chunk_rowid);
            if (!info) continue;
            const hay = `${info.title} ${info.heading_path_json} ${info.text}`.toLowerCase();
            let matched = 0;
            for (const tok of parsedTerms.relaxedTokens) {
              if (hay.includes(tok)) matched++;
            }
            const coverage = matched / parsedTerms.relaxedTokens.length;
            if (coverage < minCoverage) continue;
            seen.add(row.chunk_rowid);
            ftsRows.push({ ...row, bm25_score: row.bm25_score * coverage, relaxed: true, coverage });
          }
        }

        totalCandidates += ftsRows.length;
        for (let idx = 0; idx < ftsRows.length; idx++) {
          const row = ftsRows[idx]!;
          // SQLite bm25() returns negative numbers (more negative = stronger match).
          // In small corpora where terms occur in >=50% of chunks, FTS5 IDF clamps
          // near 1e-6; apply a rank-calibrated floor so confirmed FTS5 hits never report 0%.
          const mag = Math.abs(row.bm25_score);
          const bm25Norm = mag / (mag + 2.0);
          const baseFloor = row.relaxed
            ? 0.42 * Math.max(0.3, row.coverage ?? 0.5)
            : 0.68;
          const rankFloor = baseFloor / (1 + idx * 0.16);
          const normLex = Math.min(1, Math.max(bm25Norm, rankFloor));
          lexicalMap.set(row.chunk_rowid, normLex);
          lexicalList.push({
            file: String(row.chunk_rowid),
            displayPath: row.chunk_id,
            title: row.title,
            body: "",
            score: normLex,
            chunkId: row.chunk_id,
            documentId: row.doc_uid,
            lexicalScore: normLex,
          });
        }
      }

      // 2. Semantic leg (Pure-SQLite Float32 BLOB pre-filtered cosine scan)
      const semanticMap = new Map<number, number>();
      const semanticList: RankedResult[] = [];
      let usedRemoteEmbedding = false;

      if (mode === "hybrid" || mode === "semantic") {
        const targetModel = findPreferredVectorModel(db, embedder.activeModelName, LOCAL_EMBED_MODEL);
        const queryEmbed = await embedder.embedQuery(trimmedQuery, targetModel, signal);
        usedRemoteEmbedding = queryEmbed.usedRemote;
        const queryVec = queryEmbed.vectors[0];
        if (queryVec) {
          // 256-dim signed feature hashing has ~1/sqrt(256)=0.0625 random noise std;
          // reject sub-floor hash collisions so missing queries never fabricate hits.
          const isLocalHash = queryEmbed.modelName === LOCAL_EMBED_MODEL;
          const minSim = isLocalHash
            ? (mode === "semantic" ? 0.18 : 0.22)
            : (mode === "semantic" ? 0.15 : 0.12);
          const vecRes = searchVectorsPreFiltered(
            db,
            queryVec,
            queryEmbed.modelName,
            scopeWhere,
            candidateLimit,
            minSim
          );
          totalCandidates = Math.max(totalCandidates, vecRes.scanned);
          for (const cand of vecRes.candidates) {
            const clampedSim = Math.max(0, Math.min(1, cand.score));
            semanticMap.set(cand.chunkRowId, clampedSim);
            semanticList.push({
              file: String(cand.chunkRowId),
              displayPath: cand.chunkId,
              title: "",
              body: "",
              score: clampedSim,
              chunkId: cand.chunkId,
              documentId: cand.documentUid,
              chunkSeq: cand.seq,
              semanticScore: clampedSim,
            });
          }
        }
      }

      // 3. Fuse rankings (upstream QMD Reciprocal Rank Fusion k=60)
      interface CandidateRank {
        chunkRowId: number;
        score: number;
        lexicalScore?: number;
        semanticScore?: number;
      }

      let ranked: CandidateRank[] = [];
      if (mode === "lexical") {
        ranked = lexicalList.map(item => ({
          chunkRowId: Number(item.file),
          score: item.score,
          lexicalScore: item.lexicalScore,
        }));
      } else if (mode === "semantic") {
        ranked = semanticList.map(item => ({
          chunkRowId: Number(item.file),
          score: item.score,
          semanticScore: item.semanticScore,
        }));
      } else {
        const lists: RankedResult[][] = [];
        const weights: number[] = [];
        if (lexicalList.length > 0) {
          lists.push(lexicalList);
          weights.push(1.2);
        }
        if (semanticList.length > 0) {
          lists.push(semanticList);
          weights.push(1.0);
        }
        const fused = reciprocalRankFusion(lists, weights, 60);
        // Calibrate fused RRF score smoothly into [0, 1] combining RRF rank + underlying lexical/semantic signal
        const maxPossibleRrf = (weights.reduce((a, b) => a + b, 0) / 61) + 0.05;
        ranked = fused.map(item => {
          const rowId = Number(item.file);
          const lex = lexicalMap.get(rowId);
          const sem = semanticMap.get(rowId);
          const normRrf = maxPossibleRrf > 0 ? Math.min(1, item.score / maxPossibleRrf) : 0;
          const signalBoost = Math.max(lex ?? 0, sem ?? 0);
          const calibrated = Math.min(1, normRrf * 0.65 + signalBoost * 0.35);
          return {
            chunkRowId: rowId,
            score: calibrated,
            ...(lex !== undefined ? { lexicalScore: lex } : {}),
            ...(sem !== undefined ? { semanticScore: sem } : {}),
          };
        });
      }

      if (ranked.length === 0) {
        return {
          hits: [],
          totalCandidates,
          mode,
          usedRemoteEmbedding,
          usedReranker: false,
          durationMs: Date.now() - t0,
          evidenceLevel: "insufficient",
        };
      }

      // 4. Hydrate candidate chunk rows with collection + document metadata
      const hydrateCap = Math.min(ranked.length, Math.max(topK * 2, 24));
      const topRowIds = ranked.slice(0, hydrateCap).map(r => r.chunkRowId);
      const placeholders = topRowIds.map(() => "?").join(", ");
      const hydratedRows = db.prepare(`
        SELECT
          c.*,
          d.doc_uid AS doc_uid,
          d.title AS document_title,
          d.collection_id AS collection_id,
          col.name AS collection_name,
          d.format AS format,
          d.source_kind AS source_kind,
          d.relative_path AS relative_path,
          d.scope AS scope,
          d.space_id AS space_id,
          d.hash AS content_hash,
          d.version AS version,
          d.updated_at AS updated_at
        FROM document_chunks c
        JOIN documents d ON d.id = c.document_id
        JOIN kb_collections col ON col.id = d.collection_id
        WHERE c.rowid IN (${placeholders})
      `).all<HydratedChunkRow>(...topRowIds);

      const byRowId = new Map<number, HydratedChunkRow>();
      for (const row of hydratedRows) byRowId.set(row.rowid, row);

      // Apply subtle title / heading exact-match boost
      const queryLower = trimmedQuery.toLowerCase();
      let hydratedHits: KbSearchHit[] = [];
      for (const item of ranked.slice(0, hydrateCap)) {
        const row = byRowId.get(item.chunkRowId);
        if (!row) continue;
        const headingPath = parseJsonArray(row.heading_path_json);
        let score = item.score;
        const titleLower = row.document_title.toLowerCase();
        const headingJoined = headingPath.join(" ").toLowerCase();
        if (titleLower.includes(queryLower)) score = Math.min(1, score + 0.12);
        else if (parsedTerms.highlightTerms.some(t => titleLower.includes(t))) score = Math.min(1, score + 0.05);
        if (headingJoined && parsedTerms.highlightTerms.some(t => headingJoined.includes(t))) {
          score = Math.min(1, score + 0.04);
        }

        const { snippet, highlights } = buildHighlightedSnippet(row.text, parsedTerms.highlightTerms, 280);
        hydratedHits.push({
          chunkId: row.chunk_id,
          documentId: row.doc_uid,
          documentTitle: row.document_title,
          collectionId: row.collection_id,
          collectionName: row.collection_name,
          format: row.format,
          sourceKind: row.source_kind,
          ...(row.relative_path ? { relativePath: row.relative_path } : {}),
          scope: row.scope,
          ...(row.space_id ? { spaceId: row.space_id } : {}),
          chunkSeq: row.seq,
          headingPath,
          startLine: row.start_line,
          endLine: row.end_line,
          ...(row.page_number !== null ? { pageNumber: row.page_number } : {}),
          ...(row.sheet_name ? { sheetName: row.sheet_name } : {}),
          score: Number(score.toFixed(4)),
          ...(item.lexicalScore !== undefined ? { lexicalScore: Number(item.lexicalScore.toFixed(4)) } : {}),
          ...(item.semanticScore !== undefined ? { semanticScore: Number(item.semanticScore.toFixed(4)) } : {}),
          snippet,
          highlights,
          chunkText: row.text,
          contentHash: row.content_hash,
          ...(row.version !== null ? { version: row.version } : {}),
          updatedAt: row.updated_at,
        });
      }

      hydratedHits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);

      // 5. Optional Tier-3 remote reranker
      let usedReranker = false;
      if (embedder.isRerankerConfigured && hydratedHits.length > 1) {
        const rerankDocs = hydratedHits.slice(0, 24).map(h => ({
          file: h.chunkId,
          title: h.documentTitle,
          text: h.chunkText,
        }));
        const { result, usedReranker: ok } = await embedder.rerank(trimmedQuery, rerankDocs, signal);
        if (ok && result && result.results.length > 0) {
          usedReranker = true;
          const scoreMap = new Map<string, number>();
          for (const r of result.results) scoreMap.set(r.file, r.score);
          hydratedHits = hydratedHits.map(h => {
            const rr = scoreMap.get(h.chunkId);
            if (rr === undefined) return h;
            return { ...h, score: Number((rr * 0.7 + h.score * 0.3).toFixed(4)) };
          });
          hydratedHits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
        }
      }

      const finalHits = hydratedHits.filter(h => h.score >= minScore).slice(0, topK);

      return {
        hits: finalHits,
        totalCandidates,
        mode,
        usedRemoteEmbedding,
        usedReranker,
        durationMs: Date.now() - t0,
        evidenceLevel: classifyEvidenceLevel(finalHits),
      };
    },

    async buildRagContext(query, ragOptions): Promise<KbRagEvidencePack> {
      const response = await engine.search(query, ragOptions?.access, ragOptions?.signal);
      return buildRagEvidencePack(query.query, response.hits, ragOptions?.maxChars ?? 8000);
    },

    updateEmbeddingConfig(config: KbEmbeddingConfig): void {
      embedder.updateConfig(config);
    },

    getEmbeddingConfig(): KbEmbeddingConfig {
      return embedder.getConfig();
    },

    getStats(access?: KbAccessContext, extra?: { weknoraConnected?: boolean }): KbWorkspaceStats {
      const colParams: SQLiteValue[] = [];
      const colAcl = compileAccessPredicate(access, "c", colParams);
      const colWhere = colAcl ? `WHERE ${colAcl}` : "";
      const totalCollections = db.prepare(`SELECT COUNT(*) AS cnt FROM kb_collections c ${colWhere}`)
        .get<{ cnt: number }>(...colParams)?.cnt ?? 0;

      const docParams: SQLiteValue[] = [];
      const docAcl = compileAccessPredicate(access, "d", docParams);
      const docWhere = docAcl ? `WHERE ${docAcl}` : "";
      const row = db.prepare(`
        SELECT
          COUNT(*) AS total_docs,
          COALESCE(SUM(d.chunk_count), 0) AS total_chunks,
          SUM(CASE WHEN d.status = 'ready' AND d.enabled = 1 THEN 1 ELSE 0 END) AS indexed_docs,
          SUM(CASE WHEN d.status = 'indexing' THEN 1 ELSE 0 END) AS indexing_docs,
          SUM(CASE WHEN d.status = 'error' THEN 1 ELSE 0 END) AS error_docs
        FROM documents d
        ${docWhere}
      `).get<{
        total_docs: number;
        total_chunks: number;
        indexed_docs: number | null;
        indexing_docs: number | null;
        error_docs: number | null;
      }>(...docParams);

      const syncRow = db.prepare(`SELECT value FROM store_config WHERE key = 'last_synced_at'`)
        .get<{ value: string }>();
      const lastSyncedAt = syncRow?.value ? Number(syncRow.value) : undefined;

      return {
        totalCollections,
        totalDocuments: row?.total_docs ?? 0,
        totalChunks: row?.total_chunks ?? 0,
        indexedDocuments: Number(row?.indexed_docs ?? 0),
        indexingDocuments: Number(row?.indexing_docs ?? 0),
        errorDocuments: Number(row?.error_docs ?? 0),
        ...(lastSyncedAt && Number.isFinite(lastSyncedAt) ? { lastSyncedAt } : {}),
        embeddingMode: embedder.isRemoteConfigured ? "remote" : "local",
        weknoraConnected: extra?.weknoraConnected ?? false,
      };
    },

    close(): void {
      db.close();
    },
  };

  return engine;
}
