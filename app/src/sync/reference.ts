import { api } from '../api/client';
import { kvGet, kvSet, openDb, tx } from '../db/db';
import type { BatchDto, CenterDto, MemberDto } from '../api/types';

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
         FROM members`,
    ),
  ]);
  return { centers, batches, members };
}

/**
 * Fetch reference data for a specific batch (or all assigned batches if
 * batchId is undefined) and upsert into the local SQLite cache.
 *
 * Uses per-batch cursors so syncing one batch never corrupts the cursor
 * of another — critical for offline multi-batch workflows.
 */
export async function refreshReference(batchId?: string): Promise<CachedReference> {
  // Global sync: centers + batch metadata (no member pages, small payload).
  await syncGlobal();

  // Per-batch member sync.
  if (batchId) {
    await syncBatch(batchId);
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
          `INSERT INTO batches (id, center_id, code, name, starts_on, ends_on, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               center_id=excluded.center_id, code=excluded.code, name=excluded.name,
               starts_on=excluded.starts_on, ends_on=excluded.ends_on,
               updated_at=excluded.updated_at`,
          [b.id, b.centerId, b.code, b.name, b.startsOn, b.endsOn ?? null, b.updatedAt],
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
      // Build one multi-row INSERT … ON CONFLICT DO UPDATE instead of
      // N sequential runAsync calls. At 300 members this is one bridge
      // round-trip (~1 ms) instead of 300 round-trips (~150–300 ms).
      //
      // SQLite supports up to 999 bound parameters per statement.
      // Each member row uses 8 columns → 999 / 8 = 124 rows max per chunk.
      const COLS = 8;
      const CHUNK = Math.floor(999 / COLS); // 124

      for (let offset = 0; offset < delta.members.length; offset += CHUNK) {
        const chunk = delta.members.slice(offset, offset + CHUNK);
        const placeholders = chunk
          .map((_, i) => {
            const b = i * COLS;
            return `(?${',?'.repeat(COLS - 1)})`.replace(
              /\?/g,
              (_, idx) => `?`, // keep as ? — SQLite positional params
            );
          })
          .join(',');

        // Build flat param array matching column order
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

        // One placeholders string per chunk
        const valuePlaceholders = chunk
          .map(() => `(${Array(COLS).fill('?').join(',')})`)
          .join(',');

        await tx(async (db) => {
          await db.runAsync(
            `INSERT INTO members
               (id, batch_id, code, first_name, last_name, status, attendance_percentage, updated_at)
             VALUES ${valuePlaceholders}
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

    currentSince   = delta.cursor;
    currentAfterId = delta.nextAfterId ?? undefined;

    await kvSet(batchCursorKey(batchId), currentSince);
    if (currentAfterId) await kvSet(batchAfterIdKey(batchId), currentAfterId);
    else                await kvSet(batchAfterIdKey(batchId), '');

    if (!delta.hasMore) break;
  }
}
