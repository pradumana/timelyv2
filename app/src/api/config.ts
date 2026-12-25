import Constants from 'expo-constants';

// ── Compile-time default ────────────────────────────────────────────────────
// Resolution order: app.config.ts extra.apiUrl → env → localhost
const BUILD_TIME_URL: string =
  (Constants.expoConfig?.extra as { apiUrl?: string } | undefined)?.apiUrl
  ?? process.env.EXPO_PUBLIC_API_BASE_URL
  ?? 'http://localhost:5000';

/**
 * Mutable runtime URL — updated from the active server profile on startup
 * (see app/_layout.tsx) and whenever the trainer switches profiles.
 *
 * Both the HTTP client (api/client.ts) and the token-refresh fetch in
 * auth/session.ts read this value so a profile switch takes effect
 * immediately without restarting the app.
 */
export let CURRENT_API_URL: string = BUILD_TIME_URL;

export function setCurrentApiUrl(url: string): void {
  CURRENT_API_URL = url;
}
