/**
 * Sentry initialisation for the React Native / Expo app.
 *
 * Rules enforced here:
 *   – DSN and auth-token come from env vars only; never commit real values.
 *   – No passwords, tokens, photo URIs or student names are captured.
 *   – User context carries ID and role only (no email, no IP).
 *   – Screen name, batch_id, online/offline status, app version and
 *     environment are attached as tags on every event.
 *   – We only report terminal failures (quarantined marks, failed photo upload,
 *     failed token refresh) — not every retry.
 */
import * as Sentry from '@sentry/react-native';
import Constants from 'expo-constants';
import NetInfo from '@react-native-community/netinfo';

// DSN is baked in at build time from EXPO_PUBLIC_SENTRY_DSN.
// Source-map upload token (SENTRY_AUTH_TOKEN) is used only by the EAS/CI
// build pipeline and must never be embedded in the app bundle.
const DSN = process.env.EXPO_PUBLIC_SENTRY_DSN ?? '';
const ENV = process.env.EXPO_PUBLIC_ENV ?? 'development';
const APP_VERSION = Constants.expoConfig?.version ?? '0.0.0';

export function initSentry(): void {
  if (!DSN) return; // no-op in development when DSN is unset

  Sentry.init({
    dsn: DSN,
    environment: ENV,
    release: `timely@${APP_VERSION}`,
    dist: String(Constants.expoConfig?.android?.versionCode ?? 1),
    // 100 % in dev/staging so every error is captured; 10 % in production.
    tracesSampleRate: ENV === 'production' ? 0.1 : 1.0,
    // Keep breadcrumbs small — no personal data in the trail.
    maxBreadcrumbs: 30,
    // Never send screenshots, view hierarchies, or personal data.
    attachScreenshot: false,
    attachViewHierarchy: false,
    sendDefaultPii: false,
    // Strip any event that accidentally contains a token or password string.
    beforeSend(event) {
      const msg = (event.message ?? '').toLowerCase();
      if (msg.includes('password') || msg.includes('token') || msg.includes('secret')) {
        return null;
      }
      return event;
    },
  });

  // Tag online/offline on every event by subscribing to NetInfo.
  NetInfo.addEventListener((state) => {
    Sentry.setTag('online', String(state.isConnected && state.isInternetReachable !== false));
  });

  // Static tags that never change for this install.
  Sentry.setTag('app_version', APP_VERSION);
  Sentry.setTag('environment', ENV);
}

/** Call after a successful login. Only ID and role — no PII. */
export function setSentryUser(userId: string, role: string): void {
  Sentry.setUser({ id: userId });
  Sentry.setTag('role', role);
}

/** Call after logout so errors are anonymous. */
export function clearSentryUser(): void {
  Sentry.setUser(null);
  Sentry.setTag('role', '');
}

/** Tag the currently active screen. Call from screen-level useEffect. */
export function setSentryScreen(name: string): void {
  Sentry.setTag('screen', name);
}

/** Tag the active batch session. Pass null to clear. */
export function setSentryBatch(batchId: string | null): void {
  Sentry.setTag('batch_id', batchId ?? '');
}

/** Tag an arbitrary action name (e.g. "bulk_mark", "end_session"). */
export function setSentryAction(action: string): void {
  Sentry.setTag('action', action);
}

// ─── Targeted error capture ───────────────────────────────────────────────────
// Only call these on terminal failures, not on every retry.

/** Report marks the server permanently rejected (quarantined in the outbox). */
export function captureQuarantinedMark(reason: string, batchId: string | null): void {
  Sentry.captureMessage('Quarantined mark', {
    level: 'warning',
    tags: { event_type: 'quarantined_mark', rejection_reason: reason, batch_id: batchId ?? '' },
    // No student IDs, event IDs or timestamps in the message.
  });
}

/** Report a failed session-start upload that reached max retries. */
export function captureSessionStartFailed(batchId: string, istDay: string): void {
  Sentry.captureMessage('Session start permanently failed', {
    level: 'error',
    tags: { event_type: 'session_start_failed', ist_day: istDay, batch_id: batchId },
  });
}

/** Report a failed session-end upload that reached max retries. */
export function captureSessionEndFailed(batchId: string, istDay: string): void {
  Sentry.captureMessage('Session end permanently failed', {
    level: 'error',
    tags: { event_type: 'session_end_failed', ist_day: istDay, batch_id: batchId },
  });
}

/** Report a photo upload that reached max retries (quarantined in photo_queue). */
export function capturePhotoUploadFailed(eventId: string): void {
  Sentry.captureMessage('Photo upload permanently failed', {
    level: 'warning',
    // Event ID is a UUID, not PII.
    tags: { event_type: 'photo_upload_failed', attendance_event_id: eventId },
  });
}

/** Report a token-refresh failure that signed the user out. */
export function captureTokenRefreshFailed(reason: string): void {
  Sentry.captureMessage('Token refresh failed — user signed out', {
    level: 'error',
    tags: { event_type: 'token_refresh_failed', reason },
  });
}
