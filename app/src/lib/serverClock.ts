/**
 * Device-vs-server clock offset.
 *
 * Session timestamps are server-canonical UTC, but the countdown renders against
 * the device wall clock. A phone with a wrong clock would otherwise show a
 * remaining time that is wrong by exactly the clock error. Every API response
 * carries a standard `Date` header; the axios interceptor feeds it here and all
 * countdown math uses correctedNowMs().
 */
let _offsetMs = 0;

export function noteServerDateHeader(value: unknown): void {
  if (typeof value !== 'string' || value.length === 0) return;
  const serverMs = Date.parse(value);
  if (!Number.isFinite(serverMs)) return;
  _offsetMs = serverMs - Date.now();
}

export function correctedNowMs(): number {
  return Date.now() + _offsetMs;
}

export function clockOffsetMinutes(): number {
  return Math.round(_offsetMs / 60_000);
}
