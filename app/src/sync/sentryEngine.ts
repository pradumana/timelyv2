/**
 * Thin bridge between the sync engine and Sentry.
 * Keeps engine.ts free of a direct Sentry import and makes the capture
 * functions easy to stub in tests.
 *
 * Rules:
 *  – Only called on TERMINAL failures (quarantine-state, never on retries).
 *  – No student names, no photo URIs, no JWT tokens in the reports.
 *  – If Sentry is not initialised (DSN absent in dev) the lazy import returns
 *    a no-op; this file never throws.
 */

export function captureQuarantinedMark(reason: string, batchId: string | null): void {
  void import('../lib/sentry').then(({ captureQuarantinedMark: fn }) =>
    fn(reason, batchId),
  ).catch(() => undefined);
}

export function captureSessionStartFailed(batchId: string, istDay: string): void {
  void import('../lib/sentry').then(({ captureSessionStartFailed: fn }) =>
    fn(batchId, istDay),
  ).catch(() => undefined);
}

export function captureSessionEndFailed(batchId: string, istDay: string): void {
  void import('../lib/sentry').then(({ captureSessionEndFailed: fn }) =>
    fn(batchId, istDay),
  ).catch(() => undefined);
}

export function capturePhotoUploadFailed(eventId: string): void {
  void import('../lib/sentry').then(({ capturePhotoUploadFailed: fn }) =>
    fn(eventId),
  ).catch(() => undefined);
}
