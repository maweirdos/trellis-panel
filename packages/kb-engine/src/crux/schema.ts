/**
 * Crux KB SQLite Schema & Migrations.
 *
 * Preserves upstream `tobi/qmd`'s content-addressed architecture (`content`,
 * `documents`, `content_vectors`, `document_metadata`, `document_metadata_values`,
 * `store_config`, `llm_cache`) while adding:
 * - `kb_collections` (personal / team / project collections with ACL scope)
 * - `document_chunks` (structured citation spans: headingPath, line/char ranges, page, sheet)
 * - `chunks_fts` (chunk-level SQLite FTS5 BM25 table indexed with CJK bigram + code tokens)
 * - Pure-SQLite Float32Array BLOB column on `content_vectors` (zero sqlite-vec DLLs)
 */

import type { Database } from "@kb-engine/upstream/db";
import { initializeMetadataSchema } from "@kb-engine/upstream/metadata-store";

export const KB_SCHEMA_VERSION = 1;

export function getSchemaVersion(db: Database): number {
  const row = db.prepare(`PRAGMA user_version`).get<Record<string, number>>();
  const val = row ? Object.values(row)[0] : 0;
  return typeof val === "number" ? val : Number(val) || 0;
}

export function initializeKbSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS kb_collections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT,
      scope TEXT NOT NULL DEFAULT 'personal',
      space_id TEXT,
      project_id TEXT,
      team_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'personal',
      source_kind TEXT NOT NULL DEFAULT 'upload',
      source_path TEXT,
      auto_sync INTEGER NOT NULL DEFAULT 0,
      readonly INTEGER NOT NULL DEFAULT 0,
      owner_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kb_collections_scope ON kb_collections(scope, space_id, team_id, project_id)`);

  // Upstream QMD content-addressed deduplication table
  db.exec(`
    CREATE TABLE IF NOT EXISTS content (
      hash TEXT PRIMARY KEY,
      doc TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);

  // Documents table (retaining integer `id` PK for QMD `document_metadata` compatibility + string `doc_uid`)
  db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_uid TEXT UNIQUE NOT NULL,
      collection_id TEXT NOT NULL,
      title TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'md',
      source_kind TEXT NOT NULL DEFAULT 'upload',
      source_uri TEXT,
      relative_path TEXT,
      scope TEXT NOT NULL DEFAULT 'personal',
      space_id TEXT,
      project_id TEXT,
      team_id TEXT,
      visibility TEXT NOT NULL DEFAULT 'personal',
      owner_id TEXT,
      owner_name TEXT,
      status TEXT NOT NULL DEFAULT 'ready',
      enabled INTEGER NOT NULL DEFAULT 1,
      error_message TEXT,
      hash TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      word_count INTEGER NOT NULL DEFAULT 0,
      tags_json TEXT NOT NULL DEFAULT '[]',
      excerpt TEXT NOT NULL DEFAULT '',
      frontmatter_json TEXT,
      version INTEGER,
      material_id TEXT,
      material_version_id TEXT,
      creation_id TEXT,
      linked_task_ids_json TEXT NOT NULL DEFAULT '[]',
      covers_json TEXT,
      stale INTEGER NOT NULL DEFAULT 0,
      stale_reason TEXT,
      disk_mtime_ms REAL,
      processor_fingerprint TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (collection_id) REFERENCES kb_collections(id) ON DELETE CASCADE,
      FOREIGN KEY (hash) REFERENCES content(hash) ON DELETE RESTRICT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_collection ON documents(collection_id, enabled, status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_scope ON documents(scope, space_id, visibility, enabled)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(hash)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_relpath ON documents(collection_id, relative_path)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_material ON documents(material_id, material_version_id)`);

  // Structured chunks table with exact citation spans
  db.exec(`
    CREATE TABLE IF NOT EXISTS document_chunks (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      chunk_id TEXT UNIQUE NOT NULL,
      document_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      text TEXT NOT NULL,
      heading_path_json TEXT NOT NULL DEFAULT '[]',
      start_line INTEGER NOT NULL DEFAULT 1,
      end_line INTEGER NOT NULL DEFAULT 1,
      char_start INTEGER NOT NULL DEFAULT 0,
      char_end INTEGER NOT NULL DEFAULT 0,
      char_count INTEGER NOT NULL DEFAULT 0,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      page_number INTEGER,
      sheet_name TEXT,
      FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE,
      UNIQUE(document_id, seq)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_document_chunks_doc ON document_chunks(document_id, seq)`);

  // Chunk-level FTS5 virtual table (rowid aligns 1:1 with document_chunks.rowid)
  // Populated with CJK-bigram + code-identifier expanded tokens
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      title,
      heading,
      body,
      tokenize='unicode61'
    )
  `);

  // Automatically purge FTS5 entries when chunks are deleted (including CASCADE deletes)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS document_chunks_ad
    AFTER DELETE ON document_chunks
    BEGIN
      DELETE FROM chunks_fts WHERE rowid = old.rowid;
    END
  `);

  // Pure-SQLite Float32Array BLOB vector table (replaces sqlite-vec native DLL)
  db.exec(`
    CREATE TABLE IF NOT EXISTS content_vectors (
      hash TEXT NOT NULL,
      seq INTEGER NOT NULL,
      model TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      embedded_at INTEGER NOT NULL,
      PRIMARY KEY (hash, seq, model)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_content_vectors_model ON content_vectors(model, hash)`);

  // LLM / reranker response cache (ported from QMD)
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_cache (
      hash TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);

  // Upstream QMD typed document metadata & indexed value rows for MetadataFilter AST
  initializeMetadataSchema(db);

  if (getSchemaVersion(db) < KB_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${KB_SCHEMA_VERSION}`);
  }
}
