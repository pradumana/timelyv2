import * as Location from 'expo-location';
import { api } from '../../api/client';
import {
  attachEnrichment, enqueuePunch, enqueuePunches, pendingCount,
  recordSessionStart, getSessionStart,
} from '../../db/outbox';
import type { AttendanceEventIn, BatchDto, MemberDto, PunchKind } from '../../api/types';
import { uuid, idempotencyKeyFor } from '../../lib/ulid';
import { utcNowIso, istDayKey } from '../../lib/time';
import { drainOutbox } from '../../sync/engine';

// Individual punch: 3 s cap so a latecomer tap never stalls for 10 s indoors.
// Bulk punch: same 3 s per-attempt inside a 10 s total loop (getBestLocation).
const GPS_TIMEOUT_MS     = 10_000; // total budget for getBestLocation loop
const GPS_SINGLE_WAIT_MS = 3_000;  // per-attempt cap used in both paths
const GPS_ACCURACY_M = 50;
const GPS_MAX_AGE_MS = 5 * 60_000;

// Grace window: 15 minutes after session start.
export const GRACE_MINUTES = 15;

/**
 * Compute attendance reason for a punch_in based on when the session started.
 *
 * on_time  — within grace window (≤ 15 min after session start)
 * grace    — arriving during the last minute of the grace window (14–15 min)
 * late     — after grace window closed; reason includes how many minutes late
 * early    — session not started yet (trainer tapping individual before bulk)
 */
function punchInReason(sessionStartIso: string | null, nowIso: string): string {
  if (!sessionStartIso) return 'early';
  const diffMin = (new Date(nowIso).getTime() - new Date(sessionStartIso).getTime()) / 60_000;
  if (diffMin <= GRACE_MINUTES) return 'on_time';
  const lateMin = Math.round(diffMin - GRACE_MINUTES);
  return `late_${lateMin}min`;
}

function newEvent(
  kind: PunchKind,
  member?: MemberDto | null,
  batch?: BatchDto | null,
  centerId?: string | null,
  reason?: string | null,
): AttendanceEventIn {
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

export interface PunchOutcome { eventId: string; pendingAfter: number }

/**
 * Single-member punch — used for latecomers / individual corrections.
 * Computes reason (on_time / late_Xmin) based on today's session start.
 */
export async function capturePunch(params: {
  kind: PunchKind;
  member?: MemberDto | null;
  batch?: BatchDto | null;
  centerId?: string | null;
}): Promise<PunchOutcome> {
  const now = utcNowIso();
  const istDay = istDayKey(now);

  let reason: string | null = null;
  if (params.kind === 'punch_in' && params.batch) {
    const sessionStart = await getSessionStart(params.batch.id, istDay);
    reason = punchInReason(sessionStart, now);
  }

  const event = newEvent(params.kind, params.member, params.batch, params.centerId, reason);
  await enqueuePunch(event);
  void enrichThenSync(event.id);
  return { eventId: event.id, pendingAfter: await pendingCount() };
}

/**
 * Bulk punch-in ("Mark all present") — the common morning action.
 *
 * Records session start time on first call of the day so latecomers
 * marked individually afterwards get the correct reason computed.
 * All events get reason = 'on_time' because this IS the session start.
 */
export async function captureBulkPunchIn(
  members: MemberDto[],
  batch: BatchDto,
): Promise<string[]> {
  const now = utcNowIso();
  const istDay = istDayKey(now);

  // Record session start — idempotent, only saves the first call of the day.
  await recordSessionStart(batch.id, istDay);

  const events = members.map((m) => newEvent('punch_in', m, batch, null, 'on_time'));
  await enqueuePunches(events);
  void enrichBulkThenSync(events.map((e) => e.id)).catch(() => undefined);
  return events.map((e) => e.id);
}

/**
 * Bulk punch-out ("Mark all left") — end of session.
 * No reason needed for punch_out.
 */
export async function captureBulkPunchOut(
  members: MemberDto[],
  batch: BatchDto,
): Promise<string[]> {
  const events = members.map((m) => newEvent('punch_out', m, batch));
  await enqueuePunches(events);
  void enrichBulkThenSync(events.map((e) => e.id)).catch(() => undefined);
  return events.map((e) => e.id);
}

// ─── GPS enrichment ───────────────────────────────────────────────────────────

async function enrichThenSync(eventId: string): Promise<void> {
  await attachLocation(eventId).catch(() => false);
  await drainOutbox().catch(() => undefined);
}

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

async function getBestLocation(): Promise<LocResult | null> {
  const { status } = await Location.requestForegroundPermissionsAsync();
  if (status !== Location.PermissionStatus.GRANTED) return null;

  // Try to get a fresh fix within the total budget. Each attempt is capped at
  // GPS_SINGLE_WAIT_MS so we don't block on a single OS call.
  const started = Date.now();
  while (Date.now() - started < GPS_TIMEOUT_MS) {
    const pos = await Promise.race([
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), GPS_SINGLE_WAIT_MS)),
    ]);
    if (pos && (pos.coords.accuracy ?? 1e9) <= GPS_ACCURACY_M) {
      return {
        latitude: pos.coords.latitude,
        longitude: pos.coords.longitude,
        accuracy: pos.coords.accuracy ?? null,
      };
    }
  }

  // Fall back to last-known position if it's fresh enough.
  const last = await Location.getLastKnownPositionAsync().catch(() => null);
  if (!last) return null;
  if (Date.now() - last.timestamp > GPS_MAX_AGE_MS) return null;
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

/** Calendar data is always server-authoritative. */
export async function loadDays(batchId: string, from: string, to: string) {
  return api.days(batchId, from, to);
}
