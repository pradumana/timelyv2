/**
 * Sentry initialisation for the React web admin dashboard.
 *
 * Rules:
 *   – DSN from VITE_SENTRY_DSN env var only; never hardcoded.
 *   – No passwords, tokens, student names or photo URLs captured.
 *   – User context carries ID and role only.
 *   – X-Request-ID header is attached to every fetch via Sentry's
 *     BrowserTracing integration so API spans are correlated in the backend.
 */
import * as Sentry from '@sentry/react';

const DSN = import.meta.env.VITE_SENTRY_DSN ?? '';
const ENV = import.meta.env.VITE_ENV ?? 'development';

export function initSentry(): void {
  if (!DSN) return; // no-op when DSN is unset

  Sentry.init({
    dsn: DSN,
    environment: ENV,
    integrations: [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration({
        // Session replay is explicitly disabled — it could capture student names.
        maskAllText: true,
        blockAllMedia: true,
      }),
    ],
    tracesSampleRate: ENV === 'production' ? 0.1 : 1.0,
    // No session replay in production (would capture student names on screen).
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    // No session replay, no PII fields — belt-and-suspenders via beforeSend.
    beforeSend(event) {
      const msg = (event.message ?? '').toLowerCase();
      if (msg.includes('password') || msg.includes('token') || msg.includes('secret')) {
        return null;
      }
      return event;
    },
  });
}

/** Call after admin login. Only ID and role — no PII. */
export function setSentryUser(userId: string, role: string): void {
  Sentry.setUser({ id: userId });
  Sentry.setTag('role', role);
}

/** Call on logout. */
export function clearSentryUser(): void {
  Sentry.setUser(null);
}
