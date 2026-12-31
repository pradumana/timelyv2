import { api } from '../api/client';
import { kvGet, kvSet, openDb, tx } from '../db/db';
import type { BatchDto, CenterDto, MemberDto } from '../api/types';
import { upsertAttendanceCache, upsertServerSessionState } from '../db/outbox';
import { istDayKey, utcNowIso } from '../lib/time';

// ─── Cursor keys ──────────────────────────────────────────────────────────────
// Each batch has its own cursor so syncing batch A never advances the cursor
// for batch B. A trainer doing multiple batches offline gets each batch's full
// member list when they sync that specific batch, not a stale shared cursor.
//
// Global cursor covers centers + batches metadata only (small, shared).
const GLOBAL_CURSOR_KEY = 'reference.cursor.global';

function batchCursorKey(batchId: string): string {
  return `reference.cursor.batch.${batchId}`;
}
function batchAfterIdKey(batchId: string): string {
  return `reference.afterId.batch.${batchId}`;
}

// ─── CMIS adapter placeholder ─────────────────────────────────────────────────
// When CMIS is ready, replace the body of `fetchReferenceFromSource` with a
// CMIS API call. The rest of this file (cursor management, SQLite upsert,
// loadCached) stays unchanged.
//
// Expected CMIS fields → our DTO mapping:
//   AFID          → MemberDto.code
//   StudentName   → MemberDto.firstName + lastName
//   EnrollStatus  → MemberDto.status ('active'|'dropout'|'transferred'|'completed')
//   AttendancePct → MemberDto.attendancePercentage
//   BatchCode     → BatchDto.code (used to match batch on the server)
//
// Until CMIS is live, the app calls the Timely API reference endpoint which
// returns the same shape already seeded from the admin dashboard.
async function fetchReferenceFromSource(
  since: string | undefined,
  afterId: string | undefined,
  batchId: string | undefined,
) {
  // TODO: replace with CMIS call when available.
  // CMIS call will look like:
  //   return cmisApi.getBatchRoster(batchId, { modifiedSince: since });
  return api.reference(since, afterId, batchId);
}

// ─── Public API ───────────────────────────────────────────────────────────────

export interface CachedReference {
  centers: CenterDto[];
  batches: BatchDto[];
  members: MemberDto[];
}

// ─── In-memory mirror ─────────────────────────────────────────────────────────
// Kept in sync with SQLite after every write. React components read from this
// synchronously — zero async wait on render. SQLite is the durable store;
// this is just the hot read cache.
let _mirror: CachedReference = { centers: [], batches: [], members: [] };
let _mirrorReady = false;
const _listeners = new Set<() => void>();

/** Subscribe to reference changes. Returns unsubscribe fn. */
export function subscribeReference(fn: () => void): () => void {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

function notifyListeners() {
  for (const fn of _listeners) fn();
}

/** Synchronous read — returns the in-memory mirror instantly. */
export function getCachedReference(): CachedReference {
  return _mirror;
}

/** True once the mirror has been populated from SQLite at least once. */
export function isMirrorReady(): boolean {
  return _mirrorReady;
}

/** Load from SQLite into the in-memory mirror. Called once on startup, then
 *  after every network sync to keep the mirror fresh. */
export async function loadCached(): Promise<CachedReference> {
  const db = await openDb();
  const [centers, batches, members] = await Promise.all([
    db.getAllAsync<CenterDto>(
      `SELECT id, code, name, latitude, longitude,
              geofence_radius_meters AS geofenceRadiusMeters,
              updated_at AS updatedAt
         FROM centers`,
    ),
    db.getAllAsync<BatchDto>(
      `SELECT id, code, name, center_id AS centerId,
              starts_on AS startsOn, ends_on AS endsOn,
              scheduled_start_time AS scheduledStartTime,
              scheduled_end_time   AS scheduledEndTime,
              updated_at AS updatedAt
         FROM batches`,
    ),
    db.getAllAsync<MemberDto>(
      `SELECT id, code,
              first_name  AS firstName,
              last_name   AS lastName,
              batch_id    AS batchId,
              status,
              attendance_percentage AS attendancePercentage,
              updated_at  AS updatedAt
         FROM members
        WHERE deleted = 0`,
    ),
  ]);
  _mirror = { centers, batches, members };
  _mirrorReady = true;
  notifyListeners();
  return _mirror;
}

/**
 * Fetch reference data for all assigned batches (or a specific one) and
 * upsert into the local SQLite cache, including all members.
 *
 * On first login / fresh install this performs a full pull of every batch
 * the trainer is assigned to. Subsequent calls are delta-only (cursor-based).
 */
export async function refreshReference(batchId?: string): Promise<CachedReference> {
  // Global sync: centers + batch metadata.
  await syncGlobal();

  // Member sync: if a specific batch is requested sync only that one;
  // otherwise sync ALL assigned batches so fresh installs and Device B
  // get all members without requiring the trainer to tap each batch.
  const cached = await loadCached();
  if (batchId) {
    await syncBatch(batchId);
  } else {
    // Sync members for every batch we have locally (populated by syncGlobal above).
    // Run sequentially — parallel member fetches can saturate the Render server.
    for (const batch of cached.batches) {
      try { await syncBatch(batch.id); } catch { /* one batch failing must not abort others */ }
    }
  }

  return loadCached();
}

// ─── Global sync (centers + batch metadata) ───────────────────────────────────

async function syncGlobal(): Promise<void> {
  const since = (await kvGet(GLOBAL_CURSOR_KEY)) ?? undefined;
  // Pull with no batchId — server returns centers + batches only (no members).
  let currentSince = since;

  for (let page = 0; page < 20; page++) {
    const delta = await fetchReferenceFromSource(currentSince, undefined, undefined);

    await tx(async (db) => {
      for (const c of delta.centers) {
        await db.runAsync(
          `INSERT INTO centers (id, code, name, latitude, longitude, geofence_radius_meters, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               code=excluded.code, name=excluded.name,
               latitude=excluded.latitude, longitude=excluded.longitude,
               geofence_radius_meters=excluded.geofence_radius_meters,
               updated_at=excluded.updated_at`,
          [c.id, c.code, c.name, c.latitude ?? null, c.longitude ?? null, c.geofenceRadiusMeters ?? null, c.updatedAt],
        );
      }
      for (const b of delta.batches) {
        await db.runAsync(
          `INSERT INTO batches (id, center_id, code, name, starts_on, ends_on,
              scheduled_start_time, scheduled_end_time, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               center_id=excluded.center_id, code=excluded.code, name=excluded.name,
               starts_on=excluded.starts_on, ends_on=excluded.ends_on,
               scheduled_start_time=excluded.scheduled_start_time,
               scheduled_end_time=excluded.scheduled_end_time,
               updated_at=excluded.updated_at`,
          [b.id, b.centerId, b.code, b.name, b.startsOn, b.endsOn ?? null,
           b.scheduledStartTime ?? null, b.scheduledEndTime ?? null, b.updatedAt],
        );
      }
    });

    currentSince = delta.cursor;
    await kvSet(GLOBAL_CURSOR_KEY, currentSince);
    if (!delta.hasMore) break;
  }
}

// ─── Per-batch member sync ────────────────────────────────────────────────────

async function syncBatch(batchId: string): Promise<void> {
  const since   = (await kvGet(batchCursorKey(batchId)))   ?? undefined;
  const afterId = (await kvGet(batchAfterIdKey(batchId)))  ?? undefined;
  let currentSince   = since;
  let currentAfterId = afterId;

  for (let page = 0; page < 100; page++) {
    const delta = await fetchReferenceFromSource(currentSince, currentAfterId, batchId);

    if (delta.members.length > 0) {
      // One multi-row INSERT per chunk — one SQLite round-trip instead of N.
      // 999 bound-parameter limit: 8 cols × 124 rows = 992 params/chunk.
      const COLS  = 8;
      const CHUNK = Math.floor(999 / COLS); // 124

      for (let offset = 0; offset < delta.members.length; offset += CHUNK) {
        const chunk  = delta.members.slice(offset, offset + CHUNK);
        const values = chunk.map(() => `(${Array(COLS).fill('?').join(',')})`).join(',');
        const params: (string | number | null)[] = [];
        for (const m of chunk) {
          params.push(
            m.id, m.batchId, m.code,
            m.firstName, m.lastName ?? null,
            m.status ?? null,
            m.attendancePercentage ?? null,
            m.updatedAt,
          );
        }
        await tx(async (db) => {
          await db.runAsync(
            `INSERT INTO members
               (id, batch_id, code, first_name, last_name, status, attendance_percentage, updated_at)
             VALUES ${values}
             ON CONFLICT(id) DO UPDATE SET
               batch_id=excluded.batch_id,
               code=excluded.code,
               first_name=excluded.first_name,
               last_name=excluded.last_name,
               status=excluded.status,
               attendance_percentage=excluded.attendance_percentage,
               updated_at=excluded.updated_at`,
            params,
          );
        });
      }
    }

    // Soft-delete members the server says were removed.
    // Never touch pending outbox rows — their history is preserved.
    if (delta.deletedMemberIds && delta.deletedMemberIds.length > 0) {
      const db = await openDb();
      for (const id of delta.deletedMemberIds) {
        await db.runAsync(
          `UPDATE members SET deleted = 1, updated_at = ? WHERE id = ?`,
          [new Date().toISOString(), id],
        );
      }
    }

    currentSince   = delta.cursor;
    currentAfterId = delta.nextAfterId ?? undefined;

    await kvSet(batchCursorKey(batchId), currentSince);
    if (currentAfterId) await kvSet(batchAfterIdKey(batchId), currentAfterId);
    else                await kvSet(batchAfterIdKey(batchId), '');

    if (!delta.hasMore) break;
  }
}

// ─── Full sync — login, app resume, pull-to-refresh ───────────────────────────
//
// Order: batches → all members → today's attendance → today's session state.
// Never throws — callers receive the error so they can show a retry UI.
// Never overwrites pending outbox records (upsertAttendanceCache and
// upsertServerSessionState both preserve local pending state).

export interface FullSyncResult {
  batches: number;
  members: number;
  attendanceRows: number;
  sessionStates: number;
}

export async function fullSync(): Promise<FullSyncResult> {
  const result: FullSyncResult = { batches: 0, members: 0, attendanceRows: 0, sessionStates: 0 };

  // ── 1: centers + batches (always sequential — small payload) ─────────────
  await syncGlobal();
  const withBatches = await loadCached();
  result.batches = withBatches.batches.length;

  // ── 2: member pages — run in parallel (max 3 concurrent) ─────────────────
  // Sequential per-batch was the latency killer. 3 concurrent keeps pressure
  // on the Render server manageable while cutting wall-clock time by ~3×.
  const CONCURRENCY = 3;
  for (let i = 0; i < withBatches.batches.length; i += CONCURRENCY) {
    const slice = withBatches.batches.slice(i, i + CONCURRENCY);
    await Promise.all(slice.map(async (batch) => {
      try { await syncBatch(batch.id); result.members += 1; } catch { /* skip */ }
    }));
  }
  const withMembers = await loadCached();

  // ── 3+4: attendance + session state — one api.days() call per batch ──────
  // Reuse the same days response for both attendance cache and session state
  // so we make exactly N calls, not 2N.
  const { session: authSession } = await import('../auth/session');
  const user = authSession.snapshot.user;
  if (!user) return result;

  const today = istDayKey(utcNowIso());
  const assignedIds = user.assignedBatchIds;
  const visibleBatches = assignedIds == null
    ? withMembers.batches
    : withMembers.batches.filter((b) => assignedIds.includes(b.id));

  await Promise.all(visibleBatches.map(async (batch) => {
    try {
      // Single call covers attendance cache; session start/end come from the
      // authoritative server /sessions/state endpoint so Device B sees exactly
      // what Device A recorded (device start time + server end time).
      const [rows, st] = await Promise.all([
        api.days(batch.id, today, today),
        api.sessionState(batch.id, today),
      ]);

      // Attendance cache
      await upsertAttendanceCache(rows.map((r) => ({
        memberId:      r.memberId,
        localDay:      today,
        firstInUtc:    r.firstIn ?? null,
        lastOutUtc:    r.lastOut ?? null,
        clientFirstIn: r.clientFirstIn ?? null,
        status:        r.attendanceStatus,
        updatedAt:     utcNowIso(),
      })));
      result.attendanceRows += rows.length;

      // Session state — server-authoritative start; earliestIn kept only as a
      // pre-Change-4 fallback when no session_starts row exists yet. The
      // scheduled snapshot rides along so Device B / reinstalls show the same
      // countdown window Phone A froze at start time.
      const earliestIn = rows
        .filter((d) => d.firstIn)
        .map((d) => d.clientFirstIn ?? d.firstIn!)
        .sort()[0];
      const startedAt = st.started ? (st.clientStartedAt ?? earliestIn ?? null) : null;
      const endedAt    = st.ended ? (st.endedAt ?? null) : null;
      if (startedAt) {
        await upsertServerSessionState(batch.id, today, startedAt, endedAt, {
          scheduledStartUtc: st.scheduledStartUtc ?? null,
          scheduledEndUtc: st.scheduledEndUtc ?? null,
        });
        result.sessionStates++;
      }
    } catch { /* per-batch failure — existing cache untouched */ }
  }));

  return result;
}
