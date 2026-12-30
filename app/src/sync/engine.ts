import { api } from '../api/client';
import { session } from '../auth/session';
import type { AttendanceEventIn } from '../api/types';
import {
  applyAcks, dueBatch, markAttemptFailed, markAuthFailed, markUploading,
  purgeSynced, resetStuckUploading, upsertAttendanceCache,
  dueSessionEndRows, markSessionEndUploading, markSessionEndSynced, markSessionEndFailed,
  markSessionEndTransientRetry,
  dueSessionStartRows, markSessionStartUploading, markSessionStartSynced, markSessionStartFailed,
  markSessionStartTransientRetry, resetStuckSessionStartUploading, resetStuckSessionEndUploading,
  isTransientSyncError, isAuthSyncError,
} from '../db/outbox';
import { drainPhotoQueue, type PhotoDrainReport } from '../db/photoQueue';
import { istDayKey, utcNowIso } from '../lib/time';
import {
  captureQuarantinedMark, captureSessionStartFailed, captureSessionEndFailed,
} from './sentryEngine';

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
  rejectedBatchIds: string[];
  photos: PhotoDrainReport;
  sessionEndsUploaded: number;
  sessionStartsUploaded: number;
}

let draining = false;
let lastCacheRefresh = 0; // epoch ms — throttle to once per 60s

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
  if (draining) return { uploaded: 0, failed: 0, quarantined: 0, authError: false, rejectedBatchIds: [], photos: { uploaded: 0, skipped: 0, failed: 0 }, sessionEndsUploaded: 0, sessionStartsUploaded: 0 };
  draining = true;

  const report: DrainReport = { uploaded: 0, failed: 0, quarantined: 0, authError: false, rejectedBatchIds: [], photos: { uploaded: 0, skipped: 0, failed: 0 }, sessionEndsUploaded: 0, sessionStartsUploaded: 0 };

  try {
    await resetStuckUploading(2 * 60_000);
    await resetStuckSessionStartUploading(2 * 60_000);
    await resetStuckSessionEndUploading();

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

        // Log each rejection with its reason so it appears in Metro / logcat.
        // Capture to Sentry only on the final attempt (attempt >= 10 means
        // the outbox will quarantine the row after applyAcks) so retries
        // don't flood the error stream.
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
          // Report to Sentry only on what will become a quarantine (attempt ≥ 9,
          // the outbox quarantines at 10). No student IDs — just reason + batchId.
          if ((payload?.attempt ?? 0) >= 9 && rej.reason) {
            captureQuarantinedMark(rej.reason, payload?.batchId ?? null);
          }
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

    // Drain session-end outbox BEFORE photo queue — the session-end gate on
    // the server must be in place before photos are attached, and before
    // next session's events are uploaded from another device.
    try {
      report.sessionEndsUploaded = await drainSessionEndOutbox();
    } catch (err) {
      console.error('[SessionEndOutbox] drain error', err);
    }

    // Drain the photo queue after the event drain so every uploaded event
    // has a row in attendance_events by the time we try to attach a photo.
    try {
      report.photos = await drainPhotoQueue();
    } catch (photoErr) {
      console.error('[PhotoQueue] drain error', photoErr);
    }

    // Drain session-start outbox last — starts are informational for % calculation
    // and don't gate any other server-side logic.
    try {
      report.sessionStartsUploaded = await drainSessionStartOutbox();
    } catch (err) {
      console.error('[SessionStartOutbox] drain error', err);
    }

    // Refresh the attendance cache from the server for today so the Today view
    // stays correct even after outbox rows are purged (7-day window).
    // Throttled to once per 60 seconds and only when events were uploaded
    // (or on the first drain after login) to avoid hammering the API.
    const shouldRefreshCache = report.uploaded > 0 || Date.now() - lastCacheRefresh > 60_000;
    if (shouldRefreshCache) {
      try {
        await refreshTodayCache();
        lastCacheRefresh = Date.now();
      } catch (cacheErr) {
        console.error('[Cache] today cache refresh error', cacheErr);
      }
    }

    return report;
  } finally {
    draining = false;
  }
}

/**
 * Fetch today's attendance from the server for all assigned batches and
 * upsert into the local attendance_cache table. Called after every drain
 * and on app foreground so the Today view stays correct after outbox purge.
 * Never throws — failures are logged and ignored.
 */
export async function refreshTodayCache(): Promise<void> {
  const { session: authSession } = await import('../auth/session');
  const user = authSession.snapshot.user;
  if (!user) return;

  const { loadCached } = await import('./reference');
  const { istDayKey: dayKey, utcNowIso: nowIso } = await import('../lib/time');
  const today = dayKey(nowIso());

  const cached = await loadCached();
  const assignedIds = user.assignedBatchIds;
  const batches = assignedIds == null
    ? cached.batches
    : cached.batches.filter((b) => assignedIds.includes(b.id));

  for (const batch of batches) {
    try {
      const rows = await api.days(batch.id, today, today);
      await upsertAttendanceCache(rows.map((r) => ({
        memberId: r.memberId,
        localDay: today,
        firstInUtc: r.firstIn ?? null,
        lastOutUtc: r.lastOut ?? null,
        clientFirstIn: r.clientFirstIn ?? null,
        status: r.attendanceStatus,
        updatedAt: nowIso(),
      })));
    } catch { /* per-batch failure — skip */ }
  }
}

// ─── Session outbox drain helpers ─────────────────────────────────────────────

/**
 * Drain the session-end outbox.
 * Sends POST /v1/attendance/sessions/end for each queued row.
 * Idempotent on the server — safe to retry.
 * Returns the number of rows successfully uploaded.
 */
async function drainSessionEndOutbox(): Promise<number> {
  const rows = await dueSessionEndRows();
  let uploaded = 0;
  for (const row of rows) {
    await markSessionEndUploading(row.batch_id, row.ist_day);
    try {
      // row.ended_at_iso is the device clock when the trainer tapped End Session.
      await api.endSession(row.batch_id, row.ist_day, row.ended_at_iso);
      await markSessionEndSynced(row.batch_id, row.ist_day);
      uploaded++;
    } catch (err) {
      logSyncError(`session-end upload (${row.batch_id} ${row.ist_day})`, err);
      if (isAuthSyncError(err)) {
        // 401/403 must never push a queued End Session toward quarantine.
        // Attempt a silent token refresh now; whichever way it goes the row
        // stays retryable on the short cadence with attempts unchanged.
        try { await session.rotateRefreshToken(); } catch { /* login-wait path */ }
        await markSessionEndTransientRetry(row);
      }
      else if (isTransientSyncError(err)) await markSessionEndTransientRetry(row);
      else {
        await markSessionEndFailed(row);
        if ((row.attempts + 1) >= 9) captureSessionEndFailed(row.batch_id, row.ist_day);
      }
    }
  }
  return uploaded;
}

/**
 * Drain the session-start outbox.
 * Sends POST /v1/attendance/sessions/start for each queued row.
 * Idempotent on the server — safe to retry.
 * Network/5xx failures never count toward quarantine (same rule as ends).
 * Returns the number of rows successfully uploaded.
 */
async function drainSessionStartOutbox(): Promise<number> {
  const rows = await dueSessionStartRows();
  let uploaded = 0;
  for (const row of rows) {
    await markSessionStartUploading(row.batch_id, row.ist_day);
    try {
      await api.startSession(row.batch_id, row.ist_day, row.client_started_at);
      await markSessionStartSynced(row.batch_id, row.ist_day);
      uploaded++;
    } catch (err) {
      logSyncError(`session-start upload (${row.batch_id} ${row.ist_day})`, err);
      if (isAuthSyncError(err)) {
        // Same rule as ends: auth failures refresh-and-wait, never quarantine.
        try { await session.rotateRefreshToken(); } catch { /* login-wait path */ }
        await markSessionStartTransientRetry(row);
      }
      else if (isTransientSyncError(err)) await markSessionStartTransientRetry(row);
      else {
        await markSessionStartFailed(row);
        // Report to Sentry if this will become a quarantine.
        if ((row.attempts + 1) >= 9) captureSessionStartFailed(row.batch_id, row.ist_day);
      }
    }
  }
  return uploaded;
}
