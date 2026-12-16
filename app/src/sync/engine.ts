import { api } from '../api/client';
import type { AttendanceEventIn } from '../api/types';
import {
  applyAcks, dueBatch, markAttemptFailed, markAuthFailed, markUploading,
  purgeSynced, resetStuckUploading,
} from '../db/outbox';

// Fast-network bulk drain: larger chunks and a higher loop bound let a backlog
// from an offline day clear in one drain; failures still respect backoff.
export const CHUNK_SIZE = 100;
// Raised from 50 → 200 (20 000 events) so a week-long offline backlog with a
// large cohort clears in a single drain session rather than over multiple hours.
const MAX_CHUNKS_PER_DRAIN = 200;

export interface DrainReport { uploaded: number; failed: number; quarantined: number }

let draining = false;

// Axios wraps HTTP errors; we detect 401 by status code so auth failures are
// not counted as data failures and valid events are never quarantined.
function isAuthError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const e = err as { response?: { status?: number }; status?: number };
    return (e.response?.status ?? e.status) === 401;
  }
  return false;
}

/**
 * Single-writer outbox drain. The legacy app could run foreground JS,
 * a headless JS task, and background fetch uploads concurrently — this engine
 * is deliberately serialized and idempotent end-to-end.
 */
export async function drainOutbox(source: AttendanceEventIn['source'] = 'app_foreground'): Promise<DrainReport> {
  if (draining) return { uploaded: 0, failed: 0, quarantined: 0 };
  draining = true;
  const report: DrainReport = { uploaded: 0, failed: 0, quarantined: 0 };
  try {
    await resetStuckUploading(2 * 60_000);

    for (let guard = 0; guard < MAX_CHUNKS_PER_DRAIN; guard++) {
      const rows = await dueBatch(CHUNK_SIZE);
      if (rows.length === 0) break;
      await markUploading(rows.map((r) => r.event_id));

      // The transport payload keeps its original source per event, but retries
      // triggered by the scheduler are annotated accordingly.
      const events: AttendanceEventIn[] = rows.map((r) => {
        const parsed = JSON.parse(r.payload) as AttendanceEventIn;
        return { ...parsed, attempt: r.attempts + 1, source: parsed.source ?? source };
      });

      try {
        const res = await api.attendanceBatch(events);
        await applyAcks(res.results);
        report.uploaded += res.results.filter((r) => r.outcome !== 'rejected').length;
        report.quarantined += res.results.filter((r) => r.outcome === 'rejected').length;
      } catch (err) {
        if (isAuthError(err)) {
          // Auth failure: the events themselves are valid — reset them without
          // incrementing attempt count so they are never quarantined due to a
          // token expiry. The interceptor will have attempted a refresh; if that
          // also failed the user is effectively logged out and no more drains run.
          await markAuthFailed(rows);
        } else {
          // Network or server error: apply normal exponential backoff.
          await markAttemptFailed(rows.map((r) => ({ ...r })));
          report.failed += rows.length;
        }
        break; // respect backoff instead of hammering
      }
    }

    await purgeSynced();
    return report;
  } finally {
    draining = false;
  }
}
