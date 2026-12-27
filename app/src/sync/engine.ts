import { api } from '../api/client';
import { session } from '../auth/session';
import type { AttendanceEventIn } from '../api/types';
import {
  applyAcks, dueBatch, markAttemptFailed, markAuthFailed, markUploading,
  purgeSynced, resetStuckUploading,
} from '../db/outbox';

// Fast-network bulk drain: 100 events per chunk, up to 200 chunks (20 000 events).
export const CHUNK_SIZE = 100;
const MAX_CHUNKS_PER_DRAIN = 200;

export interface DrainReport {
  uploaded: number;
  failed: number;
  quarantined: number;
  authError: boolean;
  rejectedBatchIds: string[];   // batch IDs whose events were rejected — triggers JWT rotation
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
  if (draining) return { uploaded: 0, failed: 0, quarantined: 0, authError: false, rejectedBatchIds: [] };
  draining = true;

  const report: DrainReport = { uploaded: 0, failed: 0, quarantined: 0, authError: false, rejectedBatchIds: [] };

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
        await applyAcks(res.results);

        const accepted  = res.results.filter((r) => r.outcome !== 'rejected');
        const rejected  = res.results.filter((r) => r.outcome === 'rejected');

        report.uploaded   += accepted.length;
        report.quarantined += rejected.length;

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
    return report;
  } finally {
    draining = false;
  }
}
