import * as SQLite from 'expo-sqlite';

// Local cache + durable sync outbox. Parity with the legacy six-table schema
// (see ../evidence/sqlite/schema.sql) minus the known defects: no photo blobs,
// no studentList JSON blobs, server UUIDs as identity, and a retry-aware outbox.

const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS kv (
     key TEXT PRIMARY KEY NOT NULL,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS centers (
     id TEXT PRIMARY KEY NOT NULL,
     code TEXT NOT NULL, name TEXT NOT NULL,
     latitude REAL, longitude REAL, geofence_radius_meters REAL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS batches (
     id TEXT PRIMARY KEY NOT NULL,
     center_id TEXT NOT NULL,
     code TEXT NOT NULL, name TEXT NOT NULL,
     starts_on TEXT NOT NULL, ends_on TEXT,
     scheduled_start_time TEXT,
     scheduled_end_time TEXT,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS members (
     id TEXT PRIMARY KEY NOT NULL,
     batch_id TEXT NOT NULL,
     code TEXT NOT NULL, first_name TEXT NOT NULL, last_name TEXT,
     status TEXT,
     attendance_percentage REAL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS attendance_outbox (
     event_id TEXT PRIMARY KEY NOT NULL,
     idempotency_key TEXT NOT NULL UNIQUE,
     payload TEXT NOT NULL,
     kind TEXT NOT NULL,
     local_day TEXT NOT NULL,
     member_id TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_retry_at INTEGER NOT NULL DEFAULT 0,
     state TEXT NOT NULL DEFAULT 'queued',
     server_timestamp TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS ix_outbox_due ON attendance_outbox (state, next_retry_at)`,
  // Duplicate-prevention index: one punch_in per member per local day.
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_outbox_member_day_kind
     ON attendance_outbox (member_id, local_day, kind) WHERE kind = 'punch_in'`,
  // Duplicate-prevention index: one punch_out per member per local day.
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_outbox_member_day_punchout
     ON attendance_outbox (member_id, local_day, kind) WHERE kind = 'punch_out'`,
  // Tracks when the trainer started a session (tapped Mark all present).
  // Used to compute on_time / grace / late for individual latecomers.
  `CREATE TABLE IF NOT EXISTS session_starts (
     batch_id TEXT NOT NULL,
     local_day TEXT NOT NULL,
     started_at_iso TEXT NOT NULL,
     PRIMARY KEY (batch_id, local_day)
   )`,
  // Index for fast purgeSynced scans — without this, every drain does a full
  // table scan of attendance_outbox to find old synced rows.
  `CREATE INDEX IF NOT EXISTS ix_outbox_updated ON attendance_outbox (state, updated_at)`,
  // Add attendance_percentage to members for existing installs (new installs
  // already have it from the CREATE TABLE above). ADD COLUMN is a no-op if the
  // column already exists on a fresh install — SQLite will error, so we wrap
  // this in a try/catch in the migration runner rather than here.
  `ALTER TABLE members ADD COLUMN attendance_percentage REAL`,
  // Add ended_at_iso to session_starts so "End Session" is persisted for the day.
  `ALTER TABLE session_starts ADD COLUMN ended_at_iso TEXT`,
  // Photo upload queue — persists the local JPEG path until the upload is
  // confirmed by the server and photo_object_key is patched on the event row.
  // Rows are never deleted until upload succeeds; the local file is kept too.
  // State machine: pending → uploading → done | failed (quarantined at 10 attempts).
  `CREATE TABLE IF NOT EXISTS photo_queue (
     event_id       TEXT PRIMARY KEY NOT NULL,
     local_uri      TEXT NOT NULL,
     attempts       INTEGER NOT NULL DEFAULT 0,
     next_retry_at  INTEGER NOT NULL DEFAULT 0,
     state          TEXT    NOT NULL DEFAULT 'pending',
     created_at     TEXT    NOT NULL,
     updated_at     TEXT    NOT NULL
   )`,
  // Fast scan: "give me all pending/failed photos whose retry time has passed".
  `CREATE INDEX IF NOT EXISTS ix_photo_queue_due ON photo_queue (state, next_retry_at)`,
  // Rejection reason from the server ack (invalid_payload | clock_drift |
  // batch_not_assigned | session_ended) — surfaced on the row and in the UI.
  `ALTER TABLE attendance_outbox ADD COLUMN reject_reason TEXT`,
  // Per-batch daily schedule window (IST HH:MM strings, nullable).
  `ALTER TABLE batches ADD COLUMN scheduled_start_time TEXT`,
  `ALTER TABLE batches ADD COLUMN scheduled_end_time TEXT`,
  // Soft-delete flag for members removed on the server.
  // Hidden from the UI but history is kept. Pending outbox rows are never voided.
  `ALTER TABLE members ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`,
  // Session schedule snapshot — captured at session start so mid-session
  // timetable edits never move a running countdown.
  `ALTER TABLE session_starts ADD COLUMN scheduled_start_utc TEXT`,
  `ALTER TABLE session_starts ADD COLUMN scheduled_end_utc TEXT`,
  // Attendance cache: server-authoritative day rows merged into local SQLite
  // so the Today view survives outbox purge without losing synced marks.
  `CREATE TABLE IF NOT EXISTS attendance_cache (
     member_id      TEXT NOT NULL,
     local_day      TEXT NOT NULL,
     first_in_utc   TEXT,
     last_out_utc   TEXT,
     client_first_in TEXT,
     status         TEXT NOT NULL,
     updated_at     TEXT NOT NULL,
     PRIMARY KEY (member_id, local_day)
   )`,
  // Session-start outbox: queues POST /v1/attendance/sessions/start offline.
  // One row per batch per IST day. Drained by engine.ts after the attendance outbox.
  `CREATE TABLE IF NOT EXISTS session_start_outbox (
     batch_id          TEXT NOT NULL,
     ist_day           TEXT NOT NULL,
     client_started_at TEXT NOT NULL,
     attempts          INTEGER NOT NULL DEFAULT 0,
     next_retry_at     INTEGER NOT NULL DEFAULT 0,
     state             TEXT NOT NULL DEFAULT 'queued',
     PRIMARY KEY (batch_id, ist_day)
   )`,
  // Session-end outbox: queues POST /v1/attendance/sessions/end offline.
  // One row per batch per IST day. Drained by engine.ts after the attendance outbox.
  `CREATE TABLE IF NOT EXISTS session_end_outbox (
     batch_id      TEXT NOT NULL,
     ist_day       TEXT NOT NULL,
     ended_at_iso  TEXT NOT NULL,
     attempts      INTEGER NOT NULL DEFAULT 0,
     next_retry_at INTEGER NOT NULL DEFAULT 0,
     state         TEXT NOT NULL DEFAULT 'queued',
     PRIMARY KEY (batch_id, ist_day)
   )`,
];

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

export function openDb(): Promise<SQLite.SQLiteDatabase> {
  dbPromise ??= (async () => {
    try {
      const db = await SQLite.openDatabaseAsync('timelyv2.db');
      await db.execAsync(`PRAGMA journal_mode = WAL;`);
      for (const sql of MIGRATIONS) {
        try {
          await db.execAsync(sql);
        } catch (e) {
          // ALTER TABLE ADD COLUMN fails if the column already exists on a
          // fresh install. Any other error is real and must propagate.
          if (!(e instanceof Error) || !e.message.includes('duplicate column name')) throw e;
        }
      }
      return db;
    } catch (e) {
      dbPromise = null;
      throw e;
    }
  })();
  return dbPromise;
}

export async function tx<T>(fn: (tx: SQLite.SQLiteDatabase) => Promise<T>): Promise<T> {
  const db = await openDb();
  await db.execAsync('BEGIN IMMEDIATE;');
  try {
    const result = await fn(db);
    await db.execAsync('COMMIT;');
    return result;
  } catch (e) {
    await db.execAsync('ROLLBACK;');
    throw e;
  }
}

export async function kvGet(key: string): Promise<string | null> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ value: string }>(
    'SELECT value FROM kv WHERE key = ?', [key]);
  return rows[0]?.value ?? null;
}

export async function kvSet(key: string, value: string): Promise<void> {
  const db = await openDb();
  await db.runAsync('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
}
