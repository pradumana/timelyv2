import { api } from '../api/client';
import { kvGet, kvSet, openDb, tx } from '../db/db';
import type { BatchDto, CenterDto, MemberDto } from '../api/types';

const CURSOR_KEY = 'reference.cursor';
const AFTER_ID_KEY = 'reference.afterId';

export interface CachedReference {
  centers: CenterDto[];
  batches: BatchDto[];
  members: MemberDto[];
}

export async function loadCached(): Promise<CachedReference> {
  const db = await openDb();
  const [centers, batches, members] = await Promise.all([
    db.getAllAsync<CenterDto>(
      'SELECT id, code, name, latitude, longitude, geofence_radius_meters AS geofenceRadiusMeters, updated_at AS updatedAt FROM centers'),
    db.getAllAsync<BatchDto>(
      'SELECT id, code, name, center_id AS centerId, starts_on AS startsOn, ends_on AS endsOn, updated_at AS updatedAt FROM batches'),
    db.getAllAsync<MemberDto>(
      'SELECT id, code, first_name AS firstName, last_name AS lastName, batch_id AS batchId, status, updated_at AS updatedAt FROM members'),
  ]);
  return { centers, batches, members };
}

/**
 * Keyset-paginated delta pull scoped to one batch.
 *
 * Why batch-scoped?
 *   A trainer works with one batch of ~50 students. Pulling only their batch
 *   means the first-load response is ≤ 500 rows and arrives in one round trip.
 *   The old cursor-only approach would return all 500 000 members on first load.
 *
 * Page loop:
 *   Each page is upserted inside one SQLite transaction (one BEGIN IMMEDIATE
 *   wrapping all rows in the page). 500 rows × ~1 µs/upsert ≈ 0.5 ms per page
 *   vs ~1 500 ms with per-row auto-commit.
 *
 * hasMore:
 *   If the server signals more pages, we keep fetching until the queue is drained.
 *   Under normal daily use (delta = 0–50 rows) this is always one page.
 */
export async function refreshReference(batchId?: string): Promise<CachedReference> {
  const since   = (await kvGet(CURSOR_KEY))   ?? undefined;
  const afterId = (await kvGet(AFTER_ID_KEY)) ?? undefined;

  let currentSince   = since;
  let currentAfterId = afterId;

  for (let page = 0; page < 100; page++) {        // hard guard: never loop forever
    const delta = await api.reference(currentSince, currentAfterId, batchId);

    // Upsert this page inside one transaction — fast even on slow phone flash.
    await tx(async (db) => {
      for (const c of delta.centers) {
        await db.runAsync(
          `INSERT INTO centers (id, code, name, latitude, longitude, geofence_radius_meters, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET code=excluded.code, name=excluded.name,
               latitude=excluded.latitude, longitude=excluded.longitude,
               geofence_radius_meters=excluded.geofence_radius_meters, updated_at=excluded.updated_at`,
          [c.id, c.code, c.name, c.latitude ?? null, c.longitude ?? null, c.geofenceRadiusMeters ?? null, c.updatedAt],
        );
      }
      for (const b of delta.batches) {
        await db.runAsync(
          `INSERT INTO batches (id, center_id, code, name, starts_on, ends_on, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET center_id=excluded.center_id, code=excluded.code,
               name=excluded.name, starts_on=excluded.starts_on, ends_on=excluded.ends_on, updated_at=excluded.updated_at`,
          [b.id, b.centerId, b.code, b.name, b.startsOn, b.endsOn ?? null, b.updatedAt],
        );
      }
      for (const m of delta.members) {
        await db.runAsync(
          `INSERT INTO members (id, batch_id, code, first_name, last_name, status, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET batch_id=excluded.batch_id, code=excluded.code,
               first_name=excluded.first_name, last_name=excluded.last_name,
               status=excluded.status, updated_at=excluded.updated_at`,
          [m.id, m.batchId, m.code, m.firstName, m.lastName ?? null, m.status ?? null, m.updatedAt],
        );
      }
    });

    // Advance cursors and persist them so a mid-page crash can resume.
    currentSince = delta.cursor;
    currentAfterId = delta.nextAfterId ?? undefined;
    await kvSet(CURSOR_KEY, currentSince);
    if (currentAfterId) await kvSet(AFTER_ID_KEY, currentAfterId);
    else await kvSet(AFTER_ID_KEY, '');  // clear tie-break when page is complete

    if (!delta.hasMore) break;
  }

  return loadCached();
}
