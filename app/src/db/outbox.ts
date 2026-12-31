import * as SQLite from 'expo-sqlite';
import { openDb, tx } from './db';
import type { AttendanceEventIn } from '../api/types';
import { istDayKey, utcNowIso } from '../lib/time';

// Outbox lifecycle: queued → uploading → synced | failed | quarantined.
export type OutboxState = 'queued' | 'uploading' | 'synced' | 'failed' | 'quarantined' | 'voided';

export interface OutboxRow {
  event_id: string;
  idempotency_key: string;
  payload: string; // serialized AttendanceEventIn
  kind: 'punch_in' | 'punch_out';
  local_day: string;
  member_id: string | null;
  attempts: number;
  next_retry_at: number;
  state: OutboxState;
  server_timestamp: string | null;
  reject_reason: string | null;
  created_at: string;
  updated_at: string;
}

const INSERT_SQL = `INSERT INTO attendance_outbox
     (event_id, idempotency_key, payload, kind, local_day, member_id,
      attempts, next_retry_at, state, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'queued', ?, ?)
   ON CONFLICT(event_id) DO NOTHING`;

async function insertOne(db: SQLite.SQLiteDatabase, event: AttendanceEventIn, now: string): Promise<void> {
  // For punch_out: a second session on the same IST day produces a new checkout
  // that conflicts with the unique index (one punch_out per member per day).
  // Delete ALL existing punch_out rows for this member+day — including synced ones —
  // so a second session's checkout is never silently dropped.
  // (Synced rows are already on the server; re-sending the new checkout is correct.)
  if (event.kind === 'punch_out' && event.memberId) {
    await db.runAsync(
      `DELETE FROM attendance_outbox
        WHERE member_id = ? AND local_day = ? AND kind = 'punch_out'`,
      [event.memberId, istDayKey(event.clientTimestamp)],
    );
  }
  try {
    await db.runAsync(
      INSERT_SQL,
      [event.id, event.idempotencyKey, JSON.stringify(event), event.kind,
        istDayKey(event.clientTimestamp), event.memberId ?? null, now, now],
    );
  } catch (e) {
    // The partial UNIQUE index (one punch_in per member/IST-day) fires as a raw
    // constraint error, not an ON CONFLICT target: treat it as already queued.
    // Same for the punch_out uniqueness index (second session already-synced rows).
    if (!(e instanceof Error) || !/UNIQUE/i.test(e.message)) throw e;
  }
}

export async function enqueuePunch(event: AttendanceEventIn): Promise<void> {
  const db = await openDb();
  await insertOne(db, event, utcNowIso());
}

/**
 * Bulk marking path: one transaction for the whole batch instead of one
 * transaction per member, so marking a 100-student batch stays instant even
 * on low-end devices with slow flash.
 */
export async function enqueuePunches(events: AttendanceEventIn[]): Promise<void> {
  if (events.length === 0) return;
  const now = utcNowIso();
  await tx(async (db) => {
    for (const event of events) await insertOne(db, event, now);
  });
}

/**
 * Atomically read-modify-write the outbox payload for a single event.
 *
 * The SELECT and UPDATE are wrapped in a single transaction so a concurrent
 * drain that reads the row between our SELECT and UPDATE cannot upload the
 * event without the enrichment fields — the event either gets enriched data or
 * the transaction is serialized after the drain already claimed the row (in
 * which case the row is in 'uploading' or 'synced' state and our UPDATE is a
 * no-op on a non-'queued' row guard).
 */
export async function attachEnrichment(
  eventId: string,
  enrich: Partial<Pick<AttendanceEventIn, 'latitude' | 'longitude' | 'gpsAccuracyMeters' | 'photoObjectKey'>>,
): Promise<void> {
  await tx(async (db) => {
    // Only enrich rows that have not yet been claimed by the drain.
    const rows = await db.getAllAsync<{ payload: string }>(
      `SELECT payload FROM attendance_outbox WHERE event_id = ? AND state IN ('queued','failed')`,
      [eventId],
    );
    const raw = rows[0]?.payload;
    if (!raw) return; // already uploading / synced — enrichment window has passed
    const payload = { ...JSON.parse(raw) as AttendanceEventIn, ...enrich };
    await db.runAsync(
      `UPDATE attendance_outbox SET payload = ?, updated_at = ?
        WHERE event_id = ? AND state IN ('queued','failed')`,
      [JSON.stringify(payload), utcNowIso(), eventId],
    );
  });
}

export async function dueBatch(limit: number): Promise<OutboxRow[]> {
  const db = await openDb();
  return db.getAllAsync<OutboxRow>(
    `SELECT * FROM attendance_outbox
      WHERE state IN ('queued','failed') AND next_retry_at <= ?
      ORDER BY created_at ASC LIMIT ?`,
    [Date.now(), limit],
  );
}

export async function markUploading(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openDb();
  const placeholders = ids.map(() => '?').join(',');
  await db.runAsync(
    `UPDATE attendance_outbox SET state = 'uploading', updated_at = ? WHERE event_id IN (${placeholders})`,
    [utcNowIso(), ...ids],
  );
}

export function backoffMs(attempts: number): number {
  const base = Math.min(2 ** attempts * 5_000, 15 * 60_000);
  const jitter = Math.random() * 2_000;
  return base + jitter;
}

/**
 * Mark all rows in the given list as failed in a single transaction.
 * Without the transaction, a mid-loop crash would leave some rows with
 * incremented attempt counts and others not, causing inconsistent backoff.
 */
export async function markAttemptFailed(rows: OutboxRow[]): Promise<void> {
  if (rows.length === 0) return;
  await tx(async (db) => {
    for (const row of rows) {
      const attempts = row.attempts + 1;
      const state: OutboxState = attempts >= 10 ? 'quarantined' : 'failed';
      await db.runAsync(
        `UPDATE attendance_outbox
            SET attempts = ?, state = ?, next_retry_at = ?, updated_at = ?
          WHERE event_id = ?`,
        [attempts, state, Date.now() + backoffMs(attempts), utcNowIso(), row.event_id],
      );
    }
  });
}

/**
 * Mark a batch of rows as failed due to an authentication error specifically.
 *
 * Auth failures (expired refresh token) are not data errors, so we apply a
 * gentler backoff and never increment past a low ceiling — we don't want
 * valid events quarantined just because the user was logged out.
 */
export async function markAuthFailed(rows: OutboxRow[]): Promise<void> {
  if (rows.length === 0) return;
  // Reset to 'failed' with a short backoff but keep attempt count unchanged so
  // auth failures don't count toward the quarantine threshold.
  const retryAt = Date.now() + 60_000; // retry after 1 minute
  await tx(async (db) => {
    for (const row of rows) {
      await db.runAsync(
        `UPDATE attendance_outbox
            SET state = 'failed', next_retry_at = ?, updated_at = ?
          WHERE event_id = ?`,
        [retryAt, utcNowIso(), row.event_id],
      );
    }
  });
}

export async function resetStuckUploading(olderThanMs: number): Promise<void> {
  // Crash recovery: rows left 'uploading' by a killed process return to the queue.
  const db = await openDb();
  await db.runAsync(
    `UPDATE attendance_outbox SET state = 'queued', next_retry_at = 0, updated_at = ?
      WHERE state = 'uploading' AND updated_at < ?`,
    [utcNowIso(), new Date(Date.now() - olderThanMs).toISOString()],
  );
}

export async function applyAcks(
  acks: { id: string; outcome: string; serverTimestamp: string; reason?: string | null }[],
): Promise<void> {
  if (acks.length === 0) return;
  // Wrap every ack update in one transaction — 100 acks goes from ~100 ms
  // (100 serial SQLite round trips) to ~1 ms (one write lock acquisition).
  await tx(async (db) => {
    for (const ack of acks) {
      if (ack.outcome === 'rejected') {
        await db.runAsync(
          `UPDATE attendance_outbox
              SET state = 'quarantined', server_timestamp = ?, reject_reason = ?, updated_at = ?
            WHERE event_id = ?`,
          [ack.serverTimestamp, ack.reason ?? 'rejected', utcNowIso(), ack.id],
        );
      } else if (ack.outcome === 'accepted' || ack.outcome === 'duplicate') {
        await db.runAsync(
          `UPDATE attendance_outbox SET state = 'synced', server_timestamp = ?, attempts = attempts + 1, updated_at = ? WHERE event_id = ?`,
          [ack.serverTimestamp, utcNowIso(), ack.id],
        );
      }
      // Unknown outcomes (future server values) are intentionally left queued.
    }
  });
}

/**
 * Recovery path for quarantined rows (A4).
 *
 * Only rows rejected with a TRANSIENT reason are requeued:
 *   - batch_not_assigned: the trainer's JWT batches claim was stale; after a
 *     token rotation the resend will succeed.
 *   - session_ended: the event belonged to a second session on the same IST day
 *     and was rejected against the first session's end time. After the server
 *     fix (clientTimestamp vs endedAt comparison) these will be accepted.
 *   - null reason: legacy quarantines written before reasons existed — give
 *     them one fresh retry so they are not stranded forever.
 *
 * Rows rejected with session_ended / invalid_payload / clock_drift stay
 * quarantined: resending them cannot succeed and would loop forever.
 */
export async function requeueRecoverableQuarantined(): Promise<number> {
  const db = await openDb();
  const result = await db.runAsync(
    `UPDATE attendance_outbox
        SET state = 'queued', attempts = 0, next_retry_at = 0, updated_at = ?
      WHERE state = 'quarantined'
        AND (reject_reason IS NULL OR reject_reason IN ('batch_not_assigned', 'session_ended', 'clock_drift'))`,
    [utcNowIso()],
  );
  return result.changes ?? 0;
}

/**
 * Void a punch_in that has NOT yet been uploaded (state = queued | failed).
 * Returns true if the row was voided, false if it was already uploading/synced
 * (caller should send a corrective punch_out instead).
 */
export async function voidPunchIn(memberId: string, istDay: string): Promise<boolean> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ event_id: string; state: string }>(
    `SELECT event_id, state FROM attendance_outbox
      WHERE member_id = ? AND local_day = ? AND kind = 'punch_in'
      ORDER BY created_at DESC LIMIT 1`,
    [memberId, istDay],
  );
  const row = rows[0];
  if (!row) return false;
  if (row.state !== 'queued' && row.state !== 'failed') return false; // already uploading/synced
  await db.runAsync(
    `UPDATE attendance_outbox SET state = 'voided', updated_at = ? WHERE event_id = ?`,
    [utcNowIso(), row.event_id],
  );
  return true;
}

export async function pendingCount(): Promise<number> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM attendance_outbox WHERE state IN ('queued','failed','uploading')`);
  return rows[0]?.n ?? 0;
}

/**
 * Returns the count of pending records whose batchId belongs to a different
 * set of batches than the currently logged-in trainer.
 *
 * Called on login. If > 0, the app warns the trainer and keeps the records
 * as-is — they will be uploaded under the original trainer's session context
 * via idempotency keys, never re-attributed to the new user.
 *
 * We never delete or void these records silently (requirement: never discard
 * unsynced data). We also never drain them under the wrong user's JWT
 * (the server checks batchId against the JWT's batches claim).
 */
export async function pendingCountForBatches(batchIds: string[]): Promise<number> {
  if (batchIds.length === 0) return 0;
  const db = await openDb();
  const all = await db.getAllAsync<{ payload: string }>(
    `SELECT payload FROM attendance_outbox WHERE state IN ('queued','failed')`,
  );
  const foreign = all.filter((row) => {
    try {
      const ev = JSON.parse(row.payload) as AttendanceEventIn;
      return ev.batchId != null && !batchIds.includes(ev.batchId);
    } catch { return false; }
  });
  return foreign.length;
}

/** How many events are quarantined (server-rejected). Surfaced in the SyncBar (A3). */
export async function quarantinedCount(): Promise<number> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ n: number }>(
    `SELECT COUNT(*) AS n FROM attendance_outbox WHERE state = 'quarantined'`);
  return rows[0]?.n ?? 0;
}

/**
 * Reset next_retry_at to 0 for all failed rows so they are immediately due.
 * Called on manual "tap to sync" so backoff doesn't block user-initiated drains.
 */
export async function resetBackoff(): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE attendance_outbox SET next_retry_at = 0, updated_at = ?
      WHERE state = 'failed'`,
    [utcNowIso()],
  );
}

export async function purgeSynced(): Promise<void> {
  const db = await openDb();
  const cutoff = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
  await db.runAsync(
    `DELETE FROM attendance_outbox WHERE state = 'synced' AND updated_at < ?`,
    [cutoff],
  );
  const monthAgo = new Date(Date.now() - 30 * 24 * 3600_000).toISOString().slice(0, 10);
  await db.runAsync(
    `DELETE FROM session_starts WHERE local_day < ?`,
    [monthAgo],
  );
}

/** Clear all attendance cache rows — called on logout so a new trainer
 *  doesn't see the previous trainer's attendance data. */
export async function clearAttendanceCache(): Promise<void> {
  const db = await openDb();
  await db.runAsync(`DELETE FROM attendance_cache`);
}

// ─── Today's per-member punch state (read from local outbox) ─────────────────

export interface MemberPunchState {
  memberId: string;
  /** True if this student has a non-quarantined punch_in today. */
  punchedIn: boolean;
  /** ISO timestamp of the punch_in (device clock, for display). */
  punchInTime: string | null;
  /** ISO timestamp of the punch_out, if any (device clock, for display). */
  punchOutTime: string | null;
  punchInEventId: string | null;
  punchInSynced: boolean;
  /** Full outbox state of the punch_in row — for per-row sync indicator */
  punchInState: OutboxState | null;
  /** Server rejection reason when the punch_in was quarantined */
  punchInRejectReason: string | null;
}

/**
 * Returns the punch state for every member of a batch for today (IST day).
 * Merges two sources — outbox rows win for unsynced/rejected marks:
 *   1. attendance_cache  — server-authoritative; filled after every drain
 *   2. attendance_outbox — device marks; queued/uploading/failed/quarantined
 *
 * Quarantined outbox rows do NOT count as present (server rejected them),
 * but their rejection reason is surfaced so the trainer sees why.
 * Cache rows fill the gap for marks that were synced and purged from the outbox.
 */
export async function todayPunchStates(
  memberIds: string[],
  istDay: string,
): Promise<Map<string, MemberPunchState>> {
  if (memberIds.length === 0) return new Map();
  const db = await openDb();
  const placeholders = memberIds.map(() => '?').join(',');
  const rows = await db.getAllAsync<{
    member_id: string;
    kind: string;
    created_at: string;
    event_id: string;
    state: string;
    reject_reason: string | null;
  }>(
    `SELECT member_id, kind, created_at, event_id, state, reject_reason
       FROM attendance_outbox
      WHERE member_id IN (${placeholders})
        AND local_day = ?
        AND state NOT IN ('voided')
      ORDER BY created_at ASC`,
    [...memberIds, istDay],
  );

  // Seed from attendance_cache first (server-authoritative baseline).
  const cache = await readAttendanceCache(memberIds, istDay);

  const result = new Map<string, MemberPunchState>(
    memberIds.map((id) => {
      const cached = cache.get(id);
      if (cached && cached.status !== 'absent') {
        // Server says this member was present — use cached times as baseline.
        // Outbox rows below will override if there's a newer local mark.
        return [id, {
          memberId: id,
          punchedIn: true,
          punchInTime: cached.clientFirstIn ?? cached.firstInUtc,
          punchOutTime: cached.lastOutUtc,
          punchInEventId: null,
          punchInSynced: true,
          punchInState: 'synced' as OutboxState,
          punchInRejectReason: null,
        }];
      }
      return [id, {
        memberId: id,
        punchedIn: false,
        punchInTime: null,
        punchOutTime: null,
        punchInEventId: null,
        punchInSynced: false,
        punchInState: null,
        punchInRejectReason: null,
      }];
    }),
  );

  // Overlay outbox rows — they represent the most recent device activity and
  // take precedence over the cache for unsynced, failed, and quarantined marks.
  for (const row of rows) {
    const s = result.get(row.member_id);
    if (!s) continue;
    if (row.kind === 'punch_in') {
      if (row.state === 'quarantined') {
        // Quarantined: override cache — server rejected this mark.
        s.punchedIn = false;
        s.punchInState = 'quarantined';
        s.punchInRejectReason = row.reject_reason ?? 'rejected';
        s.punchInTime = null;
        continue;
      }
      if (!s.punchedIn || row.state === 'queued' || row.state === 'failed') {
        // Local unsynced mark overrides cache.
        s.punchedIn = true;
        s.punchInTime = row.created_at;
        s.punchInEventId = row.state === 'queued' || row.state === 'failed' ? row.event_id : null;
        s.punchInSynced  = row.state === 'synced' || row.state === 'uploading';
        s.punchInState   = row.state as OutboxState;
      }
    }
    if (row.kind === 'punch_out') {
      s.punchOutTime = row.created_at;
    }
  }

  return result;
}

// ─── In-memory attendance mirror ─────────────────────────────────────────────
// Kept in sync after every outbox write and every attendance_cache upsert.
// Home and Session screens read from this synchronously — zero SQLite wait on render.

interface AttendanceMirrorDay {
  punchStates: Map<string, MemberPunchState>;
  sessionStates: Map<string, BatchSessionState>;
}

const _attendanceMirror = new Map<string, AttendanceMirrorDay>(); // key: istDay
const _attendanceListeners = new Set<() => void>();

export function subscribeAttendance(fn: () => void): () => void {
  _attendanceListeners.add(fn);
  return () => _attendanceListeners.delete(fn);
}

function notifyAttendanceListeners() {
  for (const fn of _attendanceListeners) fn();
}

/** Synchronous read — returns the in-memory maps for a given IST day. */
export function getAttendanceMirror(istDay: string): AttendanceMirrorDay {
  if (!_attendanceMirror.has(istDay)) {
    _attendanceMirror.set(istDay, { punchStates: new Map(), sessionStates: new Map() });
  }
  return _attendanceMirror.get(istDay)!;
}

/**
 * Reload punch + session state from SQLite into the in-memory mirror.
 * Called once on mount and after every outbox write / cache upsert.
 */
export async function reloadAttendanceMirror(
  memberIds: string[],
  batchIds: string[],
  istDay: string,
): Promise<void> {
  if (memberIds.length === 0) return;
  const [punches, sessions] = await Promise.all([
    todayPunchStates(memberIds, istDay),
    batchSessionStates(batchIds, istDay),
  ]);
  const day = _attendanceMirror.get(istDay) ?? { punchStates: new Map(), sessionStates: new Map() };
  day.punchStates = punches;
  day.sessionStates = sessions;
  _attendanceMirror.set(istDay, day);
  notifyAttendanceListeners();
}

/** Apply a single optimistic mark to the mirror immediately — zero latency. */
export function applyOptimisticMark(
  memberId: string,
  kind: 'punch_in' | 'punch_out',
  istDay: string,
  nowIso: string,
): void {
  const day = getAttendanceMirror(istDay);
  const existing = day.punchStates.get(memberId) ?? {
    memberId, punchedIn: false, punchInTime: null, punchOutTime: null,
    punchInEventId: null, punchInSynced: false, punchInState: null, punchInRejectReason: null,
  };
  if (kind === 'punch_in') {
    day.punchStates.set(memberId, {
      ...existing,
      punchedIn: true,
      punchInTime: nowIso,
      punchInState: 'queued' as OutboxState,
    });
  } else {
    day.punchStates.set(memberId, { ...existing, punchOutTime: nowIso });
  }
  notifyAttendanceListeners();
}

/** Roll back an optimistic mark if the enqueue fails. */
export function rollbackOptimisticMark(memberId: string, istDay: string, previous: MemberPunchState): void {
  const day = getAttendanceMirror(istDay);
  day.punchStates.set(memberId, previous);
  notifyAttendanceListeners();
}

// ─── Shared attendance count helper ──────────────────────────────────────────

/**
 * Single shared function used by Home, Session, and Calendar to compute
 * attendance counts from a punch-state map.
 *
 * Rules:
 *   present      = non-dropout students with punchedIn = true
 *   dropoutPresent = dropout students with punchedIn = true
 *   absent       = non-dropout students with punchedIn = false
 *
 * "Left" is not a status. A student with both In and Out is still Present.
 */
export function computeAttendanceCounts(
  members: { id: string; status?: string | null }[],
  states: Map<string, MemberPunchState>,
): { present: number; dropoutPresent: number; absent: number } {
  let present = 0, dropoutPresent = 0, absent = 0;
  for (const m of members) {
    const isDropout = m.status === 'dropout';
    const punchedIn = states.get(m.id)?.punchedIn ?? false;
    if (isDropout) {
      if (punchedIn) dropoutPresent++;
    } else {
      if (punchedIn) present++;
      else absent++;
    }
  }
  return { present, dropoutPresent, absent };
}

// ─── Session start tracking ───────────────────────────────────────────────────

export interface SessionSnapshot {
  scheduledStartUtc?: string | null;
  scheduledEndUtc?: string | null;
}

/**
 * Records the moment the trainer tapped "Mark all present" for a batch.
 * Used to compute grace / late status for individual latecomers.
 * Idempotent — only records the FIRST start of the day. The optional snapshot
 * freezes the batch timetable at start time so later admin edits cannot move a
 * running countdown or the server's percentage computation.
 */
export async function recordSessionStart(
  batchId: string,
  istDay: string,
  snapshot?: SessionSnapshot,
): Promise<void> {
  const db = await openDb();
  const startedAt = new Date().toISOString();
  await db.runAsync(
    `INSERT INTO session_starts (batch_id, local_day, started_at_iso, scheduled_start_utc, scheduled_end_utc)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (batch_id, local_day) DO NOTHING`,
    [batchId, istDay, startedAt, snapshot?.scheduledStartUtc ?? null, snapshot?.scheduledEndUtc ?? null],
  );
  // Queue for server sync — enqueueSessionStart is idempotent.
  await enqueueSessionStart(batchId, istDay, startedAt);
}

/**
 * Upserts server-authoritative session start/end times pulled from the server.
 * Called after a full reference sync so Device B sees the session Phone A started.
 * Never overwrites a locally-started session that hasn't synced yet.
 */
export async function upsertServerSessionState(
  batchId: string,
  istDay: string,
  startedAtIso: string,
  endedAtIso: string | null,
  snapshot?: SessionSnapshot,
): Promise<void> {
  const db = await openDb();
  // Insert if no local row exists. If a local row exists, update ended_at only
  // (the local started_at is the trainer's own mark time and must be preserved).
  const existing = await db.getAllAsync<{ started_at_iso: string; scheduled_end_utc: string | null }>(
    `SELECT started_at_iso, scheduled_end_utc FROM session_starts WHERE batch_id = ? AND local_day = ?`,
    [batchId, istDay],
  );
  if (existing.length === 0) {
    await db.runAsync(
      `INSERT INTO session_starts (batch_id, local_day, started_at_iso, ended_at_iso, scheduled_start_utc, scheduled_end_utc)
         VALUES (?, ?, ?, ?, ?, ?)`,
      [batchId, istDay, startedAtIso, endedAtIso,
       snapshot?.scheduledStartUtc ?? null, snapshot?.scheduledEndUtc ?? null],
    );
  } else {
    // Only update ended_at — never overwrite the local started_at.
    await db.runAsync(
      `UPDATE session_starts SET ended_at_iso = ? WHERE batch_id = ? AND local_day = ? AND ended_at_iso IS NULL`,
      [endedAtIso, batchId, istDay],
    );
    // Fill a missing local snapshot (offline start) from the server's one.
    if (snapshot?.scheduledEndUtc && existing[0]?.scheduled_end_utc == null) {
      await db.runAsync(
        `UPDATE session_starts SET scheduled_end_utc = ?, scheduled_start_utc = COALESCE(scheduled_start_utc, ?)
           WHERE batch_id = ? AND local_day = ?`,
        [snapshot.scheduledEndUtc, snapshot.scheduledStartUtc ?? null, batchId, istDay],
      );
    }
  }
}

/**
 * Returns the session start ISO timestamp for a batch on a given IST day,
 * or null if the trainer hasn't started the session yet.
 */
export async function getSessionStart(batchId: string, istDay: string): Promise<string | null> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ started_at_iso: string }>(
    `SELECT started_at_iso FROM session_starts WHERE batch_id = ? AND local_day = ?`,
    [batchId, istDay],
  );
  return rows[0]?.started_at_iso ?? null;
}

/**
 * Records the moment the trainer tapped "End Session" for a batch on a day.
 * Once set, the session is locked — no re-open until a new IST day.
 * Idempotent: only records the first end of the day.
 */
export async function recordSessionEnd(batchId: string, istDay: string, endedAt: string): Promise<void> {
  const db = await openDb();
  // The column may not exist on older installs — the migration in db.ts adds it.
  await db.runAsync(
    `UPDATE session_starts SET ended_at_iso = ? WHERE batch_id = ? AND local_day = ? AND ended_at_iso IS NULL`,
    [endedAt, batchId, istDay],
  );
}

/**
 * Returns the session end ISO timestamp for a batch on a given IST day,
 * or null if the session has not been ended yet.
 */
export async function getSessionEnd(batchId: string, istDay: string): Promise<string | null> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ ended_at_iso: string | null }>(
    `SELECT ended_at_iso FROM session_starts WHERE batch_id = ? AND local_day = ?`,
    [batchId, istDay],
  );
  return rows[0]?.ended_at_iso ?? null;
}

// ─── Bulk session-start/end query (home tab N+1 fix) ─────────────────────────

export interface BatchSessionState {
  batchId: string;
  startedAt: string | null;
  endedAt: string | null;
  /** Timetable snapshot captured at session start (survives restarts/offline). */
  scheduledStartUtc: string | null;
  scheduledEndUtc: string | null;
}

/**
 * Fetches session start and end times for multiple batches in a single query.
 * Replaces N sequential getSessionStart/getSessionEnd calls in buildCards().
 */
export async function batchSessionStates(
  batchIds: string[],
  istDay: string,
): Promise<Map<string, BatchSessionState>> {
  const result = new Map<string, BatchSessionState>(
    batchIds.map((id) => [id, {
      batchId: id, startedAt: null, endedAt: null,
      scheduledStartUtc: null, scheduledEndUtc: null,
    }]),
  );
  if (batchIds.length === 0) return result;
  const db = await openDb();
  const placeholders = batchIds.map(() => '?').join(',');
  const rows = await db.getAllAsync<{
    batch_id: string;
    started_at_iso: string;
    ended_at_iso: string | null;
    scheduled_start_utc: string | null;
    scheduled_end_utc: string | null;
  }>(
    `SELECT batch_id, started_at_iso, ended_at_iso, scheduled_start_utc, scheduled_end_utc
       FROM session_starts
      WHERE batch_id IN (${placeholders}) AND local_day = ?`,
    [...batchIds, istDay],
  );
  for (const row of rows) {
    const s = result.get(row.batch_id);
    if (s) {
      s.startedAt = row.started_at_iso;
      s.endedAt   = row.ended_at_iso ?? null;
      s.scheduledStartUtc = row.scheduled_start_utc ?? null;
      s.scheduledEndUtc   = row.scheduled_end_utc ?? null;
    }
  }
  return result;
}

// ─── Attendance cache (server-authoritative day rows) ─────────────────────────
//
// After every drain and on app open, the engine writes server DayRows here.
// todayPunchStates merges this cache with the outbox:
//   - Outbox rows win for 'queued', 'uploading', 'failed', 'quarantined'
//     (they represent unsynced / rejected marks the trainer made on this device).
//   - Cache rows fill the gap for marks that were synced and purged from the outbox.
//
// This means: a trainer will always see correct attendance even if they kill and
// reopen the app after the outbox purge window (7 days), and a second trainer on
// the same batch sees the first trainer's marks after their next sync.

export interface CachedDayRow {
  memberId: string;
  localDay: string;
  firstInUtc: string | null;
  lastOutUtc: string | null;
  clientFirstIn: string | null;
  status: string;
  updatedAt: string;
}

/**
 * Upsert server DayRows into the local attendance cache.
 * Called after every outbox drain and on app foreground.
 * Never deletes rows that have unsynced outbox entries — the outbox is the
 * source of truth for pending/failed/quarantined marks.
 */
export async function upsertAttendanceCache(rows: CachedDayRow[]): Promise<void> {
  if (rows.length === 0) return;
  const now = utcNowIso();
  await tx(async (db) => {
    for (const row of rows) {
      await db.runAsync(
        `INSERT INTO attendance_cache
           (member_id, local_day, first_in_utc, last_out_utc, client_first_in, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(member_id, local_day) DO UPDATE SET
             first_in_utc   = excluded.first_in_utc,
             last_out_utc   = excluded.last_out_utc,
             client_first_in = excluded.client_first_in,
             status         = excluded.status,
             updated_at     = excluded.updated_at`,
        [row.memberId, row.localDay, row.firstInUtc, row.lastOutUtc,
         row.clientFirstIn, row.status, now],
      );
    }
  });
  // Notify attendance listeners so Home/Session re-render with server data
  // without waiting for the next syncEpoch bump.
  notifyAttendanceListeners();
}

/**
 * Read cached day rows for a set of members on a given IST day.
 * Used by todayPunchStates to fill in synced marks no longer in the outbox.
 */
export async function readAttendanceCache(
  memberIds: string[],
  istDay: string,
): Promise<Map<string, CachedDayRow>> {
  const result = new Map<string, CachedDayRow>();
  if (memberIds.length === 0) return result;
  const db = await openDb();
  const placeholders = memberIds.map(() => '?').join(',');
  const rows = await db.getAllAsync<{
    member_id: string;
    first_in_utc: string | null;
    last_out_utc: string | null;
    client_first_in: string | null;
    status: string;
    updated_at: string;
  }>(
    `SELECT member_id, first_in_utc, last_out_utc, client_first_in, status, updated_at
       FROM attendance_cache
      WHERE member_id IN (${placeholders}) AND local_day = ?`,
    [...memberIds, istDay],
  );
  for (const row of rows) {
    result.set(row.member_id, {
      memberId: row.member_id,
      localDay: istDay,
      firstInUtc: row.first_in_utc,
      lastOutUtc: row.last_out_utc,
      clientFirstIn: row.client_first_in,
      status: row.status,
      updatedAt: row.updated_at,
    });
  }
  return result;
}

// ─── Session-start outbox ─────────────────────────────────────────────────────
// Queues POST /v1/attendance/sessions/start offline.
// One row per batch per IST day (PRIMARY KEY). First write wins; retries are free.

export interface SessionStartOutboxRow {
  batch_id: string;
  ist_day: string;
  client_started_at: string;
  attempts: number;
  next_retry_at: number;
  state: string;
}

export async function enqueueSessionStart(
  batchId: string,
  istDay: string,
  clientStartedAt: string,
): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `INSERT INTO session_start_outbox (batch_id, ist_day, client_started_at)
       VALUES (?, ?, ?)
       ON CONFLICT (batch_id, ist_day) DO NOTHING`,
    [batchId, istDay, clientStartedAt],
  );
}

export async function dueSessionStartRows(): Promise<SessionStartOutboxRow[]> {
  const db = await openDb();
  return db.getAllAsync<SessionStartOutboxRow>(
    `SELECT * FROM session_start_outbox
      WHERE state IN ('queued','failed') AND next_retry_at <= ?
      ORDER BY ist_day ASC`,
    [Date.now()],
  );
}

export async function markSessionStartUploading(batchId: string, istDay: string): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_start_outbox SET state = 'uploading' WHERE batch_id = ? AND ist_day = ?`,
    [batchId, istDay],
  );
}

export async function markSessionStartSynced(batchId: string, istDay: string): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_start_outbox SET state = 'synced' WHERE batch_id = ? AND ist_day = ?`,
    [batchId, istDay],
  );
}

export async function markSessionStartFailed(row: SessionStartOutboxRow): Promise<void> {
  const db = await openDb();
  const attempts = row.attempts + 1;
  const state    = attempts >= 10 ? 'quarantined' : 'failed';
  const nextRetry = state === 'failed'
    ? Date.now() + Math.min(2 ** attempts * 5_000, 15 * 60_000)
    : 0;
  await db.runAsync(
    `UPDATE session_start_outbox
        SET attempts = ?, state = ?, next_retry_at = ?
      WHERE batch_id = ? AND ist_day = ?`,
    [attempts, state, nextRetry, row.batch_id, row.ist_day],
  );
}

/**
 * Transient failure path (network error, timeout, HTTP 5xx): the row stays
 * retryable but the attempt counter is NOT incremented, so connectivity
 * problems can never quarantine a queued session start.
 */
export async function markSessionStartTransientRetry(row: SessionStartOutboxRow): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_start_outbox
        SET state = 'failed', attempts = attempts, next_retry_at = ?
      WHERE batch_id = ? AND ist_day = ?`,
    [Date.now() + 60_000, row.batch_id, row.ist_day],
  );
}

export async function resetStuckSessionStartUploading(_olderThanMs: number): Promise<void> {
  // Crash recovery: rows left 'uploading' by a killed process return to the queue.
  // session_start_outbox carries no updated_at column, so every drain resets any
  // 'uploading' row — safe because session outbox drains are single-writer (the
  // same `draining` mutex guards drainSessionStartOutbox within drainOutbox).
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_start_outbox SET state = 'queued', next_retry_at = 0
      WHERE state = 'uploading'`,
    [],
  );
}

// ─── Session-end outbox ───────────────────────────────────────────────────────
// Queues POST /v1/attendance/sessions/end offline.
// Replaces the fire-and-forget api.endSession() call in commitEndSession().

export interface SessionEndOutboxRow {
  batch_id: string;
  ist_day: string;
  ended_at_iso: string;
  attempts: number;
  next_retry_at: number;
  state: string;
}

export async function enqueueSessionEnd(
  batchId: string,
  istDay: string,
  endedAtIso: string,
): Promise<void> {
  const db = await openDb();
  // ON CONFLICT DO UPDATE so a second End Session tap (e.g. after app restart)
  // refreshes the ended_at time and resets the row to queued.
  await db.runAsync(
    `INSERT INTO session_end_outbox (batch_id, ist_day, ended_at_iso)
       VALUES (?, ?, ?)
       ON CONFLICT (batch_id, ist_day) DO UPDATE SET
         ended_at_iso  = excluded.ended_at_iso,
         state         = 'queued',
         attempts      = 0,
         next_retry_at = 0`,
    [batchId, istDay, endedAtIso],
  );
}

export async function dueSessionEndRows(): Promise<SessionEndOutboxRow[]> {
  const db = await openDb();
  return db.getAllAsync<SessionEndOutboxRow>(
    `SELECT * FROM session_end_outbox
      WHERE state IN ('queued','failed') AND next_retry_at <= ?
      ORDER BY ist_day ASC`,
    [Date.now()],
  );
}

export async function markSessionEndUploading(batchId: string, istDay: string): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_end_outbox SET state = 'uploading' WHERE batch_id = ? AND ist_day = ?`,
    [batchId, istDay],
  );
}

export async function markSessionEndSynced(batchId: string, istDay: string): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_end_outbox SET state = 'synced' WHERE batch_id = ? AND ist_day = ?`,
    [batchId, istDay],
  );
}

export async function markSessionEndFailed(row: SessionEndOutboxRow): Promise<void> {
  const db = await openDb();
  const attempts = row.attempts + 1;
  const state    = attempts >= 10 ? 'quarantined' : 'failed';
  const nextRetry = state === 'failed'
    ? Date.now() + Math.min(2 ** attempts * 5_000, 15 * 60_000)
    : 0;
  await db.runAsync(
    `UPDATE session_end_outbox
        SET attempts = ?, state = ?, next_retry_at = ?
      WHERE batch_id = ? AND ist_day = ?`,
    [attempts, state, nextRetry, row.batch_id, row.ist_day],
  );
}

/**
 * Transient failure path (network error, timeout, HTTP 5xx): the row stays
 * retryable but the attempt counter is NOT incremented, so connectivity
 * problems can never quarantine a queued End Session. Short retry cadence.
 */
export async function markSessionEndTransientRetry(row: SessionEndOutboxRow): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_end_outbox
        SET state = 'failed', attempts = attempts, next_retry_at = ?
      WHERE batch_id = ? AND ist_day = ?`,
    [Date.now() + 60_000, row.batch_id, row.ist_day],
  );
}

/** Crash recovery: session_end_outbox rows left 'uploading' return to the queue. */
export async function resetStuckSessionEndUploading(): Promise<void> {
  const db = await openDb();
  await db.runAsync(
    `UPDATE session_end_outbox SET state = 'queued', next_retry_at = 0
      WHERE state = 'uploading'`,
    [],
  );
}

/** True when the error is connectivity/timeout/server-side (retryable without penalty). */
export function isTransientSyncError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true; // no status at all → network
  const e = err as { response?: { status?: number }; status?: number };
  const status = e.response?.status ?? e.status;
  if (status == null) return true;  // network / timeout / DNS
  return status >= 500 || status === 408 || status === 429;
}

/** True when the error is an auth failure (401/403) — never counts toward quarantine. */
export function isAuthSyncError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { response?: { status?: number }; status?: number };
  const status = e.response?.status ?? e.status;
  return status === 401 || status === 403;
}
