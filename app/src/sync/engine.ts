import { api } from '../api/client';
import { session } from '../auth/session';
import type { AttendanceEventIn } from '../api/types';
import {
  applyAcks, dueBatch, markAttemptFailed, markAuthFailed, markUploading,
  purgeSynced, resetStuckUploading,
} from '../db/outbox';
import { drainPhotoQueue, type PhotoDrainReport } from '../db/photoQueue';

/** Structured error log — printed to Metro/LogBox and readable in Sentry/Datadog. */
function logSyncError(context: string, err: unknown): void {
  if (err && typeof err === 'object') {
    const e = err as {
      response?: { status?: number; data?: unknown };
      status?: number;
      code?: string;
      message?: string;
    };
    const status  = e.response?.status ?? e.status ?? 'no-status';
    const code    = e.code ?? 'no-code';
    const message = e.message ?? String(err);
    const body    = e.response?.data;
    console.error(`[Sync] ${context} — HTTP ${status} code=${code} msg="${message}"`, body ?? '');
  } else {
    console.error(`[Sync] ${context}`, err);
  }
}

// Fast-network bulk drain: 100 events per chunk, up to 200 chunks (20 000 events).
export const CHUNK_SIZE = 100;
const MAX_CHUNKS_PER_DRAIN = 200;

/** Guard: a batch response with zero results for a non-empty payload is a server bug — treat as failure. */
function validateBatchResponse(
  sentCount: number,
  results: { id: string; outcome: string }[],
): boolean {
  if (sentCount > 0 && results.length === 0) {
    console.error(`[Sync] Server returned 0 acks for ${sentCount} events — treating as failure`);
    return false;
  }
  return true;
}

export interface DrainReport {
  uploaded: number;
  failed: number;
  quarantined: number;
  authError: boolean;
  rejectedBatchIds: string[];   // batch IDs whose events were rejected — triggers JWT rotation
  photos: PhotoDrainReport;
}

let draining = false;

function isAuthError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const e = err as { response?: { status?: number }; status?: number };
    return (e.response?.status ?? e.status) === 401;
  }
  return false;
}

/**
 * Single-writer outbox drain.
 *
 * Key guarantee: drainOutbox always returns quickly — it never blocks waiting
 * for photo upload or GPS. Those are handled by punch.ts before/after this call.
 *
 * When the server returns "rejected" acks for a batch the trainer is supposed
 * to be assigned to, it means their JWT batches claim is stale (they were
 * assigned after their last login). We trigger a silent token rotation so the
 * next drain attempt uses fresh claims — without asking the user to log out.
 */
export async function drainOutbox(source: AttendanceEventIn['source'] = 'app_foreground'): Promise<DrainReport> {
  if (draining) return { uploaded: 0, failed: 0, quarantined: 0, authError: false, rejectedBatchIds: [], photos: { uploaded: 0, skipped: 0, failed: 0 } };
  draining = true;

  const report: DrainReport = { uploaded: 0, failed: 0, quarantined: 0, authError: false, rejectedBatchIds: [], photos: { uploaded: 0, skipped: 0, failed: 0 } };

  try {
    await resetStuckUploading(2 * 60_000);

    for (let guard = 0; guard < MAX_CHUNKS_PER_DRAIN; guard++) {
      const rows = await dueBatch(CHUNK_SIZE);
      if (rows.length === 0) break;
      await markUploading(rows.map((r) => r.event_id));

      const events: AttendanceEventIn[] = rows.map((r) => {
        const parsed = JSON.parse(r.payload) as AttendanceEventIn;
        return { ...parsed, attempt: r.attempts + 1, source: parsed.source ?? source };
      });

      try {
        const res = await api.attendanceBatch(events);

        // Guard: zero acks for a non-empty payload is a server-side bug.
        if (!validateBatchResponse(rows.length, res.results)) {
          await markAttemptFailed(rows.map((r) => ({ ...r })));
          report.failed += rows.length;
          break;
        }

        await applyAcks(res.results);

        const accepted  = res.results.filter((r) => r.outcome !== 'rejected');
        const rejected  = res.results.filter((r) => r.outcome === 'rejected');

        report.uploaded   += accepted.length;
        report.quarantined += rejected.length;

        // Log each rejection with its reason so it appears in Metro / logcat
        for (const rej of rejected) {
          const row = rows.find((r) => r.event_id === rej.id.toString());
          const payload = row ? JSON.parse(row.payload) as AttendanceEventIn : null;
          console.warn(
            `[Sync] REJECTED event ${rej.id}` +
            ` kind=${payload?.kind ?? '?'}` +
            ` member=${payload?.memberId ?? '?'}` +
            ` reason=${rej.reason ?? 'none'}` +
            ` attempt=${payload?.attempt ?? '?'}`,
          );
        }

        // Collect batch IDs from rejected events so caller can decide whether
        // to rotate the JWT (stale batches claim after re-assignment).
        for (const rej of rejected) {
          const row = rows.find((r) => r.event_id === rej.id.toString());
          if (row) {
            const payload = JSON.parse(row.payload) as AttendanceEventIn;
            if (payload.batchId) report.rejectedBatchIds.push(payload.batchId);
          }
        }

        // If this batch had rejections AND it's the only outcome (all events
        // rejected, none accepted), silently rotate the token now. A mix of
        // accepted + rejected means the data itself is bad — not a JWT issue.
        if (rejected.length > 0 && accepted.length === 0) {
          try { await session.rotateRefreshToken(); } catch { /* ok — will retry on next foreground */ }
        }

      } catch (err) {
        logSyncError(`chunk upload (${rows.length} events)`, err);
        if (isAuthError(err)) {
          await markAuthFailed(rows);
          report.authError = true;
          // Silently rotate — the new token will be used on next drain.
          try { await session.rotateRefreshToken(); } catch { /* ok */ }
        } else {
          await markAttemptFailed(rows.map((r) => ({ ...r })));
          report.failed += rows.length;
        }
        break;
      }
    }

    await purgeSynced();

    // Drain the photo queue after the event drain so every uploaded event
    // has a row in attendance_events by the time we try to attach a photo.
    // This eliminates the 404 race: drainPhotoQueue skips any photo whose
    // outbox row is not yet 'synced', so it will be retried next cycle.
    try {
      report.photos = await drainPhotoQueue();
    } catch (photoErr) {
      console.error('[PhotoQueue] drain error', photoErr);
      // Photo drain failure must never abort the event drain report.
    }

    return report;
  } finally {
    draining = false;
  }
}
