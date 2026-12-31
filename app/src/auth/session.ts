import * as SecureStore from 'expo-secure-store';
import { CURRENT_API_URL } from '../api/config';
import type { AuthResponse, SessionUser } from '../api/types';

// Tokens live in Keychain/Keystore — never in AsyncStorage (legacy defect S4).
const ACCESS_KEY = 'timely.v2.access';
const REFRESH_KEY = 'timely.v2.refresh';
const USER_KEY = 'timely.v2.user';

export interface AuthSession {
  accessToken: string | null;
  refreshToken: string | null;
  user: SessionUser | null;
}

type Listener = (s: AuthSession) => void;

function decodeUser(access: string): SessionUser | null {
  try {
    const payloadPart = access.split('.')[1];
    if (!payloadPart) return null;
    // JWT payloads are base64url; restore the '=' padding atob requires.
    const b64 = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const claims = JSON.parse(json) as Record<string, unknown>;
    // `batches` is multi-value: a single value comes as a string, multiple as string[].
    const rawBatches = claims.batches;
    const assignedBatchIds: string[] | null =
      claims.role === 'trainer'
        ? Array.isArray(rawBatches)
          ? (rawBatches as string[])
          : typeof rawBatches === 'string' ? [rawBatches] : []
        : null;
    return {
      userId: (claims.sub as string) ?? '',
      tenantId: (claims.tenant as string) ?? '',
      employeeCode: (claims.emp as string) ?? '',
      fullName: (claims.name as string | undefined) ?? null,
      role: ((claims.role as SessionUser['role']) ?? 'member'),
      assignedBatchIds,
      mustChangePassword: claims.pwdchg === '1',
    };
  } catch {
    return null;
  }
}

/** Returns true when the access token's `exp` claim is in the past. */
function isTokenExpired(access: string): boolean {
  try {
    const payloadPart = access.split('.')[1];
    if (!payloadPart) return true;
    const b64 = payloadPart.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const { exp } = JSON.parse(json) as { exp?: number };
    if (typeof exp !== 'number') return false; // no exp claim — treat as valid
    return Date.now() / 1000 >= exp;
  } catch {
    return true;
  }
}

class Session {
  private state: AuthSession = { accessToken: null, refreshToken: null, user: null };
  private listeners = new Set<Listener>();

  get accessToken() { return this.state.accessToken; }
  get snapshot(): AuthSession { return this.state; }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private emit() { for (const l of this.listeners) l(this.state); }

  async restore(): Promise<AuthSession> {
    const [access, refresh, userRaw] = await Promise.all([
      SecureStore.getItemAsync(ACCESS_KEY),
      SecureStore.getItemAsync(REFRESH_KEY),
      SecureStore.getItemAsync(USER_KEY),
    ]);
    let user: SessionUser | null = null;
    if (userRaw) {
      try { user = JSON.parse(userRaw) as SessionUser; } catch { /* corrupt cache: fall back to token claims */ }
    }
    if (!user) user = decodeUser(access ?? '');
    this.state = { accessToken: access, refreshToken: refresh, user };
    this.emit();

    // If the stored access token is already expired and we have a refresh token,
    // attempt a silent rotation now so callers never see authenticated=true with
    // a stale token. If rotation fails (refresh token also expired), clear() is
    // called inside rotateRefreshToken and the user is sent to login.
    if (access && isTokenExpired(access) && refresh) {
      try { await this.rotateRefreshToken(); } catch { /* clear() already called */ }
    }

    return this.state;
  }

  async apply(auth: AuthResponse): Promise<AuthSession> {
    const user = decodeUser(auth.accessToken);
    // The login/refresh body is authoritative for the must-change flag: the
    // claim is only emitted while a temporary password is still active.
    const flagged: SessionUser | null = user && auth.mustChangePassword != null
      ? { ...user, mustChangePassword: auth.mustChangePassword }
      : user;
    this.state = { accessToken: auth.accessToken, refreshToken: auth.refreshToken, user: flagged };
    await Promise.all([
      SecureStore.setItemAsync(ACCESS_KEY, auth.accessToken),
      SecureStore.setItemAsync(REFRESH_KEY, auth.refreshToken),
      SecureStore.setItemAsync(USER_KEY, JSON.stringify(flagged)),
    ]);
    this.emit();
    return this.state;
  }

  /** Clears the local must-change flag after a successful password change. */
  async markPasswordChanged(): Promise<AuthSession> {
    if (!this.state.user) return this.state;
    const user: SessionUser = { ...this.state.user, mustChangePassword: false };
    this.state = { ...this.state, user };
    await SecureStore.setItemAsync(USER_KEY, JSON.stringify(user));
    this.emit();
    return this.state;
  }

  /** Rotates the refresh token; throws when no valid session remains. */
  async rotateRefreshToken(): Promise<void> {
    const refresh = this.state.refreshToken;
    if (!refresh) throw new Error('no-refresh-token');

    // 10-second timeout — on a hanging mobile network fetch can block indefinitely
    // and leave the app stuck retrying a 401 forever.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);

    let res: Response;
    try {
      res = await fetch(`${CURRENT_API_URL}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: refresh }),
        signal: controller.signal,
      });
    } catch {
      // Network error or timeout — do NOT clear the session; the tokens are still
      // valid and the next foreground/connectivity trigger will retry.
      throw new Error('refresh-network-error');
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      // 401/403 from the server means the refresh token is genuinely expired/revoked.
      await this.clear();
      // Report to Sentry — this is a terminal failure that signs the user out.
      // Only report on genuine server rejection, not network errors.
      try {
        const { captureTokenRefreshFailed } = await import('../lib/sentry');
        captureTokenRefreshFailed(`HTTP ${res.status}`);
      } catch { /* Sentry not initialised */ }
      throw new Error('refresh-rejected');
    }
    await this.apply((await res.json()) as AuthResponse);
  }

  async clear(): Promise<void> {
    this.state = { accessToken: null, refreshToken: null, user: null };
    await Promise.all([
      SecureStore.deleteItemAsync(ACCESS_KEY),
      SecureStore.deleteItemAsync(REFRESH_KEY),
      SecureStore.deleteItemAsync(USER_KEY),
    ]);
    this.emit();
  }
}

export const session = new Session();
