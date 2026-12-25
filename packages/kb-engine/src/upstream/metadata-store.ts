/**
 * Ported & adapted from tobi/qmd (MIT) — src/metadata-store.ts
 * Upstream commit: 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * Schema, atomic persistence, and loading for typed document metadata rows
 * supporting compiled MetadataFilter SQL queries.
 */

import type { Database } from "./db";
import {
  extractDocumentMetadata,
  METADATA_EXTRACTION_VERSION,
  sanitizeMetadata,
  type DocumentMetadata,
  type MetadataExtractionResult,
  type MetadataScalar,
  type MetadataValueType,
} from "./metadata";

export function initializeMetadataSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS document_metadata (
      document_id INTEGER PRIMARY KEY,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      extraction_version INTEGER NOT NULL,
      extraction_error TEXT,
      extracted_at TEXT NOT NULL,
      FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS document_metadata_values (
      document_id INTEGER NOT NULL,
      key TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      value_type TEXT NOT NULL,
      text_value TEXT,
      number_value REAL,
      boolean_value INTEGER,
      PRIMARY KEY (document_id, key, ordinal),
      FOREIGN KEY (document_id)
        REFERENCES document_metadata(document_id)
        ON DELETE CASCADE,
      CHECK (value_type IN ('string', 'number', 'boolean')),
      CHECK (
        (value_type = 'string' AND text_value IS NOT NULL AND number_value IS NULL AND boolean_value IS NULL)
        OR (value_type = 'number' AND number_value IS NOT NULL AND text_value IS NULL AND boolean_value IS NULL)
        OR (value_type = 'boolean' AND boolean_value IN (0, 1) AND text_value IS NULL AND number_value IS NULL)
      )
    )
  `);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_metadata_text_lookup
    ON document_metadata_values(key, text_value, document_id)
    WHERE value_type = 'string'
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_metadata_number_lookup
    ON document_metadata_values(key, number_value, document_id)
    WHERE value_type = 'number'
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_metadata_boolean_lookup
    ON document_metadata_values(key, boolean_value, document_id)
    WHERE value_type = 'boolean'
  `);
}

function isDocumentMetadataCurrent(db: Database, documentId: number): boolean {
  const row = db.prepare(
    `SELECT extraction_version FROM document_metadata WHERE document_id = ?`
  ).get<{ extraction_version: number }>(documentId);
  return row?.extraction_version === METADATA_EXTRACTION_VERSION;
}

export function replaceDocumentMetadata(
  db: Database,
  documentId: number,
  extraction: MetadataExtractionResult
): void {
  const now = new Date().toISOString();
  const metadataJson = JSON.stringify(extraction.metadata);

  db.prepare(`
    INSERT INTO document_metadata (document_id, metadata_json, extraction_version, extraction_error, extracted_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(document_id) DO UPDATE SET
      metadata_json = excluded.metadata_json,
      extraction_version = excluded.extraction_version,
      extraction_error = excluded.extraction_error,
      extracted_at = excluded.extracted_at
  `).run(
    documentId,
    metadataJson,
    extraction.extractionVersion,
    extraction.error ?? null,
    now
  );

  db.prepare(`DELETE FROM document_metadata_values WHERE document_id = ?`).run(documentId);

  const insertValue = db.prepare(`
    INSERT INTO document_metadata_values (document_id, key, ordinal, value_type, text_value, number_value, boolean_value)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  for (const [key, rawValue] of Object.entries(extraction.metadata)) {
    const scalars: readonly MetadataScalar[] = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (let ordinal = 0; ordinal < scalars.length; ordinal++) {
      const scalar = scalars[ordinal]!;
      const valueType = typeof scalar as MetadataValueType;
      insertValue.run(
        documentId,
        key,
        ordinal,
        valueType,
        valueType === "string" ? (scalar as string) : null,
        valueType === "number" ? (scalar as number) : null,
        valueType === "boolean" ? ((scalar as boolean) ? 1 : 0) : null
      );
    }
  }
}

export function syncDocumentMetadata(
  db: Database,
  documentId: number,
  content: string,
  path: string,
  extraMetadata?: Record<string, unknown>,
  options?: { onlyIfStale?: boolean }
): MetadataExtractionResult | null {
  if (options?.onlyIfStale && isDocumentMetadataCurrent(db, documentId)) return null;

  const extracted = extractDocumentMetadata(content, path);
  const merged = extraMetadata
    ? sanitizeMetadata({ ...extracted.metadata, ...extraMetadata })
    : extracted.metadata;

  const finalResult: MetadataExtractionResult = {
    metadata: merged,
    error: extracted.error,
    extractionVersion: METADATA_EXTRACTION_VERSION,
  };
  replaceDocumentMetadata(db, documentId, finalResult);
  return finalResult;
}

export function loadDocumentMetadata(db: Database, documentId: number): DocumentMetadata {
  const row = db.prepare(
    `SELECT metadata_json FROM document_metadata WHERE document_id = ?`
  ).get<{ metadata_json: string }>(documentId);
  if (!row?.metadata_json) return {};
  try {
    const parsed = JSON.parse(row.metadata_json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as DocumentMetadata)
      : {};
  } catch {
    return {};
  }
}

export function deleteDocumentMetadata(db: Database, documentId: number): void {
  db.prepare(`DELETE FROM document_metadata WHERE document_id = ?`).run(documentId);
}
