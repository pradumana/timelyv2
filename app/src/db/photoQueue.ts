/**
 * Photo upload queue — durable, restart-safe, duplicate-free.
 *
 * Problem being solved
 * ───────────────────
 * The photo upload endpoint (POST /v1/photos/upload/{eventId}) requires the
 * attendance_events row to already exist on the server.  When the app is
 * offline, the punch is queued in attendance_outbox but has not yet reached
 * the server, so the first upload attempt returns HTTP 404.  Previously that
 * silently dropped the photo.
 *
 * Solution
 * ────────
 * 1. After the camera captures an image, we copy it into documentDirectory
 *    (persistent, never evicted by the OS) and insert a row into photo_queue.
 * 2. We attempt an immediate upload (fast path, online case).
 * 3. If upload fails for any reason — including 404 (event not on server yet),
 *    network error, or backend error — the row stays in photo_queue.
 * 4. drainPhotoQueue() is called after every outbox drain.  It only attempts
 *    upload once the corresponding outbox row is 'synced' (event is on the
 *    server), which eliminates the 404 race entirely.
 * 5. On confirmed upload: attachEnrichment patches the outbox payload,
 *    the local file is deleted, and the queue row is marked 'done'.
 * 6. Done rows are purged after 7 days.  Failed rows after 10 attempts are
 *    quarantined (kept for audit, never retried).
 *
 * State machine
 * ─────────────
 *   pending → uploading → done
 *                       ↘ failed (attempts < 10)
 *                             ↘ pending  (after backoff)
 *                       ↘ quarantined (attempts ≥ 10)
 */

import * as FileSystem from 'expo-file-system/legacy';
import { openDb, tx } from './db';
import { attachEnrichment } from './outbox';
import { api } from '../api/client';
import { utcNowIso } from '../lib/time';

// ─── Types ────────────────────────────────────────────────────────────────────

export type PhotoQueueState = 'pending' | 'uploading' | 'done' | 'failed' | 'quarantined';

export interface PhotoQueueRow {
  event_id: string;
  local_uri: string;
  attempts: number;
  next_retry_at: number;
  state: PhotoQueueState;
  created_at: string;
  updated_at: string;
}

// ─── Backoff (mirrors outbox backoff) ────────────────────────────────────────

function photoBackoffMs(attempts: number): number {
  const base = Math.min(2 ** attempts * 5_000, 15 * 60_000);
  const jitter = Math.random() * 2_000;
  return base + jitter;
}

// ─── Persistent storage directory ────────────────────────────────────────────
// documentDirectory is permanent (not evicted by OS, backed up on iOS).
// Expo camera writes to cacheDirectory which the OS can clear between launches.

function persistentPhotoDir(): string {
  const base = FileSystem.documentDirectory ?? 'file:///';
  return `${base}timely-photos/`;
}

/** Copy a camera/cache URI into documentDirectory/timely-photos/{eventId}.jpg */
async function persistLocally(eventId: string, sourceUri: string): Promise<string> {
  const dir = persistentPhotoDir();
  // Ensure directory exists (no-op if already there).
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => undefined);
  const dest = `${dir}${eventId}.jpg`;
  // copyAsync is idempotent — if the file already exists it overwrites.
  await FileSystem.copyAsync({ from: sourceUri, to: dest });
  return dest;
}

// ─── Queue operations ─────────────────────────────────────────────────────────

/**
 * Enqueue a photo for upload.
 *
 * Copies sourceUri into documentDirectory so the file survives app kills and
 * OS cache eviction, then inserts a photo_queue row.  Idempotent: if a row
 * already exists for this eventId the copy is still refreshed (in case the
 * previous capture was corrupt) but the DB row is not duplicated.
 *
 * Returns the persistent URI of the copied file.
 */
export async function enqueuePendingPhoto(
  eventId: string,
  sourceUri: string,
): Promise<string> {
  const persistedUri = await persistLocally(eventId, sourceUri);
  const now = utcNowIso();
  const db = await openDb();
  await db.runAsync(
    `INSERT INTO photo_queue (event_id, local_uri, attempts, next_retry_at, state, created_at, updated_at)
     VALUES (?, ?, 0, 0, 'pending', ?, ?)
     ON CONFLICT(event_id) DO UPDATE SET
       local_uri     = excluded.local_uri,
       next_retry_at = 0,
       state         = CASE WHEN state IN ('done','quarantined') THEN state ELSE 'pending' END,
       updated_at    = excluded.updated_at`,
    [eventId, persistedUri, now, now],
  );
  return persistedUri;
}

/** Pull up to `limit` rows whose retry time has passed. */
async function dueBatch(limit: number): Promise<PhotoQueueRow[]> {
  const db = await openDb();
  return db.getAllAsync<PhotoQueueRow>(
    `SELECT * FROM photo_queue
      WHERE state IN ('pending','failed') AND next_retry_at <= ?
      ORDER BY created_at ASC LIMIT ?`,
    [Date.now(), limit],
  );
}

/** Check whether the corresponding outbox event has been confirmed by the server. */
async function isEventSynced(eventId: string): Promise<boolean> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ state: string }>(
    `SELECT state FROM attendance_outbox WHERE event_id = ?`,
    [eventId],
  );
  // 'synced' = server accepted it.  'uploading' means the drain is in progress
  // right now — the server has it or will have it imminently; safe to try.
  const s = rows[0]?.state;
  return s === 'synced' || s === 'uploading';
}

async function markUploading(eventId: string): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE photo_queue SET state = 'uploading', updated_at = ? WHERE event_id = ?`,
    [utcNowIso(), eventId],
  );
}

async function markDone(eventId: string): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE photo_queue SET state = 'done', updated_at = ? WHERE event_id = ?`,
    [utcNowIso(), eventId],
  );
}

/** Public alias for use by photoCapture when the immediate upload succeeds. */
export { markDone as markPhotoDone };

async function markFailed(row: PhotoQueueRow): Promise<void> {
  const db = await openDb();
  const attempts = row.attempts + 1;
  const state: PhotoQueueState = attempts >= 10 ? 'quarantined' : 'failed';
  const nextRetry = state === 'failed' ? Date.now() + photoBackoffMs(attempts) : 0;
  await db.runAsync(
    `UPDATE photo_queue
        SET attempts = ?, state = ?, next_retry_at = ?, updated_at = ?
      WHERE event_id = ?`,
    [attempts, state, nextRetry, utcNowIso(), row.event_id],
  );
  // Report to Sentry when the row is quarantined — terminal, not a retry.
  if (state === 'quarantined') {
    void import('../sync/sentryEngine').then(({ capturePhotoUploadFailed }) =>
      capturePhotoUploadFailed(row.event_id),
    ).catch(() => undefined);
  }
}

/** Reset rows stuck in 'uploading' (crash recovery). */
export async function resetStuckPhotoUploads(olderThanMs: number): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE photo_queue SET state = 'pending', next_retry_at = 0, updated_at = ?
      WHERE state = 'uploading' AND updated_at < ?`,
    [utcNowIso(), new Date(Date.now() - olderThanMs).toISOString()],
  );
}

/** Remove done rows older than 7 days and their local files. */
export async function purgeCompletedPhotos(): Promise<void> {
  const db = await openDb();
  const cutoff = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  const stale = await db.getAllAsync<{ event_id: string; local_uri: string }>(
    `SELECT event_id, local_uri FROM photo_queue WHERE state = 'done' AND updated_at < ?`,
    [cutoff],
  );
  for (const row of stale) {
    await FileSystem.deleteAsync(row.local_uri, { idempotent: true }).catch(() => undefined);
  }
  if (stale.length > 0) {
    const placeholders = stale.map(() => '?').join(',');
    await db.runAsync(
      `DELETE FROM photo_queue WHERE event_id IN (${placeholders})`,
      stale.map((r) => r.event_id),
    );
  }
}

/** How many photos are still waiting to upload. */
export async function pendingPhotoCount(): Promise<number> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM photo_queue WHERE state IN ('pending','failed','uploading')`,
  );
  return rows[0]?.n ?? 0;
}

// ─── Drain ────────────────────────────────────────────────────────────────────

export interface PhotoDrainReport {
  uploaded: number;
  skipped: number;   // event not yet synced — will retry next cycle
  failed: number;
}

let draining = false;

/**
 * Upload all pending photos whose event is confirmed on the server.
 *
 * Called by engine.ts after every successful outbox drain so there is no
 * per-event coordination needed: by the time drainPhotoQueue runs, the
 * attendance_events row is guaranteed to exist for any 'synced' outbox entry.
 *
 * A 404 response means the event row is not visible yet (replication lag or
 * still uploading).  We treat it as a transient skip — same as "event not
 * synced" — and increment no attempt counter, so it doesn't burn retries.
 */
export async function drainPhotoQueue(): Promise<PhotoDrainReport> {
  if (draining) return { uploaded: 0, skipped: 0, failed: 0 };
  draining = true;
  const report: PhotoDrainReport = { uploaded: 0, skipped: 0, failed: 0 };

  try {
    await resetStuckPhotoUploads(2 * 60_000);
    const rows = await dueBatch(50);

    for (const row of rows) {
      // Guard 1: event must be on the server before we try to attach a photo.
      const synced = await isEventSynced(row.event_id);
      if (!synced) {
        report.skipped++;
        continue; // try again next drain cycle
      }

      // Guard 2: local file must still exist.
      const info = await FileSystem.getInfoAsync(row.local_uri);
      if (!info.exists) {
        console.warn(`[PhotoQueue] local file missing for event ${row.event_id} — quarantining`);
        const db = await openDb();
        await db.runAsync(
          `UPDATE photo_queue SET state = 'quarantined', updated_at = ? WHERE event_id = ?`,
          [utcNowIso(), row.event_id],
        );
        continue;
      }

      await markUploading(row.event_id);

      try {
        const { objectKey } = await api.uploadPhoto(row.event_id, row.local_uri);

        // Confirm the write landed — attachEnrichment patches the outbox payload
        // so the next drain sends photo_object_key if the event is re-uploaded.
        await attachEnrichment(row.event_id, { photoObjectKey: objectKey });

        // Delete the local file only after the server confirmed the upload.
        await FileSystem.deleteAsync(row.local_uri, { idempotent: true }).catch(() => undefined);

        await markDone(row.event_id);
        report.uploaded++;
        console.log(`[PhotoQueue] uploaded ${row.event_id} → ${objectKey}`);
      } catch (err: unknown) {
        const e = err as { response?: { status?: number; data?: unknown }; message?: string };
        const status = e.response?.status;

        if (status === 404) {
          // Event not found on server yet — replication lag or the row was just
          // inserted.  Reset to pending without incrementing attempts so the
          // row retries on the next cycle rather than burning retry budget.
          const db = await openDb();
          await db.runAsync(
            `UPDATE photo_queue SET state = 'pending', next_retry_at = ?, updated_at = ?
              WHERE event_id = ?`,
            [Date.now() + 5_000, utcNowIso(), row.event_id],
          );
          report.skipped++;
          console.log(`[PhotoQueue] 404 for ${row.event_id} — event not visible yet, will retry`);
        } else {
          await markFailed(row);
          report.failed++;
          console.error(
            `[PhotoQueue] upload failed for ${row.event_id} — HTTP ${status ?? 'network'} "${e.message ?? ''}"`,
            e.response?.data ?? '',
          );
        }
      }
    }

    await purgeCompletedPhotos();
  } finally {
    draining = false;
  }

  return report;
}
