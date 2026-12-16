// Time policy: transport and storage in UTC ISO-8601; render in IST.
// The server timestamp is canonical; device clock is metadata only.
export const DISPLAY_TZ = 'Asia/Kolkata';

export function utcNowIso(): string {
  return new Date().toISOString();
}

export function dayKey(isoUtc: string): string {
  return isoUtc.slice(0, 10);
}

/**
 * Attendance days are business days in IST, not UTC calendar days. A punch at
 * 01:00 IST is UTC 19:30 of the previous date; UTC slicing would file it under
 * the wrong day for dedupe, outbox grouping, and calendar ranges.
 */
export function istDayKey(isoUtc: string): string {
  return new Date(new Date(isoUtc).getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

export function formatIst(isoUtc: string | null | undefined): string {
  if (!isoUtc) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: DISPLAY_TZ,
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: 'short',
    hour12: true,
  }).format(new Date(isoUtc));
}

export function formatIstDay(day: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC', // day keys are UTC-derived dates
    weekday: 'short',
    day: '2-digit',
    month: 'short',
  }).format(new Date(`${day}T00:00:00Z`));
}
