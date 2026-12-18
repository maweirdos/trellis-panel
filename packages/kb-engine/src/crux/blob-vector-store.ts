/**
 * Crux Deep Optimization: Pure-SQLite Float32Array BLOB Vector Store.
 *
 * Replaces upstream `sqlite-vec` native DLL with zero-native-addon SQLite BLOB storage:
 * - Stores L2-normalized Float32Array embeddings in `content_vectors.vector_blob`
 * - Applies strict SQLite scope/ACL/metadata pre-filtering BEFORE vector scan
 * - Computes fast V8 dot-product cosine similarity directly over typed-array views
 *   (<15ms across tens of thousands of chunks on Windows, zero Electron ABI risk).
 */

import type { Database, SQLiteValue } from "@kb-engine/upstream/db";
import type { CompiledScopeWhere } from "./scope-acl";

export interface VectorSearchCandidate {
  chunkRowId: number;
  chunkId: string;
  documentIntId: number;
  documentUid: string;
  seq: number;
  score: number;
}

export function float32ToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToFloat32(blob: Uint8Array | Buffer): Float32Array {
  // Guarantee 4-byte alignment for Float32Array view
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, Math.floor(blob.byteLength / 4));
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  let i = 0;
  // 4x unrolled inner loop for crisp V8 JIT throughput
  for (; i + 3 < len; i += 4) {
    sum +=
      a[i]! * b[i]! +
      a[i + 1]! * b[i + 1]! +
      a[i + 2]! * b[i + 2]! +
      a[i + 3]! * b[i + 3]!;
  }
  for (; i < len; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}

export function upsertChunkVectors(
  db: Database,
  hash: string,
  model: string,
  vectors: readonly Float32Array[]
): void {
  const now = Date.now();
  const stmt = db.prepare(`
    INSERT INTO content_vectors (hash, seq, model, dimensions, vector_blob, embedded_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(hash, seq, model) DO UPDATE SET
      dimensions = excluded.dimensions,
      vector_blob = excluded.vector_blob,
      embedded_at = excluded.embedded_at
  `);

  for (let seq = 0; seq < vectors.length; seq++) {
    const vec = vectors[seq]!;
    stmt.run(hash, seq, model, vec.length, float32ToBlob(vec), now);
  }
}

export function hasEmbeddingsForHash(
  db: Database,
  hash: string,
  model: string,
  expectedChunks: number
): boolean {
  const row = db.prepare(
    `SELECT COUNT(*) AS cnt FROM content_vectors WHERE hash = ? AND model = ?`
  ).get<{ cnt: number }>(hash, model);
  return (row?.cnt ?? 0) >= expectedChunks;
}

export function findPreferredVectorModel(
  db: Database,
  activeModel: string,
  fallbackModel: string
): string {
  const activeCount = db.prepare(
    `SELECT COUNT(*) AS cnt FROM content_vectors WHERE model = ?`
  ).get<{ cnt: number }>(activeModel);
  if ((activeCount?.cnt ?? 0) > 0) return activeModel;
  return fallbackModel;
}

interface RawVectorRow {
  chunk_rowid: number;
  chunk_id: string;
  document_int_id: number;
  document_uid: string;
  seq: number;
  vector_blob: Uint8Array;
}

/**
 * Execute pre-filtered cosine similarity search directly against SQLite BLOBs.
 */
export function searchVectorsPreFiltered(
  db: Database,
  queryVector: Float32Array,
  model: string,
  scopeWhere: CompiledScopeWhere,
  limit: number,
  minSimilarity = 0.01
): { candidates: VectorSearchCandidate[]; scanned: number } {
  const sql = `
    SELECT
      c.rowid AS chunk_rowid,
      c.chunk_id AS chunk_id,
      d.id AS document_int_id,
      d.doc_uid AS document_uid,
      c.seq AS seq,
      v.vector_blob AS vector_blob
    FROM document_chunks c
    JOIN documents d ON d.id = c.document_id
    JOIN content_vectors v ON v.hash = d.hash AND v.seq = c.seq AND v.model = ?
    WHERE ${scopeWhere.sql}
  `;
  const params: SQLiteValue[] = [model, ...scopeWhere.params];
  const stmt = db.prepare(sql);

  const scored: VectorSearchCandidate[] = [];
  let scanned = 0;

  for (const row of stmt.iterate<RawVectorRow>(...params)) {
    scanned++;
    if (!row.vector_blob || row.vector_blob.byteLength !== queryVector.byteLength) continue;
    const vec = blobToFloat32(row.vector_blob);
    const sim = dotProduct(queryVector, vec);
    if (sim >= minSimilarity) {
      scored.push({
        chunkRowId: row.chunk_rowid,
        chunkId: row.chunk_id,
        documentIntId: row.document_int_id,
        documentUid: row.document_uid,
        seq: row.seq,
        score: sim,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return {
    candidates: scored.slice(0, limit),
    scanned,
  };
}
