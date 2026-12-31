import type { BatchDto } from '../api/types';
import { correctedNowMs } from './serverClock';

// ─── Session clock ────────────────────────────────────────────────────────────
// Single source of truth for both the Home card and the Session screen banner:
//
//   not started → schedule line only (when a timetable exists)
//   first 15 min after start → elapsed since session start (grace window)
//   after 15 min → remaining = scheduled end − now, clamped at 0 (never negative)
//   past scheduled end without an end mark → overrunning, remaining = 0
//   ended → frozen duration
//   no timetable → elapsed keeps running, labelled "no end time set"
//
// Sessions crossing midnight are not supported: batch schedule validation
// rejects an end time that is not after the start time, so the scheduled end
// always resolves to the same IST day as the session.

export const GRACE_WINDOW_MINUTES = 15;

export interface SessionClockInput {
  /** Batch-level IST "HH:MM" timetable (fallback when no session snapshot exists). */
  scheduledStart?: string | null;
  scheduledEnd?: string | null;
  /** Snapshot captured when the session started — wins over later timetable edits. */
  scheduledStartUtc?: string | null;
  scheduledEndUtc?: string | null;
  sessionStart: string | null;
  sessionEnd: string | null;
  /** IST day key (yyyy-mm-dd) of the session — anchors timetable resolution. */
  istDay?: string | null;
}

export type SessionPhase =
  | 'not_started'
  | 'grace'
  | 'running'
  | 'remaining'
  | 'overrunning'
  | 'ended';

export interface SessionClock {
  phase: SessionPhase;
  /** Seconds since session start (live, or frozen when ended). */
  elapsedSecs: number | null;
  /** Seconds until the scheduled end; clamped at 0. Null when no timetable. */
  remainingSecs: number | null;
  /** Seconds left in the 15-minute grace window; null outside it. */
  graceSecsLeft: number | null;
  /** True when the timetable lacks an end time, so elapsed is the only metric. */
  noTimetable: boolean;
}

function isoHhMmToUtc(istDay: string, hhmm: string | null | undefined): number | null {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  const ms = Date.parse(`${istDay}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`);
  return Number.isFinite(ms) ? ms : null;
}

/** Resolves the session's scheduled window in UTC ms for the given IST day. */
export function scheduledWindowUtc(input: SessionClockInput): { startMs: number | null; endMs: number | null } {
  const snapshotEnd = input.scheduledEndUtc ? Date.parse(input.scheduledEndUtc) : NaN;
  const snapshotStart = input.scheduledStartUtc ? Date.parse(input.scheduledStartUtc) : NaN;
  const fallbackEnd = input.istDay ? isoHhMmToUtc(input.istDay, input.scheduledEnd) : null;
  const fallbackStart = input.istDay ? isoHhMmToUtc(input.istDay, input.scheduledStart) : null;
  return {
    startMs: Number.isFinite(snapshotStart) ? snapshotStart : fallbackStart,
    endMs: Number.isFinite(snapshotEnd) ? snapshotEnd : fallbackEnd,
  };
}

export function sessionClock(input: SessionClockInput): SessionClock {
  const nowMs = correctedNowMs();
  const window = scheduledWindowUtc(input);
  const noTimetable = window.endMs == null;

  if (input.sessionStart && input.sessionEnd) {
    const elapsed = Math.max(0,
      Math.round((Date.parse(input.sessionEnd) - Date.parse(input.sessionStart)) / 1_000));
    return { phase: 'ended', elapsedSecs: elapsed, remainingSecs: null, graceSecsLeft: null, noTimetable };
  }

  if (!input.sessionStart) {
    return { phase: 'not_started', elapsedSecs: null, remainingSecs: null, graceSecsLeft: null, noTimetable };
  }

  const elapsedMs = nowMs - Date.parse(input.sessionStart);
  const elapsedSecs = Math.max(0, Math.floor(elapsedMs / 1_000));
  const graceLeftMs = GRACE_WINDOW_MINUTES * 60_000 - elapsedMs;
  const graceSecsLeft = graceLeftMs > 0 ? Math.ceil(graceLeftMs / 1_000) : null;

  if (graceSecsLeft !== null) {
    return { phase: 'grace', elapsedSecs, remainingSecs: null, graceSecsLeft, noTimetable };
  }

  if (window.endMs == null) {
    return { phase: 'running', elapsedSecs, remainingSecs: null, graceSecsLeft: null, noTimetable: true };
  }

  const remainingSecs = Math.max(0, Math.ceil((window.endMs - nowMs) / 1_000));
  return {
    phase: remainingSecs === 0 ? 'overrunning' : 'remaining',
    elapsedSecs,
    remainingSecs,
    graceSecsLeft: null,
    noTimetable: false,
  };
}

/** "09:00 – 17:00" or null when the batch has no timetable. */
export function scheduleLabel(batch: BatchDto): string | null {
  const { scheduledStartTime, scheduledEndTime } = batch;
  if (!scheduledStartTime && !scheduledEndTime) return null;
  return `${scheduledStartTime ?? '--:--'} – ${scheduledEndTime ?? '--:--'}`;
}

export function fmtDuration(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export function fmtClockCountdown(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
