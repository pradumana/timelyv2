import * as Location from 'expo-location';
import {
  attachEnrichment, enqueuePunch, enqueuePunches, pendingCount,
  recordSessionStart, getSessionStart, todayPunchStates,
} from '../../db/outbox';
import { queueClassPhoto } from '../photos/photoCapture';
import type { AttendanceEventIn, BatchDto, MemberDto, PunchKind } from '../../api/types';
import { uuid, idempotencyKeyFor } from '../../lib/ulid';
import { utcNowIso, istDayKey } from '../../lib/time';
import { scheduledWindowUtc } from '../../lib/sessionClock';
import { drainOutbox } from '../../sync/engine';

// Individual punch GPS: 3 s cap so a latecomer tap never stalls indoors.
// Bulk punch GPS: 3 s per-attempt inside a 10 s total budget (getBestLocation).
const GPS_TIMEOUT_MS     = 10_000;
const GPS_SINGLE_WAIT_MS = 3_000;
const GPS_ACCURACY_M     = 50;
const GPS_MAX_AGE_MS     = 5 * 60_000;

// Grace window: 15 minutes after session start.
export const GRACE_MINUTES = 15;

/**
 * Freezes the batch timetable as UTC ISO strings for the session's IST day.
 * Mirrors the server's SessionStart snapshot: later timetable edits must not
 * move a running countdown or attendance-percentage computation. Batches whose
 * end time is not after the start time (overnight — rejected by admin
 * validation) yield a null end snapshot.
 */
export function sessionScheduleSnapshot(
  batch: BatchDto,
  istDay: string,
): { scheduledStartUtc: string | null; scheduledEndUtc: string | null } {
  const { startMs, endMs } = scheduledWindowUtc({
    scheduledStart: batch.scheduledStartTime,
    scheduledEnd: batch.scheduledEndTime,
    sessionStart: null,
    sessionEnd: null,
    istDay,
  });
  return {
    scheduledStartUtc: startMs != null ? new Date(startMs).toISOString() : null,
    scheduledEndUtc: endMs != null ? new Date(endMs).toISOString() : null,
  };
}

/**
 * Server-rule preview for the session screen.
 *
 * The server is authoritative: start = the SCHEDULED class start, arrival
 * within start+15:00 counts as the start, and from 15:00 onward late = whole
 * minutes since start. When the batch has a timetable we preview exactly that
 * rule so the trainer sees the same numbers the admin report will show. With
 * no timetable the session start still drives the estimate (fallback path).
 */
export function estimateLateAndPct(
  batch: BatchDto | null,
  sessionStartIso: string | null,
  punchInIso: string,
  fallbackDurationMin = 420,
): { lateMin: number; pct: number } | null {
  const arrival = new Date(punchInIso).getTime();

  // Scheduled window present → mirror the server rule.
  if (batch?.scheduledStartTime && batch.scheduledEndTime) {
    const istDay = istDayKey(punchInIso);
    const startMs = new Date(`${istDay}T${batch.scheduledStartTime}:00+05:30`).getTime();
    const endMs   = new Date(`${istDay}T${batch.scheduledEndTime}:00+05:30`).getTime();
    const durationMin = Math.round((endMs - startMs) / 60_000);
    if (durationMin > 0) {
      const deltaMin = (arrival - startMs) / 60_000;
      if (deltaMin <= GRACE_MINUTES) return { lateMin: 0, pct: 100 };
      const lateMin = Math.floor(deltaMin);
      const pct = Math.max(0, Math.min(100, Math.round(((durationMin - lateMin) / durationMin) * 100)));
      return { lateMin, pct };
    }
  }

  // No timetable → session-start fallback (previous behaviour).
  if (!sessionStartIso) return null;
  const startMs = new Date(sessionStartIso).getTime();
  const deltaMin = (arrival - startMs) / 60_000;
  if (deltaMin <= GRACE_MINUTES) return { lateMin: 0, pct: 100 };
  const lateMin = Math.round(deltaMin - GRACE_MINUTES);
  const pct = Math.max(0, Math.round(((fallbackDurationMin - lateMin) / fallbackDurationMin) * 100));
  return { lateMin, pct };
}

/**
 * Attendance reason for a punch_in.
 * on_time  — within the 15-min grace window
 * late_Xmin — after grace window; X = minutes late
 * early   — session not started yet (individual punch before bulk)
 */
function punchInReason(sessionStartIso: string | null, nowIso: string): string {
  if (!sessionStartIso) return 'early';
  const diffMin = (new Date(nowIso).getTime() - new Date(sessionStartIso).getTime()) / 60_000;
  if (diffMin <= GRACE_MINUTES) return 'on_time';
  return `late_${Math.round(diffMin - GRACE_MINUTES)}min`;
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
 *
 * Order of operations (fast path first):
 *   1. Enqueue event into SQLite outbox  — instant, offline-safe
 *   2. Drain outbox to server            — event reaches DB immediately
 *   3. GPS enrichment (best-effort, 10s) — attaches location
 *   4. Second drain                      — pushes enriched payload if still pending
 *
 * Drain happens BEFORE GPS so the event is not held hostage to slow GPS.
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

  // Drain first — event reaches the server without waiting for GPS.
  void drainOutbox().catch(() => undefined);

  // GPS enrichment runs after drain; fires a second drain only if enrichment
  // actually changed something (location was obtained).
  void (async () => {
    const loc = await getBestLocation().catch(() => null);
    if (loc) {
      await attachEnrichment(event.id, {
        latitude: loc.latitude,
        longitude: loc.longitude,
        gpsAccuracyMeters: loc.accuracy,
      }).catch(() => undefined);
      void drainOutbox().catch(() => undefined);
    }
  })();

  return { eventId: event.id, pendingAfter: await pendingCount() };
}

/**
 * Bulk punch-in ("Mark all present") — the common morning action.
 *
 * Order of operations:
 *   1. Enqueue all events                — instant
 *   2. Drain immediately                 — all events reach the server now
 *   3. GPS enrichment (best-effort)      — attaches location to already-uploaded events
 *   4. Photo (if provided)               — queued via durable photo queue keyed to first event
 *
 * Records session start time so individual latecomers get the correct reason.
 */
export async function captureBulkPunchIn(
  members: MemberDto[],
  batch: BatchDto,
  photoUri?: string | null,
): Promise<string[]> {
  const now = utcNowIso();
  const istDay = istDayKey(now);

  await recordSessionStart(batch.id, istDay, sessionScheduleSnapshot(batch, istDay));

  const events = members.map((m) => newEvent('punch_in', m, batch, null, 'on_time'));
  await enqueuePunches(events);
  const eventIds = events.map((e) => e.id);

  // Drain immediately — do not wait for GPS.
  void drainOutbox().catch(() => undefined);

  // GPS + photo enrichment fires after drain.
  void (async () => {
    const [loc, photoKey] = await Promise.all([
      getBestLocation().catch(() => null),
      photoUri ? queueClassPhoto(eventIds[0]!, photoUri).catch(() => null) : Promise.resolve(null),
    ]);
    if (!loc && !photoKey) return;
    await Promise.all(eventIds.map((id) =>
      attachEnrichment(id, {
        ...(loc      ? { latitude: loc.latitude, longitude: loc.longitude, gpsAccuracyMeters: loc.accuracy } : {}),
        ...(photoKey ? { photoObjectKey: photoKey } : {}),
      }).catch(() => undefined),
    ));
    // Second drain picks up enriched payloads for any events still pending
    // (e.g. a network blip delayed the first drain).
    void drainOutbox().catch(() => undefined);
  })();

  return eventIds;
}

/**
 * Multi-select punch-in — trainer selects several students and marks them
 * present with ONE shared GPS fix and ONE shared class photo.
 *
 * Order of operations (drain-first):
 *   1. Guard: skip members already punched in today
 *   2. Enqueue all eligible punch_in events
 *   3. Drain immediately  — events reach server without waiting for photo/GPS
 *   4. GPS + photo upload concurrently (best-effort, independent of drain)
 *   5. Attach enrichment to outbox rows still pending; second drain
 *
 * Photo upload is completely decoupled from the drain path.
 * If photo upload fails the punches are already on the server.
 */
export async function captureMultiPunchIn(
  members: MemberDto[],
  batch: BatchDto,
  photoUri: string | null,
): Promise<{ eventIds: string[]; skipped: number }> {
  if (members.length === 0) return { eventIds: [], skipped: 0 };

  const now    = utcNowIso();
  const istDay = istDayKey(now);

  // Guard: skip members who are already punched in today.
  const freshStates = await todayPunchStates(members.map((m) => m.id), istDay);
  const eligible = members.filter((m) => !freshStates.get(m.id)?.punchedIn);
  const skipped = members.length - eligible.length;
  if (eligible.length === 0) return { eventIds: [], skipped };

  const sessionStart = await getSessionStart(batch.id, istDay);
  const events = eligible.map((m) =>
    newEvent('punch_in', m, batch, null, punchInReason(sessionStart, now)),
  );
  await enqueuePunches(events);
  const eventIds = events.map((e) => e.id);

  // ── Step 1: drain immediately — attendance is on the server before photo loads ──
  void drainOutbox().catch(() => undefined);

  // ── Step 2: GPS + photo enrichment (fully async, never blocks the punch) ───────
  void (async () => {
    try {
      // GPS and photo queueing run in parallel — both are best-effort.
      // The class photo goes through the durable photo queue keyed to the
      // first event, so a 404 (events not yet synced) retries later instead
      // of dropping the photo (A5).
      const [loc, photoKey] = await Promise.all([
        getBestLocation().catch(() => null),
        photoUri ? queueClassPhoto(eventIds[0]!, photoUri).catch(() => null) : Promise.resolve(null),
      ]);

      if (!loc && !photoKey) return; // nothing to attach

      await Promise.all(eventIds.map((id) =>
        attachEnrichment(id, {
          ...(loc    ? { latitude: loc.latitude, longitude: loc.longitude, gpsAccuracyMeters: loc.accuracy } : {}),
          ...(photoKey ? { photoObjectKey: photoKey } : {}),
        }).catch(() => undefined),
      ));

      // Second drain sends enriched payloads for events still in the outbox.
      void drainOutbox().catch(() => undefined);
    } catch { /* enrichment is best-effort */ }
  })();

  return { eventIds, skipped };
}

/** Upload a photo and return the server object key, or null on any failure. */

/**
 * Bulk punch-out ("Mark all left") — end of session.
 * Drain-first: same pattern as bulk punch-in.
 */
export async function captureBulkPunchOut(
  members: MemberDto[],
  batch: BatchDto,
): Promise<string[]> {
  const events = members.map((m) => newEvent('punch_out', m, batch));
  await enqueuePunches(events);
  const eventIds = events.map((e) => e.id);

  void drainOutbox().catch(() => undefined);

  void (async () => {
    const loc = await getBestLocation().catch(() => null);
    if (!loc) return;
    await Promise.all(eventIds.map((id) =>
      attachEnrichment(id, {
        latitude: loc.latitude,
        longitude: loc.longitude,
        gpsAccuracyMeters: loc.accuracy,
      }).catch(() => undefined),
    ));
    void drainOutbox().catch(() => undefined);
  })();

  return eventIds;
}

// ─── GPS helpers ──────────────────────────────────────────────────────────────

interface LocResult { latitude: number; longitude: number; accuracy: number | null }

async function getBestLocation(): Promise<LocResult | null> {
  const { status } = await Location.requestForegroundPermissionsAsync();
  if (status !== Location.PermissionStatus.GRANTED) return null;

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

  // Fall back to last-known if fresh enough.
  const last = await Location.getLastKnownPositionAsync().catch(() => null);
  if (!last || Date.now() - last.timestamp > GPS_MAX_AGE_MS) return null;
  return {
    latitude: last.coords.latitude,
    longitude: last.coords.longitude,
    accuracy: last.coords.accuracy ?? null,
  };
}

/** Calendar data is always server-authoritative. */
export async function loadDays(batchId: string, from: string, to: string) {
  const { api } = await import('../../api/client');
  return api.days(batchId, from, to);
}

/**
 * Returns a warning string if the current IST time is outside the batch's
 * scheduled window, or null if no schedule is set / time is within window.
 *
 * scheduledStartTime / scheduledEndTime are "HH:MM" strings in IST. Overnight
 * windows are not supported — admin validation rejects an end time that is not
 * after the start time, so an end <= start here is treated as a bad timetable.
 */
export function checkScheduleWindow(
  batch: BatchDto,
  nowIso: string,
): string | null {
  const { scheduledStartTime, scheduledEndTime } = batch;
  if (!scheduledStartTime && !scheduledEndTime) return null;

  const istNow = new Date(new Date(nowIso).getTime() + 330 * 60_000);
  const hhmm = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };
  const nowMin = istNow.getUTCHours() * 60 + istNow.getUTCMinutes();
  const TOLERANCE = 30;

  if (scheduledStartTime && scheduledEndTime) {
    const startMin = hhmm(scheduledStartTime);
    const endMin   = hhmm(scheduledEndTime);
    if (endMin <= startMin)
      return 'Batch timetable is invalid — end time must be after the start time';

    const beforeStart = nowMin < startMin - TOLERANCE;
    const afterEnd    = nowMin > endMin + TOLERANCE;
    if (beforeStart)
      return `Session is scheduled to start at ${scheduledStartTime} IST`;
    if (afterEnd)
      return `Session was scheduled to end at ${scheduledEndTime} IST`;
    return null;
  }

  if (scheduledStartTime) {
    const startMin = hhmm(scheduledStartTime);
    if (nowMin < startMin - TOLERANCE)
      return `Session is scheduled to start at ${scheduledStartTime} IST`;
  }
  if (scheduledEndTime) {
    const endMin = hhmm(scheduledEndTime);
    if (nowMin > endMin + TOLERANCE)
      return `Session was scheduled to end at ${scheduledEndTime} IST`;
  }
  return null;
}
