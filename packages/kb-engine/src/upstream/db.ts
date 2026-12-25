/**
 * Ported & adapted from tobi/qmd (MIT) — src/db.ts @ 335195b753096a232a6a0171ec9c1e11f0d51719
 *
 * Unified SQLite Database / Statement contract decoupled from better-sqlite3 / bun:sqlite
 * so Crux runs natively on Node 24 built-in `node:sqlite` (DatabaseSync) with zero native addons.
 */

export type SQLiteValue = string | number | bigint | Buffer | Uint8Array | Float32Array | null;
export type SQLiteParams = readonly SQLiteValue[];

export interface Statement {
  run(...params: SQLiteValue[]): { changes: number; lastInsertRowid: number | bigint };
  get<T = unknown>(...params: SQLiteValue[]): T | undefined;
  all<T = unknown>(...params: SQLiteValue[]): T[];
  iterate<T = unknown>(...params: SQLiteValue[]): IterableIterator<T>;
}

export interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  pragma(sql: string, options?: { simple?: boolean }): unknown;
  transaction<T extends (...args: never[]) => unknown>(fn: T): T & { immediate: T };
  close(): void;
}
