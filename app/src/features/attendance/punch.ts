import * as Location from 'expo-location';
import { api } from '../../api/client';
import { attachEnrichment, enqueuePunch, enqueuePunches, pendingCount } from '../../db/outbox';
import type { AttendanceEventIn, BatchDto, MemberDto, PunchKind } from '../../api/types';
import { uuid, idempotencyKeyFor } from '../../lib/ulid';
import { utcNowIso } from '../../lib/time';
import { drainOutbox } from '../../sync/engine';

const GPS_TIMEOUT_MS = 10_000;
const GPS_ACCURACY_M = 50;
// A last-known position older than this is considered too stale to attach.
const GPS_MAX_AGE_MS = 5 * 60_000; // 5 minutes

function newEvent(kind: PunchKind, member?: MemberDto | null, batch?: BatchDto | null,
  centerId?: string | null, reason?: string | null): AttendanceEventIn {
  const eventId = uuid();
  return {
    id: eventId,
    idempotencyKey: idempotencyKeyFor(eventId),
    kind,
    clientTimestamp: utcNowIso(),
    memberId: member?.id ?? null,
    batchId: batch?.id ?? member?.batchId ?? null,
    centerId: centerId ?? null,
    latitude: null,
    longitude: null,
    gpsAccuracyMeters: null,
    photoObjectKey: null,
    reason: reason ?? null,
    source: 'app_foreground',
    attempt: 0,
  };
}

export interface PunchOutcome { eventId: string; pendingAfter: number; gpsAttached: boolean }

/**
 * Intent-first punch: the event is durably enqueued before any GPS/camera work
 * and the caller returns immediately — enrichment and upload continue in the
 * background, so a slow GPS fix never delays the user's "punched in" feedback.
 */
export async function capturePunch(params: {
  kind: PunchKind;
  member?: MemberDto | null;
  batch?: BatchDto | null;
  centerId?: string | null;
  reason?: string | null;
}): Promise<PunchOutcome> {
  const event = newEvent(params.kind, params.member, params.batch, params.centerId, params.reason);
  await enqueuePunch(event);
  void enrichThenSync(event.id);
  return { eventId: event.id, pendingAfter: await pendingCount(), gpsAttached: false };
}

/**
 * Bulk marking: one event per member, each independently idempotent, written in
 * one transaction. GPS enrichment runs in parallel with the drain — the outbox
 * transaction + attachEnrichment guard ensures each event gets enrichment data
 * if a fix arrives before the drain uploads it.
 */
export async function captureBulkPunch(
  members: MemberDto[],
  batch: BatchDto,
  kind: PunchKind,
): Promise<string[]> {
  const events = members.map((m) => newEvent(kind, m, batch));
  await enqueuePunches(events);

  // Run GPS enrichment for all events before draining, same as single punch.
  // Fire-and-forget: errors must never surface to the caller.
  void enrichBulkThenSync(events.map((e) => e.id)).catch(() => undefined);

  return events.map((e) => e.id);
}

async function enrichThenSync(eventId: string): Promise<void> {
  // Attach best-effort GPS enrichment first, then upload, so the wire payload
  // carries coordinates whenever a fix was obtainable within the timeout.
  await attachLocation(eventId).catch(() => false);
  await drainOutbox().catch(() => undefined);
}

/**
 * For bulk punches: obtain one GPS fix and apply it to all events in the batch,
 * then drain. One fix per batch is sufficient — all members are marked at the
 * same location by the same trainer at effectively the same instant.
 */
async function enrichBulkThenSync(eventIds: string[]): Promise<void> {
  const loc = await getBestLocation().catch(() => null);
  if (loc) {
    await Promise.all(eventIds.map((id) =>
      attachEnrichment(id, {
        latitude: loc.latitude,
        longitude: loc.longitude,
        gpsAccuracyMeters: loc.accuracy,
      }).catch(() => undefined),
    ));
  }
  await drainOutbox().catch(() => undefined);
}

interface LocResult { latitude: number; longitude: number; accuracy: number | null }

/**
 * Returns the best available location within the timeout.
 * Falls back to last-known only if it is fresh enough to be meaningful
 * (within GPS_MAX_AGE_MS). A stale cached fix with an unknown timestamp is
 * not attached — it is better to have null GPS than a misleading old coordinate.
 */
async function getBestLocation(): Promise<LocResult | null> {
  const { status } = await Location.requestForegroundPermissionsAsync();
  if (status !== Location.PermissionStatus.GRANTED) return null;

  const started = Date.now();

  while (Date.now() - started < GPS_TIMEOUT_MS) {
    const pos = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
    ]);

    if (pos && (pos.coords.accuracy ?? 1e9) <= GPS_ACCURACY_M) {
      return {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy ?? null,
      };
    }

    // Do NOT fall back to last-known inside the loop — keep trying for a fresh
    // fix until the timeout expires.
  }

  // Timeout reached: accept last-known only if it is recent enough.
  const last = await Location.getLastKnownPositionAsync().catch(() => null);
  if (!last) return null;

  const ageMs = Date.now() - last.timestamp;
  if (ageMs > GPS_MAX_AGE_MS) return null; // too stale — skip

  return {
    latitude: last.coords.latitude,
    longitude: last.coords.longitude,
    accuracy: last.coords.accuracy ?? null,
  };
}

async function attachLocation(eventId: string): Promise<boolean> {
  const loc = await getBestLocation();
  if (!loc) return false;
  await attachEnrichment(eventId, {
    latitude: loc.latitude,
    longitude: loc.longitude,
    gpsAccuracyMeters: loc.accuracy,
  });
  return true;
}

/** Calendar data is always server-authoritative, scoped to one batch. */
export async function loadDays(batchId: string, from: string, to: string) {
  return api.days(batchId, from, to);
}
