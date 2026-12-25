/**
 * Zero-native-addon Node 24 `node:sqlite` (DatabaseSync) adapter implementing
 * the upstream QMD `Database` & `Statement` interfaces.
 *
 * Works identically inside Electron 44 (Node 24.21+) and standalone Node 24
 * (`packages/team-service`) on Windows without better-sqlite3 or node-gyp.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { Database, SQLiteValue, Statement } from "@kb-engine/upstream/db";

export interface OpenNodeSqliteOptions {
  /** Optional host hook (e.g. Crux desktop's `applyBoundedSqlitePragmas(db)`). */
  configureDatabase?: (db: DatabaseSync) => void;
}

function toNodeParam(value: SQLiteValue): SQLInputValue {
  if (value === null) return null;
  if (value instanceof Float32Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return value as SQLInputValue;
}

function wrapStatement(stmt: StatementSync): Statement {
  return {
    run(...params: SQLiteValue[]) {
      const result = stmt.run(...params.map(toNodeParam));
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      };
    },
    get<T = unknown>(...params: SQLiteValue[]): T | undefined {
      return stmt.get(...params.map(toNodeParam)) as T | undefined;
    },
    all<T = unknown>(...params: SQLiteValue[]): T[] {
      return stmt.all(...params.map(toNodeParam)) as T[];
    },
    iterate<T = unknown>(...params: SQLiteValue[]): IterableIterator<T> {
      return stmt.iterate(...params.map(toNodeParam)) as IterableIterator<T>;
    },
  };
}

/**
 * Default bounded SQLite pragmas matching Crux's memory & WAL governance policy.
 */
export function applyDefaultBoundedPragmas(db: DatabaseSync, isMemory: boolean): void {
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA temp_store = FILE");
  db.exec("PRAGMA cache_size = -8192");
  if (!isMemory) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA journal_size_limit = 4194304");
  }
}

export interface NodeSqliteDatabase extends Database {
  readonly raw: DatabaseSync;
}

export function openNodeSqliteDatabase(
  dbPath: string,
  options: OpenNodeSqliteOptions = {}
): NodeSqliteDatabase {
  const isMemory = dbPath === ":memory:";
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const raw = new DatabaseSync(dbPath);
  if (options.configureDatabase) {
    options.configureDatabase(raw);
    raw.exec("PRAGMA foreign_keys = ON");
  } else {
    applyDefaultBoundedPragmas(raw, isMemory);
  }

  let txDepth = 0;

  const adapter: NodeSqliteDatabase = {
    raw,
    exec(sql: string): void {
      raw.exec(sql);
    },
    prepare(sql: string): Statement {
      return wrapStatement(raw.prepare(sql));
    },
    pragma(sql: string, pragmaOpts?: { simple?: boolean }): unknown {
      const normalized = sql.trim().startsWith("PRAGMA") ? sql : `PRAGMA ${sql}`;
      const stmt = raw.prepare(normalized);
      if (pragmaOpts?.simple) {
        const row = stmt.get() as Record<string, unknown> | undefined;
        return row ? Object.values(row)[0] : undefined;
      }
      return stmt.all();
    },
    transaction<T extends (...args: never[]) => unknown>(fn: T): T & { immediate: T } {
      const runTx = (mode: "DEFERRED" | "IMMEDIATE", args: unknown[]): unknown => {
        const isNested = txDepth > 0;
        const savepoint = `kb_sp_${txDepth + 1}`;
        if (isNested) {
          raw.exec(`SAVEPOINT ${savepoint}`);
        } else {
          raw.exec(mode === "IMMEDIATE" ? "BEGIN IMMEDIATE" : "BEGIN");
        }
        txDepth++;
        try {
          const result = (fn as unknown as (...a: unknown[]) => unknown)(...args);
          txDepth--;
          if (isNested) {
            raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } else {
            raw.exec("COMMIT");
          }
          return result;
        } catch (err) {
          txDepth--;
          try {
            if (isNested) {
              raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
              raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
            } else {
              raw.exec("ROLLBACK");
            }
          } catch {
            // Preserve original error
          }
          throw err;
        }
      };

      const wrapped = ((...args: unknown[]) => runTx("DEFERRED", args)) as unknown as T & { immediate: T };
      wrapped.immediate = ((...args: unknown[]) => runTx("IMMEDIATE", args)) as unknown as T;
      return wrapped;
    },
    close(): void {
      raw.close();
    },
  };

  return adapter;
}
