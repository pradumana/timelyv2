import axios, { AxiosError, type AxiosInstance } from 'axios';
import type {
  AuthResponse, BatchResponse, DayRow, LoginRequest, ReferenceResponse,
} from './types';
import { CURRENT_API_URL } from './config';
import { session } from '../auth/session';

export interface PresignResponse { uploadUrl: string; objectKey: string } // kept for type compat — remove after full rollout

const http: AxiosInstance = axios.create({
  baseURL: CURRENT_API_URL,
  timeout: 40_000, // 40s — covers Render cold-start (~30s) with margin
  headers: { 'Content-Type': 'application/json' },
});

/** Update the axios instance's base URL after a profile switch. */
export function updateClientBaseUrl(url: string): void {
  http.defaults.baseURL = url;
}

// Single refresh queue: parallel 401s share one rotation round-trip.
let refreshing: Promise<void> | null = null;

http.interceptors.request.use((config) => {
  const token = session.accessToken;
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

http.interceptors.response.use(
  (res) => res,
  async (error: AxiosError) => {
    const original = error.config;
    if (error.response?.status === 401 && original && !(original as { _retried?: boolean })._retried) {
      (original as { _retried?: boolean })._retried = true;
      refreshing ??= session.rotateRefreshToken().finally(() => { refreshing = null; });
      await refreshing;
      return http.request(original);
    }
    throw error;
  },
);

export const api = {
  async login(req: LoginRequest): Promise<AuthResponse> {
    const { data } = await http.post<AuthResponse>('/v1/auth/login', req);
    return data;
  },
  async logout(refreshToken: string): Promise<void> {
    await http.post('/v1/auth/logout', null, { params: { refreshToken } });
  },
  async reference(since?: string, afterId?: string, batchId?: string): Promise<ReferenceResponse> {
    const params: Record<string, string> = {};
    if (since)   params.since   = since;
    if (afterId) params.afterId = afterId;
    if (batchId) params.batchId = batchId;
    const { data } = await http.get<ReferenceResponse>('/v1/sync/reference', {
      params: Object.keys(params).length ? params : undefined,
    });
    return data;
  },
  async attendanceBatch(events: unknown[]): Promise<BatchResponse> {
    const { data } = await http.post<BatchResponse>('/v1/attendance/events:batch', { events });
    return data;
  },
  async days(batchId: string, from: string, to: string): Promise<DayRow[]> {
    const { data } = await http.get<DayRow[]>('/v1/attendance/days', { params: { batchId, from, to } });
    return data;
  },
  async uploadPhoto(eventId: string, uri: string): Promise<{ objectKey: string }> {
    // Determine MIME type from URI extension.
    // content:// URIs (Android media store) have no extension — default to JPEG,
    // which is correct for camera captures on Android.
    const lower = uri.toLowerCase().split('?')[0] ?? '';
    const contentType =
      lower.endsWith('.png')  ? 'image/png'  :
      lower.endsWith('.webp') ? 'image/webp' :
      lower.endsWith('.heic') ? 'image/heic' :
      lower.endsWith('.heif') ? 'image/heif' :
      'image/jpeg';

    // FormData with { uri, type, name } is the React Native idiomatic way to
    // stream a local file. Axios serialises FormData correctly via XMLHttpRequest
    // which React Native's native bridge handles as a true file read — the server
    // receives raw image bytes, not a JSON object.
    //
    // The filename MUST include the correct extension so the multipart boundary
    // parser on the server can infer the content-type even if the type field is
    // missing or mismatched. 'photo.jpg' is safe because normaliseToJpeg always
    // converts to JPEG before this point.
    const form = new FormData();
    form.append('photo', { uri, type: contentType, name: 'photo.jpg' } as unknown as Blob);

    const { data } = await http.post<{ objectKey: string }>(
      `/v1/photos/upload/${eventId}`,
      form,
      {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 60_000,
      },
    );
    return data;
  },
  async registerDeviceToken(token: string, platform: 'ios' | 'android'): Promise<void> {
    await http.post('/v1/push/device-tokens', { token, platform });
  },
  async endSession(batchId: string, istDay: string): Promise<void> {
    // Fire-and-forget: the local SQLite record is the source of truth for the
    // session-ended state on this device. The server call is best-effort — if
    // it fails (offline), the UI is already locked and the event will be
    // retried via the outbox's natural drain cycle (not applicable here since
    // session ends are not outbox events, but the client blocks future punches).
    // We deliberately do NOT await this in the UI hot path.
    await http.post('/v1/attendance/sessions/end', {
      batchId,
      istDay: new Date(`${istDay}T00:00:00Z`).toISOString().slice(0, 10),
    });
  },
  async sessionEnded(batchId: string, istDay: string): Promise<{ ended: boolean; endedAt?: string | null }> {
    const { data } = await http.get<{ ended: boolean; endedAt?: string | null }>(
      '/v1/attendance/sessions/ended',
      { params: { batchId, istDay } },
    );
    return data;
  },
};
