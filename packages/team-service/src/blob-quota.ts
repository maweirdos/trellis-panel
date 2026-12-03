import type { SQLOutputValue } from 'node:sqlite'

export const MAX_BLOB_BYTES = 1024 * 1024 * 1024
export const BLOB_USAGE_SQL = 'SELECT COALESCE(SUM(byteLength),0) AS bytes FROM blobs'
export const BLOB_EXISTS_SQL = 'SELECT 1 FROM blobs WHERE bodyDigest=?'

/** Total bytes after adding a new digest, or null if usage is unavailable or over budget. */
export function admittedBlobBytes(usedBytes: SQLOutputValue | undefined, byteLength: number): number | null {
  if (typeof usedBytes !== 'number') return null
  const total = usedBytes + byteLength
  return total > MAX_BLOB_BYTES ? null : total
}
