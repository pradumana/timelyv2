/**
 * Node-test double for expo-sqlite backed by better-sqlite3.
 * Implements the surface src/db/db.ts and src/db/outbox.ts actually use:
 *   openDatabaseAsync(name) → { execAsync, runAsync, getAllAsync }
 * Real SQL executes against an in-memory database, so the genuine migration
 * list in src/db/db.ts builds the real schema.
 */
import Database from 'better-sqlite3';

type Row = Record<string, unknown>;

export interface SQLiteDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: unknown[]): Promise<{ changes?: number }>;
  getAllAsync<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}

const db = new Database(':memory:');

function toStmtParams(params?: unknown[]): unknown[] {
  return (params ?? []).map((p) => {
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p;
  });
}

// Named export — src/db/db.ts does `import * as SQLite from 'expo-sqlite'`
// and calls SQLite.openDatabaseAsync(...).
export async function openDatabaseAsync(_name: string): Promise<SQLiteDatabase> {
  return {
    async execAsync(sql: string) {
      db.exec(sql);
    },
    async runAsync(sql: string, params?: unknown[]) {
      const info = db.prepare(sql).run(...(toStmtParams(params) as never[]));
      return { changes: info.changes };
    },
    async getAllAsync<T = Row>(sql: string, params?: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...(toStmtParams(params) as never[])) as T[];
    },
  };
}

export const SQLite = { openDatabaseAsync };
export default SQLite;
